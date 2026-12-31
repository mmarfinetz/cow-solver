import { BigNumber } from 'ethers';
import { MarketsByToken } from '../types';
import { ParsedOrder } from './OrderSettlementEngine';
import { LocalSearchRouter, RoutedPlan, scalePlan } from './routing/LocalSearchRouter';
import { within } from './utils/within';

const ONE_ETHER = BigNumber.from(10).pow(18);
const MAX_UINT256 = BigNumber.from(2).pow(256).sub(1);
const MAX_LONG_CYCLES = 200; // per ring length
const num = (b: BigNumber) => parseFloat(b.toString());

export interface BatchMatch {
  orders: ParsedOrder[];
  /** Uniform clearing prices, one per token. */
  prices: Map<string, BigNumber>;
  executedBuy: Map<string, BigNumber>;
  /** Pool trades that turn the unmatched remainder into the tokens still owed. */
  residual: RoutedPlan[];
  /** Total surplus over limit prices, valued at the reference prices (wei). */
  surplus: BigNumber;
}

export interface BatchMatcherConfig { timeBudgetMs: number; maxOrdersPerPair: number; maxCycle: number; maxMatches: number }
const DEFAULTS: BatchMatcherConfig = { timeBudgetMs: 400, maxOrdersPerPair: 5, maxCycle: 4, maxMatches: 5 };

/**
 * Settles sell orders against each other in pairs or longer rings, and routes
 * what is left over through pools inside the same solution. Every order is
 * filled completely, so fill-or-kill orders are valid.
 *
 * A match is kept only if token balances cover every payout in exact integers,
 * every limit price holds, and every order gets at least what it gets alone.
 */
export class BatchMatcher {
  private config: BatchMatcherConfig;
  constructor(private router: LocalSearchRouter, config?: Partial<BatchMatcherConfig>) { this.config = { ...DEFAULTS, ...config }; }

  /** @param ref reference prices, wei per 1e18 token atoms */
  async findMatches(orders: ParsedOrder[], markets: MarketsByToken, ref: Map<string, BigNumber>, budgetMs = this.config.timeBudgetMs): Promise<BatchMatch[]> {
    const deadline = Date.now() + budgetMs, left = () => Math.max(0, deadline - Date.now());
    const edges = new Map<string, Map<string, ParsedOrder[]>>();
    for (const o of orders) {
      const ps = ref.get(o.sellToken), pb = ref.get(o.buyToken);
      if (o.kind !== 'sell' || !ps?.gt(0) || !pb?.gt(0) || o.sellToken === o.buyToken || o.feeAmount.gt(0)) continue;
      // Limits far beyond the reference price cannot clear.
      if (num(o.buyAmount) * num(pb) > num(o.sellAmount) * num(ps) * 1.005) continue;
      const row = edges.get(o.sellToken) || new Map<string, ParsedOrder[]>(); edges.set(o.sellToken, row);
      row.set(o.buyToken, [...(row.get(o.buyToken) || []), o]);
    }
    const val = (o: ParsedOrder) => num(o.sellAmount) * num(ref.get(o.sellToken)!);
    for (const row of edges.values()) for (const [k, l] of row) row.set(k, l.sort((a, b) => val(b) - val(a)).slice(0, this.config.maxOrdersPerPair));

    const solo = new Map<string, BigNumber>();
    const found: BatchMatch[] = [];
    for (const cycle of this.cycles(edges, val)) {
      if (Date.now() >= deadline) break;
      let group = cycle.flatMap((t, i) => edges.get(t)!.get(cycle[(i + 1) % cycle.length])!);
      for (let tries = 0; tries < 6 && Date.now() < deadline; tries++) {
        const m = await within(left(), this.settle(cycle, group, markets, ref, deadline));
        if (!m) break;
        const bad: ParsedOrder[] = [];
        for (const o of group) {
          const got = m.executedBuy.get(o.uid)!;
          if (!solo.has(o.uid)) solo.set(o.uid, (await this.router.route(o.sellToken, o.buyToken, o.sellAmount, markets, undefined, Math.max(5, Math.min(60, deadline - Date.now()))))?.output || BigNumber.from(0));
          if (got.lt(o.buyAmount) || got.lt(solo.get(o.uid)!)) bad.push(o);
        }
        if (bad.length === 0) { found.push(m); break; }
        const drop = new Set(bad.map(o => o.uid)); group = group.filter(o => !drop.has(o.uid));
        if (!cycle.every((t, i) => group.some(o => o.sellToken === t && o.buyToken === cycle[(i + 1) % cycle.length]))) break;
      }
    }
    // Keep the best matches that do not reuse an order.
    const used = new Set<string>();
    return found.sort((a, b) => (b.surplus.gt(a.surplus) ? 1 : b.surplus.lt(a.surplus) ? -1 : 0)).filter(m => {
      if (m.orders.some(o => used.has(o.uid))) return false;
      m.orders.forEach(o => used.add(o.uid)); return true;
    }).slice(0, this.config.maxMatches);
  }

