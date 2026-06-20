#!/usr/bin/env ts-node
/**
 * CoW Orderflow Analysis Script
 *
 * Analyzes recorded auction data to extract insights about:
 * - Token pair frequencies and volumes
 * - Liquidity patterns across DEXes
 * - Order sizes and distributions
 * - Win/loss patterns
 * - Market microstructure
 *
 * Usage:
 *   npm run cow:research               # Full analysis
 *   npm run cow:research -- --pairs    # Token pair analysis only
 *   npm run cow:research -- --whales   # Large order analysis
 *   npm run cow:research -- --wins     # Win rate analysis
 */

import * as fs from 'fs';
import * as path from 'path';
import { AuctionSummary, OrderRecord, LiquidityRecord } from './OrderflowRecorder';

const DATA_DIR = process.env.RESEARCH_DATA_DIR || 'data/research';

interface AnalysisResult {
  dateRange: { start: string; end: string };
  networks: string[];

  // Volume metrics
  totalAuctions: number;
  totalOrders: number;
  totalLiquiditySources: number;

  // Token pairs
  tokenPairAnalysis: TokenPairAnalysis;

  // Order size distribution
  orderSizeDistribution: OrderSizeDistribution;

  // Liquidity analysis
  liquidityAnalysis: LiquidityAnalysis;

  // Owner/whale analysis
  ownerAnalysis: OwnerAnalysis;

  // Win/loss patterns
  outcomeAnalysis: OutcomeAnalysis;

  // Time patterns
  timeAnalysis: TimeAnalysis;
}

interface TokenPairAnalysis {
  uniquePairs: number;
  topPairsByVolume: Array<{
    pair: string;
    sellToken: string;
    buyToken: string;
    orderCount: number;
    totalSellVolume: string;
    totalBuyVolume: string;
  }>;
  topPairsByFrequency: Array<{
    pair: string;
    count: number;
    percentage: number;
  }>;
}

interface OrderSizeDistribution {
  // Buckets: tiny (<$100), small ($100-$1k), medium ($1k-$10k), large ($10k-$100k), whale (>$100k)
  buckets: Record<string, number>;
  avgOrderCount: number;
  maxOrdersInAuction: number;
  partiallyFillablePercent: number;
  sellVsBuyRatio: number; // sell orders / total
}

interface LiquidityAnalysis {
  protocolDistribution: Record<string, number>;
  avgPoolsPerAuction: number;
  topPoolsByUsage: Array<{
    address: string;
    protocol: string;
    tokens: string[];
    usageCount: number;
  }>;
  gasEfficiency: Record<
    string,
    {
      avgGasEstimate: number;
      medianGasEstimate: number;
    }
  >;
}

interface OwnerAnalysis {
  uniqueOwners: number;
  topOwnersByVolume: Array<{
    owner: string;
    orderCount: number;
    totalSellVolume: string;
    uniquePairs: number;
  }>;
  repeatOwnerPercent: number; // % of orders from repeat users
  ownerConcentration: number; // Gini coefficient or similar
}

interface OutcomeAnalysis {
  winRate: number;
  outcomeDistribution: Record<string, number>;
  winsByTokenPair: Array<{
    pair: string;
    wins: number;
    total: number;
    winRate: number;
  }>;
  winsByOrderSize: Record<string, number>;
  avgSolveTimeWins: number;
  avgSolveTimeLosses: number;
}

interface TimeAnalysis {
  hourlyDistribution: number[]; // 24 buckets
  dailyDistribution: number[]; // 7 buckets (0=Sunday)
  peakHours: number[]; // top 3 hours
  auctionFrequencyPerMinute: number;
}

// === Analysis Functions ===

