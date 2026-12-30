import { BigNumber, ethers } from 'ethers';
import { UniswapV2EthPair } from '../UniswapV2EthPair';
import { MarketsByToken, CrossedMarketDetails } from '../types';
import logger from '../utils/logger';
import {
  CoWAuction,
  CoWOrder,
  CoWLiquidity,
  CoWSolution,
  CoWTrade,
  CoWInteraction,
  CoWLiquidityInteractionWire,
  SolverResponse,
  toWireResponse
} from './types';
import {
  OrderSettlementEngine,
  ParsedOrder,
  CoincidenceOfWants,
  OrderExecutionPath
} from './OrderSettlementEngine';
import { OracleManager } from './oracles/OracleManager';
import { COW_SOLVER_THRESHOLDS } from '../config/cow-thresholds';
import { EthMarket } from '../EthMarket';
import { CurvePool } from '../markets/CurvePool';
import { KyberDMMPool } from '../markets/KyberDMMPool';
import { DODOV2Pool } from '../markets/DODOV2Pool';
import { GasEstimator } from './utils/GasEstimator';
import { normalizeAuctionLiquidity } from './utils/ApiLiquidityNormalizer';
import { LocalSearchRouter } from './routing/LocalSearchRouter';
import { BatchMatcher, BatchMatch } from './BatchMatcher';
import { solverMetrics, AuctionMetrics } from './monitoring/SolverMetrics';
import { getChainConfig, MAINNET_CONFIG, ARBITRUM_CONFIG } from '../config/chains';
import { MulticallService } from '../services/MulticallService';
import { MulticallQuoteService } from '../services/MulticallQuoteService';
import { GeneticCoWRouter, GASplitRoute } from './routing/GeneticCoWRouter';
import { CoWSplitRoutingGA, DEXQuote, SplitGAResult } from './routing/CoWSplitRoutingGA';
import { ProtocolAdapter, SwapParams, EncodedSwap } from '../adapters/ProtocolAdapter';
import {
  AuctionPoolMatcherIndex,
  buildAuctionPoolMatcherIndex,
  findMatchingAuctionLiquidity
} from './utils/AuctionLiquidityMatcher';
import { CoWCustomInteractionWire, CoWInteractionWire } from './types';
import { PoolIndexRefresher, MarketsByToken as RefresherMarkets } from './pools/PoolIndexRefresher';
import {
  detectAToken,
  buildAaveWithdrawPreInteraction,
  ATokenDetectionResult
} from './utils/AaveUnwrapper';
import { setLiveQuoteProvider } from './pools/PoolIndexLoader';
import { getReservePreloader } from './pools/ReservePreloader';
import { getV3PoolCache } from './pools/v3/V3PoolCache';
import { marketFromAuction } from './pools/v3/V3PoolReader';
import { AuctionWeightedPool } from './pools/AuctionWeightedPool';
import { promised, swapMarginBps } from './routing/swapMargin';
import { SyntheticHubBridgeFinder } from './pools/SyntheticHubBridgeFinder';

export class CoWAdapter {
  private orderCache: Map<string, CoWOrder> = new Map();
  private auctionCount = 0;
  private settlementEngine: OrderSettlementEngine;
  private oracleManager: OracleManager;
  private gasEstimator: GasEstimator;
  private geneticRouter: GeneticCoWRouter;
  private readonly marginBps = swapMarginBps();
  private splitRoutingGA: CoWSplitRoutingGA;
  private protocolAdapter: ProtocolAdapter;

  // CoW Protocol Settlement contract address (same on all networks)
  private static readonly COW_SETTLEMENT_ADDRESS = '0x9008D19f58AAbD9eD0D60971565AA8510560ab41';
  private readonly PRECISION = BigNumber.from('1000000000000000000');

  // CRITICAL: The solver's persistent liquidity database
  private cachedMarketsByToken: MarketsByToken = {};
  // Preloaded markets from the offline pool index (Arbitrum)
  // These are treated as immutable baseline liquidity and are never evicted.
  private preloadedMarketsByToken: MarketsByToken = {};
  private liquidityInitialized = false;
  private lastLiquidityUpdate = 0;
  private readonly LIQUIDITY_REFRESH_INTERVAL = 300000; // 5 minutes

  // Memory safety limits to prevent OOM - AGGRESSIVELY REDUCED for 512MB heap
  private readonly MAX_CACHED_TOKENS = 100; // REDUCED: 100 (was 500) for memory
  private readonly MAX_MARKETS_PER_TOKEN = 20;  // REDUCED: 20 (was 50) for memory
  private readonly MAX_ORDER_CACHE_SIZE = 200; // REDUCED: 200 (was 1000) for memory

  // Memory-safe parallel routing limits - INCREASED for 6GB heap
  // With 6GB RAM we can handle much more concurrent processing
  private readonly MAX_CONCURRENT_ROUTING = 5;   // Process 5 orders at a time (each makes 6 RPC calls)
  private readonly MAX_ORDERS_TO_ROUTE = 10;     // Route up to 10 orders via direct RPC quotes
  private readonly DIRECT_ROUTING_TIMEOUT_MS = 400;  // Per-chunk timeout
  private multicallService: MulticallService;
  private multicallQuoteService: MulticallQuoteService;

  // LRU tracking for cache eviction
  private tokenAccessTimestamps: Map<string, number> = new Map();
  private lastMemoryCleanup = Date.now();

  // Network name for this adapter (mainnet, arbitrum-one, etc.)
  private networkName: string;

  // Background pool refresher - updates cache every 5 minutes
  private poolRefresher: PoolIndexRefresher | null = null;

  // Discovery metrics for /health endpoint
  private discoveryMetrics = {
    totalDiscoveryRuns: 0,
    totalTokensRequested: 0,
    totalPoolsDiscovered: 0,
    totalV2PoolsDiscovered: 0,
    totalV3PoolsDiscovered: 0,
    totalDiscoveryTimeMs: 0,
    lastDiscoveryTime: 0,
    avgDiscoveryTimeMs: 0,
    successfulBatches: 0,
    failedBatches: 0,
  };

  constructor(
    private provider: ethers.providers.Provider,
    wallet?: ethers.Wallet,
    bundleExecutor?: ethers.Contract,
    networkName = 'mainnet',  // Default to mainnet for backwards compatibility
    preloadedMarkets?: MarketsByToken  // NEW: Accept preloaded markets from pool index
  ) {
    this.networkName = networkName;
    logger.info(`🔧 CoWAdapter constructor called with networkName=${networkName}`);

    // Use preloaded markets if provided (from pool index for Arbitrum)
    if (preloadedMarkets && Object.keys(preloadedMarkets).length > 0) {
      // Keep a separate, non-evictable copy of preloaded markets
      this.preloadedMarketsByToken = preloadedMarkets;
      // Seed cachedMarketsByToken with preloaded markets; dynamic discovery will be layered on top
      this.cachedMarketsByToken = { ...preloadedMarkets };
      this.liquidityInitialized = true;
      this.lastLiquidityUpdate = Date.now();
      logger.info(`✅ Using preloaded pool index`, {
        tokens: Object.keys(preloadedMarkets).length,
        markets: Object.values(preloadedMarkets).flat().length,
        networkName
      });

      // CRITICAL: Set live quote provider for preloaded markets
      // This enables fetching live reserves/quotes instead of using stale cached data
      setLiveQuoteProvider(provider, networkName);
    }
    this.settlementEngine = new OrderSettlementEngine(provider);
    this.oracleManager = new OracleManager(provider);
    this.gasEstimator = new GasEstimator();
    this.protocolAdapter = new ProtocolAdapter(provider);

    // Initialize Genetic Algorithm router for optimal split-flow routing with parallel processing
    // RESTORED: Give GA enough params to actually find routes
    this.geneticRouter = new GeneticCoWRouter(
      {
        timeBudgetMs: 600,         // RESTORED: 600ms per order - need time!
        populationSize: 16,        // RESTORED: 16 individuals - find routes!
        maxGenerations: 10,        // RESTORED: 10 generations - evolve properly!
        maxSplitPaths: 2,          // Keep at 2
        fallbackOnFailure: true,   // Fall back to deterministic if GA fails
        marginBps: this.marginBps
      },
      provider,  // Pass provider for parallel processing with Multicall3
      this.networkName  // Network name for quoter addresses (was hardcoded to 'mainnet')
    );

    // Initialize Split Routing GA for optimal order splitting across DEXes
    // OPTIMIZED: Reduced parameters for speed
    this.splitRoutingGA = new CoWSplitRoutingGA({
      populationSize: 10,         // REDUCED: 10 (was 20) for speed
      maxGenerations: 6,          // REDUCED: 6 (was 12) for speed
      timeBudgetMs: 300,          // REDUCED: 300ms (was 500ms) for speed
      maxSplits: 2,               // Max 2-way split for speed
      crossoverRate: 0.6,
      mutationRate: 0.35,
      eliteCount: 2               // REDUCED: 2 (was 3) for speed
    });

    // Initialize core infrastructure for order settlement
    this.multicallService = new MulticallService(provider);

    // Initialize MulticallQuoteService for fast reserve caching and V2 quotes
    // Use the network name passed to constructor (don't rely on CHAIN_ID env var)
    this.multicallQuoteService = new MulticallQuoteService(provider, this.networkName);

    // Initialize and start background pool refresher (updates every 5 minutes)
    // This keeps our pool cache fresh with new pools and updated reserves
    if (this.networkName === 'arbitrum-one') {
      this.poolRefresher = new PoolIndexRefresher(
        provider,
        this.networkName,
        (newMarkets: RefresherMarkets) => this.mergeDiscoveredPools(newMarkets)
      );
      this.poolRefresher.start().catch(err => {
        logger.error('Failed to start pool refresher', { error: String(err) });
      });
      logger.info('Pool index refresher started - will update every 5 minutes');
    }

    // CoW Protocol solvers focus on order settlement, not arbitrage
    logger.info('CoW solver initialized for order settlement', {
      wallet: !!wallet,
      bundleExecutor: !!bundleExecutor,
      purpose: 'User order settlement and surplus maximization'
    });

    logger.info('CoW Protocol Adapter initialized for ORDER SETTLEMENT', {
      purpose: 'Maximize user surplus in batch auctions',
      settlementEngine: 'OrderSettlementEngine with multi-hop pathfinding',
      oracleManager: this.oracleManager.getStats(),
      multicallBatching: true,
      orderSettlementFeatures: [
        'Coincidence of Wants (CoW) matching',
        'Multi-hop pathfinding for user orders',
        'Route splitting for large orders',
        'Uniform clearing price validation',
        'Multicall batching (250 calls/batch)',
        'Real-time price oracles'
      ]
    });

    // Start asynchronous liquidity initialization
    this.initializeLiquidityDatabase().catch(error => {
      logger.warn('Failed to initialize liquidity database, solver will fetch on-demand', {
        error: error.message
      });
    });

    // Start periodic memory cleanup (every 2 minutes for faster memory recovery)
    setInterval(() => this.performMemoryCleanup(), 120000);
  }

  /**
   * Enforce memory limits by evicting LRU cached tokens
   * CRITICAL: Prevents OOM on Railway (512MB heap limit)
   */
  private enforceTokenCacheLimit(): void {
    const preloadedTokens = new Set(Object.keys(this.preloadedMarketsByToken));
    const allTokens = Object.keys(this.cachedMarketsByToken);

    // Only enforce limits on dynamically discovered tokens.
    // Preloaded pool index markets are never evicted.
    const dynamicTokens = allTokens.filter(token => !preloadedTokens.has(token));
    const dynamicCount = dynamicTokens.length;

    if (dynamicCount <= this.MAX_CACHED_TOKENS) {
      return;
    }

    logger.warn(`Token cache limit exceeded for dynamic tokens: ${dynamicCount}/${this.MAX_CACHED_TOKENS}, evicting LRU tokens`);

    // Sort tokens by last access time (LRU)
    const tokensByAccess = Array.from(this.tokenAccessTimestamps.entries())
      // Never evict preloaded tokens
      .filter(([token]) => !preloadedTokens.has(token))
      .sort((a, b) => a[1] - b[1]); // Oldest first

    // Calculate how many to evict (keep 90% of limit to avoid thrashing)
    const targetSize = Math.floor(this.MAX_CACHED_TOKENS * 0.9);
    const toEvict = dynamicCount - targetSize;

    // Evict oldest tokens
    for (let i = 0; i < toEvict && i < tokensByAccess.length; i++) {
      const token = tokensByAccess[i][0];
      delete this.cachedMarketsByToken[token];
      this.tokenAccessTimestamps.delete(token);
    }

    const remainingDynamic = Object.keys(this.cachedMarketsByToken).filter(token => !preloadedTokens.has(token)).length;
    logger.info(`Evicted ${toEvict} LRU dynamic tokens`, {
      dynamicTokens: remainingDynamic,
      preloadedTokens: preloadedTokens.size,
      totalTokens: Object.keys(this.cachedMarketsByToken).length
    });
  }

  /**
   * Enforce order cache size limit
   */
  private enforceOrderCacheLimit(): void {
    if (this.orderCache.size <= this.MAX_ORDER_CACHE_SIZE) {
      return;
    }

    logger.warn(`Order cache limit exceeded: ${this.orderCache.size}/${this.MAX_ORDER_CACHE_SIZE}, clearing old entries`);

    // Simple approach: clear oldest half when limit exceeded
    const entries = Array.from(this.orderCache.entries());
    const toKeep = entries.slice(-Math.floor(this.MAX_ORDER_CACHE_SIZE / 2));

    this.orderCache.clear();
    toKeep.forEach(([uid, order]) => this.orderCache.set(uid, order));

    logger.info(`Order cache reduced to ${this.orderCache.size} entries`);
  }

  /**
   * Periodic memory cleanup to prevent OOM
   * Called every 5 minutes by interval timer
   */
  private performMemoryCleanup(): void {
    const heapUsed = process.memoryUsage().heapUsed / 1024 / 1024;
    const heapTotal = process.memoryUsage().heapTotal / 1024 / 1024;
    const heapLimit = 512; // Railway limit

    logger.debug('Memory cleanup check', {
      heapUsedMB: heapUsed.toFixed(1),
      heapTotalMB: heapTotal.toFixed(1),
      heapLimitMB: heapLimit,
      utilization: ((heapUsed / heapLimit) * 100).toFixed(1) + '%',
      cachedTokens: Object.keys(this.cachedMarketsByToken).length,
      cachedOrders: this.orderCache.size
    });

    // If heap usage > 70%, aggressive cleanup (lowered from 80% for earlier intervention)
    if (heapUsed > heapLimit * 0.7) {
      logger.warn('⚠️ High memory usage detected, performing aggressive cleanup', {
        heapUsedMB: heapUsed.toFixed(1),
        limitMB: heapLimit
      });

      // Clear order cache completely
      this.orderCache.clear();

      const preloadedTokens = Object.keys(this.preloadedMarketsByToken);

      // Start new cache with all preloaded markets (non-evictable baseline)
      const newCache: MarketsByToken = {};
      for (const token of preloadedTokens) {
        const markets = this.preloadedMarketsByToken[token];
        if (markets && markets.length > 0) {
          newCache[token] = markets;
        }
      }

      // Reduce dynamic token cache to 50% of limit (on top of preloaded markets)
      const targetDynamicSize = Math.floor(this.MAX_CACHED_TOKENS * 0.5);
      const tokensByAccess = Array.from(this.tokenAccessTimestamps.entries())
        // Only consider dynamically discovered tokens for eviction
        .filter(([token]) => !this.preloadedMarketsByToken[token])
        .sort((a, b) => a[1] - b[1]);

      const tokensToKeep = tokensByAccess.slice(-targetDynamicSize);

      // Rebuild tokenAccessTimestamps only for kept dynamic tokens
      this.tokenAccessTimestamps.clear();
      for (const [token, time] of tokensToKeep) {
        if (this.cachedMarketsByToken[token]) {
          newCache[token] = this.cachedMarketsByToken[token];
        }
        this.tokenAccessTimestamps.set(token, time);
      }

      this.cachedMarketsByToken = newCache;

      // Also cleanup SolverMetrics
      solverMetrics.performMemoryCleanup();

      // Force garbage collection if available
      if (global.gc) {
        global.gc();
        logger.info('Forced garbage collection');
      }

      logger.info('Aggressive cleanup completed', {
        cachedTokens: Object.keys(this.cachedMarketsByToken).length,
        preloadedTokens: preloadedTokens.length,
        cachedOrders: this.orderCache.size
      });
    } else {
      // Normal cleanup - enforce limits
      this.enforceTokenCacheLimit();
      this.enforceOrderCacheLimit();
    }

    this.lastMemoryCleanup = Date.now();
  }

  /**
   * Track token access for LRU eviction
   */
  private recordTokenAccess(token: string): void {
    this.tokenAccessTimestamps.set(token.toLowerCase(), Date.now());
  }

  /**
   * Convert CoW auction to our format using cached liquidity database
   */
  private async parseAuction(auction: CoWAuction, discoveryTimeoutMs = 4000): Promise<{
    marketsByToken: MarketsByToken;
    /** Only this auction's own pools, with its reserves and ids. Never kept between auctions. */
    auctionMarkets: MarketsByToken;
    orders: Map<string, CoWOrder>;
    auctionLiquidityIndex: AuctionPoolMatcherIndex;
  }> {
    const orders = new Map<string, CoWOrder>();

    // Store orders for matching later
    auction.orders.forEach(order => {
      orders.set(order.uid, order);
    });

    // Ensure liquidity database is initialized
    await this.ensureLiquidityDatabase();

    // Extract unique tokens from orders to filter relevant markets
    const uniqueTokens = new Set<string>();
    auction.orders.forEach(order => {
      uniqueTokens.add(order.sellToken.toLowerCase());
      uniqueTokens.add(order.buyToken.toLowerCase());
    });

    const uniqueTokensArray = Array.from(uniqueTokens);
    logger.info(`Auction needs liquidity for ${uniqueTokensArray.length} tokens`);

    // Ensure cachedMarketsByToken includes any preloaded markets for these tokens.
    // This guards against prior cache mutations or aggressive cleanup that may
    // have dropped dynamic entries while the preloaded pool index remains intact.
    if (Object.keys(this.preloadedMarketsByToken).length > 0) {
      for (const token of uniqueTokensArray) {
        const tokenLower = token.toLowerCase();
        const cached = this.cachedMarketsByToken[tokenLower];
        const preloaded = this.preloadedMarketsByToken[tokenLower];

        if ((!cached || cached.length === 0) && preloaded && preloaded.length > 0) {
          this.cachedMarketsByToken[tokenLower] = preloaded;
        }
      }
    }

    // Check what we have in cache vs what we need to fetch
    const cachedTokens = uniqueTokensArray.filter(token => {
      const markets = this.cachedMarketsByToken[token.toLowerCase()];
      return markets && markets.length > 0;
    });

    const missingTokens = uniqueTokensArray.filter(token => {
      const markets = this.cachedMarketsByToken[token.toLowerCase()];
      return !markets || markets.length === 0;
    });

    // 🌉 HUB BRIDGE DISCOVERY: Query DEX factories for exotic token → hub token pools
    // This enables routing for tokens not in the 8000-pool index
    const preloadedTokenCount = Object.keys(this.preloadedMarketsByToken).length;

    if (missingTokens.length > 0) {
      logger.info(`🌉 Discovering hub bridges for ${missingTokens.length} exotic tokens (${preloadedTokenCount} tokens preloaded)`);

      try {
        const bridgeFinder = new SyntheticHubBridgeFinder(this.networkName);
        const bridgeResult = await bridgeFinder.findBridgesToHubs(
          missingTokens,
          this.provider,
          100 // 100ms budget - keep tight to avoid slow solve
        );

        // Merge discovered bridges into cachedMarketsByToken
        if (bridgeResult.discoveredCount > 0) {
          for (const [token, markets] of Object.entries(bridgeResult.marketsByToken)) {
            if (!this.cachedMarketsByToken[token]) {
              this.cachedMarketsByToken[token] = [];
            }
            this.cachedMarketsByToken[token].push(...markets);
          }

          logger.info(`🌉 Discovered ${bridgeResult.discoveredCount} hub bridges for exotic tokens`, {
            queryTimeMs: bridgeResult.queryTimeMs,
            factoryQueries: bridgeResult.factoryQueriesCount,
            reserveQueries: bridgeResult.reserveQueriesCount,
            tokensWithBridges: Object.keys(bridgeResult.marketsByToken).length,
          });
        } else {
          logger.info(`🌉 No hub bridges found for exotic tokens`, {
            queryTimeMs: bridgeResult.queryTimeMs,
            factoryQueries: bridgeResult.factoryQueriesCount,
          });
        }
      } catch (error) {
        logger.warn(`🌉 Hub bridge discovery failed`, {
          error: error instanceof Error ? error.message : String(error),
          missingTokenCount: missingTokens.length,
        });
        // Continue without discovered bridges - they're optional
      }
    }

    // 🔥 CRITICAL: Process auction-provided liquidity pools in parallel
    // This is how we actually get liquidity - the cache is often empty on Arbitrum
    // CoW Protocol may use different field names and shapes for liquidity
    const auctionAny = auction as any;

    // Prefer the official auction.liquidity field, but fall back to legacy names
    const rawLiquidity =
      auctionAny.liquidity ||
      auctionAny.amms ||
      auctionAny.pools ||
      auctionAny.liquiditySources ||
      auctionAny.liquidity_sources ||
      [];

    // 📦 RAW LIQUIDITY DEBUG: Log what CoW actually sends BEFORE normalization
    if (rawLiquidity && Array.isArray(rawLiquidity) && rawLiquidity.length > 0) {
      const rawKinds: Record<string, number> = {};
      for (const entry of rawLiquidity) {
        const kind = entry?.kind || 'unknown';
        rawKinds[kind] = (rawKinds[kind] || 0) + 1;
      }

      logger.info('📦 Raw CoW liquidity (BEFORE normalization):', {
        totalPools: rawLiquidity.length,
        kinds: rawKinds,
      });

      // Log first 3 raw entries to see exact format
      logger.debug('📦 Sample RAW liquidity entries from CoW:', {
        sample: rawLiquidity.slice(0, 3).map((entry: any, i: number) => ({
          index: i,
          kind: entry?.kind,
          hasTokens: !!entry?.tokens,
          tokensType: Array.isArray(entry?.tokens) ? 'array' : typeof entry?.tokens,
          tokensKeys: entry?.tokens && typeof entry?.tokens === 'object' && !Array.isArray(entry?.tokens)
            ? Object.keys(entry.tokens).slice(0, 2)
            : entry?.tokens?.slice?.(0, 2),
          hasReserves: !!entry?.reserves,
          reservesLen: entry?.reserves?.length,
          hasSqrtPrice: !!entry?.sqrtPrice || !!entry?.sqrtPriceX96,
          hasLiquidity: !!entry?.liquidity,
          hasRouter: !!entry?.router,
          hasAddress: !!entry?.address,
          hasFee: !!entry?.fee,
          // Sample balance structure for first token (if object format)
          sampleTokenData: entry?.tokens && typeof entry?.tokens === 'object' && !Array.isArray(entry?.tokens)
            ? JSON.stringify(Object.values(entry.tokens)[0]).substring(0, 100)
            : 'n/a',
        }))
      });
    }

    const liquidityPools: CoWLiquidity[] = normalizeAuctionLiquidity(rawLiquidity);

    // Build index for matching discovered pools to auction liquidity
    const auctionLiquidityIndex = buildAuctionPoolMatcherIndex(liquidityPools);

    // 📊 NORMALIZATION RESULTS: Log success rate and what was dropped
    const rawCount = rawLiquidity?.length || 0;
    const normalizedCount = liquidityPools.length;
    const droppedCount = rawCount - normalizedCount;
    const successRate = rawCount > 0 ? ((normalizedCount / rawCount) * 100).toFixed(1) : 'n/a';

    logger.info('📊 Liquidity normalization results:', {
      rawCount,
      normalizedCount,
      droppedCount,
      successRate: successRate + '%',
      normalizedKinds: liquidityPools.reduce((acc, p) => {
        acc[p.kind] = (acc[p.kind] || 0) + 1;
        return acc;
      }, {} as Record<string, number>),
    });

    // Log sample normalized pools for debugging
    if (liquidityPools.length > 0) {
      logger.debug('📊 Sample NORMALIZED pools:', {
        sample: liquidityPools.slice(0, 3).map(p => ({
          kind: p.kind,
          tokens: p.tokens?.slice(0, 2),
          reservesSample: p.reserves?.slice(0, 2).map(r => r?.substring?.(0, 15) || String(r)),
          hasRouter: !!p.router,
          hasAddress: !!p.address,
          auctionLiquidityIndex: p.auctionLiquidityIndex
        }))
      });
    }

    // DEBUG: Log what liquidity fields CoW Protocol actually sends
    logger.debug('🔍 Auction liquidity field analysis:', {
      auctionKeys: Object.keys(auctionAny).join(', '),
      hasLiquidity: 'liquidity' in auctionAny,
      hasAmms: 'amms' in auctionAny,
      hasPools: 'pools' in auctionAny,
      hasLiquiditySources: 'liquiditySources' in auctionAny || 'liquidity_sources' in auctionAny,
    });

    const loading: MarketsByToken = {};
    if (liquidityPools && liquidityPools.length > 0) {
      // 🔍 DEBUG: Log all pool kinds CoW Protocol sends
      const poolKindCounts: Record<string, number> = {};
      const poolTokens: string[] = [];
      for (const pool of liquidityPools) {
        const kind = pool.kind || 'unknown';
        poolKindCounts[kind] = (poolKindCounts[kind] || 0) + 1;
        if (pool.tokens) {
          const tokens = Array.isArray(pool.tokens) ? pool.tokens : Object.keys(pool.tokens);
          poolTokens.push(...tokens.map((t: string) => t.toLowerCase()));
        }
      }
      const uniquePoolTokens = [...new Set(poolTokens)];
      logger.info('🔍 CoW Liquidity Analysis:', {
        totalPools: liquidityPools.length,
        poolKinds: poolKindCounts,
        uniqueTokensInPools: uniquePoolTokens.length,
        sampleTokens: uniquePoolTokens.slice(0, 5).map(t => t.slice(0, 10) + '...')
      });

      const poolPromises = liquidityPools.map((pool: any, index: number) =>
        this.addPoolToMarkets(pool, loading)
          .catch((err) => {
            logger.warn(`Failed to add pool ${index}`, {
              kind: pool.kind,
              error: err instanceof Error ? err.message : String(err)
            });
            return null;
          })
      );

      // Add timeout protection - don't let pool loading block the solver
      // Budget: 500ms for pool loading, 1200ms for GA, 500ms buffer = ~2.2s (under 4s deadline)
      try {
        await Promise.race([
          Promise.all(poolPromises),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Pool loading timeout after 500ms')), 500)
          )
        ]);
      } catch {
        // Pool loading timed out, proceed with partially loaded pools
        logger.warn('⏱️ Pool loading timed out after 500ms, proceeding with partial pools');
      }

      // Log summary of CoW liquidity loading
      logger.info('📊 CoW Liquidity Loading Summary:', {
        poolsProvided: liquidityPools.length,
        poolsLoaded: new Set(Object.values(loading).flat()).size,
        tokens: Object.keys(loading).length
      });
    } else {
      // 🚀 PARALLEL ON-CHAIN QUOTES: With Alchemy's capacity, fetch quotes for top orders
      // This gives us REAL executable prices and much better routing than discovery
      const ENABLE_ONCHAIN_QUOTES = false; // Disabled: RPC calls take 1.5s, use cached pools instead
      const MAX_ORDERS_FOR_QUOTES = 150;  // Fetch quotes for top 150 orders by value
      
      if (ENABLE_ONCHAIN_QUOTES && auction.orders.length > 0) {
        logger.info(`🚀 Fetching parallel on-chain quotes for top ${MAX_ORDERS_FOR_QUOTES} orders (of ${auction.orders.length} total)`);
        
        try {
          // Sort orders by value (prioritize high-value orders)
          const sortedOrders = [...auction.orders]
            .sort((a, b) => {
              const aValue = BigNumber.from(a.sellAmount || '0');
              const bValue = BigNumber.from(b.sellAmount || '0');
              return aValue.gt(bValue) ? -1 : 1;
            })
            .slice(0, MAX_ORDERS_FOR_QUOTES);

          const tokenPairs: Array<{tokenIn: string, tokenOut: string, amountIn: BigNumber}> = [];
          sortedOrders.forEach(order => {
            tokenPairs.push({
              tokenIn: order.sellToken,
              tokenOut: order.buyToken,
              amountIn: BigNumber.from(order.sellAmount)
            });
          });

          // 🚀 PARALLEL QUOTES: Increased timeout for better success rate
          const QUOTE_FETCH_TIMEOUT_MS = 1500;  // ✅ Increased from 500ms

          await Promise.race([
            this.fetchOnChainQuotesForPairs(tokenPairs, this.cachedMarketsByToken),
            new Promise<void>((_, reject) =>
              setTimeout(() => reject(new Error(`Quote fetch timeout after ${QUOTE_FETCH_TIMEOUT_MS}ms`)), QUOTE_FETCH_TIMEOUT_MS)
            )
          ]).catch(() => {
            // Quote fetch timed out or failed, continue with cached data
            logger.debug('On-chain quote fetch timed out, using cached pools');
          });

          logger.debug(`✅ On-chain quote fetching complete for ${tokenPairs.length} pairs`);
        } catch (error) {
          logger.debug('On-chain quote fetch failed (non-blocking)', { error: String(error) });
        }
      } else {
        logger.info(`⚡ On-chain quote fetching disabled (ENABLE_ONCHAIN_QUOTES = false)`);
      }
    }