  /**
   * Simple cycles, each listed once (starting at its smallest token): every
   * pair, then longer rings by length. Within a length the most value that can
   * be matched comes first, so the time budget goes to the best candidates.
   */
  private cycles(edges: Map<string, Map<string, ParsedOrder[]>>, val: (o: ParsedOrder) => number): string[][] {
    const volume = (a: string, b: string) => (edges.get(a)?.get(b) || []).reduce((x, o) => x + val(o), 0);
    const matchable = (c: string[]) => Math.min(...c.map((t, i) => volume(t, c[(i + 1) % c.length])));
    const out: string[][] = [];
    for (let length = 2; length <= this.config.maxCycle; length++) {
      const found: string[][] = [], limit = length === 2 ? Infinity : MAX_LONG_CYCLES;
      const walk = (path: string[]) => {
        for (const next of edges.get(path[path.length - 1])?.keys() || []) {
          if (found.length >= limit) return;
          if (path.length === length) { if (next === path[0]) found.push([...path]); }
          else if (next > path[0] && !path.includes(next)) walk([...path, next]);
        }
      };
      for (const t of edges.keys()) walk([t]);
      out.push(...found.map(c => ({ c, v: matchable(c) })).sort((a, b) => b.v - a.v).map(x => x.c));
    }
    return out;
  }

