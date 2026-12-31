/**
 * Pool Index Loader
 *
 * Synchronously loads the precomputed pool index at module initialization.
 * Converts PoolIndexEntry[] to MarketsByToken for use by CoWAdapter.
 *
 * IMPORTANT: This module loads synchronously at import time to ensure
 * pool data is available before server.listen() is called.
 */

import * as fs from 'fs';
import * as path from 'path';
import { BigNumber, Contract, ethers } from 'ethers';
import { Provider } from '@ethersproject/providers';
import { MarketsByToken, EthMarket } from '../../types';
import { UniswapV2EthPair } from '../../UniswapV2EthPair';
import { UniswapV3Pool } from '../../markets/UniswapV3Pool';
import { BalancerV2Pool, BalancerPoolType } from '../../markets/BalancerV2Pool';
import logger from '../../utils/logger';
import { reserveCache } from '../../utils/ReserveCache';
import { rpcCallTracker } from '../../utils/RPCCallTracker';
import { getReservePreloader } from './ReservePreloader';
import { camelotState, GET_RESERVES_CALL, STABLE_SWAP_CALL } from './camelot';

// Uniswap V3 Quoter ABI (minimal)
const QUOTER_ABI = [
  'function quoteExactInputSingle(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint160 sqrtPriceLimitX96) external returns (uint256 amountOut)'
];

// Uniswap V2 Pair ABI (minimal)
const PAIR_ABI = [
  'function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)'
];

// Quoter addresses by network
const QUOTER_ADDRESSES: Record<string, string> = {
  'arbitrum-one': '0xb27308f9F90D607463bb33eA1BeBb41C27CE5AB6',
  'mainnet': '0xb27308f9F90D607463bb33eA1BeBb41C27CE5AB6',
};

import {
  PoolIndex,
  PoolIndexEntry,
  isSushiSwapPool,
  isUniswapV3Pool,
  isCamelotPool,
  isBalancerPool,
  isCurvePool,
  isRamsesPool,
  isV2StylePool,
  getPairKey,
  SushiSwapPool,
  CamelotPool,
  UniswapV3Pool as UniswapV3PoolEntry,
  BalancerPool as BalancerPoolEntry,
  CurvePool,
  RamsesPool,
} from './types';

// Shared provider instance for live quotes (set via setLiveQuoteProvider)
let _liveQuoteProvider: Provider | null = null;
let _quoterContract: Contract | null = null;

/**
 * Path to the pool index JSON file
 * Railway runs from /app with data at /app/build/data/
 */
const POSSIBLE_PATHS = [
  // Railway: cwd=/app, data at build/data/
  'build/data/arbitrum-pool-index.json',
  path.join(process.cwd(), 'build/data/arbitrum-pool-index.json'),
  // Absolute Docker paths (most reliable)
  '/app/build/data/arbitrum-pool-index.json',
  '/app/data/arbitrum-pool-index.json',
  // Relative to __dirname
  path.join(__dirname, '../../data/arbitrum-pool-index.json'),
  path.join(__dirname, '../../../data/arbitrum-pool-index.json'),
  // Local dev
  'data/arbitrum-pool-index.json',
  path.join(process.cwd(), 'data/arbitrum-pool-index.json'),
];

// Find first existing path
const INDEX_PATH = POSSIBLE_PATHS.find(p => fs.existsSync(p)) || POSSIBLE_PATHS[0];

/**
 * Loaded pool index (populated at module load time)
 */
let _poolIndex: PoolIndex | null = null;

/**
 * Cached markets by token (populated at module load time)
 */
let _cachedMarketsByToken: MarketsByToken = {};

/**
 * Index of pools by pair key for fast lookup
 */
let _poolsByPair: Map<string, PoolIndexEntry[]> = new Map();

/**
 * Index of pools by address for fast lookup
 */
let _poolsByAddress: Map<string, PoolIndexEntry> = new Map();

/**
 * Whether the index was successfully loaded
 */
let _isLoaded = false;

/**
 * Load time in milliseconds
 */
let _loadTimeMs = 0;

/**
 * Validate the pool index structure
 */
function validatePoolIndex(data: unknown): asserts data is PoolIndex {
  if (!data || typeof data !== 'object') {
    throw new Error('Pool index must be an object');
  }

  const index = data as Record<string, unknown>;

  if (index.version !== '1.0.0') {
    throw new Error(`Unsupported pool index version: ${index.version}`);
  }

  if (index.network !== 'arbitrum-one') {
    throw new Error(`Unsupported network: ${index.network}`);
  }

  if (index.chainId !== 42161) {
    throw new Error(`Invalid chainId: ${index.chainId}`);
  }

  if (!index.generatedAt || typeof index.generatedAt !== 'string') {
    throw new Error('Missing or invalid generatedAt timestamp');
  }

  if (!Array.isArray(index.pools)) {
    throw new Error('pools must be an array');
  }

  if (!index.stats || typeof index.stats !== 'object') {
    throw new Error('Missing or invalid stats object');
  }
}

