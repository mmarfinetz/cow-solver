#!/usr/bin/env npx ts-node
/**
 * Pool Index Scanner
 *
 * Scans Arbitrum DEXes and generates a precomputed pool index JSON file.
 * Run offline (not during /solve requests) to build the pool cache.
 *
 * Usage:
 *   npx ts-node scripts/build-pool-index.ts [options]
 *
 * Options:
 *   --rpc-url <url>     Arbitrum RPC URL (default: $ARBITRUM_RPC_URL)
 *   --output <path>     Output file (default: data/arbitrum-pool-index.json)
 *   --max-pools <n>     Maximum pools to index (default: 10000)
 *   --seed-tokens-file <path>  JSON file with token addresses to seed (optional)
 *   --dry-run           Validate without writing
 *   --verbose           Enable verbose logging
 */

import { ethers, BigNumber, Contract } from 'ethers';
import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';

// Load environment variables
dotenv.config();

import {
  PoolIndex,
  PoolIndexEntry,
  SushiSwapPool,
  UniswapV3Pool,
  CamelotPool,
  BalancerPool,
  CurvePool,
  RamsesPool,
  PoolIndexStats,
  ARBITRUM_PRIORITY_TOKENS,
  ARBITRUM_DEX_ADDRESSES,
  MULTICALL3_ADDRESS,
  sortTokenPair,
} from '../src/cow/pools/types';

// ============================================================================
// ABIs
// ============================================================================

const MULTICALL3_ABI = [
  'function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[])',
];

const UNISWAP_V2_FACTORY_ABI = [
  'function allPairsLength() view returns (uint256)',
  'function allPairs(uint256 index) view returns (address)',
  'function getPair(address tokenA, address tokenB) view returns (address)',
];

const UNISWAP_V2_PAIR_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
];

const CAMELOT_PAIR_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint16 token0FeePercent, uint16 token1FeePercent)',
  'function stableSwap() view returns (bool)',
];

const UNISWAP_V3_FACTORY_ABI = [
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)',
];

const UNISWAP_V3_POOL_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
];

const V3_FEE_TIERS: Array<UniswapV3Pool['fee']> = [100, 500, 2500, 3000, 10000];

const BALANCER_VAULT_ABI = [
  'function getPoolTokens(bytes32 poolId) view returns (address[] tokens, uint256[] balances, uint256 lastChangeBlock)',
];

const BALANCER_POOL_ABI = [
  'function getPoolId() view returns (bytes32)',
  'function getSwapFeePercentage() view returns (uint256)',
  'function getNormalizedWeights() view returns (uint256[])',
];

const CURVE_FACTORY_ABI = [
  'function pool_count() view returns (uint256)',
  'function pool_list(uint256 index) view returns (address)',
];

const CURVE_POOL_ABI = [
  'function coins(uint256 i) view returns (address)',
  'function balances(uint256 i) view returns (uint256)',
  'function fee() view returns (uint256)',
  'function A() view returns (uint256)',
  'function N_COINS() view returns (uint256)',
];

const RAMSES_CL_FACTORY_ABI = [
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)',
];

const RAMSES_FEE_TIERS: Array<RamsesPool['fee']> = [5, 10, 25, 50, 100, 300, 1000];

// ============================================================================
// Configuration
// ============================================================================

interface ScannerConfig {
  rpcUrl: string;
  outputPath: string;
  maxPools: number;
  seedTokensFile?: string;
  dryRun: boolean;
  verbose: boolean;
}

function parseArgs(): ScannerConfig {
  const args = process.argv.slice(2);
  const config: ScannerConfig = {
    rpcUrl: process.env.ARBITRUM_RPC_URL || '',
    outputPath: path.join(__dirname, '../data/arbitrum-pool-index.json'),
    maxPools: 10000, // Increased for more DEXes
    seedTokensFile: undefined,
    dryRun: false,
    verbose: false,
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--rpc-url':
        config.rpcUrl = args[++i];
        break;
      case '--output':
        config.outputPath = args[++i];
        break;
      case '--max-pools':
        config.maxPools = parseInt(args[++i], 10);
        break;
      case '--seed-tokens-file':
        config.seedTokensFile = args[++i];
        break;
      case '--dry-run':
        config.dryRun = true;
        break;
      case '--verbose':
        config.verbose = true;
        break;
      case '--help':
        console.log(`
Pool Index Scanner - Build precomputed pool index for CoW Solver

Usage:
  npx ts-node scripts/build-pool-index.ts [options]

Options:
  --rpc-url <url>     Arbitrum RPC URL (default: $ARBITRUM_RPC_URL)
  --output <path>     Output file (default: data/arbitrum-pool-index.json)
  --max-pools <n>     Maximum pools to index (default: 10000)
  --seed-tokens-file <path>  JSON file with token addresses to seed (optional)
  --dry-run           Validate without writing
  --verbose           Enable verbose logging
  --help              Show this help message
`);
        process.exit(0);
    }
  }

  if (!config.rpcUrl) {
    console.error('Error: No RPC URL provided. Set ARBITRUM_RPC_URL or use --rpc-url');
    process.exit(1);
  }

  return config;
}

// ============================================================================
// Logging
// ============================================================================

let verbose = false;

function log(message: string, ...args: unknown[]): void {
  console.log(`[${new Date().toISOString()}] ${message}`, ...args);
}

function logVerbose(message: string, ...args: unknown[]): void {
  if (verbose) {
    console.log(`[${new Date().toISOString()}] [VERBOSE] ${message}`, ...args);
  }
}

function logError(message: string, ...args: unknown[]): void {
  console.error(`[${new Date().toISOString()}] [ERROR] ${message}`, ...args);
}

// ============================================================================
// Multicall Helper
// ============================================================================

interface MulticallResult {
  success: boolean;
  returnData: string;
}

async function multicall(
  provider: ethers.providers.Provider,
  calls: { target: string; callData: string }[]
): Promise<MulticallResult[]> {
  const multicall3 = new Contract(MULTICALL3_ADDRESS, MULTICALL3_ABI, provider);

  const formattedCalls = calls.map(call => ({
    target: call.target,
    allowFailure: true,
    callData: call.callData,
  }));

  try {
    const results = await multicall3.aggregate3(formattedCalls);
    return results.map((r: { success: boolean; returnData: string }) => ({
      success: r.success,
      returnData: r.returnData,
    }));
  } catch (error) {
    logError('Multicall failed:', error);
    throw error;
  }
}

// ============================================================================
// Priority Token Helpers
// ============================================================================

const PRIORITY_TOKENS_SET = new Set(
  Object.values(ARBITRUM_PRIORITY_TOKENS).map(addr => addr.toLowerCase())
);

function hasPriorityToken(token0: string, token1: string): boolean {
  return (
    PRIORITY_TOKENS_SET.has(token0.toLowerCase()) ||
    PRIORITY_TOKENS_SET.has(token1.toLowerCase())
  );
}

function isAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

function loadSeedTokens(seedTokensFile: string): string[] {
  try {
    const raw = fs.readFileSync(seedTokensFile, 'utf8');
    const parsed = JSON.parse(raw) as any;

    const tokens: string[] = [];

    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === 'string' && isAddress(item)) tokens.push(item.toLowerCase());
      }
    }

    if (parsed && typeof parsed === 'object') {
      if (parsed.prices && typeof parsed.prices === 'object') {
        for (const key of Object.keys(parsed.prices)) {
          if (isAddress(key)) tokens.push(key.toLowerCase());
        }
      }

      if (parsed.auction && typeof parsed.auction === 'object') {
        const auction = parsed.auction;
        if (auction.prices && typeof auction.prices === 'object') {
          for (const key of Object.keys(auction.prices)) {
            if (isAddress(key)) tokens.push(key.toLowerCase());
          }
        }
        if (auction.tokens && typeof auction.tokens === 'object' && !Array.isArray(auction.tokens)) {
          for (const key of Object.keys(auction.tokens)) {
            if (isAddress(key)) tokens.push(key.toLowerCase());
          }
        } else if (Array.isArray(auction.tokens)) {
          for (const item of auction.tokens) {
            if (typeof item === 'string' && isAddress(item)) tokens.push(item.toLowerCase());
          }
        }
      }

      if (Array.isArray(parsed.tokens)) {
        for (const item of parsed.tokens) {
          if (typeof item === 'string' && isAddress(item)) tokens.push(item.toLowerCase());
        }
      }
    }

    return Array.from(new Set(tokens));
  } catch (error) {
    logError(`Failed to load seed tokens file ${seedTokensFile}:`, error);
    return [];
  }
}

