import { ethers } from 'ethers';
import { MarketsByToken } from '../../../types';
import { within } from '../../utils/within';
import logger from '../../../utils/logger';
import { liquidityAt, V3State } from './V3Math';
import { findPools, HUBS, marketFor, poolSlots, readSlots, readTicks, V3Market, V3PoolRef, V3Slot, worthReading } from './V3PoolReader';

const REFRESH_MS = 30_000;
/** A price older than this is not traded on. */
const MAX_AGE_MS = 60_000;
/** Fresh enough at solve time not to ask again. */
const FRESH_MS = 2_000;
/** Reload ticks this often even if nothing looks wrong. */
const TICKS_MS = 10 * 60_000;
/** Tokens seen in auctions stay on the background refresh this long. */
const KEEP_MS = 10 * 60_000;
const MISSING_MS = 60 * 60_000;
const MAX_TOKENS = 200;

interface Entry { ref: V3PoolRef; state: V3State | null; market: V3Market | null; at: number; ticksAt: number }

/**
 * Live Uniswap V3 and PancakeSwap V3 pools, quoted from memory.
 *
 * Hub-to-hub pools are kept warm in the background. A token's pools against
 * the hubs are looked up the first time an auction names it, then kept warm
 * while auctions go on using it.
 */
export class V3PoolCache {
  private entries = new Map<string, Entry>();
  private slots = new Map<string, { address: string | null; at: number }>();
  private wanted = new Map<string, number>();
  private busy: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private lastError: string | null = null;
  private tickReloads = 0;

  constructor(private provider: ethers.providers.Provider, private now: () => number = Date.now) {}

  async start(): Promise<void> {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.refresh([]); }, REFRESH_MS);
    this.timer.unref?.();
    await this.refresh([]);
    logger.info('V3 pool cache started', this.stats());
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** Brings the pools for these tokens up to date, or as far as `budgetMs` allows; the rest finishes in the background. */
  async prepare(tokens: string[], budgetMs: number): Promise<void> {
    const list = [...new Set(tokens.map(t => t.toLowerCase()))].filter(t => !HUBS.includes(t)).slice(0, MAX_TOKENS);
    for (const t of list) { this.wanted.delete(t); this.wanted.set(t, this.now()); }
    while (this.wanted.size > MAX_TOKENS) this.wanted.delete(this.wanted.keys().next().value as string);
    if (budgetMs > 0) await within(budgetMs, this.refresh(list)); else void this.refresh(list);
  }

  /** One refresh at a time. Never rejects. */
  private refresh(first: string[]): Promise<void> {
    const run = this.busy.then(() => this.update(first)).then(() => { this.lastError = null; }, e => {
      this.lastError = e?.code || 'read failed'; // the message can hold the RPC URL
      logger.debug('V3 pool refresh failed', { error: this.lastError });
    });
    this.busy = run;
    return run;
  }

  private async update(first: string[]): Promise<void> {
    const now = this.now();
    for (const [t, at] of this.wanted) if (now - at > KEEP_MS) this.wanted.delete(t);
    const tokens = first.length ? first : [...this.wanted.keys()], pairs: [string, string][] = [];
    for (let i = 0; i < HUBS.length; i++) {
      for (let j = i + 1; j < HUBS.length; j++) pairs.push([HUBS[i], HUBS[j]]);
      for (const t of tokens) pairs.push([t, HUBS[i]]);
    }
    for (let i = 0; i < first.length && first.length <= 20; i++) for (let j = i + 1; j < first.length; j++) pairs.push([first[i], first[j]]);
    const all = poolSlots(pairs), unknown = all.filter(s => { const k = this.slots.get(s.key); return !k || (k.address === null && now - k.at > MISSING_MS); });
    if (unknown.length) (await findPools(this.provider, unknown)).forEach((ref, i) => {
      if (ref === undefined) return;
      this.slots.set(unknown[i].key, { address: ref?.address || null, at: now });
      if (ref && !this.entries.has(ref.address)) this.entries.set(ref.address, { ref, state: null, market: null, at: 0, ticksAt: 0 });
    });
    const live = (s: V3Slot) => { const a = this.slots.get(s.key)?.address; return a ? this.entries.get(a) : undefined; };
    const due = [...new Set(all.map(live))].filter((e): e is Entry => !!e && this.now() - e.at > FRESH_MS);
    const read = await readSlots(this.provider, due.map(e => e.ref)), at = this.now();
    const worth = new Set(worthReading(due.map(e => e.ref), read)), reload: number[] = [];
    due.forEach((e, i) => {
      const s = read[i]; if (!s) return;
      if (!worth.has(i)) { e.market = null; e.state = null; e.at = at; return; }
      // Walking the ticks in memory to the new price must give the pool's own liquidity. If not, positions changed.
      if (e.state && at - e.ticksAt < TICKS_MS && liquidityAt(e.state, s.tick) === s.liquidity && this.roomy(e.state, s.tick)) this.set(e, { ...e.state, ...s }, at);
      else { e.market = null; reload.push(i); }
    });
    if (reload.length) (await readTicks(this.provider, reload.map(i => due[i].ref), reload.map(i => read[i]!))).forEach((state, k) => {
      const e = due[reload[k]];
      if (!state) return;
      this.tickReloads++; e.ticksAt = at; this.set(e, state, at);
    });
    if (this.entries.size > 4000) for (const [a, e] of this.entries) if (at - e.at > KEEP_MS) { this.entries.delete(a); for (const [k, v] of this.slots) if (v.address === a) this.slots.delete(k); }
  }
  /** False when the price is near the end of the loaded ticks. */
  private roomy(s: V3State, tick: number): boolean { const edge = (s.maxTick - s.minTick) / 8; return tick - s.minTick > edge && s.maxTick - tick > edge; }
  private set(e: Entry, state: V3State, at: number): void { e.state = state; e.at = at; e.market = marketFor(e.ref, state); }

  /** Pools whose price is recent enough to trade on. */
  private current(): V3Market[] {
    const now = this.now();
    return [...this.entries.values()].filter(e => e.market && now - e.at <= MAX_AGE_MS).map(e => e.market as V3Market);
  }

  /** `base` plus the live V3 pools, which replace any other market for the same address. `base` is not changed. */
  mergeInto(base: MarketsByToken): MarketsByToken {
    const live = this.current(); if (live.length === 0) return base;
    const own = new Set(live.map(m => m.marketAddress.toLowerCase())), added = new Map<string, V3Market[]>();
    for (const m of live) for (const t of m.tokens) added.set(t, [...(added.get(t) || []), m]);
    const out: MarketsByToken = { ...base };
    for (const [t, list] of added) out[t] = [...list, ...(base[t] || []).filter(m => !own.has(m.marketAddress?.toLowerCase()))];
    return out;
  }

  stats() {
    const live = this.current(), oldest = Math.min(...[...this.entries.values()].filter(e => e.market).map(e => e.at));
    return { poolsKnown: this.entries.size, poolsLive: live.length, tokensTracked: this.wanted.size, ticksLoaded: live.reduce((a, m) => a + m.state.ticks.length, 0), oldestSeconds: Number.isFinite(oldest) ? Math.round((this.now() - oldest) / 1000) : null, tickReloads: this.tickReloads, lastError: this.lastError };
  }
}

let instance: V3PoolCache | null = null;
export const initV3PoolCache = (provider: ethers.providers.Provider): V3PoolCache => (instance = instance || new V3PoolCache(provider));
export const getV3PoolCache = (): V3PoolCache | null => instance;
export const resetV3PoolCache = (c: V3PoolCache | null = null): void => { instance = c; };
