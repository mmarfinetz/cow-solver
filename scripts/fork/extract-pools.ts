#!/usr/bin/env ts-node
import { ethers, BigNumber, providers } from 'ethers';
import fs from 'fs';
import path from 'path';
import { MAJOR_POOLS, TOKENS, POOL_ABIS, BALANCER_VAULT, BALANCER_VAULT_ABI } from './pool-addresses';
import { setupFork } from './setup-fork-simple';

interface PoolSnapshot {
  marketAddress: string;
  protocol: string;
  tokens: string[];
  feeBps: number;
  reserves?: Record<string, string>;
  sqrtPriceX96?: string;
  liquidity?: string;
  ampA?: number;
}

interface BenchmarkInstance {
  meta: {
    id: string;
    orderSizeClass: string;
    fragmentation: string;
    ammDiversity: string;
    gasRegime: string;
    baseToken: string;
    quoteToken: string;
    orderSizeWei: string;
  };
  markets: PoolSnapshot[];
}

/**
 * Extract Uniswap V2 pool data
 */
async function extractUniV2Pool(poolAddress: string, provider: providers.Provider): Promise<PoolSnapshot | null> {
  try {
    const pool = new ethers.Contract(poolAddress, POOL_ABIS.uniswapV2, provider);

    const [reserves, token0Addr, token1Addr] = await Promise.all([
      pool.getReserves(),
      pool.token0(),
      pool.token1(),
    ]);

    return {
      marketAddress: poolAddress,
      protocol: 'UniswapV2',
      tokens: [token0Addr, token1Addr],
      feeBps: 30, // 0.3% standard fee
      reserves: {
        [token0Addr]: reserves.reserve0.toString(),
        [token1Addr]: reserves.reserve1.toString(),
      },
    };
  } catch (error) {
    console.error(`Failed to extract UniV2 pool ${poolAddress}:`, error);
    return null;
  }
}

/**
 * Extract Uniswap V3 pool data
 */
async function extractUniV3Pool(poolAddress: string, provider: providers.Provider): Promise<PoolSnapshot | null> {
  try {
    const pool = new ethers.Contract(poolAddress, POOL_ABIS.uniswapV3, provider);

    const [slot0, liquidity, token0Addr, token1Addr, fee] = await Promise.all([
      pool.slot0(),
      pool.liquidity(),
      pool.token0(),
      pool.token1(),
      pool.fee(),
    ]);

    return {
      marketAddress: poolAddress,
      protocol: 'UniswapV3',
      tokens: [token0Addr, token1Addr],
      feeBps: fee / 100, // fee is in hundredths of a bip
      sqrtPriceX96: slot0.sqrtPriceX96.toString(),
      liquidity: liquidity.toString(),
    };
  } catch (error) {
    console.error(`Failed to extract UniV3 pool ${poolAddress}:`, error);
    return null;
  }
}

/**
 * Extract Curve pool data
 */
async function extractCurvePool(poolAddress: string, provider: providers.Provider): Promise<PoolSnapshot | null> {
  try {
    const pool = new ethers.Contract(poolAddress, POOL_ABIS.curve, provider);

    // Get pool coins and balances
    const coins: string[] = [];
    const balances: string[] = [];

    for (let i = 0; i < 4; i++) {
      try {
        const coin = await pool.coins(i);
        const balance = await pool.balances(i);
        coins.push(coin);
        balances.push(balance.toString());
      } catch {
        break; // No more coins
      }
    }

    if (coins.length < 2) return null;

    const ampA = await pool.A().catch(() => 200); // Default A if not available

    const reserves: Record<string, string> = {};
    for (let i = 0; i < coins.length; i++) {
      reserves[coins[i]] = balances[i];
    }

    return {
      marketAddress: poolAddress,
      protocol: 'Curve',
      tokens: coins,
      feeBps: 4, // 0.04% typical Curve fee
      reserves,
      ampA: typeof ampA === 'number' ? ampA : ampA.toNumber(),
    };
  } catch (error) {
    console.error(`Failed to extract Curve pool ${poolAddress}:`, error);
    return null;
  }
}

/**
 * Extract Balancer V2 pool data
 */
async function extractBalancerPool(poolAddress: string, provider: providers.Provider): Promise<PoolSnapshot | null> {
  try {
    const pool = new ethers.Contract(poolAddress, POOL_ABIS.balancer, provider);
    const vault = new ethers.Contract(BALANCER_VAULT, BALANCER_VAULT_ABI, provider);

    const poolId = await pool.getPoolId();
    const poolTokens = await vault.getPoolTokens(poolId);

    const reserves: Record<string, string> = {};
    for (let i = 0; i < poolTokens.tokens.length; i++) {
      reserves[poolTokens.tokens[i]] = poolTokens.balances[i].toString();
    }

    return {
      marketAddress: poolAddress,
      protocol: 'BalancerV2',
      tokens: poolTokens.tokens,
      feeBps: 20, // Typical 0.2% Balancer fee
      reserves,
    };
  } catch (error) {
    console.error(`Failed to extract Balancer pool ${poolAddress}:`, error);
    return null;
  }
}

/**
 * Extract Sushiswap pool (same as UniV2)
 */
async function extractSushiPool(poolAddress: string, provider: providers.Provider): Promise<PoolSnapshot | null> {
  const result = await extractUniV2Pool(poolAddress, provider);
  if (result) {
    result.protocol = 'Sushiswap';
  }
  return result;
}

/**
 * Extract all pools for a given block
 */