/**
 * Validate an individual pool entry
 */
function validatePoolEntry(pool: unknown, index: number): pool is PoolIndexEntry {
  if (!pool || typeof pool !== 'object') {
    logger.warn(`Pool at index ${index} is not an object`);
    return false;
  }

  const p = pool as Record<string, unknown>;

  // Check required base fields
  if (!p.address || typeof p.address !== 'string') {
    logger.warn(`Pool at index ${index} missing valid address`);
    return false;
  }

  if (!p.token0 || typeof p.token0 !== 'string') {
    logger.warn(`Pool at index ${index} missing valid token0`);
    return false;
  }

  if (!p.token1 || typeof p.token1 !== 'string') {
    logger.warn(`Pool at index ${index} missing valid token1`);
    return false;
  }

  if (!p.dex || typeof p.dex !== 'string') {
    logger.warn(`Pool at index ${index} missing valid dex`);
    return false;
  }

  // Validate dex-specific fields
  const dex = p.dex as string;
  if (![
    'sushiswap',
    'pancakeswapv2',
    'traderjoev1',
    'zyberswapv2',
    'uniswapv3',
    'pancakeswapv3',
    'camelot',
    'balancer',
    'curve',
    'ramses',
  ].includes(dex)) {
    logger.warn(`Pool at index ${index} has unknown dex: ${dex}`);
    return false;
  }

  return true;
}

/**
 * Build in-memory indexes from the pool index
 */
function buildIndexes(poolIndex: PoolIndex): void {
  _poolsByPair = new Map();
  _poolsByAddress = new Map();

  for (const pool of poolIndex.pools) {
    // Index by address
    _poolsByAddress.set(pool.address.toLowerCase(), pool);

    // Index by pair
    const pairKey = getPairKey(pool.token0, pool.token1);
    const existing = _poolsByPair.get(pairKey) || [];
    existing.push(pool);
    _poolsByPair.set(pairKey, existing);
  }
}

/**
 * Create a UniswapV2EthPair-compatible market from a V2-style pool entry.
 * This creates a minimal market object that can be used by the solver
 * without requiring a provider (reserves are pre-loaded from the index).
 */
function createV2MarketFromPool(
  pool: SushiSwapPool | CamelotPool,
  tokenAddress: string
): EthMarket {
  const protocol = (() => {
    if (pool.dex === 'camelot') return 'Camelot';
    if (pool.dex === 'pancakeswapv2') return 'PancakeSwapV2';
    if (pool.dex === 'traderjoev1') return 'TraderJoeV1';
    if (pool.dex === 'zyberswapv2') return 'ZyberswapV2';
    return 'SushiSwap';
  })();

  // Create a minimal market object that satisfies the EthMarket interface
  // We use a custom class that pre-populates reserves from the index
  const market = new PreloadedV2Market(
    pool.address,
    [pool.token0, pool.token1],
    protocol,
    tokenAddress,
    v2FeeBps(pool),
    pool.reserve0,
    pool.reserve1
  );
  return market;
}

/**
 * Create a UniswapV3Pool-compatible market from a V3 pool entry.
 */
function createV3MarketFromPool(
  pool: UniswapV3PoolEntry,
  tokenAddress: string
): EthMarket {
  const protocol = pool.dex === 'pancakeswapv3' ? 'PancakeSwapV3' : 'UniswapV3';
  const market = new PreloadedV3Market(
    pool.address,
    pool.token0,
    pool.token1,
    pool.fee,
    pool.sqrtPriceX96,
    pool.liquidity,
    pool.tick,
    protocol
  );
  return market;
}

/**
 * Create a BalancerV2Pool-compatible market from a Balancer pool entry.
 */
function createBalancerMarketFromPool(
  pool: BalancerPoolEntry,
  tokenAddress: string
): EthMarket {
  const market = new PreloadedBalancerMarket(
    pool.address,
    pool.poolId,
    pool.tokens,
    pool.poolType,
    pool.balances,
    pool.swapFee,
    pool.weights,
    pool.amplification
  );
  return market;
}

// Maximum pools to load into memory - prevents OOM on Railway (512MB heap)
// The ReservePreloader only uses 8000 anyway, so loading more wastes memory
const MAX_POOLS_TO_LOAD = 5000;
const MAX_MARKETS_PER_TOKEN = 20;  // Match CoWAdapter limit to prevent memory blowup

// Hub tokens for prioritization (most connected/liquid on Arbitrum)
const HUB_TOKENS = new Set([
  '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', // WETH
  '0xaf88d065e77c8cc2239327c5edb3a432268e5831', // USDC
  '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', // USDC.e
  '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', // USDT
  '0x912ce59144191c1204e64559fe8253a0e49e6548', // ARB
  '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f', // WBTC
  '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1', // DAI
].map(addr => addr.toLowerCase()));

