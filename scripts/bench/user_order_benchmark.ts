/**
 * User-order routing benchmark on mainnet pool snapshots.
 *
 * Every method fills the same order (sell WETH for USDC) and every plan is
 * settled by the same stateful simulator: a pool used twice in one plan pays
 * for its own price impact. Results are in USDC, net of gas.
 *
 * Usage: ts-node scripts/bench/user_order_benchmark.ts [seeds] [out.json] [block]
 */
import fs from 'fs';
import path from 'path';
import { BigNumber } from '@ethersproject/bignumber';
import { DualDecompositionOptimizer } from '../../src/engines/DualDecompositionOptimizer';
import { GeneticRouterEngine } from '../../src/engines/GeneticRouterEngine';
import { Pool, Route, Plan, loadPools, enumerateRoutes, settle, bestSingleRoute, greedySplit, WETH, USDC, gasUnits } from './user_order_sim';

const SIZES_ETH = [1, 10, 50, 200, 500];
const GAS_GWEI = [1, 10, 30];
const BUDGET_MS = 1000;

function rng(seed: number) {
  let a = seed >>> 0; // mulberry32
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const toBN = (x: number) => BigNumber.from(BigInt(Math.max(0, Math.floor(x))).toString());

function marketsFor(pools: Pool[]) {
  const map: any = {};
  for (const p of pools) {
    const m = {
      marketAddress: p.id, tokens: p.tokens, protocol: p.protocol,
      getTokensOut: async (i: string, o: string, amt: BigNumber) => toBN(p.quote(i, o, Number(amt.toString()))),
      getPriceImpact: async () => BigNumber.from(0), // impact is already in the quoted output
      getTradingFee: async () => BigNumber.from(Math.round(p.feeBps * 100)),
      getReservesByToken: async (t: string) => toBN(p.depth(t)),
      getLiquidity: async () => toBN(Math.min(...p.tokens.map(t => p.depth(t)))),
    };
    for (const t of p.tokens) (map[t] = map[t] || []).push(m);
  }
  return map;
}

function chromosomeToPlan(c: any, pools: Pool[]): Plan {
  const byId = new Map(pools.map(p => [p.id.toLowerCase(), p]));
  const canon = (p: Pool, t: string) => p.tokens.find(x => x.toLowerCase() === t.toLowerCase())!;
  return c.paths.map((hops: any[], i: number) => ({
    share: c.splitRatios[i],
    route: hops.map(h => {
      const p = byId.get(h.market.marketAddress.toLowerCase())!;
      return { pool: p.id, tokenIn: canon(p, h.fromToken), tokenOut: canon(p, h.toToken) };
    }),
  }));
}

async function main() {
  const seeds = parseInt(process.argv[2] || '30', 10);
  const out = process.argv[3] || 'benchmarks/results/user_orders.json';
  const only = process.argv[4];
  const dir = path.join(process.cwd(), 'benchmarks/instances/tenderly-validation');
  const files = fs.readdirSync(dir).filter(f => f.includes('-small-') && (!only || f.includes(only)));
  const rows: any[] = [];

  for (const f of files) {
    const inst = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const pools = loadPools(inst);
    const routes: Route[] = enumerateRoutes(pools, WETH, USDC, 3);
    const block = f.split('-')[1];
    const mid = settle(pools, [{ route: bestSingleRoute(pools, routes, 1e15, 0)[0].route, share: 1 }], 1e15).out / 1e15; // USDC units per wei

    for (const size of SIZES_ETH) for (const gwei of GAS_GWEI) {
      const amount = size * 1e18;
      const gasUsdc = gwei * 1e9 * mid; // USDC units per gas unit
      const score = (plan: Plan) => {
        const s = settle(pools, plan, amount);
        return { out: s.out / 1e6, net: (s.out - s.gas * gasUsdc) / 1e6, swaps: s.swaps, reusedPool: s.reusedPool };
      };
      let t = process.hrtime.bigint();
      const single = bestSingleRoute(pools, routes, amount, gasUsdc);
      const singleMs = Number(process.hrtime.bigint() - t) / 1e6;
      t = process.hrtime.bigint();
      const split = greedySplit(pools, routes, amount, gasUsdc);
      const splitMs = Number(process.hrtime.bigint() - t) / 1e6;

      const joint = async (c: any) => {
        const s = settle(pools, chromosomeToPlan(c, pools), amount);
        return { surplus: toBN(Math.max(0, s.out - s.gas * gasUsdc)).sub(1), gas: BigNumber.from(s.gas) };
      };

      for (let s = 0; s < seeds; s++) {
        const ga: any = {};
        for (const mode of ['independent', 'joint', 'seeded'] as const) {
          const markets = marketsFor(pools);
          const cfg: any = { populationSize: 64, maxGenerations: 1000, timeBudgetMs: BUDGET_MS, maxSplitPaths: mode === 'independent' ? 3 : 5, profileEnabled: false };
          if (mode !== 'independent') { cfg.evaluateJointPlan = joint; cfg.earlyStop = false; }
          if (mode === 'seeded') {
            const byAddr = new Map(pools.map(p => [p.id, markets[p.tokens[0]].find((m: any) => m.marketAddress === p.id)]));
            cfg.seedPlans = [{
              paths: split.map(x => x.route.map(h => ({ fromToken: h.tokenIn.toLowerCase(), toToken: h.tokenOut.toLowerCase(), market: byAddr.get(h.pool), protocol: byAddr.get(h.pool).protocol, poolId: h.pool }))),
              splitRatios: split.map(x => x.share),
            }];
            cfg.maxSplitPaths = Math.max(5, split.length);
          }
          const orig = Math.random;
          Math.random = rng((s + 1) * 7919 + size);
          const t0 = process.hrtime.bigint();
          const res: any = await new GeneticRouterEngine(new DualDecompositionOptimizer(), cfg)
            .optimize(markets, WETH, toBN(amount), USDC, BigNumber.from(1), 'sell');
          const ms = Number(process.hrtime.bigint() - t0) / 1e6;
          Math.random = orig;
          const c = res.bestChromosome;
          ga[mode] = c ? { ...score(chromosomeToPlan(c, pools)), claimed: Number(c.fitness.surplus.toString()) / 1e6, ms } : null;
        }
        rows.push({ block, size, gwei, seed: s, single: { ...score(single), ms: singleMs }, split: { ...score(split), ms: splitMs }, ga });
      }
    }
  }
  fs.writeFileSync(out, JSON.stringify(rows));
  console.log(`rows ${rows.length} gasUnits check ${gasUnits('UniswapV2')}`);
}
main().catch(e => { console.error(e); process.exit(1); });
