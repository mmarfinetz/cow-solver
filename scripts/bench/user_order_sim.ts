/** Stateful AMM simulator and deterministic baselines for user_order_benchmark. Amounts are raw token units held as doubles. */
export const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
export const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
export const DAI = '0x6B175474E89094C44Da98b954EedeAC495271d0F';
export const USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
const DEC: Record<string, number> = { [WETH]: 18, [USDC]: 6, [DAI]: 18, [USDT]: 6 };
const STABLES = new Set([USDC, DAI, USDT]);

export interface Hop { pool: string; tokenIn: string; tokenOut: string }
export type Route = Hop[];
export type Plan = { route: Route; share: number }[];

export abstract class Pool {
  constructor(public id: string, public protocol: string, public tokens: string[], public feeBps: number) {}
  abstract quote(i: string, o: string, dx: number): number;
  abstract apply(i: string, o: string, dx: number, dy: number): void;
  abstract clone(): Pool;
  abstract depth(t: string): number;
  protected net(dx: number) { return dx * (1 - this.feeBps / 1e4); }
}

/** Weighted constant product. Equal weights give Uniswap V2. */
export class WeightedPool extends Pool {
  constructor(id: string, protocol: string, tokens: string[], fee: number, public r: Record<string, number>, public w: Record<string, number>) { super(id, protocol, tokens, fee); }
  quote(i: string, o: string, dx: number) {
    if (!(dx > 0) || !this.r[i] || !this.r[o]) return 0;
    return this.r[o] * (1 - Math.pow(this.r[i] / (this.r[i] + this.net(dx)), this.w[i] / this.w[o]));
  }
  apply(i: string, o: string, dx: number, dy: number) { this.r[i] += dx; this.r[o] -= dy; }
  clone() { return new WeightedPool(this.id, this.protocol, this.tokens, this.feeBps, { ...this.r }, this.w); }
  depth(t: string) { return this.r[t] || 0; }
}

/** Uniswap V3 with the snapshot's in-range liquidity held constant (no tick crossings). */
export class V3Pool extends Pool {
  constructor(id: string, tokens: string[], fee: number, public sp: number, public L: number) { super(id, 'UniswapV3', tokens, fee); }
  private next(i: string, dx: number) { return i === this.tokens[0] ? this.L / (this.L / this.sp + dx) : this.sp + dx / this.L; }
  quote(i: string, _o: string, dx: number) {
    if (!(dx > 0)) return 0;
    const n = this.next(i, this.net(dx));
    return i === this.tokens[0] ? this.L * (this.sp - n) : this.L * (1 / this.sp - 1 / n);
  }
  apply(i: string, _o: string, dx: number) { this.sp = this.next(i, this.net(dx)); }
  clone() { return new V3Pool(this.id, this.tokens, this.feeBps, this.sp, this.L); }
  depth(t: string) { return t === this.tokens[0] ? this.L / this.sp : this.L * this.sp; }
}

/** Curve StableSwap invariant, balances normalised to whole tokens. */
export class StablePool extends Pool {
  constructor(id: string, tokens: string[], fee: number, public b: Record<string, number>, public A: number) { super(id, 'Curve', tokens, fee); }
  quote(i: string, o: string, dxRaw: number) {
    if (!(dxRaw > 0)) return 0;
    const n = this.tokens.length, Ann = this.A * n;
    const x = this.tokens.map(t => this.b[t]);
    const S = x.reduce((a, v) => a + v, 0);
    let D = S;
    for (let k = 0; k < 255; k++) {
      let P = D; for (const v of x) P = (P * D) / (v * n);
      const prev = D;
      D = ((Ann * S + P * n) * D) / ((Ann - 1) * D + (n + 1) * P);
      if (Math.abs(D - prev) < 1e-9) break;
    }
    const xi = this.b[i] + dxRaw / 10 ** DEC[i];
    let c = D, s = 0;
    for (const t of this.tokens) { if (t === o) continue; const v = t === i ? xi : this.b[t]; s += v; c = (c * D) / (v * n); }
    c = (c * D) / (Ann * n);
    const bb = s + D / Ann;
    let y = D;
    for (let k = 0; k < 255; k++) { const prev = y; y = (y * y + c) / (2 * y + bb - D); if (Math.abs(y - prev) < 1e-9) break; }
    return Math.max(0, (this.b[o] - y) * (1 - this.feeBps / 1e4) * 10 ** DEC[o]);
  }
  apply(i: string, o: string, dx: number, dy: number) { this.b[i] += dx / 10 ** DEC[i]; this.b[o] -= dy / 10 ** DEC[o]; }
  clone() { return new StablePool(this.id, this.tokens, this.feeBps, { ...this.b }, this.A); }
  depth(t: string) { return (this.b[t] || 0) * 10 ** DEC[t]; }
}

const canon = (t: string) => Object.keys(DEC).find(k => k.toLowerCase() === t.toLowerCase());

