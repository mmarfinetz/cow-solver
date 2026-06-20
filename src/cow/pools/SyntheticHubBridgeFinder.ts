/**
 * Synthetic Hub Bridge Finder
 *
 * Discovers pools connecting exotic tokens to hub tokens (WETH, USDC, etc.)
 * using on-chain factory queries via Multicall3.
 *
 * This enables the GA Router to find routes for tokens not in the cached pool index.
 *
 * Example:
 *   ExoticToken has no cached pools
 *   → Query SushiSwap/Camelot factories for getPair(ExoticToken, WETH)
 *   → If pool exists, add to marketsByToken
 *   → GA can now route: ExoticToken → WETH → BuyToken
 */

import { ethers, Contract, BigNumber } from 'ethers';
import { Provider } from '@ethersproject/providers';
import { MarketsByToken, EthMarket } from '../../types';
import logger from '../../utils/logger';
import { PreloadedV2Market } from './PoolIndexLoader';

// Multicall3 universal address (deployed on all major chains)
const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';

// Multicall3 ABI
const MULTICALL3_ABI = [
  'function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) public view returns (tuple(bool success, bytes returnData)[])'
];

// V2 Factory ABI (getPair method)
const V2_FACTORY_ABI = [
  'function getPair(address tokenA, address tokenB) external view returns (address pair)'
];

// V2 Pair ABI (for getting reserves)
const V2_PAIR_ABI = [
  'function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() external view returns (address)',
  'function token1() external view returns (address)'
];

// Hub tokens on Arbitrum (most liquid tokens for routing)
const HUB_TOKENS: Record<string, string[]> = {
  'arbitrum-one': [
    '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', // WETH
    '0xaf88d065e77c8cc2239327c5edb3a432268e5831', // USDC (native)
    '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', // USDC.e (bridged)
    '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', // USDT
  ],
  'mainnet': [
    '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', // WETH
    '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
    '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
  ],
};

// V2 Factories on Arbitrum
interface V2Factory {
  address: string;
  name: string;
  fee: number; // In basis points (e.g., 30 = 0.3%)
}

const V2_FACTORIES: Record<string, V2Factory[]> = {
  'arbitrum-one': [
    { address: '0xc35DADB65012eC5796536bD9864eD8773aBc74C4', name: 'SushiSwap', fee: 30 },
    { address: '0x6EcCab422D763aC031210895C81787E87B43A652', name: 'Camelot', fee: 30 },
  ],
  'mainnet': [
    { address: '0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac', name: 'SushiSwap', fee: 30 },
  ],
};

interface DiscoveredPool {
  poolAddress: string;
  exoticToken: string;
  hubToken: string;
  factory: V2Factory;
  token0: string;
  token1: string;
  reserve0: BigNumber;
  reserve1: BigNumber;
}

interface BridgeFinderResult {
  marketsByToken: MarketsByToken;
  discoveredCount: number;
  queryTimeMs: number;
  factoryQueriesCount: number;
  reserveQueriesCount: number;
}

export class SyntheticHubBridgeFinder {
  private network: string;
  private hubTokens: string[];
  private factories: V2Factory[];

  constructor(network = 'arbitrum-one') {
    this.network = network;
    this.hubTokens = (HUB_TOKENS[network] || HUB_TOKENS['arbitrum-one']).map(t => t.toLowerCase());
    this.factories = V2_FACTORIES[network] || V2_FACTORIES['arbitrum-one'];
  }

