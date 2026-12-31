/**
 * ReservePreloader - Background service to pre-cache pool reserves
 *
 * This solves the critical problem of reserve fetches timing out during solve.
 * Instead of fetching reserves on-demand (which takes 3+ seconds and times out),
 * we pre-fetch them in the background and use cached values during solve.
 *
 * Key features:
 * - Pre-loads top 200 pools from pool index at startup
 * - Refreshes reserves every 30 seconds in background
 * - Provides instant access to cached reserves during solve
 * - Falls back gracefully if cache is stale
 */

import { ethers, BigNumber } from 'ethers';
import logger from '../../utils/logger';
import { camelotState, GET_RESERVES_CALL, isCamelotReserves, STABLE_SWAP_CALL } from './camelot';

// Multicall3 address (same on all chains)
const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';
const TOKEN0_CALL = '0x0dfe1681'; // token0()
const TOKEN1_CALL = '0xd21220a7'; // token1()

export interface CachedReserve {
  reserve0: BigNumber;
  reserve1: BigNumber;
  token0: string;
  token1: string;
  /** Camelot only: fee for selling token0 and for selling token1, out of 100000. */
  fees?: [number, number];
  timestamp: number;
}

export class ReservePreloader {
  private provider: ethers.providers.Provider;
  private multicall3: ethers.Contract;
  private reserveCache: Map<string, CachedReserve> = new Map();
  /** What never changes about a pool, so that only the first refresh asks for it. */
  private known: Map<string, { token0: string; token1: string; camelot: boolean }> = new Map();
  private isRunning = false;
  private refreshInterval: NodeJS.Timeout | null = null;

  // Configuration - AGGRESSIVE PARALLELISM with Alchemy's high capacity
  private readonly REFRESH_INTERVAL_MS = 60000; // 60 seconds between refreshes
  private readonly BATCH_SIZE = 100; // Larger batches with Alchemy
  private readonly BATCH_TIMEOUT_MS = 15000; // 15s timeout - Alchemy can handle it
  private readonly PARALLEL_BATCHES = 15; // 🚀 15 parallel batches (was 3) - Alchemy can handle it!
  private readonly CACHE_TTL_MS = 300000; // 5 minute TTL
  private readonly MAX_POOLS = 8000; // 🚀 Increased to 8000 with graph-based selection!
  private readonly BATCH_RETRY_COUNT = 2; // 2 retries for transient failures

  // Stats for monitoring
  private stats = {
    totalRefreshes: 0,
    successfulRefreshes: 0,
    failedRefreshes: 0,
    poolsCached: 0,
    lastRefreshTime: 0,
    lastRefreshDurationMs: 0,
  };

  constructor(provider: ethers.providers.Provider) {
    this.provider = provider;
    this.multicall3 = new ethers.Contract(
      MULTICALL3_ADDRESS,
      ['function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[])'],
      provider
    );
  }

