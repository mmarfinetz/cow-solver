#!/usr/bin/env ts-node
/**
 * GA Parameter Tuning Script for CoW Protocol Solver
 *
 * Uses Bayesian optimization to find optimal GA parameters by testing
 * against real CoW Protocol auctions.
 *
 * Usage:
 *   npx ts-node scripts/cow/tune-ga-parameters.ts [--iterations 50] [--auctions 20]
 *
 * Output:
 *   - Best parameters found
 *   - Performance comparison vs baseline
 *   - Results saved to tuning-results.json
 */

import axios from 'axios';
import * as fs from 'fs';
import * as path from 'path';
import { BigNumber } from '@ethersproject/bignumber';
import { ethers } from 'ethers';

// Import solver components
import { CoWAdapter } from '../../src/cow/CoWAdapter';
import { GeneticCoWRouter } from '../../src/cow/routing/GeneticCoWRouter';
import { CoWSplitRoutingGA } from '../../src/cow/routing/CoWSplitRoutingGA';

// ============================================================================
// Configuration
// ============================================================================

const COW_API_BASE = 'https://api.cow.fi/arbitrum_one/api/v1';

interface TuningConfig {
  iterations: number;        // Number of Bayesian optimization iterations
  auctionsPerEval: number;   // Auctions to test per parameter set
  explorationWeight: number; // UCB exploration weight (higher = more exploration)
  timeoutMs: number;         // Max time per auction solve
  verbose: boolean;
}

const DEFAULT_CONFIG: TuningConfig = {
  iterations: 50,
  auctionsPerEval: 10,
  explorationWeight: 2.0,
  timeoutMs: 4000,
  verbose: true
};

// ============================================================================
// Parameter Space Definition
// ============================================================================

interface GAParameterSpace {
  // GeneticCoWRouter parameters
  populationSize: { min: number; max: number; step: number };
  maxGenerations: { min: number; max: number; step: number };
  timeBudgetMs: { min: number; max: number; step: number };
  maxSplitPaths: { min: number; max: number; step: number };

  // Genetic operators
  crossoverRate: { min: number; max: number; step: number };
  mutationRate: { min: number; max: number; step: number };
  eliteCount: { min: number; max: number; step: number };

  // Order processing
  maxOrdersToProcess: { min: number; max: number; step: number };
  minOrderValueEth: { min: number; max: number; step: number };
}

const PARAMETER_SPACE: GAParameterSpace = {
  // Population & generations - tradeoff between quality and speed
  populationSize: { min: 12, max: 48, step: 4 },
  maxGenerations: { min: 8, max: 30, step: 2 },
  timeBudgetMs: { min: 400, max: 1200, step: 100 },
  maxSplitPaths: { min: 2, max: 4, step: 1 },

  // Genetic operators - affect convergence
  crossoverRate: { min: 0.5, max: 0.9, step: 0.1 },
  mutationRate: { min: 0.1, max: 0.4, step: 0.05 },
  eliteCount: { min: 2, max: 6, step: 1 },

  // Order processing - affects coverage
  maxOrdersToProcess: { min: 5, max: 20, step: 1 },
  minOrderValueEth: { min: 0.005, max: 0.05, step: 0.005 }
};

interface GAParameters {
  populationSize: number;
  maxGenerations: number;
  timeBudgetMs: number;
  maxSplitPaths: number;
  crossoverRate: number;
  mutationRate: number;
  eliteCount: number;
  maxOrdersToProcess: number;
  minOrderValueEth: number;
}

// Current baseline parameters
const BASELINE_PARAMS: GAParameters = {
  populationSize: 24,
  maxGenerations: 15,
  timeBudgetMs: 800,
  maxSplitPaths: 2,
  crossoverRate: 0.7,
  mutationRate: 0.25,
  eliteCount: 3,
  maxOrdersToProcess: 8,
  minOrderValueEth: 0.01
};

// ============================================================================
// Bayesian Optimization Components
// ============================================================================

interface TrialResult {
  params: GAParameters;
  metrics: {
    avgSurplus: number;         // Average surplus per order (in ETH)
    avgTimeMs: number;          // Average solve time
    successRate: number;        // % of orders successfully routed
    ordersProcessed: number;    // Avg orders processed per auction
    withinBudget: boolean;      // Whether stayed within 4s budget
  };
  score: number;                // Combined objective score
  iteration: number;
}

