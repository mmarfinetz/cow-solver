import { BigNumber } from 'ethers';
import { EthMarket } from '../../EthMarket';
import { MarketsByToken } from '../../types';
import { ParsedOrder } from '../OrderSettlementEngine';
import { GASplitRoute } from './GeneticCoWRouter';
import { expireAfter, within } from '../utils/within';
import { promised } from './swapMargin';
import logger from '../../utils/logger';

const ZERO = BigNumber.from(0);
const ONE_ETHER = BigNumber.from(10).pow(18);

export interface RouteCandidate { path: EthMarket[]; tokens: string[] }
export interface RouteLeg extends RouteCandidate { input: BigNumber; output: BigNumber }
export interface RoutedPlan { legs: RouteLeg[]; input: BigNumber; output: BigNumber; gas: number; evaluations: number; marginBps?: number }

export interface LocalSearchConfig {
  timeBudgetMs: number;      // per order
  totalBudgetMs: number;     // across findOptimalRoutes
  maxLegs: number;
  maxCandidates: number;
  gasPerSwap: number;
  /** Held back from the quote of every pool the auction did not list. Outputs are after this margin. */
  marginBps: number;
  /** Called about every 5 ms of searching, so background work can let other tasks run. It may throw to abandon the search. */
  yieldNow?: () => Promise<void>;
}

const YIELD_EVERY_MS = 5;
const INVALID = BigNumber.from(2).pow(255).mul(-1); // worse than any real net output

const DEFAULTS: LocalSearchConfig = { timeBudgetMs: 200, totalBudgetMs: 800, maxLegs: 5, maxCandidates: 16, gasPerSwap: 150000, marginBps: 0 };

/**
 * Deterministic split router: greedy water-filling, then local search that
 * moves volume between routes (adding and dropping routes) while the output
 * net of gas improves.
 *
 * Two routes in one plan never share a pool. Pool quotes are stateless, so
 * sharing one would count the same depth twice.
 */
export class LocalSearchRouter {
  private config: LocalSearchConfig;
  private gasPrice = ZERO;
  private prices: Map<string, BigNumber> = new Map();
  private lastYield = Date.now();

  constructor(config?: Partial<LocalSearchConfig>) { this.config = { ...DEFAULTS, ...config }; }

  setTimeBudget(ms: number): void { this.config.totalBudgetMs = Math.max(50, ms); }

  /** Reference prices are wei per 1e18 token atoms. Without a price, gas is ignored for that buy token. */
  setGasContext(gasPrice: BigNumber, prices: Map<string, BigNumber>): void { this.gasPrice = gasPrice; this.prices = prices; }

  private gasInToken(token: string, swaps: number): BigNumber {
    const p = this.prices.get(token);
    if (!p || p.lte(0)) return ZERO;
    return this.gasPrice.mul(swaps * this.config.gasPerSwap).mul(ONE_ETHER).div(p);
  }

  /** Best plan found for selling `amount` of `sell` into `buy`, or null if nothing connects them. */
  async route(sell: string, buy: string, amount: BigNumber, markets: MarketsByToken, exclude: Set<string> = new Set(), budgetMs = this.config.timeBudgetMs): Promise<RoutedPlan | null> {
    sell = sell.toLowerCase(); buy = buy.toLowerCase();
    if (amount.lte(0) || sell === buy) return null;
    const deadline = Date.now() + budgetMs, expiry = expireAfter(budgetMs);
    try { return await this.search(sell, buy, amount, markets, exclude, deadline, expiry.promise); } finally { expiry.cancel(); }
  }

