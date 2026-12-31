/**
 * Routing methods against an upper bound no method can beat.
 *
 * Bound: for any token prices v, sum_i max(0, arb_i(v) - gas_i) + sum_k sold_k * v(sellToken_k)
 * is at least the value of every feasible plan (weak duality, with a fixed cost per pool used).
 * We minimise it over v; a poor minimiser only makes the bound looser.
 */
import fs from 'fs';
import { Pool, Plan, Route, WETH, USDC, DAI, USDT, loadPools, enumerateRoutes, settle, gasUnits, greedySplit, bestSingleRoute } from './user_order_sim';

type Order = { sell: string; buy: string; amount: number };
const TOK = [WETH, USDC, DAI, USDT];

/** Best value of trading against one pool at prices v. Alternates over token pairs for 3-token pools. */
export function arb(pool: Pool, v: Record<string, number>): number {
  const p = pool.clone(); let total = 0;
  for (let round = 0; round < (p.tokens.length > 2 ? 6 : 1); round++) {
    let bestV = 0, bi = '', bo = '', bx = 0;
    for (const i of p.tokens) for (const o of p.tokens) {
      if (i === o) continue;
      const f = (x: number) => v[o] * p.quote(i, o, x) - v[i] * x;
      let hi = p.depth(i) * 1e-7; if (f(hi) <= 0) continue;
      while (f(hi * 2) > f(hi) && hi < p.depth(i) * 1e6) hi *= 2;
      let a = 0, b = hi * 2; const g = 0.6180339887498949;
      let c = b - g * (b - a), d = a + g * (b - a), fc = f(c), fd = f(d);
      for (let k = 0; k < 60; k++) { if (fc > fd) { b = d; d = c; fd = fc; c = b - g * (b - a); fc = f(c); } else { a = c; c = d; fc = fd; d = a + g * (b - a); fd = f(d); } }
      const x = (a + b) / 2, val = f(x); if (val > bestV) { bestV = val; bi = i; bo = o; bx = x; }
    }
    if (bestV <= 0) break;
    total += bestV; p.apply(bi, bo, bx, p.quote(bi, bo, bx));
  }
  return total;
}

/** ref = value of each token in USDC units; output is valued at ref, so v >= ref for bought tokens. */
export function upperBound(pools: Pool[], orders: Order[], ref: Record<string, number>, gasUsdc: number): number {
  const bought = new Set(orders.map(o => o.buy));
  const L = (z: number[]) => {
    const v: Record<string, number> = {};
    TOK.forEach((t, i) => { v[t] = ref[t] * Math.exp(bought.has(t) ? Math.abs(z[i]) : z[i]); });
    let s = 0;
    for (const o of orders) s += o.amount * v[o.sell];
    for (const p of pools) s += Math.max(0, arb(p, v) - gasUnits(p.protocol) * gasUsdc);
    return s;
  };
  let best = [0, 0, 0, 0], fb = L(best);
  for (const scale of [0.02, 0.002, 0.0003, 0.00003]) { // restarted Nelder-Mead
    let S = [best, ...TOK.map((_, i) => best.map((x, j) => x - (i === j ? scale : 0)))].map(x => ({ x, f: L(x) }));
    for (let it = 0; it < 160; it++) {
      S.sort((a, b) => a.f - b.f);
      const w = S[4], c = TOK.map((_, j) => S.slice(0, 4).reduce((a, s) => a + s.x[j], 0) / 4);
      const at = (k: number) => { const x = c.map((q, j) => q + k * (w.x[j] - q)); return { x, f: L(x) }; };
      const r = at(-1);
      if (r.f < S[0].f) { const e = at(-2); S[4] = e.f < r.f ? e : r; }
      else if (r.f < S[3].f) S[4] = r;
      else { const k = at(r.f < w.f ? -0.5 : 0.5); if (k.f < Math.min(r.f, w.f)) S[4] = k; else S = S.map((s, i) => { if (!i) return s; const x = s.x.map((q, j) => (q + S[0].x[j]) / 2); return { x, f: L(x) }; }); }
    }
    S.sort((a, b) => a.f - b.f); if (S[0].f < fb) { fb = S[0].f; best = S[0].x; }
  }
  return fb;
}

