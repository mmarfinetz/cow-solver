#!/usr/bin/env ts-node
/**
 * Analyze profitability from Tenderly validation results
 *
 * Generates comprehensive profit analysis including:
 * - Profit distribution by order size
 * - Success rates by gas regime
 * - Execution time analysis
 * - ROI projections
 * - Daily revenue estimates
 *
 * Usage:
 *   npx ts-node scripts/tenderly/analyze-profits.ts [resultsFile]
 */

import fs from 'fs';
import path from 'path';
import { logInfo, logError } from '../../src/utils/logger';

interface AnalysisResult {
  file: string;
  totalRuns: number;
  profitableRuns: number;
  successRate: number;
  profitStats: {
    avgEth: number;
    medianEth: number;
    minEth: number;
    maxEth: number;
    stdDevEth: number;
    avgUsd: number;
    medianUsd: number;
  };
  executionStats: {
    avgMs: number;
    medianMs: number;
    p95Ms: number;
    p99Ms: number;
  };
  byOrderSize: Record<
    string,
    { count: number; profitable: number; avgProfitEth: number; avgTimeMs: number }
  >;
  byGasRegime: Record<
    string,
    { count: number; profitable: number; avgProfitEth: number; avgTimeMs: number }
  >;
  revenueProjections: {
    conservative: { dailyOpportunities: number; successRate: number; dailyRevenueUsd: number };
    moderate: { dailyOpportunities: number; successRate: number; dailyRevenueUsd: number };
    aggressive: { dailyOpportunities: number; successRate: number; dailyRevenueUsd: number };
  };
}

/**
 * Parse Wei string to ETH
 */
function parseWeiToEth(weiStr: string): number {
  const isNegative = weiStr.startsWith('-');
  const absStr = isNegative ? weiStr.slice(1) : weiStr;
  const len = absStr.length;
  const ethStr = len > 18 ? absStr.slice(0, len - 18) + '.' + absStr.slice(len - 18) : '0.' + absStr.padStart(18, '0');
  const value = parseFloat(ethStr);
  return isNegative ? -value : value;
}

/**
 * Calculate median
 */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Calculate percentile
 */
function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, index)];
}

/**
 * Calculate standard deviation
 */
function stdDev(values: number[]): number {
  if (values.length === 0) return 0;
  const avg = values.reduce((sum, v) => sum + v, 0) / values.length;
  const variance = values.reduce((sum, v) => sum + Math.pow(v - avg, 2), 0) / values.length;
  return Math.sqrt(variance);
}

/**
 * Analyze validation results
 */
function analyzeResults(resultsFile: string): AnalysisResult {
  logInfo('Analyzing profitability', { file: resultsFile });

  const results = JSON.parse(fs.readFileSync(resultsFile, 'utf-8'));

  // Filter profitable runs
  const profitable = results.filter((r: any) => {
    if (r.ga.gross === '-1000000000000000000') return false;
    return parseWeiToEth(r.ga.net) > 0;
  });

  // Extract profit and time arrays
  const profits = profitable.map((r: any) => parseWeiToEth(r.ga.net));
  const times = profitable.map((r: any) => r.ga.timeMs);

  const ETH_PRICE_USD = 2500;

  // Overall stats
  const profitStats = {
    avgEth: profits.length > 0 ? profits.reduce((sum, p) => sum + p, 0) / profits.length : 0,
    medianEth: median(profits),
    minEth: profits.length > 0 ? Math.min(...profits) : 0,
    maxEth: profits.length > 0 ? Math.max(...profits) : 0,
    stdDevEth: stdDev(profits),
    avgUsd: profits.length > 0 ? (profits.reduce((sum, p) => sum + p, 0) / profits.length) * ETH_PRICE_USD : 0,
    medianUsd: median(profits) * ETH_PRICE_USD,
  };

  const executionStats = {
    avgMs: times.length > 0 ? times.reduce((sum, t) => sum + t, 0) / times.length : 0,
    medianMs: median(times),
    p95Ms: percentile(times, 95),
    p99Ms: percentile(times, 99),
  };

  // Breakdown by order size
  const byOrderSize: Record<string, any> = {};
  for (const result of results) {
    const orderSize = result.orderSizeClass || 'unknown';
    if (!byOrderSize[orderSize]) {
      byOrderSize[orderSize] = { count: 0, profitable: 0, totalProfitEth: 0, totalTimeMs: 0 };
    }
    byOrderSize[orderSize].count++;

    if (result.ga.gross !== '-1000000000000000000' && parseWeiToEth(result.ga.net) > 0) {
      byOrderSize[orderSize].profitable++;
      byOrderSize[orderSize].totalProfitEth += parseWeiToEth(result.ga.net);
    }
    byOrderSize[orderSize].totalTimeMs += result.ga.timeMs;
  }

  for (const size in byOrderSize) {
    const data = byOrderSize[size];
    byOrderSize[size] = {
      count: data.count,
      profitable: data.profitable,
      avgProfitEth: data.profitable > 0 ? data.totalProfitEth / data.profitable : 0,
      avgTimeMs: data.totalTimeMs / data.count,
    };
  }

  // Breakdown by gas regime
  const byGasRegime: Record<string, any> = {};
  for (const result of results) {
    const gasRegime = result.gasRegime || 'unknown';
    if (!byGasRegime[gasRegime]) {
      byGasRegime[gasRegime] = { count: 0, profitable: 0, totalProfitEth: 0, totalTimeMs: 0 };
    }
    byGasRegime[gasRegime].count++;

    if (result.ga.gross !== '-1000000000000000000' && parseWeiToEth(result.ga.net) > 0) {
      byGasRegime[gasRegime].profitable++;
      byGasRegime[gasRegime].totalProfitEth += parseWeiToEth(result.ga.net);
    }
    byGasRegime[gasRegime].totalTimeMs += result.ga.timeMs;
  }

  for (const regime in byGasRegime) {
    const data = byGasRegime[regime];
    byGasRegime[regime] = {
      count: data.count,
      profitable: data.profitable,
      avgProfitEth: data.profitable > 0 ? data.totalProfitEth / data.profitable : 0,
      avgTimeMs: data.totalTimeMs / data.count,
    };
  }

  // Revenue projections
  const successRate = results.length > 0 ? profitable.length / results.length : 0;

  const revenueProjections = {
    conservative: {
      dailyOpportunities: 4,
      successRate: successRate * 0.5, // 50% bundle inclusion
      dailyRevenueUsd: 4 * successRate * 0.5 * profitStats.avgUsd,
    },
    moderate: {
      dailyOpportunities: 8,
      successRate: successRate * 0.5,
      dailyRevenueUsd: 8 * successRate * 0.5 * profitStats.avgUsd,
    },
    aggressive: {
      dailyOpportunities: 12,
      successRate: successRate * 0.6, // Better bundle inclusion
      dailyRevenueUsd: 12 * successRate * 0.6 * profitStats.avgUsd,
    },
  };

  return {
    file: resultsFile,
    totalRuns: results.length,
    profitableRuns: profitable.length,
    successRate: successRate * 100,
    profitStats,
    executionStats,
    byOrderSize,
    byGasRegime,
    revenueProjections,
  };
}