/**
 * Prioritize pools for memory-efficient loading
 * Selects top MAX_POOLS_TO_LOAD pools by:
 * 1. Hub connectivity (pools connecting to WETH, USDC, etc.)
 * 2. Liquidity (reserve value)
 */
function prioritizePoolsForLoading(pools: PoolIndexEntry[]): PoolIndexEntry[] {
  // Score each pool
  const scored = pools.map(pool => {
    const token0 = pool.token0.toLowerCase();
    const token1 = pool.token1.toLowerCase();

    // Hub bonus: pools connecting to hub tokens are critical for routing
    const connectsHub = HUB_TOKENS.has(token0) || HUB_TOKENS.has(token1);
    const hubBonus = connectsHub ? 1e18 : 0;

    // Liquidity score (for V2 pools)
    let liquidityScore = 0;
    if ('reserve0' in pool && 'reserve1' in pool) {
      try {
        const r0 = BigNumber.from(pool.reserve0 || '0');
        const r1 = BigNumber.from(pool.reserve1 || '0');
        // Simple geometric mean approximation
        liquidityScore = Math.sqrt(
          parseFloat(r0.toString()) * parseFloat(r1.toString())
        );
        if (!isFinite(liquidityScore)) liquidityScore = 0;
      } catch {
        liquidityScore = 0;
      }
    }

    return {
      pool,
      score: hubBonus + liquidityScore
    };
  });

  // Sort by score descending and take top MAX_POOLS_TO_LOAD
  scored.sort((a, b) => b.score - a.score);

  const selected = scored.slice(0, MAX_POOLS_TO_LOAD).map(s => s.pool);

  logger.info(`🔧 Prioritized ${selected.length} pools for loading (from ${pools.length} total)`, {
    hubConnectedPools: scored.filter(s => s.score >= 1e18).length,
    maxPools: MAX_POOLS_TO_LOAD,
    memoryReduction: `${((1 - selected.length / pools.length) * 100).toFixed(1)}%`
  });

  return selected;
}

/**
 * Build MarketsByToken from the pool index
 */
function buildMarketsByToken(poolIndex: PoolIndex): MarketsByToken {
  const marketsByToken: MarketsByToken = {};
  let skipped = 0;
  let created = 0;

  // MEMORY OPTIMIZATION: Only load top pools to prevent OOM
  const poolsToProcess = prioritizePoolsForLoading(poolIndex.pools);

  for (const pool of poolsToProcess) {
    try {
      // Create market objects for both tokens
      const token0Lower = pool.token0.toLowerCase();
      const token1Lower = pool.token1.toLowerCase();

      let market0: EthMarket;
      let market1: EthMarket;

      if (isV2StylePool(pool)) {
        market0 = createV2MarketFromPool(pool, token0Lower);
        market1 = createV2MarketFromPool(pool, token1Lower);
      } else if (isUniswapV3Pool(pool)) {
        market0 = createV3MarketFromPool(pool, token0Lower);
        market1 = createV3MarketFromPool(pool, token1Lower);
      } else if (isRamsesPool(pool)) {
        // Ramses CL pools are Uniswap V3-style, treat similarly
        market0 = createV3MarketFromPool(pool as any, token0Lower);
        market1 = createV3MarketFromPool(pool as any, token1Lower);
      } else if (isBalancerPool(pool)) {
        // Balancer pools can have more than 2 tokens
        // Index under all tokens
        for (const token of pool.tokens) {
          const tokenLower = token.toLowerCase();
          if (!marketsByToken[tokenLower]) {
            marketsByToken[tokenLower] = [];
          }
          if (marketsByToken[tokenLower].length < MAX_MARKETS_PER_TOKEN) {
            const market = createBalancerMarketFromPool(pool, tokenLower);
            marketsByToken[tokenLower].push(market);
          }
        }
        created++;
        continue;
      } else if (isCurvePool(pool)) {
        // Curve pools can have 2-8 tokens, treat like Balancer
        // Index under all tokens
        for (const token of pool.tokens) {
          const tokenLower = token.toLowerCase();
          if (!marketsByToken[tokenLower]) {
            marketsByToken[tokenLower] = [];
          }
          // Create a Balancer-like market for Curve (similar swap mechanics)
          const curveAsBalancer = {
            ...pool,
            poolId: pool.address, // Use address as poolId
            swapFee: pool.fee,
            weights: undefined, // Curve doesn't use weights
          };
          if (marketsByToken[tokenLower].length < MAX_MARKETS_PER_TOKEN) {
            const market = createBalancerMarketFromPool(curveAsBalancer as any, tokenLower);
            marketsByToken[tokenLower].push(market);
          }
        }
        created++;
        continue;
      } else {
        skipped++;
        continue;
      }

      // Index under token0 (respect per-token limit)
      if (!marketsByToken[token0Lower]) {
        marketsByToken[token0Lower] = [];
      }
      if (marketsByToken[token0Lower].length < MAX_MARKETS_PER_TOKEN) {
        marketsByToken[token0Lower].push(market0);
      }

      // Index under token1 (respect per-token limit)
      if (!marketsByToken[token1Lower]) {
        marketsByToken[token1Lower] = [];
      }
      if (marketsByToken[token1Lower].length < MAX_MARKETS_PER_TOKEN) {
        marketsByToken[token1Lower].push(market1);
      }

      created++;
    } catch (error) {
      logger.warn(`Failed to create market for pool ${pool.address}: ${error}`);
      skipped++;
    }
  }

  const totalMarkets = Object.values(marketsByToken).reduce((sum, arr) => sum + arr.length, 0);
  logger.info(`Built markets from pool index`, {
    created,
    skipped,
    totalTokens: Object.keys(marketsByToken).length,
    totalMarkets,
    maxMarketsPerToken: MAX_MARKETS_PER_TOKEN,
  });

  return marketsByToken;
}

