/**
 * CoWSplitRoutingGA - Genetic Algorithm for Order Split Optimization
 *
 * This GA optimizes how to split an order across multiple DEX quotes
 * to maximize user surplus while minimizing price impact.
 *
 * Key insight: Splitting large orders across multiple DEXes reduces
 * price impact per DEX, often resulting in better total output.
 *
 * Example:
 *   Single DEX:  100 ETH → 100% Uniswap → 300,000 USDC (17% impact)
 *   Split Route: 100 ETH → 40% Uniswap  → 128,000 USDC (6% impact)
 *                       → 35% SushiSwap → 112,000 USDC (5% impact)
 *                       → 25% Camelot   →  84,000 USDC (4% impact)
 *                                       = 324,000 USDC total (+8%)
 */

import { BigNumber } from 'ethers';
import logger from '../../utils/logger';

/**
 * Safe division that returns 0 if divisor is zero
 * Prevents NaN errors from division by zero in BigNumber operations
 */
function safeDivToNumber(numerator: BigNumber, divisor: BigNumber, precision = 10000): number {
  if (divisor.isZero()) return 0;
  return numerator.mul(precision).div(divisor).toNumber() / precision;
}

/**
 * Safe allocation multiplication - handles NaN, Infinity, and out-of-range values
 * Returns the amount multiplied by the allocation ratio, or 0 if allocation is invalid
 */
function safeAllocationMultiply(amount: BigNumber, allocation: number): BigNumber {
  // Guard against NaN, Infinity, negative, or out-of-range allocations
  if (!Number.isFinite(allocation) || allocation <= 0 || allocation > 1) {
    return BigNumber.from(0);
  }
  // Convert to basis points (0-10000) and multiply
  const basisPoints = Math.floor(allocation * 10000);
  if (basisPoints <= 0 || basisPoints > 10000) {
    return BigNumber.from(0);
  }
  return amount.mul(basisPoints).div(10000);
}

/**
 * A DEX quote for a token pair
 */
export interface DEXQuote {
  dexName: string;
  routerAddress: string;
  path: string[];         // Token path [tokenIn, ...intermediates, tokenOut]
  amountIn: BigNumber;    // Full order amount
  amountOut: BigNumber;   // Output for full amount
  gasEstimate: number;
  // Price impact data for split calculations
  reserveIn?: BigNumber;
  reserveOut?: BigNumber;
}

/**
 * Chromosome: represents a split routing solution
 */
export interface SplitChromosome {
  id: string;
  splits: Array<{
    quoteIndex: number;   // Which DEX quote to use
    allocation: number;   // What fraction (0-1) of order
  }>;
  fitness: {
    totalOutput: BigNumber;
    totalGas: BigNumber;
    avgPriceImpact: number;
    complexity: number;    // Penalty for too many splits
  };
}

/**
 * GA Configuration
 */
export interface SplitGAConfig {
  populationSize: number;
  maxGenerations: number;
  timeBudgetMs: number;
  maxSplits: number;
  crossoverRate: number;
  mutationRate: number;
  eliteCount: number;
  convergenceThreshold: number;
}

const DEFAULT_CONFIG: SplitGAConfig = {
  populationSize: 10,      // REDUCED: 10 (was 20) for speed
  maxGenerations: 6,       // REDUCED: 6 (was 12) for speed
  timeBudgetMs: 300,       // REDUCED: 300ms (was 500ms) for speed
  maxSplits: 2,            // Max 2-way split for speed
  crossoverRate: 0.6,
  mutationRate: 0.35,
  eliteCount: 2,           // REDUCED: 2 (was 3) for speed
  convergenceThreshold: 0.01 // RELAXED: 0.01 (was 0.005) - accept earlier convergence
};

/**
 * Result of GA optimization
 */
export interface SplitGAResult {
  bestSolution: SplitChromosome;
  totalOutput: BigNumber;
  splits: Array<{
    dexName: string;
    path: string[];
    allocation: number;
    amountIn: BigNumber;
    amountOut: BigNumber;
  }>;
  generations: number;
  improvement: number;  // % improvement over best single quote
}

/**
 * Genetic Algorithm for Split Route Optimization
 */