async function scanSeedPairsV2(
  provider: ethers.providers.Provider,
  params: {
    dex: SushiSwapPool['dex'];
    factoryAddress: string;
    feeBps: number;
    seedTokens: string[];
    baseTokens: string[];
    maxPools: number;
  }
): Promise<SushiSwapPool[]> {
  const { dex, factoryAddress, feeBps, seedTokens, baseTokens, maxPools } = params;
  const pools: SushiSwapPool[] = [];

  if (seedTokens.length === 0 || baseTokens.length === 0) return pools;

  log(`Seeding ${dex} pairs via getPair()...`, { seedTokens: seedTokens.length, baseTokens: baseTokens.length });

  const factory = new Contract(factoryAddress, UNISWAP_V2_FACTORY_ABI, provider);
  const pairInterface = new ethers.utils.Interface(UNISWAP_V2_PAIR_ABI);

  const pairAddresses = new Set<string>();
  const calls: { target: string; callData: string }[] = [];

  for (const tokenA of seedTokens) {
    for (const tokenB of baseTokens) {
      if (tokenA === tokenB) continue;
      calls.push({
        target: factoryAddress,
        callData: factory.interface.encodeFunctionData('getPair', [tokenA, tokenB]),
      });
    }
  }

  const results = await multicall(provider, calls);
  for (const result of results) {
    if (!result.success) continue;
    try {
      const decoded = factory.interface.decodeFunctionResult('getPair', result.returnData);
      const pair = (decoded[0] as string).toLowerCase();
      if (pair !== ethers.constants.AddressZero.toLowerCase()) {
        pairAddresses.add(pair);
      }
    } catch { /* skip */ }
  }

  if (pairAddresses.size === 0) {
    log(`No seed pairs found for ${dex}`);
    return pools;
  }

  const uniquePairs = Array.from(pairAddresses);
  log(`Found ${uniquePairs.length} seed pairs for ${dex}`);

  const BATCH_SIZE = 100;
  for (let i = 0; i < uniquePairs.length && pools.length < maxPools; i += BATCH_SIZE) {
    const batch = uniquePairs.slice(i, i + BATCH_SIZE);
    const dataCalls: { target: string; callData: string }[] = [];
    for (const pairAddress of batch) {
      dataCalls.push(
        { target: pairAddress, callData: pairInterface.encodeFunctionData('token0') },
        { target: pairAddress, callData: pairInterface.encodeFunctionData('token1') },
        { target: pairAddress, callData: pairInterface.encodeFunctionData('getReserves') }
      );
    }

    const dataResults = await multicall(provider, dataCalls);

    for (let j = 0; j < batch.length && pools.length < maxPools; j++) {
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

        if (reserve0.isZero() && reserve1.isZero()) continue;

        const [sortedToken0, sortedToken1] = sortTokenPair(token0, token1);
        const [sortedReserve0, sortedReserve1] =
          sortedToken0.toLowerCase() === token0.toLowerCase()
            ? [reserve0.toString(), reserve1.toString()]
            : [reserve1.toString(), reserve0.toString()];

        pools.push({
          address: ethers.utils.getAddress(batch[j]),
          token0: sortedToken0,
          token1: sortedToken1,
          dex,
          fee: feeBps,
          reserve0: sortedReserve0,
          reserve1: sortedReserve1,
          lastUpdated: new Date().toISOString(),
        });
      } catch { /* skip */ }
    }
  }

  log(`Added ${pools.length} seed pools for ${dex}`);
  return pools;
}