  /**
   * Find prices at which the remainder trades exactly fund the payouts. Each
   * remainder trade from a to b sets price(a)/price(b) to the rate it achieves;
   * iterate until prices and remainders agree.
   */
  private async settle(tokens: string[], orders: ParsedOrder[], markets: MarketsByToken, ref: Map<string, BigNumber>, deadline: number): Promise<BatchMatch | null> {
    const sold = new Map(tokens.map(t => [t, 0])); for (const o of orders) sold.set(o.sellToken, sold.get(o.sellToken)! + num(o.sellAmount));
    let p = new Map(tokens.map(t => [t, num(ref.get(t)!)]));
    const excess = () => { // value left (+) or owed (-) per token at prices p
      const e = new Map(tokens.map(t => [t, sold.get(t)! * p.get(t)!]));
      for (const o of orders) e.set(o.buyToken, e.get(o.buyToken)! - num(o.sellAmount) * p.get(o.sellToken)!);
      return e;
    };
    const flows = () => {
      const e = excess(), total = tokens.reduce((a, t) => a + sold.get(t)! * p.get(t)!, 0), f: { a: string; b: string; v: number }[] = [];
      const plus = tokens.filter(t => e.get(t)! > total * 1e-9), minus = tokens.filter(t => e.get(t)! < -total * 1e-9);
      for (const a of plus) for (const b of minus) { const v = Math.min(e.get(a)!, -e.get(b)!); if (v > total * 1e-9) { f.push({ a, b, v }); e.set(a, e.get(a)! - v); e.set(b, e.get(b)! + v); } }
      return f;
    };
    const reprice = (f: { a: string; b: string }[], rate: number[], eps: number): boolean => {
      const root = f.length > 0 ? f[0].a : tokens[0], q = new Map<string, number>([[root, p.get(root)!]]);
      for (let grew = true; grew;) { grew = false; f.forEach(({ a, b }, i) => { const r = rate[i] * (1 - eps); if (q.has(a) && !q.has(b)) { q.set(b, q.get(a)! / r); grew = true; } else if (q.has(b) && !q.has(a)) { q.set(a, q.get(b)! * r); grew = true; } }); }
      // A token no trade touches balances on its own: its sellers exactly fund its buyers.
      for (let grew = true; grew && q.size < tokens.length;) {
        grew = false;
        for (const t of tokens) {
          const buyers = orders.filter(o => o.buyToken === t);
          if (q.has(t) || f.some(x => x.a === t || x.b === t) || !buyers.every(o => q.has(o.sellToken))) continue;
          q.set(t, buyers.reduce((a, o) => a + num(o.sellAmount) * q.get(o.sellToken)!, 0) / sold.get(t)! * (1 + eps / 100)); grew = true;
        }
      }
      if (q.size !== tokens.length) return false;
      p = q; return true;
    };

    let plans: RoutedPlan[] = [], prev = '';
    for (let it = 0; it < 40; it++) {
      if (Date.now() >= deadline) return null;
      const f = flows(), shape = f.map(x => `${x.a}>${x.b}`).join();
      if (f.length === 0) return this.balanced(tokens, orders, ref);
      const next: RoutedPlan[] = [], used = new Set<string>(), reroute = shape !== prev || it === 6;
      for (let i = 0; i < f.length; i++) {
        const q = BigNumber.from(BigInt(Math.floor(f[i].v / p.get(f[i].a)!)).toString());
        const plan = reroute ? await this.router.route(f[i].a, f[i].b, q, markets, used, Math.max(5, Math.min(60, deadline - Date.now()))) : await scalePlan(plans[i], q);
        if (!plan) return null;
        plan.legs.forEach(l => l.path.forEach(m => used.add(m.marketAddress.toLowerCase()))); next.push(plan);
      }
      plans = next; prev = shape;
      const rate = plans.map(x => num(x.output) / num(x.input)), before = new Map(p);
      if (!reprice(f, rate, 0)) return null;
      const moved = Math.max(...tokens.map(t => Math.abs(p.get(t)! / before.get(t)! - 1)));
      // 6-decimal tokens quantise rates, so prices settle to about 1e-10 and no further.
      if (moved < 1e-9 && it > 6) {
        // Shave prices by a hair until exact integer balances cover every payout.
        for (const eps of [1e-13, 1e-12, 1e-11, 1e-10, 1e-9, 1e-8, 1e-7, 1e-6, 1e-5]) {
          reprice(f, rate, eps);
          const m = await this.finish(tokens, orders, p, f, plans, ref); if (m) return m;
        }
        return null;
      }
    }
    return null;
  }

  /** Perfect match: prices proportional to the product of the other tokens' amounts balance exactly in integers. */
  private async balanced(tokens: string[], orders: ParsedOrder[], ref: Map<string, BigNumber>): Promise<BatchMatch | null> {
    const sold = tokens.map(t => orders.filter(o => o.sellToken === t).reduce((a, o) => a + BigInt(o.sellAmount.toString()), 0n));
    let p = sold.map((_, i) => sold.reduce((a, s, j) => (i === j ? a : a * s), 1n));
    const gcd = (x: bigint, y: bigint): bigint => (y === 0n ? x : gcd(y, x % y)), g = p.reduce(gcd); p = p.map(x => x / g);
    if (p.some(x => x >= 1n << 160n)) return null;
    return this.finish(tokens, orders, new Map(), [], [], ref, new Map(tokens.map((t, i) => [t, BigNumber.from(p[i].toString())])));
  }

