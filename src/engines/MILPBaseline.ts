import { BigNumber } from "@ethersproject/bignumber";
import { ArbitragePath } from "./DualDecompositionOptimizer";

/**
 * MILP-like baseline with 2s timeout via coarse grid search over split ratios.
 * This is a stand-in for a true MILP; the interface can be swapped for a solver.
 */
export class MILPBaseline {
  constructor(private readonly options: { granularity?: number; maxPaths?: number } = {}) {}

  private async pathProfit(path: ArbitragePath, volume: BigNumber): Promise<BigNumber> {
    let amt = volume;
    for (let i = 0; i < path.markets.length; i++) {
      const m = path.markets[i];
      const tokenIn = path.tokens[i];
      const tokenOut = path.tokens[i + 1];
      try {
        const out = await m.getTokensOut(tokenIn, tokenOut, amt);
        if (out.isZero()) return BigNumber.from(0);
        amt = out;
      } catch {
        return BigNumber.from(0);
      }
    }
    return amt.sub(volume);
  }

  /**
   * Explore splits with step size (e.g., 0.05) subject to time budget (default 2000ms).
   */
  async optimizeSplits(
    paths: ArbitragePath[],
    totalVolume: BigNumber,
    timeBudgetMs: number = 2000
  ): Promise<{ ratios: number[]; expectedProfit: BigNumber }>
  {
    const start = Date.now();
    const step = this.options.granularity ?? 0.1; // 10% steps by default
    const K = Math.min(paths.length, this.options.maxPaths ?? 3);
    if (K <= 0) {
      return { ratios: [], expectedProfit: BigNumber.from(0) };
    }
    const cand = paths.slice(0, K);

    let bestProfit = BigNumber.from(-1);
    let bestRatios: number[] = new Array(K).fill(0);

    // Generate K-simplex grid points with step `step`
    // For K<=3 we can nested loop; enforce timeout per iteration
    const ratios: number[] = new Array(K).fill(0);

    const explore = async (idx: number, remaining: number) => {
      if (Date.now() - start >= timeBudgetMs) return;
      if (idx === K - 1) {
        ratios[idx] = remaining;
        // Evaluate
        let profit = BigNumber.from(0);
        for (let i = 0; i < K; i++) {
          const vol = totalVolume.mul(Math.floor(ratios[i] * 10000)).div(10000);
          const p = await this.pathProfit(cand[i], vol);
          profit = profit.add(p);
        }
        if (profit.gt(bestProfit)) {
          bestProfit = profit;
          bestRatios = [...ratios];
        }
        return;
      }
      for (let r = 0; r <= remaining + 1e-9; r += step) {
        ratios[idx] = parseFloat(r.toFixed(6));
        const rem = parseFloat((remaining - r).toFixed(6));
        if (rem < -1e-9) break;
        await explore(idx + 1, rem);
        if (Date.now() - start >= timeBudgetMs) return;
      }
    };

    await explore(0, 1.0);
    if (bestProfit.lt(0)) {
      return { ratios: new Array(K).fill(0), expectedProfit: BigNumber.from(0) };
    }
    return { ratios: bestRatios, expectedProfit: bestProfit };
  }
}