export class CoWSplitRoutingGA {
  private config: SplitGAConfig;
  private population: SplitChromosome[] = [];
  private generation = 0;

  constructor(config?: Partial<SplitGAConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    logger.debug('[Split GA] Initialized', {
      populationSize: this.config.populationSize,
      maxSplits: this.config.maxSplits,
      timeBudgetMs: this.config.timeBudgetMs
    });
  }

  /** The same settings with a search state of its own, so that orders can be optimized side by side. */
  fork(): CoWSplitRoutingGA {
    return new CoWSplitRoutingGA(this.config);
  }

  /**
   * Dynamically set the time budget for split optimization
   * @param timeBudgetMs Time budget in milliseconds
   */
  setTimeBudget(timeBudgetMs: number): void {
    this.config.timeBudgetMs = timeBudgetMs;
  }

  /**
   * Get the current time budget
   */
  getTimeBudget(): number {
    return this.config.timeBudgetMs;
  }

  /**
   * Optimize split routing across DEX quotes
   */
  async optimize(
    quotes: DEXQuote[],
    amountIn: BigNumber
  ): Promise<SplitGAResult | null> {
    const setupStartTime = Date.now();
    this.generation = 0;
    this.population = [];

    if (quotes.length === 0) {
      logger.warn('[Split GA] No quotes provided');
      return null;
    }

    // Find best single quote as baseline
    const bestSingleQuote = quotes.reduce((best, q) =>
      q.amountOut.gt(best.amountOut) ? q : best
    );

    logger.debug('[Split GA] Starting optimization', {
      numQuotes: quotes.length,
      bestSingleOutput: bestSingleQuote.amountOut.toString(),
      bestSingleDex: bestSingleQuote.dexName
    });

    // Seed initial population
    this.seedPopulation(quotes);

    // Evaluate initial population
    for (const individual of this.population) {
      individual.fitness = await this.evaluateFitness(individual, quotes, amountIn);
    }

    const setupTime = Date.now() - setupStartTime;

    // Start evolution timer AFTER setup
    const evolutionStartTime = Date.now();

    // Track best solution
    let bestEver = this.getBestIndividual();

    // Guarantee minimum generations
    const MIN_GENERATIONS = 3;

    // Main evolution loop - run at least MIN_GENERATIONS
    while (
      this.generation < MIN_GENERATIONS ||
      (this.generation < this.config.maxGenerations &&
       (Date.now() - evolutionStartTime) < this.config.timeBudgetMs)
    ) {
      const nextGeneration: SplitChromosome[] = [];

      // Sort by fitness (highest totalOutput first)
      const sorted = [...this.population].sort((a, b) => {
        const diff = b.fitness.totalOutput.sub(a.fitness.totalOutput);
        return diff.isZero() ? 0 : (diff.isNegative() ? -1 : 1);
      });

      // Elitism: keep top performers
      for (let i = 0; i < this.config.eliteCount && i < sorted.length; i++) {
        nextGeneration.push({ ...sorted[i] });
      }

      // Generate offspring
      while (nextGeneration.length < this.config.populationSize) {
        let offspring: SplitChromosome;

        if (Math.random() < this.config.crossoverRate) {
          const parent1 = this.tournamentSelect();
          const parent2 = this.tournamentSelect();
          offspring = this.crossover(parent1, parent2, quotes.length);
        } else {
          offspring = this.clone(this.tournamentSelect());
        }

        if (Math.random() < this.config.mutationRate) {
          offspring = this.mutate(offspring, quotes.length);
        }

        offspring.fitness = await this.evaluateFitness(offspring, quotes, amountIn);
        nextGeneration.push(offspring);
      }

      this.population = nextGeneration;
      this.generation++;

      // Update best
      const generationBest = this.getBestIndividual();
      if (generationBest.fitness.totalOutput.gt(bestEver.fitness.totalOutput)) {
        bestEver = generationBest;
      }

      // Check convergence
      if (this.checkConvergence(sorted)) {
        logger.debug('[Split GA] Converged early', { generation: this.generation });
        break;
      }
    }

    const evolutionTime = Date.now() - evolutionStartTime;
    const totalTime = setupTime + evolutionTime;

    // Calculate improvement over single best quote (guard against zero division)
    const improvement = bestEver.fitness.totalOutput.gt(bestSingleQuote.amountOut) &&
        !bestSingleQuote.amountOut.isZero()
      ? safeDivToNumber(
          bestEver.fitness.totalOutput.sub(bestSingleQuote.amountOut),
          bestSingleQuote.amountOut
        ) * 100
      : 0;

    // Build result with split details
    const splits = bestEver.splits
      .filter(s => s.allocation > 0.01) // Filter out tiny allocations
      .map(split => {
        const quote = quotes[split.quoteIndex];
        const splitAmountIn = safeAllocationMultiply(amountIn, split.allocation);
        const splitAmountOut = this.calculateSplitOutput(quote, splitAmountIn, amountIn);
        return {
          dexName: quote.dexName,
          path: quote.path,
          allocation: split.allocation,
          amountIn: splitAmountIn,
          amountOut: splitAmountOut
        };
      });

    logger.debug('[Split GA] Optimization complete', {
      generations: this.generation,
      setupMs: setupTime,
      evolutionMs: evolutionTime,
      totalMs: totalTime,
      numSplits: splits.length,
      totalOutput: bestEver.fitness.totalOutput.toString(),
      improvement: `${improvement}%`,
      winner: improvement > 0 ? 'SPLIT' : 'SINGLE'
    });

    return {
      bestSolution: bestEver,
      totalOutput: bestEver.fitness.totalOutput,
      splits,
      generations: this.generation,
      improvement
    };
  }

