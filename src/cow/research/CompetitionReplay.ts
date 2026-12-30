import * as fs from 'fs';
import * as path from 'path';
import { BigNumber } from 'ethers';
import { MarketsByToken } from '../../types';
import { ParsedOrder } from '../OrderSettlementEngine';
import { LocalSearchRouter, RoutedPlan, scalePlan } from '../routing/LocalSearchRouter';
import { PoolReader } from './ArbitrumPoolReader';
import { HUBS } from '../pools/v3/V3PoolReader';
import logger from '../../utils/logger';

const E18 = BigNumber.from(10).pow(18);
const BASE_GAS = 200000; // settlement overhead plus one trade
const GAS_PER_SWAP = 130000;
const METHOD = 2;

interface ApiTrade { id: string; sellAmount: string; buyAmount: string; sellToken: string; buyToken: string }
interface ApiSolution { solverAddress: string; score: string; ranking: number; isWinner: boolean; orders: ApiTrade[] }
export interface Competition { auctionId: number; auctionStartBlock: number; auction: { orders: string[]; prices: Record<string, string> }; solutions: ApiSolution[] }
export interface ApiOrder { uid: string; sellAmount: string; buyAmount: string; sellToken: string; buyToken: string; kind: 'sell' | 'buy'; partiallyFillable: boolean; class?: string }

export interface ReplayAttempt { score: string; rank: number; gapBps: number; swaps: number; pools: string[]; netAmount: string;
  /** Our local quote minus the quoter contracts' answer at the same block. Should be zero. */
  quoteErrorBps?: number;
}
export interface ReplayRow {
  time: string; auctionId: number; block: number; order: string; kind: string; sellToken: string; buyToken: string;
  valueEth: number; bids: number; best: string; second: string | null;
  /**
   * Published score of the best bid minus its surplus from the amounts shown, in bps of the trade.
   * Bids list amounts after CoW's protocol fee and scores include it, so this is that fee. Our own
   * score is before the fee, so the two compare directly. A negative value means the formula is wrong.
   */
  feeBps: number | null;
  v2: ReplayAttempt | null; v2v3: ReplayAttempt | null; note?: string;
  /** 2: V3 quotes cross ticks. Rows without it held V3 liquidity constant, and are left out of the summary. */
  method?: number;
}

export class RateLimited extends Error { constructor(public retryAfterMs = 0) { super('rate limited'); } }
/** A failed request to the CoW API. Its message holds only a status and a path, so it is safe to publish. */
class ApiError extends Error {}
/** Thrown inside a search when a live auction arrives. */
class Interrupted extends Error { constructor() { super('interrupted by live auctions'); } }

/**
 * What may be logged, stored and served by GET /replay. Provider errors quote
 * the RPC URL, which holds the API key, so only their code is kept.
 */
function publicError(e: unknown): string {
  if (e instanceof ApiError || e instanceof Interrupted) return e.message;
  const { code, name } = (e || {}) as { code?: unknown; name?: unknown };
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return `request failed: ${code}`;
  return typeof name === 'string' && /^[A-Za-z]{1,40}$/.test(name) ? `failed: ${name}` : 'failed';
}

/** Score of a trade as CoW computes it: surplus over the limit price, in wei. */
export function tradeScore(order: ApiOrder, sell: BigNumber, buy: BigNumber, buyPrice: BigNumber): BigNumber {
  const S = BigNumber.from(order.sellAmount), B = BigNumber.from(order.buyAmount);
  if (order.kind === 'sell') return buy.sub(sell.mul(B).add(S).sub(1).div(S)).mul(buyPrice).div(E18);
  return buy.mul(S).div(B).sub(sell).mul(B).div(S).mul(buyPrice).div(E18);
}

/**
 * Practice runs against finished auctions. For each one it reads pools at the
 * auction's starting block, routes the orders rivals bid on, and records where
 * our score would have ranked. It never submits anything.
 */
export class CompetitionReplay {
  private lastId = 0;
  private busy = false;
  private stopped = false;
  private rows: ReplayRow[] = [];
  private errors = 0;
  private rateLimited = 0;
  private resumeAt = 0;
  private waitMs = 0;
  private lastError = '';
  private auctions = 0;
  private bytes = 0;
  private readonly maxBytes = (Number(process.env.REPLAY_MAX_MB) || 200) * 1024 * 1024;