/** Settle as one flow graph: each pool+direction trades once with all flow through it. Null if the token graph has a cycle. */
export function settleMerged(pools: Pool[], plan: Plan, amount: number, sell: string, buy: string) {
  const edges = new Map<string, { h: Route[0]; f: number }>();
  const tot = plan.reduce((a, x) => a + x.share, 0);
  for (const { route, share } of plan) for (const h of route) {
    const k = `${h.pool}:${h.tokenIn}:${h.tokenOut}`; const e = edges.get(k); if (e) e.f += share / tot; else edges.set(k, { h, f: share / tot });
  }
  const E = [...edges.values()], done = new Set<string>(), bal: Record<string, number> = { [sell]: amount };
  const state = new Map(pools.map(p => [p.id, p])); const touched = new Map<string, Pool>();
  let gas = 0;
  for (;;) {
    const open = [...new Set(E.map(e => e.h.tokenIn))].filter(t => !done.has(t));
    if (!open.length) break;
    const t = open.find(q => !E.some(e => e.h.tokenOut === q && !done.has(e.h.tokenIn))); if (!t) return null;
    const outE = E.filter(e => e.h.tokenIn === t), F = outE.reduce((a, e) => a + e.f, 0);
    for (const e of outE) {
      let p = touched.get(e.h.pool); if (!p) { p = state.get(e.h.pool)!.clone(); touched.set(e.h.pool, p); }
      const x = (bal[t] || 0) * e.f / F, y = p.quote(t, e.h.tokenOut, x); p.apply(t, e.h.tokenOut, x, y);
      bal[e.h.tokenOut] = (bal[e.h.tokenOut] || 0) + y; gas += gasUnits(p.protocol);
    }
    done.add(t);
  }
  return { out: bal[buy] || 0, gas, swaps: E.length, touched };
}

const best2 = (pools: Pool[], plan: Plan, o: Order, g: number) => {
  const m = settleMerged(pools, plan, o.amount, o.sell, o.buy); return m ? m.out - m.gas * g : -Infinity;
};

/** Local search: from the greedy plan, move share between routes (adding or dropping routes) while the net improves. */
export function localSearch(pools: Pool[], routes: Route[], o: Order, g: number): Plan {
  const starts = [bestSingleRoute(pools, routes, o.amount, g), greedySplit(pools, routes, o.amount, g), greedySplit(pools, routes, o.amount, 0)];
  let win: Plan = starts[0], wv = -Infinity;
  for (const s of starts) {
    const w = new Array(routes.length).fill(0); for (const x of s) w[routes.indexOf(x.route)] += x.share;
    const plan = (q: number[]): Plan => q.flatMap((share, i) => share > 1e-9 ? [{ route: routes[i], share }] : []);
    let v = best2(pools, plan(w), o, g);
    for (let step = 0.2; step > 2e-4; step /= 2) for (let improved = true, n = 0; improved && n < 30; n++) {
      improved = false;
      for (let i = 0; i < w.length; i++) if (w[i] > 0) for (let j = 0; j < w.length; j++) {
        if (i === j || w[i] <= 0) continue;
        for (const d of [Math.min(step, w[i]), w[i]]) { // partial move, or drop the route
          if (d <= 0 || w[i] < d) continue;
          const a = w[i], b = w[j]; w[i] = a - d; w[j] = b + d;
          const n2 = best2(pools, plan(w), o, g);
          if (n2 > v * (1 + 1e-12)) { v = n2; improved = true; } else { w[i] = a; w[j] = b; }
        }
      }
    }
    if (v > wv) { wv = v; win = plan(w); }
  }
  return win;
}