  private async finish(tokens: string[], orders: ParsedOrder[], p: Map<string, number>, f: { a: string; b: string }[], plans: RoutedPlan[], ref: Map<string, BigNumber>, exact?: Map<string, BigNumber>): Promise<BatchMatch | null> {
    const prices = exact || scalePrices(tokens, orders, p); if (!prices) return null;
    const bal = new Map(tokens.map(t => [t, BigNumber.from(0)])), executedBuy = new Map<string, BigNumber>(); let surplus = BigNumber.from(0);
    for (const o of orders) {
      const pb = prices.get(o.buyToken)!, paid = o.sellAmount.mul(prices.get(o.sellToken)!), buy = paid.add(pb).sub(1).div(pb); // as the settlement contract rounds
      // The settlement contract multiplies amounts by prices in checked uint256.
      if (paid.add(pb).gt(MAX_UINT256) || o.buyAmount.mul(pb).gt(MAX_UINT256) || buy.mul(pb).gt(MAX_UINT256)) return null;
      executedBuy.set(o.uid, buy);
      bal.set(o.sellToken, bal.get(o.sellToken)!.add(o.sellAmount)); bal.set(o.buyToken, bal.get(o.buyToken)!.sub(buy));
      surplus = surplus.add(buy.sub(o.buyAmount).mul(ref.get(o.buyToken)!).div(ONE_ETHER));
    }
    // Spend everything left of each surplus token; a token feeding two trades is shared in proportion.
    const residual: RoutedPlan[] = [];
    for (let i = 0; i < f.length; i++) {
      const later = f.slice(i + 1).some(x => x.a === f[i].a), left = bal.get(f[i].a)!;
      const x = later ? (plans[i].input.lt(left) ? plans[i].input : left) : left;
      const plan = x.gt(0) ? await scalePlan(plans[i], x) : null; if (!plan) return null;
      residual.push(plan); bal.set(f[i].a, left.sub(x)); bal.set(f[i].b, bal.get(f[i].b)!.add(plan.output));
    }
    if ([...bal.values()].some(b => b.lt(0))) return null;
    return { orders, prices, executedBuy, residual, surplus };
  }
}

/**
 * Integer prices proportional to `p`, keeping as many of the 53 bits of each as
 * fit. The scale is set by the largest amount * price, which must stay well
 * inside uint256 for the settlement contract.
 */
function scalePrices(tokens: string[], orders: ParsedOrder[], p: Map<string, number>): Map<string, BigNumber> | null {
  const top = Math.max(...p.values()), amount = new Map(tokens.map(t => [t, 1]));
  const seen = (t: string, x: number) => amount.set(t, Math.max(amount.get(t)!, x));
  for (const o of orders) { seen(o.sellToken, num(o.sellAmount)); seen(o.buyToken, num(o.buyAmount)); seen(o.buyToken, num(o.sellAmount) * p.get(o.sellToken)! / p.get(o.buyToken)!); }
  const largest = Math.max(...tokens.map(t => amount.get(t)! * (p.get(t)! / top)));
  const bits = Math.min(160, 250 - Math.ceil(Math.log2(largest)));
  if (!Number.isFinite(bits) || bits < 1) return null;
  const out = new Map<string, BigNumber>();
  for (const t of tokens) {
    const e = Math.floor(Math.log2(p.get(t)! / top)), keep = Math.min(52, bits + e); if (keep < 0) return null;
    const mantissa = BigNumber.from(BigInt(Math.round(p.get(t)! / top * 2 ** (keep - e))).toString());
    out.set(t, mantissa.mul(BigNumber.from(2).pow(bits + e - keep)));
  }
  return out;
}