  constructor(private pools: PoolReader, private api = 'https://api.cow.fi/arbitrum_one', private dir = 'data/research/replay',
    private get: (url: string) => Promise<any> = getJson, private isBusy: () => boolean = () => false) {}

  async start(intervalMs = Number(process.env.REPLAY_INTERVAL_MS) || 60000): Promise<void> {
    await this.load();
    logger.info(`Competition replay started, every ${intervalMs / 1000}s, ${this.rows.length} earlier results loaded`);
    setInterval(() => { void this.tick(); }, Math.max(5000, intervalMs));
  }

  async tick(): Promise<void> {
    if (this.busy || this.stopped || this.isBusy() || Date.now() < this.resumeAt) return; // live auctions come first
    this.busy = true;
    try {
      const c: Competition = await this.get(`${this.api}/api/v2/solver_competition/latest`);
      if (c.auctionId === this.lastId) return;
      const pauses = this.rateLimited, rows = await this.replay(c);
      await this.save(rows);
      this.lastId = c.auctionId; // only now, so an auction that failed is tried again
      this.auctions++;
      if (this.rateLimited === pauses) this.waitMs = 0;
      for (const r of rows) logger.info(`[Replay] auction ${r.auctionId} ${r.valueEth.toFixed(3)} ETH: V2 ${where(r.v2, r)}, V2+V3 ${where(r.v2v3, r)}${r.note ? ` (${r.note})` : ''}`);
    } catch (e) {
      if (e instanceof RateLimited) this.pause(e); else this.failed(e);
    } finally { this.busy = false; }
  }

  /** Wait as long as the API asks, or double the pause each time up to 15 minutes. */
  private pause(e: RateLimited): void {
    this.rateLimited++;
    this.waitMs = Math.max(e.retryAfterMs, Math.min(900000, this.waitMs ? this.waitMs * 2 : 120000));
    this.resumeAt = Date.now() + this.waitMs;
    logger.info(`[Replay] rate limited, pausing ${Math.round(this.waitMs / 1000)}s`);
  }
  private failed(e: unknown): string {
    this.errors++; this.lastError = publicError(e);
    logger.warn(`[Replay] ${this.lastError}`);
    return this.lastError;
  }

  /** Lets requests be handled, then waits while a live auction is being solved. */
  private async idle(): Promise<void> {
    await new Promise(resolve => setImmediate(resolve));
    while (this.isBusy()) await new Promise(resolve => setTimeout(resolve, 100));
  }
  /** Runs a search once the solver is idle, starting over if a live auction interrupts it. */
  private async whenIdle<T>(work: () => Promise<T>): Promise<T> {
    for (let tries = 1; ; tries++) {
      await this.idle();
      try { return await work(); } catch (e) { if (!(e instanceof Interrupted) || tries >= 5) throw e; }
    }
  }

  async replay(c: Competition): Promise<ReplayRow[]> {
    const prices = new Map(Object.entries(c.auction.prices).map(([k, v]) => [k.toLowerCase(), BigNumber.from(v)] as [string, BigNumber]));
    // Bids on one order alone are the only ones directly comparable with ours.
    const byOrder = new Map<string, ApiSolution[]>();
    for (const s of c.solutions) if (s.orders.length === 1) byOrder.set(s.orders[0].id, [...(byOrder.get(s.orders[0].id) || []), s]);
    const gasPrice = await this.pools.gasPrice(), rows: ReplayRow[] = [];

    for (const [uid, bids] of [...byOrder].slice(0, 6)) {
      bids.sort((a, b) => (BigNumber.from(b.score).gt(a.score) ? 1 : -1));
      const top = bids[0], t = top.orders[0], sellToken = t.sellToken.toLowerCase(), buyToken = t.buyToken.toLowerCase();
      const row: ReplayRow = {
        time: new Date().toISOString(), auctionId: c.auctionId, block: c.auctionStartBlock, order: uid, kind: 'unknown', sellToken, buyToken,
        valueEth: 0, bids: bids.length, best: top.score, second: bids[1]?.score || null, feeBps: null, v2: null, v2v3: null, method: METHOD,
      };
      // One order that fails keeps its row, with the reason, and leaves the others alone.
      try { await this.idle(); await this.replayOrder(c, row, bids, prices, gasPrice); } catch (e) {
        if (e instanceof RateLimited) {
          if (rows.length === 0) throw e;
          this.pause(e); break; // keep the finished orders
        }
        row.note = this.failed(e);
      }
      rows.push(row);
    }
    return rows;
  }