async function loadAllData(
  networks: string[] = ['arbitrum-one', 'mainnet', 'base', 'gnosis']
): Promise<{
  summaries: AuctionSummary[];
  orders: OrderRecord[];
  liquidity: LiquidityRecord[];
  outcomes: Array<{ auctionId: string; kind: string; won: boolean }>;
}> {
  const summaries: AuctionSummary[] = [];
  const orders: OrderRecord[] = [];
  const liquidity: LiquidityRecord[] = [];
  const outcomes: Array<{ auctionId: string; kind: string; won: boolean }> = [];

  for (const network of networks) {
    const networkDir = path.join(DATA_DIR, network);
    if (!fs.existsSync(networkDir)) continue;

    const dates = await fs.promises.readdir(networkDir);
    for (const date of dates) {
      if (!date.match(/^\d{4}-\d{2}-\d{2}$/)) continue;

      const dateDir = path.join(networkDir, date);
      const auctions = await fs.promises.readdir(dateDir);

      for (const auctionId of auctions) {
        if (auctionId.endsWith('.csv')) continue;
        const auctionDir = path.join(dateDir, auctionId);

        try {
          const stats = await fs.promises.stat(auctionDir);
          if (!stats.isDirectory()) continue;

          // Load summary
          const summaryPath = path.join(auctionDir, 'summary.json');
          if (fs.existsSync(summaryPath)) {
            const data = JSON.parse(await fs.promises.readFile(summaryPath, 'utf8'));
            summaries.push(data);
          }

          // Load orders
          const ordersPath = path.join(auctionDir, 'orders.json');
          if (fs.existsSync(ordersPath)) {
            const data = JSON.parse(await fs.promises.readFile(ordersPath, 'utf8'));
            orders.push(...data);
          }

          // Load liquidity
          const liquidityPath = path.join(auctionDir, 'liquidity.json');
          if (fs.existsSync(liquidityPath)) {
            const data = JSON.parse(await fs.promises.readFile(liquidityPath, 'utf8'));
            liquidity.push(...data);
          }

          // Load outcome
          const outcomePath = path.join(auctionDir, 'outcome.json');
          if (fs.existsSync(outcomePath)) {
            const data = JSON.parse(await fs.promises.readFile(outcomePath, 'utf8'));
            outcomes.push({
              auctionId: data.auctionId,
              kind: data.kind,
              won: data.won,
            });
          }
        } catch (err) {
          // Skip malformed data
          console.warn(`Skipping ${auctionDir}: ${(err as Error).message}`);
        }
      }
    }
  }

  return { summaries, orders, liquidity, outcomes };
}

function analyzeTokenPairs(orders: OrderRecord[]): TokenPairAnalysis {
  const pairStats = new Map<
    string,
    {
      sellToken: string;
      buyToken: string;
      count: number;
      sellVolume: bigint;
      buyVolume: bigint;
    }
  >();

  for (const order of orders) {
    const existing = pairStats.get(order.tokenPair) || {
      sellToken: order.sellToken,
      buyToken: order.buyToken,
      count: 0,
      sellVolume: 0n,
      buyVolume: 0n,
    };

    existing.count++;
    try {
      existing.sellVolume += BigInt(order.sellAmount);
      existing.buyVolume += BigInt(order.buyAmount);
    } catch {
      // Skip invalid amounts
    }
    pairStats.set(order.tokenPair, existing);
  }

  const sortedByVolume = Array.from(pairStats.entries())
    .sort((a, b) => {
      const aVol = a[1].sellVolume + a[1].buyVolume;
      const bVol = b[1].sellVolume + b[1].buyVolume;
      return bVol > aVol ? 1 : -1;
    })
    .slice(0, 20);

  const sortedByFrequency = Array.from(pairStats.entries())
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 20);

  return {
    uniquePairs: pairStats.size,
    topPairsByVolume: sortedByVolume.map(([pair, stats]) => ({
      pair,
      sellToken: stats.sellToken,
      buyToken: stats.buyToken,
      orderCount: stats.count,
      totalSellVolume: stats.sellVolume.toString(),
      totalBuyVolume: stats.buyVolume.toString(),
    })),
    topPairsByFrequency: sortedByFrequency.map(([pair, stats]) => ({
      pair,
      count: stats.count,
      percentage: (stats.count / orders.length) * 100,
    })),
  };
}

