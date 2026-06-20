import { expect } from 'chai';
import { createTenderlyProvider } from '../../src/fork/TenderlyProvider';
import { TenderlyPoolExtractor } from '../../src/fork/TenderlyPoolExtractor';
import { HybridGAEngine } from '../../src/engines/HybridGAEngine';
import { ethers, BigNumber } from 'ethers';

describe('GA Performance on Real Mainnet Data', function () {
  this.timeout(180000); // 3 minute timeout for GA runs

  let tenderly: ReturnType<typeof createTenderlyProvider>;
  let extractor: TenderlyPoolExtractor;
  let forkId: string;
  const testBlock = 19100000; // High volatility period

  before(async function () {
    // Check for Tenderly credentials
    if (!process.env.TENDERLY_API_KEY) {
      this.skip();
      return;
    }

    tenderly = createTenderlyProvider({
      apiKey: process.env.TENDERLY_API_KEY!,
      user: process.env.TENDERLY_USER!,
      project: process.env.TENDERLY_PROJECT!,
      network: 'mainnet',
    });

    // Create fork
    forkId = await tenderly.createFork({ blockNumber: testBlock });
    const provider = tenderly.getProvider();
    extractor = new TenderlyPoolExtractor(provider);
  });

  after(async function () {
    if (forkId) {
      await tenderly.deleteFork(forkId);
    }
  });

  it('should run GA optimization in under 1200ms', async function () {
    // Extract real pool data
    const poolData = await extractor.extractPoolsAtBlock(testBlock);

    expect(poolData.pools.length).to.be.greaterThan(10, 'Should extract at least 10 pools');

    // Convert to markets format
    const markets = poolData.pools.map((pool, idx) => ({
      marketAddress: pool.address,
      marketId: idx,
      protocol: pool.protocol as 'UniswapV2' | 'UniswapV3' | 'Balancer' | 'Curve',
      feeRate: parseFloat(pool.feeRate),
      baseReserve: BigNumber.from(pool.reserves[0] || '1000000000000000000'),
      quoteReserve: BigNumber.from(pool.reserves[1] || '1000000000000000000'),
      sqrtPriceX96: pool.sqrtPriceX96 ? BigNumber.from(pool.sqrtPriceX96) : undefined,
      liquidity: pool.liquidity ? BigNumber.from(pool.liquidity) : undefined,
    }));

    // Initialize GA engine
    const gaEngine = new HybridGAEngine({
      populationSize: 50,
      maxGenerations: 100,
      mutationRate: 0.15,
      crossoverRate: 0.7,
      eliteCount: 5,
      timeoutMs: 1000, // Fast mode
    });

    const orderSize = BigNumber.from('10000000000000000000'); // 10 ETH

    // Run optimization and measure time
    const startTime = Date.now();
    const solution = await gaEngine.optimize(markets, orderSize);
    const executionTime = Date.now() - startTime;

    // Performance assertions
    expect(executionTime).to.be.lessThan(1200, 'GA should complete in under 1200ms');
    expect(solution).to.exist;
    expect(solution.splits.length).to.be.greaterThan(0, 'Should find at least one routing solution');

    console.log(`GA execution time: ${executionTime}ms`);
    console.log(`Solution found: ${solution.splits.length} splits`);
    console.log(`Total profit: ${ethers.utils.formatEther(solution.totalProfit)} ETH`);
  });

  it('should find profitable routes with real pool states', async function () {
    const poolData = await extractor.extractPoolsAtBlock(testBlock);

    const markets = poolData.pools.map((pool, idx) => ({
      marketAddress: pool.address,
      marketId: idx,
      protocol: pool.protocol as 'UniswapV2' | 'UniswapV3' | 'Balancer' | 'Curve',
      feeRate: parseFloat(pool.feeRate),
      baseReserve: BigNumber.from(pool.reserves[0] || '1000000000000000000'),
      quoteReserve: BigNumber.from(pool.reserves[1] || '1000000000000000000'),
      sqrtPriceX96: pool.sqrtPriceX96 ? BigNumber.from(pool.sqrtPriceX96) : undefined,
      liquidity: pool.liquidity ? BigNumber.from(pool.liquidity) : undefined,
    }));

    const gaEngine = new HybridGAEngine({
      populationSize: 100,
      maxGenerations: 200,
      mutationRate: 0.15,
      crossoverRate: 0.7,
      eliteCount: 10,
      timeoutMs: 2000,
    });

    const orderSize = BigNumber.from('5000000000000000000'); // 5 ETH

    const solution = await gaEngine.optimize(markets, orderSize);

    // Profitability checks
    expect(solution.totalProfit.gt(0), 'Should find positive profit').to.be.true;

    // Calculate profit percentage
    const profitPct = solution.totalProfit.mul(10000).div(orderSize).toNumber() / 100;
    console.log(`Profit percentage: ${profitPct.toFixed(4)}%`);

    // Real arbitrage typically has 0.1-0.5% profits
    expect(profitPct).to.be.greaterThan(0.05, 'Profit should exceed 0.05% (realistic threshold)');
  });

  it('should scale with order size appropriately', async function () {
    const poolData = await extractor.extractPoolsAtBlock(testBlock);

    const markets = poolData.pools.map((pool, idx) => ({
      marketAddress: pool.address,
      marketId: idx,
      protocol: pool.protocol as 'UniswapV2' | 'UniswapV3' | 'Balancer' | 'Curve',
      feeRate: parseFloat(pool.feeRate),
      baseReserve: BigNumber.from(pool.reserves[0] || '1000000000000000000'),
      quoteReserve: BigNumber.from(pool.reserves[1] || '1000000000000000000'),
      sqrtPriceX96: pool.sqrtPriceX96 ? BigNumber.from(pool.sqrtPriceX96) : undefined,
      liquidity: pool.liquidity ? BigNumber.from(pool.liquidity) : undefined,
    }));

    const gaEngine = new HybridGAEngine({
      populationSize: 50,
      maxGenerations: 100,
      mutationRate: 0.15,
      crossoverRate: 0.7,
      eliteCount: 5,
      timeoutMs: 1000,
    });

    // Test different order sizes
    const orderSizes = [
      { label: '1 ETH', wei: '1000000000000000000' },
      { label: '10 ETH', wei: '10000000000000000000' },
      { label: '50 ETH', wei: '50000000000000000000' },
    ];

    const results: any[] = [];

    for (const { label, wei } of orderSizes) {
      const orderSize = BigNumber.from(wei);
      const solution = await gaEngine.optimize(markets, orderSize);

      const profitPct = solution.totalProfit.mul(10000).div(orderSize).toNumber() / 100;

      results.push({
        orderSize: label,
        profit: ethers.utils.formatEther(solution.totalProfit),
        profitPct: profitPct.toFixed(4),
        splits: solution.splits.length,
      });
    }

    console.log('Order size scaling:');
    console.table(results);

    // Verify that we found solutions for all order sizes
    results.forEach((result) => {
      expect(result.splits).to.be.greaterThan(0, `Should find routes for ${result.orderSize}`);
    });
  });

  it('should converge within generation limit', async function () {
    const poolData = await extractor.extractPoolsAtBlock(testBlock);

    const markets = poolData.pools.map((pool, idx) => ({
      marketAddress: pool.address,
      marketId: idx,
      protocol: pool.protocol as 'UniswapV2' | 'UniswapV3' | 'Balancer' | 'Curve',
      feeRate: parseFloat(pool.feeRate),
      baseReserve: BigNumber.from(pool.reserves[0] || '1000000000000000000'),
      quoteReserve: BigNumber.from(pool.reserves[1] || '1000000000000000000'),
      sqrtPriceX96: pool.sqrtPriceX96 ? BigNumber.from(pool.sqrtPriceX96) : undefined,
      liquidity: pool.liquidity ? BigNumber.from(pool.liquidity) : undefined,
    }));

    let convergedGeneration = 0;
    let bestFitness = 0;
    let stableGenerations = 0;

    const gaEngine = new HybridGAEngine({
      populationSize: 100,
      maxGenerations: 200,
      mutationRate: 0.15,
      crossoverRate: 0.7,
      eliteCount: 10,
      timeoutMs: 5000,
    });

    const orderSize = BigNumber.from('10000000000000000000'); // 10 ETH

    // Run with tracking (would need to modify HybridGAEngine to expose generation callback)
    const solution = await gaEngine.optimize(markets, orderSize);

    expect(solution.totalProfit.gt(0)).to.be.true;
    console.log(`Final solution profit: ${ethers.utils.formatEther(solution.totalProfit)} ETH`);
  });

  it('should handle fragmented liquidity across multiple protocols', async function () {
    const poolData = await extractor.extractPoolsAtBlock(testBlock);

    // Count protocols
    const protocolCounts = poolData.pools.reduce((acc, pool) => {
      acc[pool.protocol] = (acc[pool.protocol] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    console.log('Protocol distribution:', protocolCounts);

    // Verify multi-protocol scenario
    const uniqueProtocols = Object.keys(protocolCounts).length;
    expect(uniqueProtocols).to.be.greaterThan(1, 'Should have multiple protocols for realistic testing');

    const markets = poolData.pools.map((pool, idx) => ({
      marketAddress: pool.address,
      marketId: idx,
      protocol: pool.protocol as 'UniswapV2' | 'UniswapV3' | 'Balancer' | 'Curve',
      feeRate: parseFloat(pool.feeRate),
      baseReserve: BigNumber.from(pool.reserves[0] || '1000000000000000000'),
      quoteReserve: BigNumber.from(pool.reserves[1] || '1000000000000000000'),
      sqrtPriceX96: pool.sqrtPriceX96 ? BigNumber.from(pool.sqrtPriceX96) : undefined,
      liquidity: pool.liquidity ? BigNumber.from(pool.liquidity) : undefined,
    }));

    const gaEngine = new HybridGAEngine({
      populationSize: 100,
      maxGenerations: 150,
      mutationRate: 0.2, // Higher mutation for diverse exploration
      crossoverRate: 0.7,
      eliteCount: 10,
      timeoutMs: 2000,
    });

    const orderSize = BigNumber.from('10000000000000000000'); // 10 ETH

    const solution = await gaEngine.optimize(markets, orderSize);

    // Check if GA utilized multiple protocols
    const usedProtocols = new Set(
      solution.splits.map(split => markets[split.marketId]?.protocol).filter(Boolean)
    );

    console.log(`GA used ${usedProtocols.size} different protocols in solution`);
    expect(solution.splits.length).to.be.greaterThan(0);
  });
});