async function scanSeedPoolsV3(
  provider: ethers.providers.Provider,
  params: {
    dex: UniswapV3Pool['dex'];
    factoryAddress: string;
    seedTokens: string[];
    baseTokens: string[];
    feeTiers: Array<UniswapV3Pool['fee']>;
    maxPools: number;
  }
): Promise<UniswapV3Pool[]> {
  const { dex, factoryAddress, seedTokens, baseTokens, feeTiers, maxPools } = params;
  const pools: UniswapV3Pool[] = [];

  if (seedTokens.length === 0 || baseTokens.length === 0) return pools;

  log(`Seeding ${dex} pools via getPool()...`, {
    seedTokens: seedTokens.length,
    baseTokens: baseTokens.length,
    feeTiers: feeTiers.length,
  });

  const factory = new Contract(factoryAddress, UNISWAP_V3_FACTORY_ABI, provider);
  const poolInterface = new ethers.utils.Interface(UNISWAP_V3_POOL_ABI);

  const poolAddresses: Array<{ address: string; fee: UniswapV3Pool['fee'] }> = [];
  const seenPools = new Set<string>();

  const CALL_BATCH_SIZE = 600;
  let calls: { target: string; callData: string }[] = [];
  let callFees: UniswapV3Pool['fee'][] = [];

  const flushGetPoolCalls = async (): Promise<void> => {
    if (calls.length === 0) return;

    const results = await multicall(provider, calls);
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (!result?.success) continue;
      try {
        const decoded = factory.interface.decodeFunctionResult('getPool', result.returnData);
        const poolAddress = (decoded[0] as string).toLowerCase();
        if (poolAddress === ethers.constants.AddressZero.toLowerCase()) continue;
        if (seenPools.has(poolAddress)) continue;
        seenPools.add(poolAddress);
        poolAddresses.push({ address: poolAddress, fee: callFees[i] });
      } catch { /* skip */ }
    }

    calls = [];
    callFees = [];
  };

  for (const tokenA of seedTokens) {
    for (const tokenB of baseTokens) {
      if (tokenA === tokenB) continue;

      // getPool is symmetric, de-dupe reversed pairs
      const [t0, t1] = sortTokenPair(tokenA, tokenB);

      for (const fee of feeTiers) {
        calls.push({
          target: factoryAddress,
          callData: factory.interface.encodeFunctionData('getPool', [t0, t1, fee]),
        });
        callFees.push(fee);

        if (calls.length >= CALL_BATCH_SIZE) {
          await flushGetPoolCalls();
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
    }
  }

  await flushGetPoolCalls();

  if (poolAddresses.length === 0) {
    log(`No seed pools found for ${dex}`);
    return pools;
  }

  log(`Found ${poolAddresses.length} seed pools for ${dex}`);

  const BATCH_SIZE = 100;
  for (let i = 0; i < poolAddresses.length && pools.length < maxPools; i += BATCH_SIZE) {
    const batch = poolAddresses.slice(i, i + BATCH_SIZE);
    const dataCalls: { target: string; callData: string }[] = [];
    for (const { address } of batch) {
      dataCalls.push(
        { target: address, callData: poolInterface.encodeFunctionData('token0') },
        { target: address, callData: poolInterface.encodeFunctionData('token1') },
        { target: address, callData: poolInterface.encodeFunctionData('liquidity') },
        { target: address, callData: poolInterface.encodeFunctionData('slot0') }
      );
    }

    const dataResults = await multicall(provider, dataCalls);
    for (let j = 0; j < batch.length && pools.length < maxPools; j++) {
      const baseIdx = j * 4;
      const token0Result = dataResults[baseIdx];
      const token1Result = dataResults[baseIdx + 1];
      const liquidityResult = dataResults[baseIdx + 2];
      const slot0Result = dataResults[baseIdx + 3];

      if (
        !token0Result?.success ||
        !token1Result?.success ||
        !liquidityResult?.success ||
        !slot0Result?.success
      ) {
        continue;
      }

      try {
        const token0 = poolInterface.decodeFunctionResult('token0', token0Result.returnData)[0];
        const token1 = poolInterface.decodeFunctionResult('token1', token1Result.returnData)[0];
        const liquidity = poolInterface.decodeFunctionResult('liquidity', liquidityResult.returnData)[0] as BigNumber;
        const slot0 = poolInterface.decodeFunctionResult('slot0', slot0Result.returnData);

        if (liquidity.isZero() || liquidity.lt(1000)) continue;

        const [sortedToken0, sortedToken1] = sortTokenPair(token0, token1);

        pools.push({
          address: ethers.utils.getAddress(batch[j].address),
          token0: sortedToken0,
          token1: sortedToken1,
          dex,
          fee: batch[j].fee,
          sqrtPriceX96: slot0.sqrtPriceX96.toString(),
          liquidity: liquidity.toString(),
          tick: slot0.tick,
          lastUpdated: new Date().toISOString(),
        });
      } catch { /* skip */ }
    }

    await new Promise(resolve => setTimeout(resolve, 100));
  }

  log(`Seeded ${pools.length} valid ${dex} pools`);
  return pools;
}

// ============================================================================
// SushiSwap V2 Scanner
// ============================================================================

async function scanSushiSwapV2(
  provider: ethers.providers.Provider,
  maxPools: number
): Promise<SushiSwapPool[]> {
  log('Scanning SushiSwap V2...');
  const pools: SushiSwapPool[] = [];

  const factory = new Contract(
    ARBITRUM_DEX_ADDRESSES.sushiswap.factory,
    UNISWAP_V2_FACTORY_ABI,
    provider
  );

  const pairInterface = new ethers.utils.Interface(UNISWAP_V2_PAIR_ABI);

  // Get total pairs
  const totalPairs = await factory.allPairsLength();
  log(`Found ${totalPairs.toString()} SushiSwap pairs`);

  // Batch size for multicall
  const BATCH_SIZE = 100;
  const totalPairsNum = totalPairs.toNumber();
  const maxToScan = Math.min(totalPairsNum, maxPools * 4); // Scan more, filter later
  const headCount = maxToScan === totalPairsNum ? totalPairsNum : Math.floor(maxToScan / 2);
  const tailStart = maxToScan === totalPairsNum
    ? 0
    : Math.max(0, totalPairsNum - (maxToScan - headCount));
  const ranges = maxToScan === totalPairsNum
    ? [{ start: 0, end: totalPairsNum }]
    : [{ start: 0, end: headCount }, { start: tailStart, end: totalPairsNum }];

  for (const range of ranges) {
    for (let i = range.start; i < range.end && pools.length < maxPools; i += BATCH_SIZE) {
      const batchEnd = Math.min(i + BATCH_SIZE, range.end);
      logVerbose(`Scanning SushiSwap pairs ${i} to ${batchEnd}...`);

      // First, get pair addresses
      const addressCalls: { target: string; callData: string }[] = [];
      for (let j = i; j < batchEnd; j++) {
        addressCalls.push({
          target: ARBITRUM_DEX_ADDRESSES.sushiswap.factory,
          callData: factory.interface.encodeFunctionData('allPairs', [j]),
        });
      }

    const addressResults = await multicall(provider, addressCalls);
    const pairAddresses: string[] = [];

    for (const result of addressResults) {
      if (result.success) {
        const decoded = factory.interface.decodeFunctionResult('allPairs', result.returnData);
        pairAddresses.push(decoded[0]);
      }
    }

    if (pairAddresses.length === 0) continue;

    // Now get token0, token1, and reserves for each pair
    const dataCalls: { target: string; callData: string }[] = [];
    for (const pairAddress of pairAddresses) {
      dataCalls.push(
        { target: pairAddress, callData: pairInterface.encodeFunctionData('token0') },
        { target: pairAddress, callData: pairInterface.encodeFunctionData('token1') },
        { target: pairAddress, callData: pairInterface.encodeFunctionData('getReserves') }
      );
    }

    const dataResults = await multicall(provider, dataCalls);

    for (let j = 0; j < pairAddresses.length && pools.length < maxPools; j++) {
      const baseIdx = j * 3;
      const token0Result = dataResults[baseIdx];
      const token1Result = dataResults[baseIdx + 1];
      const reservesResult = dataResults[baseIdx + 2];

      if (!token0Result.success || !token1Result.success || !reservesResult.success) {
        continue;
      }

      try {
        const token0 = pairInterface.decodeFunctionResult('token0', token0Result.returnData)[0];
        const token1 = pairInterface.decodeFunctionResult('token1', token1Result.returnData)[0];
        const reserves = pairInterface.decodeFunctionResult('getReserves', reservesResult.returnData);

        const reserve0 = reserves.reserve0 as BigNumber;
        const reserve1 = reserves.reserve1 as BigNumber;

        // Filter: only pools with meaningful liquidity or priority tokens
        if (reserve0.isZero() && reserve1.isZero()) continue;
        if (!hasPriorityToken(token0, token1) && reserve0.lt(ethers.utils.parseEther('0.1'))) {
          continue;
        }

        const [sortedToken0, sortedToken1] = sortTokenPair(token0, token1);
        const [sortedReserve0, sortedReserve1] =
          sortedToken0.toLowerCase() === token0.toLowerCase()
            ? [reserve0.toString(), reserve1.toString()]
            : [reserve1.toString(), reserve0.toString()];

        pools.push({
          address: ethers.utils.getAddress(pairAddresses[j]),
          token0: sortedToken0,
          token1: sortedToken1,
          dex: 'sushiswap',
          fee: 30,
          reserve0: sortedReserve0,
          reserve1: sortedReserve1,
          lastUpdated: new Date().toISOString(),
        });
      } catch (error) {
        logVerbose(`Failed to decode pair ${pairAddresses[j]}: ${error}`);
      }
    }

      // Rate limiting
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  log(`Found ${pools.length} valid SushiSwap pools`);
  return pools;
}

// ============================================================================
// Camelot V2 Scanner
// ============================================================================

async function scanCamelotV2(
  provider: ethers.providers.Provider,
  maxPools: number
): Promise<CamelotPool[]> {
  log('Scanning Camelot V2...');
  const pools: CamelotPool[] = [];

  const factory = new Contract(
    ARBITRUM_DEX_ADDRESSES.camelot.factory,
    UNISWAP_V2_FACTORY_ABI,
    provider
  );

  const pairInterface = new ethers.utils.Interface(CAMELOT_PAIR_ABI);

  // Get total pairs
  const totalPairs = await factory.allPairsLength();
  log(`Found ${totalPairs.toString()} Camelot pairs`);

  const BATCH_SIZE = 100;
  const totalPairsNum = totalPairs.toNumber();
  const maxToScan = Math.min(totalPairsNum, maxPools * 4);
  const headCount = maxToScan === totalPairsNum ? totalPairsNum : Math.floor(maxToScan / 2);
  const tailStart = maxToScan === totalPairsNum
    ? 0
    : Math.max(0, totalPairsNum - (maxToScan - headCount));
  const ranges = maxToScan === totalPairsNum
    ? [{ start: 0, end: totalPairsNum }]
    : [{ start: 0, end: headCount }, { start: tailStart, end: totalPairsNum }];

  for (const range of ranges) {
    for (let i = range.start; i < range.end && pools.length < maxPools; i += BATCH_SIZE) {
      const batchEnd = Math.min(i + BATCH_SIZE, range.end);
      logVerbose(`Scanning Camelot pairs ${i} to ${batchEnd}...`);

    // Get pair addresses
    const addressCalls: { target: string; callData: string }[] = [];
    for (let j = i; j < batchEnd; j++) {
      addressCalls.push({
        target: ARBITRUM_DEX_ADDRESSES.camelot.factory,
        callData: factory.interface.encodeFunctionData('allPairs', [j]),
      });
    }

    const addressResults = await multicall(provider, addressCalls);
    const pairAddresses: string[] = [];

    for (const result of addressResults) {
      if (result.success) {
        const decoded = factory.interface.decodeFunctionResult('allPairs', result.returnData);
        pairAddresses.push(decoded[0]);
      }
    }

    if (pairAddresses.length === 0) continue;

    // Get pair data
    const dataCalls: { target: string; callData: string }[] = [];
    for (const pairAddress of pairAddresses) {
      dataCalls.push(
        { target: pairAddress, callData: pairInterface.encodeFunctionData('token0') },
        { target: pairAddress, callData: pairInterface.encodeFunctionData('token1') },
        { target: pairAddress, callData: pairInterface.encodeFunctionData('getReserves') }
      );
    }

    const dataResults = await multicall(provider, dataCalls);

    for (let j = 0; j < pairAddresses.length && pools.length < maxPools; j++) {
      const baseIdx = j * 3;
      const token0Result = dataResults[baseIdx];
      const token1Result = dataResults[baseIdx + 1];
      const reservesResult = dataResults[baseIdx + 2];

      if (!token0Result.success || !token1Result.success || !reservesResult.success) {
        continue;
      }

      try {
        const token0 = pairInterface.decodeFunctionResult('token0', token0Result.returnData)[0];
        const token1 = pairInterface.decodeFunctionResult('token1', token1Result.returnData)[0];
        const reserves = pairInterface.decodeFunctionResult('getReserves', reservesResult.returnData);

        const reserve0 = reserves.reserve0 as BigNumber;
        const reserve1 = reserves.reserve1 as BigNumber;
        // Camelot has per-token fees, we take the average
        const fee0 = (reserves.token0FeePercent as number) || 30;
        const fee1 = (reserves.token1FeePercent as number) || 30;
        const avgFee = Math.round((fee0 + fee1) / 2);

        if (reserve0.isZero() && reserve1.isZero()) continue;
        if (!hasPriorityToken(token0, token1) && reserve0.lt(ethers.utils.parseEther('0.1'))) {
          continue;
        }

        const [sortedToken0, sortedToken1] = sortTokenPair(token0, token1);
        const [sortedReserve0, sortedReserve1] =
          sortedToken0.toLowerCase() === token0.toLowerCase()
            ? [reserve0.toString(), reserve1.toString()]
            : [reserve1.toString(), reserve0.toString()];

        pools.push({
          address: ethers.utils.getAddress(pairAddresses[j]),
          token0: sortedToken0,
          token1: sortedToken1,
          dex: 'camelot',
          fee: avgFee,
          reserve0: sortedReserve0,
          reserve1: sortedReserve1,
          lastUpdated: new Date().toISOString(),
        });
      } catch (error) {
        logVerbose(`Failed to decode Camelot pair ${pairAddresses[j]}: ${error}`);
      }
    }

      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  log(`Found ${pools.length} valid Camelot pools`);
  return pools;
}

// ============================================================================
// Uniswap V3 Scanner (Event-based discovery)
// ============================================================================

const V3_POOL_CREATED_TOPIC = ethers.utils.id('PoolCreated(address,address,uint24,int24,address)');

async function scanUniswapV3(
  provider: ethers.providers.Provider,
  maxPools: number
): Promise<UniswapV3Pool[]> {
  log('Scanning Uniswap V3 via PoolCreated events...');
  const pools: UniswapV3Pool[] = [];
  const seenAddresses = new Set<string>();

  const poolInterface = new ethers.utils.Interface(UNISWAP_V3_POOL_ABI);

  // Get current block for range
  const currentBlock = await provider.getBlockNumber();
  // Arbitrum launched around block 0, but V3 deployed later
  // Scan last 50M blocks (roughly all of Arbitrum's history)
  const startBlock = Math.max(0, currentBlock - 50000000);
  const BLOCK_CHUNK = 100000; // Query 100k blocks at a time

  log(`Scanning blocks ${startBlock} to ${currentBlock} for PoolCreated events...`);

  // First, get all pool addresses from events
  const poolAddresses: { address: string; fee: number }[] = [];

  for (let fromBlock = startBlock; fromBlock < currentBlock && poolAddresses.length < maxPools * 2; fromBlock += BLOCK_CHUNK) {
    const toBlock = Math.min(fromBlock + BLOCK_CHUNK - 1, currentBlock);
    logVerbose(`Scanning V3 events: blocks ${fromBlock} to ${toBlock}...`);

    try {
      const logs = await provider.getLogs({
        address: ARBITRUM_DEX_ADDRESSES.uniswapv3.factory,
        topics: [V3_POOL_CREATED_TOPIC],
        fromBlock,
        toBlock,
      });

      for (const log of logs) {
        // Decode PoolCreated event
        // event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)
        // Data layout: tickSpacing (32 bytes) + pool address (32 bytes, left-padded with zeros)
        // log.data = "0x" + <64 chars tickSpacing> + <64 chars pool address>
        // Pool address (20 bytes) is in last 40 chars of the second word: log.data[90:130]
        const poolAddress = '0x' + log.data.slice(90, 130);
        const fee = parseInt(log.topics[3], 16);

        if (!seenAddresses.has(poolAddress.toLowerCase())) {
          seenAddresses.add(poolAddress.toLowerCase());
          poolAddresses.push({ address: poolAddress, fee });
        }
      }
    } catch (error) {
      logVerbose(`Event query failed for blocks ${fromBlock}-${toBlock}: ${error}`);
    }

    await new Promise(resolve => setTimeout(resolve, 50));
  }

  log(`Found ${poolAddresses.length} V3 pool addresses from events`);

  // Now batch fetch pool data
  const BATCH_SIZE = 100;

  for (let i = 0; i < poolAddresses.length && pools.length < maxPools; i += BATCH_SIZE) {
    const batch = poolAddresses.slice(i, i + BATCH_SIZE);
    logVerbose(`Fetching V3 pool data: batch ${Math.floor(i / BATCH_SIZE) + 1}...`);

    const dataCalls: { target: string; callData: string }[] = [];
    for (const { address } of batch) {
      dataCalls.push(
        { target: address, callData: poolInterface.encodeFunctionData('token0') },
        { target: address, callData: poolInterface.encodeFunctionData('token1') },
        { target: address, callData: poolInterface.encodeFunctionData('liquidity') },
        { target: address, callData: poolInterface.encodeFunctionData('slot0') }
      );
    }

    const dataResults = await multicall(provider, dataCalls);

    for (let j = 0; j < batch.length && pools.length < maxPools; j++) {
      const baseIdx = j * 4;
      const token0Result = dataResults[baseIdx];
      const token1Result = dataResults[baseIdx + 1];
      const liquidityResult = dataResults[baseIdx + 2];
      const slot0Result = dataResults[baseIdx + 3];

      if (
        !token0Result.success ||
        !token1Result.success ||
        !liquidityResult.success ||
        !slot0Result.success
      ) {
        continue;
      }

      try {
        const token0 = poolInterface.decodeFunctionResult('token0', token0Result.returnData)[0];
        const token1 = poolInterface.decodeFunctionResult('token1', token1Result.returnData)[0];
        const liquidity = poolInterface.decodeFunctionResult(
          'liquidity',
          liquidityResult.returnData
        )[0] as BigNumber;
        const slot0 = poolInterface.decodeFunctionResult('slot0', slot0Result.returnData);

        const sqrtPriceX96 = slot0.sqrtPriceX96 as BigNumber;
        const tick = slot0.tick as number;

        // Filter pools with no liquidity
        if (liquidity.isZero()) continue;

        // Filter pools with very low liquidity (< 1000 in raw units is dust)
        if (liquidity.lt(1000)) continue;

        const [sortedToken0, sortedToken1] = sortTokenPair(token0, token1);
        const fee = batch[j].fee as 100 | 500 | 2500 | 3000 | 10000;

        pools.push({
          address: ethers.utils.getAddress(batch[j].address),
          token0: sortedToken0,
          token1: sortedToken1,
          dex: 'uniswapv3',
          fee,
          sqrtPriceX96: sqrtPriceX96.toString(),
          liquidity: liquidity.toString(),
          tick,
          lastUpdated: new Date().toISOString(),
        });
      } catch (error) {
        logVerbose(`Failed to decode V3 pool ${batch[j].address}: ${error}`);
      }
    }

    await new Promise(resolve => setTimeout(resolve, 100));
  }

  log(`Found ${pools.length} valid Uniswap V3 pools with liquidity`);
  return pools;
}

// ============================================================================
// Balancer V2 Scanner
// ============================================================================

// Known Balancer V2 pools on Arbitrum (pool IDs)
const KNOWN_BALANCER_POOLS = [
  // wstETH/WETH
  '0x36bf227d6bac96e2ab1ebb5492ecec69c691943f000200000000000000000316',
  // WETH/USDC
  '0x64541216bafffeec8ea535bb71fbc927831d0595000100000000000000000002',
  // WETH/ARB
  '0xc6eee8cb7643ec2f05f46d569e9ec8ef8b41b389000200000000000000000475',
  // DAI/USDC/USDT
  '0x1533a3278f3f9141d5f820a184ea4b017fce2382000000000000000000000016',
  // More pools can be added
];

async function scanBalancerV2(
  provider: ethers.providers.Provider,
  maxPools: number
): Promise<BalancerPool[]> {
  log('Scanning Balancer V2...');
  const pools: BalancerPool[] = [];

  const vault = new Contract(ARBITRUM_DEX_ADDRESSES.balancer.vault, BALANCER_VAULT_ABI, provider);
  const poolAbiInterface = new ethers.utils.Interface(BALANCER_POOL_ABI);

  for (const poolId of KNOWN_BALANCER_POOLS) {
    if (pools.length >= maxPools) break;

    try {
      // Get pool tokens and balances from vault
      const [tokens, balances] = await vault.getPoolTokens(poolId);

      // Extract pool address from poolId (first 20 bytes)
      const poolAddress = '0x' + poolId.slice(2, 42);

      // Get pool-specific data
      const poolContract = new Contract(poolAddress, BALANCER_POOL_ABI, provider);

      let swapFee: BigNumber;
      let weights: string[] | undefined;
      let poolType: 'weighted' | 'stable' | 'composableStable' = 'weighted';

      try {
        swapFee = await poolContract.getSwapFeePercentage();
      } catch {
        swapFee = BigNumber.from('1000000000000000'); // Default 0.1%
      }

      try {
        const rawWeights = await poolContract.getNormalizedWeights();
        weights = rawWeights.map((w: BigNumber) => w.toString());
      } catch {
        // Stable pool - no weights
        poolType = 'stable';
        weights = undefined;
      }

      // Convert swap fee from 1e18 to basis points
      const swapFeeBps = swapFee.div(BigNumber.from('100000000000000')).toNumber();

      // Sort tokens for consistent ordering
      const tokenBalances: { token: string; balance: BigNumber; weight?: string }[] = [];
      for (let i = 0; i < tokens.length; i++) {
        tokenBalances.push({
          token: tokens[i].toLowerCase(),
          balance: balances[i],
          weight: weights?.[i],
        });
      }

      // For 2-token pools, use sortTokenPair; for multi-token, sort by address
      tokenBalances.sort((a, b) => a.token.localeCompare(b.token));

      const sortedTokens = tokenBalances.map(tb => tb.token);
      const sortedBalances = tokenBalances.map(tb => tb.balance.toString());
      const sortedWeights = weights ? tokenBalances.map(tb => tb.weight!) : undefined;

      // Use first two tokens for token0/token1
      pools.push({
        address: ethers.utils.getAddress(poolAddress),
        token0: sortedTokens[0],
        token1: sortedTokens[1],
        dex: 'balancer',
        poolId,
        poolType,
        tokens: sortedTokens,
        balances: sortedBalances,
        weights: sortedWeights,
        swapFee: swapFeeBps,
        lastUpdated: new Date().toISOString(),
      });

      logVerbose(`Added Balancer pool ${poolAddress} with ${tokens.length} tokens`);
    } catch (error) {
      logVerbose(`Failed to scan Balancer pool ${poolId}: ${error}`);
    }
  }

  log(`Found ${pools.length} valid Balancer pools`);
  return pools;
}

// ============================================================================
// Trader Joe V1 Scanner (V2-style AMM)
// ============================================================================

async function scanTraderJoeV1(
  provider: ethers.providers.Provider,
  maxPools: number
): Promise<SushiSwapPool[]> {
  log('Scanning Trader Joe V1...');
  const pools: SushiSwapPool[] = [];

  const factory = new Contract(
    ARBITRUM_DEX_ADDRESSES.traderjoe.legacyFactory,
    UNISWAP_V2_FACTORY_ABI,
    provider
  );

  const pairInterface = new ethers.utils.Interface(UNISWAP_V2_PAIR_ABI);

  // Get total pairs
  let totalPairs: BigNumber;
  try {
    totalPairs = await factory.allPairsLength();
  } catch {
    log('Trader Joe V1 factory not found or incompatible');
    return pools;
  }

  log(`Found ${totalPairs.toString()} Trader Joe V1 pairs`);

  const BATCH_SIZE = 100;
  const totalPairsNum = totalPairs.toNumber();
  const maxToScan = Math.min(totalPairsNum, maxPools * 4);
  const headCount = maxToScan === totalPairsNum ? totalPairsNum : Math.floor(maxToScan / 2);
  const tailStart = maxToScan === totalPairsNum
    ? 0
    : Math.max(0, totalPairsNum - (maxToScan - headCount));
  const ranges = maxToScan === totalPairsNum
    ? [{ start: 0, end: totalPairsNum }]
    : [{ start: 0, end: headCount }, { start: tailStart, end: totalPairsNum }];

  for (const range of ranges) {
    for (let i = range.start; i < range.end && pools.length < maxPools; i += BATCH_SIZE) {
      const batchEnd = Math.min(i + BATCH_SIZE, range.end);
      logVerbose(`Scanning Trader Joe V1 pairs ${i} to ${batchEnd}...`);

    const addressCalls: { target: string; callData: string }[] = [];
    for (let j = i; j < batchEnd; j++) {
      addressCalls.push({
        target: ARBITRUM_DEX_ADDRESSES.traderjoe.legacyFactory,
        callData: factory.interface.encodeFunctionData('allPairs', [j]),
      });
    }

    const addressResults = await multicall(provider, addressCalls);
    const pairAddresses: string[] = [];

    for (const result of addressResults) {
      if (result.success) {
        try {
          const decoded = factory.interface.decodeFunctionResult('allPairs', result.returnData);
          pairAddresses.push(decoded[0]);
        } catch { /* skip */ }
      }
    }

    if (pairAddresses.length === 0) continue;

    const dataCalls: { target: string; callData: string }[] = [];
    for (const pairAddress of pairAddresses) {
      dataCalls.push(
        { target: pairAddress, callData: pairInterface.encodeFunctionData('token0') },
        { target: pairAddress, callData: pairInterface.encodeFunctionData('token1') },
        { target: pairAddress, callData: pairInterface.encodeFunctionData('getReserves') }
      );
    }

    const dataResults = await multicall(provider, dataCalls);

    for (let j = 0; j < pairAddresses.length && pools.length < maxPools; j++) {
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

        if (reserve0.isZero() && reserve1.isZero()) continue;
        if (!hasPriorityToken(token0, token1) && reserve0.lt(ethers.utils.parseEther('0.1'))) continue;

        const [sortedToken0, sortedToken1] = sortTokenPair(token0, token1);
        const [sortedReserve0, sortedReserve1] =
          sortedToken0.toLowerCase() === token0.toLowerCase()
            ? [reserve0.toString(), reserve1.toString()]
            : [reserve1.toString(), reserve0.toString()];

        pools.push({
          address: ethers.utils.getAddress(pairAddresses[j]),
          token0: sortedToken0,
          token1: sortedToken1,
          dex: 'traderjoev1',
          fee: 30,
          reserve0: sortedReserve0,
          reserve1: sortedReserve1,
          lastUpdated: new Date().toISOString(),
        });
      } catch { /* skip */ }
    }

      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  log(`Found ${pools.length} valid Trader Joe V1 pools`);
  return pools;
}

// ============================================================================
// PancakeSwap V2 Scanner
// ============================================================================

async function scanPancakeSwapV2(
  provider: ethers.providers.Provider,
  maxPools: number
): Promise<SushiSwapPool[]> {
  log('Scanning PancakeSwap V2...');
  const pools: SushiSwapPool[] = [];

  const factory = new Contract(
    ARBITRUM_DEX_ADDRESSES.pancakeswap.v2Factory,
    UNISWAP_V2_FACTORY_ABI,
    provider
  );

  const pairInterface = new ethers.utils.Interface(UNISWAP_V2_PAIR_ABI);

  let totalPairs: BigNumber;
  try {
    totalPairs = await factory.allPairsLength();
  } catch {
    log('PancakeSwap V2 factory not found or incompatible');
    return pools;
  }

  log(`Found ${totalPairs.toString()} PancakeSwap V2 pairs`);

  const BATCH_SIZE = 100;
  const totalPairsNum = totalPairs.toNumber();
  const maxToScan = Math.min(totalPairsNum, maxPools * 4);
  const headCount = maxToScan === totalPairsNum ? totalPairsNum : Math.floor(maxToScan / 2);
  const tailStart = maxToScan === totalPairsNum
    ? 0
    : Math.max(0, totalPairsNum - (maxToScan - headCount));
  const ranges = maxToScan === totalPairsNum
    ? [{ start: 0, end: totalPairsNum }]
    : [{ start: 0, end: headCount }, { start: tailStart, end: totalPairsNum }];

  for (const range of ranges) {
    for (let i = range.start; i < range.end && pools.length < maxPools; i += BATCH_SIZE) {
      const batchEnd = Math.min(i + BATCH_SIZE, range.end);
      logVerbose(`Scanning PancakeSwap V2 pairs ${i} to ${batchEnd}...`);

    const addressCalls: { target: string; callData: string }[] = [];
    for (let j = i; j < batchEnd; j++) {
      addressCalls.push({
        target: ARBITRUM_DEX_ADDRESSES.pancakeswap.v2Factory,
        callData: factory.interface.encodeFunctionData('allPairs', [j]),
      });
    }

    const addressResults = await multicall(provider, addressCalls);
    const pairAddresses: string[] = [];

    for (const result of addressResults) {
      if (result.success) {
        try {
          const decoded = factory.interface.decodeFunctionResult('allPairs', result.returnData);
          pairAddresses.push(decoded[0]);
        } catch { /* skip */ }
      }
    }

    if (pairAddresses.length === 0) continue;

    const dataCalls: { target: string; callData: string }[] = [];
    for (const pairAddress of pairAddresses) {
      dataCalls.push(
        { target: pairAddress, callData: pairInterface.encodeFunctionData('token0') },
        { target: pairAddress, callData: pairInterface.encodeFunctionData('token1') },
        { target: pairAddress, callData: pairInterface.encodeFunctionData('getReserves') }
      );
    }

    const dataResults = await multicall(provider, dataCalls);

    for (let j = 0; j < pairAddresses.length && pools.length < maxPools; j++) {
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

        if (reserve0.isZero() && reserve1.isZero()) continue;
        if (!hasPriorityToken(token0, token1) && reserve0.lt(ethers.utils.parseEther('0.1'))) continue;

        const [sortedToken0, sortedToken1] = sortTokenPair(token0, token1);
        const [sortedReserve0, sortedReserve1] =
          sortedToken0.toLowerCase() === token0.toLowerCase()
            ? [reserve0.toString(), reserve1.toString()]
            : [reserve1.toString(), reserve0.toString()];

        pools.push({
          address: ethers.utils.getAddress(pairAddresses[j]),
          token0: sortedToken0,
          token1: sortedToken1,
          dex: 'pancakeswapv2',
          fee: 25, // PancakeSwap uses 0.25% fee
          reserve0: sortedReserve0,
          reserve1: sortedReserve1,
          lastUpdated: new Date().toISOString(),
        });
      } catch { /* skip */ }
    }

      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  log(`Found ${pools.length} valid PancakeSwap V2 pools`);
  return pools;
}

// ============================================================================
// PancakeSwap V3 Scanner (event-based like Uniswap V3)
// ============================================================================

async function scanPancakeSwapV3(
  provider: ethers.providers.Provider,
  maxPools: number
): Promise<UniswapV3Pool[]> {
  log('Scanning PancakeSwap V3 via PoolCreated events...');
  const pools: UniswapV3Pool[] = [];
  const seenAddresses = new Set<string>();

  const poolInterface = new ethers.utils.Interface(UNISWAP_V3_POOL_ABI);

  const currentBlock = await provider.getBlockNumber();
  const startBlock = Math.max(0, currentBlock - 50000000);
  const BLOCK_CHUNK = 100000;

  const poolAddresses: { address: string; fee: number }[] = [];

  for (let fromBlock = startBlock; fromBlock < currentBlock && poolAddresses.length < maxPools * 2; fromBlock += BLOCK_CHUNK) {
    const toBlock = Math.min(fromBlock + BLOCK_CHUNK - 1, currentBlock);

    try {
      const logs = await provider.getLogs({
        address: ARBITRUM_DEX_ADDRESSES.pancakeswap.v3Factory,
        topics: [V3_POOL_CREATED_TOPIC],
        fromBlock,
        toBlock,
      });

      for (const log of logs) {
        // PoolCreated event stores tickSpacing + pool address in data, pool is the last 20 bytes
        const poolAddress = '0x' + log.data.slice(90, 130);
        const fee = parseInt(log.topics[3], 16);

        if (!seenAddresses.has(poolAddress.toLowerCase())) {
          seenAddresses.add(poolAddress.toLowerCase());
          poolAddresses.push({ address: poolAddress, fee });
        }
      }
    } catch (error) {
      logVerbose(`PCS V3 event query failed for blocks ${fromBlock}-${toBlock}: ${error}`);
    }

    await new Promise(resolve => setTimeout(resolve, 50));
  }

  log(`Found ${poolAddresses.length} PancakeSwap V3 pool addresses from events`);

  const BATCH_SIZE = 100;

  for (let i = 0; i < poolAddresses.length && pools.length < maxPools; i += BATCH_SIZE) {
    const batch = poolAddresses.slice(i, i + BATCH_SIZE);

    const dataCalls: { target: string; callData: string }[] = [];
    for (const { address } of batch) {
      dataCalls.push(
        { target: address, callData: poolInterface.encodeFunctionData('token0') },
        { target: address, callData: poolInterface.encodeFunctionData('token1') },
        { target: address, callData: poolInterface.encodeFunctionData('liquidity') },
        { target: address, callData: poolInterface.encodeFunctionData('slot0') }
      );
    }

    const dataResults = await multicall(provider, dataCalls);

    for (let j = 0; j < batch.length && pools.length < maxPools; j++) {
      const baseIdx = j * 4;
      if (!dataResults[baseIdx]?.success || !dataResults[baseIdx + 1]?.success ||
          !dataResults[baseIdx + 2]?.success || !dataResults[baseIdx + 3]?.success) {
        continue;
      }

      try {
        const token0 = poolInterface.decodeFunctionResult('token0', dataResults[baseIdx].returnData)[0];
        const token1 = poolInterface.decodeFunctionResult('token1', dataResults[baseIdx + 1].returnData)[0];
        const liquidity = poolInterface.decodeFunctionResult('liquidity', dataResults[baseIdx + 2].returnData)[0] as BigNumber;
        const slot0 = poolInterface.decodeFunctionResult('slot0', dataResults[baseIdx + 3].returnData);

        if (liquidity.isZero() || liquidity.lt(1000)) continue;

        const [sortedToken0, sortedToken1] = sortTokenPair(token0, token1);

        pools.push({
          address: ethers.utils.getAddress(batch[j].address),
          token0: sortedToken0,
          token1: sortedToken1,
          dex: 'pancakeswapv3',
          fee: batch[j].fee as 100 | 500 | 2500 | 3000 | 10000,
          sqrtPriceX96: slot0.sqrtPriceX96.toString(),
          liquidity: liquidity.toString(),
          tick: slot0.tick,
          lastUpdated: new Date().toISOString(),
        });
      } catch { /* skip */ }
    }

    await new Promise(resolve => setTimeout(resolve, 100));
  }

  log(`Found ${pools.length} valid PancakeSwap V3 pools`);
  return pools;
}

// ============================================================================
// Zyberswap V2 Scanner
// ============================================================================

async function scanZyberswapV2(
  provider: ethers.providers.Provider,
  maxPools: number
): Promise<SushiSwapPool[]> {
  log('Scanning Zyberswap V2...');
  const pools: SushiSwapPool[] = [];

  const factory = new Contract(
    ARBITRUM_DEX_ADDRESSES.zyberswapv2.factory,
    UNISWAP_V2_FACTORY_ABI,
    provider
  );

  const pairInterface = new ethers.utils.Interface(UNISWAP_V2_PAIR_ABI);

  // Get total pairs
  let totalPairs: BigNumber;
  try {
    totalPairs = await factory.allPairsLength();
  } catch {
    log('Zyberswap V2 factory not found or incompatible');
    return pools;
  }

  log(`Found ${totalPairs.toString()} Zyberswap V2 pairs`);

  const BATCH_SIZE = 100;
  const totalPairsNum = totalPairs.toNumber();
  const maxToScan = Math.min(totalPairsNum, maxPools * 4);
  const headCount = maxToScan === totalPairsNum ? totalPairsNum : Math.floor(maxToScan / 2);
  const tailStart = maxToScan === totalPairsNum
    ? 0
    : Math.max(0, totalPairsNum - (maxToScan - headCount));
  const ranges = maxToScan === totalPairsNum
    ? [{ start: 0, end: totalPairsNum }]
    : [{ start: 0, end: headCount }, { start: tailStart, end: totalPairsNum }];

  for (const range of ranges) {
    for (let i = range.start; i < range.end && pools.length < maxPools; i += BATCH_SIZE) {
      const batchEnd = Math.min(i + BATCH_SIZE, range.end);
      logVerbose(`Scanning Zyberswap V2 pairs ${i} to ${batchEnd}...`);

      const addressCalls: { target: string; callData: string }[] = [];
      for (let j = i; j < batchEnd; j++) {
        addressCalls.push({
          target: ARBITRUM_DEX_ADDRESSES.zyberswapv2.factory,
          callData: factory.interface.encodeFunctionData('allPairs', [j]),
        });
      }

      const addressResults = await multicall(provider, addressCalls);
      const pairAddresses: string[] = [];

      for (const result of addressResults) {
        if (result.success) {
          try {
            const decoded = factory.interface.decodeFunctionResult('allPairs', result.returnData);
            pairAddresses.push(decoded[0]);
          } catch { /* skip */ }
        }
      }

      if (pairAddresses.length === 0) continue;

      const dataCalls: { target: string; callData: string }[] = [];
      for (const pairAddress of pairAddresses) {
        dataCalls.push(
          { target: pairAddress, callData: pairInterface.encodeFunctionData('token0') },
          { target: pairAddress, callData: pairInterface.encodeFunctionData('token1') },
          { target: pairAddress, callData: pairInterface.encodeFunctionData('getReserves') }
        );
      }

      const dataResults = await multicall(provider, dataCalls);

      for (let j = 0; j < pairAddresses.length && pools.length < maxPools; j++) {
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

          if (reserve0.isZero() && reserve1.isZero()) continue;
          if (!hasPriorityToken(token0, token1) && reserve0.lt(ethers.utils.parseEther('0.1'))) continue;

          const [sortedToken0, sortedToken1] = sortTokenPair(token0, token1);
          const [sortedReserve0, sortedReserve1] =
            sortedToken0.toLowerCase() === token0.toLowerCase()
              ? [reserve0.toString(), reserve1.toString()]
              : [reserve1.toString(), reserve0.toString()];

          pools.push({
            address: ethers.utils.getAddress(pairAddresses[j]),
            token0: sortedToken0,
            token1: sortedToken1,
            dex: 'zyberswapv2',
            fee: 25,
            reserve0: sortedReserve0,
            reserve1: sortedReserve1,
            lastUpdated: new Date().toISOString(),
          });
        } catch { /* skip */ }
      }

      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  log(`Found ${pools.length} valid Zyberswap V2 pools`);
  return pools;
}

// ============================================================================
// Curve Scanner
// ============================================================================

async function scanCurveStableswap(
  provider: ethers.providers.Provider,
  maxPools: number
): Promise<CurvePool[]> {
  log('Scanning Curve Stableswap...');
  const pools: CurvePool[] = [];

  const factory = new Contract(
    ARBITRUM_DEX_ADDRESSES.curve.stableswapFactory,
    CURVE_FACTORY_ABI,
    provider
  );

  const poolInterface = new ethers.utils.Interface(CURVE_POOL_ABI);

  let poolCount: BigNumber;
  try {
    poolCount = await factory.pool_count();
  } catch (error) {
    log('Curve Stableswap factory not found or incompatible');
    return pools;
  }

  log(`Found ${poolCount.toString()} Curve Stableswap pools`);

  const BATCH_SIZE = 50;
  const totalPoolsNum = poolCount.toNumber();
  const maxToScan = Math.min(totalPoolsNum, maxPools);

  for (let i = 0; i < maxToScan; i += BATCH_SIZE) {
    const batchEnd = Math.min(i + BATCH_SIZE, maxToScan);
    logVerbose(`Scanning Curve pools ${i} to ${batchEnd}...`);

    // Get pool addresses
    const addressCalls: { target: string; callData: string }[] = [];
    for (let j = i; j < batchEnd; j++) {
      addressCalls.push({
        target: ARBITRUM_DEX_ADDRESSES.curve.stableswapFactory,
        callData: factory.interface.encodeFunctionData('pool_list', [j]),
      });
    }

    const addressResults = await multicall(provider, addressCalls);
    const poolAddresses: string[] = [];

    for (const result of addressResults) {
      if (result.success) {
        try {
          const decoded = factory.interface.decodeFunctionResult('pool_list', result.returnData);
          poolAddresses.push(decoded[0]);
        } catch { /* skip */ }
      }
    }

    if (poolAddresses.length === 0) continue;

    // Get pool data (try up to 8 coins per pool)
    for (const poolAddress of poolAddresses) {
      if (pools.length >= maxPools) break;

      try {
        const pool = new Contract(poolAddress, CURVE_POOL_ABI, provider);

        // Get fee and amplification
        const [feeResult, ampResult] = await Promise.all([
          pool.fee().catch(() => BigNumber.from(4000000)), // Default 0.04%
          pool.A().catch(() => BigNumber.from(100))
        ]);

        const fee = feeResult.div(10000000).toNumber(); // Convert from 1e10 to basis points
        const amplification = ampResult.toNumber();

        // Get coins and balances (try up to 8)
        const tokens: string[] = [];
        const balances: string[] = [];

        for (let coinIdx = 0; coinIdx < 8; coinIdx++) {
          try {
            const [coin, balance] = await Promise.all([
              pool.coins(coinIdx),
              pool.balances(coinIdx)
            ]);

            if (coin === ethers.constants.AddressZero) break;

            tokens.push(coin.toLowerCase());
            balances.push(balance.toString());
          } catch {
            break; // No more coins
          }
        }

        if (tokens.length < 2) continue; // Need at least 2 tokens
        if (balances.every(b => BigNumber.from(b).isZero())) continue; // Skip empty pools

        // Sort tokens and balances together
        const combined = tokens.map((token, idx) => ({ token, balance: balances[idx] }));
        combined.sort((a, b) => a.token.localeCompare(b.token));

        const sortedTokens = combined.map(c => c.token);
        const sortedBalances = combined.map(c => c.balance);

        pools.push({
          address: ethers.utils.getAddress(poolAddress),
          token0: sortedTokens[0],
          token1: sortedTokens[1],
          dex: 'curve',
          poolType: 'stableswap',
          tokens: sortedTokens,
          balances: sortedBalances,
          fee,
          amplification,
          lastUpdated: new Date().toISOString(),
        });

        logVerbose(`Added Curve pool ${poolAddress} with ${tokens.length} tokens`);
      } catch (error) {
        logVerbose(`Failed to scan Curve pool ${poolAddress}: ${error}`);
      }
    }

    await new Promise(resolve => setTimeout(resolve, 200));
  }

  log(`Found ${pools.length} valid Curve Stableswap pools`);
  return pools;
}

// ============================================================================
// Ramses V2 Scanner (Concentrated Liquidity - Uniswap V3 style)
// ============================================================================

async function scanRamsesV2(
  provider: ethers.providers.Provider,
  params: {
    seedTokens: string[];
    baseTokens: string[];
    maxPools: number;
  }
): Promise<RamsesPool[]> {
  const { seedTokens, baseTokens, maxPools } = params;
  const pools: RamsesPool[] = [];

  if (seedTokens.length === 0 || baseTokens.length === 0) {
    log('Ramses V2: No seed tokens provided, skipping');
    return pools;
  }

  log('Scanning Ramses V2 CL pools via getPool()...', {
    seedTokens: seedTokens.length,
    baseTokens: baseTokens.length,
    feeTiers: RAMSES_FEE_TIERS.length,
  });

  const factory = new Contract(
    ARBITRUM_DEX_ADDRESSES.ramses.clFactory,
    RAMSES_CL_FACTORY_ABI,
    provider
  );

  const poolInterface = new ethers.utils.Interface(UNISWAP_V3_POOL_ABI);

  const poolAddresses: Array<{ address: string; fee: RamsesPool['fee'] }> = [];
  const seenPools = new Set<string>();

  const CALL_BATCH_SIZE = 300;
  let calls: { target: string; callData: string }[] = [];
  let callFees: RamsesPool['fee'][] = [];

  const flushGetPoolCalls = async (): Promise<void> => {
    if (calls.length === 0) return;

    const results = await multicall(provider, calls);
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (!result?.success) continue;
      try {
        const decoded = factory.interface.decodeFunctionResult('getPool', result.returnData);
        const poolAddress = (decoded[0] as string).toLowerCase();
        if (poolAddress === ethers.constants.AddressZero.toLowerCase()) continue;
        if (seenPools.has(poolAddress)) continue;
        seenPools.add(poolAddress);
        poolAddresses.push({ address: poolAddress, fee: callFees[i] });
      } catch { /* skip */ }
    }

    calls = [];
    callFees = [];
  };

  // Query all combinations of seed tokens x base tokens x fee tiers
  for (const tokenA of seedTokens) {
    for (const tokenB of baseTokens) {
      if (tokenA === tokenB) continue;

      const [t0, t1] = sortTokenPair(tokenA, tokenB);

      for (const fee of RAMSES_FEE_TIERS) {
        calls.push({
          target: ARBITRUM_DEX_ADDRESSES.ramses.clFactory,
          callData: factory.interface.encodeFunctionData('getPool', [t0, t1, fee]),
        });
        callFees.push(fee);

        if (calls.length >= CALL_BATCH_SIZE) {
          await flushGetPoolCalls();
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
    }
  }

  await flushGetPoolCalls();

  if (poolAddresses.length === 0) {
    log('No Ramses V2 pools found');
    return pools;
  }

  log(`Found ${poolAddresses.length} Ramses V2 pool addresses`);

  // Fetch pool data
  const BATCH_SIZE = 100;

  for (let i = 0; i < poolAddresses.length && pools.length < maxPools; i += BATCH_SIZE) {
    const batch = poolAddresses.slice(i, i + BATCH_SIZE);
    const dataCalls: { target: string; callData: string }[] = [];
    for (const { address } of batch) {
      dataCalls.push(
        { target: address, callData: poolInterface.encodeFunctionData('token0') },
        { target: address, callData: poolInterface.encodeFunctionData('token1') },
        { target: address, callData: poolInterface.encodeFunctionData('liquidity') },
        { target: address, callData: poolInterface.encodeFunctionData('slot0') }
      );
    }

    const dataResults = await multicall(provider, dataCalls);

    for (let j = 0; j < batch.length && pools.length < maxPools; j++) {
      const baseIdx = j * 4;
      if (
        !dataResults[baseIdx]?.success ||
        !dataResults[baseIdx + 1]?.success ||
        !dataResults[baseIdx + 2]?.success ||
        !dataResults[baseIdx + 3]?.success
      ) {
        continue;
      }

      try {
        const token0 = poolInterface.decodeFunctionResult('token0', dataResults[baseIdx].returnData)[0];
        const token1 = poolInterface.decodeFunctionResult('token1', dataResults[baseIdx + 1].returnData)[0];
        const liquidity = poolInterface.decodeFunctionResult('liquidity', dataResults[baseIdx + 2].returnData)[0] as BigNumber;
        const slot0 = poolInterface.decodeFunctionResult('slot0', dataResults[baseIdx + 3].returnData);

        if (liquidity.isZero() || liquidity.lt(1000)) continue;

        const [sortedToken0, sortedToken1] = sortTokenPair(token0, token1);

        pools.push({
          address: ethers.utils.getAddress(batch[j].address),
          token0: sortedToken0,
          token1: sortedToken1,
          dex: 'ramses',
          fee: batch[j].fee,
          sqrtPriceX96: slot0.sqrtPriceX96.toString(),
          liquidity: liquidity.toString(),
          tick: slot0.tick,
          lastUpdated: new Date().toISOString(),
        });
      } catch { /* skip */ }
    }

    await new Promise(resolve => setTimeout(resolve, 100));
  }

  log(`Found ${pools.length} valid Ramses V2 pools`);
  return pools;
}

// ============================================================================
// Main
// ============================================================================

async function main(): Promise<void> {
  const config = parseArgs();
  verbose = config.verbose;

  log('Pool Index Scanner starting...');
  log(`RPC URL: ${config.rpcUrl.substring(0, 30)}...`);
  log(`Output: ${config.outputPath}`);
  log(`Max pools: ${config.maxPools}`);
  log(`Dry run: ${config.dryRun}`);

  const provider = new ethers.providers.JsonRpcProvider(config.rpcUrl);

  // Verify connection
  try {
    const network = await provider.getNetwork();
    if (network.chainId !== 42161) {
      logError(`Expected Arbitrum (chainId 42161), got chainId ${network.chainId}`);
      process.exit(1);
    }
    log(`Connected to Arbitrum (chainId: ${network.chainId})`);
  } catch (error) {
    logError('Failed to connect to RPC:', error);
    process.exit(1);
  }

  const allPools: PoolIndexEntry[] = [];
  const seedTokens = config.seedTokensFile ? loadSeedTokens(config.seedTokensFile) : [];
  if (seedTokens.length > 0) {
    log(`Loaded ${seedTokens.length} seed tokens`, { seedTokensFile: config.seedTokensFile });
  }

  // Per-DEX limits (tuned so default 10k yields a large, diverse index)
  // Note: Some DEXes will naturally cap lower due to pair count or liquidity filters.
  const sushiLimit = Math.ceil(config.maxPools * 0.40);
  const camelotLimit = Math.ceil(config.maxPools * 0.35);
  const uniswapV3Limit = Math.ceil(config.maxPools * 0.15);
  const balancerLimit = Math.max(50, Math.ceil(config.maxPools * 0.02));
  const traderJoeLimit = Math.ceil(config.maxPools * 0.10);
  const pancakeV2Limit = Math.ceil(config.maxPools * 0.10);
  const pancakeV3Limit = Math.ceil(config.maxPools * 0.05);
  const zyberLimit = Math.ceil(config.maxPools * 0.10);
  const curveLimit = Math.ceil(config.maxPools * 0.08);
  const ramsesLimit = Math.ceil(config.maxPools * 0.12);

  // Scan all DEXes
  try {
    const sushiPools = await scanSushiSwapV2(provider, sushiLimit);
    allPools.push(...sushiPools);
  } catch (error) {
    logError('SushiSwap scan failed:', error);
  }

  try {
    const camelotPools = await scanCamelotV2(provider, camelotLimit);
    allPools.push(...camelotPools);
  } catch (error) {
    logError('Camelot scan failed:', error);
  }

  try {
    const v3Pools = await scanUniswapV3(provider, uniswapV3Limit);
    allPools.push(...v3Pools);
  } catch (error) {
    logError('Uniswap V3 scan failed:', error);
  }

  try {
    const balancerPools = await scanBalancerV2(provider, balancerLimit);
    allPools.push(...balancerPools);
  } catch (error) {
    logError('Balancer scan failed:', error);
  }

  // New DEXes
  try {
    const traderJoePools = await scanTraderJoeV1(provider, traderJoeLimit);
    allPools.push(...traderJoePools);
  } catch (error) {
    logError('Trader Joe V1 scan failed:', error);
  }

  try {
    const pancakeV2Pools = await scanPancakeSwapV2(provider, pancakeV2Limit);
    allPools.push(...pancakeV2Pools);
  } catch (error) {
    logError('PancakeSwap V2 scan failed:', error);
  }

  try {
    const pancakeV3Pools = await scanPancakeSwapV3(provider, pancakeV3Limit);
    allPools.push(...pancakeV3Pools);
  } catch (error) {
    logError('PancakeSwap V3 scan failed:', error);
  }

  try {
    const zyberPools = await scanZyberswapV2(provider, zyberLimit);
    allPools.push(...zyberPools);
  } catch (error) {
    logError('Zyberswap V2 scan failed:', error);
  }

  // Curve
  try {
    const curvePools = await scanCurveStableswap(provider, curveLimit);
    allPools.push(...curvePools);
  } catch (error) {
    logError('Curve scan failed:', error);
  }

  // ALWAYS scan V3 pools for priority token pairs (critical for liquidity!)
  // This ensures we have WETH/USDC, WETH/USDT, etc. V3 pools indexed
  const priorityTokensForV3 = [
    ARBITRUM_PRIORITY_TOKENS.WETH,
    ARBITRUM_PRIORITY_TOKENS.USDC,
    ARBITRUM_PRIORITY_TOKENS['USDC.e'],
    ARBITRUM_PRIORITY_TOKENS.USDT,
    ARBITRUM_PRIORITY_TOKENS.DAI,
    ARBITRUM_PRIORITY_TOKENS.WBTC,
    ARBITRUM_PRIORITY_TOKENS.ARB,
    ARBITRUM_PRIORITY_TOKENS.GMX,
    ARBITRUM_PRIORITY_TOKENS.LINK,
    ARBITRUM_PRIORITY_TOKENS.wstETH,
    ARBITRUM_PRIORITY_TOKENS.rETH,
    ARBITRUM_PRIORITY_TOKENS.FRAX,
    ARBITRUM_PRIORITY_TOKENS.LUSD,
  ].map(addr => addr.toLowerCase());

  log('Scanning V3 pools for priority token pairs...');
  const seedPoolsPerDexV3 = Math.max(2000, Math.ceil(config.maxPools * 0.30));
  const seedV3Dexes = [
    { dex: 'uniswapv3' as const, factoryAddress: ARBITRUM_DEX_ADDRESSES.uniswapv3.factory },
    { dex: 'pancakeswapv3' as const, factoryAddress: ARBITRUM_DEX_ADDRESSES.pancakeswap.v3Factory },
  ];

  for (const dex of seedV3Dexes) {
    try {
      const seeded = await scanSeedPoolsV3(provider, {
        ...dex,
        seedTokens: priorityTokensForV3,
        baseTokens: priorityTokensForV3,
        feeTiers: V3_FEE_TIERS,
        maxPools: seedPoolsPerDexV3,
      });
      allPools.push(...seeded);
      log(`Added ${seeded.length} priority ${dex.dex} pools`);
    } catch (error) {
      logError(`Priority V3 scan failed for ${dex.dex}:`, error);
    }
  }

  // Ramses V2 CL (uses getPool like Uniswap V3)
  try {
    const ramsesPools = await scanRamsesV2(provider, {
      seedTokens: priorityTokensForV3,
      baseTokens: priorityTokensForV3,
      maxPools: ramsesLimit,
    });
    allPools.push(...ramsesPools);
  } catch (error) {
    logError('Ramses V2 scan failed:', error);
  }

  // Additional seed-based scanning if seed tokens file provided
  if (seedTokens.length > 0) {
    const baseTokens = [
      ARBITRUM_PRIORITY_TOKENS.WETH,
      ARBITRUM_PRIORITY_TOKENS.USDC,
      ARBITRUM_PRIORITY_TOKENS['USDC.e'],
      ARBITRUM_PRIORITY_TOKENS.USDT,
      ARBITRUM_PRIORITY_TOKENS.DAI,
    ].map(addr => addr.toLowerCase());

    const seedPoolsPerDex = Math.max(2000, Math.ceil(config.maxPools / 2));

    const seedDexes = [
      { dex: 'sushiswap' as const, factoryAddress: ARBITRUM_DEX_ADDRESSES.sushiswap.factory, feeBps: 30 },
      { dex: 'pancakeswapv2' as const, factoryAddress: ARBITRUM_DEX_ADDRESSES.pancakeswap.v2Factory, feeBps: 25 },
      { dex: 'traderjoev1' as const, factoryAddress: ARBITRUM_DEX_ADDRESSES.traderjoe.legacyFactory, feeBps: 30 },
      { dex: 'zyberswapv2' as const, factoryAddress: ARBITRUM_DEX_ADDRESSES.zyberswapv2.factory, feeBps: 25 },
    ];

    for (const dex of seedDexes) {
      try {
        const seeded = await scanSeedPairsV2(provider, {
          ...dex,
          seedTokens,
          baseTokens,
          maxPools: seedPoolsPerDex,
        });
        allPools.push(...seeded);
      } catch (error) {
        logError(`Seed scan failed for ${dex.dex}:`, error);
      }
    }

    // Additional V3 pools for seed tokens
    for (const dex of seedV3Dexes) {
      try {
        const seeded = await scanSeedPoolsV3(provider, {
          ...dex,
          seedTokens,
          baseTokens,
          feeTiers: V3_FEE_TIERS,
          maxPools: Math.ceil(config.maxPools * 0.10),
        });
        allPools.push(...seeded);
      } catch (error) {
        logError(`Seed V3 scan failed for ${dex.dex}:`, error);
      }
    }

    // Additional Ramses pools for seed tokens
    try {
      const ramsesPools = await scanRamsesV2(provider, {
        seedTokens,
        baseTokens,
        maxPools: Math.ceil(ramsesLimit / 2),
      });
      allPools.push(...ramsesPools);
    } catch (error) {
      logError('Ramses V2 seed scan failed:', error);
    }
  }

  // De-duplicate pools by address (seed scans can overlap with factory scans)
  const uniquePoolsByAddress = new Map<string, PoolIndexEntry>();
  for (const pool of allPools) {
    uniquePoolsByAddress.set(pool.address.toLowerCase(), pool);
  }
  const uniquePools = Array.from(uniquePoolsByAddress.values());

  // Calculate stats
  const uniqueTokens = new Set<string>();
  for (const pool of uniquePools) {
    uniqueTokens.add(pool.token0);
    uniqueTokens.add(pool.token1);
    if ('tokens' in pool && Array.isArray(pool.tokens)) {
      pool.tokens.forEach(t => uniqueTokens.add(t));
    }
  }

  const stats: PoolIndexStats = {
    totalPools: uniquePools.length,
    byDex: {
      sushiswap: uniquePools.filter(p => p.dex === 'sushiswap').length,
      uniswapv3: uniquePools.filter(p => p.dex === 'uniswapv3').length,
      camelot: uniquePools.filter(p => p.dex === 'camelot').length,
      balancer: uniquePools.filter(p => p.dex === 'balancer').length,
      traderjoev1: uniquePools.filter(p => p.dex === 'traderjoev1').length,
      pancakeswapv2: uniquePools.filter(p => p.dex === 'pancakeswapv2').length,
      pancakeswapv3: uniquePools.filter(p => p.dex === 'pancakeswapv3').length,
      zyberswapv2: uniquePools.filter(p => p.dex === 'zyberswapv2').length,
      curve: uniquePools.filter(p => p.dex === 'curve').length,
      ramses: uniquePools.filter(p => p.dex === 'ramses').length,
    },
    uniqueTokens: uniqueTokens.size,
  };

  // Build index
  const poolIndex: PoolIndex = {
    version: '1.0.0',
    network: 'arbitrum-one',
    chainId: 42161,
    generatedAt: new Date().toISOString(),
    generatorVersion: '1.0.0',
    stats,
    pools: uniquePools,
  };

  log('');
  log('=== Pool Index Summary ===');
  log(`Total pools: ${stats.totalPools}`);
  log(`  - SushiSwap V2: ${stats.byDex.sushiswap}`);
  log(`  - Trader Joe V1: ${stats.byDex.traderjoev1 || 0}`);
  log(`  - PancakeSwap V2: ${stats.byDex.pancakeswapv2 || 0}`);
  log(`  - Zyberswap V2: ${stats.byDex.zyberswapv2 || 0}`);
  log(`  - Uniswap V3: ${stats.byDex.uniswapv3}`);
  log(`  - PancakeSwap V3: ${stats.byDex.pancakeswapv3 || 0}`);
  log(`  - Camelot: ${stats.byDex.camelot}`);
  log(`  - Balancer: ${stats.byDex.balancer}`);
  log(`  - Curve: ${stats.byDex.curve || 0}`);
  log(`  - Ramses V2: ${stats.byDex.ramses || 0}`);
  log(`Unique tokens: ${stats.uniqueTokens}`);

  if (config.dryRun) {
    log('');
    log('Dry run - not writing to file');
  } else {
    // Ensure output directory exists
    const outputDir = path.dirname(config.outputPath);
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    // Write to file
    const json = JSON.stringify(poolIndex, null, 2);
    fs.writeFileSync(config.outputPath, json, 'utf-8');

    const fileSizeKB = (Buffer.byteLength(json, 'utf-8') / 1024).toFixed(1);
    log('');
    log(`Wrote ${config.outputPath} (${fileSizeKB} KB)`);
  }

  log('');
  log('Done!');

  // Ensure we terminate even if the JsonRpcProvider keeps sockets open.
  process.exit(0);
}

main().catch(error => {
  logError('Fatal error:', error);
  process.exit(1);
});
