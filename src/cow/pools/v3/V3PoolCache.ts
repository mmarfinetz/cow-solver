import { ethers } from 'ethers';
import { MarketsByToken } from '../../../types';
import { EthMarket } from '../../../EthMarket';
import { within } from '../../utils/within';
import logger from '../../../utils/logger';
import { liquidityAt, V3State } from './V3Math';
import { findPools, HUBS, Lenient, marketFor, poolSlots, readSlots, readTicks, V3Market, V3PoolRef, V3Slot, worthReading } from './V3PoolReader';

const REFRESH_MS = 30_000;
/** A price older than this is not traded on. */
const TRADE_MS = 10_000;
/** A price older than this counts as lost in stats(). */
const HEALTHY_MS = 60_000;
/** Fresh enough at solve time not to ask again. */
const FRESH_MS = 2_000;
/** Give up on one RPC read after this long. ethers itself waits up to two minutes. */
const READ_MS = 2_000;
/** Prices wait this long for the position changes read beside them. Later answers count from the next read on. */
const EVENTS_MS = 300;
/** Reload ticks this often even if nothing looks wrong. */
const TICKS_MS = 10 * 60_000;
/** The same, for pools an auction names while position changes cannot be watched. */
const UNWATCHED_TICKS_MS = 60_000;
/** Events are read again from this many blocks back, because RPC nodes are not all at the same block. */
const EVENT_OVERLAP = 8;
/** Pairs seen in auctions stay on the background refresh this long. */
const KEEP_MS = 10 * 60_000;
const MISSING_MS = 60 * 60_000;
const MAX_TOKENS = 200;
const MAX_PAIRS = MAX_TOKENS * (HUBS.length + 1);
/** Pairs looked up per step: three batches of calls, after which newer requests get a turn. */
const LOOKUP_PAIRS = 56;
const IDLE_PAIRS = 200;

const MINT = ethers.utils.id('Mint(address,address,int24,int24,uint128,uint256,uint256)');
const BURN = ethers.utils.id('Burn(address,int24,int24,uint128,uint256,uint256)');

export type Pair = [string, string];
const pairKey = ([a, b]: Pair) => (a < b ? `${a}:${b}` : `${b}:${a}`);
const HUB_PAIRS: Pair[] = HUBS.flatMap((a, i) => HUBS.slice(i + 1).map((b): Pair => [a, b]));

interface Entry {
  ref: V3PoolRef; state: V3State | null; market: V3Market | null;
  /** When the price was read. */
  at: number;
  ticksAt: number;
  /** Positions changed since the ticks were read. */
  moved: boolean;
}

/**
 * Live Uniswap V3 and PancakeSwap V3 pools, quoted from memory.
 *
 * Hub-to-hub pools are kept warm in the background. The pools for an auction's
 * pairs, direct and against the hubs, are looked up the first time an auction
 * names them, then kept warm while auctions go on using them.
 *
 * One worker does all the reading, a step at a time. Requests only add pairs to
 * its queues, where repeats merge, so a slow RPC cannot build up a backlog.
 */
export class V3PoolCache {
  private entries = new Map<string, Entry>();
  private slots = new Map<string, { address: string | null; at: number }>();
  private wanted = new Map<string, { pair: Pair; at: number }>();
  /** Named by an auction, prices not read yet. Read before anything else. */
  private urgent = new Map<string, Pair>();
  /** Pairs with pools never looked up, newest first. */
  private unknown = new Map<string, Pair>();
  private idle = new Map<string, Pair>();
  private waiting: { keys: Set<string>; done: () => void }[] = [];
  private working = false;
  private timer: NodeJS.Timeout | null = null;
  private lastError: string | null = null;
  private tickReloads = 0;
  /** Block of the newest position change seen, or null while they cannot be read. */
  private eventBlock: number | null = null;
  private watchedSince = Infinity;
  private watching: Promise<void> | null = null;

  constructor(private provider: ethers.providers.Provider, private now: () => number = Date.now) {}

