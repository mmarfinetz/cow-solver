#!/usr/bin/env ts-node
/**
 * Compare synthetic benchmark results with Tenderly mainnet validation results
 *
 * Shows the reality check: how much did profits deflate from synthetic to real data?
 *
 * Usage:
 *   npx ts-node scripts/tenderly/compare-results.ts [tenderlyResultsFile] [syntheticResultsFile]
 */

import fs from 'fs';
import path from 'path';

interface ComparisonResult {
  synthetic: ResultStats;
  tenderly: ResultStats;
  deflationFactor: number;
  successRateChange: number;
  executionTimeChange: number;
}

interface ResultStats {
  totalRuns: number;
  profitableRuns: number;
  successRate: number;
  avgProfitEth: number;
  avgProfitUsd: number;
  medianProfitEth: number;
  avgExecutionTimeMs: number;
}

function parseWeiToEth(weiStr: string): number {
  const isNegative = weiStr.startsWith('-');
  const absStr = isNegative ? weiStr.slice(1) : weiStr;
  const len = absStr.length;
  const ethStr = len > 18 ? absStr.slice(0, len - 18) + '.' + absStr.slice(len - 18) : '0.' + absStr.padStart(18, '0');
  const value = parseFloat(ethStr);
  return isNegative ? -value : value;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function analyzeResultsFile(filePath: string): ResultStats {
  const results = JSON.parse(fs.readFileSync(filePath, 'utf-8'));

  const profitable = results.filter((r: any) => {
    if (r.ga.gross === '-1000000000000000000') return false;
    return parseWeiToEth(r.ga.net) > 0;
  });

  const profits = profitable.map((r: any) => parseWeiToEth(r.ga.net));
  const times = profitable.map((r: any) => r.ga.timeMs);

  const ETH_PRICE_USD = 2500;

  return {
    totalRuns: results.length,
    profitableRuns: profitable.length,
    successRate: results.length > 0 ? (profitable.length / results.length) * 100 : 0,
    avgProfitEth: profits.length > 0 ? profits.reduce((sum, p) => sum + p, 0) / profits.length : 0,
    avgProfitUsd: profits.length > 0 ? (profits.reduce((sum, p) => sum + p, 0) / profits.length) * ETH_PRICE_USD : 0,
    medianProfitEth: median(profits),
    avgExecutionTimeMs: times.length > 0 ? times.reduce((sum, t) => sum + t, 0) / times.length : 0,
  };
}

function compareResults(tenderlyFile: string, syntheticFile: string): ComparisonResult {
  const tenderly = analyzeResultsFile(tenderlyFile);
  const synthetic = analyzeResultsFile(syntheticFile);

  const deflationFactor = synthetic.avgProfitUsd > 0 ? synthetic.avgProfitUsd / tenderly.avgProfitUsd : 0;
  const successRateChange = synthetic.successRate > 0 ? ((tenderly.successRate - synthetic.successRate) / synthetic.successRate) * 100 : 0;
  const executionTimeChange = synthetic.avgExecutionTimeMs > 0 ? ((tenderly.avgExecutionTimeMs - synthetic.avgExecutionTimeMs) / synthetic.avgExecutionTimeMs) * 100 : 0;

  return {
    synthetic,
    tenderly,
    deflationFactor,
    successRateChange,
    executionTimeChange,
  };
}

function printComparison(comparison: ComparisonResult): void {
  console.log('\n' + '='.repeat(80));
  console.log('SYNTHETIC vs TENDERLY MAINNET COMPARISON');
  console.log('='.repeat(80));

  console.log('\n📊 DATASET STATISTICS\n');
  console.log('                          SYNTHETIC         TENDERLY          CHANGE');
  console.log('-'.repeat(80));
  console.log(`Total runs:              ${comparison.synthetic.totalRuns.toString().padEnd(17)} ${comparison.tenderly.totalRuns.toString().padEnd(17)} -`);
  console.log(`Profitable runs:         ${comparison.synthetic.profitableRuns.toString().padEnd(17)} ${comparison.tenderly.profitableRuns.toString().padEnd(17)} -`);
  console.log(`Success rate:            ${comparison.synthetic.successRate.toFixed(1)}%`.padEnd(18) + `${comparison.tenderly.successRate.toFixed(1)}%`.padEnd(18) + `${comparison.successRateChange >= 0 ? '+' : ''}${comparison.successRateChange.toFixed(1)}%`);

  console.log('\n💰 PROFIT COMPARISON\n');
  console.log('                          SYNTHETIC         TENDERLY          DEFLATION');
  console.log('-'.repeat(80));
  console.log(`Avg profit (ETH):        ${comparison.synthetic.avgProfitEth.toFixed(4)}`.padEnd(18) + `${comparison.tenderly.avgProfitEth.toFixed(4)}`.padEnd(18) + `${comparison.deflationFactor.toFixed(1)}x`);
  console.log(`Avg profit (USD):        $${comparison.synthetic.avgProfitUsd.toFixed(2)}`.padEnd(18) + `$${comparison.tenderly.avgProfitUsd.toFixed(2)}`.padEnd(18) + `${comparison.deflationFactor.toFixed(1)}x`);
  console.log(`Median profit (ETH):     ${comparison.synthetic.medianProfitEth.toFixed(4)}`.padEnd(18) + `${comparison.tenderly.medianProfitEth.toFixed(4)}`.padEnd(18) + `-`);

  console.log('\n⚡ EXECUTION TIME\n');
  console.log('                          SYNTHETIC         TENDERLY          CHANGE');
  console.log('-'.repeat(80));
  console.log(`Avg execution time:      ${comparison.synthetic.avgExecutionTimeMs.toFixed(0)} ms`.padEnd(18) + `${comparison.tenderly.avgExecutionTimeMs.toFixed(0)} ms`.padEnd(18) + `${comparison.executionTimeChange >= 0 ? '+' : ''}${comparison.executionTimeChange.toFixed(1)}%`);

  console.log('\n' + '='.repeat(80));

  console.log('\n🔍 REALITY CHECK\n');

  const deflation = comparison.deflationFactor;

  if (deflation > 100) {
    console.log(`⚠️  EXTREME DEFLATION: Synthetic profits were ${deflation.toFixed(0)}x higher than reality!`);
    console.log('   Synthetic data used heavily misaligned prices for testing purposes.');
    console.log('   This is expected and validates the need for real mainnet validation.\n');
  } else if (deflation > 10) {
    console.log(`⚠️  SIGNIFICANT DEFLATION: Synthetic profits were ${deflation.toFixed(1)}x higher than reality.`);
    console.log('   Real mainnet conditions have much tighter spreads.\n');
  } else if (deflation > 2) {
    console.log(`✓ MODERATE DEFLATION: Synthetic profits were ${deflation.toFixed(1)}x higher than reality.`);
    console.log('  This is typical for arbitrage - real spreads are narrower.\n');
  } else {
    console.log(`✓ REALISTIC: Synthetic and real profits are similar (${deflation.toFixed(1)}x).`);
    console.log('  Synthetic test data was well-calibrated.\n');
  }

  console.log('📈 BUSINESS IMPLICATIONS\n');

  const syntheticDaily = comparison.synthetic.avgProfitUsd * 5; // Assuming 5 opps/day
  const tenderlyDaily = comparison.tenderly.avgProfitUsd * 5;

  console.log(`Synthetic projection:     $${syntheticDaily.toFixed(0)}/day (5 opportunities × $${comparison.synthetic.avgProfitUsd.toFixed(0)})`);
  console.log(`Real mainnet projection:  $${tenderlyDaily.toFixed(0)}/day (5 opportunities × $${comparison.tenderly.avgProfitUsd.toFixed(0)})`);
  console.log(`Reality adjustment:       ${deflation.toFixed(1)}x lower than synthetic tests\n`);

  if (tenderlyDaily > 100) {
    console.log('✅ CONCLUSION: Real mainnet profits meet or exceed $100/day target!');
    console.log('   Recommendation: Proceed with production deployment.\n');
  } else {
    console.log('⚠️  CONCLUSION: Real mainnet profits below $100/day target.');
    console.log(`   Would need ${Math.ceil(100 / comparison.tenderly.avgProfitUsd)} opportunities/day to reach target.`);
    console.log('   Recommendation: Optimize or consider alternative strategies.\n');
  }

  console.log('='.repeat(80) + '\n');
}

async function main() {
  const args = process.argv.slice(2);

  // Find default files if not specified
  const resultsDir = path.join(__dirname, '../../benchmarks/results');

  let tenderlyFile = args[0];
  let syntheticFile = args[1];

  // Auto-detect Tenderly results
  if (!tenderlyFile) {
    const tenderlyFiles = fs.readdirSync(resultsDir).filter(f => f.startsWith('tenderly-'));
    if (tenderlyFiles.length === 0) {
      console.error('Error: No Tenderly results found. Run validation first:');
      console.log('  npx ts-node scripts/tenderly/validate-mainnet.ts --quick\n');
      process.exit(1);
    }
    const sorted = tenderlyFiles
      .map(f => ({ file: f, time: fs.statSync(path.join(resultsDir, f)).mtimeMs }))
      .sort((a, b) => b.time - a.time);
    tenderlyFile = path.join(resultsDir, sorted[0].file);
  }

  // Auto-detect synthetic results
  if (!syntheticFile) {
    const syntheticPath = path.join(resultsDir, 'results.json');
    if (fs.existsSync(syntheticPath)) {
      syntheticFile = syntheticPath;
    } else {
      console.error('Error: Synthetic results file not found at benchmarks/results/results.json');
      process.exit(1);
    }
  }

  // Validate files exist
  if (!fs.existsSync(tenderlyFile)) {
    console.error(`Error: Tenderly results file not found: ${tenderlyFile}`);
    process.exit(1);
  }

  if (!fs.existsSync(syntheticFile)) {
    console.error(`Error: Synthetic results file not found: ${syntheticFile}`);
    process.exit(1);
  }

  console.log(`\nComparing results:`);
  console.log(`  Tenderly:  ${path.basename(tenderlyFile)}`);
  console.log(`  Synthetic: ${path.basename(syntheticFile)}\n`);

  const comparison = compareResults(tenderlyFile, syntheticFile);
  printComparison(comparison);

  // Save comparison
  const comparisonFile = path.join(
    __dirname,
    `../../data/comparison-${Date.now()}.json`
  );
  fs.mkdirSync(path.dirname(comparisonFile), { recursive: true });
  fs.writeFileSync(comparisonFile, JSON.stringify(comparison, null, 2));

  console.log(`📊 Comparison saved: ${comparisonFile}\n`);
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('\n❌ Comparison failed:', error.message);
      process.exit(1);
    });
}

export { compareResults };