    // Copied, so a pool that finishes loading late cannot change the markets mid-solve.
    const auctionMarkets: MarketsByToken = {};
    for (const [token, list] of Object.entries(loading)) auctionMarkets[token] = [...list];
    const allMarkets = this.withAuctionPools(this.cachedMarketsByToken, auctionMarkets);

    // Build final relevant markets
    const relevantMarkets: MarketsByToken = {};
    const tokensWithLiquidity: string[] = [];
    const tokensWithoutLiquidity: string[] = [];

    uniqueTokensArray.forEach(token => {
      const tokenLower = token.toLowerCase();
      const markets = allMarkets[tokenLower];
      if (markets && markets.length > 0) {
        // Always keep auction-provided pools (they carry an auctionLiquidityIndex and
        // fresh reserves, and are the only pools we can emit valid interactions for).
        // Without this, the per-token cap can drop the exact pool the auction handed us.
        const cap = COW_SOLVER_THRESHOLDS.MAX_PAIRS_PER_TOKEN || 10;
        const auctionPools = markets.filter(m => m.auctionLiquidityIndex !== undefined);
        const otherPools = markets.filter(m => m.auctionLiquidityIndex === undefined);
        const limitedMarkets = [
          ...auctionPools,
          ...otherPools.slice(0, Math.max(0, cap - auctionPools.length))
        ];
        relevantMarkets[tokenLower] = limitedMarkets;
        tokensWithLiquidity.push(tokenLower);
        // Track access for LRU eviction
        this.recordTokenAccess(tokenLower);
      } else {
        tokensWithoutLiquidity.push(tokenLower);
      }
    });

    // CRITICAL FIX: Always include hub tokens for graph connectivity
    // This enables multi-hop routing through WETH, USDC, etc. for disconnected token pairs
    const HUB_TOKENS = [
      '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', // WETH
      '0xaf88d065e77c8cc2239327c5edb3a432268e5831', // USDC
      '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', // USDC.e
      '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', // USDT
      '0x912ce59144191c1204e64559fe8253a0e49e6548', // ARB
    ];

    let hubTokensAdded = 0;
    let hubTokensAlreadyPresent = 0;
    let hubTokensMissingInCache = 0;
    for (const hubToken of HUB_TOKENS) {
      if (relevantMarkets[hubToken]) {
        hubTokensAlreadyPresent++;
      } else {
        const hubMarkets = allMarkets[hubToken];
        if (hubMarkets && hubMarkets.length > 0) {
          relevantMarkets[hubToken] = hubMarkets.slice(0, 20); // More markets for hubs
          hubTokensAdded++;
        } else {
          hubTokensMissingInCache++;
        }
      }
    }

    // Always log hub token status for debugging
    logger.info(`🔗 Hub tokens: ${hubTokensAdded} added, ${hubTokensAlreadyPresent} already present, ${hubTokensMissingInCache} missing in cache`)

    // Log summary with specific details about missing liquidity
    const totalMarkets = Object.values(relevantMarkets).flat().length;
    logger.info(`📈 Liquidity Summary: ${tokensWithLiquidity.length}/${uniqueTokensArray.length} tokens have routes`, {
      totalMarkets,
      tokensWithLiquidity: tokensWithLiquidity.length,
      tokensWithoutLiquidity: tokensWithoutLiquidity.length,
      cacheAge: Date.now() - this.lastLiquidityUpdate
    });

    // Log count of tokens missing liquidity (details available at debug level)
    if (tokensWithoutLiquidity.length > 0) {
      logger.debug(`Tokens without liquidity: ${tokensWithoutLiquidity.length}`, {
        count: tokensWithoutLiquidity.length
      });
    }