  private async replayOrder(c: Competition, row: ReplayRow, bids: ApiSolution[], prices: Map<string, BigNumber>, gasPrice: BigNumber): Promise<void> {
    const top = bids[0], t = top.orders[0], { sellToken, buyToken } = row, pb = prices.get(buyToken), ps = prices.get(sellToken);
    const order: ApiOrder = await this.get(`${this.api}/api/v1/orders/${row.order}`);
    row.kind = order.kind;
    if (!pb || !ps) { row.note = 'no reference price'; return; }
    const value = BigNumber.from(t.sellAmount).mul(ps).div(E18); row.valueEth = num(value) / 1e18;
    const shown = tradeScore(order, BigNumber.from(t.sellAmount), BigNumber.from(t.buyAmount), pb);
    if (!value.isZero()) row.feeBps = num(BigNumber.from(top.score).sub(shown)) / num(value) * 1e4;
    if (poolToken(sellToken) === poolToken(buyToken)) { row.note = 'same token on both sides'; return; }

    const pools = await this.pools.read(poolToken(sellToken), poolToken(buyToken), c.auctionStartBlock);
    const attempt = async (m: MarketsByToken): Promise<ReplayAttempt | null> => {
      const router = new LocalSearchRouter({ timeBudgetMs: 300, gasPerSwap: GAS_PER_SWAP, yieldNow: async () => {
        await new Promise(resolve => setImmediate(resolve));
        if (this.isBusy()) throw new Interrupted();
      } });
      router.setGasContext(gasPrice, new Map([...prices, [poolToken(buyToken), pb]]));
      const fill = await route(router, order, t, m); if (!fill) return null;
      const exact = await this.pools.verify(fill.plan, c.auctionStartBlock); if (!exact) return null;
      const swaps = fill.plan.legs.reduce((a, l) => a + l.path.length, 0), gasWei = gasPrice.mul(BASE_GAS + GAS_PER_SWAP * swaps);
      // The solver has to recover gas from the trade, as rivals' bids already do.
      const score = order.kind === 'sell'
        ? tradeScore(order, fill.plan.input, exact.sub(gasWei.mul(E18).div(pb)), pb)
        : exact.lt(t.buyAmount) ? null : tradeScore(order, fill.plan.input.add(gasWei.mul(E18).div(ps)), BigNumber.from(t.buyAmount), pb);
      if (!score) return null;
      return {
        score: score.toString(), rank: 1 + bids.filter(b => BigNumber.from(b.score).gt(score)).length,
        gapBps: num(BigNumber.from(top.score).sub(score)) / num(value) * 1e4, swaps,
        pools: fill.plan.legs.map(l => l.path.map(p => p.protocol).join('>')), netAmount: (order.kind === 'sell' ? exact : fill.plan.input).toString(),
        quoteErrorBps: exact.isZero() ? undefined : num(fill.plan.output.sub(exact)) / num(exact) * 1e4,
      };
    };
    row.v2 = await this.whenIdle(() => attempt(pools.v2));
    row.v2v3 = await this.whenIdle(() => attempt(pools.all));
    if (!row.v2v3) row.note = `no route (${pools.v2Count} V2, ${pools.v3Count} V3 pools)`;
  }

  summary() {
    const rows = this.rows.filter(r => r.method === METHOD);
    const part = (k: 'v2' | 'v2v3') => {
      const done = rows.filter(r => r[k]), gaps = done.map(r => (r[k] as ReplayAttempt).gapBps).sort((a, b) => a - b);
      return {
        routed: done.length, wouldWin: done.filter(r => (r[k] as ReplayAttempt).rank === 1).length,
        validBids: done.filter(r => !(r[k] as ReplayAttempt).score.startsWith('-')).length,
        medianGapBps: gaps.length ? Number(gaps[Math.floor(gaps.length / 2)].toFixed(3)) : null,
      };
    };
    return {
      auctionsThisRun: this.auctions, orders: rows.length, earlierMethodRows: this.rows.length - rows.length,
      maxQuoteErrorBps: rows.reduce((a, r) => Math.max(a, Math.abs(r.v2v3?.quoteErrorBps || 0)), 0),
      scoreCheckFailed: rows.filter(r => typeof r.feeBps === 'number' && r.feeBps < -0.001).length,
      v2: part('v2'), v2v3: part('v2v3'), rateLimited: this.rateLimited, pausedForSeconds: Math.max(0, Math.round((this.resumeAt - Date.now()) / 1000)), errors: this.errors, lastError: this.lastError, stopped: this.stopped, recent: rows.slice(-20),
    };
  }

