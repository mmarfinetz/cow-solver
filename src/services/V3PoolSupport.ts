import { BigNumber, ethers } from 'ethers';
import { EthMarket } from '../EthMarket';
import logger from '../utils/logger';

/**
 * V3 Pool Support Module
 * Provides interfaces and implementations for Uniswap V3 and compatible pools
 */

// Fee tiers in basis points (0.05%, 0.3%, 1%)
export enum FeeAmount {
  LOWEST = 500,
  LOW = 3000,
  MEDIUM = 10000,
  HIGH = 100000
}

// V3 Factory addresses by network
export const V3_FACTORY_ADDRESSES: { [network: string]: string } = {
  mainnet: '0x1F98431c8aD98523631AE4a59f267346ea31F984',     // Uniswap V3
  'arbitrum-one': '0x1F98431c8aD98523631AE4a59f267346ea31F984',
  base: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
  gnosis: '0xA818b4F111Ccac7AA31D0BCc0806d64F2E0737D7'      // SushiSwap V3
};

// Pool state for V3
export interface V3PoolState {
  sqrtPriceX96: BigNumber;
  tick: number;
  liquidity: BigNumber;
  fee: number;
  token0: string;
  token1: string;
}

// Tick data
export interface TickData {
  liquidityGross: BigNumber;
  liquidityNet: BigNumber;
  initialized: boolean;
}

/**
 * UniswapV3Pool - Advanced concentrated liquidity pool
 */
export class UniswapV3Pool extends EthMarket {
  private poolContract: ethers.Contract;
  private quoterAddress: string;
  private fee: number;
  private tickSpacing: number;
  private poolState?: V3PoolState;
  private lastUpdateTime: number = 0;
  private readonly UPDATE_INTERVAL = 2000; // 2 seconds
  private poolProvider: ethers.providers.Provider;

  // V3 Pool ABI (minimal)
  private static readonly POOL_ABI = [
    'function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
    'function liquidity() external view returns (uint128)',
    'function fee() external view returns (uint24)',
    'function tickSpacing() external view returns (int24)',
    'function token0() external view returns (address)',
    'function token1() external view returns (address)',
    'function ticks(int24 tick) external view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)',
    'function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s)'
  ];

  constructor(
    marketName: string,
    tokens: string[],
    provider: ethers.providers.Provider,
    poolAddress: string,
    quoterAddress: string,
    fee: number = 3000
  ) {
    super(poolAddress, tokens, 'UniswapV3', tokens[0] || poolAddress);
    this.poolProvider = provider;

    this.poolContract = new ethers.Contract(
      poolAddress,
      UniswapV3Pool.POOL_ABI,
      provider
    );

    this.quoterAddress = quoterAddress;
    this.fee = fee;
    this.tickSpacing = this.getTickSpacing(fee);

    logger.debug('V3 Pool initialized', {
      address: poolAddress,
      fee: `${fee / 10000}%`,
      tickSpacing: this.tickSpacing
    });
  }

  /**
   * Get tick spacing for fee tier
   */
  private getTickSpacing(fee: number): number {
    switch (fee) {
      case FeeAmount.LOWEST:
        return 10;
      case FeeAmount.LOW:
        return 60;
      case FeeAmount.MEDIUM:
        return 200;
      case FeeAmount.HIGH:
        return 2000;
      default:
        return 60; // Default to 0.3%
    }
  }