  private async search(sell: string, buy: string, amount: BigNumber, markets: MarketsByToken, exclude: Set<string>, deadline: number, expired: Promise<null>): Promise<RoutedPlan | null> {
    const cache = new Map<string, BigNumber>();
    let evaluations = 0;

    const quoteHop = async (m: EthMarket, i: string, o: string, x: BigNumber): Promise<BigNumber> => {
      if (x.lte(0)) return ZERO;
      const key = `${m.marketAddress}:${i}:${o}:${x.toHexString()}`;
      const hit = cache.get(key); if (hit) return hit;
      if (this.config.yieldNow && Date.now() - this.lastYield >= YIELD_EVERY_MS) { this.lastYield = Date.now(); await this.config.yieldNow(); this.lastYield = Date.now(); }
      // Some pools quote over RPC. Past the deadline only quotes already known can be used.
      if (Date.now() >= deadline) return ZERO;
      evaluations++;
      let y: BigNumber | null = ZERO;
      try { y = await Promise.race([m.getTokensOut(canonical(m, i), canonical(m, o), x), expired]); } catch { /* unusable pool */ }
      if (!y) return ZERO;
      y = promised(m, y, this.config.marginBps);
      cache.set(key, y);
      return y;
    };
    const quote = async (c: RouteCandidate, x: BigNumber): Promise<BigNumber> => {
      for (let h = 0; h < c.path.length && x.gt(0); h++) x = await quoteHop(c.path[h], c.tokens[h], c.tokens[h + 1], x);
      return x;
    };

    const cands = await this.candidates(sell, buy, amount, markets, exclude, quoteHop);
    if (cands.length === 0) return null;
    const conflict = cands.map(a => cands.map(b => a !== b && a.path.some(p => b.path.some(q => sameAddr(p, q)))));

    const net = async (alloc: BigNumber[]): Promise<BigNumber> => {
      let out = ZERO, swaps = 0;
      for (let i = 0; i < alloc.length; i++) if (alloc[i].gt(0)) {
        const y = await quote(cands[i], alloc[i]);
        if (y.lte(0)) return INVALID;
        out = out.add(y); swaps += cands[i].path.length;
      }
      return out.sub(this.gasInToken(buy, swaps));
    };
    const allowed = (alloc: BigNumber[], j: number, leaving = -1) =>
      alloc.every((a, k) => k === j || k === leaving || a.lte(0) || !conflict[k][j]);
    const active = (alloc: BigNumber[]) => alloc.filter(a => a.gt(0)).length;
    const single = (i: number) => cands.map((_, k) => (k === i ? amount : ZERO));

    // Starting points: the best single route, and a greedy split.
    let best = single(0), bestNet = await net(best);
    for (let i = 1; i < cands.length; i++) { const v = await net(single(i)); if (v.gt(bestNet)) { best = single(i); bestNet = v; } }
    const CHUNKS = 20, chunk = amount.div(CHUNKS);
    if (chunk.gt(0) && cands.length > 1) {
      const greedy = cands.map(() => ZERO);
      for (let c = 0; c < CHUNKS && Date.now() < deadline; c++) {
        const x = c === CHUNKS - 1 ? amount.sub(chunk.mul(CHUNKS - 1)) : chunk;
        let pick = -1, gain = ZERO;
        for (let i = 0; i < cands.length; i++) {
          if (greedy[i].lte(0) && (active(greedy) >= this.config.maxLegs || !allowed(greedy, i))) continue;
          const g = (await quote(cands[i], greedy[i].add(x))).sub(await quote(cands[i], greedy[i]));
          if (g.gt(gain)) { gain = g; pick = i; }
        }
        if (pick < 0) break;
        greedy[pick] = greedy[pick].add(x);
      }
      if (greedy.reduce((a, b) => a.add(b), ZERO).eq(amount)) { const v = await net(greedy); if (v.gt(bestNet)) { best = greedy; bestNet = v; } }
    }

    // Local search. Small steps matter: most split gains are fractions of a basis point.
    for (let div = 4; div <= 4096 && Date.now() < deadline; div *= 2) {
      const step = amount.div(div); if (step.lte(0)) break;
      for (let improved = true; improved && Date.now() < deadline;) {
        improved = false;
        for (let i = 0; i < cands.length; i++) for (let j = 0; j < cands.length; j++) {
          if (i === j || best[i].lte(0) || Date.now() >= deadline) continue;
          for (const d of best[i].gt(step) ? [step, best[i]] : [best[i]]) {
            if (best[i].lt(d) || best[i].lte(0)) continue;
            const drops = d.eq(best[i]);
            if (best[j].lte(0) && (!allowed(best, j, drops ? i : -1) || (active(best) >= this.config.maxLegs && !drops))) continue;
            const next = best.slice(); next[i] = best[i].sub(d); next[j] = best[j].add(d);
            const v = await net(next);
            if (v.gt(bestNet)) { best = next; bestNet = v; improved = true; }
          }
        }
      }
    }

    const legs: RouteLeg[] = [];
    for (let i = 0; i < cands.length; i++) if (best[i].gt(0)) legs.push({ ...cands[i], input: best[i], output: await quote(cands[i], best[i]) });
    if (legs.length === 0 || legs.some(l => l.output.lte(0))) return null;
    const output = legs.reduce((a, l) => a.add(l.output), ZERO);
    return { legs, input: amount, output, gas: legs.reduce((a, l) => a + l.path.length, 0) * this.config.gasPerSwap, evaluations, marginBps: this.config.marginBps };
  }

