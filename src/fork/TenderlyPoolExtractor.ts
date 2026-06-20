import { ethers, providers, BigNumber, Contract } from 'ethers';
import { TenderlyProvider } from './TenderlyProvider';
import { logInfo, logError, logDebug } from '../utils/logger';
import { MAJOR_POOLS, TOKENS, POOL_ABIS, BALANCER_VAULT, BALANCER_VAULT_ABI } from '../../scripts/fork/pool-addresses';

/**
 * Pool snapshot data structure
 */
export interface PoolSnapshot {
  marketAddress: string;
  protocol: string;
  tokens: string[];
  feeBps: number;
  reserves?: Record<string, string>;
  sqrtPriceX96?: string;
  liquidity?: string;
  ampA?: number;
  tick?: number;
  blockNumber?: number;
  timestamp?: number;
}

/**
 * Batch extraction result
 */
export interface BatchExtractionResult {
  blockNumber: number;
  timestamp: number;
  pools: PoolSnapshot[];
  gasPrice: string;
  baseFee: string;
  extractionTimeMs: number;
}

/**
 * Multicall3 contract for batching
 */
const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL3_ABI = [
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) external payable returns (tuple(bool success, bytes returnData)[] returnData)',
];

/**
 * Tenderly Pool Extractor - Optimized pool data extraction using Tenderly
 *
 * Key optimizations:
 * - Batch RPC calls using Multicall3
 * - Parallel extraction across protocols
 * - Caching of pool states per block
 * - Efficient error handling
 */
export class TenderlyPoolExtractor {
  private tenderly: TenderlyProvider;
  private provider: providers.JsonRpcProvider | null = null;
  private multicall: Contract | null = null;
  private poolCache: Map<string, PoolSnapshot[]> = new Map(); // blockNumber -> pools

  constructor(tenderly: TenderlyProvider) {
    this.tenderly = tenderly;
  }

  /**
   * Initialize provider and multicall contract
   */
  private async initialize(): Promise<void> {
    if (!this.provider) {
      this.provider = await this.tenderly.getProvider();
      this.multicall = new ethers.Contract(MULTICALL3_ADDRESS, MULTICALL3_ABI, this.provider);
    }
  }

  /**
   * Extract all pools at a specific block
   */
  async extractPoolsAtBlock(blockNumber: number): Promise<BatchExtractionResult> {
    await this.initialize();

    // Check cache
    const cacheKey = `block-${blockNumber}`;
    if (this.poolCache.has(cacheKey)) {
      logDebug('Using cached pool data', { blockNumber });
      return {
        blockNumber,
        timestamp: Date.now(),
        pools: this.poolCache.get(cacheKey)!,
        gasPrice: '0',
        baseFee: '0',
        extractionTimeMs: 0,
      };
    }

    const startTime = Date.now();

    logInfo('Extracting pools from Tenderly fork', { blockNumber });

    try {
      // Get block info for timestamp and gas data
      const block = await this.provider!.getBlock(blockNumber);

      // Extract all protocol pools in parallel
      const [uniV2Pools, uniV3Pools, sushiPools, curvePools, balancerPools] = await Promise.all([
        this.extractUniswapV2Pools(blockNumber),
        this.extractUniswapV3Pools(blockNumber),
        this.extractSushiswapPools(blockNumber),
        this.extractCurvePools(blockNumber),
        this.extractBalancerPools(blockNumber),
      ]);

      const allPools = [
        ...uniV2Pools,
        ...uniV3Pools,
        ...sushiPools,
        ...curvePools,
        ...balancerPools,
      ];

      const extractionTimeMs = Date.now() - startTime;

      logInfo('Pool extraction complete', {
        blockNumber,
        totalPools: allPools.length,
        timeMs: extractionTimeMs,
        breakdown: {
          uniV2: uniV2Pools.length,
          uniV3: uniV3Pools.length,
          sushi: sushiPools.length,
          curve: curvePools.length,
          balancer: balancerPools.length,
        },
      });

      const result: BatchExtractionResult = {
        blockNumber,
        timestamp: block.timestamp,
        pools: allPools,
        gasPrice: block.baseFeePerGas?.toString() || '0', // Post-EIP1559 uses baseFeePerGas
        baseFee: block.baseFeePerGas?.toString() || '0',
        extractionTimeMs,
      };

      // Cache the result
      this.poolCache.set(cacheKey, allPools);

      return result;
    } catch (error: any) {
      logError('Pool extraction failed', error);
      throw error;
    }
  }