  /**
   * Find hub bridges for exotic tokens
   *
   * @param exoticTokens - Array of token addresses that have no cached pools
   * @param provider - Ethereum provider for RPC calls
   * @param timeBudgetMs - Maximum time to spend on discovery (default 200ms)
   * @returns MarketsByToken with discovered bridges
   */
  async findBridgesToHubs(
    exoticTokens: string[],
    provider: Provider,
    timeBudgetMs = 200
  ): Promise<BridgeFinderResult> {
    const startTime = Date.now();

    if (exoticTokens.length === 0) {
      return {
        marketsByToken: {},
        discoveredCount: 0,
        queryTimeMs: 0,
        factoryQueriesCount: 0,
        reserveQueriesCount: 0,
      };
    }

    // Normalize tokens
    const normalizedTokens = exoticTokens.map(t => t.toLowerCase());

    // Filter out hub tokens from exotic tokens (they shouldn't be there, but just in case)
    const actualExoticTokens = normalizedTokens.filter(t => !this.hubTokens.includes(t));

    if (actualExoticTokens.length === 0) {
      return {
        marketsByToken: {},
        discoveredCount: 0,
        queryTimeMs: Date.now() - startTime,
        factoryQueriesCount: 0,
        reserveQueriesCount: 0,
      };
    }

    try {
      // Step 1: Query factories for pairs
      const discoveredPools = await this.queryFactoriesForPairs(
        actualExoticTokens,
        provider,
        timeBudgetMs
      );

      if (discoveredPools.length === 0) {
        logger.debug('No hub bridges found for exotic tokens', {
          exoticTokenCount: actualExoticTokens.length,
          queriedFactories: this.factories.map(f => f.name).join(', '),
        });

        return {
          marketsByToken: {},
          discoveredCount: 0,
          queryTimeMs: Date.now() - startTime,
          factoryQueriesCount: actualExoticTokens.length * this.hubTokens.length * this.factories.length,
          reserveQueriesCount: 0,
        };
      }

      // Step 2: Check time budget before fetching reserves
      const elapsed = Date.now() - startTime;
      const remainingTime = timeBudgetMs - elapsed;

      if (remainingTime < 50) {
        // Not enough time for reserve queries, create markets with placeholder reserves
        const markets = this.createMarketsWithPlaceholderReserves(discoveredPools);

        logger.info(`Bridge finder out of time, using placeholder reserves`, {
          discoveredPools: discoveredPools.length,
          elapsed,
        });

        return {
          marketsByToken: markets,
          discoveredCount: discoveredPools.length,
          queryTimeMs: Date.now() - startTime,
          factoryQueriesCount: actualExoticTokens.length * this.hubTokens.length * this.factories.length,
          reserveQueriesCount: 0,
        };
      }

      // Step 3: Fetch reserves for discovered pools
      const poolsWithReserves = await this.fetchReserves(
        discoveredPools,
        provider,
        remainingTime
      );

      // Step 4: Create markets
      const markets = this.createMarketsFromPools(poolsWithReserves);

      logger.info(`Discovered ${poolsWithReserves.length} hub bridges for exotic tokens`, {
        exoticTokenCount: actualExoticTokens.length,
        discoveredPools: poolsWithReserves.length,
        queryTimeMs: Date.now() - startTime,
        factories: this.factories.map(f => f.name).join(', '),
      });

      return {
        marketsByToken: markets,
        discoveredCount: poolsWithReserves.length,
        queryTimeMs: Date.now() - startTime,
        factoryQueriesCount: actualExoticTokens.length * this.hubTokens.length * this.factories.length,
        reserveQueriesCount: discoveredPools.length,
      };
    } catch (error) {
      logger.warn('Hub bridge discovery failed', {
        error: error instanceof Error ? error.message : String(error),
        exoticTokenCount: actualExoticTokens.length,
      });

      return {
        marketsByToken: {},
        discoveredCount: 0,
        queryTimeMs: Date.now() - startTime,
        factoryQueriesCount: 0,
        reserveQueriesCount: 0,
      };
    }
  }

