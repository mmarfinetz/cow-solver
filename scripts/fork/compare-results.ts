#!/usr/bin/env ts-node
import fs from 'fs';
import path from 'path';

/**
 * Compare synthetic benchmark results vs real mainnet fork results
 */

function parseWeiToEth(s: string): number {
  const neg = s.startsWith('-');
  const t = neg ? s.slice(1) : s;
  const len = t.length;
  const eth = len > 18 ? t.slice(0, len - 18) + '.' + t.slice(len - 18) : '0.' + t.padStart(18, '0');
  const v = parseFloat(eth);
  return neg ? -v : v;
}

interface BenchResult {
  id: string;
  ga: { gross: string; net: string; timeMs: number; swaps: number };
  split: { net: string };
  milp: { net: string };
}

function analyzeResults(data: BenchResult[], label: string) {
  const gaFeasible = data.filter(r => r.ga.gross !== '-1000000000000000000');
  const gaProfitable = gaFeasible.filter(r => parseWeiToEth(r.ga.net) > 0);

  const splitProfitable = data.filter(r => parseWeiToEth(r.split.net) > 0);
  const milpProfitable = data.filter(r => parseWeiToEth(r.milp.net) > 0);

  console.log(`\n=== ${label} ===\n`);
  console.log(`Total runs: ${data.length}`);
  console.log(`GA feasible: ${gaFeasible.length}/${data.length} (${(100*gaFeasible.length/data.length).toFixed(1)}%)`);
  console.log(`GA profitable: ${gaProfitable.length}/${data.length} (${(100*gaProfitable.length/data.length).toFixed(1)}%)`);
  console.log(`Split profitable: ${splitProfitable.length}/${data.length} (${(100*splitProfitable.length/data.length).toFixed(1)}%)`);
  console.log(`MILP profitable: ${milpProfitable.length}/${data.length} (${(100*milpProfitable.length/data.length).toFixed(1)}%)`);

  if (gaProfitable.length > 0) {
    const profits = gaProfitable.map(r => parseWeiToEth(r.ga.net)).sort((a, b) => a - b);
    const times = gaProfitable.map(r => r.ga.timeMs).sort((a, b) => a - b);
    const swaps = gaProfitable.map(r => r.ga.swaps).sort((a, b) => a - b);

    const ethPrice = 2500; // Assume $2500/ETH

    console.log(`\nPROFIT DISTRIBUTION (${profits.length} profitable):`);
    console.log(`  Min:     ${profits[0].toFixed(4)} ETH ($${(profits[0] * ethPrice).toFixed(2)})`);
    console.log(`  P25:     ${profits[Math.floor(profits.length * 0.25)].toFixed(4)} ETH ($${(profits[Math.floor(profits.length * 0.25)] * ethPrice).toFixed(2)})`);
    console.log(`  Median:  ${profits[Math.floor(profits.length * 0.50)].toFixed(4)} ETH ($${(profits[Math.floor(profits.length * 0.50)] * ethPrice).toFixed(2)})`);
    console.log(`  P75:     ${profits[Math.floor(profits.length * 0.75)].toFixed(4)} ETH ($${(profits[Math.floor(profits.length * 0.75)] * ethPrice).toFixed(2)})`);
    console.log(`  P90:     ${profits[Math.floor(profits.length * 0.90)].toFixed(4)} ETH ($${(profits[Math.floor(profits.length * 0.90)] * ethPrice).toFixed(2)})`);
    console.log(`  Max:     ${profits[profits.length - 1].toFixed(4)} ETH ($${(profits[profits.length - 1] * ethPrice).toFixed(2)})`);
    console.log(`  Average: ${(profits.reduce((a, b) => a + b) / profits.length).toFixed(4)} ETH ($${(profits.reduce((a, b) => a + b) / profits.length * ethPrice).toFixed(2)})`);

    console.log(`\nEXECUTION TIME:`);
    console.log(`  Min:     ${times[0]} ms`);
    console.log(`  Median:  ${times[Math.floor(times.length * 0.50)]} ms`);
    console.log(`  P90:     ${times[Math.floor(times.length * 0.90)]} ms`);
    console.log(`  Max:     ${times[times.length - 1]} ms`);

    console.log(`\nROUTE COMPLEXITY (swaps):`);
    console.log(`  Min:     ${swaps[0]} swaps`);
    console.log(`  Median:  ${swaps[Math.floor(swaps.length * 0.50)]} swaps`);
    console.log(`  Average: ${(swaps.reduce((a, b) => a + b) / swaps.length).toFixed(1)} swaps`);
  }

  return {
    totalRuns: data.length,
    gaSuccessRate: gaProfitable.length / data.length,
    avgProfit: gaProfitable.length > 0
      ? gaProfitable.map(r => parseWeiToEth(r.ga.net)).reduce((a, b) => a + b) / gaProfitable.length
      : 0,
    medianProfit: gaProfitable.length > 0
      ? gaProfitable.map(r => parseWeiToEth(r.ga.net)).sort((a, b) => a - b)[Math.floor(gaProfitable.length / 2)]
      : 0,
  };
}