  /** Direct pools, then two hops, then three hops only when nothing shorter connects the pair. */
  private async candidates(sell: string, buy: string, amount: BigNumber, markets: MarketsByToken, exclude: Set<string>,
    quoteHop: (m: EthMarket, i: string, o: string, x: BigNumber) => Promise<BigNumber>): Promise<RouteCandidate[]> {
    const graph = poolGraph(markets), around = (t: string) => graph.get(t) || new Map<string, EthMarket[]>();
    const between = (a: string, b: string) => (graph.get(a)?.get(b) || []).filter(m => !exclude.has(m.marketAddress.toLowerCase()));
    const top = async (i: string, o: string, x: BigNumber, n: number) => {
      const q = (await Promise.all(between(i, o).map(async m => ({ m, y: await quoteHop(m, i, o, x) })))).filter(e => e.y.gt(0));
      return q.sort((a, b) => (b.y.gt(a.y) ? 1 : b.y.lt(a.y) ? -1 : 0)).slice(0, n);
    };
    const found: { c: RouteCandidate; full: BigNumber }[] = [];
    for (const { m, y } of await top(sell, buy, amount, 10)) found.push({ c: { path: [m], tokens: [sell, buy] }, full: y });

    // Tokens with a pool on both sides, those with the most pools first.
    const mids = (from: string, to: string) => {
      const a = around(from), b = around(to), count: [string, number][] = [];
      for (const t of (a.size <= b.size ? a : b).keys()) {
        if (t === from || t === to || !a.has(t) || !b.has(t)) continue;
        const x = between(from, t).length, y = between(t, to).length;
        if (x > 0 && y > 0) count.push([t, x + y]);
      }
      return count.sort((x, y) => y[1] - x[1]).slice(0, 10).map(([t]) => t);
    };
    for (const mid of mids(sell, buy)) for (const a of await top(sell, mid, amount, 2)) for (const b of await top(mid, buy, a.y, 2))
      if (!sameAddr(a.m, b.m)) found.push({ c: { path: [a.m, b.m], tokens: [sell, mid, buy] }, full: b.y });

    if (found.length === 0) {
      // Start from the token with fewer neighbours: a hub has thousands, and only a few of them lead anywhere.
      const near = (t: string) => [...around(t)].sort((x, y) => y[1].length - x[1].length).slice(0, 8).map(([n]) => n);
      const pairs = around(sell).size <= around(buy).size
        ? near(sell).flatMap(m1 => mids(m1, buy).slice(0, 6).map(m2 => [m1, m2]))
        : near(buy).flatMap(m2 => mids(sell, m2).slice(0, 6).map(m1 => [m1, m2]));
      for (const [m1, m2] of pairs) {
        if (m2 === sell || m1 === buy) continue;
        const [a] = await top(sell, m1, amount, 1); if (!a) continue;
        const [b] = await top(m1, m2, a.y, 1); if (!b) continue;
        const [c] = await top(m2, buy, b.y, 1); if (!c || sameAddr(a.m, b.m) || sameAddr(b.m, c.m) || sameAddr(a.m, c.m)) continue;
        found.push({ c: { path: [a.m, b.m, c.m], tokens: [sell, m1, m2, buy] }, full: c.y });
      }
    }
    return found.sort((a, b) => (b.full.gt(a.full) ? 1 : b.full.lt(a.full) ? -1 : 0)).slice(0, this.config.maxCandidates).map(f => f.c);
  }