/**
 * Print analysis report
 */
function printReport(analysis: AnalysisResult): void {
  console.log('\n' + '='.repeat(70));
  console.log('TENDERLY PROFITABILITY ANALYSIS');
  console.log('='.repeat(70));
  console.log(`Results file: ${path.basename(analysis.file)}`);
  console.log(`Total runs:   ${analysis.totalRuns}`);
  console.log(`Profitable:   ${analysis.profitableRuns} (${analysis.successRate.toFixed(1)}%)`);
  console.log('='.repeat(70));

  console.log('\n📊 PROFIT STATISTICS\n');
  console.log(`Average profit:     ${analysis.profitStats.avgEth.toFixed(4)} ETH ($${analysis.profitStats.avgUsd.toFixed(2)})`);
  console.log(`Median profit:      ${analysis.profitStats.medianEth.toFixed(4)} ETH ($${analysis.profitStats.medianUsd.toFixed(2)})`);
  console.log(`Min profit:         ${analysis.profitStats.minEth.toFixed(4)} ETH`);
  console.log(`Max profit:         ${analysis.profitStats.maxEth.toFixed(4)} ETH`);
  console.log(`Std deviation:      ${analysis.profitStats.stdDevEth.toFixed(4)} ETH`);

  console.log('\n⚡ EXECUTION STATISTICS\n');
  console.log(`Average time:       ${analysis.executionStats.avgMs.toFixed(0)} ms`);
  console.log(`Median time:        ${analysis.executionStats.medianMs.toFixed(0)} ms`);
  console.log(`95th percentile:    ${analysis.executionStats.p95Ms.toFixed(0)} ms`);
  console.log(`99th percentile:    ${analysis.executionStats.p99Ms.toFixed(0)} ms`);

  console.log('\n📏 BREAKDOWN BY ORDER SIZE\n');
  for (const [size, data] of Object.entries(analysis.byOrderSize)) {
    console.log(`${size.toUpperCase()}:`);
    console.log(`  Total:       ${data.count} runs`);
    console.log(`  Profitable:  ${data.profitable} (${((data.profitable / data.count) * 100).toFixed(1)}%)`);
    console.log(`  Avg profit:  ${data.avgProfitEth.toFixed(4)} ETH ($${(data.avgProfitEth * 2500).toFixed(2)})`);
    console.log(`  Avg time:    ${data.avgTimeMs.toFixed(0)} ms\n`);
  }

  console.log('⛽ BREAKDOWN BY GAS REGIME\n');
  for (const [regime, data] of Object.entries(analysis.byGasRegime)) {
    console.log(`${regime.toUpperCase()}:`);
    console.log(`  Total:       ${data.count} runs`);
    console.log(`  Profitable:  ${data.profitable} (${((data.profitable / data.count) * 100).toFixed(1)}%)`);
    console.log(`  Avg profit:  ${data.avgProfitEth.toFixed(4)} ETH ($${(data.avgProfitEth * 2500).toFixed(2)})`);
    console.log(`  Avg time:    ${data.avgTimeMs.toFixed(0)} ms\n`);
  }

  console.log('💰 REVENUE PROJECTIONS\n');

  const proj = analysis.revenueProjections;

  console.log('CONSERVATIVE (4 opportunities/day, 50% bundle inclusion):');
  console.log(`  Success rate:   ${(proj.conservative.successRate * 100).toFixed(1)}%`);
  console.log(`  Daily revenue:  $${proj.conservative.dailyRevenueUsd.toFixed(2)}`);
  console.log(`  Monthly:        $${(proj.conservative.dailyRevenueUsd * 30).toFixed(2)}`);
  console.log(`  Annual:         $${(proj.conservative.dailyRevenueUsd * 365).toFixed(2)}\n`);

  console.log('MODERATE (8 opportunities/day, 50% bundle inclusion):');
  console.log(`  Success rate:   ${(proj.moderate.successRate * 100).toFixed(1)}%`);
  console.log(`  Daily revenue:  $${proj.moderate.dailyRevenueUsd.toFixed(2)}`);
  console.log(`  Monthly:        $${(proj.moderate.dailyRevenueUsd * 30).toFixed(2)}`);
  console.log(`  Annual:         $${(proj.moderate.dailyRevenueUsd * 365).toFixed(2)}\n`);

  console.log('AGGRESSIVE (12 opportunities/day, 60% bundle inclusion):');
  console.log(`  Success rate:   ${(proj.aggressive.successRate * 100).toFixed(1)}%`);
  console.log(`  Daily revenue:  $${proj.aggressive.dailyRevenueUsd.toFixed(2)}`);
  console.log(`  Monthly:        $${(proj.aggressive.dailyRevenueUsd * 30).toFixed(2)}`);
  console.log(`  Annual:         $${(proj.aggressive.dailyRevenueUsd * 365).toFixed(2)}\n`);

  console.log('='.repeat(70));

  // Decision guidance
  console.log('\n🎯 DECISION GUIDANCE\n');

  const avgProfit = analysis.profitStats.avgUsd;
  const moderateRevenue = proj.moderate.dailyRevenueUsd;

  if (avgProfit > 250 && moderateRevenue > 200) {
    console.log('✅ STRONG GO - Excellent profit potential');
    console.log('   Recommendation: Proceed with full production infrastructure');
    console.log('   Expected timeline: 6-10 weeks to profitability');
    console.log('   Focus areas: Execution speed, bundle optimization\n');
  } else if (avgProfit > 100 && moderateRevenue > 100) {
    console.log('✅ GO - Good profit potential');
    console.log('   Recommendation: Proceed with production, optimize for volume');
    console.log('   Expected timeline: 8-12 weeks to profitability');
    console.log('   Focus areas: Lower thresholds, faster scanning, multi-pool\n');
  } else if (avgProfit > 50 && moderateRevenue > 50) {
    console.log('⚠️  CONDITIONAL - Marginal but workable');
    console.log('   Recommendation: Optimize GA speed first, then consider production');
    console.log('   Expected timeline: 12-16 weeks with significant optimization');
    console.log('   Alternative: Pivot to CoW Protocol solver (better ROI)\n');
  } else {
    console.log('❌ NO GO - Below viable threshold');
    console.log('   Recommendation: Focus on CoW Protocol solver instead');
    console.log('   MEV arbitrage not profitable enough with current setup');
    console.log('   CoW solver has guaranteed revenue from protocol fees\n');
  }

  console.log('='.repeat(70) + '\n');
}

