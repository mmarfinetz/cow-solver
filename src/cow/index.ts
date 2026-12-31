import { CompetitionReplay } from './research/CompetitionReplay';
import { ArbitrumPoolReader } from './research/ArbitrumPoolReader';
import { initV3PoolCache } from './pools/v3/V3PoolCache';
import { ethers } from 'ethers';
import { CoWSolverServer } from './server';
import logger from '../utils/logger';
import { rpcCallTracker } from '../utils/RPCCallTracker';
import * as dotenv from 'dotenv';
import * as path from 'path';

// Load pool index at module initialization (before server starts)
// This happens synchronously to ensure pools are available before server.listen()
import {
  getCachedMarketsByToken,
  isPoolIndexLoaded,
  getLoadTimeMs,
  getPoolIndex
} from './pools/PoolIndexLoader';
import { initReservePreloader } from './pools/ReservePreloader';

// Load .env file from project root (only for local dev, Railway uses env vars)
if (process.env.NODE_ENV !== 'production') {
  dotenv.config({ path: path.join(__dirname, '../../.env') });
  dotenv.config({ path: path.join(__dirname, '.env.competition') });
}

/**
 * Connect to RPC with timeout and retries
 */
async function connectWithTimeout(
  rpcUrl: string,
  networkName: string,
  timeoutMs = 10000,
  maxRetries = 3
): Promise<ethers.providers.JsonRpcProvider | null> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const provider = new ethers.providers.JsonRpcProvider(rpcUrl);

      // Race between getNetwork() and timeout
      const networkPromise = provider.getNetwork();
      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`Connection timeout after ${timeoutMs}ms`)), timeoutMs);
      });

      const network = await Promise.race([networkPromise, timeoutPromise]);
      logger.info(`✅ Connected to ${networkName}: ${network.name} (chainId: ${network.chainId})`);
      return provider;
    } catch (error: any) {
      logger.warn(`⚠️ Failed to connect to ${networkName} (attempt ${attempt}/${maxRetries}): ${error.message}`);

      if (attempt < maxRetries) {
        const backoffMs = Math.min(1000 * Math.pow(2, attempt - 1), 5000); // 1s, 2s, 4s max 5s
        logger.info(`⏳ Retrying ${networkName} connection in ${backoffMs}ms...`);
        await new Promise(resolve => setTimeout(resolve, backoffMs));
      }
    }
  }

  logger.error(`❌ Failed to connect to ${networkName} after ${maxRetries} attempts`);
  return null;
}

// Free public RPC fallbacks for Arbitrum
const ARBITRUM_FALLBACK_RPCS = [
  'https://arb1.arbitrum.io/rpc',           // Official Arbitrum
  'https://arbitrum.llamarpc.com',          // LlamaRPC (free)
  'https://rpc.ankr.com/arbitrum',          // Ankr (free tier)
  'https://arbitrum.drpc.org',              // dRPC (free)
];

/**
 * Try to connect to any available RPC from a list
 */
async function connectWithFallback(
  rpcUrls: string[],
  networkName: string,
  timeoutMs = 10000
): Promise<ethers.providers.JsonRpcProvider | null> {
  for (const rpcUrl of rpcUrls) {
    if (!rpcUrl) continue;

    const provider = await connectWithTimeout(rpcUrl, `${networkName} (${rpcUrl.substring(0, 30)}...)`, timeoutMs, 1);
    if (provider) {
      return provider;
    }
  }
  return null;
}