  async findOptimalRoute(order: ParsedOrder, markets: MarketsByToken, budgetMs = this.config.timeBudgetMs): Promise<GASplitRoute | null> {
    if (order.kind === 'buy') return this.routeBuyOrder(order, markets, budgetMs);
    const input = order.sellAmount.sub(order.feeAmount);
    const plan = await this.route(order.sellToken, order.buyToken, input, markets, undefined, budgetMs);
    if (!plan || plan.output.lt(order.minBuyAmountAfterFee)) return null;
    return toSplitRoute(order, plan, plan.output, plan.output.sub(order.minBuyAmountAfterFee));
  }

  /** Buy orders need an exact output: find a plan at the limit, then shrink its input until it just delivers buyAmount. */
  private async routeBuyOrder(order: ParsedOrder, markets: MarketsByToken, budgetMs: number): Promise<GASplitRoute | null> {
    const max = order.sellAmount.sub(order.feeAmount);
    const deadline = Date.now() + budgetMs;
    let input = max, best: RoutedPlan | null = null;
    for (let pass = 0; pass < 3; pass++) {
      const plan = await this.route(order.sellToken, order.buyToken, input, markets, undefined, Math.floor(budgetMs / 3));
      if (!plan || plan.output.lt(order.buyAmount)) break;
      let lo = ZERO, hi = input, at = plan;
      for (let k = 0; k < 60 && Date.now() < deadline && hi.sub(lo).gt(hi.div(1e12).add(1)); k++) {
        const mid = lo.add(hi).div(2), scaled = await scalePlan(plan, mid);
        if (scaled && scaled.output.gte(order.buyAmount)) { hi = mid; at = scaled; } else lo = mid;
      }
      if (best && at.input.gte(best.input)) break;
      best = at; input = at.input.mul(10001).div(10000); if (input.gt(max)) input = max;
    }
    return best ? toSplitRoute(order, best, order.buyAmount, max.sub(best.input)) : null;
  }

  async findOptimalRoutes(orders: ParsedOrder[], markets: MarketsByToken): Promise<GASplitRoute[]> {
    const start = Date.now(), out: GASplitRoute[] = [];
    const value = (o: ParsedOrder) => o.sellAmount.mul(this.prices.get(o.sellToken) || ZERO);
    const queue = [...orders].sort((a, b) => { const x = value(a), y = value(b); return y.gt(x) ? 1 : y.lt(x) ? -1 : 0; });
    for (let i = 0; i < queue.length; i++) {
      const left = this.config.totalBudgetMs - (Date.now() - start); if (left < 10) break;
      try {
        const r = await within(left, this.findOptimalRoute(queue[i], markets, Math.min(this.config.timeBudgetMs, left, Math.max(20, left / Math.min(8, queue.length - i)))));
        if (r) out.push(r);
      } catch (e) { logger.debug(`[Local search] ${queue[i].uid.substring(0, 10)} failed: ${e instanceof Error ? e.message : String(e)}`); }
    }
    logger.info(`[Local search] Routed ${out.length}/${orders.length} orders in ${Date.now() - start}ms`);
    return out;
  }
}