/**
 * Main execution
 */
async function main() {
  const resultsFile =
    process.argv[2] ||
    (() => {
      // Find most recent results file
      const resultsDir = path.join(__dirname, '../../benchmarks/results');
      const files = fs.readdirSync(resultsDir).filter(f => f.startsWith('tenderly-'));

      if (files.length === 0) {
        console.error('Error: No Tenderly results files found');
        console.log('\nRun validation first:');
        console.log('  npx ts-node scripts/tenderly/validate-mainnet.ts --quick\n');
        process.exit(1);
      }

      // Sort by modification time, most recent first
      const sorted = files
        .map(f => ({ file: f, time: fs.statSync(path.join(resultsDir, f)).mtimeMs }))
        .sort((a, b) => b.time - a.time);

      return path.join(resultsDir, sorted[0].file);
    })();

  if (!fs.existsSync(resultsFile)) {
    console.error(`Error: Results file not found: ${resultsFile}`);
    process.exit(1);
  }

  console.log(`\nAnalyzing: ${resultsFile}\n`);

  const analysis = analyzeResults(resultsFile);
  printReport(analysis);

  // Save analysis
  const analysisFile = resultsFile.replace('.json', '-analysis.json');
  fs.writeFileSync(analysisFile, JSON.stringify(analysis, null, 2));

  console.log(`📊 Analysis saved: ${analysisFile}\n`);
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      logError('Analysis failed', error);
      console.error('\n❌ Analysis failed:', error.message);
      process.exit(1);
    });
}

export { analyzeResults };
