/**
 * PoolIndexRefresher - Background service to refresh pool index every 5 minutes
 *
 * Uses incremental updates instead of full scans:
 * 1. Scans new PoolCreated events since last block
 * 2. Re-checks reserves for existing V2 pools
 * 3. Merges results into the in-memory cache
 */

import { ethers, BigNumber, Contract } from 'ethers';
import logger from '../../utils/logger';
import {
  ARBITRUM_DEX_ADDRESSES,
  MULTICALL3_ADDRESS,
  sortTokenPair,
  ARBITRUM_PRIORITY_TOKENS,
} from './types';

// ABIs
const MULTICALL3_ABI = [
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[])',
];

const UNISWAP_V2_FACTORY_ABI = [
  'function allPairsLength() view returns (uint256)',
  'function allPairs(uint256 index) view returns (address)',
];

const UNISWAP_V2_PAIR_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
];

const V3_POOL_CREATED_TOPIC = ethers.utils.id('PoolCreated(address,address,uint24,int24,address)');

export interface PoolRefreshResult {
  newPoolsFound: number;
  reservesUpdated: number;
  durationMs: number;
  lastBlock: number;
}

export interface MarketEntry {
  poolAddress: string;
  tokenIn: string;
  tokenOut: string;
  dex: string;
  fee: number;
  reserve0?: string;
  reserve1?: string;
  sqrtPriceX96?: string;
  liquidity?: string;
  tick?: number;
}

export type MarketsByToken = Record<string, MarketEntry[]>;

export class PoolIndexRefresher {
  private provider: ethers.providers.Provider;
  private networkName: string;
  private lastScannedBlock: number = 0;
  private refreshInterval: NodeJS.Timeout | null = null;
  private isRefreshing: boolean = false;

  // Callback to update adapter's cache
  private onPoolsDiscovered: (markets: MarketsByToken) => void;

  // Config
  private readonly REFRESH_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
  private readonly BLOCKS_TO_SCAN = 15000; // ~5 mins of Arbitrum blocks
  private readonly MAX_NEW_PAIRS_PER_REFRESH = 200;

  constructor(
    provider: ethers.providers.Provider,
    networkName: string,
    onPoolsDiscovered: (markets: MarketsByToken) => void
  ) {
    this.provider = provider;
    this.networkName = networkName;
    this.onPoolsDiscovered = onPoolsDiscovered;
  }

  /**
   * Start the background refresh timer
   */
  async start(): Promise<void> {
    // Get current block as starting point
    try {
      this.lastScannedBlock = await this.provider.getBlockNumber();
      logger.info('PoolIndexRefresher started', {
        network: this.networkName,
        startBlock: this.lastScannedBlock,
        refreshIntervalMs: this.REFRESH_INTERVAL_MS,
      });
    } catch (error) {
      logger.error('Failed to get initial block number', { error: String(error) });
      this.lastScannedBlock = 0;
    }

    // Start the refresh interval
    this.refreshInterval = setInterval(() => {
      this.refresh().catch(err => {
        logger.error('Pool refresh failed', { error: String(err) });
      });
    }, this.REFRESH_INTERVAL_MS);

    // Run initial refresh after 30 seconds (let server warm up)
    setTimeout(() => {
      this.refresh().catch(err => {
        logger.error('Initial pool refresh failed', { error: String(err) });
      });
    }, 30000);
  }