/**
 * V2 pool fee in basis points. The index stores Camelot fees as the contract
 * does, out of 100000 (300 = 0.3%), and every other V2 fee in basis points.
 */
export function v2FeeBps(pool: { dex: string; fee: number }): number {
  return pool.dex === 'camelot' ? pool.fee / 10 : pool.fee;
}

/**
 * Preloaded V2-style market (SushiSwap, Camelot)
 * Contains reserves from the pool index without requiring RPC calls.
 * Supports live reserve fetching when provider is available.
 */
class PreloadedV2Market implements EthMarket {
  public readonly marketAddress: string;
  public readonly tokens: string[];
  public readonly protocol: string;
  public readonly tokenAddress: string;
  public auctionLiquidityIndex?: number;
  /** The genetic search charges other V2 pools a flat 0.3%, but Camelot sets fees per pool and direction. */
  public readonly quotesLocally: boolean;

  private _reserves: BigNumber[];
  private readonly _fee: number;
  /** Camelot only: live fees, out of 100000. Unset until the pool is known not to be a stable one. */
  private _camelotFees?: [number, number];
  private _lastLiveUpdate = 0;
  private readonly LIVE_CACHE_TTL_MS = 5000; // Cache live reserves for 5 seconds

  constructor(
    address: string,
    tokens: string[],
    protocol: string,
    tokenAddress: string,
    fee: number,
    reserve0: string,
    reserve1: string
  ) {
    this.marketAddress = address;
    // CRITICAL: Normalize tokens to lowercase for consistent edge key lookups
    this.tokens = tokens.map(t => t.toLowerCase());
    this.protocol = protocol;
    this.tokenAddress = tokenAddress;
    this._fee = fee;
    this._reserves = [BigNumber.from(reserve0), BigNumber.from(reserve1)];
    this.quotesLocally = protocol.toLowerCase() === 'camelot';
  }

  /**
   * Fetch live reserves from chain if provider is available
   * CRITICAL: Checks ReservePreloader first to avoid RPC calls during CoW solve
   */
  private async fetchLiveReserves(): Promise<void> {
    const now = Date.now();

    // Check local cache TTL first - if recently updated, skip
    if (now - this._lastLiveUpdate < this.LIVE_CACHE_TTL_MS) return;

    // CRITICAL FIX: Check ReservePreloader FIRST (no RPC needed!)
    // This prevents the 3-second RPC timeouts during CoW solve
    const preloader = getReservePreloader();
    if (preloader && preloader.hasReserves(this.marketAddress)) {
      const preloaded = preloader.getReserves(this.marketAddress);
      if (preloaded) {
        this._reserves = [preloaded.reserve0, preloaded.reserve1];
        this._camelotFees = preloaded.fees;
        this._lastLiveUpdate = preloaded.timestamp;
        return;
      }
    }

    // No preloaded reserves - fall back to RPC if provider available
    // (This path is only taken for pools NOT in the preloader cache)
    if (!_liveQuoteProvider) return;

    try {
      if (this.quotesLocally) {
        const provider = _liveQuoteProvider;
        rpcCallTracker.recordCall('getReserves', true);
        const [reserves, stableSwap] = await Promise.all([GET_RESERVES_CALL, STABLE_SWAP_CALL].map(data => provider.call({ to: this.marketAddress, data })));
        const state = camelotState(reserves, stableSwap);
        this._camelotFees = state?.fees;
        if (state) this._reserves = state.reserves;
        this._lastLiveUpdate = now;
        return;
      }

      // Check global reserve cache first (shared across all markets!)
      const blockNumber = await _liveQuoteProvider.getBlockNumber();
      rpcCallTracker.recordCall('getBlockNumber', true);

      const cachedReserves = reserveCache.get(this.marketAddress, blockNumber);
      if (cachedReserves) {
        // Cache hit - no RPC call needed!
        this._reserves = cachedReserves;
        this._lastLiveUpdate = now;
        return;
      }

      // Cache miss - fetch from chain
      const pairContract = new Contract(this.marketAddress, PAIR_ABI, _liveQuoteProvider);
      rpcCallTracker.recordCall('getReserves', true);
      const [reserve0, reserve1] = await pairContract.getReserves();

      const reserves = [BigNumber.from(reserve0), BigNumber.from(reserve1)];
      this._reserves = reserves;
      this._lastLiveUpdate = now;

      // Store in global cache for other markets to use
      reserveCache.set(this.marketAddress, reserves, blockNumber);
    } catch (error) {
      rpcCallTracker.recordCall('getReserves', false);
      // Silently fall back to cached reserves - don't spam logs
    }
  }