  /**
   * Query V2 factories for pairs between exotic tokens and hub tokens
   */
  private async queryFactoriesForPairs(
    exoticTokens: string[],
    provider: Provider,
    timeBudgetMs: number
  ): Promise<DiscoveredPool[]> {
    const multicall = new Contract(MULTICALL3_ADDRESS, MULTICALL3_ABI, provider);
    const factoryInterface = new ethers.utils.Interface(V2_FACTORY_ABI);

    // Build calls: getPair(exotic, hub) for each combination
    interface CallInfo {
      target: string;
      callData: string;
      exotic: string;
      hub: string;
      factory: V2Factory;
    }

    const calls: CallInfo[] = [];

    for (const exotic of exoticTokens) {
      for (const hub of this.hubTokens) {
        for (const factory of this.factories) {
          calls.push({
            target: factory.address,
            callData: factoryInterface.encodeFunctionData('getPair', [exotic, hub]),
            exotic,
            hub,
            factory,
          });
        }
      }
    }

    if (calls.length === 0) {
      return [];
    }

    // Execute multicall with timeout
    const callsForMulticall = calls.map(c => ({
      target: c.target,
      callData: c.callData,
    }));

    let results: { success: boolean; returnData: string }[];

    try {
      // Add timeout protection
      results = await Promise.race([
        multicall.callStatic.tryAggregate(false, callsForMulticall),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Factory query timeout after ${timeBudgetMs}ms`)), timeBudgetMs)
        ),
      ]);
    } catch (error) {
      logger.debug('Factory multicall failed', {
        error: error instanceof Error ? error.message : String(error),
        callCount: calls.length,
      });
      return [];
    }

    // Parse results - non-zero address = pool exists
    const discovered: DiscoveredPool[] = [];

    for (let i = 0; i < results.length; i++) {
      if (results[i].success && results[i].returnData.length >= 66) {
        try {
          const poolAddress = factoryInterface.decodeFunctionResult('getPair', results[i].returnData)[0];

          if (poolAddress !== ethers.constants.AddressZero) {
            const call = calls[i];

            // Determine token0/token1 ordering (sorted by address)
            const [token0, token1] = call.exotic.toLowerCase() < call.hub.toLowerCase()
              ? [call.exotic, call.hub]
              : [call.hub, call.exotic];

            discovered.push({
              poolAddress: poolAddress.toLowerCase(),
              exoticToken: call.exotic,
              hubToken: call.hub,
              factory: call.factory,
              token0,
              token1,
              reserve0: BigNumber.from(0), // Will be filled later
              reserve1: BigNumber.from(0),
            });
          }
        } catch {
          // Decoding failed, skip this result
        }
      }
    }

    // Deduplicate by pool address (same pool might be discovered from multiple queries)
    const uniquePools = new Map<string, DiscoveredPool>();
    for (const pool of discovered) {
      uniquePools.set(pool.poolAddress, pool);
    }

    return Array.from(uniquePools.values());
  }

  /**
   * Fetch reserves for discovered pools
   */
  private async fetchReserves(
    pools: DiscoveredPool[],
    provider: Provider,
    timeBudgetMs: number
  ): Promise<DiscoveredPool[]> {
    if (pools.length === 0) return [];

    const multicall = new Contract(MULTICALL3_ADDRESS, MULTICALL3_ABI, provider);
    const pairInterface = new ethers.utils.Interface(V2_PAIR_ABI);

    // Build calls for getReserves
    const calls = pools.map(pool => ({
      target: pool.poolAddress,
      callData: pairInterface.encodeFunctionData('getReserves', []),
    }));

    let results: { success: boolean; returnData: string }[];

    try {
      results = await Promise.race([
        multicall.callStatic.tryAggregate(false, calls),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Reserve query timeout after ${timeBudgetMs}ms`)), timeBudgetMs)
        ),
      ]);
    } catch (error) {
      logger.debug('Reserve multicall failed', {
        error: error instanceof Error ? error.message : String(error),
        poolCount: pools.length,
      });
      // Return pools with zero reserves (they can still be used for routing)
      return pools;
    }

    // Update pools with reserves
    for (let i = 0; i < results.length; i++) {
      if (results[i].success && results[i].returnData.length >= 66) {
        try {
          const [reserve0, reserve1] = pairInterface.decodeFunctionResult('getReserves', results[i].returnData);
          pools[i].reserve0 = BigNumber.from(reserve0);
          pools[i].reserve1 = BigNumber.from(reserve1);
        } catch {
          // Keep zero reserves
        }
      }
    }

    // Filter out pools with zero reserves (likely empty/invalid pools)
    return pools.filter(p => !p.reserve0.isZero() && !p.reserve1.isZero());
  }

  /**
   * Create markets from discovered pools
   */
  private createMarketsFromPools(pools: DiscoveredPool[]): MarketsByToken {
    const markets: MarketsByToken = {};

    for (const pool of pools) {
      // Create a PreloadedV2Market for each pool
      const market = new PreloadedV2Market(
        pool.poolAddress,
        [pool.token0, pool.token1],
        pool.factory.name,
        pool.exoticToken,
        pool.factory.fee,
        pool.reserve0.toString(),
        pool.reserve1.toString()
      );

      // Index under both tokens
      const token0Lower = pool.token0.toLowerCase();
      const token1Lower = pool.token1.toLowerCase();

      if (!markets[token0Lower]) markets[token0Lower] = [];
      if (!markets[token1Lower]) markets[token1Lower] = [];

      markets[token0Lower].push(market);
      markets[token1Lower].push(market);
    }

    return markets;
  }

  /**
   * Create markets with placeholder reserves (used when time is limited)
   */
  private createMarketsWithPlaceholderReserves(pools: DiscoveredPool[]): MarketsByToken {
    const markets: MarketsByToken = {};
    const PLACEHOLDER_RESERVE = '1000000000000000000000'; // 1000 tokens

    for (const pool of pools) {
      const market = new PreloadedV2Market(
        pool.poolAddress,
        [pool.token0, pool.token1],
        pool.factory.name,
        pool.exoticToken,
        pool.factory.fee,
        PLACEHOLDER_RESERVE,
        PLACEHOLDER_RESERVE
      );

      const token0Lower = pool.token0.toLowerCase();
      const token1Lower = pool.token1.toLowerCase();

      if (!markets[token0Lower]) markets[token0Lower] = [];
      if (!markets[token1Lower]) markets[token1Lower] = [];

      markets[token0Lower].push(market);
      markets[token1Lower].push(market);
    }

    return markets;
  }
}

// Export for use in CoWAdapter
export { HUB_TOKENS, V2_FACTORIES };