  /**
   * Update pool state from chain
   */
  async updatePoolState(): Promise<void> {
    try {
      const now = Date.now();

      // Skip if recently updated
      if (this.poolState && now - this.lastUpdateTime < this.UPDATE_INTERVAL) {
        return;
      }

      // Fetch pool state
      const [slot0, liquidity, fee, token0, token1] = await Promise.all([
        this.poolContract.slot0(),
        this.poolContract.liquidity(),
        this.poolContract.fee(),
        this.poolContract.token0(),
        this.poolContract.token1()
      ]);

      this.poolState = {
        sqrtPriceX96: slot0.sqrtPriceX96,
        tick: slot0.tick,
        liquidity,
        fee,
        token0,
        token1
      };

      this.lastUpdateTime = now;

      logger.debug('V3 Pool state updated', {
        tick: this.poolState.tick,
        liquidity: this.poolState.liquidity.toString(),
        sqrtPrice: this.poolState.sqrtPriceX96.toString()
      });

    } catch (error) {
      logger.error('Failed to update V3 pool state', {
        error: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  /**
   * Get tokens out for V3 pool
   * Uses the Quoter for accurate simulation
   */
  async getTokensOut(
    tokenIn: string,
    tokenOut: string,
    amountIn: BigNumber
  ): Promise<BigNumber> {
    try {
      // Ensure we have pool state
      await this.updatePoolState();

      if (!this.poolState) {
        throw new Error('Pool state not available');
      }

      // For large amounts or production, use the Quoter contract
      // For GA evaluation with caching, we can use local calculation
      if (amountIn.gt(ethers.utils.parseEther('100'))) {
        // Large trade - use quoter for accuracy
        return this.getQuoteFromQuoter(tokenIn, tokenOut, amountIn);
      }

      // Small trade - calculate locally for speed
      return this.calculateOutputLocally(tokenIn, tokenOut, amountIn);

    } catch (error) {
      logger.error('V3 getTokensOut failed', {
        tokenIn,
        tokenOut,
        amountIn: amountIn.toString(),
        error: error instanceof Error ? error.message : String(error)
      });
      return BigNumber.from(0);
    }
  }

  /**
   * Calculate output locally using V3 math
   * Simplified for small trades
   */
  private calculateOutputLocally(
    tokenIn: string,
    tokenOut: string,
    amountIn: BigNumber
  ): BigNumber {
    if (!this.poolState) {
      return BigNumber.from(0);
    }

    const { sqrtPriceX96, liquidity } = this.poolState;

    // Determine if we're swapping token0 for token1 or vice versa
    const zeroForOne = tokenIn.toLowerCase() === this.poolState.token0.toLowerCase();

    // Apply fee
    const amountInAfterFee = amountIn.mul(1000000 - this.fee).div(1000000);

    // Simplified calculation for small swaps
    // This assumes the swap doesn't cross tick boundaries
    if (zeroForOne) {
      // token0 -> token1
      // Calculate new sqrtPrice after swap
      const sqrtPriceX96After = this.getNewSqrtPrice(
        sqrtPriceX96,
        liquidity,
        amountInAfterFee,
        true
      );

      // Calculate output amount
      return this.getAmount1Delta(
        sqrtPriceX96,
        sqrtPriceX96After,
        liquidity
      );
    } else {
      // token1 -> token0
      const sqrtPriceX96After = this.getNewSqrtPrice(
        sqrtPriceX96,
        liquidity,
        amountInAfterFee,
        false
      );

      return this.getAmount0Delta(
        sqrtPriceX96After,
        sqrtPriceX96,
        liquidity
      );
    }
  }

  /**
   * Calculate new sqrt price after swap
   * Simplified version
   */
  private getNewSqrtPrice(
    sqrtPriceX96: BigNumber,
    liquidity: BigNumber,
    amountIn: BigNumber,
    zeroForOne: boolean
  ): BigNumber {
    if (liquidity.isZero()) {
      return sqrtPriceX96;
    }

    // Simplified calculation
    // In production, this would need to handle tick crossing
    const Q96 = BigNumber.from(2).pow(96);

    if (zeroForOne) {
      // Selling token0 for token1, price decreases
      const denominator = liquidity.mul(Q96).add(amountIn.mul(sqrtPriceX96));
      return liquidity.mul(sqrtPriceX96).mul(Q96).div(denominator);
    } else {
      // Selling token1 for token0, price increases
      const delta = amountIn.mul(Q96).div(liquidity);
      return sqrtPriceX96.add(delta);
    }
  }

  /**
   * Calculate amount0 delta
   */
  private getAmount0Delta(
    sqrtPriceAX96: BigNumber,
    sqrtPriceBX96: BigNumber,
    liquidity: BigNumber
  ): BigNumber {
    const Q96 = BigNumber.from(2).pow(96);

    // Ensure sqrtPriceA < sqrtPriceB
    const [lower, upper] = sqrtPriceAX96.lt(sqrtPriceBX96)
      ? [sqrtPriceAX96, sqrtPriceBX96]
      : [sqrtPriceBX96, sqrtPriceAX96];

    const numerator = liquidity.mul(upper.sub(lower));
    const denominator = upper.mul(lower).div(Q96);

    return numerator.mul(Q96).div(denominator);
  }

  /**
   * Calculate amount1 delta
   */
  private getAmount1Delta(
    sqrtPriceAX96: BigNumber,
    sqrtPriceBX96: BigNumber,
    liquidity: BigNumber
  ): BigNumber {
    const Q96 = BigNumber.from(2).pow(96);

    // Ensure sqrtPriceA < sqrtPriceB
    const [lower, upper] = sqrtPriceAX96.lt(sqrtPriceBX96)
      ? [sqrtPriceAX96, sqrtPriceBX96]
      : [sqrtPriceBX96, sqrtPriceAX96];

    return liquidity.mul(upper.sub(lower)).div(Q96);
  }

  /**
   * Get quote from Quoter contract (accurate but slower)
   */
  private async getQuoteFromQuoter(
    tokenIn: string,
    tokenOut: string,
    amountIn: BigNumber
  ): Promise<BigNumber> {
    try {
      const quoterContract = new ethers.Contract(
        this.quoterAddress,
        [
          'function quoteExactInputSingle(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint160 sqrtPriceLimitX96) external returns (uint256 amountOut)'
        ],
        this.poolProvider
      );

      const amountOut = await quoterContract.callStatic.quoteExactInputSingle(
        tokenIn,
        tokenOut,
        this.fee,
        amountIn,
        0 // No price limit
      );

      return amountOut;

    } catch (error) {
      logger.warn('Quoter call failed, falling back to local calculation', {
        error: error instanceof Error ? error.message : String(error)
      });

      // Fallback to local calculation
      return this.calculateOutputLocally(tokenIn, tokenOut, amountIn);
    }
  }

  /**
   * Batch update reserves (for compatibility)
   */
  async updateReserves(): Promise<void> {
    await this.updatePoolState();
  }

  /**
   * Get pool metrics
   */
  getMetrics() {
    if (!this.poolState) {
      return {
        type: 'V3',
        fee: `${this.fee / 10000}%`,
        initialized: false
      };
    }

    return {
      type: 'V3',
      fee: `${this.fee / 10000}%`,
      tick: this.poolState.tick,
      liquidity: this.poolState.liquidity.toString(),
      sqrtPrice: this.poolState.sqrtPriceX96.toString(),
      lastUpdate: new Date(this.lastUpdateTime).toISOString()
    };
  }

  /**
   * Check if pool supports a token pair
   */
  async supportsTokenPair(token0: string, token1: string): Promise<boolean> {
    if (!this.poolState) {
      await this.updatePoolState();
    }

    if (!this.poolState) {
      return false;
    }

    const t0Lower = token0.toLowerCase();
    const t1Lower = token1.toLowerCase();
    const poolT0Lower = this.poolState.token0.toLowerCase();
    const poolT1Lower = this.poolState.token1.toLowerCase();

    return (
      (t0Lower === poolT0Lower && t1Lower === poolT1Lower) ||
      (t0Lower === poolT1Lower && t1Lower === poolT0Lower)
    );
  }

  /**
   * Get gas estimate for V3 swap
   */
  getGasEstimate(): BigNumber {
    // V3 swaps are more complex than V2
    // Base: 150k, plus extra for tick crossings
    return BigNumber.from(180000);
  }
}

/**
 * Factory for creating V3 pool instances
 */
export class V3PoolFactory {
  private provider: ethers.providers.Provider;
  private network: string;
  private quoterAddress: string;
  private pools: Map<string, UniswapV3Pool> = new Map();

  constructor(
    provider: ethers.providers.Provider,
    network: string,
    quoterAddress: string
  ) {
    this.provider = provider;
    this.network = network;
    this.quoterAddress = quoterAddress;
  }

  /**
   * Get or create a V3 pool instance
   */
  async getPool(
    poolAddress: string,
    fee?: number
  ): Promise<UniswapV3Pool> {
    const existing = this.pools.get(poolAddress);
    if (existing) {
      return existing;
    }

    // Create new pool instance (we'll fetch tokens from the contract)
    const pool = new UniswapV3Pool(
      'UniswapV3',
      [],  // Will be populated from contract
      this.provider,
      poolAddress,
      this.quoterAddress,
      fee
    );

    // Initialize pool state
    await pool.updatePoolState();

    this.pools.set(poolAddress, pool);
    return pool;
  }

  /**
   * Create pool from token pair and fee
   */
  async createPool(
    token0: string,
    token1: string,
    fee: number
  ): Promise<UniswapV3Pool | null> {
    try {
      const factoryAddress = V3_FACTORY_ADDRESSES[this.network];
      if (!factoryAddress) {
        logger.warn(`No V3 factory for network ${this.network}`);
        return null;
      }

      // Get pool address from factory
      const factoryContract = new ethers.Contract(
        factoryAddress,
        ['function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool)'],
        this.provider
      );

      const poolAddress = await factoryContract.getPool(token0, token1, fee);

      if (poolAddress === ethers.constants.AddressZero) {
        return null;
      }

      return this.getPool(poolAddress, fee);

    } catch (error) {
      logger.error('Failed to create V3 pool', {
        token0,
        token1,
        fee,
        error: error instanceof Error ? error.message : String(error)
      });
      return null;
    }
  }

  /**
   * Get all cached pools
   */
  getCachedPools(): UniswapV3Pool[] {
    return Array.from(this.pools.values());
  }

  /**
   * Clear pool cache
   */
  clearCache(): void {
    this.pools.clear();
  }
}