/** Pools whose tokens are all in {WETH, USDC, DAI, USDT}. */
export function loadPools(inst: any): Pool[] {
  const out: Pool[] = [];
  for (const m of inst.markets) {
    const toks: (string | undefined)[] = m.tokens.map(canon);
    if (toks.some(t => !t)) continue;
    const tokens = toks as string[];
    const r: Record<string, number> = {};
    m.tokens.forEach((t: string, k: number) => { r[tokens[k]] = Number((m.reserves || {})[t] || 0); });
    if (m.protocol === 'UniswapV3') {
      if (m.sqrtPriceX96 && Number(m.liquidity) > 0) out.push(new V3Pool(m.marketAddress, tokens, m.feeBps, Number(m.sqrtPriceX96) / 2 ** 96, Number(m.liquidity)));
    } else if (m.protocol === 'Curve') {
      if (tokens.every(t => STABLES.has(t)) && m.ampA) {
        const b: Record<string, number> = {}; for (const t of tokens) b[t] = r[t] / 10 ** DEC[t];
        out.push(new StablePool(m.marketAddress, tokens, m.feeBps, b, m.ampA));
      }
    } else if (tokens.length === 2 && tokens.every(t => r[t] > 0)) {
      const w: Record<string, number> = { [tokens[0]]: 0.5, [tokens[1]]: 0.5 };
      // The snapshot omits Balancer weights. The WETH/DAI pool only matches the market price at 60/40.
      if (m.protocol === 'BalancerV2' && tokens.includes(DAI) && tokens.includes(WETH)) { w[WETH] = 0.6; w[DAI] = 0.4; }
      out.push(new WeightedPool(m.marketAddress, m.protocol, tokens, m.feeBps, r, w));
    }
  }
  return out;
}

export function enumerateRoutes(pools: Pool[], from: string, to: string, maxHops: number): Route[] {
  const out: Route[] = [];
  const walk = (t: string, r: Route, seen: Set<string>) => {
    if (t === to) { out.push(r); return; }
    if (r.length === maxHops) return;
    for (const p of pools) if (p.tokens.includes(t)) for (const o of p.tokens)
      if (!seen.has(o)) walk(o, [...r, { pool: p.id, tokenIn: t, tokenOut: o }], new Set([...seen, o]));
  };
  walk(from, [], new Set([from]));
  return out;
}

export function gasUnits(protocol: string) {
  return ({ UniswapV3: 200000, BalancerV2: 250000, Curve: 200000 } as Record<string, number>)[protocol] ?? 150000;
}

const keyOf = (r: Route) => r.map(h => `${h.pool}:${h.tokenIn}:${h.tokenOut}`).join('>');
function push(state: Map<string, Pool>, route: Route, amt: number) {
  for (const h of route) { const p = state.get(h.pool)!; const o = p.quote(h.tokenIn, h.tokenOut, amt); p.apply(h.tokenIn, h.tokenOut, amt, o); amt = o; }
  return amt;
}

/** Execute a plan on one shared pool state. Identical routes are merged first, so they pay gas once. */
export function settle(pools: Pool[], plan: Plan, amount: number) {
  const merged = new Map<string, { route: Route; share: number }>();
  const total = plan.reduce((a, x) => a + x.share, 0);
  for (const x of plan) { const k = keyOf(x.route); const m = merged.get(k); if (m) m.share += x.share; else merged.set(k, { ...x }); }
  const state = new Map(pools.map(p => [p.id, p.clone()]));
  const uses = new Map<string, number>();
  let out = 0, gas = 0, swaps = 0;
  for (const { route, share } of merged.values()) {
    out += push(state, route, (amount * share) / total);
    for (const h of route) { gas += gasUnits(state.get(h.pool)!.protocol); swaps++; uses.set(h.pool, (uses.get(h.pool) || 0) + 1); }
  }
  const reusedPool = merged.size < plan.length || [...uses.values()].some(n => n > 1);
  return { out, gas, swaps, reusedPool };
}

export function bestSingleRoute(pools: Pool[], routes: Route[], amount: number, gasUsdc: number): Plan {
  let best: Plan = [], v = -Infinity;
  for (const route of routes) { const p = [{ route, share: 1 }]; const s = settle(pools, p, amount); const n = s.out - s.gas * gasUsdc; if (n > v) { v = n; best = p; } }
  return best;
}

/** Water-filling: send chunks to the best marginal route, then keep the route count with the best result after gas. */
export function greedySplit(pools: Pool[], routes: Route[], amount: number, gasUsdc: number, steps = 50, maxRoutes = 6): Plan {
  let best = bestSingleRoute(pools, routes, amount, gasUsdc);
  const val = (p: Plan) => { const s = settle(pools, p, amount); return s.out - s.gas * gasUsdc; };
  let v = val(best);
  for (let k = 2; k <= maxRoutes; k++) {
    const state = new Map(pools.map(p => [p.id, p.clone()]));
    const alloc = new Map<Route, number>();
    for (let s = 0; s < steps; s++) {
      let pick: Route | null = null, g = -1;
      for (const r of alloc.size >= k ? [...alloc.keys()] : routes) {
        let a = amount / steps; for (const h of r) a = state.get(h.pool)!.quote(h.tokenIn, h.tokenOut, a);
        if (a > g) { g = a; pick = r; }
      }
      push(state, pick!, amount / steps);
      alloc.set(pick!, (alloc.get(pick!) || 0) + 1 / steps);
    }
    const plan = [...alloc].map(([route, share]) => ({ route, share }));
    const n = val(plan);
    if (n > v) { v = n; best = plan; }
  }
  return best;
}