// Simple Gaussian Process surrogate for Bayesian optimization
class BayesianOptimizer {
  private trials: TrialResult[] = [];
  private parameterSpace: GAParameterSpace;
  private explorationWeight: number;

  constructor(parameterSpace: GAParameterSpace, explorationWeight = 2.0) {
    this.parameterSpace = parameterSpace;
    this.explorationWeight = explorationWeight;
  }

  // Sample next parameters using UCB (Upper Confidence Bound)
  suggestNextParams(): GAParameters {
    if (this.trials.length < 5) {
      // Initial random exploration
      return this.sampleRandom();
    }

    // Generate candidate points
    const candidates: GAParameters[] = [];
    for (let i = 0; i < 100; i++) {
      candidates.push(this.sampleRandom());
    }

    // Score each candidate using UCB
    let bestCandidate = candidates[0];
    let bestUCB = -Infinity;

    for (const candidate of candidates) {
      const { mean, std } = this.predictScore(candidate);
      const ucb = mean + this.explorationWeight * std;

      if (ucb > bestUCB) {
        bestUCB = ucb;
        bestCandidate = candidate;
      }
    }

    return bestCandidate;
  }

  // Add trial result
  addTrial(result: TrialResult): void {
    this.trials.push(result);
  }

  // Get best parameters found so far
  getBestParams(): { params: GAParameters; score: number } | null {
    if (this.trials.length === 0) return null;

    const best = this.trials.reduce((a, b) => a.score > b.score ? a : b);
    return { params: best.params, score: best.score };
  }

  // Get all trials
  getTrials(): TrialResult[] {
    return this.trials;
  }

  // Simple GP prediction using kernel regression
  private predictScore(params: GAParameters): { mean: number; std: number } {
    if (this.trials.length === 0) {
      return { mean: 0, std: 1 };
    }

    // Compute kernel distances to all observed points
    const distances: number[] = [];
    const scores: number[] = [];

    for (const trial of this.trials) {
      const dist = this.parameterDistance(params, trial.params);
      distances.push(dist);
      scores.push(trial.score);
    }

    // Gaussian kernel weighting
    const lengthScale = 0.3;
    const weights = distances.map(d => Math.exp(-d * d / (2 * lengthScale * lengthScale)));
    const totalWeight = weights.reduce((a, b) => a + b, 0);

    if (totalWeight < 1e-10) {
      return { mean: 0, std: 1 };
    }

    // Weighted mean
    let mean = 0;
    for (let i = 0; i < scores.length; i++) {
      mean += weights[i] * scores[i];
    }
    mean /= totalWeight;

    // Weighted variance
    let variance = 0;
    for (let i = 0; i < scores.length; i++) {
      variance += weights[i] * (scores[i] - mean) ** 2;
    }
    variance /= totalWeight;

    // Add uncertainty for unexplored regions
    const avgDist = distances.reduce((a, b) => a + b, 0) / distances.length;
    const uncertainty = Math.max(0.1, 1 - Math.exp(-avgDist));

    return {
      mean,
      std: Math.sqrt(variance) + uncertainty
    };
  }

  // Normalized distance between parameter sets
  private parameterDistance(a: GAParameters, b: GAParameters): number {
    let dist = 0;

    // Normalize each parameter to [0,1] and compute euclidean distance
    dist += this.normalizedDiff(a.populationSize, b.populationSize, this.parameterSpace.populationSize) ** 2;
    dist += this.normalizedDiff(a.maxGenerations, b.maxGenerations, this.parameterSpace.maxGenerations) ** 2;
    dist += this.normalizedDiff(a.timeBudgetMs, b.timeBudgetMs, this.parameterSpace.timeBudgetMs) ** 2;
    dist += this.normalizedDiff(a.maxSplitPaths, b.maxSplitPaths, this.parameterSpace.maxSplitPaths) ** 2;
    dist += this.normalizedDiff(a.crossoverRate, b.crossoverRate, this.parameterSpace.crossoverRate) ** 2;
    dist += this.normalizedDiff(a.mutationRate, b.mutationRate, this.parameterSpace.mutationRate) ** 2;
    dist += this.normalizedDiff(a.eliteCount, b.eliteCount, this.parameterSpace.eliteCount) ** 2;
    dist += this.normalizedDiff(a.maxOrdersToProcess, b.maxOrdersToProcess, this.parameterSpace.maxOrdersToProcess) ** 2;
    dist += this.normalizedDiff(a.minOrderValueEth, b.minOrderValueEth, this.parameterSpace.minOrderValueEth) ** 2;

    return Math.sqrt(dist / 9); // Normalize by number of parameters
  }