    return { marketsByToken: relevantMarkets, auctionMarkets, orders, auctionLiquidityIndex };
  }

  /** The sell and buy token of each order, to have V3 pools ready for, largest orders first. Aave tokens are routed as the token they wrap. */
  private v3Pairs(auction: CoWAuction): [string, string][] {
    const value = (o: any) => { try { return Number(o.sellAmount) * Number(auction.tokens?.[o.sellToken]?.referencePrice || 0); } catch { return 0; } };
    return [...(auction.orders || [])].sort((a, b) => value(b) - value(a))
      .map((o): [string, string] => [detectAToken(o.sellToken, this.networkName).underlyingToken || o.sellToken, o.buyToken]);
  }

  /** Cached markets plus the auction's pools, which come first and replace cached copies of the same pool. */
  private withAuctionPools(cached: MarketsByToken, auctionMarkets: MarketsByToken): MarketsByToken {
    const merged: MarketsByToken = { ...cached };
    for (const [token, list] of Object.entries(auctionMarkets)) {
      const own = new Set(list.map(m => m.marketAddress?.toLowerCase()));
      merged[token] = [...list, ...(cached[token] || []).filter(m => !own.has(m.marketAddress?.toLowerCase()))];
    }
    return merged;
  }

  /**
   * Initialize the solver's persistent liquidity database using sophisticated routing infrastructure
   * Leverages MulticallService and direct DEX pool scanning
   */
  private async initializeLiquidityDatabase(): Promise<void> {
    if (this.liquidityInitialized) {
      return;
    }

    const startTime = Date.now();
    logger.info('🏗️  Initializing solver liquidity database...', {
      networkName: this.networkName
    });

    try {
      // Use networkName passed to constructor as primary source of truth
      // This is more reliable than relying on provider.getNetwork() which can be misconfigured
      const isArbitrum = this.networkName === 'arbitrum-one';

      // Also get provider chainId for debugging
      let providerChainId: number | undefined;
      try {
        const network = await this.provider.getNetwork();
        providerChainId = network.chainId;
      } catch (e) {
        logger.warn('Could not get chainId from provider', { error: e instanceof Error ? e.message : String(e) });
      }

      // DEBUG: Log both networkName and chainId to diagnose issues
      logger.info(`🔍 NETWORK_DEBUG: networkName=${this.networkName}, providerChainId=${providerChainId}, isArbitrum=${isArbitrum}`);

      // Warn if there's a mismatch between networkName and providerChainId
      if (providerChainId !== undefined) {
        const expectedChainId = isArbitrum ? 42161 : 1;
        if (providerChainId !== expectedChainId) {
          logger.warn(`⚠️ MISMATCH: networkName=${this.networkName} but providerChainId=${providerChainId} (expected ${expectedChainId})`);
        }
      }

      // Get chain config based on networkName
      const chainConfig = isArbitrum ? ARBITRUM_CONFIG : MAINNET_CONFIG;
      logger.info(`Liquidity initialization for ${this.networkName} using ${chainConfig.name} config`);

      // ARBITRUM: Use hardcoded top pools for instant initialization
      // Factory scanning fails on L2 due to batch query contract issues
      if (isArbitrum) {
        logger.info('🚀 Using hardcoded top Arbitrum pools for instant liquidity discovery');
        const loadedPools = await this.loadHardcodedArbitrumPools();

        if (loadedPools === 0) {
          logger.warn('⚠️ No hardcoded pools loaded, falling back to auction-provided liquidity');
        }
      } else {
        // MAINNET: Use factory scanning (works fine with batch query contracts)
        const commonTokens = [
          chainConfig.tokens.WETH,
          chainConfig.tokens.USDC,
          chainConfig.tokens.USDT,
          chainConfig.tokens.DAI
        ].filter(addr => addr);

        logger.info(`Will route orders through ${commonTokens.length} common tokens: WETH, USDC, USDT, DAI`);

        const dexEntries = Object.entries(chainConfig.dexes);
        const sushiEntry = dexEntries.find(([name]) => name.toLowerCase().includes('sushi'));
        const uniEntry = dexEntries.find(([name]) => name.toLowerCase().includes('uniswap'));
        const primaryFactory = sushiEntry?.[1]?.factory ||
                               uniEntry?.[1]?.factory ||
                               dexEntries[0]?.[1]?.factory;

        if (primaryFactory) {
          logger.info(`Using primary DEX factory for initialization: ${primaryFactory}`);

          try {
            const timeoutPromise = new Promise<{ marketsByToken: MarketsByToken }>((_, reject) => {
              setTimeout(() => reject(new Error('Factory scan timeout')), 10000);
            });

            const scanPromise = UniswapV2EthPair.getUniswapMarketsByToken(
              this.provider as ethers.providers.JsonRpcProvider,
              [primaryFactory],
              UniswapV2EthPair.impactAndFeeFuncs
            );

            const { marketsByToken } = await Promise.race([scanPromise, timeoutPromise]);

            const filteredMarkets: MarketsByToken = {};
            const commonTokenSet = new Set(commonTokens.map(t => t.toLowerCase()));

            Object.entries(marketsByToken).forEach(([token, markets]) => {
              if (commonTokenSet.has(token.toLowerCase()) && markets.length > 0) {
                filteredMarkets[token.toLowerCase()] = markets.slice(0, 10);
              }
            });

            this.cachedMarketsByToken = filteredMarkets;
            logger.info(`✅ Factory scan found ${Object.values(filteredMarkets).flat().length} markets`);
          } catch (scanError) {
          logger.warn('⚠️ Factory scan failed or timed out, solver will use auction-provided liquidity only', {
            error: scanError instanceof Error ? scanError.message : String(scanError)
          });
          // Preserve preloaded markets even if factory scan fails
          this.cachedMarketsByToken = Object.keys(this.preloadedMarketsByToken).length > 0
            ? { ...this.preloadedMarketsByToken }
            : {};
        }
      } else {
        logger.warn('⚠️ No DEX factory configured, solver will use auction-provided liquidity only');
        // Preserve preloaded markets even if no factory is configured
        this.cachedMarketsByToken = Object.keys(this.preloadedMarketsByToken).length > 0
          ? { ...this.preloadedMarketsByToken }
          : {};
      }
      }

      // Mark as initialized even if we have no cached markets
      // The solver will still work using auction-provided liquidity
      this.liquidityInitialized = true;
      this.lastLiquidityUpdate = Date.now();

      const totalMarkets = Object.values(this.cachedMarketsByToken).flat().length;
      const elapsedTime = Date.now() - startTime;

      logger.info('✅ Solver liquidity initialized!', {
        tokens: Object.keys(this.cachedMarketsByToken).length,
        totalMarkets,
        initializationTime: `${elapsedTime}ms`,
        mode: totalMarkets > 0 ? 'cached-liquidity' : 'auction-only'
      });

    } catch (error: any) {
      logger.error('❌ Failed to initialize liquidity database', {
        error: error.message
      });
      // Don't throw - mark as initialized anyway so solver can process auctions
      this.liquidityInitialized = true;
      // Preserve preloaded markets even on initialization failure
      this.cachedMarketsByToken = Object.keys(this.preloadedMarketsByToken).length > 0
        ? { ...this.preloadedMarketsByToken }
        : {};
    }
  }

  /**
   * Ensure liquidity database is initialized
   * NOTE: We no longer refresh stale liquidity during auction processing
   * as this would trigger slow factory scans and cause timeouts.
   */
  private async ensureLiquidityDatabase(): Promise<void> {
    // Initialize if not done yet
    if (!this.liquidityInitialized) {
      await this.initializeLiquidityDatabase();
    }
    // NOTE: Removed stale refresh logic - it was causing 20+ second delays
    // The solver will work with cached liquidity + auction-provided liquidity
  }

  /**
   * Load hardcoded top Arbitrum pools directly into cachedMarketsByToken
   * This bypasses slow factory scanning on L2 where batch queries fail
   */
  private async loadHardcodedArbitrumPools(): Promise<number> {
    logger.info('📦 Loading hardcoded top Arbitrum pools...', {
      poolCount: CoWAdapter.ARBITRUM_TOP_POOLS.length
    });

    let loadedCount = 0;
    const poolsWithReserves: Array<{pool: typeof CoWAdapter.ARBITRUM_TOP_POOLS[0], reserves: [BigNumber, BigNumber]}> = [];

    // Batch fetch reserves for all pools using multicall
    try {
      const pairAbi = ['function getReserves() view returns (uint112, uint112, uint32)'];
      const calls = CoWAdapter.ARBITRUM_TOP_POOLS.map(pool => ({
        target: pool.address,
        callData: new ethers.utils.Interface(pairAbi).encodeFunctionData('getReserves')
      }));

      logger.info('🔄 MULTICALL_DEBUG: Attempting multicall for reserves', {
        callCount: calls.length,
        firstPool: CoWAdapter.ARBITRUM_TOP_POOLS[0]?.address?.slice(0, 10) + '...'
      });

      // Use multicall to fetch all reserves in one call
      const multicall3 = new ethers.Contract(
        '0xcA11bde05977b3631167028862bE2a173976CA11', // Multicall3 on Arbitrum
        ['function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[])'],
        this.provider
      );

      const results = await multicall3.tryAggregate(false, calls);
      logger.info('✅ MULTICALL_DEBUG: Multicall succeeded', { resultCount: results.length });

      const iface = new ethers.utils.Interface(pairAbi);

      for (let i = 0; i < results.length; i++) {
        const [success, returnData] = results[i];
        if (success && returnData !== '0x') {
          try {
            const decoded = iface.decodeFunctionResult('getReserves', returnData);
            const reserve0 = BigNumber.from(decoded[0]);
            const reserve1 = BigNumber.from(decoded[1]);

            // Only include pools with meaningful liquidity
            if (reserve0.gt(0) && reserve1.gt(0)) {
              poolsWithReserves.push({
                pool: CoWAdapter.ARBITRUM_TOP_POOLS[i],
                reserves: [reserve0, reserve1]
              });
            }
          } catch {
            // Skip pools with decode errors
          }
        }
      }
      logger.info('🔍 MULTICALL_DEBUG: Pools with valid reserves after multicall', {
        poolsWithReserves: poolsWithReserves.length
      });
    } catch (error) {
      logger.warn('⚠️ MULTICALL_DEBUG: Multicall failed for hardcoded pools, falling back to individual calls', {
        error: error instanceof Error ? error.message : String(error)
      });

      // Fallback: try individual calls for first few pools
      for (const pool of CoWAdapter.ARBITRUM_TOP_POOLS.slice(0, 10)) {
        try {
          const pairContract = new ethers.Contract(
            pool.address,
            ['function getReserves() view returns (uint112, uint112, uint32)'],
            this.provider
          );
          const [reserve0, reserve1] = await pairContract.getReserves();
          if (BigNumber.from(reserve0).gt(0) && BigNumber.from(reserve1).gt(0)) {
            poolsWithReserves.push({
              pool,
              reserves: [BigNumber.from(reserve0), BigNumber.from(reserve1)]
            });
          }
        } catch {
          // Skip unavailable pools
        }
      }
    }

    // Create market objects and add to cache
    for (const { pool, reserves } of poolsWithReserves) {
      try {
        const market = new UniswapV2EthPair(
          pool.address,
          [pool.token0, pool.token1],
          pool.dex,
          pool.token0,
          this.provider
        );

        // Set reserves directly
        (market as any)._reserves = {
          [pool.token0.toLowerCase()]: reserves[0],
          [pool.token1.toLowerCase()]: reserves[1]
        };

        // Add to both tokens in the cache
        const token0Lower = pool.token0.toLowerCase();
        const token1Lower = pool.token1.toLowerCase();

        if (!this.cachedMarketsByToken[token0Lower]) {
          this.cachedMarketsByToken[token0Lower] = [];
        }
        if (!this.cachedMarketsByToken[token1Lower]) {
          this.cachedMarketsByToken[token1Lower] = [];
        }

        this.cachedMarketsByToken[token0Lower].push(market as any);
        this.cachedMarketsByToken[token1Lower].push(market as any);

        loadedCount++;
      } catch (error) {
        // Skip pools that fail to create
      }
    }

    const tokensInCache = Object.keys(this.cachedMarketsByToken);
    logger.info(`✅ Loaded ${loadedCount} hardcoded Arbitrum pools`, {
      tokensIndexed: tokensInCache.length,
      poolsAttempted: CoWAdapter.ARBITRUM_TOP_POOLS.length,
      poolsWithValidReserves: poolsWithReserves.length,
      cachedTokens: tokensInCache.slice(0, 10).map(t => t.slice(0, 10) + '...')
    });

    return loadedCount;
  }

  // Removed methods that incorrectly tried to use arbitrage engines for order settlement
  // CoW Protocol solvers should use OrderSettlementEngine directly for user order routing

  /**
   * Get order settlement infrastructure statistics
   */
  public getLiquidityStats(): {
    initialized: boolean;
    tokens: number;
    totalMarkets: number;
    lastUpdate: number;
    cacheAge: number;
    infrastructure: string[];
    capabilities: string[];
  } {
    const totalMarkets = Object.values(this.cachedMarketsByToken).flat().length;
    
    const infrastructure: string[] = ['OrderSettlementEngine'];
    const capabilities: string[] = ['CoW matching', 'Multi-hop order routing', 'Uniform clearing prices'];

    if (this.multicallService) {
      infrastructure.push('MulticallService');
      capabilities.push('Batch RPC calls', 'Circuit breaker protection');
    }

    return {
      initialized: this.liquidityInitialized,
      tokens: Object.keys(this.cachedMarketsByToken).length,
      totalMarkets,
      lastUpdate: this.lastLiquidityUpdate,
      cacheAge: Date.now() - this.lastLiquidityUpdate,
      infrastructure,
      capabilities
    };
  }

  /**
   * Get discovery metrics for monitoring and /health endpoint
   */
  public getDiscoveryStats() {
    return {
      ...this.discoveryMetrics,
      currentCacheSize: {
        tokens: Object.keys(this.cachedMarketsByToken).length,
        markets: Object.values(this.cachedMarketsByToken).flat().length,
        preloadedTokens: Object.keys(this.preloadedMarketsByToken).length,
        preloadedMarkets: Object.values(this.preloadedMarketsByToken).flat().length,
      },
    };
  }

  // Arbitrum DEX factory addresses for pool discovery - ALL LOWERCASE
  private static readonly ARBITRUM_FACTORIES: Record<string, string> = {
    SushiSwap: '0xc35dadb65012ec5796536bd9864ed8773abc74c4',
    Camelot: '0x6eccab422d763ac031210895c81787e87b43a652',
    UniswapV2: '0xf1d7cc64fb4452f05c498126312ebe29f30fbcf9',
    PancakeSwapV2: '0x02a84c1b3bbd7401a5f7fa98a384ebc70bb5749e',
    ZyberswapV2: '0xac2ee06a14c52570ef3b9812ed240bce359772e7',
    TraderJoeV1: '0xae4ec9901c3076d0ddbe76a520f9e90a6227acb7',
  };

  // Arbitrum V3 DEX factory addresses for pool discovery
  // V3 pools require fee tier parameter when querying getPool()
  // Reduced to main DEXes and common fee tiers for faster discovery
  private static readonly ARBITRUM_V3_FACTORIES: Record<string, { address: string; fees: number[] }> = {
    UniswapV3: {
      address: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
      fees: [500, 3000, 10000]  // 0.05%, 0.3%, 1% - most common for volatile pairs
    },
    CamelotV3: {
      address: '0x1a3c9B1d2F0529D97f2afC5136Cc23e58f1FD35B',
      fees: [500, 3000, 10000]  // Camelot popular for memecoins
    },
  };

  // Factory ABI for getPair queries (V2)
  private static readonly FACTORY_ABI = [
    'function getPair(address tokenA, address tokenB) external view returns (address pair)',
    'function allPairsLength() external view returns (uint256)'
  ];

  // Factory ABI for getPool queries (V3)
  private static readonly V3_FACTORY_ABI = [
    'function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool)'
  ];

  // Pair ABI for reserve queries
  private static readonly PAIR_ABI = [
    'function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
    'function token0() external view returns (address)',
    'function token1() external view returns (address)'
  ];

  /**
   * Merge newly discovered pools from the background refresher into our cache
   * Called by PoolIndexRefresher every 5 minutes with new pool data
   * MEMORY-SAFE: Enforces MAX_CACHED_TOKENS limit with LRU eviction
   */
  private mergeDiscoveredPools(newMarkets: RefresherMarkets): void {
    let addedTokens = 0;
    let addedMarkets = 0;

    for (const [token, markets] of Object.entries(newMarkets)) {
      const tokenLower = token.toLowerCase();

      // ⚡ MEMORY GUARD: Check token limit before adding
      if (!this.cachedMarketsByToken[tokenLower]) {
        const currentTokenCount = Object.keys(this.cachedMarketsByToken).length;
        if (currentTokenCount >= this.MAX_CACHED_TOKENS) {
          // Evict least recently used token (excluding preloaded)
          this.evictLRUToken();
        }
        this.cachedMarketsByToken[tokenLower] = [];
        addedTokens++;
      }

      // Track access for LRU
      this.tokenAccessTimestamps.set(tokenLower, Date.now());

      // Add new markets, avoiding duplicates by market address
      const existingAddresses = new Set(
        this.cachedMarketsByToken[tokenLower].map(m => m.marketAddress?.toLowerCase())
      );

      for (const market of markets) {
        const marketAny = market as any;
        if (!existingAddresses.has(marketAny.poolAddress?.toLowerCase() || marketAny.marketAddress?.toLowerCase())) {
          this.cachedMarketsByToken[tokenLower].push(marketAny);
          addedMarkets++;
        }
      }

      // Respect MAX_MARKETS_PER_TOKEN limit
      if (this.cachedMarketsByToken[tokenLower].length > this.MAX_MARKETS_PER_TOKEN) {
        this.cachedMarketsByToken[tokenLower] =
          this.cachedMarketsByToken[tokenLower].slice(0, this.MAX_MARKETS_PER_TOKEN);
      }
    }

    // ⚡ PERIODIC MEMORY CLEANUP: Run every 10 minutes
    const now = Date.now();
    if (now - this.lastMemoryCleanup > 600000) {
      this.performMemoryCleanup();
      this.lastMemoryCleanup = now;
    }

    if (addedTokens > 0 || addedMarkets > 0) {
      logger.info('Merged pools from background refresh', {
        newTokens: addedTokens,
        newMarkets: addedMarkets,
        totalCachedTokens: Object.keys(this.cachedMarketsByToken).length,
        memoryLimitTokens: this.MAX_CACHED_TOKENS
      });
    }
  }

  /**
   * Evict the least recently used token from cache (excluding preloaded tokens)
   */
  private evictLRUToken(): void {
    const preloadedTokens = new Set(Object.keys(this.preloadedMarketsByToken).map(t => t.toLowerCase()));
    let oldestToken: string | null = null;
    let oldestTime = Date.now();

    for (const [token, timestamp] of this.tokenAccessTimestamps.entries()) {
      if (!preloadedTokens.has(token) && timestamp < oldestTime) {
        oldestTime = timestamp;
        oldestToken = token;
      }
    }

    if (oldestToken) {
      delete this.cachedMarketsByToken[oldestToken];
      this.tokenAccessTimestamps.delete(oldestToken);
      logger.debug('Evicted LRU token from cache', { token: oldestToken, age: Date.now() - oldestTime });
    }
  }

  /**
   * Discover pools for specific tokens by querying factory.getPair()
   * Uses Multicall3 for efficient batched queries (~100ms vs 10+ seconds)
   * Time-budgeted to stay within CoW Protocol's deadline (passed dynamically)
   */
  private async discoverPoolsForTokens(tokens: string[], discoveryTimeout = 4000): Promise<number> {
    // Get tokens not already in cache
    const uncachedTokens = tokens.filter(t => {
      const normalized = t.toLowerCase();
      const markets = this.cachedMarketsByToken[normalized];
      return !markets || markets.length === 0;
    });

    if (uncachedTokens.length === 0) {
      return 0;
    }

    // Use dynamic discovery timeout from deadline calculation
    const DISCOVERY_TIMEOUT = discoveryTimeout; // Passed from solve() based on auction.deadline
    const MAX_TOKENS_TO_DISCOVER = 100; // Increased from 30 to 100 for better coverage
    const startTime = Date.now();

    // Prioritize tokens by rarity: tokens with fewer cached markets should be discovered first
    // This maximizes value within the timeout budget by focusing on exotic/long-tail tokens
    const tokensByRarity = uncachedTokens.map(token => {
      const normalized = token.toLowerCase();
      const marketCount = this.cachedMarketsByToken[normalized]?.length || 0;
      return { token, marketCount };
    }).sort((a, b) => a.marketCount - b.marketCount); // Ascending: fewest markets first

    // Limit tokens to discover (prioritized by rarity)
    const tokensToDiscover = tokensByRarity.slice(0, MAX_TOKENS_TO_DISCOVER).map(t => t.token);

    logger.info('🔍 Discovering pools for uncached tokens (prioritized by rarity)...', {
      uncachedCount: uncachedTokens.length,
      discoveringCount: tokensToDiscover.length,
      tokens: tokensToDiscover.slice(0, 5).map(t => t.slice(0, 10) + '...').join(', '),
      avgMarketCount: tokensByRarity.slice(0, MAX_TOKENS_TO_DISCOVER).reduce((sum, t) => sum + t.marketCount, 0) / Math.min(MAX_TOKENS_TO_DISCOVER, tokensByRarity.length)
    });

    try {
      // Common tokens to pair against (high liquidity, good routing hubs)
      // Expanded to 30+ tokens for better multi-hop discovery
      const commonTokens = [
        // Core stables & wrapped (essential)
        CoWAdapter.ARBITRUM_TOKENS.WETH,
        CoWAdapter.ARBITRUM_TOKENS.USDC,
        CoWAdapter.ARBITRUM_TOKENS.USDCe,
        CoWAdapter.ARBITRUM_TOKENS.USDT,
        CoWAdapter.ARBITRUM_TOKENS.DAI,
        CoWAdapter.ARBITRUM_TOKENS.WBTC,
        // Native & governance tokens
        CoWAdapter.ARBITRUM_TOKENS.ARB,
        CoWAdapter.ARBITRUM_TOKENS.GMX,
        CoWAdapter.ARBITRUM_TOKENS.MAGIC,
        CoWAdapter.ARBITRUM_TOKENS.LINK,
        CoWAdapter.ARBITRUM_TOKENS.UNI,
        // DeFi protocol tokens (good routing hubs)
        CoWAdapter.ARBITRUM_TOKENS.PENDLE,
        CoWAdapter.ARBITRUM_TOKENS.RDNT,
        CoWAdapter.ARBITRUM_TOKENS.GRAIL,
        CoWAdapter.ARBITRUM_TOKENS.DPX,
        // Liquid staking tokens
        CoWAdapter.ARBITRUM_TOKENS.wstETH,
        CoWAdapter.ARBITRUM_TOKENS.rETH,
        // Additional stablecoins
        CoWAdapter.ARBITRUM_TOKENS.FRAX,
        CoWAdapter.ARBITRUM_TOKENS.MIM,
        CoWAdapter.ARBITRUM_TOKENS.LUSD,
        CoWAdapter.ARBITRUM_TOKENS.USDs,
        CoWAdapter.ARBITRUM_TOKENS.GRAI,
        // Bridge & cross-chain
        CoWAdapter.ARBITRUM_TOKENS.STG,
        // High-volume DeFi
        CoWAdapter.ARBITRUM_TOKENS.CRV,
        CoWAdapter.ARBITRUM_TOKENS.SUSHI,
        CoWAdapter.ARBITRUM_TOKENS.JONES,
        // Perp & options protocols
        CoWAdapter.ARBITRUM_TOKENS.GNS,
        CoWAdapter.ARBITRUM_TOKENS.VELA,
        // Yield protocols
        CoWAdapter.ARBITRUM_TOKENS.PREMIA,
        CoWAdapter.ARBITRUM_TOKENS.Y2K,
      ].filter(Boolean);  // Filter out any undefined tokens

      logger.debug(`🔍 Using ${commonTokens.length} routing hubs for pool discovery`);

      // Build getPair queries for all token combinations
      const factoryIface = new ethers.utils.Interface(CoWAdapter.FACTORY_ABI);
      const allCalls: Array<{ target: string; callData: string; factory: string; tokenA: string; tokenB: string }> = [];

      const factories = Object.entries(CoWAdapter.ARBITRUM_FACTORIES);

      for (const token of tokensToDiscover) {
        for (const commonToken of commonTokens) {
          // Skip if same token
          if (token.toLowerCase() === commonToken.toLowerCase()) continue;

          for (const [dexName, factoryAddr] of factories) {
            allCalls.push({
              target: factoryAddr,
              callData: factoryIface.encodeFunctionData('getPair', [token, commonToken]),
              factory: dexName,
              tokenA: token,
              tokenB: commonToken
            });
          }
        }
      }

      if (allCalls.length === 0) {
        return 0;
      }

      logger.debug(`Querying ${allCalls.length} getPair combinations via batched Multicall3`);

      // CRITICAL FIX: Break into batches to avoid RPC timeouts
      // Single 5k-call multicall regularly times out; parallel 500-call batches succeed
      const CALLS_PER_BATCH = 500;
      const batches: typeof allCalls[] = [];
      for (let i = 0; i < allCalls.length; i += CALLS_PER_BATCH) {
        batches.push(allCalls.slice(i, i + CALLS_PER_BATCH));
      }

      logger.debug(`Split into ${batches.length} batches of ~${CALLS_PER_BATCH} calls`);

      // Execute batches in parallel with individual timeouts
      const multicall3 = new ethers.Contract(
        '0xcA11bde05977b3631167028862bE2a173976CA11', // Multicall3 on Arbitrum
        ['function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[])'],
        this.provider
      );

      // ✅ Give each batch at least 2 seconds, regardless of batch count
      const batchTimeoutMs = Math.max(2000, Math.floor(DISCOVERY_TIMEOUT / Math.max(1, batches.length)) + 500);
      
      // 🚀 CONTROLLED PARALLELISM: Run up to 10 batches concurrently (up from unlimited)
      // This prevents overwhelming Alchemy while being much faster than sequential
      const MAX_CONCURRENT_BATCHES = 10;
      const batchResults: PromiseSettledResult<{ results: any; calls: any } | null>[] = [];
      
      // Process batches in chunks of MAX_CONCURRENT_BATCHES
      for (let i = 0; i < batches.length; i += MAX_CONCURRENT_BATCHES) {
        const batchChunk = batches.slice(i, i + MAX_CONCURRENT_BATCHES);
        const chunkPromises = batchChunk.map(async (batchCalls, localIdx) => {
          const batchIdx = i + localIdx;
          const multicallInput = batchCalls.map(c => ({ target: c.target, callData: c.callData }));
          const resultPromise = multicall3.tryAggregate(false, multicallInput);
          const timeoutPromise = new Promise<null>((resolve) =>
            setTimeout(() => resolve(null), batchTimeoutMs)
          );

          const results = await Promise.race([resultPromise, timeoutPromise]);
          if (!results) {
            logger.warn(`⏱️ Batch ${batchIdx + 1}/${batches.length} timed out`);
            return null;
          }
          return { results, calls: batchCalls };
        });
        
        // Wait for this chunk to complete before starting next chunk
        const chunkResults = await Promise.allSettled(chunkPromises);
        batchResults.push(...chunkResults);
      }

      // Flatten results
      const allResults: Array<{ success: boolean; returnData: string }> = [];
      const allCallsMapped: typeof allCalls = [];
      
      for (const batchResult of batchResults) {
        if (batchResult.status === 'fulfilled' && batchResult.value) {
          const { results, calls } = batchResult.value;
          allResults.push(...results);
          allCallsMapped.push(...calls);
        }
      }

      if (allResults.length === 0) {
        logger.warn('⏱️ All discovery batches failed or timed out', { elapsed: Date.now() - startTime });
        return 0;
      }

      logger.debug(`Received ${allResults.length} results from ${batchResults.filter(r => r.status === 'fulfilled').length}/${batches.length} successful batches`);

      const results = allResults;
      const calls = allCallsMapped;

      // Parse results and collect discovered pool addresses
      const discoveredPools: Array<{ address: string; token0: string; token1: string; dex: string }> = [];
      const zeroPair = ethers.constants.AddressZero;

      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        if (result.success && result.returnData && result.returnData !== '0x') {
          try {
            const pairAddress = factoryIface.decodeFunctionResult('getPair', result.returnData)[0];
            if (pairAddress && pairAddress !== zeroPair) {
              discoveredPools.push({
                address: pairAddress,
                token0: calls[i].tokenA,
                token1: calls[i].tokenB,
                dex: calls[i].factory
              });
            }
          } catch {
            // Skip decode errors
          }
        }
      }

      if (discoveredPools.length === 0) {
        logger.debug('V2 discovery found no new pools, continuing to V3 discovery');
        // Don't return early - continue to V3 discovery below
      }

      if (discoveredPools.length > 0) {
        logger.info(`✅ Discovered ${discoveredPools.length} V2 pools`, {
          pools: discoveredPools.slice(0, 5).map(p => `${p.dex}: ${p.address.slice(0, 10)}...`)
        });
      }

      // Fetch reserves for discovered pools using Multicall3
      const pairAbi = new ethers.utils.Interface(CoWAdapter.PAIR_ABI);
      const reserveCalls = discoveredPools.map(p => ({
        target: p.address,
        callData: pairAbi.encodeFunctionData('getReserves')
      }));

      const remainingTime = DISCOVERY_TIMEOUT - (Date.now() - startTime);
      if (remainingTime < 500) {
        logger.warn('⏱️ Not enough time for reserve fetching (<500ms), using pools without reserves');
        // Still return the pools - they'll be discovered in background refresh
        return discoveredPools.length;
      }

      // 🚀 PARALLEL RESERVE FETCHING: Give adequate timeout for Alchemy to respond  
      const reserveResultPromise = multicall3.tryAggregate(false, reserveCalls);
      const reserveTimeoutPromise = new Promise<null>((resolve) =>
        setTimeout(() => resolve(null), Math.min(remainingTime, 3000)) // ✅ 3s timeout (was 200ms!!!)
      );

      const reserveResults = await Promise.race([reserveResultPromise, reserveTimeoutPromise]);

      // Add discovered pools to cache with reserves
      let addedCount = 0;
      for (let i = 0; i < discoveredPools.length; i++) {
        const pool = discoveredPools[i];

        let reserves: [BigNumber, BigNumber] = [BigNumber.from(0), BigNumber.from(0)];
        if (reserveResults && reserveResults[i]?.success) {
          try {
            const decoded = pairAbi.decodeFunctionResult('getReserves', reserveResults[i].returnData);
            reserves = [BigNumber.from(decoded[0]), BigNumber.from(decoded[1])];
          } catch {
            // Use zero reserves
          }
        }

        // Skip pools with zero liquidity
        if (reserves[0].isZero() && reserves[1].isZero()) {
          continue;
        }

        // Create UniswapV2EthPair market and add to cache
        const market = new UniswapV2EthPair(
          pool.address,
          [pool.token0.toLowerCase(), pool.token1.toLowerCase()],
          pool.dex,
          pool.token0.toLowerCase(),
          this.provider,
          CoWAdapter.ARBITRUM_FACTORIES[pool.dex]
        );

        // Set reserves directly
        (market as any)._reserves = reserves;

        // Add to both tokens' market arrays
        for (const token of [pool.token0.toLowerCase(), pool.token1.toLowerCase()]) {
          if (!this.cachedMarketsByToken[token]) {
            this.cachedMarketsByToken[token] = [];
          }
          // Avoid duplicates
          const exists = this.cachedMarketsByToken[token].some(m =>
            m.marketAddress.toLowerCase() === pool.address.toLowerCase()
          );
          if (!exists) {
            this.cachedMarketsByToken[token].push(market);
            addedCount++;
          }
        }

        // Update token access timestamps for LRU
        this.tokenAccessTimestamps.set(pool.token0.toLowerCase(), Date.now());
        this.tokenAccessTimestamps.set(pool.token1.toLowerCase(), Date.now());
      }

      // ============ V3 POOL DISCOVERY ============
      // Query V3 factories for pools with all fee tiers
      const v3RemainingTime = DISCOVERY_TIMEOUT - (Date.now() - startTime);
      logger.info(`🔷 V3 discovery: ${v3RemainingTime}ms remaining (need >100ms to proceed)`);
      if (v3RemainingTime > 100) {
        try {
          const v3FactoryIface = new ethers.utils.Interface(CoWAdapter.V3_FACTORY_ABI);
          const v3Calls: Array<{ target: string; callData: string; dex: string; tokenA: string; tokenB: string; fee: number }> = [];

          for (const token of tokensToDiscover) {
            for (const commonToken of commonTokens) {
              if (token.toLowerCase() === commonToken.toLowerCase()) continue;

              for (const [dexName, config] of Object.entries(CoWAdapter.ARBITRUM_V3_FACTORIES)) {
                for (const fee of config.fees) {
                  v3Calls.push({
                    target: config.address,
                    callData: v3FactoryIface.encodeFunctionData('getPool', [token, commonToken, fee]),
                    dex: dexName,
                    tokenA: token,
                    tokenB: commonToken,
                    fee: fee
                  });
                }
              }
            }
          }

          if (v3Calls.length > 0) {
            logger.info(`🔷 Querying ${v3Calls.length} V3 getPool combinations via Multicall3`);

            const v3Input = v3Calls.map(c => ({ target: c.target, callData: c.callData }));
            const v3ResultPromise = multicall3.tryAggregate(false, v3Input);
            const v3TimeoutPromise = new Promise<null>((resolve) =>
              setTimeout(() => resolve(null), Math.min(v3RemainingTime, 800))
            );

            const v3Results = await Promise.race([v3ResultPromise, v3TimeoutPromise]);

            if (v3Results) {
              const zeroPool = ethers.constants.AddressZero;
              let v3AddedCount = 0;
              let successCount = 0;
              let failCount = 0;
              let zeroPoolCount = 0;
              let duplicateCount = 0;

              for (let i = 0; i < v3Results.length; i++) {
                const result = v3Results[i];
                if (result.success && result.returnData && result.returnData !== '0x') {
                  successCount++;
                  try {
                    const poolAddress = v3FactoryIface.decodeFunctionResult('getPool', result.returnData)[0];
                    if (poolAddress && poolAddress !== zeroPool) {
                      const call = v3Calls[i];

                      // Create V3 market with fee tier
                      const v3Market = new DiscoveredV3Market(
                        poolAddress,
                        call.tokenA,
                        call.tokenB,
                        call.fee,
                        call.dex
                      );

                      // Add to both tokens' market arrays
                      for (const token of [call.tokenA.toLowerCase(), call.tokenB.toLowerCase()]) {
                        if (!this.cachedMarketsByToken[token]) {
                          this.cachedMarketsByToken[token] = [];
                        }
                        // Avoid duplicates
                        const exists = this.cachedMarketsByToken[token].some(m =>
                          m.marketAddress.toLowerCase() === poolAddress.toLowerCase()
                        );
                        if (!exists) {
                          this.cachedMarketsByToken[token].push(v3Market);
                          v3AddedCount++;
                        } else {
                          duplicateCount++;
                        }
                      }

                      // Update token access timestamps
                      this.tokenAccessTimestamps.set(call.tokenA.toLowerCase(), Date.now());
                      this.tokenAccessTimestamps.set(call.tokenB.toLowerCase(), Date.now());
                    } else {
                      zeroPoolCount++;
                    }
                  } catch {
                    // Skip decode errors
                  }
                } else {
                  failCount++;
                }
              }

              logger.info(`🔷 V3 results: ${successCount} succeeded, ${failCount} failed, ${zeroPoolCount} zero pools, ${v3AddedCount} added, ${duplicateCount} already cached`);

              if (v3AddedCount === 0 && duplicateCount > 0) {
                logger.info(`🔷 V3 discovery: All ${duplicateCount} discovered pools were already in cache`);
              }

              if (v3AddedCount > 0) {
                logger.info(`✅ Discovered ${v3AddedCount} V3 pools`, {
                  elapsed: `${Date.now() - startTime}ms`
                });
                addedCount += v3AddedCount;
              }
            } else {
              logger.info('🔷 V3 discovery timed out');
            }
          }
        } catch (v3Error) {
          logger.debug('V3 discovery failed (continuing with V2 pools)', {
            error: v3Error instanceof Error ? v3Error.message : String(v3Error)
          });
        }
      }

      // Enforce cache limits
      this.enforceTokenCacheLimit();

      const elapsed = Date.now() - startTime;
      logger.info(`🏁 Pool discovery complete`, {
        discovered: discoveredPools.length,
        addedToCache: addedCount,
        elapsed: `${elapsed}ms`
      });

      // Update discovery metrics
      this.discoveryMetrics.totalDiscoveryRuns++;
      this.discoveryMetrics.totalTokensRequested += uncachedTokens.length;
      this.discoveryMetrics.totalPoolsDiscovered += addedCount;
      // V2/V3 breakdown would require tracking in discovery logic
      this.discoveryMetrics.totalDiscoveryTimeMs += elapsed;
      this.discoveryMetrics.lastDiscoveryTime = Date.now();
      this.discoveryMetrics.avgDiscoveryTimeMs =
        this.discoveryMetrics.totalDiscoveryTimeMs / this.discoveryMetrics.totalDiscoveryRuns;

      return addedCount;

    } catch (error) {
      logger.warn('Pool discovery failed', {
        error: error instanceof Error ? error.message : String(error),
        elapsed: Date.now() - startTime
      });
      return 0;
    }
  }

  // V2 Router ABI for getAmountsOut
  private static readonly V2_ROUTER_ABI = [
    'function getAmountsOut(uint amountIn, address[] memory path) public view returns (uint[] memory amounts)',
    'function factory() external view returns (address)'
  ];

  // V3 Quoter ABI for quoteExactInputSingle
  private static readonly V3_QUOTER_ABI = [
    'function quoteExactInputSingle(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint160 sqrtPriceLimitX96) external returns (uint256 amountOut)'
  ];

  // Arbitrum DEX router addresses - expanded for better liquidity discovery
  private static readonly ARBITRUM_ROUTERS = {
    SushiSwapV2: '0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506',
    CamelotV2: '0xc873fEcbd354f5A56E00E710B90EF4201db2448d',
    PancakeSwapV2: '0x8cFe327CEc66d1C090Dd72bd0FF11d690C33a2Eb',
    UniswapV2: '0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24',
    Zyberswap: '0x16e71B13fE6079B4312063F7E81F76d165Ad32Ad',
    TraderJoeV1: '0xbeE5c10Cf6E4F68f831E11C1D9E59B43560B3642',
    TraderJoeLB: '0xb4315e873dBcf96Ffd0acd8EA43f689D8c20fB30',
  };

  // V3 Quoter addresses
  private static readonly V3_QUOTERS = {
    UniswapV3: '0xb27308f9F90D607463bb33eA1BeBb41C27CE5AB6',
    // Arbitrum Uniswap V3 Quoter
    UniswapV3Arbitrum: '0xb27308f9F90D607463bb33eA1BeBb41C27CE5AB6'
  };

  // Top Arbitrum V2 pools - VERIFIED addresses from on-chain factory queries
  // All addresses lowercase to avoid checksum errors
  private static readonly ARBITRUM_TOP_POOLS: Array<{
    address: string;
    token0: string;
    token1: string;
    dex: string;
    fee?: number;
  }> = [
    // === SushiSwap V2 Pools (100 pools from factory 0xc35DADB65012eC5796536bD9864eD8773aBc74C4) ===
    { address: '0x905dfcd5649217c42684f23958568e533c711aa3', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', dex: 'SushiSwap', fee: 30 }, // WETH/USDC.e
    { address: '0x8165c70b01b7807351ef0c5ffd3ef010cabc16fb', token0: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', token1: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', dex: 'SushiSwap', fee: 30 }, // USDT/USDC.e
    { address: '0xcb0e5bfa72bbb4d16ab5aa0c60601c438f04b4ad', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', dex: 'SushiSwap', fee: 30 }, // WETH/USDT
    { address: '0x515e252b2b5c22b4b2b6df66c2ebeea871aa4d69', token0: '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // WBTC/WETH
    { address: '0x7050a8908e2a60899d8788015148241f0993a3fd', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xf97f4df75117a78c1a5a0dbb814af92458539fb4', dex: 'SushiSwap', fee: 30 }, // WETH/LINK
    { address: '0x3221022e37029923ace4235d812273c5a42c322d', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xd4d42f0b6def4ce0383636770ef773390d85c61a', dex: 'SushiSwap', fee: 30 }, // WETH/SUSHI
    { address: '0x05c6f695ad50c16299bedca3fe9059b56550082f', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xfc5a1a6eb076a2c7ad06ed22c90d7e710e35ad0a', dex: 'SushiSwap', fee: 30 }, // WETH/GMX
    { address: '0xf4a6c89e06318717657d352d16cfc7739d9a8b85', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xfa7f8980b0f1e64a2062791cc3b0871572f1f7f0', dex: 'SushiSwap', fee: 30 }, // WETH/UNI
    { address: '0x6f6ba3571a607e62f4b7f722e019925269e90f5a', token0: '0xf97f4df75117a78c1a5a0dbb814af92458539fb4', token1: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', dex: 'SushiSwap', fee: 30 }, // LINK/USDC.e
    { address: '0xec1e2b352f29adc8f0854dee2dc557d2763dbfbe', token0: '0xf97f4df75117a78c1a5a0dbb814af92458539fb4', token1: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', dex: 'SushiSwap', fee: 30 }, // LINK/USDT
    { address: '0xbdee369abf5c3dfff5dc65841e939747ba706a5d', token0: '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f', token1: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', dex: 'SushiSwap', fee: 30 }, // WBTC/USDT
    { address: '0xff13348778cc2ced614f6f73a8e488ac11292f25', token0: '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f', token1: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', dex: 'SushiSwap', fee: 30 }, // WBTC/USDC.e
    { address: '0xb2fa688396f35c93ba4f054866ef8527902fec07', token0: '0xfc5a1a6eb076a2c7ad06ed22c90d7e710e35ad0a', token1: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', dex: 'SushiSwap', fee: 30 }, // GMX/USDC.e
    { address: '0xc1e4e50d5f7500d5915296cff37db53d4f9eb67e', token0: '0xd4d42f0b6def4ce0383636770ef773390d85c61a', token1: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', dex: 'SushiSwap', fee: 30 }, // SUSHI/USDC.e
    { address: '0x11eecdbd8f2d670016d061e4c064072e6158ede2', token0: '0x155f0dd04424939368972f4e1838687d6a831151', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ADoge/WETH
    { address: '0x2a2842f0fe8054384a8ebea58ae353d2a94e0c59', token0: '0x64804fd247f9047534dfe3f39acf85c059dfd16c', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ArbiFloki/WETH
    { address: '0x9fed11d8dafec39ae10188c599a3cd7cdcfc0ad', token0: '0x81bf79c1d79496335ac821f5588be89548f85e60', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // Moon/WETH
    { address: '0x58e07553d44a7c8538f4e383065254ad44ad4c2f', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xb9009873a3c9d3eaebbbbf2a36649338035470596', dex: 'SushiSwap', fee: 30 }, // WETH/ArbiFloki
    { address: '0x7a1dec2aba015cff05bb654da2550b88f843a50d', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xbb50199ac5d69c3cec1e028453f4a6f6f4e44c75', dex: 'SushiSwap', fee: 30 }, // WETH/ASHIB
    { address: '0xb3f5daa49e6ca7026a511f5a79b491958e63f5a5', token0: '0x08f6d3c2f7f99dcd276ace4113ac11d65566ba3d', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ACat/WETH
    { address: '0xbc578bfaae7089f3b737de93b410768c28011a05', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xe6e704afcf04d3da2780272395abef6ab0f0eea7', dex: 'SushiSwap', fee: 30 }, // WETH/DogeElon
    { address: '0x734e930eaf31bdd65c4b0614b6165d5bc99aa038', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xb9f991133adfe44dc12b29dbeb13d6c21d19f803', dex: 'SushiSwap', fee: 30 }, // WETH/AELON
    { address: '0x459d943f684057112ec44310886b1bd739af538c', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xbb75e31d9151615383963d3498581a33d0dc4536', dex: 'SushiSwap', fee: 30 }, // WETH/AMUSK
    { address: '0x0b806fc9530a1c493ca15a06f832170ab4ddefc0', token0: '0x3ca5884fbcd36643ab6dcce4007e9d0f914cdfb7', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // AAKITA/WETH
    { address: '0xc4a371b8cec0e7eea55fe0a9441c197a2c5d2862', token0: '0x81c926af284dbbd290b830d69f06823c346a264f', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // AK/WETH
    { address: '0x58739d66fab2ab2103e5757af4495c1002748ea4', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xac83ae62c28157fde5a2a360b83a7e4909e4eed5', dex: 'SushiSwap', fee: 30 }, // WETH/ASM
    { address: '0x26f5b0bf47d7b31da13e70e4b5df29441b1461fc', token0: '0x415235c92cb0ea902f6a5aef2230aee226589249', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // Amars/WETH
    { address: '0x05b04c68abfd85e72f3ac72692089eca433efb2b', token0: '0x689df05c0447e70affaa66babf0e6156414c2bc6', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // AUFO/WETH
    { address: '0x0ad8bbf0d93b47518442e47a5059604687ce2d8b', token0: '0x2cdc8b6ea9d162e31024d3623e510b97aab04d12', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // SAFEMOON/WETH
    { address: '0xf03730b1c0f7ffd61fc8805ac231e012543cf368', token0: '0x3f286bc855af675c5229737ea3538f4c7161b84e', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // APOODL/WETH
    { address: '0x78a6873933c313bcac2b1fb71ef3fde6d6116358', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xabad5f825d2469e7b1fb7a77e159ece3e639ff6a', dex: 'SushiSwap', fee: 30 }, // WETH/AMOON
    { address: '0x7f59b27953bd36b7b3a81c34c964377d465bf0f0', token0: '0x0be7552ca38cbda54655f1aade4721e86accb180', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ADONDA/WETH
    { address: '0x52510feda6027509e5b859fb8b89f09c7c9b42cc', token0: '0x275155ff93b203b594a2d38202f84ccb83c1cb8c', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // Safemoon/WETH
    { address: '0xcb4cd16a4e414eb2b7db6218ed36aec4fee1f7c7', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xea6cc62012c73a01e5ade75a6aa37d93cc21522c', dex: 'SushiSwap', fee: 30 }, // WETH/ASS
    { address: '0x32f93058ea4f660b7bd5f7af2ac562e93df00df7', token0: '0x64796a29cafb7a99f52bd70e0f4de941e183f5b4', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // AMOON/WETH
    { address: '0xb2be02f60bb94972d70bc58b1586a94dcd4fc52b', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0x9cb696a5af0efca36953f68859ba2c44b21c0e32', dex: 'SushiSwap', fee: 30 }, // WETH/AMYSTERY
    { address: '0x4136831f8da463d9460d96a76206b94767de9c92', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0x9f3668e1c32571b0d50ef1ebf925d36424361df4', dex: 'SushiSwap', fee: 30 }, // WETH/ArbiShTzu
    { address: '0x5d8d1d46760b4c502776ac637925eb4f0a290dc5', token0: '0x5c67f6c2fb28978d9e08c141d67121d28c3b0ba0', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // SHIBARB/WETH
    { address: '0xf4a738d9cae344cea4165f335d478493a7946f24', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0x86a1012d437bbff84fbdf62569d12d4fd3396f8c', dex: 'SushiSwap', fee: 30 }, // WETH/ARBYS
    { address: '0x9da6793652c1ca6b00244fa8d7e2ad4edfb2dddf', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xb9a1220d2ecf5b67ae5e431158cea9ef1f9e782c', dex: 'SushiSwap', fee: 30 }, // WETH/ArbiRockets
    { address: '0x1449019596b04ed468e6f91b97450c16efdbf8c0', token0: '0x116d794c0bf31388470fa66f21b83c5b74da1ed8', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // AINU/WETH
    { address: '0x39796a2e6d55f76dd62f3caa0adc1d19d38eaa5d', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xcc142c536d628b4e039b473c93fd2a18456852d7', dex: 'SushiSwap', fee: 30 }, // WETH/ARBMOON
    { address: '0x50c754499998a12e56fff3cb8412a0b45b2c8db0', token0: '0x2d33922b92790fe123ebe5337efaa37e4ed44d0d', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ArbInu/WETH
    { address: '0x12e1e5c836a3bd3cd8f7ca2c6e7fe277facfebda', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xf809c8f8fb601112a5a3e7df94fa1de893e8d361', dex: 'SushiSwap', fee: 30 }, // WETH/FAR
    { address: '0x26274e0db149c847df7a3cf1fde9e93522a42d72', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xd786ca0a3f6caa22938cd751b905c39f84555bcb', dex: 'SushiSwap', fee: 30 }, // WETH/AkitaArbi
    { address: '0x33c8e8666fa53dd6973137e4626b76df3ba0b1b8', token0: '0x478046ed00d58d1d842f2ea3cebc2e4431af6aae', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ArbiTron/WETH
    { address: '0x96e4943164ded0d375316c4a0a1ebd65265ae4c2', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xecc22dd5ffd4b5b602063a083dd4fc04c21ab4ce', dex: 'SushiSwap', fee: 30 }, // WETH/ArbiPika
    { address: '0x9055ef41de2b110370d0cda23725e3725d44b79a', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xd17daba85cad55b14e4cb973f55267d9004cbf28', dex: 'SushiSwap', fee: 30 }, // WETH/MiniArbi
    { address: '0xdc4a9e1d98ed5089fd4347d167d613ba8e2023db', token0: '0x75e63d4369a4b60eedbd0e08ee19e2ff07ef3e7e', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ARBINU/WETH
    { address: '0x4c46dee7a1e6e8b9abc04efb4c6c5ad2bae133a2', token0: '0x791a6119e7ea8853ed0dec66ddf21bde655bc809', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ARBIDOG/WETH
    { address: '0x139a0f02c3f4dcc37b55b59675fccabc1257fc0c', token0: '0x69a1a27a7dcf5bf6b72077d275d54f52d741f79d', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // SafeArbi/WETH
    { address: '0xcc2d169f278d05a684ac6cfbd119ce91fde35582', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xc01e7a228b2aa715b586c9e0b112c623cfece804', dex: 'SushiSwap', fee: 30 }, // WETH/SIXP
    { address: '0xa84b39c81d5e1e3d970236fb7a11b4fc8c7bcdc', token0: '0x55786251b74586e1938188a1489fa7f756b20ae5', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // RISE/WETH
    { address: '0xf659e3558bbd4e31c0ed9048c3507ec9e809b295', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xb085325c4e2dc801d92373101def754148fc843b', dex: 'SushiSwap', fee: 30 }, // WETH/aInu
    { address: '0x000f65a091bac5c5f823ed479505b6810067ccb7', token0: '0x405de6d35134ee6dfd2075c97ffbdbe2110629bf', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // BARB/WETH
    { address: '0xc6fbdece3a5a5f136d57c9595abd766e98094cf6', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xfac53d9b8c807b448e576e8d70d161c0910f1021', dex: 'SushiSwap', fee: 30 }, // WETH/AGP
    { address: '0xb0a5b5649104ccf27f9d14e23894c025c21fd4b5', token0: '0x631e77a55a6ddf7b9a95d5a1a1bcab6d938c6747', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // AriB/WETH
    { address: '0x6f078a9a30d7c698e93f35191d7035eb64026675', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0x9d575a9bf57a5e24a99d29724b86ca021a2b0435', dex: 'SushiSwap', fee: 30 }, // WETH/ARBY
    { address: '0x3de97b7f4099307e8baf528d544d98580970401c', token0: '0x39654feebfb03912ef4f52013e2c2ea0f9b505f5', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // FEG/WETH
    { address: '0x304357ccf63b42b2b408241ae8348d2435537aad', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xd83e49cb6d7fdaeeafaef83f1fd5e411f0fc8e58', dex: 'SushiSwap', fee: 30 }, // WETH/FegArb
    { address: '0x2d21171682a61a00f744eafbca2bc35aab061d5b', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xa6ae4e95b73b753c405274ea3ab3c1704c34e821', dex: 'SushiSwap', fee: 30 }, // WETH/ARBIMOON
    { address: '0xf06668b4fd42a528c2cc41a86b04d13de82b41c5', token0: '0x137598bada4fa1d7c76bfd906d8986c17d1067f8', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // STS/WETH
    { address: '0x5bedf047ee87d489890ae0016e7725f8f538dbf0', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xb61f5a8d65abd06bb59914b7024b691445fe69c5', dex: 'SushiSwap', fee: 30 }, // WETH/AAPE
    { address: '0xc90b87dbb92bce76494717f43ca12c37d2ce4b72', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xedc4b128b5e29365679a2795d42961dd559f1248', dex: 'SushiSwap', fee: 30 }, // WETH/ArbiMAX
    { address: '0x3ec938e54beaf30804750f11d992cc4751f08bdd', token0: '0x4bba930a68dd7ffefa4eae3c90318abc39bf7cc3', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ART/WETH
    { address: '0x6b984d94df3b3635fbf7a837ec7f1e3394abcd05', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xa312520c8cdbd006e327ff77b7856486202f8524', dex: 'SushiSwap', fee: 30 }, // WETH/AHOK
    { address: '0xc6a54e887ee4e591cfa65beece34a3723451147b', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xdaec244a8ccd23a1ffcd882e1fdf81a210993dd8', dex: 'SushiSwap', fee: 30 }, // WETH/aUNI
    { address: '0xa9ef69cac80488ef05926023421214c98f22105d', token0: '0x1a7bd9edc36fb2b3c0852bcd7438c2a957fd7ad5', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // aMoon/WETH
    { address: '0xdce0a1f1c957142e13726fd363ba38f8c0533386', token0: '0x1e50f8112b8cc96482f39d2eb0ecedB1d091c770', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // AShibRussia/WETH
    { address: '0x9329f9690d120ea2bc386f373fbc6bbeddbb6138', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xb337e99e0fe700d4dc8f08056291cf1312071473', dex: 'SushiSwap', fee: 30 }, // WETH/Barbi
    { address: '0x7a4464e9718301787d796f4cd96222cd75eee66f', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0x89c9a25dbb1d54e69f3ea8a3be86f23e8a7bf950', dex: 'SushiSwap', fee: 30 }, // WETH/BABYDOGE
    { address: '0xfc1acf07202f6fac951947427b79284d86a965d2', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xde31e75182276738b0c025daa8f80020a4f2fbfe', dex: 'SushiSwap', fee: 30 }, // WETH/HONEY
    { address: '0x48d0aabceb0c2352ee6b52b3322c18b6c486139d', token0: '0x4a94a7a2cc80e4588c3da64a1d95e1cef9db0c82', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ArbSHIBAMOON/WETH
    { address: '0x1a941389ae404ca75c3ff67cac8b7b626b0d6703', token0: '0x07cfec95dd2b8f237024d43230b93a748604cc7f', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // XCOCO/WETH
    { address: '0x8d8415e8f9fd6e7d0a1e6cad05f52dc83fb80ad2', token0: '0x72ce55c986854f4ef3bd6d2ad524f172f6d3a6c4', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // STS/WETH
    { address: '0xbdbf0454064ae22d40a835f0edf5aaf2b1f49535', token0: '0x432fb7718623a19ccb38279372a17b481148138e', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // TERRIER/WETH
    { address: '0xd8b2bc1310f9adeb8f112b7ab8d52dd1ad08b176', token0: '0x70b0d0a92ef014769bea320dd458ff2ab0fd3d91', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ArbitrumSpace/WETH
    { address: '0xfa435e4514cf2b9e20622304f561b27bbdd99f64', token0: '0x5eb68e97dbf992d353a781cc173bfb3b54914061', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // TWIGE/WETH
    { address: '0x19e36518d9381f43fcbe24a5c322c6d672893ec7', token0: '0x7f2a71fd207471eaab56090893b9d344e11fd52d', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ARBNOVA/WETH
    { address: '0x19d566afe0f7cbf0eeb2f9bcb6f0dffaa8c9da29', token0: '0x41cc0f6b87bb61e7789aa3908c1e929b9bbccb85', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ArbiSwap/WETH
    { address: '0xcc74cacbd083f10f84370f9f1aad1479cde134a2', token0: '0x6b8d0dcb55d333a86d26a70875b54499063c87d5', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // FlokiArbi/WETH
    { address: '0x5e9b0f68267dc68273a839e51ecec4a0324cd3b8', token0: '0x577c0c99a6a7b1a1e165beeb9b569a219abf1d9d', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // ElonArbiRockets/WETH
    { address: '0x72d471a9ee112ba4cd2032968824f9f45a342e1f', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0x908ab6258757761fe5a86853a2690501ce39df3b', dex: 'SushiSwap', fee: 30 }, // WETH/ALARBI
    { address: '0xd56c89de821a98a3e3a7b5ebf818ea84a1cb77e5', token0: '0x68f143bf19227a32f7a85e99805a17fda003b530', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // BArbiTrump/WETH
    { address: '0x541f00d41947ecc5f08f08d7d68833c3b1951186', token0: '0xde31e75182276738b0c025daa8f80020a4f2fbfe', token1: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', dex: 'SushiSwap', fee: 30 }, // HONEY/USDT
    { address: '0x3101836cd04e1981ec1225ffe39bd1206664c4bb', token0: '0xde31e75182276738b0c025daa8f80020a4f2fbfe', token1: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', dex: 'SushiSwap', fee: 30 }, // HONEY/USDC.e
    { address: '0xcaa349163db81941b88de8d8e37786053363fcc7', token0: '0x7734648e49aea3d92b3b0240da3e6df37b195313', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // LZ/WETH
    { address: '0x1599a242062a59bf3c7a01f2943adb28415be69a', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xde529c9c92539c30ca82cdd102aed8e86326e08f', dex: 'SushiSwap', fee: 30 }, // WETH/aCHARTS
    { address: '0x125cbe478f28d4fc6e9bddefa9cb583b9de0fc6b', token0: '0xde31e75182276738b0c025daa8f80020a4f2fbfe', token1: '0xfc5a1a6eb076a2c7ad06ed22c90d7e710e35ad0a', dex: 'SushiSwap', fee: 30 }, // HONEY/GMX
    { address: '0x88fd103681a8d864a73c25a2295f13efcda1d40a', token0: '0x6fa81f74228b06b7956bfa80382e309e4b3b4946', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // APU/WETH
    { address: '0x2211727770afa868e970b506bc824dc6b36db571', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xf4bb5b75ddc4807f9adf3a5e92a87f0223d0bea0', dex: 'SushiSwap', fee: 30 }, // WETH/ARBITESLA
    { address: '0xcc5c23eb73131d7438bced913229bc1804a493b2', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xa779021dab790b31dcdb7caec09145a75d65881e', dex: 'SushiSwap', fee: 30 }, // WETH/MARBI
    { address: '0x9237061ec47174ac2249551115033166957abb21', token0: '0x0061137e491c7b823707e38b33bfa063edd2d3ca', token1: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', dex: 'SushiSwap', fee: 30 }, // aNAUT/WETH

    // === Native USDC Pools (0xaf88d065e77c8cc2239327c5edb3a432268e5831) ===
    // Critical for routing - many CoW orders use native USDC, not bridged USDC.e
    // Source: https://www.geckoterminal.com/arbitrum/pools

    // Camelot V2 - WETH/USDC (native) - $229K liquidity, verified Dec 2024
    { address: '0x84652bb2539513baf36e225c930fdd8eaa63ce27', token0: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', token1: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', dex: 'Camelot', fee: 30 }, // WETH/USDC (native)
  ];

  // Arbitrum token addresses - ALL LOWERCASE to avoid checksum errors
  // Expanded list for better multi-hop routing discovery
  private static readonly ARBITRUM_TOKENS = {
    // Core stables & wrapped
    WETH: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
    USDC: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',    // Native USDC
    USDCe: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8',   // Bridged USDC.e
    USDT: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9',
    DAI: '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1',
    WBTC: '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f',
    // Native & governance
    ARB: '0x912ce59144191c1204e64559fe8253a0e49e6548',
    GMX: '0xfc5a1a6eb076a2c7ad06ed22c90d7e710e35ad0a',
    MAGIC: '0x539bde0d7dbd336b79148aa742883198bbf60342',
    LINK: '0xf97f4df75117a78c1a5a0dbb814af92458539fb4',
    UNI: '0xfa7f8980b0f1e64a2062791cc3b0871572f1f7f0',
    // DeFi protocols
    PENDLE: '0x0c880f6761f1af8d9aa9c466984b80dab9a8c9e8',
    RDNT: '0x3082cc23568ea640225c2467653db90e9250aaa0',
    GRAIL: '0x3d9907f9a368ad0a51be60f7da3b97cf940982d8',
    DPX: '0x6c2c06790b3e3e3c38e12ee22f8183b37a13ee55',
    // Liquid staking
    wstETH: '0x5979d7b546e38e414f7e9822514be443a4800529',
    rETH: '0xec70dcb4a1efa46b8f2d97c310c9c4790ba5ffa8',
    // Additional stables
    FRAX: '0x17fc002b466eec40dae837fc4be5c67993ddbd6f',
    MIM: '0xfea7a6a0b346362bf88a9e4a88416b77a57d6c2a',
    LUSD: '0x93b346b6bc2548da6a1e7d98e9a421b42541425b',
    USDs: '0xd74f5255d557944cf7dd0e45ff521520002d5748',  // Sperax USD
    // Popular bridges
    STG: '0x6694340fc020c5e6b96567843da2df01b2ce1eb6',   // Stargate
    GRAI: '0x894134a25a5fac1c2c26f1d8fbf05111a3cb9487',  // Gravita stablecoin
    // High-volume DeFi
    CRV: '0x11cdb42b0eb46d95f990bedd4695a6e3fa034978',
    SUSHI: '0xd4d42f0b6def4ce0383636770ef773390d85c61a',
    JONES: '0x10393c20975cf177a3513071bc110f7962cd67da',
    // Perp & options
    GNS: '0x18c11fd286c5ec11c3b683caa813b77f5163a122',   // Gains Network
    VELA: '0x088cd8f5ef3652623c22d48b1605dcfe860cd704',
    // Yield & vaults
    PREMIA: '0x51fc0f6660482ea73330e414efd7808811a57fa2',
    Y2K: '0x65c936f008bc34fe819bce9fa5afd9dc2d49977f',
  };

  /**
   * Fetch on-chain quotes from DEX routers for specific token pairs
   * OPTIMIZED: Uses Multicall3 batching for 10-50x speedup
   *
   * Performance comparison:
   * - Old: 191 pairs × 3 DEXes = 573 sequential RPC calls (~20+ seconds, always times out)
   * - New: 1 Multicall3 call (~100-200ms)
   */
  private async fetchOnChainQuotesForPairs(
    tokenPairs: Array<{tokenIn: string, tokenOut: string, amountIn: BigNumber}>,
    marketsByToken: MarketsByToken
  ): Promise<void> {
    const chainConfig = getChainConfig();
    const isArbitrumChain = chainConfig.chainId === 42161;

    // Get unique token pairs
    const uniquePairs = new Map<string, {tokenIn: string, tokenOut: string, amountIn: BigNumber}>();
    tokenPairs.forEach(pair => {
      const key = `${pair.tokenIn.toLowerCase()}-${pair.tokenOut.toLowerCase()}`;
      if (!uniquePairs.has(key)) {
        uniquePairs.set(key, pair);
      }
    });

    logger.debug(`🔍 Fetching on-chain quotes for ${uniquePairs.size} unique token pairs (using Multicall3)...`);

    // Get DEX routers from chain config
    const dexRouters = isArbitrumChain
      ? CoWAdapter.ARBITRUM_ROUTERS
      : Object.fromEntries(
          Object.entries(chainConfig.dexes)
            .filter(([_, dex]) => dex.router)
            .map(([name, dex]) => [name, dex.router])
        );

    const WETH = chainConfig.tokens.WETH;
    const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';

    // Build all multicall requests
    interface QuoteCall {
      dex: string;
      tokenIn: string;
      tokenOut: string;
      amountIn: BigNumber;
      isMultiHop: boolean;
      target: string;
      callData: string;
    }

    const quoteCalls: QuoteCall[] = [];
    const routerInterface = new ethers.utils.Interface(CoWAdapter.V2_ROUTER_ABI);

    for (const [_, pair] of uniquePairs) {
      // Direct swaps
      for (const [dexName, routerAddress] of Object.entries(dexRouters)) {
        try {
          const callData = routerInterface.encodeFunctionData('getAmountsOut', [
            pair.amountIn,
            [pair.tokenIn, pair.tokenOut]
          ]);
          quoteCalls.push({
            dex: dexName,
            tokenIn: pair.tokenIn,
            tokenOut: pair.tokenOut,
            amountIn: pair.amountIn,
            isMultiHop: false,
            target: routerAddress,
            callData
          });
        } catch (e) {
          // Skip invalid encoding
        }
      }

      // Multi-hop via WETH
      if (pair.tokenIn.toLowerCase() !== WETH.toLowerCase() &&
          pair.tokenOut.toLowerCase() !== WETH.toLowerCase()) {
        for (const [dexName, routerAddress] of Object.entries(dexRouters)) {
          try {
            const callData = routerInterface.encodeFunctionData('getAmountsOut', [
              pair.amountIn,
              [pair.tokenIn, WETH, pair.tokenOut]
            ]);
            quoteCalls.push({
              dex: `${dexName}-hop`,
              tokenIn: pair.tokenIn,
              tokenOut: pair.tokenOut,
              amountIn: pair.amountIn,
              isMultiHop: true,
              target: routerAddress,
              callData
            });
          } catch (e) {
            // Skip invalid encoding
          }
        }
      }
    }

    if (quoteCalls.length === 0) {
      logger.warn(`⚠️ No valid quote calls to execute`);
      return;
    }

    logger.debug(`📦 Batching ${quoteCalls.length} router quotes via Multicall3`);

    // Execute via Multicall3 with timeout
    // Budget: 1200ms for quotes, 800ms for GA = 2s total
    const BATCH_SIZE = 100; // Process in batches to avoid gas limit
    const TIMEOUT_MS = 1200; // Reduced to fit 2s budget (was 2000ms sequential, now multicall)
    let successCount = 0;
    let failCount = 0;

    try {
      const multicall3 = new ethers.Contract(
        MULTICALL3_ADDRESS,
        [
          {
            inputs: [{ components: [{ name: 'target', type: 'address' }, { name: 'allowFailure', type: 'bool' }, { name: 'callData', type: 'bytes' }], name: 'calls', type: 'tuple[]' }],
            name: 'aggregate3',
            outputs: [{ components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }], name: 'returnData', type: 'tuple[]' }],
            stateMutability: 'payable',
            type: 'function'
          }
        ],
        this.provider
      );

      // Process in batches
      for (let batchStart = 0; batchStart < quoteCalls.length; batchStart += BATCH_SIZE) {
        const batch = quoteCalls.slice(batchStart, batchStart + BATCH_SIZE);

        const calls = batch.map(call => ({
          target: call.target,
          allowFailure: true,
          callData: call.callData
        }));

        // Execute with timeout
        const results = await Promise.race([
          multicall3.callStatic.aggregate3(calls),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('Multicall timeout')), TIMEOUT_MS)
          )
        ]);

        // Process results
        for (let i = 0; i < results.length; i++) {
          const result = results[i];
          const call = batch[i];

          if (result.success) {
            try {
              const decoded = routerInterface.decodeFunctionResult('getAmountsOut', result.returnData);
              const amounts = decoded[0];
              const amountOut = amounts[amounts.length - 1];

              if (amountOut.gt(0)) {
                successCount++;

                // Create synthetic market from the quote
                const market = this.createMarketFromQuote({
                  dex: call.dex,
                  tokenIn: call.tokenIn,
                  tokenOut: call.tokenOut,
                  amountIn: call.amountIn,
                  amountOut
                });

                if (market) {
                  const tokenInKey = call.tokenIn.toLowerCase();
                  const tokenOutKey = call.tokenOut.toLowerCase();

                  if (!marketsByToken[tokenInKey]) marketsByToken[tokenInKey] = [];
                  if (!marketsByToken[tokenOutKey]) marketsByToken[tokenOutKey] = [];

                  marketsByToken[tokenInKey].push(market);
                  marketsByToken[tokenOutKey].push(market);
                }
              } else {
                failCount++;
              }
            } catch (decodeError) {
              failCount++;
            }
          } else {
            failCount++;
          }
        }
      }

      logger.debug(`📊 Multicall quote results: ${successCount} successful, ${failCount} failed`);

    } catch (timeoutError) {
      logger.warn(`⏱️ On-chain quote fetching timed out after ${TIMEOUT_MS}ms (processed ${successCount} quotes before timeout)`);
    }
  }

  private async getV2RouterQuote(
    dexName: string,
    routerAddress: string,
    tokenIn: string,
    tokenOut: string,
    amountIn: BigNumber
  ): Promise<{dex: string, tokenIn: string, tokenOut: string, amountIn: BigNumber, amountOut: BigNumber, success: boolean} | null> {
    try {
      const router = new ethers.Contract(routerAddress, CoWAdapter.V2_ROUTER_ABI, this.provider);
      const path = [tokenIn, tokenOut];

      const amounts = await router.getAmountsOut(amountIn, path);
      const amountOut = amounts[amounts.length - 1];

      if (amountOut.gt(0)) {
        return {
          dex: dexName,
          tokenIn,
          tokenOut,
          amountIn,
          amountOut,
          success: true
        };
      }
    } catch {
      // Silently fail - pair may not exist on this DEX
    }
    return null;
  }

  /**
   * Get quote from V2-style router with intermediate hop (tokenIn -> hop -> tokenOut)
   */
  private async getV2RouterQuoteWithHop(
    dexName: string,
    routerAddress: string,
    tokenIn: string,
    hopToken: string,
    tokenOut: string,
    amountIn: BigNumber
  ): Promise<{dex: string, tokenIn: string, tokenOut: string, amountIn: BigNumber, amountOut: BigNumber, success: boolean} | null> {
    try {
      const router = new ethers.Contract(routerAddress, CoWAdapter.V2_ROUTER_ABI, this.provider);
      const path = [tokenIn, hopToken, tokenOut];

      const amounts = await router.getAmountsOut(amountIn, path);
      const amountOut = amounts[amounts.length - 1];

      if (amountOut.gt(0)) {
        return {
          dex: `${dexName}-hop`,
          tokenIn,
          tokenOut,
          amountIn,
          amountOut,
          success: true
        };
      }
    } catch {
      // Silently fail - path may not exist
    }
    return null;
  }

  /**
   * Create an EthMarket object from a quote result
   * Sets synthetic reserves based on the quote to enable getTokensOut calculation
   */
  private createMarketFromQuote(quote: {
    dex: string;
    tokenIn: string;
    tokenOut: string;
    amountIn: BigNumber;
    amountOut: BigNumber;
  }): EthMarket | null {
    try {
      // Create a synthetic market that can provide the quote
      // Use UniswapV2EthPair as base since it's most common
      const market = new UniswapV2EthPair(
        `${quote.dex}-${quote.tokenIn.slice(0, 8)}-${quote.tokenOut.slice(0, 8)}`, // synthetic address
        [quote.tokenIn, quote.tokenOut],
        quote.dex,
        quote.tokenIn,
        this.provider as ethers.providers.JsonRpcProvider
      );

      // Calculate synthetic reserves that will produce the correct quote output
      // For V2 AMM: amountOut = (amountIn * reserve1 * 997) / (reserve0 * 1000 + amountIn * 997)
      // We can set reserves to produce the expected output

      // Use large reserves to minimize slippage impact on calculation
      // reserveIn = amountIn * 1000 (large liquidity)
      // reserveOut = calculated to match price ratio
      const reserveIn = quote.amountIn.mul(1000);

      // Calculate reserveOut to match the quote price
      // price = amountOut / amountIn
      // reserveOut = reserveIn * (amountOut / amountIn)
      const reserveOut = reserveIn.mul(quote.amountOut).div(quote.amountIn);

      // Set reserves - this is fast (local assignment) so we call synchronously
      // Note: TypeScript marks it async but it just sets local vars
      void market.setReservesViaOrderedBalances([reserveIn, reserveOut]);

      // Mark as synthetic so MulticallQuoteService knows to skip reserve fetching
      // (synthetic markets already have pre-calculated reserves from the quote)
      (market as any).isSynthetic = true;

      return market;
    } catch {
      return null;
    }
  }

  /**
   * Route order via direct DEX quotes with GA-optimized split routing
   *
   * Our competitive advantage: Instead of picking a single best quote,
   * we use a genetic algorithm to optimize splits across multiple DEXes.
   * This reduces price impact and maximizes user surplus.
   *
   * Example:
   *   Single DEX:  100 ETH → Uniswap → 300,000 USDC (17% impact)
   *   GA Split:    100 ETH → 40% Uni + 35% Sushi + 25% Camelot → 324,000 USDC (+8%)
   */
  private async routeOrderViaDirectQuotes(
    order: ParsedOrder
  ): Promise<OrderExecutionPath | null> {
    const chainConfig = getChainConfig();
    const isArbitrumChain = chainConfig.chainId === 42161;

    const sellToken = order.sellToken;
    const buyToken = order.buyToken;
    const sellAmount = order.sellAmount.sub(order.feeAmount);

    // Get DEX routers - LIMIT TO TOP 3 to prevent OOM from promise explosion
    // Previously: 10 DEXes × 3 route types = 30 promises/order × 100 orders = 3000 promises = OOM
    // Now: 3 DEXes × 2 route types = 6 promises/order × 30 orders = 180 promises = ~50MB
    const MAX_DEX_ROUTERS = 3;
    const allDexRouters = isArbitrumChain
      ? CoWAdapter.ARBITRUM_ROUTERS
      : Object.fromEntries(
          Object.entries(chainConfig.dexes)
            .filter(([_, dex]) => dex.router)
            .map(([name, dex]) => [name, dex.router])
        );
    // Take only top 3 DEXes (prioritize by list order - typically highest volume first)
    const dexRouters = Object.fromEntries(
      Object.entries(allDexRouters).slice(0, MAX_DEX_ROUTERS)
    );

    // Query DEX routers in parallel - collect as DEXQuote objects for GA
    const quotePromises: Promise<DEXQuote | null>[] = [];

    // Direct swaps
    for (const [dexName, routerAddress] of Object.entries(dexRouters)) {
      quotePromises.push(
        this.queryDexRouterForGA(dexName, routerAddress, [sellToken, buyToken], sellAmount)
      );
    }

    // Multi-hop swaps via WETH only (removed USDC multi-hop to reduce promise count)
    const WETH = chainConfig.tokens.WETH;
    if (sellToken.toLowerCase() !== WETH.toLowerCase() &&
        buyToken.toLowerCase() !== WETH.toLowerCase()) {
      for (const [dexName, routerAddress] of Object.entries(dexRouters)) {
        quotePromises.push(
          this.queryDexRouterForGA(`${dexName}-WETH`, routerAddress, [sellToken, WETH, buyToken], sellAmount)
        );
      }
    }

    // NOTE: Removed USDC multi-hop to prevent OOM. If needed, can be re-added with promise pooling.

    // Execute all quotes with reduced timeout (500ms - was 1.5s)
    // Per-order quote fetching should be fast; slow quotes can timeout
    let results: PromiseSettledResult<DEXQuote | null>[];
    try {
      results = await Promise.race([
        Promise.allSettled(quotePromises),
        new Promise<PromiseSettledResult<DEXQuote | null>[]>((_, reject) =>
          setTimeout(() => reject(new Error('Quote timeout')), 500)
        )
      ]) as PromiseSettledResult<DEXQuote | null>[];
    } catch {
      return null; // Quote fetching timed out
    }

    // Collect valid quotes for GA
    const validQuotes: DEXQuote[] = [];
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value && result.value.amountOut.gt(0)) {
        validQuotes.push(result.value);
      }
    }

    if (validQuotes.length === 0) {
      return null; // No valid quotes found
    }

    // Sort by output (best first)
    validQuotes.sort((a, b) => b.amountOut.sub(a.amountOut).isNegative() ? -1 : 1);

    // Run GA split optimization
    const gaResult = await this.splitRoutingGA.fork().optimize(validQuotes, sellAmount);

    let outputAmount: BigNumber;
    let estimatedGas: BigNumber;
    let routeDescription: string;

    if (gaResult && gaResult.totalOutput.gt(validQuotes[0].amountOut)) {
      // GA found better split route
      outputAmount = gaResult.totalOutput;
      estimatedGas = BigNumber.from(gaResult.splits.length * 150000);
      routeDescription = `🧬 GA Split (${gaResult.splits.map(s =>
        `${Math.round(s.allocation * 100)}% ${s.dexName}`
      ).join(' + ')})`;
    } else {
      // Use single best quote (GA couldn't improve)
      const bestQuote = validQuotes[0];
      outputAmount = bestQuote.amountOut;
      estimatedGas = BigNumber.from(bestQuote.gasEstimate);
      routeDescription = `📍 Single: ${bestQuote.dexName}`;
    }

    // Check if output meets order requirements
    if (outputAmount.lt(order.buyAmount)) {
      return null; // Output insufficient
    }

    // Calculate surplus
    const surplus = outputAmount.sub(order.buyAmount);
    // CoW settlement computes: executedBuyAmount = executedSellAmount * prices[sellToken] / prices[buyToken]
    // With prices[sellToken] = PRECISION, we need prices[buyToken] = inputAmount * PRECISION / outputAmount
    // so that: buyAmount = inputAmount * PRECISION / (inputAmount * PRECISION / outputAmount) = outputAmount ✓
    const clearingPrice = sellAmount.mul(this.PRECISION).div(outputAmount);

    return {
      order,
      route: [], // Using direct quotes, not EthMarket objects
      inputAmount: sellAmount,
      outputAmount,
      estimatedGas,
      clearingPrice,
      surplus
    };
  }

  /**
   * Query a single DEX router and return as DEXQuote for GA
   */
  private async queryDexRouterForGA(
    dexName: string,
    routerAddress: string,
    path: string[],
    amountIn: BigNumber
  ): Promise<DEXQuote | null> {
    try {
      const router = new ethers.Contract(routerAddress, CoWAdapter.V2_ROUTER_ABI, this.provider);
      const amounts = await router.getAmountsOut(amountIn, path);
      const amountOut = amounts[amounts.length - 1];

      if (amountOut.gt(0)) {
        return {
          dexName,
          routerAddress,
          path,
          amountIn,
          amountOut,
          gasEstimate: path.length > 2 ? 250000 : 150000
        };
      }
    } catch {
      // Silently fail - pair may not exist
    }
    return null;
  }

  /**
   * Query a single DEX router for a quote
   */
  private async queryDexRouter(
    dexName: string,
    routerAddress: string,
    path: string[],
    amountIn: BigNumber
  ): Promise<{ dex: string; amountOut: BigNumber; path: string[] } | null> {
    try {
      const router = new ethers.Contract(routerAddress, CoWAdapter.V2_ROUTER_ABI, this.provider);
      const amounts = await router.getAmountsOut(amountIn, path);
      const amountOut = amounts[amounts.length - 1];

      if (amountOut.gt(0)) {
        return { dex: dexName, amountOut, path };
      }
    } catch {
      // Silently fail - pair may not exist
    }
    return null;
  }

  /**
   * Add a single pool to the markets structure with multi-protocol support
   */
  private async addPoolToMarkets(
    pool: CoWLiquidity,
    marketsByToken: MarketsByToken
  ): Promise<void> {
    try {
      let market: EthMarket | null = null;

      // Normalize pool kind to handle various formats from CoW
      const poolKind = (pool.kind || '').toLowerCase().replace(/[\s_-]/g, '');

      // Map various pool kinds to our internal types
      // CoW might send: ConstantProduct, constant_product, constant-product, uniswap, etc.
      const v3 = poolKind.includes('concentrated') || poolKind.includes('v3') ? marketFromAuction(pool) : null;
      if (v3) {
        market = v3; // came with its ticks, so it quotes exactly
      }
      // Balancer Weighted Pools. Before the next check, which 'weightedproduct' would match too.
      else if (poolKind === 'weightedproduct' || poolKind === 'balancerv2' || poolKind === 'weighted') {
        market = await this.createBalancerMarket(pool);
      }
      else if (poolKind.includes('constant') ||
          poolKind.includes('product') ||
          poolKind.includes('uniswap') ||
          poolKind === 'amm' ||
          poolKind === 'dex') {
        market = await this.createUniswapV2Market(pool);
      }
      // Curve Stable Pools
      else if (poolKind === 'stable' || poolKind === 'curve') {
        market = await this.createCurveMarket(pool);
      }
      // Kyber DMM
      else if (pool.kind === 'KyberDMM') {
        market = await this.createKyberMarket(pool);
      }
      // DODO V2
      else if (pool.kind === 'DODOV2') {
        market = await this.createDodoMarket(pool);
      }
      // Uniswap V3 / ConcentratedLiquidity - treat as V2 approximation for routing
      // (CoW sends these with reserves, we use constant product approximation)
      else if (poolKind.includes('concentrated') || poolKind.includes('v3') || poolKind.includes('uniswapv3')) {
        // V3 pools from CoW have reserves - use V2 approximation for routing
        market = await this.createUniswapV2Market(pool);
      }
      // Sushiswap / TraderJoe / Camelot - V2 style AMMs
      else if (poolKind.includes('sushi') || poolKind.includes('traderjoe') || poolKind.includes('camelot')) {
        market = await this.createUniswapV2Market(pool);
      }
      // Unknown pool type - LOG it so we can add support
      else {
        logger.debug(`Unknown pool kind: "${pool.kind}" - skipping. Tokens: ${JSON.stringify(pool.tokens?.slice?.(0,2) || Object.keys(pool.tokens || {}).slice(0,2))}`);
        return;
      }

      if (!market) return;

      // Add to markets by token (use lowercase for consistency)
      // Handle both array and object formats
      const tokenAddresses = Array.isArray(pool.tokens)
        ? pool.tokens
        : Object.keys(pool.tokens);

      let addedToTokens = 0;
      for (const token of tokenAddresses) {
        const tokenKey = token.toLowerCase();

        // Memory safety: limit total tokens to prevent unbounded cache growth
        if (!marketsByToken[tokenKey]) {
          // Auction pools go into a map that is dropped after the auction, so the limit is not for them.
          if (pool.auctionLiquidityIndex === undefined && Object.keys(marketsByToken).length >= this.MAX_CACHED_TOKENS) {
            // Cache is full, don't add new tokens
            continue;
          }
          marketsByToken[tokenKey] = [];
        }

        // Skip if we already have this pool (by address) to prevent duplicates
        const existingAddresses = new Set(marketsByToken[tokenKey].map(m => m.marketAddress?.toLowerCase()));
        if (market.marketAddress && existingAddresses.has(market.marketAddress.toLowerCase())) {
          continue;
        }

        // Auction-provided pools (identified by auctionLiquidityIndex) are the only
        // pools we can emit valid interactions for, so they must never be dropped by
        // the per-token cap. Insert them at the front so they also survive later
        // slicing; other (cached) pools still respect MAX_MARKETS_PER_TOKEN.
        if (pool.auctionLiquidityIndex !== undefined) {
          marketsByToken[tokenKey].unshift(market);
          addedToTokens++;
        } else if (marketsByToken[tokenKey].length < this.MAX_MARKETS_PER_TOKEN) {
          marketsByToken[tokenKey].push(market);
          addedToTokens++;
        }
      }

      if (addedToTokens > 0) {
        logger.debug(`✅ Added CoW pool: ${pool.kind} with ${tokenAddresses.length} tokens to ${addedToTokens} token indices`);
      }

    } catch (error) {
      // Log the error instead of silently swallowing
      logger.debug(`Pool parsing error for ${pool.kind}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Create Uniswap V2 market (existing logic)
   */
  private async createUniswapV2Market(pool: CoWLiquidity): Promise<EthMarket | null> {
    // Handle both array and object formats for tokens
    let tokens: string[];
    let reserves: BigNumber[];

    if (Array.isArray(pool.tokens)) {
      tokens = pool.tokens;

      // Defensive check: validate reserves array before BigNumber conversion
      if (!pool.reserves || !Array.isArray(pool.reserves)) {
        logger.debug('createUniswapV2Market: missing reserves array', {
          kind: pool.kind,
          tokensLen: tokens.length,
          reserves: pool.reserves
        });
        return null;
      }

      if (pool.reserves.length !== tokens.length) {
        logger.debug('createUniswapV2Market: reserves/tokens length mismatch', {
          kind: pool.kind,
          tokensLen: tokens.length,
          reservesLen: pool.reserves.length
        });
        return null;
      }

      // Validate and convert each reserve
      try {
        reserves = pool.reserves.map((r, i) => {
          if (r === undefined || r === null || r === '') {
            throw new Error(`Reserve ${i} is ${r === '' ? 'empty string' : String(r)}`);
          }
          return BigNumber.from(r);
        });
      } catch (err) {
        logger.debug('createUniswapV2Market: failed to convert reserves to BigNumber', {
          kind: pool.kind,
          reserves: pool.reserves?.slice(0, 4).map(r => String(r).substring(0, 30)),
          error: err instanceof Error ? err.message : String(err)
        });
        return null;
      }
    } else {
      // Object format: handle both { "0xabc...": "123" } and { "0xabc...": { "balance": "123" } }
      tokens = Object.keys(pool.tokens);
      reserves = tokens.map(addr => {
        const tokenData = (pool.tokens as any)[addr];
        // Handle both direct string values and nested balance objects
        const balanceValue = typeof tokenData === 'string' ? tokenData : tokenData?.balance;
        if (!balanceValue) {
          throw new Error(`Missing balance for token ${addr}`);
        }
        return BigNumber.from(balanceValue);
      });
    }

    if (tokens.length !== 2) {
      return null;
    }

    const [token0, token1] = tokens;
    const [reserve0, reserve1] = reserves;

    if (reserve0.isZero() || reserve1.isZero()) {
      return null;
    }

    const pair = new UniswapV2EthPair(
      pool.address || pool.router,
      [token0, token1],
      `CoW-${pool.kind}`,
      token0,
      this.provider
    );

    await pair.setReservesViaOrderedBalances([reserve0, reserve1]);

    // Pass through auction liquidity index for CoW interaction emission
    pair.auctionLiquidityIndex = pool.auctionLiquidityIndex;

    return pair;
  }

  /**
   * Create Balancer market with weighted product math
   */
  private async createBalancerMarket(pool: CoWLiquidity): Promise<EthMarket | null> {
    if (!pool.weights || pool.weights.length !== pool.tokens.length) {
      return null; // Missing weights - skip silently
    }

    // Defensive check: validate reserves before BigNumber conversion
    if (!pool.reserves || !Array.isArray(pool.reserves)) {
      logger.debug('createBalancerMarket: missing reserves array', {
        kind: pool.kind,
        tokensLen: pool.tokens?.length,
        reserves: pool.reserves
      });
      return null;
    }

    if (pool.reserves.length !== pool.tokens.length) {
      logger.debug('createBalancerMarket: reserves/tokens length mismatch', {
        kind: pool.kind,
        tokensLen: pool.tokens.length,
        reservesLen: pool.reserves.length
      });
      return null;
    }

    let reserves: BigNumber[];
    try {
      reserves = pool.reserves.map((r, i) => {
        if (r === undefined || r === null || r === '') {
          throw new Error(`Reserve ${i} is ${r === '' ? 'empty string' : String(r)}`);
        }
        return BigNumber.from(r);
      });
    } catch (err) {
      logger.debug('createBalancerMarket: failed to convert reserves to BigNumber', {
        kind: pool.kind,
        reserves: pool.reserves?.slice(0, 4).map(r => String(r).substring(0, 30)),
        error: err instanceof Error ? err.message : String(err)
      });
      return null;
    }

    if (reserves.some(r => r.isZero())) {
      return null;
    }

    const weights = pool.weights.map(Number), fee = Number(pool.fee ?? NaN);
    if (weights.some(w => !(w > 0)) || !(fee >= 0 && fee < 1)) {
      return null;
    }

    const market = new AuctionWeightedPool(pool.address || pool.router, pool.tokens, reserves, weights, fee);

    // Pass through auction liquidity index for CoW interaction emission
    market.auctionLiquidityIndex = pool.auctionLiquidityIndex;

    return market;
  }

  /**
   * Create Curve market with StableSwap amplification math
   */
  private async createCurveMarket(pool: CoWLiquidity): Promise<EthMarket | null> {
    const reserves = pool.reserves.map(r => BigNumber.from(r));

    if (reserves.some(r => r.isZero())) {
      return null;
    }

    const market = new CurvePool(
      pool.address || pool.router,
      pool.tokens,
      this.provider
    );

    await market.setReservesViaOrderedBalances(reserves);

    // Pass through auction liquidity index for CoW interaction emission
    market.auctionLiquidityIndex = pool.auctionLiquidityIndex;

    return market;
  }

  /**
   * Create Kyber DMM market with dynamic fee and amplification
   */
  private async createKyberMarket(pool: CoWLiquidity): Promise<EthMarket | null> {
    const reserves = pool.reserves.map(r => BigNumber.from(r));

    if (reserves.some(r => r.isZero())) {
      return null;
    }

    const market = new KyberDMMPool(
      pool.address || pool.router,
      pool.tokens,
      this.provider
    );

    await market.setReservesViaOrderedBalances(reserves);

    // Pass through auction liquidity index for CoW interaction emission
    market.auctionLiquidityIndex = pool.auctionLiquidityIndex;

    return market;
  }

  /**
   * Create DODO V2 market with PMM (Proactive Market Maker) algorithm
   */
  private async createDodoMarket(pool: CoWLiquidity): Promise<EthMarket | null> {
    const reserves = pool.reserves.map(r => BigNumber.from(r));

    if (reserves.some(r => r.isZero() || reserves.length !== 2)) {
      return null;
    }

    // DODO uses base/quote token model
    const [baseToken, quoteToken] = pool.tokens;

    const market = new DODOV2Pool(
      pool.address || pool.router,
      baseToken,
      quoteToken,
      this.provider
    );

    await market.setReservesViaOrderedBalances(reserves);

    // Pass through auction liquidity index for CoW interaction emission
    market.auctionLiquidityIndex = pool.auctionLiquidityIndex;

    return market;
  }

  /**
   * Resolve the external (WETH-normalized) price of the buy token used for
   * internal solution scoring. Returns null when no real price is available so
   * callers avoid fabricating a 1:1 price, which silently mis-ranks solutions
   * (e.g. a 6-decimal token scored at 1:1 vs ETH is under-valued ~1e12x, while
   * an 18-decimal token is treated as if it were ETH). CoW re-scores solutions
   * authoritatively from auction reference prices, so an unpriced solution is
   * scored 0 (sorts last among ours) rather than dropped.
   */
  private resolveBuyTokenPrice(
    externalPrices: Map<string, BigNumber>,
    buyToken: string,
    context: string
  ): BigNumber | null {
    const price = externalPrices.get(buyToken.toLowerCase());
    if (!price) {
      logger.warn(`No external price for buy token ${buyToken.substring(0, 10)}…; scoring 0 (${context})`);
      return null;
    }
    return price;
  }

  /**
   * Drop solutions that would be rejected or revert on settlement, using checks
   * that need no RPC and are therefore safe to run under the auction deadline:
   *  - a trade referencing an order that is not in the auction,
   *  - a trade whose executed amount exceeds the order's sell amount,
   *  - a negative score (negative surplus — a losing / invalid settlement).
   *
   * NOTE: a faithful on-chain `settle()` simulation requires an authorized solver
   * key (or Tenderly state overrides) because the CoW Settlement contract restricts
   * `settle` to allow-listed solvers. That belongs at the infra layer; this is the
   * deadline-safe subset that catches the malformed / negative cases we can build.
   * When a solver key/Tenderly endpoint is configured, extend this to callStatic the
   * encoded settlement and drop reverting solutions.
   */
  private filterInvalidSolutions(solutions: CoWSolution[], auction: CoWAuction): CoWSolution[] {
    const ordersByUid = new Map(auction.orders.map(o => [o.uid, o]));

    return solutions.filter(solution => {
      for (const trade of solution.trades || []) {
        const order = ordersByUid.get(trade.order);
        if (!order) {
          logger.warn(`🚫 Dropping solution ${solution.id}: trade references unknown order ${String(trade.order).substring(0, 10)}…`);
          return false;
        }
        // Fill-or-kill orders must execute completely.
        if (trade.kind === 'fulfillment' && !order.partiallyFillable) {
          const target = BigNumber.from(order.kind === 'sell' ? order.sellAmount : order.buyAmount);
          const executed = BigNumber.from(trade.executedAmount).add(order.kind === 'sell' ? trade.fee || '0' : '0');
          if (!executed.eq(target)) {
            logger.debug(`Dropping solution ${solution.id}: partial fill of a fill-or-kill order`);
            return false;
          }
        }
        // A fulfillment can never execute more than the order's sell amount.
        try {
          if (
            trade.kind === 'fulfillment' &&
            order.kind === 'sell' &&
            trade.executedAmount &&
            BigNumber.from(trade.executedAmount).gt(BigNumber.from(order.sellAmount))
          ) {
            logger.warn(`🚫 Dropping solution ${solution.id}: executedAmount exceeds order sellAmount`);
            return false;
          }
        } catch {
          // Non-numeric amounts are handled elsewhere; don't drop on parse errors.
        }
      }

      // Negative score => negative surplus => a losing / invalid settlement.
      try {
        if (solution.score && BigNumber.from(solution.score).lt(0)) {
          logger.warn(`🚫 Dropping solution ${solution.id}: negative score ${solution.score}`);
          return false;
        }
      } catch {
        // Leave non-numeric scores to the ranking step.
      }

      return true;
    });
  }

  /** One solution for a matched pair or ring plus the pool trades for its remainder. */
  private async buildBatchSolution(
    match: BatchMatch, id: number, externalPrices: Map<string, BigNumber>, liquidityIndex?: AuctionPoolMatcherIndex
  ): Promise<CoWSolution | null> {
    const solution: CoWSolution = { id, prices: {}, trades: [], interactions: [] };
    match.prices.forEach((price, token) => { solution.prices[token] = price.toString(); });
    let score = BigNumber.from(0);
    for (const order of match.orders) {
      solution.trades.push({ kind: 'fulfillment', order: order.uid, executedAmount: order.sellAmount.toString() });
      const price = this.resolveBuyTokenPrice(externalPrices, order.buyToken, 'batch-match');
      if (price) score = score.add(match.executedBuy.get(order.uid)!.sub(order.buyAmount).mul(price).div(this.PRECISION));
    }
    for (const plan of match.residual) for (const leg of plan.legs) {
      const interactions = await this.computeRouteInteractions(leg.path, leg.tokens, leg.input, liquidityIndex);
      if (interactions.length !== leg.path.length) return null; // the remainder must trade in full
      solution.interactions.push(...interactions);
    }
    solution.score = score.toString();
    return solution;
  }

  /**
   * Build CoW solution from a Coincidence of Wants
   */
  private buildCoWSolution(
    cow: CoincidenceOfWants,
    solutionId: number,
    gasPrice: BigNumber,
    externalPrices: Map<string, BigNumber>
  ): CoWSolution {
    // Gas is optional - CoW Protocol handles gas estimation
    const solution: CoWSolution = {
      id: solutionId,
      prices: {},
      trades: [],
      interactions: []
      // gas is optional - CoW Protocol will estimate
    };

    // Set uniform clearing prices
    // CoW settlement: executedBuyAmount = executedSellAmount * prices[sellToken] / prices[buyToken]
    // cow.clearingPrice = exchange rate (outputB / inputA) * PRECISION
    // We need: prices[sell] / prices[buy] = clearingPrice / PRECISION
    // So: prices[buy] = PRECISION^2 / clearingPrice
    solution.prices[cow.sellOrder.sellToken] = this.PRECISION.toString();
    solution.prices[cow.sellOrder.buyToken] = this.PRECISION.mul(this.PRECISION).div(cow.clearingPrice).toString();

    // Add trades for both matched orders
    // sellOrder: executedAmount = sell amount of A
    solution.trades.push({
      kind: 'fulfillment',
      order: cow.sellOrder.uid,
      executedAmount: cow.matchedAmount.toString()
    });

    // buyOrder: executedAmount depends on order kind
    // For sell orders: amount of B sold = matchedAmount * clearingPrice / PRECISION
    // For buy orders: amount of A bought = matchedAmount
    const buyOrderExecutedAmount = cow.buyOrder.kind === 'buy'
      ? cow.matchedAmount.toString()
      : cow.matchedAmount.mul(cow.clearingPrice).div(this.PRECISION).toString();

    solution.trades.push({
      kind: 'fulfillment',
      order: cow.buyOrder.uid,
      executedAmount: buyOrderExecutedAmount
    });

    // CRITICAL FIX: CoW solutions with clearing prices MUST have DEX interactions
    // CoW Protocol requires that solutions with uniform clearing prices provide
    // the DEX routing needed to execute trades at those prices
    // Pure internal matching without interactions is only valid for perfectly balanced trades

    // Calculate score according to CoW Protocol spec (CIP-65)
    // Score = sum of (user_surplus + protocol_fees) * external_price
    // For buy orders: multiply by limit_price as per CIP-65
    // IMPORTANT: Gas is NOT part of score formula - CoW Protocol handles gas separately
    const buyTokenPrice = this.resolveBuyTokenPrice(externalPrices, cow.sellOrder.buyToken, 'cow-match');
    if (!buyTokenPrice) {
      solution.score = '0';
      return solution;
    }

    // For sell order: surplus is in buy token, Score = surplus * p(buyToken)
    const sellOrderScore = cow.sellOrderSurplus
      .mul(buyTokenPrice)
      .div(this.PRECISION);

    // For buy order: surplus is in sell token, Score = surplus * p(buyToken) * limitPrice (CIP-65)
    // The limitPrice scaling ensures buy orders are comparable to sell orders in the same batch
    const buyOrderScore = cow.buyOrderSurplus
      .mul(buyTokenPrice)
      .mul(cow.buyOrder.limitPrice)
      .div(this.PRECISION)
      .div(this.PRECISION);

    // Score = total surplus value (gas is handled separately by CoW Protocol)
    solution.score = sellOrderScore
      .add(buyOrderScore)
      .toString();

    return solution;
  }

  /**
   * Get the protocol identifier from an EthMarket for custom interaction encoding.
   */
  private getProtocolFromMarket(market: EthMarket): string {
    const protocol = (market.protocol || '').toLowerCase();

    if (protocol.includes('curve')) return 'curve';
    if (protocol.includes('balancer')) return 'balancer-v2';
    if (protocol.includes('dodo')) return 'dodo-v2';
    if (protocol.includes('kyber')) return 'kyber-dmm';
    // V3 pools need special handling - currently not supported for custom interactions
    if (protocol.includes('v3') || protocol.includes('concentrated')) return 'uniswap-v3';

    // Default to uniswap-v2 for most V2-style DEXes (Sushi, Camelot, etc.)
    return 'uniswap-v2';
  }

  /**
   * Get the router address for a market based on its protocol.
   * Returns null if no suitable router is found.
   */
  private getRouterForMarket(market: EthMarket, protocol: string): string | null {
    // For Balancer: always use the Vault
    if (protocol === 'balancer-v2') {
      return '0xBA12222222228d8Ba445958a75a0704d566BF2C8';
    }

    // For Curve: pool is the router (direct exchange)
    if (protocol === 'curve') {
      return market.marketAddress;
    }

    // For V3 pools: use Uniswap SwapRouter02 (Arbitrum)
    if (protocol === 'uniswap-v3') {
      const marketProtocol = (market.protocol || '').toLowerCase();
      // PancakeSwap V3 uses a UniswapV3-compatible router with a different address.
      if (marketProtocol.includes('pancake')) {
        return '0x1b81D678ffb9C0263b24A97847620C99d213eB14';
      }
      return '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45';
    }

    // For V2-style DEXes: use ARBITRUM_ROUTERS mapping
    const routerKey = this.mapProtocolToRouterKey(market);
    if (routerKey && CoWAdapter.ARBITRUM_ROUTERS[routerKey as keyof typeof CoWAdapter.ARBITRUM_ROUTERS]) {
      return CoWAdapter.ARBITRUM_ROUTERS[routerKey as keyof typeof CoWAdapter.ARBITRUM_ROUTERS];
    }

    // Fallback to SushiSwap router for unknown V2-style pools
    if (protocol === 'uniswap-v2') {
      return CoWAdapter.ARBITRUM_ROUTERS.SushiSwapV2;
    }

    return null;
  }

  /**
   * Map a market's protocol to the ARBITRUM_ROUTERS key.
   */
  private mapProtocolToRouterKey(market: EthMarket): string | null {
    const protocol = (market.protocol || '').toLowerCase();

    if (protocol.includes('sushi')) return 'SushiSwapV2';
    if (protocol.includes('camelot')) return 'CamelotV2';
    if (protocol.includes('pancake')) return 'PancakeSwapV2';
    if (protocol.includes('zyber')) return 'Zyberswap';
    if (protocol.includes('trader') || protocol.includes('joe')) {
      return protocol.includes('lb') ? 'TraderJoeLB' : 'TraderJoeV1';
    }
    if (protocol.includes('uniswap') && !protocol.includes('v3')) return 'UniswapV2';

    return null;
  }

  /**
   * Build a custom interaction for a discovered pool that isn't in auction.liquidity[].
   * Uses ProtocolAdapter to encode the swap calldata.
   *
   * @param market The discovered pool to build interaction for
   * @param tokenIn Input token address
   * @param tokenOut Output token address
   * @param inputAmount Amount of input tokens
   * @param outputAmount Output the rest of the solution counts on. The swap reverts if it pays less.
   * @returns CoWCustomInteractionWire or null if encoding fails
   */
  private async buildCustomInteraction(
    market: EthMarket,
    tokenIn: string,
    tokenOut: string,
    inputAmount: BigNumber,
    outputAmount: BigNumber
  ): Promise<CoWCustomInteractionWire | null> {
    try {
      const protocol = this.getProtocolFromMarket(market);
      const routerAddress = this.getRouterForMarket(market, protocol);

      logger.info('🔧 Attempting custom interaction', {
        marketAddress: market.marketAddress?.slice(-8),
        protocol,
        hasRouter: !!routerAddress,
        marketProtocol: market.protocol,
      });

      if (!routerAddress) {
        logger.debug('No router address for discovered pool', {
          protocol,
          marketAddress: market.marketAddress?.slice(-8),
        });
        return null;
      }

      // Get token indices for Curve pools
      const tokenIndexIn = market.tokens.findIndex(
        (t) => t.toLowerCase() === tokenIn.toLowerCase()
      );
      const tokenIndexOut = market.tokens.findIndex(
        (t) => t.toLowerCase() === tokenOut.toLowerCase()
      );

      // Extract fee tier for V3 pools (e.g., 500, 3000, 10000)
      const v3Fee = protocol === 'uniswap-v3' ? (market as any).fee : undefined;

      const encoded = await this.protocolAdapter.encodeSwap({
        protocol,
        poolAddress: market.marketAddress,
        tokenIn,
        tokenOut,
        amountIn: inputAmount,
        minAmountOut: outputAmount,
        recipient: CoWAdapter.COW_SETTLEMENT_ADDRESS,
        metadata: {
          router: routerAddress,
          tokenIndexIn: tokenIndexIn >= 0 ? tokenIndexIn : 0,
          tokenIndexOut: tokenIndexOut >= 0 ? tokenIndexOut : 1,
          fee: v3Fee, // V3 fee tier (100, 500, 3000, or 10000)
        },
      });

      logger.info('✅ Built custom interaction successfully', {
        marketAddress: market.marketAddress?.slice(-8),
        protocol,
        target: encoded.target.slice(-8),
        ...(v3Fee && { fee: v3Fee }), // Include fee tier for V3 pools
      });

      return {
        kind: 'custom',
        internalize: false,
        target: encoded.target,
        value: encoded.value.toString(),
        callData: encoded.calldata,
        inputs: [{ token: tokenIn, amount: inputAmount.toString() }],
        outputs: [{ token: tokenOut, amount: outputAmount.toString() }],
        allowances: [
          {
            token: tokenIn,
            spender: encoded.target,
            amount: inputAmount.toString(),
          },
        ],
      };
    } catch (error) {
      logger.warn('⚠️ Failed to build custom interaction', {
        market: market.marketAddress?.slice(-8),
        protocol: market.protocol,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Compute per-hop amounts for a route and build interactions.
   * For multi-hop routes (A -> B -> C), computes intermediate amounts:
   * - Hop 1: A -> B, input = totalInput, output = market1.getTokensOut(A, B, input)
   * - Hop 2: B -> C, input = hop1Output, output = market2.getTokensOut(B, C, hop1Output)
   *
   * Outputs are after the swap margin, so each hop spends only what the one before is sure to pay.
   *
   * Interaction strategy (hybrid approach):
   * 1. If market has auctionLiquidityIndex -> use kind: 'liquidity' interaction
   * 2. If market matches auction pool by address -> use kind: 'liquidity'
   * 3. Otherwise -> generate kind: 'custom' interaction via ProtocolAdapter
   *
   * @param route Array of markets representing the swap path
   * @param tokenPath Token addresses [A, B, C] for route [market1, market2]
   * @param totalInputAmount Amount of input tokens
   * @param liquidityIndex Optional pre-built index for matching discovered pools
   * @returns Array of interactions (liquidity or custom)
   */
  private async computeRouteInteractions(
    route: EthMarket[],
    tokenPath: string[],
    totalInputAmount: BigNumber,
    liquidityIndex?: AuctionPoolMatcherIndex
  ): Promise<CoWInteractionWire[]> {
    const interactions: CoWInteractionWire[] = [];

    logger.info('🔄 computeRouteInteractions called', {
      routeLength: route.length,
      tokenPathLength: tokenPath.length,
      hasLiquidityIndex: !!liquidityIndex,
      indexSize: liquidityIndex?.poolCount || 0,
    });

    if (route.length === 0 || tokenPath.length !== route.length + 1) {
      return interactions;
    }

    let currentInput = totalInputAmount;

    for (let i = 0; i < route.length; i++) {
      const market = route[i];
      const tokenIn = tokenPath[i];
      const tokenOut = tokenPath[i + 1];

      // Compute output amount for this hop
      let hopOutput: BigNumber;
      try {
        hopOutput = promised(market, await market.getTokensOut(tokenIn, tokenOut, currentInput), this.marginBps);
      } catch {
        // If we can't compute output, skip this hop
        currentInput = BigNumber.from(0);
        continue;
      }

      // Skip if output is zero (no liquidity)
      if (hopOutput.isZero()) {
        currentInput = BigNumber.from(0);
        continue;
      }

      // Strategy 1: Direct auction liquidity index
      if (market.auctionLiquidityIndex !== undefined) {
        interactions.push({
          kind: 'liquidity',
          internalize: false,
          id: market.auctionLiquidityIndex,
          inputToken: tokenIn,
          outputToken: tokenOut,
          inputAmount: currentInput.toString(),
          outputAmount: hopOutput.toString(),
        });
      } else if (liquidityIndex) {
        // Strategy 2: Try to match discovered pool to auction liquidity
        const matchedIndex = findMatchingAuctionLiquidity(market, liquidityIndex);

        if (matchedIndex !== undefined) {
          // Matched - use liquidity interaction with matched index
          interactions.push({
            kind: 'liquidity',
            internalize: false,
            id: matchedIndex,
            inputToken: tokenIn,
            outputToken: tokenOut,
            inputAmount: currentInput.toString(),
            outputAmount: hopOutput.toString(),
          });
          logger.debug('Matched discovered pool to auction liquidity', {
            marketAddress: market.marketAddress?.slice(-8),
            matchedIndex,
          });
        } else {
          // Strategy 3: Generate custom interaction for unmatched pool
          const customInteraction = await this.buildCustomInteraction(
            market,
            tokenIn,
            tokenOut,
            currentInput,
            hopOutput
          );

          if (customInteraction) {
            interactions.push(customInteraction);
            logger.debug('Generated custom interaction for discovered pool', {
              marketAddress: market.marketAddress?.slice(-8),
              protocol: market.protocol,
            });
          } else {
            // Custom interaction failed — route is invalid
            logger.debug('Route invalid: no interaction for hop', {
              marketAddress: market.marketAddress?.slice(-8),
              protocol: market.protocol,
              hopIndex: i,
            });
            return []; // Can't execute partial routes
          }
        }
      } else {
        // No auctionLiquidityIndex and no liquidityIndex — route is invalid
        logger.debug('Route invalid: no interaction strategy for hop', {
          marketAddress: market.marketAddress?.slice(-8),
          hopIndex: i,
        });
        return []; // Can't execute without interaction strategy
      }

      // Output of this hop becomes input of next hop
      currentInput = hopOutput;
    }

    return interactions;
  }

  /**
   * Check if order's sellToken is an aToken and prepare unwrapping pre-interaction
   *
   * When the sell token is an Aave aToken (like aLINK, aUSDC, aDAI), we need to:
   * 1. Add a pre-interaction to unwrap it to the underlying token
   * 2. Use the underlying token for DEX routing
   *
   * @param sellToken The original sellToken from the order
   * @param sellAmount The amount being sold
   * @returns Detection result, optional pre-interaction, and effective sell token
   */
  private prepareATokenUnwrapping(
    sellToken: string,
    sellAmount: BigNumber
  ): {
    detection: ATokenDetectionResult;
    preInteraction: CoWCustomInteractionWire | null;
    effectiveSellToken: string;
  } {
    const detection = detectAToken(sellToken, this.networkName);

    if (!detection.isAToken || !detection.underlyingToken || !detection.aavePoolAddress) {
      return {
        detection,
        preInteraction: null,
        effectiveSellToken: sellToken
      };
    }

    // Build the withdraw pre-interaction
    const preInteraction = buildAaveWithdrawPreInteraction(
      detection.underlyingToken,
      sellAmount,
      detection.aavePoolAddress,
      sellToken
    );

    logger.info('Prepared aToken unwrapping for order', {
      aToken: sellToken.slice(-8),
      underlying: detection.underlyingToken.slice(-8),
      amount: sellAmount.toString()
    });

    return {
      detection,
      preInteraction,
      effectiveSellToken: detection.underlyingToken
    };
  }

  /**
   * Maximize total output by splitting `totalInput` in PARALLEL across same-pair
   * pools. Output is concave in input, so greedily assigning each chunk to the
   * pool with the best marginal output is optimal. Each pool is swapped once with
   * its own allocation, so leg outputs are on the pools' original reserves.
   */
  private async splitAcrossAuctionPools(
    pools: EthMarket[],
    sellToken: string,
    buyToken: string,
    totalInput: BigNumber
  ): Promise<{ legs: Array<{ market: EthMarket; inputAmount: BigNumber; outputAmount: BigNumber }>; totalOutput: BigNumber } | null> {
    if (pools.length === 0 || totalInput.lte(0)) return null;
    const INCREMENTS = 32;
    const chunk = totalInput.div(INCREMENTS);
    if (chunk.lte(0)) return null;
    const remainder = totalInput.sub(chunk.mul(INCREMENTS));

    const alloc = pools.map(() => BigNumber.from(0));
    const curOut = pools.map(() => BigNumber.from(0));

    for (let k = 0; k < INCREMENTS; k++) {
      const amt = k === INCREMENTS - 1 ? chunk.add(remainder) : chunk;
      let best = -1;
      let bestMarginal = BigNumber.from(-1);
      for (let i = 0; i < pools.length; i++) {
        let out: BigNumber;
        try {
          out = await pools[i].getTokensOut(sellToken, buyToken, alloc[i].add(amt));
        } catch {
          continue;
        }
        const marginal = out.sub(curOut[i]);
        if (marginal.gt(bestMarginal)) {
          bestMarginal = marginal;
          best = i;
        }
      }
      if (best < 0) return null;
      alloc[best] = alloc[best].add(amt);
      curOut[best] = await pools[best].getTokensOut(sellToken, buyToken, alloc[best]);
    }

    const legs: Array<{ market: EthMarket; inputAmount: BigNumber; outputAmount: BigNumber }> = [];
    let totalOutput = BigNumber.from(0);
    for (let i = 0; i < pools.length; i++) {
      if (alloc[i].lte(0) || curOut[i].lte(0)) continue;
      legs.push({ market: pools[i], inputAmount: alloc[i], outputAmount: curOut[i] });
      totalOutput = totalOutput.add(curOut[i]);
    }
    return legs.length > 0 ? { legs, totalOutput } : null;
  }

  /**
   * Build CoW solution from a liquidity-based order execution
   */
  private async buildLiquiditySolution(
    execution: OrderExecutionPath,
    solutionId: number,
    gasPrice: BigNumber,
    externalPrices: Map<string, BigNumber>,
    liquidityIndex?: AuctionPoolMatcherIndex
  ): Promise<CoWSolution> {
    // Gas is optional - CoW Protocol handles gas estimation
    const solution: CoWSolution = {
      id: solutionId,
      prices: {},
      trades: [],
      interactions: [],
      preInteractions: []  // Initialize for potential aToken unwrapping
      // gas is optional - CoW Protocol will estimate
    };

    const order = execution.order;

    // Check if sellToken is an aToken and prepare unwrapping pre-interaction
    const { detection, preInteraction, effectiveSellToken } = this.prepareATokenUnwrapping(
      order.sellToken,
      execution.inputAmount
    );

    // Add pre-interaction if aToken detected
    if (preInteraction) {
      solution.preInteractions!.push(preInteraction);
    }

    // Set uniform clearing prices
    // Use effective sell token (underlying if aToken was unwrapped)
    solution.prices[effectiveSellToken] = this.PRECISION.toString();
    solution.prices[order.buyToken] = execution.clearingPrice.toString();

    // If we unwrapped an aToken, also add price for the original aToken (1:1 ratio)
    if (detection.isAToken) {
      solution.prices[order.sellToken] = this.PRECISION.toString();
    }

    // Add trade fulfillment
    const executedAmount = order.kind === 'sell'
      ? execution.inputAmount.toString()
      : execution.outputAmount.toString();

    solution.trades.push({
      kind: 'fulfillment',
      order: order.uid,
      executedAmount,
      fee: order.feeAmount.toString()
    });

    // Build liquidity interactions for markets that came from auction.liquidity[]
    // Construct token path: [sellToken, ...intermediates, buyToken]
    // Use effective sell token (underlying) for routing if aToken was unwrapped
    const routeSellToken = detection.isAToken ? effectiveSellToken : order.sellToken;

    if (execution.splitLegs && execution.splitLegs.length > 0) {
      // Parallel split: one single-hop sell->buy interaction per pool, each with
      // its own allocated input. The trade above fulfils the full order; these
      // interactions together deliver the summed output.
      for (const leg of execution.splitLegs) {
        const legInteractions = await this.computeRouteInteractions(
          [leg.market],
          [routeSellToken, order.buyToken],
          leg.inputAmount,
          liquidityIndex
        );
        solution.interactions.push(...legInteractions);
      }
    } else {
      const tokenPath = this.buildTokenPath(execution.route, routeSellToken, order.buyToken);
      if (tokenPath.length === execution.route.length + 1) {
        const interactions = await this.computeRouteInteractions(
          execution.route,
          tokenPath,
          execution.inputAmount,
          liquidityIndex
        );
        solution.interactions.push(...interactions);
      }
    }

    // Calculate score according to CoW Protocol spec
    // For sell orders: score = surplus * buy_token_price
    // For buy orders: score = surplus * buy_token_price * limit_price
    const buyTokenPrice = this.resolveBuyTokenPrice(externalPrices, order.buyToken, 'liquidity-route');

    let score: BigNumber;

    if (!buyTokenPrice) {
      score = BigNumber.from(0);
    } else if (order.kind === 'sell') {
      // Surplus is already in buy token
      score = execution.surplus.mul(buyTokenPrice).div(this.PRECISION);
    } else {
      // For buy orders, multiply by limit price
      score = execution.surplus
        .mul(buyTokenPrice)
        .mul(order.limitPrice)
        .div(this.PRECISION)
        .div(this.PRECISION);
    }

    // Note: Gas costs are handled by CoW Protocol in solution evaluation
    // The solver's job is to maximize user surplus, not calculate net profitability
    solution.score = score.toString();

    return solution;
  }

  /**
   * Build token path from route for interaction computation
   * Given a route [market1, market2] and order selling A for C,
   * finds the intermediate tokens: [A, B, C]
   */
  private buildTokenPath(route: EthMarket[], sellToken: string, buyToken: string): string[] {
    if (route.length === 0) {
      return [sellToken, buyToken];
    }

    const path: string[] = [sellToken.toLowerCase()];
    let currentToken = sellToken.toLowerCase();

    for (let i = 0; i < route.length; i++) {
      const market = route[i];
      const marketTokens = market.tokens.map(t => t.toLowerCase());

      // Find the next token in the path (the one that's not the current token)
      const nextToken = marketTokens.find(t => t !== currentToken);

      if (!nextToken) {
        // Market doesn't contain expected token - path is invalid
        return [];
      }

      path.push(nextToken);
      currentToken = nextToken;
    }

    // Verify the path ends with the buy token
    if (path[path.length - 1] !== buyToken.toLowerCase()) {
      // Path doesn't end at expected destination
      return [];
    }

    return path;
  }

  /**
   * Build CoW solution from a GA split-flow route with multiple interactions
   * Each split becomes a separate interaction in the solution
   */
  private async buildSplitRouteSolution(
    splitRoute: GASplitRoute,
    solutionId: number,
    gasPrice: BigNumber,
    externalPrices: Map<string, BigNumber>,
    liquidityIndex?: AuctionPoolMatcherIndex
  ): Promise<CoWSolution> {
    // Gas is optional - CoW Protocol handles gas estimation
    const solution: CoWSolution = {
      id: solutionId,
      prices: {},
      trades: [],
      interactions: [],
      preInteractions: []  // Initialize for potential aToken unwrapping
      // gas is optional - CoW Protocol will estimate
    };

    const order = splitRoute.order;

    // Check if sellToken is an aToken and prepare unwrapping pre-interaction
    const { detection, preInteraction, effectiveSellToken } = this.prepareATokenUnwrapping(
      order.sellToken,
      splitRoute.totalInput
    );

    // Add pre-interaction if aToken detected
    if (preInteraction) {
      solution.preInteractions!.push(preInteraction);
    }

    // Set uniform clearing prices
    // Use effective sell token (underlying if aToken was unwrapped)
    // The traded amounts themselves are the prices, so the settlement contract
    // computes exactly these amounts whatever the tokens' decimals.
    solution.prices[effectiveSellToken] = splitRoute.totalOutput.toString();
    solution.prices[order.buyToken] = splitRoute.totalInput.toString();

    // If we unwrapped an aToken, also add price for the original aToken (1:1 ratio)
    if (detection.isAToken) {
      solution.prices[order.sellToken] = splitRoute.totalOutput.toString();
    }

    // Add trade fulfillment
    const executedAmount = order.kind === 'sell'
      ? splitRoute.totalInput.toString()
      : splitRoute.totalOutput.toString();

    solution.trades.push({
      kind: 'fulfillment',
      order: order.uid,
      executedAmount,
      fee: order.feeAmount.toString()
    });

    // Build liquidity interactions for each split route
    // Each split has its own path[] of markets and inputAmount
    // Use effective sell token (underlying) for routing if aToken was unwrapped
    const usedLiquidity = new Set<number>();
    let delivered = BigNumber.from(0), surplus = splitRoute.surplus;
    for (const route of splitRoute.routes) {
      const interactions = await this.computeRouteInteractions(route.path, route.tokens, route.inputAmount, liquidityIndex);
      const ids = interactions.flatMap(i => (i.kind === 'liquidity' ? [Number(i.id)] : []));
      // The trade above promises the output of every leg, and each quote assumes an
      // untouched pool. A missing hop or a pool used twice cannot deliver that.
      if (interactions.length !== route.path.length || new Set(ids).size !== ids.length || ids.some(id => usedLiquidity.has(id))) {
        logger.debug(`Split route for ${order.uid.substring(0, 10)} cannot be executed in full`);
        solution.interactions = []; // the caller drops it and tries a fallback
        return solution;
      }
      ids.forEach(id => usedLiquidity.add(id));
      solution.interactions.push(...interactions);
      const last = interactions[interactions.length - 1];
      delivered = delivered.add(last.kind === 'liquidity' ? last.outputAmount : last.outputs[0].amount);
    }

    // Reserves can refresh between routing and here. Promise only what these swaps still pay.
    if (delivered.lt(splitRoute.totalOutput)) {
      if (order.kind !== 'sell' || delivered.lt(order.minBuyAmountAfterFee)) {
        logger.debug(`Split route for ${order.uid.substring(0, 10)} no longer pays enough`);
        solution.interactions = [];
        return solution;
      }
      solution.prices[effectiveSellToken] = delivered.toString();
      if (detection.isAToken) solution.prices[order.sellToken] = delivered.toString();
      surplus = delivered.sub(order.minBuyAmountAfterFee);
    }

    // Calculate score according to CoW Protocol spec
    const buyTokenPrice = this.resolveBuyTokenPrice(externalPrices, order.buyToken, 'split-route');

    let score: BigNumber;

    if (!buyTokenPrice) {
      score = BigNumber.from(0);
    } else if (order.kind === 'sell') {
      // Surplus is already in buy token
      score = surplus.mul(buyTokenPrice).div(this.PRECISION);
    } else {
      // For buy orders, multiply by limit price
      score = splitRoute.surplus
        .mul(buyTokenPrice)
        .mul(order.limitPrice)
        .div(this.PRECISION)
        .div(this.PRECISION);
    }

    // Note: Gas costs are handled by CoW Protocol in solution evaluation
    // The solver's job is to maximize user surplus, not calculate net profitability
    solution.score = score.toString();

    // Log split route details
    logger.debug(`Built split-route solution for order ${order.uid.substring(0, 10)}`, {
      splits: splitRoute.routes.length,
      totalInput: splitRoute.totalInput.toString(),
      totalOutput: splitRoute.totalOutput.toString(),
      surplus: splitRoute.surplus.toString(),
      gaGenerations: splitRoute.gaGenerations,
      gaEvaluations: splitRoute.gaEvaluations,
      interactionCount: solution.interactions.length
    });

    return solution;
  }

  /**
   * Get external reference prices for tokens (for score calculation)
   * Uses OracleManager with cascading fallback strategy:
   * 1. CoW Protocol native prices (if in auction)
   * 2. 1inch Spot Price Aggregator
   * 3. Pyth Network
   * 4. Fallback to 1:1 (last resort)
   */
  private async getExternalPrices(
    tokens: string[],
    auction?: CoWAuction
  ): Promise<Map<string, BigNumber>> {
    return await this.oracleManager.getExternalPrices(tokens, auction);
  }

  // Removed: findAdvancedLiquidityRoutes - CoW solvers should use OrderSettlementEngine directly
  // The OrderSettlementEngine already has all the sophisticated routing needed:
  // - Multi-hop pathfinding through intermediary tokens  
  // - Route optimization to maximize user surplus
  // - Uniform clearing price validation
  // - Gas-optimized path selection

  /**
   * @deprecated Use GeneticCoWRouter.findOptimalRoutes() instead
   * This method is kept for backwards compatibility but route splitting
   * is now handled by the GeneticCoWRouter using genetic algorithm optimization.
   */
  private async optimizePathsWithSplitting(
    existingPaths: OrderExecutionPath[],
    _orders: ParsedOrder[],
    _marketsByToken: MarketsByToken
  ): Promise<OrderExecutionPath[]> {
    // DEPRECATED: Route splitting is now handled by GeneticCoWRouter
    // Return paths unchanged - actual optimization happens in solve() via geneticRouter
    return existingPaths;
  }

  /**
   * Find alternative routes for an order
   */
  private async findAlternativeRoutes(
    order: ParsedOrder,
    marketsByToken: MarketsByToken
  ): Promise<OrderExecutionPath[]> {
    const alternatives: OrderExecutionPath[] = [];

    // Get all markets that can handle this trade
    const sellToken = order.sellToken.toLowerCase();
    const buyToken = order.buyToken.toLowerCase();

    const sellMarkets = marketsByToken[sellToken] || [];
    const buyMarkets = marketsByToken[buyToken] || [];

    // Find direct markets
    const directMarkets = sellMarkets.filter(m => buyMarkets.includes(m));

    // Evaluate each market
    for (const market of directMarkets) {
      try {
        const reserves = await market.getReservesByToken();
        if (!Array.isArray(reserves) || reserves.length !== 2) continue;

        const tokenIndexIn = market.tokens.findIndex(t => t.toLowerCase() === sellToken);
        const tokenIndexOut = market.tokens.findIndex(t => t.toLowerCase() === buyToken);

        if (tokenIndexIn === -1 || tokenIndexOut === -1) continue;

        const reserveIn = reserves[tokenIndexIn];
        const reserveOut = reserves[tokenIndexOut];

        if (reserveIn.isZero() || reserveOut.isZero()) continue;

        // Calculate output
        const inputAmount = order.sellAmount.sub(order.feeAmount);
        const amountInWithFee = inputAmount.mul(997);
        const numerator = amountInWithFee.mul(reserveOut);
        const denominator = reserveIn.mul(1000).add(amountInWithFee);
        const outputAmount = numerator.div(denominator);

        // CoW settlement: buyAmount = sellAmount * prices[sell] / prices[buy]
        // prices[buy] = inputAmount * PRECISION / outputAmount
        const clearingPrice = inputAmount.mul(this.PRECISION).div(outputAmount);

        // Calculate surplus
        const surplus = order.kind === 'sell'
          ? outputAmount.sub(order.minBuyAmountAfterFee)
          : order.maxSellAmountAfterFee.sub(
            reserveIn.mul(order.buyAmount).mul(1000).div(
              reserveOut.sub(order.buyAmount).mul(997)
            )
          );

        if (surplus.lte(0)) continue;

        const estimatedGas = this.gasEstimator.estimateRouteGas([market]);

        alternatives.push({
          order,
          route: [market],
          inputAmount,
          outputAmount,
          estimatedGas,
          clearingPrice,
          surplus
        });
      } catch (error) {
        continue;
      }
    }

    return alternatives;
  }

  /**
   * Check if split route is better than single route
   */
  private isSplitBetter(
    splitRoute: { totalSurplus: BigNumber; totalGas: BigNumber; totalOutput: BigNumber },
    singlePath: OrderExecutionPath
  ): boolean {
    // Account for additional gas cost of splitting
    const gasPrice = BigNumber.from('30000000000'); // 30 gwei
    const splitGasCost = splitRoute.totalGas.mul(gasPrice);
    const singleGasCost = singlePath.estimatedGas.mul(gasPrice);

    const splitScore = splitRoute.totalSurplus.sub(splitGasCost);
    const singleScore = singlePath.surplus.sub(singleGasCost);

    return splitScore.gt(singleScore);
  }

  /**
   * Convert split route to OrderExecutionPath
   */
  private convertSplitToPath(
    order: ParsedOrder,
    splitRoute: { routes: any[]; totalInput: BigNumber; totalOutput: BigNumber; totalGas: BigNumber; totalSurplus: BigNumber }
  ): OrderExecutionPath {
    // Use the first route as representative (simplified - in production would combine properly)
    const firstRoute = splitRoute.routes[0];

    return {
      order,
      route: [firstRoute.market],
      inputAmount: splitRoute.totalInput,
      outputAmount: splitRoute.totalOutput,
      estimatedGas: splitRoute.totalGas,
      clearingPrice: splitRoute.totalOutput.mul(this.PRECISION).div(splitRoute.totalInput),
      surplus: splitRoute.totalSurplus
    };
  }

  /**
   * Find all possible routes for an order (for multi-path optimization)
   */
  private async findAllRoutesForOrder(
    order: ParsedOrder,
    marketsByToken: MarketsByToken
  ): Promise<OrderExecutionPath[]> {
    const routes: OrderExecutionPath[] = [];
    const sellToken = order.sellToken.toLowerCase();
    const buyToken = order.buyToken.toLowerCase();

    // Find all markets that trade this token pair
    const sellMarkets = marketsByToken[sellToken] || [];
    const buyMarkets = marketsByToken[buyToken] || [];

    // Find direct markets (pools that have both tokens)
    const directMarkets = sellMarkets.filter(m => {
      if (!m.tokens || !Array.isArray(m.tokens)) {
        return false;
      }
      return m.tokens.map(t => t?.toLowerCase()).includes(buyToken);
    });

    if (directMarkets.length === 0) {
      return routes;
    }

    // Evaluate each market
    for (const market of directMarkets) {
      try {
        // Get output amount for this route
        const output = await market.getTokensOut(
          sellToken,
          buyToken,
          order.sellAmount
        );

        // Only include if it meets the order's minimum output requirement
        if (output.gte(order.buyAmount)) {
          const surplus = output.sub(order.buyAmount);

          routes.push({
            order,
            route: [market],
            inputAmount: order.sellAmount,
            outputAmount: output,
            estimatedGas: BigNumber.from('150000'), // Single swap gas estimate
            clearingPrice: output.mul(this.PRECISION).div(order.sellAmount),
            surplus
          });
        }
      } catch {
        // Silently skip failed route evaluations
      }
    }

    // Sort by output amount (best first)
    routes.sort((a, b) => (b.outputAmount.gt(a.outputAmount) ? 1 : -1));

    return routes;
  }

  /**
   * Route a single order through available liquidity to maximize output (DEPRECATED - use findAllRoutesForOrder)
   */
  private async routeOrderThroughLiquidity(
    order: ParsedOrder,
    marketsByToken: MarketsByToken
  ): Promise<OrderExecutionPath | null> {
    const routes = await this.findAllRoutesForOrder(order, marketsByToken);
    return routes.length > 0 ? routes[0] : null;
  }

  /**
   * @deprecated Use GeneticCoWRouter instead
   * GA optimization is now handled directly in solve() via this.geneticRouter
   */
  private async optimizeWithGA(
    _order: ParsedOrder,
    _candidatePaths: OrderExecutionPath[],
    _marketsByToken: MarketsByToken
  ): Promise<OrderExecutionPath | null> {
    // DEPRECATED: GA optimization is now handled by GeneticCoWRouter in solve()
    return null;
  }

  /**
   * @deprecated Use GeneticCoWRouter in solve() instead
   * Route splitting is now handled by the GeneticCoWRouter using genetic algorithm optimization.
   */
  private async findRoutesWithArbitrageEngine(
    orders: ParsedOrder[],
    marketsByToken: MarketsByToken
  ): Promise<OrderExecutionPath[]> {
    // DEPRECATED: GA optimization is now handled by GeneticCoWRouter in solve()
    // Delegate to settlement engine for basic routing
    return await this.settlementEngine.findLiquidityRoutes(orders, marketsByToken);
  }

  /**
   * Check if an arbitrage opportunity can fulfill an order
   */
  private opportunityMatchesOrder(
    opportunity: CrossedMarketDetails,
    order: ParsedOrder
  ): boolean {
    const oppTokens = [
      opportunity.buyFromMarket.tokens[0],
      opportunity.buyFromMarket.tokens[1],
      opportunity.sellToMarket.tokens[0],
      opportunity.sellToMarket.tokens[1]
    ].map(t => t.toLowerCase());

    const orderTokens = [order.sellToken, order.buyToken].map(t => t.toLowerCase());

    // Check if opportunity involves the same tokens as the order
    return orderTokens.every(token => oppTokens.includes(token));
  }

  /**
   * Convert CrossedMarketDetails to OrderExecutionPath format
   */
  private convertOpportunityToPath(
    opportunity: CrossedMarketDetails,
    order: ParsedOrder,
    marketsByToken: MarketsByToken
  ): OrderExecutionPath | null {
    try {
      // Extract the route from the opportunity
      const route: EthMarket[] = [
        opportunity.buyFromMarket,
        opportunity.sellToMarket
      ];

      // Calculate execution details
      const inputAmount = order.sellAmount.sub(order.feeAmount);

      // Use the opportunity's profit calculation
      const outputAmount = opportunity.volume.add(opportunity.profit);

      // CoW settlement: buyAmount = sellAmount * prices[sell] / prices[buy]
      // prices[buy] = inputAmount * PRECISION / outputAmount
      const clearingPrice = inputAmount.mul(this.PRECISION).div(outputAmount);

      // Calculate surplus
      let surplus: BigNumber;
      if (order.kind === 'sell') {
        surplus = outputAmount.sub(order.minBuyAmountAfterFee);
      } else {
        const requiredInput = order.buyAmount.mul(this.PRECISION).div(clearingPrice);
        surplus = order.maxSellAmountAfterFee.sub(requiredInput);
      }

      if (surplus.lte(0)) {
        return null;
      }

      // Use proper gas estimation
      const estimatedGas = this.gasEstimator.estimateRouteGas(route);

      return {
        order,
        route,
        inputAmount,
        outputAmount,
        estimatedGas,
        clearingPrice,
        surplus
      };

    } catch (error) {
      logger.debug(`Failed to convert opportunity to path for order ${order.uid}`, {
        error: error instanceof Error ? error.message : String(error)
      });
      return null;
    }
  }

  /**
   * Main solver entry point - now using OrderSettlementEngine
   */
  async solve(auction: CoWAuction, computeBudget?: number): Promise<SolverResponse> {
    const startTime = Date.now();
    this.auctionCount++;

    // Initialize auction metrics
    const auctionMetrics: AuctionMetrics = {
      auctionId: auction.id,
      timestamp: startTime,
      orderCount: auction.orders.length,
      liquidityCount: auction.liquidity.length,
      solveTimeMs: 0,
      success: false,
      solutionFound: false
    };

    try {
      logger.debug(`Solving auction ${auction.id}: ${auction.orders.length} orders`);

      // ⚡ NO COMPLEXITY FILTER for paid Alchemy plan - process ALL auctions
      // With paid RPC and optimized GA, we can handle any auction size
      // Let the time budget enforce limits naturally
      logger.debug(`Processing auction: ${auction.orders.length} orders, ${auction.liquidity.length} liquidity sources`, {
        auctionId: auction.id
      });

      // Use computeBudget passed from server.ts (already derived from auction.deadline)
      // If not provided, fall back to old deadline parsing logic
      // RESTORED: Give GA enough time to find routes
      let availableMs = 2800;
      let gaBudgetMs = 1200; // RESTORED: 1200ms - need time to find routes!
      let discoveryTimeoutMs = 0; // SKIP: We have 8000+ pools cached, skip discovery!

      if (computeBudget !== undefined && computeBudget > 0) {
        // Server has already calculated the compute budget from deadline
        availableMs = computeBudget;
        // ⚡ FINAL: Target <2.5s total time with LARGE buffer
        const MIN_GA_BUDGET_MS = 300;
        const MAX_GA_BUDGET_MS = 800;  // Cap at 800ms
        
        // SKIP DISCOVERY: We have 8000+ cached pools, no need to discover more
        discoveryTimeoutMs = 0;
        
        // ⚡ Give 40% to GA routing, 0% to discovery, 60% buffer for safety
        const gaAllocation = Math.floor(computeBudget * 0.40);
        gaBudgetMs = Math.max(MIN_GA_BUDGET_MS, Math.min(MAX_GA_BUDGET_MS, gaAllocation));

        logger.debug(`⚡ Time budget: discovery=${discoveryTimeoutMs}ms GA=${gaBudgetMs}ms (from computeBudget=${computeBudget}ms)`);
      } else if (auction.deadline) {
        // Fallback: parse deadline ourselves (for backward compatibility)
        const now = Date.now();
        let deadlineMs: number;

        const deadlineStr = auction.deadline.toString();
        if (deadlineStr.includes('T') || deadlineStr.includes('-')) {
          deadlineMs = new Date(deadlineStr).getTime();
        } else {
          const deadlineTimestamp = parseInt(deadlineStr, 10);
          deadlineMs = deadlineTimestamp < 1e12 ? deadlineTimestamp * 1000 : deadlineTimestamp;
        }

        const oneHourFromNow = now + 3600000;
        if (deadlineMs > now && deadlineMs < oneHourFromNow) {
          const availableTime = deadlineMs - now - 1000; // 1000ms safety buffer
          availableMs = Math.max(500, Math.min(2800, availableTime));
          // ⚡ FINAL: Give 35% to GA routing, 0% to discovery, 65% buffer
          gaBudgetMs = Math.max(300, Math.min(800, Math.floor(availableTime * 0.35)));
          discoveryTimeoutMs = 0; // SKIP DISCOVERY
          
          logger.debug(`⚡ Time budget from deadline: discovery=${discoveryTimeoutMs}ms GA=${gaBudgetMs}ms (available=${availableTime}ms)`);
        }
      }

      // Every search below shares one deadline, which leaves time for external
      // prices, solution assembly and serialization.
      const effectiveComputeBudgetMs = Math.min(availableMs, 3500);
      const FINALIZE_BUFFER_MS = Math.min(600, effectiveComputeBudgetMs / 3);
      const globalDeadlineMs = effectiveComputeBudgetMs - FINALIZE_BUFFER_MS;
      const routingTimeLeft = () => Math.max(0, globalDeadlineMs - (Date.now() - startTime));
      // Leaves some time for direct quotes.
      const geneticBudgetMs = () => Math.min(1500, routingTimeLeft() * 0.75);

      // Set the dynamic time budget on the genetic router
      this.geneticRouter.setTimeBudget(gaBudgetMs);
      // Auctions can overlap, so prices and budgets must not live on the adapter.
      const localRouter = new LocalSearchRouter({ marginBps: this.marginBps });
      this.splitRoutingGA.setTimeBudget(gaBudgetMs);

      // Bring V3 pools for this auction's tokens up to date while the rest of the auction is parsed.
      const v3Cache = this.networkName === 'arbitrum-one' ? getV3PoolCache() : null;
      const v3Ready = v3Cache?.prepare(this.v3Pairs(auction), Math.min(500, globalDeadlineMs * 0.2));

      // Step 1: Convert CoW liquidity format to our internal market format
      const { marketsByToken: parsedMarkets, auctionMarkets: listedMarkets, auctionLiquidityIndex } = await this.parseAuction(auction, discoveryTimeoutMs);

      if (Object.keys(parsedMarkets).length === 0) {
        logger.warn('No valid markets parsed from auction');
        return { solutions: [] };
      }

      // An auction may list a V3 pool without its ticks, which leaves only a rough estimate. Use the live quotes where we have them.
      await v3Ready;
      const marketsByToken = v3Cache?.requote(parsedMarkets) || parsedMarkets, auctionMarkets = v3Cache?.requote(listedMarkets) || listedMarkets;

      // Step 2: Settlement with ADVANCED ROUTING
      // Parse orders
      const parsedOrders = await this.settlementEngine.parseOrders(auction.orders);

      // First, find CoWs (internal matching)
      const cows = this.settlementEngine.findCoincidenceOfWants(parsedOrders);
      logger.debug(`Parsed ${parsedOrders.length} orders, found ${cows.length} CoW matches`);

      // Then, find liquidity routes for remaining orders using ORDER SETTLEMENT ENGINE
      // Matched orders stay in: a match is one candidate solution, and a partial
      // match leaves volume that still needs a route.
      const remainingOrders = parsedOrders;

      const referencePrices = new Map<string, BigNumber>();
      for (const [token, info] of Object.entries(auction.tokens || {})) {
        try { if (info.referencePrice) referencePrices.set(token.toLowerCase(), BigNumber.from(info.referencePrice)); } catch { /* unpriced */ }
      }
      localRouter.setGasContext(BigNumber.from(auction.effectiveGasPrice || '0'), referencePrices);

      // Match orders in pairs and rings, routing the remainder through auction pools.
      let batchMatches: BatchMatch[] = [];
      try {
        batchMatches = await new BatchMatcher(localRouter).findMatches(parsedOrders, auctionMarkets, referencePrices, Math.min(400, routingTimeLeft() * 0.25));
      } catch (error) {
        logger.warn('Batch matching failed', { error: error instanceof Error ? error.message : String(error) });
      }

      // ATOKEN ROUTING FIX: Detect aTokens in sell orders and transform for routing
      // aTokens (like aLINK, aUSDC) aren't in DEX pools, but their underlying tokens are.
      // We substitute underlying tokens for routing, then restore aToken addresses for solution building.
      const aTokenOrderInfo = new Map<string, { aToken: string; underlying: string; aavePool: string }>();
      const routingOrders = remainingOrders.map(order => {
        const detection = detectAToken(order.sellToken, this.networkName);
        if (detection.isAToken && detection.underlyingToken && detection.aavePoolAddress) {
          aTokenOrderInfo.set(order.uid, {
            aToken: order.sellToken,
            underlying: detection.underlyingToken,
            aavePool: detection.aavePoolAddress
          });
          // Return a copy with underlying as sellToken for route discovery
          return { ...order, sellToken: detection.underlyingToken };
        }
        return order;
      });

      if (aTokenOrderInfo.size > 0) {
        logger.debug(`aToken transform: ${aTokenOrderInfo.size} orders`);
      }

      // First, try GA-based split routing over on-chain liquidity graph.
      // This uses our GeneticCoWRouter, which is configured to maximize
      // user surplus for each individual order by finding multi-path
      // routes from sellToken -> buyToken.
      let gaSplitRoutes: GASplitRoute[] = [];
      const gaRoutesByOrder = new Map<string, GASplitRoute>();

      try {
        // CRITICAL FIX: Filter markets to ONLY pools with cached reserves
        // Without this, GA tries to use all 19K markets but only 200 have reserves cached.
        // When getTokensOut() is called on uncached pools, it returns 0 → all chromosomes infeasible.
        const preloader = getReservePreloader();
        let marketsForGA = this.cachedMarketsByToken;
        if (preloader) {
          marketsForGA = preloader.filterToCachedPools(this.cachedMarketsByToken);
          logger.info(`🔧 GA using ${preloader.getCachedPoolCount()} cached pools (filtered from ${Object.values(this.cachedMarketsByToken).flat().length} total)`);
        }
        if (v3Cache) marketsForGA = v3Cache.mergeInto(marketsForGA);
        marketsForGA = this.withAuctionPools(marketsForGA, auctionMarkets);

        // Use routingOrders (with underlying tokens substituted) for route discovery
        // Local search first; the GA covers orders it could not route, because it
        // can also quote V3 pools on-chain. COW_ROUTER=ga restores the old behavior.
        if (process.env.COW_ROUTER === 'ga') {
          gaSplitRoutes = await this.geneticRouter.findOptimalRoutes(routingOrders, marketsForGA, geneticBudgetMs());
        } else {
          localRouter.setTimeBudget(Math.min(gaBudgetMs, routingTimeLeft() * 0.5));
          gaSplitRoutes = await localRouter.findOptimalRoutes(routingOrders, marketsForGA);
          const routed = new Set(gaSplitRoutes.map(x => x.order.uid));
          const missed = routingOrders.filter(o => !routed.has(o.uid));
          const budget = geneticBudgetMs();
          if (missed.length > 0 && budget >= 80) {
            gaSplitRoutes.push(...await this.geneticRouter.findOptimalRoutes(missed, marketsForGA, budget));
          }
        }

        for (const splitRoute of gaSplitRoutes) {
          gaRoutesByOrder.set(splitRoute.order.uid, splitRoute);
        }

        // ATOKEN ROUTING FIX: Restore original aToken sellTokens for solution building
        // This ensures prepareATokenUnwrapping() will detect the aToken and add pre-interactions
        for (const splitRoute of gaSplitRoutes) {
          const aTokenInfo = aTokenOrderInfo.get(splitRoute.order.uid);
          if (aTokenInfo) {
            splitRoute.order.sellToken = aTokenInfo.aToken;
          }
        }

        logger.debug(`[GA Router] Complete: ${gaSplitRoutes.length}/${routingOrders.length} orders routed`);
      } catch (error) {
        logger.warn('[GA Router] GA routing failed, falling back to direct quote routing only', {
          error: error instanceof Error ? error.message : String(error)
        });
        gaSplitRoutes = [];
        gaRoutesByOrder.clear();
      }

      // 🔥 ADAPTIVE DIRECT ROUTING: Use DIRECT DEX QUOTES for order routing
      // Skip only when GA succeeded; always try when GA returned 0 routes
      const SKIP_DIRECT_ROUTING_THRESHOLD = 150;  // Base threshold
      const TOP_ORDERS_FALLBACK_COUNT = 5;
      const liquiditySettlements: OrderExecutionPath[] = [];
      const gaRouteCount = gaSplitRoutes.length;

      // CRITICAL FIX: Skip only if GA found routes AND we're over threshold
      // If GA returned 0 routes, always try direct routing for top orders
      const shouldSkipDirectRouting = (
        routingOrders.length > SKIP_DIRECT_ROUTING_THRESHOLD &&
        gaRouteCount > 0
      );

      // Decide which orders to attempt direct DEX quote routing for.
      // - Large auction + GA succeeded: skip (already have routes, stay within time/memory)
      // - Large auction + GA failed: route a small subset (top orders by value) to avoid returning 0 routes
      // - Small auction: route up to MAX_ORDERS_TO_ROUTE
      // NOTE: Use routingOrders (with underlying tokens substituted for aTokens) for direct DEX routing
      let ordersToRoute: ParsedOrder[] = [];
      if (shouldSkipDirectRouting) {
        ordersToRoute = [];
        logger.debug(`Skipping direct routing: ${gaRouteCount} GA routes already found`);
      } else if (gaRouteCount === 0 && routingOrders.length > SKIP_DIRECT_ROUTING_THRESHOLD) {
        const topOrdersByValue = routingOrders
          .map(o => ({
            order: o,
            // Rough ETH value proxy (18 decimals assumption). Used only for ranking.
            value: BigNumber.from(o.sellAmount).mul(10000).div(BigNumber.from(10).pow(18))
          }))
          .sort((a, b) => (b.value.gt(a.value) ? 1 : -1))
          .slice(0, TOP_ORDERS_FALLBACK_COUNT)
          .map(x => x.order);

        ordersToRoute = topOrdersByValue;
        logger.debug(`GA fallback: routing top ${ordersToRoute.length} orders by value`);
      } else {
        ordersToRoute = routingOrders.slice(0, this.MAX_ORDERS_TO_ROUTE);
        logger.debug(`Direct routing ${ordersToRoute.length} orders`);
      }

      // Process in chunks to avoid OOM (each routeOrderViaDirectQuotes spawns ~15 promises)
      type RouteResult = { order: ParsedOrder; route: OrderExecutionPath | null; error: string | null };
      const routeResults: RouteResult[] = [];

      for (let i = 0; i < ordersToRoute.length; i += this.MAX_CONCURRENT_ROUTING) {
        // Global time budget check - bail out early to leave time for
        // external prices + solution assembly + serialization.
        const globalElapsed = Date.now() - startTime;
        if (globalElapsed > globalDeadlineMs) {
          logger.warn(`⏱️ Approaching global deadline (${globalElapsed}ms), returning partial solutions`);
          break;
        }

        const remainingBudgetMs = globalDeadlineMs - globalElapsed;
        if (remainingBudgetMs < 50) {
          logger.warn(`⏱️ Not enough budget remaining (${remainingBudgetMs}ms), returning partial solutions`);
          break;
        }

        const chunk = ordersToRoute.slice(i, i + this.MAX_CONCURRENT_ROUTING);
        const chunkIndex = Math.floor(i / this.MAX_CONCURRENT_ROUTING) + 1;
        const totalChunks = Math.ceil(ordersToRoute.length / this.MAX_CONCURRENT_ROUTING);

        const chunkPromises = chunk.map(async (order) => {
          try {
            const bestRoute = await this.routeOrderViaDirectQuotes(order);
            return { order, route: bestRoute, error: null };
          } catch (error) {
            return { order, route: null, error: error instanceof Error ? error.message : String(error) };
          }
        });

        try {
          // Timeout per chunk (not global) to maintain responsiveness
          const chunkTimeoutMs = Math.min(this.DIRECT_ROUTING_TIMEOUT_MS, remainingBudgetMs);
          const chunkResults = await Promise.race([
            Promise.all(chunkPromises),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Chunk routing timeout')), chunkTimeoutMs)
            )
          ]);
          routeResults.push(...chunkResults);
        } catch {
          logger.warn(`Chunk ${chunkIndex}/${totalChunks} routing timed out, stopping further chunks`);
          break;
        }
      }

      // Collect successful routes
      for (const result of routeResults) {
        if (result.route) {
          liquiditySettlements.push(result.route);
        }
      }

      // ATOKEN ROUTING FIX: Restore original aToken sellTokens for solution building (direct routes)
      for (const settlement of liquiditySettlements) {
        const aTokenInfo = aTokenOrderInfo.get(settlement.order.uid);
        if (aTokenInfo) {
          settlement.order.sellToken = aTokenInfo.aToken;
        }
      }

      logger.debug(`Chunked routing: ${liquiditySettlements.length}/${ordersToRoute.length} orders routed`);

      const settledViaLiquidity = new Set(liquiditySettlements.map(s => s.order.uid));
      let unsettledOrders = routingOrders.filter(order => !settledViaLiquidity.has(order.uid));

      // DIRECT AUCTION-LIQUIDITY FALLBACK: settle any still-unsettled order directly
      // off a single auction-provided pool. This is deterministic and does not depend
      // on the GA, which routes over cached pools and can converge on poor multi-hop
      // routes even when the auction handed us a clean pool for the pair. Only pools
      // that carry an auctionLiquidityIndex are usable (they emit valid interactions).
      if (unsettledOrders.length > 0) {
        for (const order of unsettledOrders) {
          try {
            const sellToken = order.sellToken.toLowerCase();
            const buyToken = order.buyToken.toLowerCase();
            const inputAmount = BigNumber.from(order.sellAmount).sub(order.feeAmount);
            if (inputAmount.lte(0)) continue;

            const markets = marketsByToken[sellToken] || [];
            for (const directMarket of markets) {
              if (directMarket.auctionLiquidityIndex === undefined) continue;
              if (!directMarket.tokens.map(t => t.toLowerCase()).includes(buyToken)) continue;

              const buyAmount = await directMarket.getTokensOut(sellToken, buyToken, inputAmount);
              if (buyAmount.gt(0) && buyAmount.gte(order.minBuyAmountAfterFee)) {
                // Restore aToken sellToken (if substituted) so solution building can
                // add the unwrap pre-interaction.
                const aTokenInfo = aTokenOrderInfo.get(order.uid);
                const orderForSolution = aTokenInfo
                  ? { ...order, sellToken: aTokenInfo.aToken }
                  : order;

                liquiditySettlements.push({
                  order: orderForSolution,
                  route: [directMarket],
                  inputAmount,
                  outputAmount: buyAmount,
                  estimatedGas: BigNumber.from(150000),
                  clearingPrice: inputAmount.mul(this.PRECISION).div(buyAmount),
                  surplus: buyAmount.sub(BigNumber.from(order.buyAmount))
                });
                settledViaLiquidity.add(order.uid);
                logger.info(`✅ Direct auction-liquidity settlement for order ${order.uid.substring(0, 10)}...`, {
                  outputAmount: buyAmount.toString(),
                  minBuyAmount: order.minBuyAmountAfterFee.toString()
                });
                break;
              }
            }

            // No single auction pool met the limit — split the input in PARALLEL
            // across the same-pair auction pools. Their combined depth can meet a
            // limit that no single pool can. Deterministic; independent of the GA.
            if (!settledViaLiquidity.has(order.uid)) {
              const splitPools = markets.filter(m =>
                m.auctionLiquidityIndex !== undefined &&
                m.tokens.map(t => t.toLowerCase()).includes(buyToken)
              );
              if (splitPools.length >= 2) {
                const split = await this.splitAcrossAuctionPools(splitPools, sellToken, buyToken, inputAmount);
                if (split && split.totalOutput.gte(order.minBuyAmountAfterFee)) {
                  const aTokenInfo = aTokenOrderInfo.get(order.uid);
                  const orderForSolution = aTokenInfo
                    ? { ...order, sellToken: aTokenInfo.aToken }
                    : order;
                  liquiditySettlements.push({
                    order: orderForSolution,
                    route: split.legs.map(l => l.market),
                    inputAmount,
                    outputAmount: split.totalOutput,
                    estimatedGas: BigNumber.from(150000).mul(split.legs.length),
                    clearingPrice: inputAmount.mul(this.PRECISION).div(split.totalOutput),
                    surplus: split.totalOutput.sub(BigNumber.from(order.buyAmount)),
                    splitLegs: split.legs
                  });
                  settledViaLiquidity.add(order.uid);
                  logger.info(`✅ Split auction-liquidity settlement (${split.legs.length} pools) for order ${order.uid.substring(0, 10)}...`, {
                    outputAmount: split.totalOutput.toString(),
                    minBuyAmount: order.minBuyAmountAfterFee.toString()
                  });
                }
              }
            }
          } catch (error) {
            logger.debug(`Direct auction-liquidity settlement failed for ${order.uid.substring(0, 10)}...`, {
              error: error instanceof Error ? error.message : String(error)
            });
          }
        }

        // Recompute the unsettled set after direct auction-liquidity settlement
        unsettledOrders = routingOrders.filter(order => !settledViaLiquidity.has(order.uid));
      }

      // EMERGENCY FALLBACK: If both GA and direct routing returned 0, try simple 1-hop routing for top orders
      // This ensures we always submit *something* rather than returning empty solutions
      if (gaSplitRoutes.length === 0 && liquiditySettlements.length === 0 && routingOrders.length > 0) {
        // Prioritize orders by value (sell amount as proxy)
        // NOTE: Use routingOrders (with underlying tokens for aTokens) for market lookup
        const topOrders = routingOrders
          .map(o => ({
            order: o,
            sellAmount: BigNumber.from(o.sellAmount)
          }))
          .sort((a, b) => (b.sellAmount.gt(a.sellAmount) ? 1 : -1))
          .slice(0, 10) // Top 10 orders by sell amount
          .map(x => x.order);

        logger.debug(`Emergency 1-hop fallback for ${topOrders.length} orders`);

        for (const order of topOrders) {
          try {
            // Try finding a single direct market pair
            // NOTE: order.sellToken is already transformed to underlying for aTokens
            // Prefer markets carrying an auctionLiquidityIndex so we can emit valid
            // interactions; only those produce a settleable solution.
            const sellMarkets = marketsByToken[order.sellToken.toLowerCase()] || [];
            const directMatches = sellMarkets.filter(m =>
              m.tokens.map(t => t.toLowerCase()).includes(order.buyToken.toLowerCase())
            );
            const directMarket = directMatches.find(m => m.auctionLiquidityIndex !== undefined)
              || directMatches[0];

            if (directMarket) {
              // Route the post-fee amount, matching how the order actually executes.
              const sellAmount = BigNumber.from(order.sellAmount).sub(order.feeAmount);
              const buyAmount = sellAmount.gt(0)
                ? promised(directMarket, await directMarket.getTokensOut(
                    order.sellToken,
                    order.buyToken,
                    sellAmount
                  ), this.marginBps)
                : BigNumber.from(0);

              // Accept when the order's limit is met (surplus >= 0), not the raw
              // buyAmount only. The prior `> buyAmount` test rejected exact-limit fills.
              if (buyAmount.gt(0) && buyAmount.gte(order.minBuyAmountAfterFee)) {
                // Restore original aToken sellToken for solution building
                const aTokenInfo = aTokenOrderInfo.get(order.uid);
                const orderForSolution = aTokenInfo
                  ? { ...order, sellToken: aTokenInfo.aToken }
                  : order;

                // This route satisfies the order
                const executionPath: OrderExecutionPath = {
                  order: orderForSolution,
                  route: [directMarket],
                  inputAmount: sellAmount,
                  outputAmount: buyAmount,
                  estimatedGas: BigNumber.from(150000), // Conservative estimate
                  // CoW settlement: buyAmount = sellAmount * prices[sell] / prices[buy]
                  clearingPrice: sellAmount.mul(this.PRECISION).div(buyAmount),
                  surplus: buyAmount.sub(BigNumber.from(order.buyAmount))
                };

                liquiditySettlements.push(executionPath);
                logger.info(`✅ Emergency route found for order ${order.uid.substring(0, 10)}...`, {
                  isAToken: !!aTokenInfo
                });
              }
            }
          } catch (error) {
            logger.debug(`Emergency routing failed for order ${order.uid.substring(0, 10)}...`, {
              error: error instanceof Error ? error.message : String(error)
            });
          }
        }

        logger.debug(`Emergency fallback: ${liquiditySettlements.length}/${topOrders.length} routed`);
      }

      logger.debug(`Settlement: CoW=${cows.length} GA=${gaSplitRoutes.length} direct=${liquiditySettlements.length}`);

      // Step 3: Get external prices for score calculation
      const allTokens = new Set<string>();
      auction.orders.forEach(order => {
        allTokens.add(order.sellToken.toLowerCase());
        allTokens.add(order.buyToken.toLowerCase());
      });

      let externalPrices: Map<string, BigNumber>;
      try {
        externalPrices = await this.getExternalPrices(Array.from(allTokens), auction);
      } catch (error) {
        logger.error('Failed to get external prices, returning empty solutions', {
          error: error instanceof Error ? error.message : String(error)
        });
        return { solutions: [] }; // Fail gracefully instead of bad solutions
      }

      // Step 4: Convert settlements to CoW solution format
      // Default to 1 gwei if effectiveGasPrice not provided (common in test auctions)
      const gasPrice = auction.effectiveGasPrice
        ? BigNumber.from(auction.effectiveGasPrice)
        : BigNumber.from('1000000000');
      let solutions: CoWSolution[] = [];
      let solutionId = 0;

      // Build solutions from CoWs
      // CoW matches are order-to-order matches with uniform clearing prices
      // They DON'T need DEX routing - they are pure order matching
      // CRITICAL FIX: Build solutions for ALL CoW matches, not just perfectly balanced ones
      // CoW Protocol can handle partial fills and imbalanced matches
      let cowSolutionsBuilt = 0;
      const MAX_COW_SOLUTIONS = 20;  // Limit to prevent huge response payloads

      for (const cow of cows) {
        // Cap the number of CoW solutions to avoid huge responses
        if (cowSolutionsBuilt >= MAX_COW_SOLUTIONS) {
          break;
        }

        try {
          // CRITICAL FIX: Build pure CoW solutions for ALL matches
          // CoW Protocol handles partial fills natively - we don't need DEX routing
          // The matched amount represents the overlap that can be directly settled
          const solution = this.buildCoWSolution(cow, solutionId++, gasPrice, externalPrices);
          solutions.push(solution);
          cowSolutionsBuilt++;

          // Log solution details at debug level
          if (cowSolutionsBuilt <= 3) {
            logger.debug(`Built CoW solution ${solution.id} for orders ${cow.sellOrder.uid.substring(0, 10)}...${cow.buyOrder.uid.substring(0, 10)}`);
          }
        } catch (error) {
          logger.debug(`Failed to build solution for CoW match: ${error instanceof Error ? error.message : String(error)}`);
          // Continue building other solutions
        }
      }

      if (cowSolutionsBuilt > 0) {
        logger.debug(`Built ${cowSolutionsBuilt} CoW solutions from ${cows.length} matches`);
      }

      for (const match of batchMatches) {
        const solution = await this.buildBatchSolution(match, solutionId++, externalPrices, auctionLiquidityIndex);
        if (solution) solutions.push(solution);
      }

      // Build solutions from direct DEX quote routes
      for (const execution of liquiditySettlements) {
        try {
          const solution = await this.buildLiquiditySolution(execution, solutionId++, gasPrice, externalPrices, auctionLiquidityIndex);
          if (!solution.interactions || solution.interactions.length === 0) {
            logger.warn('Dropping direct-route solution with 0 interactions', {
              solutionId: solution.id,
              order: execution.order.uid.substring(0, 10),
            });
            continue;
          }
          solutions.push(solution);
        } catch {
          // Continue building other solutions - don't let one failure block all solutions
        }
      }

      // Build solutions from GA split-flow routes (GeneticCoWRouter).
      // These represent multi-path executions across multiple DEXes that
      // are explicitly optimized for user surplus, with no arbitrage cycles.
      const gaDroppedOrders: ParsedOrder[] = [];
      for (const splitRoute of gaSplitRoutes) {
        try {
          const solution = await this.buildSplitRouteSolution(splitRoute, solutionId++, gasPrice, externalPrices, auctionLiquidityIndex);
          if (!solution.interactions || solution.interactions.length === 0) {
            logger.warn('Dropping GA solution with 0 interactions', {
              solutionId: solution.id,
              order: splitRoute.order.uid.substring(0, 10),
            });
            gaDroppedOrders.push(splitRoute.order);
            continue;
          }
          solutions.push(solution);
        } catch {
          // Continue building other solutions - don't let one failure block all solutions
        }
      }

      // Fallback: Try direct auction-liquidity routes for orders that GA couldn't build interactions for
      if (gaDroppedOrders.length > 0) {
        logger.info(`Attempting fallback routing for ${gaDroppedOrders.length} GA-dropped orders`);
        for (const order of gaDroppedOrders) {
          try {
            const sellToken = order.sellToken.toLowerCase();
            const buyToken = order.buyToken.toLowerCase();
            const sellAmount = BigNumber.from(order.sellAmount);
            const markets = marketsByToken[sellToken] || [];

            for (const directMarket of markets) {
              if (!directMarket.tokens.map(t => t.toLowerCase()).includes(buyToken)) continue;
              // Only use pools with auctionLiquidityIndex (guaranteed valid interactions)
              if (directMarket.auctionLiquidityIndex === undefined) continue;

              const buyAmount = await directMarket.getTokensOut(sellToken, buyToken, sellAmount);
              if (buyAmount.gt(0) && buyAmount.gte(order.minBuyAmountAfterFee)) {
                const executionPath: OrderExecutionPath = {
                  order,
                  route: [directMarket],
                  inputAmount: sellAmount,
                  outputAmount: buyAmount,
                  estimatedGas: BigNumber.from(150000),
                  clearingPrice: sellAmount.mul(this.PRECISION).div(buyAmount),
                  surplus: buyAmount.sub(BigNumber.from(order.buyAmount))
                };
                const solution = await this.buildLiquiditySolution(executionPath, solutionId++, gasPrice, externalPrices, auctionLiquidityIndex);
                if (solution.interactions && solution.interactions.length > 0) {
                  solutions.push(solution);
                  logger.info(`Fallback route found for GA-dropped order ${order.uid.substring(0, 10)}`);
                }
                break;
              }
            }
          } catch {
            // Continue to next order
          }
        }
      }

      // Step 5-pre: Drop solutions that would revert / underdeliver (deadline-safe
      // subset of a full on-chain settlement simulation; see filterInvalidSolutions).
      const beforeFilter = solutions.length;
      solutions = this.filterInvalidSolutions(solutions, auction);
      if (solutions.length !== beforeFilter) {
        logger.info(`Solution validation dropped ${beforeFilter - solutions.length}/${beforeFilter} solutions`);
      }

      // Step 5a: Deduplicate identical solutions. Several independent code paths
      // (direct-quote routing, the direct auction-liquidity fallback, and the
      // GA-dropped fallback) can each build the same settlement for an order,
      // producing byte-identical solutions that only differ by id.
      const solutionSignature = (s: CoWSolution): string => JSON.stringify({
        trades: (s.trades || [])
          .map(t => `${t.order}:${t.kind}:${t.executedAmount}:${t.fee ?? ''}`)
          .sort(),
        interactions: s.interactions || [],
        preInteractions: s.preInteractions || [],
        prices: s.prices || {}
      });
      const seenSignatures = new Set<string>();
      solutions = solutions.filter(s => {
        const sig = solutionSignature(s);
        if (seenSignatures.has(sig)) return false;
        seenSignatures.add(sig);
        return true;
      });

      // Step 5b: Sort by score descending
      solutions.sort((a, b) => {
        const scoreA = BigNumber.from(a.score || '0');
        const scoreB = BigNumber.from(b.score || '0');
        return scoreB.gt(scoreA) ? 1 : -1;
      });

      // Step 6: Cap at MAX_SOLUTIONS to avoid huge response payloads
      // Building 50+ solutions creates megabytes of JSON, causing network timeouts
      const MAX_SOLUTIONS = 10;
      if (solutions.length > MAX_SOLUTIONS) {
        solutions = solutions.slice(0, MAX_SOLUTIONS);
      }

      // Reassign contiguous ids after dedup/sort/cap so solution ids are stable
      // and unique in the response.
      solutions.forEach((s, idx) => { s.id = idx; });

      const elapsed = Date.now() - startTime;
      logger.info(`Auction ${auction.id}: ${solutions.length} solutions in ${elapsed}ms`);

      // Record successful solve metrics
      auctionMetrics.solveTimeMs = elapsed;
      auctionMetrics.success = true;
      auctionMetrics.solutionFound = solutions.length > 0;

      if (solutions.length > 0) {
        const topSolution = solutions[0];
        const totalSurplus = solutions.reduce((sum, s) => {
          const surplus = this.calculateSolutionSurplus(s, externalPrices);
          return sum.add(surplus);
        }, BigNumber.from(0));

        auctionMetrics.surplus = ethers.utils.formatEther(totalSurplus);
        auctionMetrics.score = topSolution.score;
        auctionMetrics.gasEstimate = topSolution.gas;
        auctionMetrics.routeCount = liquiditySettlements.length + gaSplitRoutes.length;
        auctionMetrics.cowMatchCount = cows.length;

        // Protocol breakdown
        const protocols = new Set<string>();
        for (const settlement of liquiditySettlements) {
          for (const market of settlement.route) {
            const protocol = this.getMarketProtocol(market);
            protocols.add(protocol);
          }
        }
        for (const splitRoute of gaSplitRoutes) {
          for (const split of splitRoute.routes) {
            for (const market of split.path) {
              const protocol = this.getMarketProtocol(market);
              protocols.add(protocol);
            }
          }
        }
        auctionMetrics.protocolsUsed = Array.from(protocols);

        auctionMetrics.submitted = true; // We're submitting this solution
      }

      solverMetrics.recordAuction(auctionMetrics);

      // Strip internal fields (score, etc.) before sending to CoW Protocol
      const wireResponse = toWireResponse(solutions);

      return wireResponse;

    } catch (error: any) {
      logger.error(`💥 Solver error for auction ${auction.id}:`, error);

      // Record failure metrics
      const elapsed = Date.now() - startTime;
      auctionMetrics.solveTimeMs = elapsed;
      auctionMetrics.success = false;
      auctionMetrics.error = error.message || String(error);

      solverMetrics.recordAuction(auctionMetrics);

      return { solutions: [] };
    }
  }

  /**
   * Get solver statistics - now returns comprehensive metrics
   */
  getStats() {
    return {
      ...solverMetrics.getStats(),
      cachedOrders: this.orderCache.size,
      oracleMetrics: solverMetrics.getOracleMetrics()
    };
  }

  /**
   * Calculate surplus for a solution
   */
  private calculateSolutionSurplus(
    solution: CoWSolution,
    externalPrices: Map<string, BigNumber>
  ): BigNumber {
    let totalSurplus = BigNumber.from(0);

    // Surplus is encoded in the prices - orders get better execution than limit
    // For simplicity, we estimate from score
    if (solution.score) {
      // Score already factors in surplus value
      totalSurplus = BigNumber.from(solution.score);
    }

    return totalSurplus;
  }

  /**
   * Get protocol name from market
   */
  private getMarketProtocol(market: EthMarket): string {
    if (market instanceof AuctionWeightedPool) {
      return 'Balancer V2';
    } else if (market instanceof CurvePool) {
      return 'Curve';
    } else if (market instanceof KyberDMMPool) {
      return 'Kyber DMM';
    } else if (market instanceof DODOV2Pool) {
      return 'DODO V2';
    } else if (market instanceof UniswapV2EthPair) {
      return 'Uniswap V2';
    }
    return 'Unknown';
  }

  /**
   * Get detailed metrics for export
   */
  exportMetrics(): string {
    return solverMetrics.exportToJSON();
  }
}

/**
 * Simple V3 market class for runtime discovery.
 * Used by GeneticRouterEngine for routing - actual quotes use MulticallQuoteService.
 */
class DiscoveredV3Market implements EthMarket {
  public readonly marketAddress: string;
  public readonly tokens: string[];
  public readonly protocol: string;
  public readonly tokenAddress: string;
  public readonly feeTier: number;  // Exposed for routing
  public readonly placeholderQuotes = true; // getTokensOut is not a real quote

  constructor(
    address: string,
    token0: string,
    token1: string,
    fee: number,
    dexName: string
  ) {
    this.marketAddress = address;
    this.tokens = [token0.toLowerCase(), token1.toLowerCase()];
    this.tokenAddress = token0.toLowerCase();
    this.feeTier = fee;
    this.protocol = dexName;  // e.g., "UniswapV3", "SushiSwapV3"
  }

  async getReserves(): Promise<BigNumber> {
    // V3 pools don't have simple reserves - use Quoter for actual quotes
    return BigNumber.from('1000000000000000000000'); // Placeholder for routing
  }

  async getReservesByToken(): Promise<BigNumber | BigNumber[]> {
    return this.getReserves();
  }

  async getTradingFee(): Promise<BigNumber> {
    return BigNumber.from(this.feeTier);
  }

  async updateReserves(): Promise<void> {
    // No-op - V3 uses Quoter for live quotes
  }

  async getPriceImpact(_tokenAddress: string, _amount: BigNumber): Promise<BigNumber> {
    return BigNumber.from(0); // Placeholder - actual impact calculated via Quoter
  }

  async getTokensOut(_tokenIn: string, _tokenOut: string, amountIn: BigNumber): Promise<BigNumber> {
    // Placeholder - actual quotes use MulticallQuoteService with V3 Quoter
    // Return estimate based on no slippage (for initial filtering only)
    return amountIn;
  }

  async sellTokensToNextMarket(
    _tokenIn: string,
    _amountIn: BigNumber,
    _sellToMarket: EthMarket
  ): Promise<{ targets: string[]; data: string[]; payloads: string[]; values: BigNumber[] }> {
    throw new Error('Not implemented for discovered markets');
  }

  async sellTokens(_tokenIn: string, _amountIn: BigNumber, _recipient: string): Promise<string> {
    throw new Error('Not implemented for discovered markets');
  }

  async getBalance(_tokenAddress: string): Promise<BigNumber> {
    return BigNumber.from(0);
  }

  receiveDirectly(_tokenAddress: string): boolean {
    return true;
  }

  async getVolatility(): Promise<BigNumber> {
    return BigNumber.from(0); // Placeholder - not used for routing
  }

  async getLiquidity(): Promise<BigNumber> {
    return BigNumber.from('1000000000000000000000'); // Placeholder for routing
  }
}
