import { BigNumber } from "@ethersproject/bignumber";
import { ArbitragePath } from "./DualDecompositionOptimizer";

/**
 * Deterministic multi-path split optimizer using a water-filling heuristic.
 *
 * Given K candidate paths and total volume V, allocate volume across paths to
 * maximize total profit under slippage. Uses iterative marginal-gain allocation
 * with bounded number of steps and optional time budget.
 */
export class DeterministicSplitOptimizer {
  constructor(private readonly options: { steps?: number; maxPaths?: number } = {}) {}

  private async pathProfit(path: ArbitragePath, volume: BigNumber): Promise<BigNumber> {
    // Simulate path execution with current volume via market.getTokensOut
    let currentAmount = volume;
    for (let i = 0; i < path.markets.length; i++) {
      const m = path.markets[i];
      const tokenIn = path.tokens[i];
      const tokenOut = path.tokens[i + 1];
      try {
        const out = await m.getTokensOut(tokenIn, tokenOut, currentAmount);
        if (out.isZero()) return BigNumber.from(0);
        currentAmount = out;
      } catch {
        return BigNumber.from(0);
      }
    }
    return currentAmount.sub(volume);
  }

  /**
   * Optimize split across provided paths.
   * @param paths Candidate arbitrage paths (top-K from deterministic optimizer)
   * @param totalVolume Total input volume to allocate
   * @param timeBudgetMs Optional time budget (e.g., 2000ms)
   */
  async optimizeSplitsFromPaths(
    paths: ArbitragePath[],
    totalVolume: BigNumber,
    timeBudgetMs?: number
  ): Promise<{ ratios: number[]; expectedProfit: BigNumber }>
  {
    const start = Date.now();
    const K = Math.min(paths.length, this.options.maxPaths ?? 3);
    const cand = paths.slice(0, K);
    if (K === 0 || totalVolume.isZero()) {
      return { ratios: [], expectedProfit: BigNumber.from(0) };
    }

    const steps = Math.max(10, this.options.steps ?? 100);
    const unit = totalVolume.div(steps);
    const allocations: BigNumber[] = new Array(K).fill(BigNumber.from(0));
    let allocated = BigNumber.from(0);

    // Greedy water-filling: allocate unit to the path with highest marginal gain.
    for (let s = 0; s < steps; s++) {
      if (timeBudgetMs && (Date.now() - start) >= timeBudgetMs) break;
      // Compute marginal gain for allocating one unit to each path
      let bestIdx = 0;
      let bestGain = BigNumber.from(-1);

      for (let i = 0; i < K; i++) {
        const before = await this.pathProfit(cand[i], allocations[i]);
        const after = await this.pathProfit(cand[i], allocations[i].add(unit));
        const gain = after.sub(before);
        if (gain.gt(bestGain)) {
          bestGain = gain;
          bestIdx = i;
        }
      }

      allocations[bestIdx] = allocations[bestIdx].add(unit);
      allocated = allocated.add(unit);
      // Stop if rounding prevented further allocation
      if (allocated.gte(totalVolume)) break;
    }

    // Normalize to ratios and compute profit
    const sum = allocations.reduce((a, b) => a.add(b), BigNumber.from(0));
    const ratios: number[] = allocations.map(a => {
      if (sum.isZero()) return 0;
      // Use floating-point for reporting only
      return parseFloat((a.mul(1_000_000).div(sum)).toString()) / 1_000_000;
    });

    // Compute expected total profit
    let totalProfit = BigNumber.from(0);
    for (let i = 0; i < K; i++) {
      const p = await this.pathProfit(cand[i], allocations[i]);
      totalProfit = totalProfit.add(p);
    }

    return { ratios, expectedProfit: totalProfit };
  }
}