  /**
   * Seed population with diverse strategies
   */
  private seedPopulation(quotes: DEXQuote[]): void {
    this.population = [];

    // Strategy 1: Single best quote (greedy baseline)
    for (let i = 0; i < Math.min(quotes.length, 10); i++) {
      this.population.push({
        id: this.generateId(),
        splits: [{ quoteIndex: i, allocation: 1.0 }],
        fitness: this.emptyFitness()
      });
    }

    // Strategy 2: Equal splits across top N DEXes
    for (let n = 2; n <= this.config.maxSplits; n++) {
      const splits = [];
      for (let i = 0; i < n && i < quotes.length; i++) {
        splits.push({ quoteIndex: i, allocation: 1.0 / n });
      }
      this.population.push({
        id: this.generateId(),
        splits,
        fitness: this.emptyFitness()
      });
    }

    // Strategy 3: Weighted by output (better DEXes get more)
    // Guard against zero totalOutput to prevent NaN
    if (quotes.length >= 2) {
      const totalOutput = quotes.slice(0, 3).reduce((sum, q) => sum.add(q.amountOut), BigNumber.from(0));
      if (!totalOutput.isZero()) {
        const splits = quotes.slice(0, 3).map((q, i) => ({
          quoteIndex: i,
          allocation: safeDivToNumber(q.amountOut, totalOutput, 1000)
        }));
        this.population.push({
          id: this.generateId(),
          splits,
          fitness: this.emptyFitness()
        });
      }
    }

    // Strategy 4: Random splits
    while (this.population.length < this.config.populationSize) {
      this.population.push(this.createRandomChromosome(quotes.length));
    }

    logger.debug('[Split GA] Population seeded', { size: this.population.length });
  }

  /**
   * Create random chromosome
   */
  private createRandomChromosome(numQuotes: number): SplitChromosome {
    const numSplits = 1 + Math.floor(Math.random() * Math.min(this.config.maxSplits, numQuotes));
    const splits: Array<{ quoteIndex: number; allocation: number }> = [];
    const usedIndices = new Set<number>();

    // Pick random unique quotes
    while (splits.length < numSplits && splits.length < numQuotes) {
      const idx = Math.floor(Math.random() * numQuotes);
      if (!usedIndices.has(idx)) {
        usedIndices.add(idx);
        splits.push({ quoteIndex: idx, allocation: Math.random() + 0.01 });
      }
    }

    // Normalize allocations to sum to 1
    const sum = splits.reduce((s, sp) => s + sp.allocation, 0);
    for (const split of splits) {
      split.allocation /= sum;
    }

    return {
      id: this.generateId(),
      splits,
      fitness: this.emptyFitness()
    };
  }