  async getReserves(tokenAddress?: string): Promise<BigNumber> {
    await this.fetchLiveReserves();
    if (!tokenAddress) {
      return this._reserves[0];
    }
    const index = this.tokens.findIndex(t => t.toLowerCase() === tokenAddress.toLowerCase());
    if (index === -1) throw new Error('Token not found in pair');
    return this._reserves[index];
  }

  async getReservesByToken(tokenAddress?: string): Promise<BigNumber | BigNumber[]> {
    await this.fetchLiveReserves();
    if (!tokenAddress) {
      return this._reserves;
    }
    return this.getReserves(tokenAddress);
  }

  async getTradingFee(): Promise<BigNumber> {
    return BigNumber.from(Math.round(this._fee * 10)); // Convert to basis points * 10
  }

  async updateReserves(): Promise<void> {
    await this.fetchLiveReserves();
  }

  async getPriceImpact(tokenAddress: string, amount: BigNumber): Promise<BigNumber> {
    const reserve = await this.getReserves(tokenAddress);
    if (reserve.isZero()) return BigNumber.from(10000); // 100% impact
    return amount.mul(10000).div(reserve);
  }

  async getTokensOut(tokenIn: string, tokenOut: string, amountIn: BigNumber): Promise<BigNumber> {
    await this.fetchLiveReserves();

    const indexIn = this.tokens.findIndex(t => t.toLowerCase() === tokenIn.toLowerCase());
    const indexOut = this.tokens.findIndex(t => t.toLowerCase() === tokenOut.toLowerCase());
    if (indexIn === -1 || indexOut === -1) throw new Error('Token not found in pair');

    if (this.quotesLocally && !this._camelotFees) return BigNumber.from(0);

    const reserveIn = this._reserves[indexIn];
    const reserveOut = this._reserves[indexOut];

    // Constant product formula with fee, in units of 1/100000 so tenths of a basis point survive
    const fee = this._camelotFees ? this._camelotFees[indexIn] : Math.round(this._fee * 10);
    const amountInWithFee = amountIn.mul(100000 - fee);
    const numerator = amountInWithFee.mul(reserveOut);
    const denominator = reserveIn.mul(100000).add(amountInWithFee);
    return numerator.div(denominator);
  }

  async sellTokensToNextMarket(
    tokenIn: string,
    amountIn: BigNumber,
    sellToMarket: EthMarket
  ): Promise<{ targets: string[]; data: string[]; payloads: string[]; values: BigNumber[] }> {
    throw new Error('Not implemented for preloaded markets');
  }

  async sellTokens(tokenIn: string, amountIn: BigNumber, recipient: string): Promise<string> {
    throw new Error('Not implemented for preloaded markets');
  }

  async getBalance(tokenAddress: string): Promise<BigNumber> {
    return this.getReserves(tokenAddress);
  }

  receiveDirectly(tokenAddress: string): boolean {
    return this.tokens.some(t => t.toLowerCase() === tokenAddress.toLowerCase());
  }

  async getVolatility(): Promise<BigNumber> {
    return BigNumber.from(0);
  }

  async getLiquidity(): Promise<BigNumber> {
    return this._reserves[0].add(this._reserves[1]);
  }
}

/**
 * Preloaded V3 market (UniswapV3)
 * Supports live quotes via Quoter contract when provider is available.
 */
class PreloadedV3Market implements EthMarket {
  public readonly marketAddress: string;
  public readonly tokens: string[];
  public readonly protocol: string;
  public readonly tokenAddress: string;
  public auctionLiquidityIndex?: number;
  public readonly fee: number;

  private readonly _fee: number;
  private readonly _sqrtPriceX96: BigNumber;
  private readonly _liquidity: BigNumber;
  private readonly _tick: number;

  // Cache for live quotes (keyed by tokenIn:tokenOut:amountIn)
  private _quoteCache: Map<string, { output: BigNumber; timestamp: number }> = new Map();
  private readonly QUOTE_CACHE_TTL_MS = 3000; // Cache quotes for 3 seconds

  constructor(
    address: string,
    token0: string,
    token1: string,
    fee: number,
    sqrtPriceX96: string,
    liquidity: string,
    tick: number,
    protocol: string
  ) {
    this.marketAddress = address;
    // CRITICAL: Normalize tokens to lowercase for consistent edge key lookups
    this.tokens = [token0.toLowerCase(), token1.toLowerCase()];
    this.protocol = protocol;
    this.tokenAddress = token0.toLowerCase();
    this._fee = fee;
    this.fee = fee;
    this._sqrtPriceX96 = BigNumber.from(sqrtPriceX96);
    this._liquidity = BigNumber.from(liquidity);
    this._tick = tick;
  }