function analyzeOrderSizes(orders: OrderRecord[]): OrderSizeDistribution {
  let sellOrders = 0;
  let partiallyFillable = 0;
  const auctionOrderCounts = new Map<string, number>();

  for (const order of orders) {
    if (order.kind === 'sell') sellOrders++;
    if (order.partiallyFillable) partiallyFillable++;

    const count = auctionOrderCounts.get(order.auctionId) || 0;
    auctionOrderCounts.set(order.auctionId, count + 1);
  }

  const counts = Array.from(auctionOrderCounts.values());
  const avgOrderCount = counts.length > 0 ? counts.reduce((a, b) => a + b, 0) / counts.length : 0;
  const maxOrdersInAuction = counts.length > 0 ? Math.max(...counts) : 0;

  return {
    buckets: {}, // Would need USD prices to calculate
    avgOrderCount,
    maxOrdersInAuction,
    partiallyFillablePercent: orders.length > 0 ? (partiallyFillable / orders.length) * 100 : 0,
    sellVsBuyRatio: orders.length > 0 ? sellOrders / orders.length : 0,
  };
}

function analyzeLiquidity(liquidity: LiquidityRecord[]): LiquidityAnalysis {
  const protocolCounts = new Map<string, number>();
  const poolUsage = new Map<string, { protocol: string; tokens: string[]; count: number }>();
  const gasEstimates = new Map<string, number[]>();

  for (const liq of liquidity) {
    // Protocol counts
    protocolCounts.set(liq.kind, (protocolCounts.get(liq.kind) || 0) + 1);

    // Pool usage
    if (liq.address) {
      const existing = poolUsage.get(liq.address) || {
        protocol: liq.kind,
        tokens: liq.tokens,
        count: 0,
      };
      existing.count++;
      poolUsage.set(liq.address, existing);
    }

    // Gas estimates
    const gasEst = parseInt(liq.gasEstimate, 10);
    if (!isNaN(gasEst)) {
      const estimates = gasEstimates.get(liq.kind) || [];
      estimates.push(gasEst);
      gasEstimates.set(liq.kind, estimates);
    }
  }

  // Calculate gas efficiency per protocol
  const gasEfficiency: LiquidityAnalysis['gasEfficiency'] = {};
  for (const [protocol, estimates] of gasEstimates) {
    const sorted = estimates.sort((a, b) => a - b);
    const avg = estimates.reduce((a, b) => a + b, 0) / estimates.length;
    const median = sorted[Math.floor(sorted.length / 2)];
    gasEfficiency[protocol] = { avgGasEstimate: avg, medianGasEstimate: median };
  }

  return {
    protocolDistribution: Object.fromEntries(protocolCounts),
    avgPoolsPerAuction: 0, // Would need to group by auction
    topPoolsByUsage: Array.from(poolUsage.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 20)
      .map(([address, data]) => ({
        address,
        protocol: data.protocol,
        tokens: data.tokens,
        usageCount: data.count,
      })),
    gasEfficiency,
  };
}

function analyzeOwners(orders: OrderRecord[]): OwnerAnalysis {
  const ownerStats = new Map<
    string,
    {
      orderCount: number;
      sellVolume: bigint;
      uniquePairs: Set<string>;
    }
  >();

  for (const order of orders) {
    const existing = ownerStats.get(order.owner) || {
      orderCount: 0,
      sellVolume: 0n,
      uniquePairs: new Set(),
    };

    existing.orderCount++;
    try {
      existing.sellVolume += BigInt(order.sellAmount);
    } catch {
      // Skip
    }
    existing.uniquePairs.add(order.tokenPair);
    ownerStats.set(order.owner, existing);
  }

  const repeatOwners = Array.from(ownerStats.values()).filter((s) => s.orderCount > 1);
  const repeatOrderCount = repeatOwners.reduce((sum, s) => sum + s.orderCount, 0);

  return {
    uniqueOwners: ownerStats.size,
    topOwnersByVolume: Array.from(ownerStats.entries())
      .sort((a, b) => (b[1].sellVolume > a[1].sellVolume ? 1 : -1))
      .slice(0, 20)
      .map(([owner, stats]) => ({
        owner: `${owner.slice(0, 6)}...${owner.slice(-4)}`, // Truncate for privacy
        orderCount: stats.orderCount,
        totalSellVolume: stats.sellVolume.toString(),
        uniquePairs: stats.uniquePairs.size,
      })),
    repeatOwnerPercent: orders.length > 0 ? (repeatOrderCount / orders.length) * 100 : 0,
    ownerConcentration: 0, // Would need more sophisticated calculation
  };
}

