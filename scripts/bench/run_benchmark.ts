#!/usr/bin/env ts-node
import path from 'path';
import fs from 'fs';
import { BigNumber } from '@ethersproject/bignumber';
import { loadInstances, toMarketsByToken, gasPerSwapByProtocol, gasPriceForRegime } from './dataset/loader';
import { DualDecompositionOptimizer } from '../../src/engines/DualDecompositionOptimizer';
import { AngerisBaseline } from '../../src/engines/AngerisBaseline';
import { GeneticRouterEngine } from '../../src/engines/GeneticRouterEngine';
import { DeterministicSplitOptimizer } from '../../src/engines/DeterministicSplitOptimizer';
import { MILPBaseline } from '../../src/engines/MILPBaseline';
// Lightweight concurrency limiter without ESM: simple queue
function makeLimiter(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const next = () => {
    active--;
    const fn = queue.shift();
    if (fn) fn();
  };
  return function<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        active++;
        task().then((v) => { resolve(v); next(); }).catch((e) => { reject(e); next(); });
      };
      if (active < limit) {
        run();
      } else {
        queue.push(run);
      }
    });
  };
}

type BenchRecord = {
  id: string;
  seed: number;
  gasRegime: string;
  orderSizeClass: string;
  fragmentation: string;
  ammDiversity: string;
  ga: { gross: string; net: string; timeMs: number; evals: number; swaps: number };
  gaCandidates?: { gen: number; gasUnits: number; gasCost: string; gross: string; net: string }[];
  split: { gross: string; net: string; timeMs: number; swaps: number };
  milp: { gross: string; net: string; timeMs: number; swaps: number };
};

function makeLCGRng(seed: number) {
  let state = seed >>> 0;
  return function rand() {
    state = (1664525 * state + 1013904223) >>> 0;
    return (state & 0xfffffff) / 0x10000000;
  };
}

function countSwapsGA(chromosome: any): number {
  if (!chromosome || !Array.isArray(chromosome.paths)) return 0;
  let swaps = 0;
  for (const p of chromosome.paths) swaps += Array.isArray(p) ? p.length : 0;
  return swaps;
}

function sumSwapsPaths(paths: any[], useIdx: number[] | null = null): number {
  let swaps = 0;
  const idxs = useIdx ?? paths.map((_, i) => i);
  for (const i of idxs) swaps += paths[i]?.markets?.length || 0;
  return swaps;
}

function estimateGasCost(swaps: number, gasPriceWei: BigNumber, perHop: number): BigNumber {
  const gas = BigNumber.from(swaps * perHop + 80000); // include overhead per tx
  return gas.mul(gasPriceWei);
}