  /**
   * Stop the background refresh timer
   */
  stop(): void {
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = null;
      logger.info('PoolIndexRefresher stopped');
    }
  }

  /**
   * Perform incremental refresh
   */
  async refresh(): Promise<PoolRefreshResult> {
    if (this.isRefreshing) {
      logger.debug('Pool refresh already in progress, skipping');
      return { newPoolsFound: 0, reservesUpdated: 0, durationMs: 0, lastBlock: this.lastScannedBlock };
    }

    this.isRefreshing = true;
    const startTime = Date.now();
    const result: PoolRefreshResult = {
      newPoolsFound: 0,
      reservesUpdated: 0,
      durationMs: 0,
      lastBlock: this.lastScannedBlock,
    };

    try {
      const currentBlock = await this.provider.getBlockNumber();
      const fromBlock = this.lastScannedBlock > 0 ? this.lastScannedBlock + 1 : currentBlock - this.BLOCKS_TO_SCAN;

      logger.info('Starting pool index refresh', {
        fromBlock,
        toBlock: currentBlock,
        blocksToScan: currentBlock - fromBlock,
      });

      // 1. Scan for new V2 pairs from factories
      const newV2Pools = await this.scanNewV2Pairs(fromBlock, currentBlock);
      result.newPoolsFound += newV2Pools.size;

      // 2. Scan for new V3 pools from events
      const newV3Pools = await this.scanNewV3Pools(fromBlock, currentBlock);
      result.newPoolsFound += newV3Pools.length;

      // 3. Merge into markets format and notify adapter
      const markets = this.convertToMarkets([...newV2Pools.values(), ...newV3Pools]);
      if (Object.keys(markets).length > 0) {
        this.onPoolsDiscovered(markets);
        logger.info('Pool refresh found new pools', {
          newPools: result.newPoolsFound,
          tokensAffected: Object.keys(markets).length,
        });
      }

      // Update last scanned block
      this.lastScannedBlock = currentBlock;
      result.lastBlock = currentBlock;
      result.durationMs = Date.now() - startTime;

      logger.info('Pool index refresh completed', {
        ...result,
        network: this.networkName,
      });

      return result;
    } catch (error) {
      logger.error('Pool refresh error', { error: String(error) });
      throw error;
    } finally {
      this.isRefreshing = false;
    }
  }

  /**
   * Scan for newly created V2 pairs by checking factory.allPairsLength()
   */
  private async scanNewV2Pairs(
    fromBlock: number,
    toBlock: number
  ): Promise<Map<string, PoolData>> {
    const pools = new Map<string, PoolData>();
    const factories = [
      { address: ARBITRUM_DEX_ADDRESSES.sushiswap.factory, dex: 'sushiswap', fee: 30 },
      { address: ARBITRUM_DEX_ADDRESSES.camelot.factory, dex: 'camelot', fee: 30 },
    ];

    const pairInterface = new ethers.utils.Interface(UNISWAP_V2_PAIR_ABI);
    const multicall = new Contract(MULTICALL3_ADDRESS, MULTICALL3_ABI, this.provider);

    for (const factory of factories) {
      try {
        const factoryContract = new Contract(factory.address, UNISWAP_V2_FACTORY_ABI, this.provider);
        const currentLength = await factoryContract.allPairsLength();

        // We don't track previous length, so just scan last N pairs
        // This catches new pairs without needing to store state
        const startIdx = Math.max(0, currentLength.toNumber() - this.MAX_NEW_PAIRS_PER_REFRESH);
        const endIdx = currentLength.toNumber();

        if (startIdx >= endIdx) continue;

        // Get pair addresses
        const addressCalls = [];
        for (let i = startIdx; i < endIdx; i++) {
          addressCalls.push({
            target: factory.address,
            allowFailure: true,
            callData: factoryContract.interface.encodeFunctionData('allPairs', [i]),
          });
        }

        const addressResults = await multicall.aggregate3(addressCalls);
        const pairAddresses: string[] = [];

        for (const result of addressResults) {
          if (result.success) {
            try {
              const decoded = factoryContract.interface.decodeFunctionResult('allPairs', result.returnData);
              pairAddresses.push(decoded[0]);
            } catch { /* skip */ }
          }
        }

        if (pairAddresses.length === 0) continue;

        // Get pair data
        const dataCalls = [];
        for (const addr of pairAddresses) {
          dataCalls.push(
            { target: addr, allowFailure: true, callData: pairInterface.encodeFunctionData('token0') },
            { target: addr, allowFailure: true, callData: pairInterface.encodeFunctionData('token1') },
            { target: addr, allowFailure: true, callData: pairInterface.encodeFunctionData('getReserves') }
          );
        }

        const dataResults = await multicall.aggregate3(dataCalls);

        for (let j = 0; j < pairAddresses.length; j++) {
          const baseIdx = j * 3;
          if (!dataResults[baseIdx]?.success || !dataResults[baseIdx + 1]?.success || !dataResults[baseIdx + 2]?.success) {
            continue;
          }

          try {
            const token0 = pairInterface.decodeFunctionResult('token0', dataResults[baseIdx].returnData)[0];
            const token1 = pairInterface.decodeFunctionResult('token1', dataResults[baseIdx + 1].returnData)[0];
            const reserves = pairInterface.decodeFunctionResult('getReserves', dataResults[baseIdx + 2].returnData);

            const reserve0 = reserves.reserve0 as BigNumber;
            const reserve1 = reserves.reserve1 as BigNumber;

            // Skip empty pools
            if (reserve0.isZero() && reserve1.isZero()) continue;

            const [sortedToken0, sortedToken1] = sortTokenPair(token0, token1);
            const [sortedReserve0, sortedReserve1] =
              sortedToken0.toLowerCase() === token0.toLowerCase()
                ? [reserve0.toString(), reserve1.toString()]
                : [reserve1.toString(), reserve0.toString()];

            pools.set(pairAddresses[j].toLowerCase(), {
              address: ethers.utils.getAddress(pairAddresses[j]),
              token0: sortedToken0,
              token1: sortedToken1,
              dex: factory.dex,
              fee: factory.fee,
              reserve0: sortedReserve0,
              reserve1: sortedReserve1,
            });
          } catch { /* skip */ }
        }
      } catch (error) {
        logger.debug(`Failed to scan ${factory.dex} for new pairs`, { error: String(error) });
      }
    }

    return pools;
  }

  /**
   * Scan for new V3 pools via PoolCreated events
   */
  private async scanNewV3Pools(fromBlock: number, toBlock: number): Promise<PoolData[]> {
    const pools: PoolData[] = [];

    try {
      const logs = await this.provider.getLogs({
        address: ARBITRUM_DEX_ADDRESSES.uniswapv3.factory,
        topics: [V3_POOL_CREATED_TOPIC],
        fromBlock,
        toBlock,
      });

      for (const log of logs) {
        try {
          // Decode event: PoolCreated(token0, token1, fee, tickSpacing, pool)
          const token0 = '0x' + log.topics[1].slice(26);
          const token1 = '0x' + log.topics[2].slice(26);
          const fee = parseInt(log.topics[3], 16);
          const poolAddress = '0x' + log.data.slice(90, 130);

          const [sortedToken0, sortedToken1] = sortTokenPair(token0, token1);

          pools.push({
            address: ethers.utils.getAddress(poolAddress),
            token0: sortedToken0,
            token1: sortedToken1,
            dex: 'uniswapv3',
            fee,
          });
        } catch { /* skip */ }
      }

      logger.debug(`Found ${pools.length} new V3 pools from events`, {
        fromBlock,
        toBlock,
      });
    } catch (error) {
      logger.debug('Failed to scan V3 pool events', { error: String(error) });
    }

    return pools;
  }

  /**
   * Convert pool data to MarketsByToken format
   */
  private convertToMarkets(pools: PoolData[]): MarketsByToken {
    const markets: MarketsByToken = {};

    for (const pool of pools) {
      const token0Lower = pool.token0.toLowerCase();
      const token1Lower = pool.token1.toLowerCase();

      // Create market entry for token0 -> token1
      const entry0: MarketEntry = {
        poolAddress: pool.address,
        tokenIn: pool.token0,
        tokenOut: pool.token1,
        dex: pool.dex,
        fee: pool.fee,
        reserve0: pool.reserve0,
        reserve1: pool.reserve1,
        sqrtPriceX96: pool.sqrtPriceX96,
        liquidity: pool.liquidity,
        tick: pool.tick,
      };

      // Create market entry for token1 -> token0
      const entry1: MarketEntry = {
        poolAddress: pool.address,
        tokenIn: pool.token1,
        tokenOut: pool.token0,
        dex: pool.dex,
        fee: pool.fee,
        reserve0: pool.reserve1,
        reserve1: pool.reserve0,
        sqrtPriceX96: pool.sqrtPriceX96,
        liquidity: pool.liquidity,
        tick: pool.tick,
      };

      // Add to markets by token
      if (!markets[token0Lower]) markets[token0Lower] = [];
      if (!markets[token1Lower]) markets[token1Lower] = [];

      markets[token0Lower].push(entry0);
      markets[token1Lower].push(entry1);
    }

    return markets;
  }
}

interface PoolData {
  address: string;
  token0: string;
  token1: string;
  dex: string;
  fee: number;
  reserve0?: string;
  reserve1?: string;
  sqrtPriceX96?: string;
  liquidity?: string;
  tick?: number;
}