  /**
   * Extract Uniswap V2 pools using multicall
   */
  private async extractUniswapV2Pools(blockNumber: number): Promise<PoolSnapshot[]> {
    const pools: PoolSnapshot[] = [];
    const poolAddresses = Object.values(MAJOR_POOLS.uniswapV2);

    try {
      // Build multicall for all pools
      const calls: any[] = [];
      for (const poolAddress of poolAddresses) {
        const poolInterface = new ethers.utils.Interface(POOL_ABIS.uniswapV2);

        calls.push({
          target: poolAddress,
          allowFailure: true,
          callData: poolInterface.encodeFunctionData('getReserves'),
        });
        calls.push({
          target: poolAddress,
          allowFailure: true,
          callData: poolInterface.encodeFunctionData('token0'),
        });
        calls.push({
          target: poolAddress,
          allowFailure: true,
          callData: poolInterface.encodeFunctionData('token1'),
        });
      }

      const results = await this.multicall!.callStatic.aggregate3(calls, {
        blockTag: blockNumber,
      });

      // Parse results (3 calls per pool)
      const poolInterface = new ethers.utils.Interface(POOL_ABIS.uniswapV2);

      for (let i = 0; i < poolAddresses.length; i++) {
        const reservesResult = results[i * 3];
        const token0Result = results[i * 3 + 1];
        const token1Result = results[i * 3 + 2];

        if (reservesResult.success && token0Result.success && token1Result.success) {
          const reserves = poolInterface.decodeFunctionResult('getReserves', reservesResult.returnData);
          const token0 = poolInterface.decodeFunctionResult('token0', token0Result.returnData)[0];
          const token1 = poolInterface.decodeFunctionResult('token1', token1Result.returnData)[0];

          pools.push({
            marketAddress: poolAddresses[i],
            protocol: 'UniswapV2',
            tokens: [token0, token1],
            feeBps: 30,
            reserves: {
              [token0]: reserves.reserve0.toString(),
              [token1]: reserves.reserve1.toString(),
            },
            blockNumber,
          });
        }
      }
    } catch (error: any) {
      logError('UniswapV2 extraction failed', error);
    }

    return pools;
  }

  /**
   * Extract Uniswap V3 pools
   */
  private async extractUniswapV3Pools(blockNumber: number): Promise<PoolSnapshot[]> {
    const pools: PoolSnapshot[] = [];
    const poolAddresses = Object.values(MAJOR_POOLS.uniswapV3);

    try {
      const calls: any[] = [];
      for (const poolAddress of poolAddresses) {
        const poolInterface = new ethers.utils.Interface(POOL_ABIS.uniswapV3);

        calls.push(
          { target: poolAddress, allowFailure: true, callData: poolInterface.encodeFunctionData('slot0') },
          { target: poolAddress, allowFailure: true, callData: poolInterface.encodeFunctionData('liquidity') },
          { target: poolAddress, allowFailure: true, callData: poolInterface.encodeFunctionData('token0') },
          { target: poolAddress, allowFailure: true, callData: poolInterface.encodeFunctionData('token1') },
          { target: poolAddress, allowFailure: true, callData: poolInterface.encodeFunctionData('fee') }
        );
      }

      const results = await this.multicall!.callStatic.aggregate3(calls, {
        blockTag: blockNumber,
      });

      const poolInterface = new ethers.utils.Interface(POOL_ABIS.uniswapV3);

      for (let i = 0; i < poolAddresses.length; i++) {
        const baseIdx = i * 5;
        const slot0Result = results[baseIdx];
        const liquidityResult = results[baseIdx + 1];
        const token0Result = results[baseIdx + 2];
        const token1Result = results[baseIdx + 3];
        const feeResult = results[baseIdx + 4];

        if (slot0Result.success && liquidityResult.success && token0Result.success &&
            token1Result.success && feeResult.success) {
          const slot0 = poolInterface.decodeFunctionResult('slot0', slot0Result.returnData);
          const liquidity = poolInterface.decodeFunctionResult('liquidity', liquidityResult.returnData)[0];
          const token0 = poolInterface.decodeFunctionResult('token0', token0Result.returnData)[0];
          const token1 = poolInterface.decodeFunctionResult('token1', token1Result.returnData)[0];
          const fee = poolInterface.decodeFunctionResult('fee', feeResult.returnData)[0];

          pools.push({
            marketAddress: poolAddresses[i],
            protocol: 'UniswapV3',
            tokens: [token0, token1],
            feeBps: fee / 100,
            sqrtPriceX96: slot0.sqrtPriceX96.toString(),
            liquidity: liquidity.toString(),
            tick: slot0.tick,
            blockNumber,
          });
        }
      }
    } catch (error: any) {
      logError('UniswapV3 extraction failed', error);
    }

    return pools;
  }