async function main() {
  try {
    console.log('🚀 CoW Solver starting...');
    console.log('NODE_ENV:', process.env.NODE_ENV);
    console.log('PORT:', process.env.PORT);

    // Load configuration from environment
    const mainnetRpcUrl = process.env.ETHEREUM_RPC_URL || process.env.RPC_URL;
    const arbitrumRpcUrl = process.env.ARBITRUM_RPC_URL;
    const privateKey = process.env.PRIVATE_KEY;
    const bundleExecutorAddress = process.env.BUNDLE_EXECUTOR_ADDRESS;
    // Railway sets PORT automatically, fallback to COW_SOLVER_PORT or 8000
    const port = parseInt(process.env.PORT || process.env.COW_SOLVER_PORT || '8000');

    console.log('Configuration loaded');
    logger.info('Starting CoW Solver with multi-chain support:');
    logger.info(`- Mainnet RPC: ${mainnetRpcUrl ? mainnetRpcUrl.substring(0, 30) + '...' : 'NOT SET'}`);
    logger.info(`- Arbitrum RPC: ${arbitrumRpcUrl ? arbitrumRpcUrl.substring(0, 30) + '...' : 'NOT SET'}`);
    logger.info(`- Arbitrum Fallbacks: ${ARBITRUM_FALLBACK_RPCS.length} configured`);
    logger.info(`- Private Key: ${privateKey ? 'SET' : 'NOT SET'}`);
    logger.info(`- Bundle Executor: ${bundleExecutorAddress || 'NOT SET'}`);
    logger.info(`- Port: ${port}`);
    logger.info(`- Node Environment: ${process.env.NODE_ENV || 'development'}`);

    if (!privateKey) {
      throw new Error('PRIVATE_KEY not set');
    }

    // For shadow competition, we don't execute real trades, so use dummy address if not set
    const executorAddress = bundleExecutorAddress || '0x0000000000000000000000000000000000000001';
    if (!bundleExecutorAddress) {
      logger.warn('BUNDLE_EXECUTOR_ADDRESS not set, using dummy address (shadow mode)');
    }

    // Initialize providers for supported networks (with timeouts)
    const providers: Map<string, ethers.providers.Provider> = new Map();
    const wallets: Map<string, ethers.Wallet> = new Map();

    // Connect to Arbitrum with fallback RPCs
    logger.info('Connecting to Arbitrum RPC (with fallbacks)...');

    // Build RPC list: primary first, then fallbacks
    const arbitrumRpcList = [
      arbitrumRpcUrl,
      ...ARBITRUM_FALLBACK_RPCS
    ].filter(Boolean) as string[];

    const arbitrumProvider = await connectWithFallback(arbitrumRpcList, 'Arbitrum', 10000);

    // Set up Arbitrum
    if (arbitrumProvider) {
      const arbitrumWallet = new ethers.Wallet(privateKey, arbitrumProvider);
      providers.set('arbitrum-one', arbitrumProvider);
      wallets.set('arbitrum-one', arbitrumWallet);
    }

    if (providers.size === 0) {
      logger.error('No RPC connections succeeded. Starting server anyway for health checks.');
      // Create a dummy provider so the server can start - it will return errors for solve requests
    }

    const firstWallet = wallets.values().next().value;
    if (firstWallet) {
      logger.info(`Wallet address: ${firstWallet.address}`);
    }
    logger.info(`Connected networks: ${providers.size > 0 ? Array.from(providers.keys()).join(', ') : 'NONE'}`);

    // Log pool index status (loaded at module init time)
    if (isPoolIndexLoaded()) {
      const poolIndex = getPoolIndex();
      const preloadedMarkets = getCachedMarketsByToken();
      logger.info('📦 Pool index preloaded from data/arbitrum-pool-index.json', {
        loadTimeMs: getLoadTimeMs(),
        totalPools: poolIndex?.stats.totalPools ?? 0,
        byDex: poolIndex?.stats.byDex ?? {},
        tokensInCache: Object.keys(preloadedMarkets).length,
        marketsInCache: Object.values(preloadedMarkets).flat().length
      });

      // Start ReservePreloader to cache pool reserves in background
      // This prevents reserve fetch timeouts during solve by pre-caching top pools
      if (arbitrumProvider && poolIndex?.pools) {
        const reservePreloader = initReservePreloader(arbitrumProvider);

        // V2-compatible pools with reserves (V3 pools have undefined reserves)
        const v2Pools = poolIndex.pools.filter((p: any) =>
          p.address && p.reserve0 && p.reserve1
        );

        // 🔍 GRAPH-BASED POOL SELECTION: Use topological analysis for optimal coverage
        logger.info('🔍 Analyzing token graph for optimal pool selection...', {
          totalPools: v2Pools.length,
          targetPools: 8000, // ✅ Increased from 5000
        });

        const { analyzeAndPrioritizePools } = await import('./pools/GraphAnalyzer');
        const sortedPoolAddresses = analyzeAndPrioritizePools(v2Pools, 8000); // ✅ Target 8000 pools

        logger.info('✅ Graph-based pool prioritization complete', {
          selectedPools: sortedPoolAddresses.length,
          totalAvailable: v2Pools.length,
          coverage: ((sortedPoolAddresses.length / v2Pools.length) * 100).toFixed(1) + '%',
        });

        // Start in background - don't await to avoid blocking server startup
        reservePreloader.start(sortedPoolAddresses).catch(err => {
          logger.error('ReservePreloader failed to start', { error: String(err) });
        });
      }
    } else {
      logger.warn('⚠️ Pool index not loaded - will use dynamic discovery (slower)');
    }

    // Start the solver server with multi-chain support
    const preloadedMarkets = isPoolIndexLoaded() ? getCachedMarketsByToken() : undefined;
    const server = new CoWSolverServer(
      providers,
      wallets,
      executorAddress,
      port,
      { preloadedMarkets }
    );

    await server.start();

    if (process.env.V3_POOLS_ENABLED !== 'false' && arbitrumProvider) void initV3PoolCache(arbitrumProvider).start();

    if (process.env.REPLAY_ENABLED === 'true' && arbitrumProvider) {
      const replay = new CompetitionReplay(new ArbitrumPoolReader(arbitrumProvider), undefined, undefined, undefined, () => server.isSolving());
      server.setReplay(replay);
      replay.start().catch(err => logger.error('Competition replay failed to start', { error: String(err) }));
    }

    // Log RPC usage stats every 5 minutes
    setInterval(() => {
      rpcCallTracker.logStats();
    }, 5 * 60 * 1000);

    // Log summary report every hour
    setInterval(() => {
      console.log(rpcCallTracker.getSummaryReport());
    }, 60 * 60 * 1000);

    logger.info('✅ CoW Solver started successfully with RPC monitoring enabled');

  } catch (error: any) {
    logger.error('Failed to start CoW solver:', error);
    process.exit(1);
  }
}

// Handle graceful shutdown
process.on('SIGINT', () => {
  logger.info('Shutting down CoW solver...');
  process.exit(0);
});

process.on('SIGTERM', () => {
  logger.info('Shutting down CoW solver...');
  process.exit(0);
});

main();