  async start(): Promise<void> {
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const p of [...HUB_PAIRS, ...this.stillWanted()]) this.idle.set(pairKey(p), p);
      if (!this.working) void this.work();
    }, REFRESH_MS);
    this.timer.unref?.();
    await this.ask(HUB_PAIRS);
    logger.info('V3 pool cache started', this.stats());
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /**
   * Brings the pools for these orders up to date, or as far as `budgetMs` allows; the rest finishes in the background.
   * @param trades sell and buy token of each order, most valuable first
   */
  async prepare(trades: Pair[], budgetMs: number): Promise<void> {
    const tokens = new Set<string>(), pairs = new Map<string, Pair>(), add = (p: Pair) => { if (p[0] !== p[1]) pairs.set(pairKey(p), p); };
    for (const [a, b] of trades.map(([x, y]): Pair => [x.toLowerCase(), y.toLowerCase()])) {
      const fresh = [a, b].filter(t => !HUBS.includes(t) && !tokens.has(t));
      if (tokens.size + fresh.length > MAX_TOKENS) continue;
      add([a, b]);
      for (const t of fresh) { tokens.add(t); for (const h of HUBS) add([t, h]); }
    }
    HUB_PAIRS.forEach(p => pairs.delete(pairKey(p)));
    for (const [k, pair] of pairs) { this.wanted.delete(k); this.wanted.set(k, { pair, at: this.now() }); }
    while (this.wanted.size > MAX_PAIRS) this.wanted.delete(this.wanted.keys().next().value as string);
    const ready = this.ask([...HUB_PAIRS, ...pairs.values()]);
    if (budgetMs > 0) await within(budgetMs, ready);
  }

  private stillWanted(): Pair[] {
    for (const [k, w] of this.wanted) if (this.now() - w.at > KEEP_MS) this.wanted.delete(k);
    return [...this.wanted.values()].map(w => w.pair);
  }

  /** Reads these pairs next. Resolves once each has been read, or has failed to be. */
  private ask(pairs: Pair[]): Promise<void> {
    for (const p of pairs) this.urgent.set(pairKey(p), p);
    const ready = new Promise<void>(done => this.waiting.push({ keys: new Set(pairs.map(pairKey)), done }));
    if (!this.working) void this.work();
    return ready;
  }

  /** Runs until the queues are empty: auctions first, then new lookups, then the background refresh. Never rejects. */
  private async work(): Promise<void> {
    this.working = true;
    const take = (queue: Map<string, Pair>, n = Infinity) => { const out: Pair[] = []; for (const [k, p] of queue) { if (out.length >= n) break; out.push(p); queue.delete(k); } return out; };
    while (this.urgent.size || this.unknown.size || this.idle.size) {
      let ok = true;
      const lenient: Lenient = { ms: READ_MS, failed: e => { ok = false; this.lastError = String(e?.error?.error?.code || e?.error?.code || e?.code || 'read failed'); } }; // never the message, which can hold the RPC URL
      try {
        if (this.urgent.size) {
          const pairs = take(this.urgent); await this.load(pairs, true, lenient);
          const first = pairs.filter(p => this.missing(p).length > 0).map((p): [string, Pair] => [pairKey(p), p]);
          this.unknown = new Map([...first, ...this.unknown].slice(0, MAX_PAIRS));
        } else if (this.unknown.size) {
          const pairs = take(this.unknown, LOOKUP_PAIRS);
          if (await this.discover(pairs, lenient)) await this.load(pairs, true, lenient);
          else this.unknown.clear(); // the RPC is down: whoever still needs these asks again
        } else {
          const pairs = take(this.idle, IDLE_PAIRS); await this.load(pairs, false, lenient);
          for (const p of pairs) if (this.missing(p).length > 0) this.unknown.set(pairKey(p), p);
        }
      } catch (e) { lenient.failed(e); }
      if (ok) this.lastError = null; else logger.debug('V3 pool refresh incomplete', { error: this.lastError });
      this.waiting = this.waiting.filter(w => {
        for (const k of w.keys) if (!this.urgent.has(k) && !this.unknown.has(k)) w.keys.delete(k);
        if (w.keys.size === 0) w.done();
        return w.keys.size > 0;
      });
    }
    this.working = false;
  }

  /** The pools of this pair that were never looked up, or not found long ago. */
  private missing(pair: Pair): V3Slot[] {
    return poolSlots([pair]).filter(s => { const k = this.slots.get(s.key); return !k || (k.address === null && this.now() - k.at > MISSING_MS); });
  }

  /** Looks up new pools and keeps every answer that arrives. False if none did. */
  private async discover(pairs: Pair[], lenient: Lenient): Promise<boolean> {
    const slots = pairs.flatMap(p => this.missing(p)); if (slots.length === 0) return true;
    let answered = false;
    (await findPools(this.provider, slots, undefined, lenient)).forEach((ref, i) => {
      if (ref === undefined) return;
      answered = true;
      this.slots.set(slots[i].key, { address: ref?.address || null, at: this.now() });
      if (ref && !this.entries.has(ref.address)) this.entries.set(ref.address, { ref, state: null, market: null, at: 0, ticksAt: 0, moved: false });
    });
    return answered;
  }

  /** Reads prices for the known pools of these pairs, and ticks where they are out of date. */
  private async load(pairs: Pair[], urgent: boolean, lenient: Lenient): Promise<void> {
    const at = this.now(), due = new Set<Entry>(); // `at` is when the read starts, so a slow one does not make prices look newer
    for (const s of poolSlots(pairs)) { const a = this.slots.get(s.key)?.address, e = a ? this.entries.get(a) : undefined; if (e && at - e.at > FRESH_MS) due.add(e); }
    if (due.size === 0) return;
    this.watching = this.watching || this.watchPositions().finally(() => { this.watching = null; });
    const list = [...due], [read] = await Promise.all([readSlots(this.provider, list.map(e => e.ref), undefined, lenient), within(EVENTS_MS, this.watching)]);
    const worth = new Set(worthReading(list.map(e => e.ref), read)), wrong: number[] = [], old: number[] = [];
    list.forEach((e, i) => {
      const s = read[i]; if (!s) return;
      if (!worth.has(i)) { e.market = null; e.state = null; e.at = at; return; }
      // Walking the ticks in memory to the new price must give the pool's own liquidity. If not, positions changed.
      if (e.state && !e.moved && liquidityAt(e.state, s.tick) === s.liquidity && this.roomy(e.state, s.tick)) {
        this.set(e, { ...e.state, ...s }, at);
        const watched = this.eventBlock !== null && e.ticksAt >= this.watchedSince;
        if (at - e.ticksAt >= (watched || !urgent ? TICKS_MS : UNWATCHED_TICKS_MS)) old.push(i);
      } else wrong.push(i); // the last market stays usable until the new ticks arrive or its price is too old
    });
    const reload = [...wrong, ...old]; if (reload.length === 0) return;
    const moved = reload.map(i => list[i].moved); reload.forEach(i => { list[i].moved = false; }); // a change seen from here on needs another reload
    (await readTicks(this.provider, reload.map(i => list[i].ref), reload.map(i => read[i]!), undefined, lenient)).forEach((state, k) => {
      const e = list[reload[k]];
      if (!state) { e.moved = e.moved || moved[k]; return; }
      this.tickReloads++; e.ticksAt = at; this.set(e, state, at);
    });
    if (this.entries.size > 4000) for (const [a, e] of this.entries) if (at - e.at > KEEP_MS) { this.entries.delete(a); for (const [k, v] of this.slots) if (v.address === a) this.slots.delete(k); }
  }

  /**
   * Flags pools whose positions changed, from the Mint and Burn events of all V3 pools. Slot reads
   * only show changes at the current price. Where the RPC will not serve events, ticks reload more often.
   */
  private async watchPositions(): Promise<void> {
    try {
      if (this.eventBlock === null) {
        const since = this.now(), head = await within(READ_MS, this.provider.getBlockNumber());
        if (head) { this.eventBlock = head; this.watchedSince = since; }
        return;
      }
      const logs = await within(READ_MS, this.provider.getLogs({ fromBlock: Math.max(0, this.eventBlock - EVENT_OVERLAP), toBlock: 'latest', topics: [[MINT, BURN]] }));
      if (!logs) { this.eventBlock = null; return; }
      for (const l of logs) {
        this.eventBlock = Math.max(this.eventBlock, l.blockNumber);
        // Mint's data starts with the sender, then the amount. Burning zero only collects fees.
        const at = l.topics[0] === MINT ? 66 : 2, e = this.entries.get(l.address.toLowerCase());
        if (e && BigInt('0x' + l.data.slice(at, at + 64)) > 0n) e.moved = true;
      }
    } catch { this.eventBlock = null; }
  }

  /** False when the price is near the end of the loaded ticks. */
  private roomy(s: V3State, tick: number): boolean { const edge = (s.maxTick - s.minTick) / 8; return tick - s.minTick > edge && s.maxTick - tick > edge; }
  private set(e: Entry, state: V3State, at: number): void { e.state = state; e.at = at; e.market = marketFor(e.ref, state); }

  /** Pools whose price is at most this old. */
  private current(maxAge: number): V3Market[] {
    const now = this.now();
    return [...this.entries.values()].filter(e => e.market && now - e.at <= maxAge).map(e => e.market as V3Market);
  }

  /** `base` plus the live V3 pools, which replace any other market for the same address. `base` is not changed. */
  mergeInto(base: MarketsByToken): MarketsByToken {
    const live = this.current(TRADE_MS); if (live.length === 0) return base;
    const own = new Set(live.map(m => m.marketAddress.toLowerCase())), added = new Map<string, V3Market[]>();
    for (const m of live) for (const t of m.tokens) { const l = added.get(t); if (l) l.push(m); else added.set(t, [m]); }
    const out: MarketsByToken = { ...base };
    for (const [t, list] of added) out[t] = [...list, ...(base[t] || []).filter(m => !own.has(m.marketAddress?.toLowerCase()))];
    return out;
  }

  /**
   * The same markets, with live tick-by-tick quotes for V3 pools that an auction listed without their ticks.
   * They keep their place in the auction's liquidity list. `markets` is not changed.
   */
  requote(markets: MarketsByToken): MarketsByToken {
    const live = new Map(this.current(TRADE_MS).map(m => [m.marketAddress.toLowerCase(), m])), swapped = new Map<EthMarket, V3Market>();
    if (live.size === 0) return markets;
    const exact = (m: EthMarket): EthMarket => {
      const l = m instanceof V3Market ? undefined : live.get(m.marketAddress?.toLowerCase()); if (!l) return m;
      if (!swapped.has(m)) swapped.set(m, l.listedAs(m.auctionLiquidityIndex));
      return swapped.get(m)!;
    };
    return Object.fromEntries(Object.entries(markets).map(([t, list]) => [t, list.map(exact)]));
  }

  stats() {
    const live = this.current(HEALTHY_MS), oldest = Math.min(...[...this.entries.values()].filter(e => e.market).map(e => e.at));
    const tokens = new Set([...this.wanted.values()].flatMap(w => w.pair).filter(t => !HUBS.includes(t)));
    return { poolsKnown: this.entries.size, poolsLive: live.length, tokensTracked: tokens.size, ticksLoaded: live.reduce((a, m) => a + m.state.ticks.length, 0), oldestSeconds: Number.isFinite(oldest) ? Math.round((this.now() - oldest) / 1000) : null, tickReloads: this.tickReloads, positionsWatched: this.eventBlock !== null, lastError: this.lastError };
  }
}

let instance: V3PoolCache | null = null;
export const initV3PoolCache = (provider: ethers.providers.Provider): V3PoolCache => (instance = instance || new V3PoolCache(provider));
export const getV3PoolCache = (): V3PoolCache | null => instance;
export const resetV3PoolCache = (c: V3PoolCache | null = null): void => { instance = c; };