function analyzeOutcomes(
  summaries: AuctionSummary[],
  outcomes: Array<{ auctionId: string; kind: string; won: boolean }>
): OutcomeAnalysis {
  const outcomeMap = new Map(outcomes.map((o) => [o.auctionId, o]));
  const kindCounts = new Map<string, number>();

  let wins = 0;
  let winSolveTimeSum = 0;
  let winSolveTimeCount = 0;
  let lossSolveTimeSum = 0;
  let lossSolveTimeCount = 0;

  for (const outcome of outcomes) {
    kindCounts.set(outcome.kind, (kindCounts.get(outcome.kind) || 0) + 1);
    if (outcome.won) wins++;

    const summary = summaries.find((s) => s.auctionId === outcome.auctionId);
    if (summary?.solveTimeMs) {
      if (outcome.won) {
        winSolveTimeSum += summary.solveTimeMs;
        winSolveTimeCount++;
      } else {
        lossSolveTimeSum += summary.solveTimeMs;
        lossSolveTimeCount++;
      }
    }
  }

  return {
    winRate: outcomes.length > 0 ? (wins / outcomes.length) * 100 : 0,
    outcomeDistribution: Object.fromEntries(kindCounts),
    winsByTokenPair: [], // Would need to correlate with orders
    winsByOrderSize: {},
    avgSolveTimeWins: winSolveTimeCount > 0 ? winSolveTimeSum / winSolveTimeCount : 0,
    avgSolveTimeLosses: lossSolveTimeCount > 0 ? lossSolveTimeSum / lossSolveTimeCount : 0,
  };
}