  /**
   * Start the background preloader
   */
  async start(poolAddresses: string[]): Promise<void> {
    if (this.isRunning) {
      logger.warn('ReservePreloader already running');
      return;
    }

    this.isRunning = true;

    // Log RPC info for debugging
    const network = await this.provider.getNetwork().catch(() => ({ chainId: 'unknown', name: 'unknown' }));
    logger.info('🔄 ReservePreloader starting...', {
      poolCount: poolAddresses.length,
      maxPools: this.MAX_POOLS,
      batchSize: this.BATCH_SIZE,
      parallelBatches: this.PARALLEL_BATCHES,
      refreshIntervalMs: this.REFRESH_INTERVAL_MS,
      chainId: network.chainId,
      networkName: network.name
    });

    // Initial load
    await this.refreshReserves(poolAddresses.slice(0, this.MAX_POOLS));

    // Start background refresh
    this.refreshInterval = setInterval(async () => {
      try {
        await this.refreshReserves(poolAddresses.slice(0, this.MAX_POOLS));
      } catch (error) {
        logger.error('ReservePreloader background refresh failed', {
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }, this.REFRESH_INTERVAL_MS);

    logger.info('✅ ReservePreloader started', {
      poolsCached: this.reserveCache.size
    });
  }

  /**
   * Stop the background preloader
   */
  stop(): void {
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = null;
    }
    this.isRunning = false;
    logger.info('ReservePreloader stopped');
  }

  /**
   * Get cached reserves for a pool (instant, no RPC)
   */
  getReserves(poolAddress: string): CachedReserve | null {
    const normalized = poolAddress.toLowerCase();
    const cached = this.reserveCache.get(normalized);

    if (!cached) {
      return null;
    }

    // Check if cache is too stale
    const age = Date.now() - cached.timestamp;
    if (age > this.CACHE_TTL_MS) {
      // Still return stale data, but log warning
      logger.debug(`Using stale reserves for ${poolAddress} (age: ${age}ms)`);
    }

    return cached;
  }

  /**
   * Check if we have cached reserves for a pool
   */
  hasReserves(poolAddress: string): boolean {
    return this.reserveCache.has(poolAddress.toLowerCase());
  }

  /**
   * Get all cached pool addresses
   */
  getCachedPools(): string[] {
    return Array.from(this.reserveCache.keys());
  }

  /**
   * Get count of cached pools
   */
  getCachedPoolCount(): number {
    return this.reserveCache.size;
  }

  /**
   * Filter a MarketsByToken index to only include markets with cached reserves
   * This is critical for GA routing - pools without cached reserves return zero output
   * and cause all GA chromosomes to be infeasible
   *
   * @param marketsByToken Full market index
   * @returns Filtered index with only cached pools
   */
  filterToCachedPools<T extends { marketAddress?: string; auctionLiquidityIndex?: number }>(
    marketsByToken: Record<string, T[]>
  ): Record<string, T[]> {
    const filtered: Record<string, T[]> = {};
    let totalKept = 0;
    let totalDropped = 0;
    let auctionPoolsKept = 0;

    for (const [token, markets] of Object.entries(marketsByToken)) {
      const cachedMarkets = markets.filter(market => {
        // Keep auction-provided pools — they have reserves from CoW
        if (market.auctionLiquidityIndex !== undefined) {
          auctionPoolsKept++;
          return true;
        }
        const addr = market.marketAddress?.toLowerCase();
        if (!addr) return false;
        return this.reserveCache.has(addr);
      });

      if (cachedMarkets.length > 0) {
        filtered[token] = cachedMarkets;
        totalKept += cachedMarkets.length;
      }
      totalDropped += markets.length - cachedMarkets.length;
    }

    logger.debug('🔧 Filtered markets to cached pools only', {
      tokensWithMarkets: Object.keys(filtered).length,
      marketsKept: totalKept,
      marketsDropped: totalDropped,
      auctionPoolsKept,
      cachedPoolCount: this.reserveCache.size
    });

    return filtered;
  }

  /**
   * Get stats for health endpoint
   */
  getStats(): typeof this.stats & { cacheSize: number; cacheAgeMs: number } {
    const now = Date.now();
    return {
      ...this.stats,
      cacheSize: this.reserveCache.size,
      cacheAgeMs: this.stats.lastRefreshTime > 0 ? now - this.stats.lastRefreshTime : 0
    };
  }

  /**
   * Refresh reserves for given pools using parallel batch fetching
   */
  private async refreshReserves(poolAddresses: string[]): Promise<void> {
    const startTime = Date.now();
    this.stats.totalRefreshes++;

    if (poolAddresses.length === 0) {
      return;
    }

    logger.debug(`Refreshing reserves for ${poolAddresses.length} pools (${this.PARALLEL_BATCHES} parallel batches)`);

    // Split into batches
    const batches: string[][] = [];
    for (let i = 0; i < poolAddresses.length; i += this.BATCH_SIZE) {
      batches.push(poolAddresses.slice(i, i + this.BATCH_SIZE));
    }

    // Process batches in parallel groups
    let successCount = 0;
    for (let i = 0; i < batches.length; i += this.PARALLEL_BATCHES) {
      const parallelBatches = batches.slice(i, i + this.PARALLEL_BATCHES);
      const results = await Promise.all(
        parallelBatches.map(batch => this.fetchBatch(batch))
      );
      successCount += results.reduce((sum, count) => sum + count, 0);
    }

    const duration = Date.now() - startTime;
    this.stats.lastRefreshTime = Date.now();
    this.stats.lastRefreshDurationMs = duration;
    this.stats.poolsCached = this.reserveCache.size;

    if (successCount > 0) {
      this.stats.successfulRefreshes++;
      logger.info(`✅ Reserve cache refreshed`, {
        poolsRefreshed: successCount,
        totalCached: this.reserveCache.size,
        durationMs: duration,
        batchCount: batches.length
      });
    } else {
      this.stats.failedRefreshes++;
      logger.warn('Reserve refresh failed - no pools updated');
    }
  }

  /**
   * Fetch reserves for a batch of pools with retry logic
   */
  private async fetchBatch(poolAddresses: string[], retryCount = 0): Promise<number> {
    // Ask each pool for its reserves, Camelot pools whether they are stable, and new pools for everything.
    const calls: { target: string; allowFailure: boolean; callData: string }[] = [];
    const firstCall = poolAddresses.map(target => {
      const known = this.known.get(target.toLowerCase()), first = calls.length;
      const ask = !known ? [GET_RESERVES_CALL, STABLE_SWAP_CALL, TOKEN0_CALL, TOKEN1_CALL] : known.camelot ? [GET_RESERVES_CALL, STABLE_SWAP_CALL] : [GET_RESERVES_CALL];
      calls.push(...ask.map(callData => ({ target, allowFailure: true, callData })));
      return first;
    });

    try {
      // Fetch with per-batch timeout
      const results = await Promise.race([
        this.multicall3.callStatic.aggregate3(calls),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timeout')), this.BATCH_TIMEOUT_MS)
        )
      ]);

      let successCount = 0;

      for (let i = 0; i < poolAddresses.length; i++) {
        const poolAddress = poolAddresses[i].toLowerCase();
        const [reserveResult, stableSwapResult, token0Result, token1Result] = results.slice(firstCall[i], firstCall[i + 1]);
        let known = this.known.get(poolAddress);

        if (reserveResult?.success && (known || (token0Result?.success && token1Result?.success))) {
          try {
            const camelot = isCamelotReserves(reserveResult.returnData);
            if (!known) {
              const [token0, token1] = [token0Result, token1Result].map(r => ethers.utils.defaultAbiCoder.decode(['address'], r.returnData)[0].toLowerCase());
              this.known.set(poolAddress, known = { token0, token1, camelot });
            }

            // Without reserves here a pool is left out of routing, which is what a stable pool needs.
            const state = camelot && stableSwapResult?.success ? camelotState(reserveResult.returnData, stableSwapResult.returnData) : null;
            if (camelot && !state) {
              this.reserveCache.delete(poolAddress);
              continue;
            }

            const [reserve0, reserve1] = state?.reserves || ethers.utils.defaultAbiCoder.decode(['uint112', 'uint112', 'uint32'], reserveResult.returnData);
            this.reserveCache.set(poolAddress, {
              reserve0,
              reserve1,
              token0: known.token0,
              token1: known.token1,
              fees: state?.fees,
              timestamp: Date.now()
            });

            successCount++;
          } catch {
            // Decode failed, skip this pool
          }
        }
      }

      return successCount;
    } catch (error) {
      // Retry failed batches
      if (retryCount < this.BATCH_RETRY_COUNT) {
        logger.debug(`Batch fetch retry ${retryCount + 1}/${this.BATCH_RETRY_COUNT}`, {
          batchSize: poolAddresses.length
        });
        // Small delay before retry
        await new Promise(resolve => setTimeout(resolve, 1000));
        return this.fetchBatch(poolAddresses, retryCount + 1);
      }

      logger.warn('Batch reserve fetch failed after retries', {
        error: error instanceof Error ? error.message : String(error),
        batchSize: poolAddresses.length,
        retries: retryCount
      });
      return 0;
    }
  }
}

// Singleton instance
let reservePreloaderInstance: ReservePreloader | null = null;

export function getReservePreloader(): ReservePreloader | null {
  return reservePreloaderInstance;
}

export function initReservePreloader(provider: ethers.providers.Provider): ReservePreloader {
  if (!reservePreloaderInstance) {
    reservePreloaderInstance = new ReservePreloader(provider);
  }
  return reservePreloaderInstance;
}