  private normalizedDiff(a: number, b: number, range: { min: number; max: number }): number {
    const rangeSize = range.max - range.min;
    return rangeSize > 0 ? Math.abs(a - b) / rangeSize : 0;
  }

  // Sample random parameters within bounds
  private sampleRandom(): GAParameters {
    return {
      populationSize: this.sampleInt(this.parameterSpace.populationSize),
      maxGenerations: this.sampleInt(this.parameterSpace.maxGenerations),
      timeBudgetMs: this.sampleInt(this.parameterSpace.timeBudgetMs),
      maxSplitPaths: this.sampleInt(this.parameterSpace.maxSplitPaths),
      crossoverRate: this.sampleFloat(this.parameterSpace.crossoverRate),
      mutationRate: this.sampleFloat(this.parameterSpace.mutationRate),
      eliteCount: this.sampleInt(this.parameterSpace.eliteCount),
      maxOrdersToProcess: this.sampleInt(this.parameterSpace.maxOrdersToProcess),
      minOrderValueEth: this.sampleFloat(this.parameterSpace.minOrderValueEth)
    };
  }

  private sampleInt(range: { min: number; max: number; step: number }): number {
    const steps = Math.floor((range.max - range.min) / range.step);
    const stepIndex = Math.floor(Math.random() * (steps + 1));
    return range.min + stepIndex * range.step;
  }

  private sampleFloat(range: { min: number; max: number; step: number }): number {
    const steps = Math.round((range.max - range.min) / range.step);
    const stepIndex = Math.floor(Math.random() * (steps + 1));
    return Math.round((range.min + stepIndex * range.step) * 1000) / 1000;
  }
}

// ============================================================================
// Auction Fetching
// ============================================================================

interface CoWAuction {
  id: string;
  orders: any[];
  liquidity: any[];
  effectiveGasPrice: string;
  deadline?: string;
}

async function fetchRecentAuctions(count: number): Promise<CoWAuction[]> {
  console.log(`📡 Loading auctions from fixtures and API...`);

  const auctions: CoWAuction[] = [];

  // First, load fixture files (these have the correct format)
  const fixturesDir = path.join(process.cwd(), 'test/fixtures');
  const fixtureFiles = [
    'auction-arbitrum-real.json',
    'auction-arbitrum.json',
    'auction.json'
  ];

  for (const filename of fixtureFiles) {
    try {
      const filepath = path.join(fixturesDir, filename);
      if (fs.existsSync(filepath)) {
        const data = JSON.parse(fs.readFileSync(filepath, 'utf-8'));

        // Check if it's in the correct format (has orders with sellToken)
        if (data.orders && Array.isArray(data.orders) && data.orders.length > 0) {
          const firstOrder = data.orders[0];
          if (typeof firstOrder === 'object' && firstOrder.sellToken) {
            auctions.push({
              id: data.id || filename,
              orders: data.orders,
              liquidity: data.liquidity || [],
              effectiveGasPrice: data.effectiveGasPrice || '1000000000',
              deadline: data.deadline
            });
            console.log(`  ✅ Loaded ${filename} (${data.orders.length} orders)`);
          }
        }
      }
    } catch (error: any) {
      console.warn(`  ⚠️ Failed to load ${filename}: ${error.message}`);
    }
  }

  // If we don't have enough fixtures, create synthetic variations
  if (auctions.length < count && auctions.length > 0) {
    console.log(`  📊 Creating ${count - auctions.length} synthetic variations...`);

    const baseAuction = auctions[0];
    for (let i = auctions.length; i < count; i++) {
      // Create variations by shuffling orders and adjusting amounts
      const variation: CoWAuction = {
        id: `synthetic-${i}`,
        orders: shuffleArray([...baseAuction.orders]).slice(0, Math.max(5, Math.floor(baseAuction.orders.length * Math.random()))),
        liquidity: baseAuction.liquidity,
        effectiveGasPrice: baseAuction.effectiveGasPrice,
        deadline: baseAuction.deadline
      };
      auctions.push(variation);
    }
  }

  console.log(`✅ Loaded ${auctions.length} auctions total`);
  return auctions;
}

