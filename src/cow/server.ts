import { getV3PoolCache } from './pools/v3/V3PoolCache';
import express, { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { createServer, Server as HTTPServer } from 'http';
import { ethers } from 'ethers';
import * as fs from 'fs';
import * as path from 'path';
import { CoWAdapter } from './CoWAdapter';
import logger from '../utils/logger';
import { CoWAuction, SolverResponse } from './types';
import { SolverWebSocketServer } from './monitoring/WebSocketServer';
import { solverMetrics } from './monitoring/SolverMetrics';
import { auctionLogger, AuctionLogEntry, NotifyLogEntry } from './utils/AuctionLogger';
import { orderflowRecorder } from './research';
import { CompetitionReplay } from './research/CompetitionReplay';
import { MarketsByToken } from '../types';
import { isPoolIndexLoaded, getPoolIndex, getCachedMarketsByToken, getLoadTimeMs } from './pools/PoolIndexLoader';

function parseAuctionDeadlineMs(deadline: unknown): number | null {
  if (deadline === undefined || deadline === null) return null;

  const deadlineStr = String(deadline).trim();
  if (deadlineStr.length === 0) return null;

  // ISO-8601 string
  if (deadlineStr.includes('T') || deadlineStr.includes('-')) {
    const ms = new Date(deadlineStr).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  // Unix timestamp: seconds (10 digits) or milliseconds (13 digits)
  try {
    const bi = BigInt(deadlineStr);
    if (bi <= 0n) return null;
    const ms = bi < 1_000_000_000_000n ? bi * 1000n : bi;
    // All realistic deadlines are safely within JS number range.
    return Number(ms);
  } catch {
    return null;
  }
}

/**
 * Options for CoWSolverServer construction
 */
export interface CoWSolverServerOptions {
  /** Preloaded markets from pool index (for Arbitrum) */
  preloadedMarkets?: MarketsByToken;
}

export class CoWSolverServer {
  private app: express.Application;
  private httpServer: HTTPServer;
  private wsServer: SolverWebSocketServer;
  private adapters: Map<string, CoWAdapter>;
  private port: number;

  // Concurrent auction limiting - only process one auction at a time
  // This prevents backlog buildup that causes 175+ second solve times
  // Bounded concurrency: process up to N auctions at once instead of dropping every
  // concurrent auction. Prevents unbounded backlog (the original 175s solve times)
  // while not forfeiting overlapping auctions (e.g. shadow vs prod, or different
  // networks). Each solve is already deadline-bounded, so a small pool is safe.
  private activeAuctions = 0;
  private readonly maxConcurrentAuctions = Math.max(
    1,
    parseInt(process.env.MAX_CONCURRENT_AUCTIONS || '3', 10) || 3
  );
  private droppedAuctions = 0;
  private replay?: CompetitionReplay;

  setReplay(replay: CompetitionReplay): void { this.replay = replay; }
  isSolving(): boolean { return this.activeAuctions > 0; }

  constructor(
    providers: Map<string, ethers.providers.Provider>,
    wallets: Map<string, ethers.Wallet>,
    bundleExecutorAddress: string,
    port = 8000,
    options?: CoWSolverServerOptions
  ) {
    this.port = port;
    this.app = express();
    this.adapters = new Map();

    // Create HTTP server
    this.httpServer = createServer(this.app);

    // Trust Railway proxy for rate limiting
    this.app.set('trust proxy', 1);

    this.setupMiddleware();

    // Create an adapter for each network
    for (const [network, provider] of providers.entries()) {
      const wallet = wallets.get(network);
      if (!wallet) {
        logger.warn(`No wallet found for network ${network}, skipping`);
        continue;
      }

      // Create bundle executor contract instance for advanced routing
      const bundleExecutorContract = new ethers.Contract(
        bundleExecutorAddress,
        ['function uniswapWeth(uint256 amountToFirstMarket, uint256 minAmountOut, address[] calldata targets, bytes[] calldata data) external payable'],
        wallet
      );

      // Pass preloaded markets for Arbitrum
      const preloadedMarkets = (network === 'arbitrum-one' && options?.preloadedMarkets)
        ? options.preloadedMarkets
        : undefined;

      // Create the adapter with advanced routing enabled (pass wallet + executor + network name)
      const adapter = new CoWAdapter(provider, wallet, bundleExecutorContract, network, preloadedMarkets);
      this.adapters.set(network, adapter);

      logger.info(`CoWAdapter initialized for ${network}`, {
        walletAddress: wallet.address,
        bundleExecutor: bundleExecutorAddress,
        advancedRouting: true,
        preloadedMarkets: preloadedMarkets ? Object.keys(preloadedMarkets).length : 0
      });
    }

    logger.info('CoWSolverServer initialized', {
      port,
      supportedNetworks: Array.from(this.adapters.keys())
    });

    this.setupRoutes();

    // Initialize WebSocket server for real-time metrics
    this.wsServer = new SolverWebSocketServer(this.httpServer);
    logger.info('WebSocket server initialized for real-time metrics streaming');
  }

  private setupMiddleware() {
    this.app.use(express.json({ limit: '10mb' }));

    // Rate limiting - prevent DoS
    const limiter = rateLimit({
      windowMs: 60 * 1000, // 1 minute
      max: 100, // 100 requests per minute
      message: { error: 'Too many requests, please try again later' }
    });
    this.app.use(limiter);

    // IP Whitelisting for CoW Protocol solver endpoints
    // Can be overridden with environment variable: COW_PROTOCOL_IPS=ip1,ip2,ip3
    const isDevelopment = process.env.NODE_ENV !== 'production';
    const COW_PROTOCOL_IPS = process.env.COW_PROTOCOL_IPS
      ? process.env.COW_PROTOCOL_IPS.split(',').map(ip => ip.trim())
      : [
          '18.197.185.143',
          '52.57.37.185',
          // Allow localhost only in development
          ...(isDevelopment ? ['127.0.0.1', '::1', '::ffff:127.0.0.1'] : [])
        ];
    
    logger.info(`🔒 IP Whitelist configured with ${COW_PROTOCOL_IPS.length} addresses: ${COW_PROTOCOL_IPS.join(', ')}`);

    this.app.use((req, res, next) => {
      // Get client IP (Railway uses proxy, so check X-Forwarded-For)
      const clientIP = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
                       req.socket.remoteAddress ||
                       'unknown';

      // Only apply IP whitelist to solver POST endpoints (solve and notify)
      const isSolverEndpoint = req.method === 'POST' &&
        (req.path.match(/^\/(shadow|staging|prod)\/[\w-]+(\/solve|\/notify)?$/) || req.path === '/solve' || req.path === '/notify');

      // TEMP: Log all /notify attempts to debug missing notifications
      const isNotifyEndpoint = req.path.includes('/notify');
      if (isNotifyEndpoint) {
        logger.warn(`📬 NOTIFY ATTEMPT from IP: ${clientIP} to ${req.path}`, {
          authorized: COW_PROTOCOL_IPS.includes(clientIP),
          headers: req.headers,
          bodyPreview: JSON.stringify(req.body).slice(0, 200)
        });
      }

      // Apply IP whitelist to solver POST endpoints
      if (isSolverEndpoint) {
        if (!COW_PROTOCOL_IPS.includes(clientIP)) {
          logger.warn(`⛔ REJECTED: Unauthorized IP ${clientIP} attempted to access ${req.path}`);
          
          // TEMP: For /notify, accept anyway to test (REMOVE after debugging)
          if (isNotifyEndpoint) {
            logger.info(`🔓 ALLOWING /notify from ${clientIP} for debugging`);
            // Continue to handler
          } else {
            return res.status(403).json({
              error: 'Forbidden: Unauthorized IP address',
              solutions: []
            });
          }
        }
        // Authorized requests proceed without per-request logging
      }

      next();
    });

    // CORS for development
    this.app.use((req, res, next) => {
      res.header('Access-Control-Allow-Origin', '*');
      res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.header('Access-Control-Allow-Headers', 'Content-Type');
      next();
    });

    // Request logging removed - already logged in IP middleware above
  }

  private setupRoutes() {
    // CoW Protocol endpoint formats (both with and without /solve suffix)
    // Format 1: /{envName}/{network}/solve (actual CoW Protocol format)
    // Format 2: /{envName}/{network} (documented format)
    // envName: shadow, staging, prod
    // network: mainnet, arbitrum, etc.

    // Handle /{envName}/{network}/solve (with /solve suffix)
    this.app.post('/:envName/:network/solve', async (req: Request, res: Response) => {
      const envName = req.params.envName as string;
      const network = req.params.network as string;

      // Validate environment and network parameters
      const validEnvs = ['shadow', 'staging', 'prod'];
      const validNetworks = ['mainnet', 'arbitrum-one', 'base', 'gnosis'];

      if (!validEnvs.includes(envName)) {
        return res.status(400).json({
          error: `Invalid environment: ${envName}. Must be one of: ${validEnvs.join(', ')}`,
          solutions: []
        });
      }

      if (!validNetworks.includes(network)) {
        return res.status(400).json({
          error: `Invalid network: ${network}. Must be one of: ${validNetworks.join(', ')}`,
          solutions: []
        });
      }

      // Get adapter for this network
      const adapter = this.adapters.get(network);
      if (!adapter) {
        logger.error(`No adapter configured for network: ${network}`);
        return res.status(503).json({
          error: `Network ${network} not supported. Configured networks: ${Array.from(this.adapters.keys()).join(', ')}`,
          solutions: []
        });
      }

      // Main solver endpoint logic
      const startTime = Date.now();
      const auction: CoWAuction = req.body;

      // Validate auction
      if (!auction?.id || !auction?.orders || !auction?.liquidity) {
        return res.status(400).json({
          error: 'Invalid auction format',
          solutions: []
        });
      }

      // CRITICAL: Early deadline check BEFORE any processing
      const deadlineMs = parseAuctionDeadlineMs(auction.deadline);
      const now = Date.now();
      const msLeftToDeadline = deadlineMs ? deadlineMs - now : 4000;

      // Need at least 500ms to produce a meaningful solution
      const MIN_VIABLE_TIME_MS = 500;
      if (msLeftToDeadline < MIN_VIABLE_TIME_MS) {
        logger.warn(`⏱️ Auction ${auction.id} has insufficient time (${msLeftToDeadline}ms < ${MIN_VIABLE_TIME_MS}ms), skipping`, {
          deadline: auction.deadline,
          msLeftToDeadline
        });
        return res.json({ solutions: [] });
      }

      // CRITICAL: Concurrent auction limiting
      // Only process one auction at a time to prevent backlog buildup
      if (this.activeAuctions >= this.maxConcurrentAuctions) {
        this.droppedAuctions++;
        logger.warn(`⏭️ Dropping auction ${auction.id} - at capacity (${this.activeAuctions}/${this.maxConcurrentAuctions})`, {
          droppedTotal: this.droppedAuctions
        });
        return res.json({ solutions: [] });
      }

      // Reserve a concurrency slot
      this.activeAuctions++;

      logger.info(`🌐 CoW ${envName} auction on ${network}`, {
        auctionId: auction.id,
        orders: auction.orders.length,
        msLeftToDeadline
      });

      try {

        const SAFETY_BUFFER_MS = 300; // Network + serialization margin
        const computeBudgetMs = Math.max(500, msLeftToDeadline - SAFETY_BUFFER_MS); // Min 500ms

        // Clamp to reasonable max (don't exceed 3.5s even if deadline is generous)
        const TIMEOUT_MS = Math.min(3500, computeBudgetMs);

        logger.info('📅 Auction deadline info', {
          auctionId: auction.id,
          deadline: auction.deadline || 'none',
          deadlineMs: deadlineMs || 0,
          msLeftToDeadline,
          computeBudgetMs,
          timeoutMs: TIMEOUT_MS
        });

        // Create timeout promise
        const timeoutPromise = new Promise<SolverResponse>((_, reject) => {
          setTimeout(() => reject(new Error('Solver timeout')), TIMEOUT_MS);
        });

        // Race between solve and timeout (pass computeBudget to adapter)
        const result = await Promise.race([
          adapter.solve(auction, TIMEOUT_MS),
          timeoutPromise
        ]);

        const elapsed = Date.now() - startTime;
        const marginMs = msLeftToDeadline - elapsed;
        
        logger.debug(`Solve complete: ${result.solutions?.length || 0} solutions in ${elapsed}ms`);

        res.json(result);

        // Log auction asynchronously (non-blocking)
        auctionLogger.logAuction({
          timestamp: new Date().toISOString(),
          auctionId: auction.id,
          network,
          env: envName,
          rawAuction: auction,
          ourSolution: result.solutions,
          solveTimeMs: elapsed,
          orderCount: auction.orders.length,
          liquidityCount: auction.liquidity.length,
        });

        // Record for research (separate from AuctionLogger for structured analysis)
        orderflowRecorder.recordAuction(
          auction,
          network,
          envName,
          result.solutions,
          elapsed
        );

      } catch (error: any) {
        const elapsed = Date.now() - startTime;

        if (error.message === 'Solver timeout') {
          logger.warn(`Solver timeout after ${elapsed}ms`);
          // Log timeout
          auctionLogger.logAuction({
            timestamp: new Date().toISOString(),
            auctionId: (req.body as CoWAuction)?.id || 'unknown',
            network,
            env: envName,
            rawAuction: req.body,
            solveTimeMs: elapsed,
            error: 'timeout',
            orderCount: (req.body as CoWAuction)?.orders?.length || 0,
            liquidityCount: (req.body as CoWAuction)?.liquidity?.length || 0,
          });
          return res.status(408).json({
            error: 'Request timeout',
            solutions: []
          });
        }

        logger.error('Error in /solve endpoint:', error);
        // Log error
        auctionLogger.logAuction({
          timestamp: new Date().toISOString(),
          auctionId: (req.body as CoWAuction)?.id || 'unknown',
          network,
          env: envName,
          rawAuction: req.body,
          solveTimeMs: elapsed,
          error: error.message,
          orderCount: (req.body as CoWAuction)?.orders?.length || 0,
          liquidityCount: (req.body as CoWAuction)?.liquidity?.length || 0,
        });
        res.status(500).json({
          error: error.message,
          solutions: []
        });
      } finally {
        // Release the concurrency slot
        this.activeAuctions--;
      }
    });

    // Handle /{envName}/{network} (without /solve suffix - for backward compatibility)
    this.app.post('/:envName/:network', async (req: Request, res: Response) => {
      const envName = req.params.envName as string;
      const network = req.params.network as string;
      
      // Validate environment and network parameters
      const validEnvs = ['shadow', 'staging', 'prod'];
      const validNetworks = ['mainnet', 'arbitrum-one', 'base', 'gnosis'];
      
      if (!validEnvs.includes(envName)) {
        return res.status(400).json({
          error: `Invalid environment: ${envName}. Must be one of: ${validEnvs.join(', ')}`,
          solutions: []
        });
      }
      
      if (!validNetworks.includes(network)) {
        return res.status(400).json({
          error: `Invalid network: ${network}. Must be one of: ${validNetworks.join(', ')}`,
          solutions: []
        });
      }

      // Get adapter for this network
      const adapter = this.adapters.get(network);
      if (!adapter) {
        logger.error(`No adapter configured for network: ${network}`);
        return res.status(503).json({
          error: `Network ${network} not supported. Configured networks: ${Array.from(this.adapters.keys()).join(', ')}`,
          solutions: []
        });
      }

      // Main solver endpoint logic
      const startTime = Date.now();
      const auction: CoWAuction = req.body;

      // Validate auction
      if (!auction?.id || !auction?.orders || !auction?.liquidity) {
        return res.status(400).json({
          error: 'Invalid auction format',
          solutions: []
        });
      }

      // CRITICAL: Early deadline check BEFORE any processing
      const deadlineMs = parseAuctionDeadlineMs(auction.deadline);
      const now = Date.now();
      const msLeftToDeadline = deadlineMs ? deadlineMs - now : 4000;

      // Need at least 500ms to produce a meaningful solution
      const MIN_VIABLE_TIME_MS = 500;
      if (msLeftToDeadline < MIN_VIABLE_TIME_MS) {
        logger.warn(`⏱️ Auction ${auction.id} has insufficient time (${msLeftToDeadline}ms), skipping`);
        return res.json({ solutions: [] });
      }

      // CRITICAL: Concurrent auction limiting
      if (this.activeAuctions >= this.maxConcurrentAuctions) {
        this.droppedAuctions++;
        logger.warn(`⏭️ Dropping auction ${auction.id} - at capacity (${this.activeAuctions}/${this.maxConcurrentAuctions})`);
        return res.json({ solutions: [] });
      }

      this.activeAuctions++;

      logger.info(`🌐 CoW ${envName} auction on ${network}`, {
        auctionId: auction.id,
        orders: auction.orders.length,
        msLeftToDeadline
      });

      try {
        const SAFETY_BUFFER_MS = 300;
        const computeBudgetMs = Math.max(500, msLeftToDeadline - SAFETY_BUFFER_MS);
        const TIMEOUT_MS = Math.min(3500, computeBudgetMs);

        // Create timeout promise
        const timeoutPromise = new Promise<SolverResponse>((_, reject) => {
          setTimeout(() => reject(new Error('Solver timeout')), TIMEOUT_MS);
        });

        // Race between solve and timeout
        const result = await Promise.race([
          adapter.solve(auction, TIMEOUT_MS),
          timeoutPromise
        ]);

        const elapsed = Date.now() - startTime;
        const marginMs = msLeftToDeadline - elapsed;
        
        logger.info(`⏱️ Solved auction ${auction.id} in ${elapsed}ms`, {
          marginMs,
          exceededDeadline: marginMs < 0
        });
        
        res.json(result);

      } catch (error: any) {
        const elapsed = Date.now() - startTime;

        if (error.message === 'Solver timeout') {
          logger.warn(`Solver timeout after ${elapsed}ms`);
          return res.status(408).json({
            error: 'Request timeout',
            solutions: []
          });
        }

        logger.error('Error in /solve endpoint:', error);
        res.status(500).json({
          error: error.message,
          solutions: []
        });
      } finally {
        // Release the concurrency slot
        this.activeAuctions--;
      }
    });

    // Legacy solve endpoint for backward compatibility
    this.app.post('/solve', async (req: Request, res: Response) => {
      logger.info('🔄 Legacy /solve endpoint called, treating as shadow/mainnet');

      // Use mainnet adapter for legacy endpoint
      const adapter = this.adapters.get('mainnet') || this.adapters.values().next().value;
      if (!adapter) {
        return res.status(503).json({
          error: 'No solver adapters available',
          solutions: []
        });
      }

      const startTime = Date.now();

      try {
        const auction: CoWAuction = req.body;

        if (!auction.id || !auction.orders || !auction.liquidity) {
          return res.status(400).json({
            error: 'Invalid auction format',
            solutions: []
          });
        }

        // CRITICAL: Derive timeout from auction.deadline
        const deadlineMs = parseAuctionDeadlineMs(auction.deadline);
        const now = Date.now();
        const msLeftToDeadline = deadlineMs ? deadlineMs - now : 4000;

        // CRITICAL FIX: Early bail-out for expired auctions
        if (msLeftToDeadline <= 0) {
          logger.warn(`⏱️ Auction ${auction.id} already expired (${-msLeftToDeadline}ms past deadline), returning empty`);
          return res.json({ solutions: [] });
        }

        const SAFETY_BUFFER_MS = 300;
        const computeBudgetMs = Math.max(500, msLeftToDeadline - SAFETY_BUFFER_MS);
        const TIMEOUT_MS = Math.min(3500, computeBudgetMs);

        const timeoutPromise = new Promise<SolverResponse>((_, reject) => {
          setTimeout(() => reject(new Error('Solver timeout')), TIMEOUT_MS);
        });

        const result = await Promise.race([
          adapter.solve(auction, TIMEOUT_MS),
          timeoutPromise
        ]);

        const elapsed = Date.now() - startTime;
        const marginMs = msLeftToDeadline - elapsed;

        logger.info(`⏱️ Solved auction ${auction.id} in ${elapsed}ms`, {
          marginMs,
          exceededDeadline: marginMs < 0
        });

        res.json(result);

      } catch (error: any) {
        const elapsed = Date.now() - startTime;
        
        if (error.message === 'Solver timeout') {
          logger.warn(`Solver timeout after ${elapsed}ms`);
          return res.status(408).json({
            error: 'Request timeout',
            solutions: []
          });
        }
        
        logger.error('Error in /solve endpoint:', error);
        res.status(500).json({
          error: error.message,
          solutions: []
        });
      }
    });

    // Notify endpoint - CoW Protocol sends notifications after auction completion
    // This is called after the winning solution is selected
    // See: https://github.com/cowprotocol/services/blob/main/crates/solvers/openapi.yml
    this.app.post('/:envName/:network/notify', async (req: Request, res: Response) => {
      const envName = req.params.envName as string;
      const network = req.params.network as string;
      this.handleNotify(req.body, `${envName}/${network}`);
      res.status(200).json({ status: 'ok' });
    });

    // Legacy notify endpoint
    this.app.post('/notify', async (req: Request, res: Response) => {
      this.handleNotify(req.body, 'legacy');
      res.status(200).json({ status: 'ok' });
    });

    // Health check - available at multiple paths
    this.app.get('/health', (req: Request, res: Response) => {
      // Aggregate stats from all adapters
      const firstAdapter = this.adapters.values().next().value;
      const stats = firstAdapter ? firstAdapter.getStats() : {};
      const notifyWinRate = solverMetrics.getNotifyBasedWinRate();
      const discoveryStats = firstAdapter ? firstAdapter.getDiscoveryStats() : null;
      
      // DEPLOYMENT IDENTIFIER: Add git commit hash to identify which version is running
      const DEPLOYMENT_VERSION = 'v5-fix-timeouts';
      const DEPLOYMENT_DATE = new Date().toISOString();

      // Get reserve preloader stats if available
      const { getReservePreloader } = require('./pools/ReservePreloader');
      const reservePreloader = getReservePreloader();
      const reserveStats = reservePreloader?.getStats() || null;

      // Memory monitoring - critical for Railway 512MB limit
      const memUsage = process.memoryUsage();
      const heapLimit = 512 * 1024 * 1024; // 512MB in bytes
      const heapUsedMB = memUsage.heapUsed / 1024 / 1024;
      const heapTotalMB = memUsage.heapTotal / 1024 / 1024;
      const rssMB = memUsage.rss / 1024 / 1024;

      res.json({
        status: 'alive',
        deploymentVersion: DEPLOYMENT_VERSION,
        deploymentDate: DEPLOYMENT_DATE,
        ...stats,
        // Concurrent auction limiting stats
        droppedAuctions: this.droppedAuctions,
        activeAuctions: this.activeAuctions,
        maxConcurrentAuctions: this.maxConcurrentAuctions,
        // Reserve preloader stats
        reserveCache: reserveStats ? {
          poolsCached: reserveStats.cacheSize,
          lastRefreshMs: reserveStats.cacheAgeMs,
          refreshes: reserveStats.totalRefreshes,
          successRate: reserveStats.totalRefreshes > 0
            ? ((reserveStats.successfulRefreshes / reserveStats.totalRefreshes) * 100).toFixed(1) + '%'
            : 'n/a'
        } : null,
        v3Pools: getV3PoolCache()?.stats() || null,
        // Authoritative win rate from /notify callbacks (works across restarts)
        notifyWinRate: notifyWinRate.winRate.toFixed(2) + '%',
        notifyWins: notifyWinRate.wins,
        notifyTotal: notifyWinRate.total,
        notifyBreakdown: notifyWinRate.breakdown,
        // Dynamic token discovery metrics
        discovery: discoveryStats ? {
          totalRuns: discoveryStats.totalDiscoveryRuns,
          tokensRequested: discoveryStats.totalTokensRequested,
          poolsDiscovered: discoveryStats.totalPoolsDiscovered,
          avgTimeMs: Math.round(discoveryStats.avgDiscoveryTimeMs),
          lastRunAgo: discoveryStats.lastDiscoveryTime
            ? Math.round((Date.now() - discoveryStats.lastDiscoveryTime) / 1000) + 's'
            : 'never',
          cache: discoveryStats.currentCacheSize,
        } : null,
        // Memory monitoring
        memory: {
          heapUsedMB: heapUsedMB.toFixed(1),
          heapTotalMB: heapTotalMB.toFixed(1),
          heapLimitMB: (heapLimit / 1024 / 1024).toFixed(0),
          rssMB: rssMB.toFixed(1),
          utilization: ((heapUsedMB / 512) * 100).toFixed(1) + '%',
          status: heapUsedMB > 512 * 0.8 ? 'warning' : 'ok'
        },
        supportedNetworks: Array.from(this.adapters.keys()),
        timestamp: new Date().toISOString()
      });
    });

    // Research endpoint - orderflow analysis statistics
    this.app.get('/research', (req: Request, res: Response) => {
      const stats = orderflowRecorder.getStats();
      res.json({
        ...stats,
        helpText: {
          enable: 'Set ORDERFLOW_RESEARCH_ENABLED=true to record auction data',
          analyze: 'Run npm run cow:research to analyze recorded data',
          dataLocation: stats.dataDir,
        },
        timestamp: new Date().toISOString()
      });
    });

    // Practice results against finished auctions
    this.app.get('/replay', (req: Request, res: Response) => {
      res.json(this.replay ? this.replay.summary() : { enabled: false, enable: 'Set REPLAY_ENABLED=true' });
    });

    // Debug endpoint - shows pool index status and file paths
    this.app.get('/debug', (req: Request, res: Response) => {
      const POSSIBLE_PATHS = [
        'build/data/arbitrum-pool-index.json',
        path.join(process.cwd(), 'build/data/arbitrum-pool-index.json'),
        '/app/build/data/arbitrum-pool-index.json',
        '/app/data/arbitrum-pool-index.json',
        'data/arbitrum-pool-index.json',
        path.join(process.cwd(), 'data/arbitrum-pool-index.json'),
      ];

      const pathChecks = POSSIBLE_PATHS.map(p => ({
        path: p,
        exists: fs.existsSync(p),
        size: fs.existsSync(p) ? fs.statSync(p).size : 0
      }));

      const poolIndex = getPoolIndex();
      const cachedMarkets = getCachedMarketsByToken();

      res.json({
        poolIndex: {
          loaded: isPoolIndexLoaded(),
          loadTimeMs: getLoadTimeMs(),
          totalPools: poolIndex?.stats?.totalPools ?? 0,
          uniqueTokens: poolIndex?.stats?.uniqueTokens ?? 0,
          byDex: poolIndex?.stats?.byDex ?? {},
          generatedAt: poolIndex?.generatedAt ?? null
        },
        cachedMarkets: {
          tokens: Object.keys(cachedMarkets).length,
          markets: Object.values(cachedMarkets).flat().length
        },
        paths: {
          cwd: process.cwd(),
          __dirname: __dirname,
          checks: pathChecks
        },
        adapters: Array.from(this.adapters.entries()).map(([network, adapter]) => ({
          network,
          cachedTokens: Object.keys((adapter as any).cachedMarketsByToken || {}).length
        })),
        timestamp: new Date().toISOString()
      });
    });

    // Health check for env/network format
    this.app.get('/:envName/:network/health', (req: Request, res: Response) => {
      const network = req.params.network as string;
      const adapter = this.adapters.get(network);

      if (!adapter) {
        return res.status(404).json({
          status: 'error',
          error: `Network ${network} not configured`,
          supportedNetworks: Array.from(this.adapters.keys()),
          timestamp: new Date().toISOString()
        });
      }

      const stats = adapter.getStats();
      res.json({
        status: 'alive',
        network,
        ...stats,
        timestamp: new Date().toISOString()
      });
    });

    // Metrics endpoint
    this.app.get('/metrics', (req: Request, res: Response) => {
      // Aggregate stats from all adapters
      const allStats: any = {
        networks: {}
      };

      for (const [network, adapter] of this.adapters.entries()) {
        allStats.networks[network] = adapter.getStats();
      }

      res.json(allStats);
    });

    // WebSocket status endpoint
    this.app.get('/ws-status', (req: Request, res: Response) => {
      const wsStats = this.wsServer.getServerStats();
      res.json({
        ...wsStats,
        websocketPath: '/solver-ws'
      });
    });

    // Root endpoint
    this.app.get('/', (req: Request, res: Response) => {
      res.json({
        name: 'AlphaRouter',
        version: '1.0.0',
        description: 'CoW Protocol Solver with GA optimization',
        endpoints: {
          'CoW Format': 'POST /{envName}/{network} (envName: shadow/staging/prod, network: mainnet/arbitrum-one/base/gnosis)',
          'Legacy': 'POST /solve (backward compatibility)',
          'Health': 'GET /health or GET /{envName}/{network}/health',
          'Metrics': 'GET /metrics'
        },
        examples: {
          shadow: 'POST /shadow/mainnet',
          staging: 'POST /staging/arbitrum-one',
          production: 'POST /prod/mainnet'
        }
      });
    });
  }

  /**
   * Handle /notify callback from CoW Protocol
   * Updates auction outcome metrics for win rate tracking
   *
   * Notification kinds (from openapi.yml):
   * - success: Our solution won and was executed
   * - timeout: Solver took too long
   * - emptySolution: No solution returned
   * - simulationFailed: Solution failed simulation
   * - revert: On-chain execution reverted
   * - cancelled: Auction was cancelled
   * - fail: Generic failure
   */
  private handleNotify(body: any, source: string): void {
    try {
      // Log compact summary (avoid memory-heavy full JSON.stringify)
      logger.info(`📬 Notify [${source}]`, {
        auctionId: body?.auctionId || body?.auction_id || body?.id,
        kind: body?.kind || body?.status,
        solutionId: body?.solutionId ?? body?.solution_id
      });

      // Handle potential field name variations (snake_case vs camelCase)
      const auctionId = body.auctionId || body.auction_id || body.id;
      const solutionId = body.solutionId ?? body.solution_id ?? 0;
      const kind = body.kind || body.status || body.result;

      if (!auctionId || kind === undefined) {
        logger.warn('Notify missing auctionId or kind', {
          hasAuctionId: !!auctionId,
          hasKind: kind !== undefined,
          allKeys: Object.keys(body || {}),
          rawBody: JSON.stringify(body).slice(0, 500)
        });
        return;
      }

      // Parse network/env from source (e.g., "shadow/mainnet" or "legacy")
      const [env, network] = source.includes('/') ? source.split('/') : ['unknown', source];

      // Log notify callback asynchronously (non-blocking)
      auctionLogger.logNotify({
        timestamp: new Date().toISOString(),
        auctionId: String(auctionId),
        solutionId: Number(solutionId) || 0,
        network,
        env,
        kind: String(kind),
        rawPayload: body,
      });

      // Update metrics with auction outcome
      solverMetrics.updateAuctionOutcome(
        String(auctionId),
        Number(solutionId) || 0,
        String(kind)
      );

      // Record outcome for research analysis
      orderflowRecorder.recordOutcome(
        String(auctionId),
        Number(solutionId) || 0,
        String(kind),
        network,
        env
      );

      // Log wins prominently
      if (kind === 'success') {
        logger.info(`🏆 AUCTION WON: ${auctionId} (solution ${solutionId})`);
      }
    } catch (error: any) {
      logger.error('Error handling notify', { error: error.message, body });
    }
  }

  async start(): Promise<void> {
    return new Promise((resolve) => {
      this.httpServer.listen(this.port, () => {
        logger.info(`🐮 CoW Protocol Solver listening on port ${this.port}`);
        logger.info('📊 Health check: GET /health');
        logger.info('🎯 Solve endpoint: POST /solve');
        logger.info('📈 Metrics: GET /metrics');
        logger.info('🔌 WebSocket: ws://<host>:%d/solver-ws', this.port);
        resolve();
      });
    });
  }

  /**
   * Stop the server gracefully
   */
  async stop(): Promise<void> {
    return new Promise((resolve) => {
      this.wsServer.stop();
      this.httpServer.close(() => {
        logger.info('CoWSolverServer stopped');
        resolve();
      });
    });
  }
}