  private async load(): Promise<void> {
    try {
      await fs.promises.mkdir(this.dir, { recursive: true });
      for (const f of (await fs.promises.readdir(this.dir)).filter(x => x.endsWith('.jsonl')).sort()) {
        const text = await fs.promises.readFile(path.join(this.dir, f), 'utf8'); this.bytes += text.length;
        for (const line of text.split('\n')) if (line) try { this.keep(JSON.parse(line)); } catch { /* half-written last line */ }
      }
    } catch (e) { logger.warn(`[Replay] could not read earlier results: ${e instanceof Error ? e.message : String(e)}`); }
  }
  private keep(r: ReplayRow) { this.rows.push(r); if (this.rows.length > 20000) this.rows.shift(); }
  private async save(rows: ReplayRow[]): Promise<void> {
    if (rows.length === 0) return;
    const text = rows.map(r => JSON.stringify(r) + '\n').join('');
    if (this.bytes + text.length > this.maxBytes) { rows.forEach(r => this.keep(r)); this.stopped = true; logger.warn('[Replay] size limit reached, stopped'); return; }
    await fs.promises.mkdir(this.dir, { recursive: true });
    await fs.promises.appendFile(path.join(this.dir, `${new Date().toISOString().slice(0, 10)}.jsonl`), text);
    this.bytes += text.length;
    rows.forEach(r => this.keep(r));
  }
}

/** CoW marks native ETH with a placeholder address. Pools hold WETH, which unwraps 1:1. */
const poolToken = (t: string) => (t.toLowerCase() === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' ? HUBS[0] : t.toLowerCase());

/** Same size as the rival bid, so partially filled orders compare like for like. */
async function route(router: LocalSearchRouter, order: ApiOrder, t: ApiTrade, m: MarketsByToken): Promise<{ plan: RoutedPlan } | null> {
  if (order.kind === 'sell') { const plan = await router.route(poolToken(t.sellToken), poolToken(t.buyToken), BigNumber.from(t.sellAmount), m); return plan ? { plan } : null; }
  const want = BigNumber.from(t.buyAmount), max = want.mul(order.sellAmount).div(order.buyAmount);
  const parsed = {
    uid: order.uid, sellToken: poolToken(t.sellToken), buyToken: poolToken(t.buyToken), sellAmount: max, buyAmount: want, kind: 'buy', limitPrice: want.mul(E18).div(max),
    partiallyFillable: order.partiallyFillable, validTo: 0, owner: '', feeAmount: BigNumber.from(0), minBuyAmountAfterFee: want, maxSellAmountAfterFee: max,
  } as ParsedOrder;
  const r = await router.findOptimalRoute(parsed, m); if (!r) return null;
  const legs = r.routes.map(x => ({ path: x.path, tokens: x.tokens, input: x.inputAmount, output: x.outputAmount }));
  // A hair more input covers rounding between the search and the exact quote.
  const plan = await scalePlan({ legs, input: r.totalInput, output: r.totalOutput, gas: 0, evaluations: 0 }, r.totalInput.mul(1000001).div(1000000).add(1));
  return plan ? { plan } : null;
}
function num(b: BigNumber): number { return parseFloat(b.toString()); }
function where(a: ReplayAttempt | null, r: ReplayRow) { return a ? `rank ${a.rank}/${r.bids + 1}, ${a.gapBps.toFixed(2)} bps behind` : 'no route'; }

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (res.status === 429) throw new RateLimited((Number(res.headers.get('retry-after')) || 0) * 1000);
  if (!res.ok) throw new ApiError(`${res.status} from ${new URL(url).pathname.slice(0, 60)}`);
  return res.json();
}