  /**
   * Evaluate fitness of a chromosome
   * Key: smaller splits have less price impact per DEX
   */
  private async evaluateFitness(
    chromosome: SplitChromosome,
    quotes: DEXQuote[],
    totalAmountIn: BigNumber
  ): Promise<SplitChromosome['fitness']> {
    let totalOutput = BigNumber.from(0);
    let totalGas = BigNumber.from(0);
    let totalImpact = 0;

    for (const split of chromosome.splits) {
      if (split.allocation <= 0 || split.quoteIndex >= quotes.length) continue;

      const quote = quotes[split.quoteIndex];
      const splitAmountIn = safeAllocationMultiply(totalAmountIn, split.allocation);

      // Calculate output for this split (accounts for reduced price impact)
      const splitOutput = this.calculateSplitOutput(quote, splitAmountIn, totalAmountIn);

      totalOutput = totalOutput.add(splitOutput);
      totalGas = totalGas.add(BigNumber.from(quote.gasEstimate));

      // Estimate price impact for this split
      const impact = this.estimatePriceImpact(quote, split.allocation);
      totalImpact += impact * split.allocation;
    }

    // Complexity penalty (more splits = more gas, more complexity)
    const complexity = chromosome.splits.filter(s => s.allocation > 0.05).length;

    return {
      totalOutput,
      totalGas,
      avgPriceImpact: totalImpact,
      complexity
    };
  }

  /**
   * Calculate output for a split, accounting for reduced price impact
   *
   * For AMMs: price impact scales with trade size relative to liquidity
   * Splitting reduces impact: 50% of volume ≈ 50% of impact per DEX
   */
  private calculateSplitOutput(
    quote: DEXQuote,
    splitAmountIn: BigNumber,
    fullAmountIn: BigNumber
  ): BigNumber {
    // Guard against zero inputs to prevent NaN errors
    if (splitAmountIn.isZero() || fullAmountIn.isZero()) return BigNumber.from(0);

    // For small splits relative to full amount, price impact is reduced
    // This is simplified - real calculation would use reserve data
    const ratio = safeDivToNumber(splitAmountIn, fullAmountIn);

    if (ratio >= 0.99) {
      // Full amount - use quote directly
      return quote.amountOut;
    }

    // For partial amounts, output scales better than linear due to reduced impact
    // Use square root approximation: impact ∝ sqrt(size)
    // So for 50% size, we get ~70% of the impact, meaning better price per unit

    // Simple model: output = fullOutput * ratio * (1 + bonus)
    // bonus represents reduced slippage benefit
    const impactReduction = Math.sqrt(ratio); // 0.5 → 0.71, 0.25 → 0.5
    const bonus = (1 - ratio) * (1 - impactReduction) * 0.1; // Small bonus for splits

    // Guard against NaN in final calculation
    const scaledRatio = ratio + bonus;
    if (!Number.isFinite(scaledRatio) || scaledRatio <= 0) {
      return BigNumber.from(0);
    }

    const scaledOutput = quote.amountOut
      .mul(Math.floor(scaledRatio * 10000))
      .div(10000);

    return scaledOutput;
  }

  /**
   * Estimate price impact for a split
   */
  private estimatePriceImpact(quote: DEXQuote, allocation: number): number {
    // Price impact roughly scales with sqrt of trade size for AMMs
    // This is a simplified model
    return Math.sqrt(allocation) * 0.1; // Base 10% impact at full size
  }

  /**
   * Tournament selection
   */
  private tournamentSelect(): SplitChromosome {
    const tournamentSize = 3;
    const tournament: SplitChromosome[] = [];

    for (let i = 0; i < tournamentSize; i++) {
      const idx = Math.floor(Math.random() * this.population.length);
      tournament.push(this.population[idx]);
    }

    return tournament.reduce((best, current) =>
      current.fitness.totalOutput.gt(best.fitness.totalOutput) ? current : best
    );
  }