function main() {
  const rows: any[] = [], batch: any[] = [];
  for (const b of ['19100000', '23635162']) {
    const pools = loadPools(JSON.parse(fs.readFileSync(`benchmarks/instances/tenderly-validation/tenderly-${b}-small-medium.json`, 'utf8')));
    const R = (s: string, t: string) => enumerateRoutes(pools, s, t, 3);
    const px = (t: string, tiny: number) => t === USDC ? 1 : Math.sqrt((settle(pools, bestSingleRoute(pools, R(t, USDC), tiny, 0), tiny).out / tiny) * ((tiny / 1) / settle(pools, bestSingleRoute(pools, R(USDC, t), 1e6, 0), 1e6).out) * (1e6 / tiny));
    const ref: Record<string, number> = { [WETH]: px(WETH, 1e15), [USDC]: 1, [DAI]: px(DAI, 1e18), [USDT]: px(USDT, 1e6) };
    for (const size of [1, 10, 50, 200, 500]) for (const gwei of [1, 10, 30]) {
      const o = { sell: WETH, buy: USDC, amount: size * 1e18 }, g = gwei * 1e9 * ref[WETH], routes = R(WETH, USDC);
      const gp = greedySplit(pools, routes, o.amount, g), s = settle(pools, gp, o.amount);
      const t = Date.now(), lp = localSearch(pools, routes, o, g), ms = Date.now() - t;
      const single = settle(pools, bestSingleRoute(pools, routes, o.amount, g), o.amount);
      rows.push({ b, size, gwei, single: (single.out - single.gas * g) / 1e6, greedy: (s.out - s.gas * g) / 1e6, merged: best2(pools, gp, o, g) / 1e6, local: best2(pools, lp, o, g) / 1e6, // Second bound: best output ignoring gas, less one swap at the cheapest gas.
        bound: Math.min(upperBound(pools, [o], ref, g), upperBound(pools, [o], ref, 0) - 150000 * g) / 1e6, ms });
    }
    // Batches: orders that partly oppose each other. Value = everything received, at ref prices, less gas.
    const usd = (n: number, t: string) => n * 1e18 * ref[WETH] / ref[t];
    const B: Record<string, Order[]> = {
      'same direction': [{ sell: WETH, buy: USDC, amount: 200e18 }, { sell: WETH, buy: DAI, amount: 100e18 }, { sell: WETH, buy: USDT, amount: 100e18 }],
      'half opposing': [{ sell: WETH, buy: USDC, amount: 200e18 }, { sell: USDC, buy: WETH, amount: usd(100, USDC) }],
      'ring': [{ sell: WETH, buy: USDC, amount: 200e18 }, { sell: USDC, buy: DAI, amount: usd(150, USDC) }, { sell: DAI, buy: WETH, amount: usd(150, DAI) }],
    };
    for (const [name, orders] of Object.entries(B)) {
      const g = 1e10 * ref[WETH];
      const run = (os: Order[], method: 'greedy' | 'local') => {
        let state = pools, val = 0;
        for (const o of os) { if (o.amount < 1) continue; const gg = g / ref[o.buy], r = enumerateRoutes(state, o.sell, o.buy, 3);
          const p = method === 'greedy' ? greedySplit(state, r, o.amount, gg) : localSearch(state, r, o, gg);
          const m = settleMerged(state, p, o.amount, o.sell, o.buy)!; val += (m.out - m.gas * gg) * ref[o.buy];
          state = state.map(q => m.touched.get(q.id) || q); }
        return val / 1e6;
      };
      // Net each token across orders at ref prices, then trade only the remainder.
      const net: Record<string, number> = {}; for (const t of TOK) net[t] = 0;
      for (const o of orders) { const u = o.amount * ref[o.sell]; net[o.sell] += u; net[o.buy] -= u; }
      const left = orders.reduce((a, o) => a + o.amount * ref[o.sell], 0);
      const sellers = TOK.filter(t => net[t] > 1), buyers = TOK.filter(t => net[t] < -1); const resid: Order[] = []; let moved = 0;
      for (const s of sellers) for (const t of buyers) { const u = Math.min(net[s], -net[t]); if (u > 1) { resid.push({ sell: s, buy: t, amount: u / ref[s] }); net[s] -= u; net[t] += u; moved += u; } }
      batch.push({ b, name, greedy: run(orders, 'greedy'), local: run(orders, 'local'), netted: (left - moved) / 1e6 + run(resid, 'local'), bound: upperBound(pools, orders, ref, g) / 1e6 });
    }
  }
  fs.writeFileSync(process.argv[2] || 'benchmarks/results/method_comparison.json', JSON.stringify({ rows, batch }, null, 1));
  const bp = (x: number, y: number) => ((y - x) / y * 1e4).toFixed(3);
  console.log('gap below bound in bps: single greedy greedy+merged local | bound$ ms');
  for (const r of rows) console.log(r.b, r.size, r.gwei, '|', bp(r.single, r.bound), bp(r.greedy, r.bound), bp(r.merged, r.bound), bp(r.local, r.bound), '|', r.bound.toFixed(2), 'local-greedy $', (r.local - r.greedy).toFixed(2), r.ms + 'ms');
  for (const r of batch) console.log(r.b, r.name, '| greedy', bp(r.greedy, r.bound), 'local', bp(r.local, r.bound), 'netted', bp(r.netted, r.bound), '| $', (r.netted - r.greedy).toFixed(0), r.bound.toFixed(0));
}
if (require.main === module) main();