  async getReserves(tokenAddress?: string): Promise<BigNumber> {
    // Approximate reserves from sqrtPrice and liquidity
    // This is a simplification - real V3 quotes use the Quoter contract
    return this._liquidity;
  }

  async getReservesByToken(tokenAddress?: string): Promise<BigNumber | BigNumber[]> {
    return this.getReserves(tokenAddress);
  }

  async getTradingFee(): Promise<BigNumber> {
    return BigNumber.from(this._fee);
  }

  async updateReserves(): Promise<void> {
    // Clear quote cache to force fresh quotes
    this._quoteCache.clear();
  }

  async getPriceImpact(tokenAddress: string, amount: BigNumber): Promise<BigNumber> {
    if (this._liquidity.isZero()) return BigNumber.from(10000);
    return amount.mul(10000).div(this._liquidity);
  }

  async getTokensOut(tokenIn: string, tokenOut: string, amountIn: BigNumber): Promise<BigNumber> {
    // Try live Quoter first if provider is available
    if (_quoterContract && _liveQuoteProvider) {
      const cacheKey = `${tokenIn}:${tokenOut}:${amountIn.toString()}`;
      const cached = this._quoteCache.get(cacheKey);
      const now = Date.now();

      // Check cache
      if (cached && (now - cached.timestamp) < this.QUOTE_CACHE_TTL_MS) {
        return cached.output;
      }

      try {
        const amountOut = await _quoterContract.callStatic.quoteExactInputSingle(
          tokenIn,
          tokenOut,
          this._fee,
          amountIn,
          0 // No price limit
        );

        // Cache the result
        this._quoteCache.set(cacheKey, { output: amountOut, timestamp: now });

        // Limit cache size
        if (this._quoteCache.size > 100) {
          const oldest = this._quoteCache.keys().next().value;
          if (oldest) this._quoteCache.delete(oldest);
        }

        return amountOut;
      } catch (error) {
        // Fall through to estimation
      }
    }

    // Fallback: estimate based on cached sqrtPriceX96 (may be stale)
    const Q96 = BigNumber.from(2).pow(96);

    const indexIn = this.tokens.findIndex(t => t.toLowerCase() === tokenIn.toLowerCase());
    if (indexIn === -1) throw new Error('Token not found');

    // Calculate price from sqrtPriceX96
    // price = (sqrtPriceX96 / 2^96)^2
    const sqrtPrice = this._sqrtPriceX96;
    const price = sqrtPrice.mul(sqrtPrice).div(Q96);

    // Apply fee
    const feeNumerator = 1000000 - this._fee;
    const amountInAfterFee = amountIn.mul(feeNumerator).div(1000000);

    // Estimate output based on price
    if (indexIn === 0) {
      // Selling token0 for token1
      return amountInAfterFee.mul(price).div(Q96);
    } else {
      // Selling token1 for token0
      if (price.isZero()) return BigNumber.from(0);
      return amountInAfterFee.mul(Q96).div(price);
    }
  }

  async sellTokensToNextMarket(
    tokenIn: string,
    amountIn: BigNumber,
    sellToMarket: EthMarket
  ): Promise<{ targets: string[]; data: string[]; payloads: string[]; values: BigNumber[] }> {
    throw new Error('Not implemented for preloaded markets');
  }

  async sellTokens(tokenIn: string, amountIn: BigNumber, recipient: string): Promise<string> {
    throw new Error('Not implemented for preloaded markets');
  }

  async getBalance(tokenAddress: string): Promise<BigNumber> {
    return this._liquidity;
  }

  receiveDirectly(tokenAddress: string): boolean {
    return this.tokens.some(t => t.toLowerCase() === tokenAddress.toLowerCase());
  }

  async getVolatility(): Promise<BigNumber> {
    return BigNumber.from(0);
  }

  async getLiquidity(): Promise<BigNumber> {
    return this._liquidity;
  }
}

/**
 * Preloaded Balancer market
 */
class PreloadedBalancerMarket implements EthMarket {
  public readonly marketAddress: string;
  public readonly tokens: string[];
  public readonly protocol: string = 'BalancerV2';
  public readonly tokenAddress: string;
  public auctionLiquidityIndex?: number;

  private readonly _poolId: string;
  private readonly _poolType: string;
  private readonly _balances: BigNumber[];
  private readonly _swapFee: number;
  private readonly _weights?: BigNumber[];
  private readonly _amplification?: number;

