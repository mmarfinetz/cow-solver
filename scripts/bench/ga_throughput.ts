#!/usr/bin/env ts-node
/**
 * GA throughput benchmark with runtime breakdown
 *
 * Usage: npx ts-node scripts/bench/ga_throughput.ts [runs=100]
 */

import { BigNumber } from "@ethersproject/bignumber";
import { DualDecompositionOptimizer } from "../../src/engines/DualDecompositionOptimizer";
import { GeneticRouterEngine } from "../../src/engines/GeneticRouterEngine";
import { MarketsByToken } from "../../src/types";

const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F";

function createMockMarket(addr: string, tokens: string[], reserveMultiplier: number = 100) {
  return {
    marketAddress: addr,
    tokens,
    protocol: "UniswapV2",
    getTokensOut: async (tokenIn: string, tokenOut: string, amountIn: any) => {
      if (!amountIn || amountIn.isZero()) return BigNumber.from(0);
      if (tokenIn === tokenOut || !tokens.includes(tokenIn) || !tokens.includes(tokenOut)) {
        return BigNumber.from(0);
      }
      const reserve = BigNumber.from(10).pow(18).mul(reserveMultiplier);
      const denominator = reserve.mul(1000).add(amountIn.mul(997));
      if (denominator.isZero()) return BigNumber.from(0);
      const outputAmount = amountIn.mul(997).mul(reserve).div(denominator);
      return outputAmount.gt(0) ? outputAmount : BigNumber.from(0);
    },
    getPriceImpact: async (_token: string, amount: any) => {
      const reserve = BigNumber.from(10).pow(18).mul(reserveMultiplier);
      if (reserve.isZero()) return BigNumber.from(10000);
      const impact = amount.mul(10000).div(reserve);
      return impact.lt(10000) ? impact : BigNumber.from(10000);
    },
    getTradingFee: async () => BigNumber.from(3000),
    getLiquidity: async () => BigNumber.from(10).pow(18).mul(reserveMultiplier),
    getReserves: async () => BigNumber.from(10).pow(18).mul(reserveMultiplier),
    getReservesByToken: async () => BigNumber.from(10).pow(18).mul(reserveMultiplier),
    updateReserves: async () => {},
  } as any;
}

function createMockMarkets(): MarketsByToken {
  return {
    [WETH]: [
      createMockMarket("0x1111", [WETH, USDC], 150),
      createMockMarket("0x2222", [WETH, DAI], 120),
    ],
    [USDC]: [
      createMockMarket("0x1111", [USDC, WETH], 150),
      createMockMarket("0x3333", [USDC, DAI], 180),
    ],
    [DAI]: [
      createMockMarket("0x2222", [DAI, WETH], 120),
      createMockMarket("0x3333", [DAI, USDC], 180),
    ],
  };
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function percentile(values: number[], p: number): number {
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.floor((p / 100) * (s.length - 1))));
  return s[idx];
}

async function main() {
  const runs = parseInt(process.argv[2] || "100", 10);
  const dual = new DualDecompositionOptimizer({ maxIterations: 50, maxPathLength: 3, minProfitThreshold: BigNumber.from(10).pow(16) });
  const ga = new GeneticRouterEngine(dual, { populationSize: 64, maxGenerations: 1000, timeBudgetMs: 500, maxSplitPaths: 3, profileEnabled: true });

  const markets = createMockMarkets();
  const orderSize = BigNumber.from(10).pow(18).mul(10);

  const evalsPerSec: number[] = [];
  const breakdowns: { fitness: number; selection: number; crossover: number; mutation: number; sorting: number }[] = [];

  for (let i = 0; i < runs; i++) {
    const result = await ga.optimize(markets, WETH, orderSize);
    const eps = result.totalEvaluations / (result.convergenceTime / 1000);
    evalsPerSec.push(eps);

    const prof = ga.getProfilingSummary() as any;
    const totalMs = (prof.timersMs.fitnessEvalMs + prof.timersMs.selectionMs + prof.timersMs.crossoverMs + prof.timersMs.mutationMs + prof.timersMs.sortingMs) || 1;
    breakdowns.push({
      fitness: (prof.timersMs.fitnessEvalMs / totalMs) * 100,
      selection: (prof.timersMs.selectionMs / totalMs) * 100,
      crossover: (prof.timersMs.crossoverMs / totalMs) * 100,
      mutation: (prof.timersMs.mutationMs / totalMs) * 100,
      sorting: (prof.timersMs.sortingMs / totalMs) * 100,
    });
  }

  const med = median(evalsPerSec);
  const p5 = percentile(evalsPerSec, 5);
  const p95 = percentile(evalsPerSec, 95);
  const q1 = percentile(evalsPerSec, 25);
  const q3 = percentile(evalsPerSec, 75);

  const avgBreakdown = (key: keyof (typeof breakdowns)[number]) => breakdowns.reduce((a, b) => a + (b[key] || 0), 0) / breakdowns.length;

  const summary = {
    runs,
    evalsPerSec: {
      median: med,
      iqr: { q1, q3 },
      p5,
      p95,
    },
    breakdownPct: {
      fitness: avgBreakdown('fitness'),
      selection: avgBreakdown('selection'),
      crossover: avgBreakdown('crossover'),
      mutation: avgBreakdown('mutation'),
      sorting: avgBreakdown('sorting'),
    },
  };

  console.log("\nGA Throughput Summary (eval/s)");
  console.log(JSON.stringify(summary, null, 2));

  console.log("\nRuntime Breakdown (% of time)\n");
  console.log("| Stage      | Percent |\n|------------|---------|");
  console.log(`| fitness    | ${summary.breakdownPct.fitness.toFixed(1)}% |`);
  console.log(`| selection  | ${summary.breakdownPct.selection.toFixed(1)}% |`);
  console.log(`| crossover  | ${summary.breakdownPct.crossover.toFixed(1)}% |`);
  console.log(`| mutation   | ${summary.breakdownPct.mutation.toFixed(1)}% |`);
  console.log(`| sorting    | ${summary.breakdownPct.sorting.toFixed(1)}% |`);
}

main().catch(e => {
  console.error("Benchmark error:", e);
  process.exit(1);
});