async function main() {
  console.log('=== SYNTHETIC vs REAL MAINNET COMPARISON ===');

  // Load synthetic results
  const syntheticPath = path.join(process.cwd(), 'benchmarks/results/results.json');
  const syntheticData = JSON.parse(fs.readFileSync(syntheticPath, 'utf-8'));

  // Load real mainnet results
  const realPath = path.join(process.cwd(), 'benchmarks/results/mainnet/results.json');

  if (!fs.existsSync(realPath)) {
    console.error(`\n❌ Real mainnet results not found at: ${realPath}`);
    console.log(`\nPlease run benchmarks first:`);
    console.log(`  npm run bench:mainnet\n`);
    process.exit(1);
  }

  const realData = JSON.parse(fs.readFileSync(realPath, 'utf-8'));

  // Analyze both datasets
  const syntheticStats = analyzeResults(syntheticData, 'SYNTHETIC TEST DATA');
  const realStats = analyzeResults(realData, 'REAL MAINNET DATA');

  // Comparison
  console.log(`\n\n=== REALITY CHECK ===\n`);

  const profitRatio = syntheticStats.avgProfit / (realStats.avgProfit || 0.001);
  const ethPrice = 2500;

  console.log(`Profit Delta:`);
  console.log(`  Synthetic avg: ${syntheticStats.avgProfit.toFixed(4)} ETH ($${(syntheticStats.avgProfit * ethPrice).toFixed(2)})`);
  console.log(`  Real avg:      ${realStats.avgProfit.toFixed(4)} ETH ($${(realStats.avgProfit * ethPrice).toFixed(2)})`);
  console.log(`  Inflation:     ${profitRatio.toFixed(1)}x too optimistic\n`);

  console.log(`Success Rate:`);
  console.log(`  Synthetic: ${(syntheticStats.gaSuccessRate * 100).toFixed(1)}%`);
  console.log(`  Real:      ${(realStats.gaSuccessRate * 100).toFixed(1)}%`);
  console.log(`  Delta:     ${((syntheticStats.gaSuccessRate - realStats.gaSuccessRate) * 100).toFixed(1)} percentage points\n`);

  // Revenue projection
  console.log(`=== REVENUE PROJECTION (at $2500/ETH) ===\n`);

  if (realStats.avgProfit > 0) {
    const opportunitiesPerDay = 5; // Conservative estimate
    const bundleInclusionRate = 0.5; // 50% inclusion
    const successfulBundlesPerDay = opportunitiesPerDay * bundleInclusionRate;
    const dailyRevenue = successfulBundlesPerDay * realStats.avgProfit * ethPrice;
    const gasConstPerBundle = 50; // $50 gas per bundle estimate

    console.log(`Assumptions:`);
    console.log(`  Opportunities/day: ${opportunitiesPerDay}`);
    console.log(`  Bundle inclusion rate: ${(bundleInclusionRate * 100).toFixed(0)}%`);
    console.log(`  Successful bundles/day: ${successfulBundlesPerDay.toFixed(1)}`);
    console.log(`  Avg gas cost/bundle: $${gasConstPerBundle}\n`);

    console.log(`Revenue:`);
    console.log(`  Gross daily: $${dailyRevenue.toFixed(2)}`);
    console.log(`  Gas costs: -$${(successfulBundlesPerDay * gasConstPerBundle).toFixed(2)}`);
    console.log(`  Net daily: $${(dailyRevenue - successfulBundlesPerDay * gasConstPerBundle).toFixed(2)}\n`);

    if (dailyRevenue - successfulBundlesPerDay * gasConstPerBundle >= 100) {
      console.log(`✅ $100/day target: ACHIEVABLE`);
    } else {
      console.log(`⚠️  $100/day target: MARGINAL (need optimization)`);
    }
  } else {
    console.log(`❌ No profitable opportunities found on real mainnet data`);
    console.log(`   GA may need significant tuning or strategy adjustment`);
  }
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