/**
 * Every pool under each pair of its tokens. A map of markets may list a pool under one token only:
 * the pool index keeps 20 per token, which leaves out nearly all of WETH's.
 */
type PoolGraph = Map<string, Map<string, EthMarket[]>>;
const graphs = new WeakMap<MarketsByToken, PoolGraph>();

/** Built once per map of markets, so a map must not change after it was first routed over. */
function poolGraph(markets: MarketsByToken): PoolGraph {
  const known = graphs.get(markets); if (known) return known;
  const pools = new Map<string, EthMarket>();
  for (const list of Object.values(markets)) for (const m of list || []) {
    if (!usable(m)) continue;
    const a = m.marketAddress.toLowerCase(), had = pools.get(a);
    // Of two copies, the one from the auction can be settled without a router.
    if (!had || (had.auctionLiquidityIndex === undefined && m.auctionLiquidityIndex !== undefined)) pools.set(a, m);
  }
  const graph: PoolGraph = new Map();
  for (const m of pools.values()) {
    const ts = [...new Set(m.tokens.map(t => t.toLowerCase()))];
    for (const a of ts) for (const b of ts) if (a !== b) {
      let row = graph.get(a); if (!row) graph.set(a, row = new Map());
      const cell = row.get(b); if (cell) cell.push(m); else row.set(b, [m]);
    }
  }
  graphs.set(markets, graph);
  return graph;
}

function sameAddr(a: EthMarket, b: EthMarket) { return a.marketAddress.toLowerCase() === b.marketAddress.toLowerCase(); }
function canonical(m: EthMarket, t: string) { return m.tokens.find(x => x.toLowerCase() === t) || t; }
/** Runtime-discovered V3 markets return amountIn as a stand-in for a quote, so they cannot be searched locally. */
function usable(m: EthMarket) { return Array.isArray(m.tokens) && !(m as { placeholderQuotes?: boolean }).placeholderQuotes; }

/** Same routes and proportions at a different total input. */
export async function scalePlan(plan: RoutedPlan, input: BigNumber): Promise<RoutedPlan | null> {
  if (input.lte(0)) return null;
  const legs: RouteLeg[] = []; let left = input, output = ZERO;
  for (let i = 0; i < plan.legs.length; i++) {
    const l = plan.legs[i], x = i === plan.legs.length - 1 ? left : l.input.mul(input).div(plan.input);
    left = left.sub(x); let y = x;
    for (let h = 0; h < l.path.length && y.gt(0); h++) y = promised(l.path[h], await l.path[h].getTokensOut(canonical(l.path[h], l.tokens[h]), canonical(l.path[h], l.tokens[h + 1]), y), plan.marginBps || 0);
    if (x.gt(0)) { if (y.lte(0)) return null; legs.push({ ...l, input: x, output: y }); output = output.add(y); }
  }
  return legs.length ? { ...plan, legs, input, output } : null;
}

function toSplitRoute(order: ParsedOrder, plan: RoutedPlan, output: BigNumber, surplus: BigNumber): GASplitRoute {
  return {
    order, totalInput: plan.input, totalOutput: output, totalGas: BigNumber.from(plan.gas), surplus,
    // Informational: prices[buy] when prices[sell] = 1e18. Solutions use the exact amounts as prices, because
    // this rounds badly when the buy token has far more atoms per unit of value than the sell token.
    clearingPrice: plan.input.mul(ONE_ETHER).add(output).sub(1).div(output),
    routes: plan.legs.map(l => ({ market: l.path[0], path: l.path, tokens: l.tokens, inputAmount: l.input, outputAmount: l.output, allocation: l.input.mul(1e6).div(plan.input).toNumber() / 1e6 })),
    gaGenerations: 0, gaEvaluations: plan.evaluations,
  };
}