async function extractAllPools(blockNumber: number, provider: providers.Provider): Promise<PoolSnapshot[]> {
  console.log(`\n=== Extracting Pool Data from Block ${blockNumber} ===\n`);

  const pools: PoolSnapshot[] = [];

  // Extract Uniswap V2
  console.log('Extracting Uniswap V2 pools...');
  for (const [name, address] of Object.entries(MAJOR_POOLS.uniswapV2)) {
    const pool = await extractUniV2Pool(address, provider);
    if (pool) {
      console.log(`  ✓ ${name}: ${address}`);
      pools.push(pool);
    }
  }

  // Extract Uniswap V3
  console.log('\nExtracting Uniswap V3 pools...');
  for (const [name, address] of Object.entries(MAJOR_POOLS.uniswapV3)) {
    const pool = await extractUniV3Pool(address, provider);
    if (pool) {
      console.log(`  ✓ ${name}: ${address}`);
      pools.push(pool);
    }
  }

  // Extract Sushiswap
  console.log('\nExtracting Sushiswap pools...');
  for (const [name, address] of Object.entries(MAJOR_POOLS.sushiswap)) {
    const pool = await extractSushiPool(address, provider);
    if (pool) {
      console.log(`  ✓ ${name}: ${address}`);
      pools.push(pool);
    }
  }

  // Extract Curve
  console.log('\nExtracting Curve pools...');
  for (const [name, address] of Object.entries(MAJOR_POOLS.curve)) {
    const pool = await extractCurvePool(address, provider);
    if (pool) {
      console.log(`  ✓ ${name}: ${address}`);
      pools.push(pool);
    }
  }

  // Extract Balancer
  console.log('\nExtracting Balancer pools...');
  for (const [name, address] of Object.entries(MAJOR_POOLS.balancer)) {
    const pool = await extractBalancerPool(address, provider);
    if (pool) {
      console.log(`  ✓ ${name}: ${address}`);
      pools.push(pool);
    }
  }

  console.log(`\n✓ Extracted ${pools.length} pools total\n`);

  return pools;
}

/**
 * Create benchmark instances for different order sizes and scenarios
 */
function createBenchmarkInstances(
  blockNumber: number,
  pools: PoolSnapshot[],
  gasRegime: string,
  gasPrice: number
): BenchmarkInstance[] {
  const instances: BenchmarkInstance[] = [];

  // Determine fragmentation based on pool count
  const fragmentation = pools.length > 15 ? 'high' : pools.length > 8 ? 'medium' : 'low';

  // Determine AMM diversity
  const protocols = new Set(pools.map(p => p.protocol));
  const ammDiversity = protocols.size > 2 ? 'mixed_v2_v3_curve' : protocols.size > 1 ? 'mixed' : 'homogeneous_v2';

  // Create instances for different order sizes
  const orderSizes = [
    { class: 'small' as const, wei: '1000000000000000000' }, // 1 ETH
    { class: 'medium' as const, wei: '10000000000000000000' }, // 10 ETH
    { class: 'large' as const, wei: '50000000000000000000' }, // 50 ETH
  ];

  for (const orderSize of orderSizes) {
    instances.push({
      meta: {
        id: `mainnet-${blockNumber}-${orderSize.class}-${gasRegime}`,
        orderSizeClass: orderSize.class,
        fragmentation,
        ammDiversity,
        gasRegime,
        baseToken: TOKENS.WETH,
        quoteToken: TOKENS.USDC,
        orderSizeWei: orderSize.wei,
      },
      markets: pools,
    });
  }

  return instances;
}

/**
 * Main extraction workflow
 */
async function main() {
  const historicalOpps = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'historical-opportunities.json'), 'utf-8')
  );

  const targetBlocks = process.argv[2]
    ? [parseInt(process.argv[2], 10)]
    : historicalOpps.slice(0, 5).map((h: any) => h.block); // First 5 by default

  console.log(`Will process ${targetBlocks.length} blocks\n`);

  for (const blockNumber of targetBlocks) {
    try {
      const oppInfo = historicalOpps.find((h: any) => h.block === blockNumber);

      // Setup fork
      const provider = await setupFork({
        blockNumber,
        description: oppInfo?.description || 'Historical arbitrage opportunity',
      });

      // Extract pools
      const pools = await extractAllPools(blockNumber, provider);

      if (pools.length < 3) {
        console.warn(`⚠️  Block ${blockNumber}: Only ${pools.length} pools extracted, skipping`);
        continue;
      }

      // Determine gas regime from opportunity data
      const gasPrice = oppInfo?.gas_price_gwei || 30;
      const gasRegime = gasPrice > 50 ? 'high' : gasPrice > 25 ? 'medium' : 'low';

      // Create benchmark instances
      const instances = createBenchmarkInstances(blockNumber, pools, gasRegime, gasPrice);

      // Save instances
      for (const instance of instances) {
        const filename = `${instance.meta.id}.json`;
        const filepath = path.join(__dirname, '../../benchmarks/instances/mainnet', filename);

        fs.mkdirSync(path.dirname(filepath), { recursive: true });
        fs.writeFileSync(filepath, JSON.stringify(instance, null, 2));

        console.log(`✓ Saved: ${filename}`);
      }

      console.log(`\n✓ Block ${blockNumber}: Created ${instances.length} test instances\n`);
      console.log('---\n');
    } catch (error) {
      console.error(`✗ Block ${blockNumber} failed:`, error);
    }
  }

  console.log('\n=== Extraction Complete ===');
  console.log(`\nNext steps:`);
  console.log(`  1. Review instances in benchmarks/instances/mainnet/`);
  console.log(`  2. Run benchmarks: npm run bench:mainnet`);
  console.log(`  3. Compare results: npx ts-node scripts/fork/compare-results.ts`);
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