  /**
   * Crossover: combine two parents
   */
  private crossover(parent1: SplitChromosome, parent2: SplitChromosome, numQuotes: number): SplitChromosome {
    const childSplits: Array<{ quoteIndex: number; allocation: number }> = [];
    const usedIndices = new Set<number>();

    // Take some splits from parent1
    const numFromP1 = 1 + Math.floor(Math.random() * parent1.splits.length);
    for (let i = 0; i < numFromP1 && childSplits.length < this.config.maxSplits; i++) {
      const split = parent1.splits[Math.floor(Math.random() * parent1.splits.length)];
      if (!usedIndices.has(split.quoteIndex)) {
        usedIndices.add(split.quoteIndex);
        childSplits.push({ ...split });
      }
    }

    // Take some from parent2
    for (const split of parent2.splits) {
      if (!usedIndices.has(split.quoteIndex) && childSplits.length < this.config.maxSplits) {
        if (Math.random() < 0.3) {
          usedIndices.add(split.quoteIndex);
          childSplits.push({ ...split });
        }
      }
    }

    // Normalize
    const sum = childSplits.reduce((s, sp) => s + sp.allocation, 0);
    for (const split of childSplits) {
      split.allocation /= sum;
    }

    return {
      id: this.generateId(),
      splits: childSplits,
      fitness: this.emptyFitness()
    };
  }

  /**
   * Mutation: modify chromosome
   */
  private mutate(chromosome: SplitChromosome, numQuotes: number): SplitChromosome {
    const mutated = this.clone(chromosome);
    const mutationType = Math.random();

    if (mutationType < 0.33 && mutated.splits.length < this.config.maxSplits) {
      // ADD: Try adding another DEX
      const usedIndices = new Set(mutated.splits.map(s => s.quoteIndex));
      const available = Array.from({ length: numQuotes }, (_, i) => i)
        .filter(i => !usedIndices.has(i));

      if (available.length > 0) {
        const newIdx = available[Math.floor(Math.random() * available.length)];
        mutated.splits.push({ quoteIndex: newIdx, allocation: 0.1 });
      }
    } else if (mutationType < 0.66 && mutated.splits.length > 1) {
      // REMOVE: Remove a split
      const removeIdx = Math.floor(Math.random() * mutated.splits.length);
      mutated.splits.splice(removeIdx, 1);
    } else {
      // ADJUST: Tweak allocations
      for (const split of mutated.splits) {
        split.allocation *= (0.8 + Math.random() * 0.4); // ±20%
        split.allocation = Math.max(0.01, split.allocation);
      }
    }

    // Normalize
    const sum = mutated.splits.reduce((s, sp) => s + sp.allocation, 0);
    for (const split of mutated.splits) {
      split.allocation /= sum;
    }

    return mutated;
  }

  /**
   * Clone a chromosome
   */
  private clone(chromosome: SplitChromosome): SplitChromosome {
    return {
      id: this.generateId(),
      splits: chromosome.splits.map(s => ({ ...s })),
      fitness: { ...chromosome.fitness }
    };
  }

  /**
   * Get best individual from population
   */
  private getBestIndividual(): SplitChromosome {
    return this.population.reduce((best, current) =>
      current.fitness.totalOutput.gt(best.fitness.totalOutput) ? current : best
    );
  }

  /**
   * Check convergence
   */
  private checkConvergence(sorted: SplitChromosome[]): boolean {
    if (this.generation < 4) return false; // Start checking early

    // Check if top 3 have similar fitness
    const top3 = sorted.slice(0, 3);
    if (top3.length < 3) return false;

    const best = top3[0].fitness.totalOutput;
    const worst = top3[2].fitness.totalOutput;

    if (best.isZero()) return false;

    // Use safeDivToNumber to prevent NaN errors
    const variance = safeDivToNumber(best.sub(worst), best);
    return variance < this.config.convergenceThreshold;
  }

  /**
   * Helper methods
   */
  private generateId(): string {
    return `split_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
  }

  private emptyFitness(): SplitChromosome['fitness'] {
    return {
      totalOutput: BigNumber.from(0),
      totalGas: BigNumber.from(0),
      avgPriceImpact: 0,
      complexity: 0
    };
  }

  /**
   * Reset state
   */
  reset(): void {
    this.population = [];
    this.generation = 0;
  }
}