function analyzeTime(summaries: AuctionSummary[]): TimeAnalysis {
  const hourly = new Array(24).fill(0);
  const daily = new Array(7).fill(0);

  for (const summary of summaries) {
    const date = new Date(summary.timestamp);
    hourly[date.getUTCHours()]++;
    daily[date.getUTCDay()]++;
  }

  // Find peak hours
  const peakHours = hourly
    .map((count, hour) => ({ hour, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
    .map((x) => x.hour);

  // Calculate frequency
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const summary of summaries) {
    const ts = new Date(summary.timestamp).getTime();
    minTs = Math.min(minTs, ts);
    maxTs = Math.max(maxTs, ts);
  }
  const durationMinutes = (maxTs - minTs) / (1000 * 60);
  const frequency = durationMinutes > 0 ? summaries.length / durationMinutes : 0;

  return {
    hourlyDistribution: hourly,
    dailyDistribution: daily,
    peakHours,
    auctionFrequencyPerMinute: frequency,
  };
}

// === Main ===

async function main(): Promise<void> {
  console.log('\n=== CoW Orderflow Analysis ===\n');

  const args = process.argv.slice(2);
  const pairsOnly = args.includes('--pairs');
  const whalesOnly = args.includes('--whales');
  const winsOnly = args.includes('--wins');
  const fullAnalysis = !pairsOnly && !whalesOnly && !winsOnly;

  console.log(`Loading data from ${DATA_DIR}...`);
  const { summaries, orders, liquidity, outcomes } = await loadAllData();

  console.log(`Loaded: ${summaries.length} auctions, ${orders.length} orders, ${liquidity.length} liquidity sources, ${outcomes.length} outcomes\n`);

  if (summaries.length === 0) {
    console.log('No data found. Enable recording with ORDERFLOW_RESEARCH_ENABLED=true');
    console.log('Or AUCTION_LOGGING_ENABLED=true and wait for auctions to come in.\n');
    return;
  }

  // Date range
  const timestamps = summaries.map((s) => s.timestamp).sort();
  console.log(`Date range: ${timestamps[0]} to ${timestamps[timestamps.length - 1]}`);
  console.log(`Networks: ${[...new Set(summaries.map((s) => s.network))].join(', ')}\n`);

  if (fullAnalysis || pairsOnly) {
    console.log('--- Token Pair Analysis ---');
    const pairAnalysis = analyzeTokenPairs(orders);
    console.log(`Unique pairs: ${pairAnalysis.uniquePairs}`);
    console.log('\nTop 10 pairs by frequency:');
    for (const pair of pairAnalysis.topPairsByFrequency.slice(0, 10)) {
      console.log(`  ${pair.pair}: ${pair.count} orders (${pair.percentage.toFixed(1)}%)`);
    }
    console.log('\nTop 10 pairs by volume:');
    for (const pair of pairAnalysis.topPairsByVolume.slice(0, 10)) {
      console.log(`  ${pair.pair}: ${pair.orderCount} orders`);
    }
    console.log();
  }

  if (fullAnalysis) {
    console.log('--- Order Size Distribution ---');
    const sizeAnalysis = analyzeOrderSizes(orders);
    console.log(`Avg orders per auction: ${sizeAnalysis.avgOrderCount.toFixed(1)}`);
    console.log(`Max orders in single auction: ${sizeAnalysis.maxOrdersInAuction}`);
    console.log(`Partially fillable: ${sizeAnalysis.partiallyFillablePercent.toFixed(1)}%`);
    console.log(`Sell vs Buy ratio: ${(sizeAnalysis.sellVsBuyRatio * 100).toFixed(1)}% sell orders`);
    console.log();
  }

  if (fullAnalysis) {
    console.log('--- Liquidity Analysis ---');
    const liqAnalysis = analyzeLiquidity(liquidity);
    console.log('Protocol distribution:');
    for (const [protocol, count] of Object.entries(liqAnalysis.protocolDistribution).sort(
      (a, b) => b[1] - a[1]
    )) {
      console.log(`  ${protocol}: ${count} (${((count / liquidity.length) * 100).toFixed(1)}%)`);
    }
    console.log('\nGas efficiency by protocol:');
    for (const [protocol, gas] of Object.entries(liqAnalysis.gasEfficiency)) {
      console.log(
        `  ${protocol}: avg=${gas.avgGasEstimate.toFixed(0)}, median=${gas.medianGasEstimate}`
      );
    }
    console.log();
  }

  if (fullAnalysis || whalesOnly) {
    console.log('--- Owner Analysis ---');
    const ownerAnalysis = analyzeOwners(orders);
    console.log(`Unique owners: ${ownerAnalysis.uniqueOwners}`);
    console.log(`Repeat owner %: ${ownerAnalysis.repeatOwnerPercent.toFixed(1)}%`);
    console.log('\nTop 10 owners by volume:');
    for (const owner of ownerAnalysis.topOwnersByVolume.slice(0, 10)) {
      console.log(
        `  ${owner.owner}: ${owner.orderCount} orders, ${owner.uniquePairs} pairs`
      );
    }
    console.log();
  }

  if (fullAnalysis || winsOnly) {
    console.log('--- Outcome Analysis ---');
    const outcomeAnalysis = analyzeOutcomes(summaries, outcomes);
    console.log(`Overall win rate: ${outcomeAnalysis.winRate.toFixed(2)}%`);
    console.log('Outcome distribution:');
    for (const [kind, count] of Object.entries(outcomeAnalysis.outcomeDistribution).sort(
      (a, b) => b[1] - a[1]
    )) {
      console.log(`  ${kind}: ${count}`);
    }
    console.log(`Avg solve time (wins): ${outcomeAnalysis.avgSolveTimeWins.toFixed(0)}ms`);
    console.log(`Avg solve time (losses): ${outcomeAnalysis.avgSolveTimeLosses.toFixed(0)}ms`);
    console.log();
  }

  if (fullAnalysis) {
    console.log('--- Time Analysis ---');
    const timeAnalysis = analyzeTime(summaries);
    console.log(`Auction frequency: ${timeAnalysis.auctionFrequencyPerMinute.toFixed(2)}/min`);
    console.log(`Peak hours (UTC): ${timeAnalysis.peakHours.join(', ')}`);
    console.log('Hourly distribution:');
    for (let h = 0; h < 24; h++) {
      const bar = '█'.repeat(Math.min(50, Math.floor(timeAnalysis.hourlyDistribution[h] / 10)));
      console.log(`  ${h.toString().padStart(2, '0')}:00 ${bar} (${timeAnalysis.hourlyDistribution[h]})`);
    }
    console.log();
  }

  console.log('=== Analysis Complete ===\n');
}

main().catch(console.error);