async function main() {
  const dir = process.argv[2] || path.join(process.cwd(), 'benchmarks/instances');
  const seeds = parseInt(process.argv[3] || '30', 10);
  const outPath = process.argv[4] || path.join(process.cwd(), 'benchmarks/results/results.json');
  const concurrency = parseInt(process.argv[5] || '4', 10);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const instances = loadInstances(dir);
  const limit = makeLimiter(Math.max(1, concurrency));
  const tasks: Array<Promise<BenchRecord>> = [];

  for (const inst of instances) {
    for (let s = 0; s < seeds; s++) {
      tasks.push(limit(async () => {
        const markets = toMarketsByToken(inst);
        const startToken = inst.meta.baseToken;
        const volume = BigNumber.from(inst.meta.orderSizeWei);
        const gasPrice = gasPriceForRegime(inst.meta.gasRegime);

        // Seed RNG
        const rng = makeLCGRng((s + 1) * 1337);
        const origRandom = Math.random;
        (Math as any).random = rng;

        const dual = new DualDecompositionOptimizer({ maxIterations: 50, maxPathLength: 4, minProfitThreshold: BigNumber.from(10).pow(16) });

        const ga = new GeneticRouterEngine(dual, { populationSize: 64, maxGenerations: 1000, timeBudgetMs: 1000, maxSplitPaths: 3, profileEnabled: false, logCandidates: true });
        let gaRes: any = { bestChromosome: null, totalEvaluations: 0, convergenceTime: 0 };
        let gaChrom: any = null;
        let gaGross = BigNumber.from(0);
        try {
          const gaStart = Date.now();
          gaRes = await ga.optimize(markets, startToken, volume);
          const gaTime = Date.now() - gaStart;
          gaRes.convergenceTime = gaRes.convergenceTime ?? gaTime;
          gaChrom = gaRes.bestChromosome;
          gaGross = gaChrom?.fitness?.surplus || BigNumber.from(0);
        } catch {}
        let gaProtocolGas = 0;
        if (gaChrom?.paths) {
          for (const path of gaChrom.paths) {
            for (const hop of path) gaProtocolGas += gasPerSwapByProtocol(hop.protocol || 'UniswapV2');
          }
        }
        const gaGasCost = estimateGasCost(0, gasPrice, 0).add(BigNumber.from(gaProtocolGas).mul(gasPrice));
        const gaNet = gaGross.sub(gaGasCost);

        // Use Angeris baseline to find arbitrage opportunities
        const angeris = new AngerisBaseline({ maxIters: 100, verbose: false });
        const marketsList = Object.values(markets).flat();
        // Remove duplicate markets (same marketAddress)
        const uniqueMarkets = Array.from(
          new Map(marketsList.map(m => [m.marketAddress, m])).values()
        );

        const detStart = Date.now();
        const angerisRes = await angeris.optimize(uniqueMarkets);
        const detTime = Date.now() - detStart;
        const topPaths = angerisRes.slice(0, 3);

        const split = new DeterministicSplitOptimizer({ steps: 60, maxPaths: 3 });
        const splitStart = Date.now();
        const splitRes = await split.optimizeSplitsFromPaths(topPaths, volume, 500);
        const splitTime = Date.now() - splitStart;
        let splitGasPerHop = 0;
        const usedIdx: number[] = [];
        splitRes.ratios.forEach((r, i) => { if (r > 0.01) usedIdx.push(i); });
        for (const i of usedIdx) for (const m of (topPaths[i]?.markets || [])) splitGasPerHop += gasPerSwapByProtocol(m.protocol || 'UniswapV2');
        const splitGasCost = estimateGasCost(0, gasPrice, 0).add(BigNumber.from(splitGasPerHop).mul(gasPrice));
        const splitNet = splitRes.expectedProfit.sub(splitGasCost);

        const milp = new MILPBaseline({ granularity: 0.1, maxPaths: 3 });
        const milpStart = Date.now();
        const milpRes = await milp.optimizeSplits(topPaths, volume, 2000);
        const milpTime = Date.now() - milpStart;
        let milpGasPerHop = 0;
        const usedIdx2: number[] = [];
        milpRes.ratios.forEach((r, i) => { if (r > 0.01) usedIdx2.push(i); });
        for (const i of usedIdx2) for (const m of (topPaths[i]?.markets || [])) milpGasPerHop += gasPerSwapByProtocol(m.protocol || 'UniswapV2');
        const milpGasCost = estimateGasCost(0, gasPrice, 0).add(BigNumber.from(milpGasPerHop).mul(gasPrice));
        const milpNet = milpRes.expectedProfit.sub(milpGasCost);

        // restore RNG
        (Math as any).random = origRandom;

        // Prepare GA candidate cloud if available
        let gaCandidates: BenchRecord["gaCandidates"] = undefined;
        try {
          const log = (gaRes as any).candidateLog as { gen: number; surplus: string; gasUnits: string }[] | undefined;
          if (log && Array.isArray(log) && log.length > 0) {
            gaCandidates = log.map((c) => {
              const gasUnitsTotal = BigNumber.from(c.gasUnits).add(80000); // add overhead per tx
              const gasCost = gasUnitsTotal.mul(gasPrice);
              const gross = BigNumber.from(c.surplus);
              const net = gross.sub(gasCost);
              return {
                gen: c.gen,
                gasUnits: Number(gasUnitsTotal.toString()),
                gasCost: gasCost.toString(),
                gross: gross.toString(),
                net: net.toString(),
              };
            });
          }
        } catch {}

        return {
          id: inst.meta.id,
          seed: s,
          gasRegime: inst.meta.gasRegime,
          orderSizeClass: inst.meta.orderSizeClass,
          fragmentation: inst.meta.fragmentation,
          ammDiversity: inst.meta.ammDiversity,
          ga: { gross: gaGross.toString(), net: gaNet.toString(), timeMs: gaRes.convergenceTime ?? 0, evals: gaRes.totalEvaluations ?? 0, swaps: countSwapsGA(gaChrom) },
          gaCandidates,
          split: { gross: splitRes.expectedProfit.toString(), net: splitNet.toString(), timeMs: splitTime + detTime, swaps: sumSwapsPaths(topPaths, usedIdx) },
          milp: { gross: milpRes.expectedProfit.toString(), net: milpNet.toString(), timeMs: milpTime + detTime, swaps: sumSwapsPaths(topPaths, usedIdx2) },
        } as BenchRecord;
      }));
    }
  }

  const records = await Promise.all(tasks);

  fs.writeFileSync(outPath, JSON.stringify(records, null, 2));
  console.log(`Saved results to ${outPath}`);
}

main().catch(e => { console.error(e); process.exit(1); });