  constructor(
    address: string,
    poolId: string,
    tokens: string[],
    poolType: string,
    balances: string[],
    swapFee: number,
    weights?: string[],
    amplification?: number
  ) {
    this.marketAddress = address;
    this._poolId = poolId;
    // CRITICAL: Normalize tokens to lowercase for consistent edge key lookups
    this.tokens = tokens.map(t => t.toLowerCase());
    this.tokenAddress = tokens[0]?.toLowerCase() || '';
    this._poolType = poolType;
    this._balances = balances.map(b => BigNumber.from(b));
    this._swapFee = swapFee;
    this._weights = weights?.map(w => BigNumber.from(w));
    this._amplification = amplification;
  }

  async getReserves(tokenAddress?: string): Promise<BigNumber> {
    if (!tokenAddress) {
      return this._balances[0];
    }
    const index = this.tokens.findIndex(t => t.toLowerCase() === tokenAddress.toLowerCase());
    if (index === -1) throw new Error('Token not found');
    return this._balances[index];
  }

  async getReservesByToken(tokenAddress?: string): Promise<BigNumber | BigNumber[]> {
    if (!tokenAddress) {
      return this._balances;
    }
    return this.getReserves(tokenAddress);
  }

  async getTradingFee(): Promise<BigNumber> {
    return BigNumber.from(this._swapFee);
  }

  async updateReserves(): Promise<void> {
    // No-op for preloaded markets
  }

  async getPriceImpact(tokenAddress: string, amount: BigNumber): Promise<BigNumber> {
    const reserve = await this.getReserves(tokenAddress);
    if (reserve.isZero()) return BigNumber.from(10000);
    return amount.mul(10000).div(reserve);
  }

  async getTokensOut(tokenIn: string, tokenOut: string, amountIn: BigNumber): Promise<BigNumber> {
    const indexIn = this.tokens.findIndex(t => t.toLowerCase() === tokenIn.toLowerCase());
    const indexOut = this.tokens.findIndex(t => t.toLowerCase() === tokenOut.toLowerCase());
    if (indexIn === -1 || indexOut === -1) throw new Error('Token not found');

    const balanceIn = this._balances[indexIn];
    const balanceOut = this._balances[indexOut];

    // Apply swap fee
    const amountInAfterFee = amountIn.mul(10000 - this._swapFee).div(10000);

    if (this._poolType === 'weighted' && this._weights) {
      // Weighted pool formula (simplified)
      const weightIn = this._weights[indexIn];
      const weightOut = this._weights[indexOut];
      const ONE = BigNumber.from('1000000000000000000');

      // Simplified weighted pool calculation
      // amountOut = balanceOut * (1 - (balanceIn / (balanceIn + amountIn))^(weightIn/weightOut))
      // We use a linear approximation for small trades
      const ratio = amountInAfterFee.mul(ONE).div(balanceIn.add(amountInAfterFee));
      const weightRatio = weightIn.mul(ONE).div(weightOut);
      return balanceOut.mul(ratio).mul(weightRatio).div(ONE).div(ONE);
    } else {
      // Stable pool - use amplified constant product approximation
      const amp = this._amplification || 200;
      // Simplified calculation for stable pools
      return amountInAfterFee.mul(balanceOut).div(balanceIn.add(amountInAfterFee));
    }
  }

  async sellTokensToNextMarket(
    tokenIn: string,
    amountIn: BigNumber,
    sellToMarket: EthMarket
  ): Promise<{ targets: string[]; data: string[]; payloads: string[]; values: BigNumber[] }> {
    throw new Error('Not implemented for preloaded markets');
  }

  async sellTokens(tokenIn: string, amountIn: BigNumber, recipient: string): Promise<string> {
    throw new Error('Not implemented for preloaded markets');
  }

  async getBalance(tokenAddress: string): Promise<BigNumber> {
    return this.getReserves(tokenAddress);
  }

  receiveDirectly(tokenAddress: string): boolean {
    return this.tokens.some(t => t.toLowerCase() === tokenAddress.toLowerCase());
  }

  async getVolatility(): Promise<BigNumber> {
    return BigNumber.from(0);
  }

  async getLiquidity(): Promise<BigNumber> {
    return this._balances.reduce((sum, b) => sum.add(b), BigNumber.from(0));
  }
}

/**
 * Load the pool index synchronously
 */