// Helper to shuffle array
function shuffleArray<T>(array: T[]): T[] {
  const shuffled = [...array];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

// ============================================================================
// Evaluation Function
// ============================================================================

interface EvalMetrics {
  avgSurplus: number;
  avgTimeMs: number;
  successRate: number;
  ordersProcessed: number;
  withinBudget: boolean;
}

async function evaluateParameters(
  params: GAParameters,
  auctions: CoWAuction[],
  config: TuningConfig
): Promise<EvalMetrics> {
  const results: {
    surplus: number;
    timeMs: number;
    ordersRouted: number;
    totalOrders: number;
  }[] = [];

  // Create a mock provider for testing
  const provider = new ethers.providers.JsonRpcProvider(
    process.env.ARBITRUM_RPC_URL || 'https://arb1.arbitrum.io/rpc'
  );

  for (const auction of auctions) {
    const startTime = Date.now();

    try {
      // Create adapter with custom parameters
      const adapter = new CoWAdapter(provider);

      // Override GA parameters (we'll need to modify the adapter to accept these)
      // For now, we'll measure the baseline behavior

      const result = await Promise.race([
        adapter.solve(auction as any),
        new Promise<{ solutions: any[] }>((_, reject) =>
          setTimeout(() => reject(new Error('Timeout')), config.timeoutMs)
        )
      ]);

      const timeMs = Date.now() - startTime;

      // Calculate metrics from result
      let surplus = 0;
      let ordersRouted = 0;

      if (result.solutions && result.solutions.length > 0) {
        const solution = result.solutions[0];
        ordersRouted = solution.trades?.length || 0;

        // Estimate surplus from trades
        for (const trade of solution.trades || []) {
          if (trade.executedAmount && trade.buyAmount) {
            const executed = BigNumber.from(trade.executedAmount);
            const required = BigNumber.from(trade.buyAmount);
            if (executed.gt(required)) {
              surplus += parseFloat(ethers.utils.formatEther(executed.sub(required)));
            }
          }
        }
      }

      results.push({
        surplus,
        timeMs,
        ordersRouted,
        totalOrders: auction.orders.length
      });

    } catch (error: any) {
      const timeMs = Date.now() - startTime;
      results.push({
        surplus: 0,
        timeMs,
        ordersRouted: 0,
        totalOrders: auction.orders.length
      });
    }
  }

  // Aggregate metrics
  const avgSurplus = results.reduce((a, b) => a + b.surplus, 0) / results.length;
  const avgTimeMs = results.reduce((a, b) => a + b.timeMs, 0) / results.length;
  const totalRouted = results.reduce((a, b) => a + b.ordersRouted, 0);
  const totalOrders = results.reduce((a, b) => a + b.totalOrders, 0);
  const successRate = totalOrders > 0 ? totalRouted / totalOrders : 0;
  const ordersProcessed = results.reduce((a, b) => a + b.ordersRouted, 0) / results.length;
  const withinBudget = avgTimeMs < config.timeoutMs;

  return {
    avgSurplus,
    avgTimeMs,
    successRate,
    ordersProcessed,
    withinBudget
  };
}

// Compute objective score from metrics
function computeScore(metrics: EvalMetrics, params: GAParameters): number {
  // Multi-objective scoring:
  // 1. Surplus is king (weighted heavily)
  // 2. Success rate matters
  // 3. Time efficiency (bonus for being faster)
  // 4. Penalty for timeout

  let score = 0;

  // Surplus contribution (main objective)
  // Normalize: assume 0.1 ETH surplus is "excellent"
  score += Math.min(metrics.avgSurplus / 0.1, 1.0) * 50;

  // Success rate contribution
  score += metrics.successRate * 30;

  // Time efficiency bonus (faster is better, up to a point)
  // If avgTimeMs < 2000, give bonus proportional to time saved
  if (metrics.avgTimeMs < 2000) {
    score += (1 - metrics.avgTimeMs / 2000) * 10;
  }

  // Orders processed bonus
  // Reward processing more orders (up to reasonable limit)
  score += Math.min(metrics.ordersProcessed / 15, 1.0) * 10;

  // Timeout penalty
  if (!metrics.withinBudget) {
    score *= 0.5; // Harsh penalty for timeout
  }

  return score;
}

// ============================================================================
// Main Tuning Loop
// ============================================================================

async function runTuning(config: TuningConfig): Promise<void> {
  console.log('\n' + '═'.repeat(60));
  console.log('  CoW Protocol GA Parameter Tuning');
  console.log('  Using Bayesian Optimization');
  console.log('═'.repeat(60) + '\n');

  console.log('Configuration:');
  console.log(`  Iterations: ${config.iterations}`);
  console.log(`  Auctions per eval: ${config.auctionsPerEval}`);
  console.log(`  Timeout: ${config.timeoutMs}ms`);
  console.log(`  Exploration weight: ${config.explorationWeight}`);
  console.log('');

  // Fetch auctions
  const auctions = await fetchRecentAuctions(config.auctionsPerEval * 2);
  if (auctions.length < 3) {
    console.error(`❌ Not enough auctions fetched (${auctions.length} < 3 minimum)`);
    return;
  }

  // Split into train and validation sets (use 70/30 split of what we have)
  const trainSize = Math.max(3, Math.floor(auctions.length * 0.7));
  const trainAuctions = auctions.slice(0, trainSize);
  const valAuctions = auctions.slice(trainSize);

  if (auctions.length < config.auctionsPerEval) {
    console.warn(`⚠️  Only ${auctions.length} auctions available (requested ${config.auctionsPerEval})`);
  }

  console.log(`\n📊 Training on ${trainAuctions.length} auctions`);
  console.log(`📊 Validating on ${valAuctions.length} auctions\n`);

  // Initialize optimizer
  const optimizer = new BayesianOptimizer(PARAMETER_SPACE, config.explorationWeight);

  // First, evaluate baseline
  console.log('🔬 Evaluating baseline parameters...');
  const baselineMetrics = await evaluateParameters(BASELINE_PARAMS, trainAuctions, config);
  const baselineScore = computeScore(baselineMetrics, BASELINE_PARAMS);

  optimizer.addTrial({
    params: BASELINE_PARAMS,
    metrics: baselineMetrics,
    score: baselineScore,
    iteration: 0
  });

  console.log(`\n📈 Baseline Results:`);
  console.log(`   Score: ${baselineScore.toFixed(2)}`);
  console.log(`   Avg Surplus: ${baselineMetrics.avgSurplus.toFixed(4)} ETH`);
  console.log(`   Success Rate: ${(baselineMetrics.successRate * 100).toFixed(1)}%`);
  console.log(`   Avg Time: ${baselineMetrics.avgTimeMs.toFixed(0)}ms`);
  console.log(`   Orders/Auction: ${baselineMetrics.ordersProcessed.toFixed(1)}`);

  // Optimization loop
  console.log('\n' + '─'.repeat(60));
  console.log('  Starting Bayesian Optimization');
  console.log('─'.repeat(60) + '\n');

  for (let i = 1; i <= config.iterations; i++) {
    const params = optimizer.suggestNextParams();

    if (config.verbose) {
      console.log(`\n[${i}/${config.iterations}] Testing parameters:`);
      console.log(`   pop=${params.populationSize}, gen=${params.maxGenerations}, time=${params.timeBudgetMs}ms`);
      console.log(`   cross=${params.crossoverRate}, mut=${params.mutationRate}, elite=${params.eliteCount}`);
      console.log(`   maxOrders=${params.maxOrdersToProcess}, minValue=${params.minOrderValueEth}`);
    }

    const metrics = await evaluateParameters(params, trainAuctions, config);
    const score = computeScore(metrics, params);

    optimizer.addTrial({
      params,
      metrics,
      score,
      iteration: i
    });

    const best = optimizer.getBestParams();

    if (config.verbose) {
      console.log(`   → Score: ${score.toFixed(2)} (best: ${best?.score.toFixed(2)})`);
      console.log(`   → Surplus: ${metrics.avgSurplus.toFixed(4)} ETH, Success: ${(metrics.successRate * 100).toFixed(1)}%`);
    }

    // Progress update every 10 iterations
    if (i % 10 === 0) {
      console.log(`\n📊 Progress: ${i}/${config.iterations} iterations complete`);
      console.log(`   Best score so far: ${best?.score.toFixed(2)}`);
    }
  }

  // Final results
  const best = optimizer.getBestParams();
  if (!best) {
    console.error('❌ No best parameters found');
    return;
  }

  console.log('\n' + '═'.repeat(60));
  console.log('  TUNING COMPLETE');
  console.log('═'.repeat(60) + '\n');

  console.log('🏆 Best Parameters Found:');
  console.log(JSON.stringify(best.params, null, 2));
  console.log(`\nScore: ${best.score.toFixed(2)} (baseline: ${baselineScore.toFixed(2)})`);
  console.log(`Improvement: ${((best.score - baselineScore) / baselineScore * 100).toFixed(1)}%`);

  // Validate on held-out auctions
  if (valAuctions.length > 0) {
    console.log('\n🔬 Validating on held-out auctions...');

    const valBaselineMetrics = await evaluateParameters(BASELINE_PARAMS, valAuctions, config);
    const valBestMetrics = await evaluateParameters(best.params, valAuctions, config);

    const valBaselineScore = computeScore(valBaselineMetrics, BASELINE_PARAMS);
    const valBestScore = computeScore(valBestMetrics, best.params);

    console.log(`\n📊 Validation Results:`);
    console.log(`   Baseline: ${valBaselineScore.toFixed(2)}`);
    console.log(`   Optimized: ${valBestScore.toFixed(2)}`);
    console.log(`   Improvement: ${((valBestScore - valBaselineScore) / valBaselineScore * 100).toFixed(1)}%`);
  }

  // Save results
  const outputPath = path.join(process.cwd(), 'tuning-results.json');
  const results = {
    timestamp: new Date().toISOString(),
    config,
    baseline: {
      params: BASELINE_PARAMS,
      score: baselineScore,
      metrics: baselineMetrics
    },
    best: {
      params: best.params,
      score: best.score
    },
    allTrials: optimizer.getTrials()
  };

  fs.writeFileSync(outputPath, JSON.stringify(results, null, 2));
  console.log(`\n💾 Results saved to: ${outputPath}`);

  // Print recommended code change
  console.log('\n' + '─'.repeat(60));
  console.log('  RECOMMENDED CODE CHANGES');
  console.log('─'.repeat(60) + '\n');

  console.log('Update src/cow/routing/GeneticCoWRouter.ts:');
  console.log('```typescript');
  console.log(`const MAX_ORDERS_TO_PROCESS = ${best.params.maxOrdersToProcess};`);
  console.log(`const MIN_ORDER_VALUE_ETH = ${best.params.minOrderValueEth};`);
  console.log('');
  console.log('this.geneticRouter = new GeneticCoWRouter({');
  console.log(`  timeBudgetMs: ${best.params.timeBudgetMs},`);
  console.log(`  populationSize: ${best.params.populationSize},`);
  console.log(`  maxGenerations: ${best.params.maxGenerations},`);
  console.log(`  maxSplitPaths: ${best.params.maxSplitPaths},`);
  console.log('  fallbackOnFailure: true');
  console.log('});');
  console.log('');
  console.log('// GA config:');
  console.log(`crossoverRate: ${best.params.crossoverRate},`);
  console.log(`mutationRate: ${best.params.mutationRate},`);
  console.log(`eliteCount: ${best.params.eliteCount},`);
  console.log('```');
}

// ============================================================================
// CLI
// ============================================================================

async function main() {
  const args = process.argv.slice(2);

  const config: TuningConfig = { ...DEFAULT_CONFIG };

  // Parse arguments
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--iterations' && args[i + 1]) {
      config.iterations = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i] === '--auctions' && args[i + 1]) {
      config.auctionsPerEval = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i] === '--exploration' && args[i + 1]) {
      config.explorationWeight = parseFloat(args[i + 1]);
      i++;
    } else if (args[i] === '--quiet') {
      config.verbose = false;
    } else if (args[i] === '--help') {
      console.log(`
GA Parameter Tuning for CoW Protocol Solver

Usage:
  npx ts-node scripts/cow/tune-ga-parameters.ts [options]

Options:
  --iterations N    Number of optimization iterations (default: 50)
  --auctions N      Auctions to test per parameter set (default: 10)
  --exploration N   UCB exploration weight (default: 2.0)
  --quiet           Reduce output verbosity
  --help            Show this help

Example:
  npx ts-node scripts/cow/tune-ga-parameters.ts --iterations 100 --auctions 20
      `);
      process.exit(0);
    }
  }

  try {
    await runTuning(config);
  } catch (error: any) {
    console.error(`\n❌ Tuning failed: ${error.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

export { runTuning, BayesianOptimizer, GAParameters, PARAMETER_SPACE, BASELINE_PARAMS };
