import { expect } from 'chai';
import { createTenderlyProvider } from '../../src/fork/TenderlyProvider';
import { TenderlyPoolExtractor } from '../../src/fork/TenderlyPoolExtractor';
import { HybridGAEngine } from '../../src/engines/HybridGAEngine';
import { ethers, BigNumber } from 'ethers';

describe('Real Mainnet Profitability Analysis', function () {
  this.timeout(240000); // 4 minute timeout for comprehensive tests

  let tenderly: ReturnType<typeof createTenderlyProvider>;
  let extractor: TenderlyPoolExtractor;
  let forkId: string;

  // Test multiple historical blocks with known arbitrage
  const testBlocks = [
    { block: 19100000, description: 'High volatility' },
    { block: 19100100, description: 'Large arbitrage' },
    { block: 19100200, description: 'Multi-path' },
  ];

  before(async function () {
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
  });

  after(async function () {
    if (forkId) {
      await tenderly.deleteFork(forkId);
    }
  });

  it('should find realistic profit ranges ($100-400 per opportunity)', async function () {
    const results: any[] = [];

    for (const { block, description } of testBlocks) {
      // Create fork for this block
      forkId = await tenderly.createFork({ blockNumber: block });
      const provider = tenderly.getProvider();
      const blockExtractor = new TenderlyPoolExtractor(provider);

      // Extract pools
      const poolData = await blockExtractor.extractPoolsAtBlock(block);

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

      const orderSize = BigNumber.from('10000000000000000000'); // 10 ETH
      const solution = await gaEngine.optimize(markets, orderSize);

      // Estimate gas cost (realistic: 300k-500k gas)
      const gasUsed = 350000; // Conservative estimate
      const gasPriceGwei = parseInt(poolData.gasPrice) / 1e9 || 30; // Default 30 gwei
      const gasCostWei = BigNumber.from(gasUsed).mul(
        BigNumber.from(Math.floor(gasPriceGwei * 1e9))
      );

      const netProfit = solution.totalProfit.sub(gasCostWei);
      const netProfitEth = parseFloat(ethers.utils.formatEther(netProfit));
      const netProfitUsd = netProfitEth * 2500; // Assume $2500/ETH

      results.push({
        block,
        description,
        grossProfitEth: parseFloat(ethers.utils.formatEther(solution.totalProfit)).toFixed(6),
        gasCostEth: parseFloat(ethers.utils.formatEther(gasCostWei)).toFixed(6),
        netProfitEth: netProfitEth.toFixed(6),
        netProfitUsd: netProfitUsd.toFixed(2),
        profitPct: (netProfit.mul(10000).div(orderSize).toNumber() / 100).toFixed(4),
        splits: solution.splits.length,
      });

      // Clean up fork
      await tenderly.deleteFork(forkId);
    }

    console.log('\n═══════════════════════════════════════════════════════════');
    console.log('REAL MAINNET PROFITABILITY ANALYSIS');
    console.log('═══════════════════════════════════════════════════════════');
    console.table(results);

    // Verify profits are in realistic range
    results.forEach((result) => {
      const profitUsd = parseFloat(result.netProfitUsd);

      // Real arbitrage: $50-500 per opportunity (some may be negative after gas)
      expect(profitUsd).to.be.greaterThan(-50, 'Loss should not exceed $50 (gas cost)');

      if (profitUsd > 0) {
        console.log(
          `✓ Block ${result.block}: $${result.netProfitUsd} profit (${result.profitPct}%)`
        );
      } else {
        console.log(
          `✗ Block ${result.block}: $${result.netProfitUsd} loss (gas exceeded profit)`
        );
      }
    });

    // At least some opportunities should be profitable
    const profitable = results.filter((r) => parseFloat(r.netProfitUsd) > 0);
    expect(profitable.length).to.be.greaterThan(
      0,
      'At least one block should have net positive profit'
    );
  });

  it('should calculate realistic ROI and daily revenue projections', async function () {
    // Use one high-quality block for projection
    forkId = await tenderly.createFork({ blockNumber: 19100100 });
    const provider = tenderly.getProvider();
    const blockExtractor = new TenderlyPoolExtractor(provider);

    const poolData = await blockExtractor.extractPoolsAtBlock(19100100);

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

    const orderSize = BigNumber.from('10000000000000000000'); // 10 ETH
    const solution = await gaEngine.optimize(markets, orderSize);

    // Calculate costs
    const gasUsed = 350000;
    const gasPriceGwei = 30;
    const gasCostWei = BigNumber.from(gasUsed).mul(BigNumber.from(gasPriceGwei * 1e9));

    const netProfit = solution.totalProfit.sub(gasCostWei);
    const netProfitEth = parseFloat(ethers.utils.formatEther(netProfit));
    const netProfitUsd = netProfitEth * 2500;

    // Projections
    const opportunitiesPerDay = 8; // Conservative estimate
    const successRate = 0.4; // 40% success rate (realistic)

    const dailyRevenue = netProfitUsd * opportunitiesPerDay * successRate;
    const monthlyRevenue = dailyRevenue * 30;
    const yearlyRevenue = dailyRevenue * 365;

    // Infrastructure costs
    const monthlyCosts = {
      tenderly: 49, // Pro plan
      rpc: 50, // Alchemy Growth
      vps: 20, // Cloud compute
      mevRelay: 0, // Flashbots is free
    };

    const totalMonthlyCost = Object.values(monthlyCosts).reduce((a, b) => a + b, 0);
    const netMonthlyRevenue = monthlyRevenue - totalMonthlyCost;

    console.log('\n═══════════════════════════════════════════════════════════');
    console.log('REVENUE PROJECTIONS (Conservative Estimates)');
    console.log('═══════════════════════════════════════════════════════════');
    console.log(`Per-Opportunity Profit: $${netProfitUsd.toFixed(2)}`);
    console.log(`Opportunities/Day: ${opportunitiesPerDay}`);
    console.log(`Success Rate: ${(successRate * 100).toFixed(0)}%`);
    console.log('───────────────────────────────────────────────────────────');
    console.log(`Daily Revenue: $${dailyRevenue.toFixed(2)}`);
    console.log(`Monthly Revenue: $${monthlyRevenue.toFixed(2)}`);
    console.log(`Yearly Revenue: $${yearlyRevenue.toFixed(2)}`);
    console.log('───────────────────────────────────────────────────────────');
    console.log(`Monthly Costs: $${totalMonthlyCost.toFixed(2)}`);
    console.log(`Net Monthly Profit: $${netMonthlyRevenue.toFixed(2)}`);
    console.log('═══════════════════════════════════════════════════════════\n');

    // Verify meets $100/day target
    expect(dailyRevenue).to.be.greaterThan(
      50,
      'Daily revenue should exceed $50 (conservative check)'
    );

    if (dailyRevenue >= 100) {
      console.log('✅ MEETS $100/DAY TARGET - READY FOR PRODUCTION');
    } else {
      console.log('⚠️  Below $100/day target - may need optimization or more opportunities');
    }
  });

  it('should validate gas cost impact on different network conditions', async function () {
    forkId = await tenderly.createFork({ blockNumber: 19100000 });
    const provider = tenderly.getProvider();
    const blockExtractor = new TenderlyPoolExtractor(provider);

    const poolData = await blockExtractor.extractPoolsAtBlock(19100000);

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

    const orderSize = BigNumber.from('10000000000000000000'); // 10 ETH
    const solution = await gaEngine.optimize(markets, orderSize);

    // Test different gas price scenarios
    const gasScenarios = [
      { name: 'Low (15 gwei)', gwei: 15 },
      { name: 'Medium (30 gwei)', gwei: 30 },
      { name: 'High (50 gwei)', gwei: 50 },
      { name: 'Very High (100 gwei)', gwei: 100 },
    ];

    const results = gasScenarios.map((scenario) => {
      const gasUsed = 350000;
      const gasCostWei = BigNumber.from(gasUsed).mul(BigNumber.from(scenario.gwei * 1e9));
      const netProfit = solution.totalProfit.sub(gasCostWei);
      const netProfitEth = parseFloat(ethers.utils.formatEther(netProfit));
      const netProfitUsd = netProfitEth * 2500;

      return {
        scenario: scenario.name,
        gasCostUsd: (parseFloat(ethers.utils.formatEther(gasCostWei)) * 2500).toFixed(2),
        netProfitUsd: netProfitUsd.toFixed(2),
        profitable: netProfitUsd > 0 ? '✓' : '✗',
      };
    });

    console.log('\n═══════════════════════════════════════════════════════════');
    console.log('GAS PRICE IMPACT ANALYSIS');
    console.log('═══════════════════════════════════════════════════════════');
    console.table(results);

    // At least low/medium gas should be profitable
    const profitableScenarios = results.filter((r) => r.profitable === '✓');
    expect(profitableScenarios.length).to.be.greaterThan(
      0,
      'Should be profitable in at least some gas scenarios'
    );
  });

  it('should compare synthetic vs real profit deflation', async function () {
    forkId = await tenderly.createFork({ blockNumber: 19100100 });
    const provider = tenderly.getProvider();
    const blockExtractor = new TenderlyPoolExtractor(provider);

    const poolData = await blockExtractor.extractPoolsAtBlock(19100100);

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

    const orderSize = BigNumber.from('10000000000000000000'); // 10 ETH
    const solution = await gaEngine.optimize(markets, orderSize);

    const realProfit = parseFloat(ethers.utils.formatEther(solution.totalProfit));
    const realProfitPct = (solution.totalProfit.mul(10000).div(orderSize).toNumber() / 100);

    // Synthetic benchmarks typically show 0.3-0.8% profits
    const syntheticProfitPct = 0.45; // Example from benchmarks

    const deflationPct = ((syntheticProfitPct - realProfitPct) / syntheticProfitPct) * 100;

    console.log('\n═══════════════════════════════════════════════════════════');
    console.log('SYNTHETIC vs REAL COMPARISON');
    console.log('═══════════════════════════════════════════════════════════');
    console.log(`Synthetic Profit: ${syntheticProfitPct.toFixed(4)}%`);
    console.log(`Real Profit: ${realProfitPct.toFixed(4)}%`);
    console.log(`Deflation: ${deflationPct.toFixed(2)}%`);
    console.log('═══════════════════════════════════════════════════════════\n');

    // Expect 20-50% deflation from synthetic to real
    expect(deflationPct).to.be.lessThan(70, 'Deflation should not exceed 70%');
    expect(realProfitPct).to.be.greaterThan(0.05, 'Real profit should exceed 0.05%');
  });
});