function loadPoolIndex(): void {
  const startTime = Date.now();

  // Verbose startup logging (important for Railway debugging)
  console.log('=== POOL INDEX LOADER ===');
  console.log(`CWD: ${process.cwd()}`);
  console.log(`__dirname: ${__dirname}`);
  console.log('Checking paths:');
  for (const p of POSSIBLE_PATHS) {
    const exists = fs.existsSync(p);
    console.log(`  ${p}: ${exists ? 'EXISTS' : 'missing'}`);
    if (exists) break; // Stop after finding first
  }
  console.log(`Selected path: ${INDEX_PATH}`);
  console.log(`File exists: ${fs.existsSync(INDEX_PATH)}`);

  try {
    // Check if file exists
    if (!fs.existsSync(INDEX_PATH)) {
      logger.warn(`Pool index file not found at ${INDEX_PATH}. Starting with empty index.`);
      _poolIndex = null;
      _cachedMarketsByToken = {};
      _isLoaded = false;
      return;
    }

    // Read and parse JSON
    const rawData = fs.readFileSync(INDEX_PATH, 'utf-8');
    const data = JSON.parse(rawData);

    // Validate structure
    validatePoolIndex(data);

    // Validate individual pools
    const validPools = data.pools.filter((pool: unknown, i: number) => validatePoolEntry(pool, i));
    data.pools = validPools;

    _poolIndex = data as PoolIndex;

    // Check staleness (warn if >24h old)
    const indexAge = Date.now() - new Date(_poolIndex.generatedAt).getTime();
    const indexAgeHours = indexAge / (1000 * 60 * 60);
    if (indexAgeHours > 24) {
      logger.warn(`Pool index is ${indexAgeHours.toFixed(1)} hours old. Consider rebuilding.`, {
        generatedAt: _poolIndex.generatedAt,
        ageHours: indexAgeHours,
      });
    }

    // Build indexes
    buildIndexes(_poolIndex);

    // Build MarketsByToken
    _cachedMarketsByToken = buildMarketsByToken(_poolIndex);

    _isLoaded = true;
    _loadTimeMs = Date.now() - startTime;

    logger.info(`Pool index loaded successfully`, {
      totalPools: _poolIndex.stats.totalPools,
      byDex: _poolIndex.stats.byDex,
      uniqueTokens: _poolIndex.stats.uniqueTokens,
      loadTimeMs: _loadTimeMs,
      indexAgeHours: indexAgeHours.toFixed(1),
      tokensInCache: Object.keys(_cachedMarketsByToken).length,
      marketsInCache: Object.values(_cachedMarketsByToken).flat().length,
    });
  } catch (error) {
    logger.error(`Failed to load pool index: ${error}`);
    _poolIndex = null;
    _cachedMarketsByToken = {};
    _isLoaded = false;
    _loadTimeMs = Date.now() - startTime;
  }
}

// Load the pool index when this module is imported
loadPoolIndex();

/**
 * Get the loaded pool index
 */
export function getPoolIndex(): PoolIndex | null {
  return _poolIndex;
}

/**
 * Get cached markets by token (compatible with CoWAdapter.cachedMarketsByToken)
 */
export function getCachedMarketsByToken(): MarketsByToken {
  return _cachedMarketsByToken;
}

/**
 * Check if the pool index was loaded successfully
 */
export function isPoolIndexLoaded(): boolean {
  return _isLoaded;
}

/**
 * Get the load time in milliseconds
 */
export function getLoadTimeMs(): number {
  return _loadTimeMs;
}

/**
 * Get pools for a specific token pair
 */
export function getPoolsForPair(token0: string, token1: string): PoolIndexEntry[] {
  const pairKey = getPairKey(token0, token1);
  return _poolsByPair.get(pairKey) || [];
}

/**
 * Get a pool by its address
 */
export function getPool(address: string): PoolIndexEntry | undefined {
  return _poolsByAddress.get(address.toLowerCase());
}

/**
 * Get pools by pair map (for debugging/inspection)
 */
export function getPoolsByPair(): Map<string, PoolIndexEntry[]> {
  return _poolsByPair;
}

/**
 * Reload the pool index (for testing or manual refresh)
 */
export function reloadPoolIndex(): void {
  loadPoolIndex();
}

/**
 * Set the provider for live quotes
 * CRITICAL: Call this after server initialization to enable live quote fetching
 * Without this, preloaded markets will use stale cached data from the pool index
 *
 * @param provider - The Ethereum provider to use for RPC calls
 * @param network - The network name (e.g., 'arbitrum-one', 'mainnet')
 */
export function setLiveQuoteProvider(provider: Provider, network = 'arbitrum-one'): void {
  _liveQuoteProvider = provider;

  // Initialize Quoter contract for V3 live quotes
  const quoterAddress = QUOTER_ADDRESSES[network];
  if (quoterAddress) {
    _quoterContract = new Contract(quoterAddress, QUOTER_ABI, provider);
    logger.info('✅ Live quote provider initialized for preloaded markets', {
      network,
      quoterAddress,
    });
  } else {
    logger.warn('⚠️ No Quoter address configured for network, V3 quotes will use estimation', {
      network,
    });
  }
}

/**
 * Check if live quote provider is set
 */
export function hasLiveQuoteProvider(): boolean {
  return _liveQuoteProvider !== null;
}

/**
 * Get the current live quote provider (for debugging)
 */
export function getLiveQuoteProvider(): Provider | null {
  return _liveQuoteProvider;
}

// Export the cached markets for direct import
export const cachedMarketsByToken = _cachedMarketsByToken;
export const poolIndex = _poolIndex;

// Export PreloadedV2Market class for use by SyntheticHubBridgeFinder
export { PreloadedV2Market };