  /**
   * Extract Sushiswap pools (same as UniV2)
   */
  private async extractSushiswapPools(blockNumber: number): Promise<PoolSnapshot[]> {
    const pools: PoolSnapshot[] = [];
    const poolAddresses = Object.values(MAJOR_POOLS.sushiswap);

    try {
      const calls: any[] = [];
      for (const poolAddress of poolAddresses) {
        const poolInterface = new ethers.utils.Interface(POOL_ABIS.uniswapV2);

        calls.push(
          { target: poolAddress, allowFailure: true, callData: poolInterface.encodeFunctionData('getReserves') },
          { target: poolAddress, allowFailure: true, callData: poolInterface.encodeFunctionData('token0') },
          { target: poolAddress, allowFailure: true, callData: poolInterface.encodeFunctionData('token1') }
        );
      }

      const results = await this.multicall!.callStatic.aggregate3(calls, {
        blockTag: blockNumber,
      });

      const poolInterface = new ethers.utils.Interface(POOL_ABIS.uniswapV2);

      for (let i = 0; i < poolAddresses.length; i++) {
        const baseIdx = i * 3;
        const reservesResult = results[baseIdx];
        const token0Result = results[baseIdx + 1];
        const token1Result = results[baseIdx + 2];

        if (reservesResult.success && token0Result.success && token1Result.success) {
          const reserves = poolInterface.decodeFunctionResult('getReserves', reservesResult.returnData);
          const token0 = poolInterface.decodeFunctionResult('token0', token0Result.returnData)[0];
          const token1 = poolInterface.decodeFunctionResult('token1', token1Result.returnData)[0];

          pools.push({
            marketAddress: poolAddresses[i],
            protocol: 'Sushiswap',
            tokens: [token0, token1],
            feeBps: 30,
            reserves: {
              [token0]: reserves.reserve0.toString(),
              [token1]: reserves.reserve1.toString(),
            },
            blockNumber,
          });
        }
      }
    } catch (error: any) {
      logError('Sushiswap extraction failed', error);
    }

    return pools;
  }

  /**
   * Extract Curve pools
   */
  private async extractCurvePools(blockNumber: number): Promise<PoolSnapshot[]> {
    const pools: PoolSnapshot[] = [];
    const poolAddresses = Object.values(MAJOR_POOLS.curve);

    try {
      for (const poolAddress of poolAddresses) {
        const pool = new ethers.Contract(poolAddress, POOL_ABIS.curve, this.provider!);

        const coins: string[] = [];
        const balances: string[] = [];

        // Get coins and balances (max 4 tokens in Curve pools)
        for (let i = 0; i < 4; i++) {
          try {
            const [coin, balance] = await Promise.all([
              pool.coins(i, { blockTag: blockNumber }),
              pool.balances(i, { blockTag: blockNumber }),
            ]);
            coins.push(coin);
            balances.push(balance.toString());
          } catch {
            break; // No more coins
          }
        }

        if (coins.length >= 2) {
          const ampA = await pool.A({ blockTag: blockNumber }).catch(() => 200);

          const reserves: Record<string, string> = {};
          for (let i = 0; i < coins.length; i++) {
            reserves[coins[i]] = balances[i];
          }

          pools.push({
            marketAddress: poolAddress,
            protocol: 'Curve',
            tokens: coins,
            feeBps: 4,
            reserves,
            ampA: typeof ampA === 'number' ? ampA : ampA.toNumber(),
            blockNumber,
          });
        }
      }
    } catch (error: any) {
      logError('Curve extraction failed', error);
    }

    return pools;
  }

  /**
   * Extract Balancer V2 pools
   */
  private async extractBalancerPools(blockNumber: number): Promise<PoolSnapshot[]> {
    const pools: PoolSnapshot[] = [];
    const poolAddresses = Object.values(MAJOR_POOLS.balancer);

    try {
      const vault = new ethers.Contract(BALANCER_VAULT, BALANCER_VAULT_ABI, this.provider!);

      for (const poolAddress of poolAddresses) {
        const pool = new ethers.Contract(poolAddress, POOL_ABIS.balancer, this.provider!);

        const poolId = await pool.getPoolId({ blockTag: blockNumber });
        const poolTokens = await vault.getPoolTokens(poolId, { blockTag: blockNumber });

        const reserves: Record<string, string> = {};
        for (let i = 0; i < poolTokens.tokens.length; i++) {
          reserves[poolTokens.tokens[i]] = poolTokens.balances[i].toString();
        }

        pools.push({
          marketAddress: poolAddress,
          protocol: 'BalancerV2',
          tokens: poolTokens.tokens,
          feeBps: 20,
          reserves,
          blockNumber,
        });
      }
    } catch (error: any) {
      logError('Balancer extraction failed', error);
    }

    return pools;
  }

  /**
   * Extract pools from multiple blocks in batch
   */
  async extractMultipleBlocks(blockNumbers: number[]): Promise<BatchExtractionResult[]> {
    logInfo('Batch extracting pools from multiple blocks', { count: blockNumbers.length });

    const results = await Promise.all(
      blockNumbers.map(blockNumber => this.extractPoolsAtBlock(blockNumber))
    );

    return results;
  }

  /**
   * Clear cache
   */
  clearCache(): void {
    this.poolCache.clear();
    logDebug('Pool cache cleared');
  }

  /**
   * Get cache size
   */
  getCacheSize(): number {
    return this.poolCache.size;
  }
}
