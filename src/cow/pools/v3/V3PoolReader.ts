import { BigNumber, ethers } from 'ethers';
import { EthMarket } from '../../../EthMarket';
import { within } from '../../utils/within';
import { MIN_TICK, MAX_TICK, V3State, V3Tick, quoteExactInput, spacingForFee } from './V3Math';

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
export interface V3Dex { name: string; factory: string; quoter: string; tickLens: string; fees: number[] }
export const V3_DEXES: V3Dex[] = [
  { name: 'UniswapV3', factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984', quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', tickLens: '0xbfd8137f7d1516D3ea5cA83523914859ec47F573', fees: [100, 500, 3000, 10000] },
  { name: 'PancakeSwapV3', factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', tickLens: '0x9a489505a00cE272eAa5e07Dba6491314CaE3796', fees: [100, 500, 2500, 10000] },
];
/** WETH, USDC, USDC.e, USDT, ARB, WBTC, DAI */
export const HUBS = [
  '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', '0xaf88d065e77c8cc2239327c5edb3a432268e5831', '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8',
  '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', '0x912ce59144191c1204e64559fe8253a0e49e6548', '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f',
  '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1',
];
const abi = new ethers.utils.Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
  'function slot0()', 'function liquidity()', 'function getPool(address,address,uint24)', 'function getPopulatedTicksInWord(address pool, int16 word)',
]);
const SLOT0 = abi.encodeFunctionData('slot0'), LIQUIDITY = abi.encodeFunctionData('liquidity');

export type Call = { target: string; data: string };
export interface V3PoolRef { address: string; token0: string; token1: string; fee: number; dex: V3Dex }
export interface Slot { sqrtPriceX96: bigint; tick: number; liquidity: bigint }

const word = (hex: string, i: number) => BigInt('0x' + (hex.slice(2 + 64 * i, 66 + 64 * i) || '0'));
const signed = (x: bigint) => BigInt.asIntN(256, x);

/** What a call returned, null if the call itself failed, or undefined if a lenient read never got an answer. */
export type Answer = string | null | undefined;
/** Accept a partial read: a batch that fails, or takes longer than `ms`, goes unanswered and `failed` hears about it. */
export interface Lenient { ms: number; failed: (error: any) => void }

/** Runs calls through Multicall3. A batch the endpoint fails to answer rejects, unless `lenient`. */
export async function multicall(provider: ethers.providers.Provider, list: Call[], block?: number, batch = 150, lenient?: Lenient): Promise<Answer[]> {
  const chunks: Call[][] = [];
  for (let i = 0; i < list.length; i += batch) chunks.push(list.slice(i, i + batch));
  const out: Answer[][] = [];
  // Three at a time: quick without tripping public endpoints' rate limits.
  for (let i = 0; i < chunks.length; i += 3) {
    const round = await Promise.all(chunks.slice(i, i + 3).map(c => aggregate(provider, c, block, lenient)));
    out.push(...round);
    // When a whole round goes unanswered the endpoint is down, so do not spend a timeout on each batch that is left.
    if (round.flat().every(r => r === undefined)) { out.push(...chunks.slice(i + 3).map(c => c.map(() => undefined))); break; }
  }
  return out.flat();
}

async function aggregate(provider: ethers.providers.Provider, c: Call[], block?: number, lenient?: Lenient): Promise<Answer[]> {
  const read = async (): Promise<Answer[]> => {
    const data = abi.encodeFunctionData('aggregate3', [c.map(x => ({ target: x.target, allowFailure: true, callData: x.data }))]);
    const raw = await provider.call({ to: MULTICALL3, data }, block);
    return abi.decodeFunctionResult('aggregate3', raw)[0].map((r: any) => (r.success && r.returnData !== '0x' ? r.returnData : null));
  };
  try {
    if (!lenient) return await read();
    const got = await within(lenient.ms, read()); if (got) return got;
    lenient.failed({ code: 'TIMEOUT' });
  } catch (e: any) {
    if (refused(e) && c.length > 1) {
      // Most likely past the endpoint's gas limit. Halves need less.
      const half = c.length >> 1;
      return [...await aggregate(provider, c.slice(0, half), block, lenient), ...await aggregate(provider, c.slice(half), block, lenient)];
    }
    if (!lenient) throw e;
    lenient.failed(e);
  }
  return c.map(() => undefined);
}

/**
 * Whether the node itself turned the batch down, so that a smaller one may work. ethers gives every failed
 * eth_call the code CALL_EXCEPTION, also when the endpoint is overloaded or out of reach. Splitting then
 * would only add to its load.
 */
function refused(e: any): boolean {
  if (e?.code !== 'CALL_EXCEPTION') return false;
  const http = e.error, rpc = http?.error?.code;
  if (!http) return true;
  if (typeof rpc === 'number') return rpc !== -32005 && rpc !== 429; // the codes for a rate limit
  return http.status === 413 || /"code"\s*:\s*-32(?!005)/.test(String(http.body));
}

export interface V3Slot { a: string; b: string; fee: number; dex: V3Dex; key: string }
/** Every pool that could exist for these pairs. */
export function poolSlots(pairs: [string, string][]): V3Slot[] {
  return pairs.flatMap(([x, y]) => { const [a, b] = x < y ? [x, y] : [y, x]; return V3_DEXES.flatMap(dex => dex.fees.map(fee => ({ a, b, fee, dex, key: `${dex.name}:${a}:${b}:${fee}` }))); });
}
/** Address per slot; null when the factory has no such pool, undefined when the lookup failed. */
export async function findPools(provider: ethers.providers.Provider, slots: V3Slot[], block?: number, lenient?: Lenient): Promise<(V3PoolRef | null | undefined)[]> {
  const got = await multicall(provider, slots.map(s => ({ target: s.dex.factory, data: abi.encodeFunctionData('getPool', [s.a, s.b, s.fee]) })), block, 150, lenient);
  return got.map((r, i) => {
    if (!r) return undefined;
    const address = '0x' + r.slice(-40).toLowerCase(), s = slots[i];
    return /^0x0+$/.test(address) ? null : { address, token0: s.a, token1: s.b, fee: s.fee, dex: s.dex };
  });
}

export async function readSlots(provider: ethers.providers.Provider, pools: V3PoolRef[], block?: number, lenient?: Lenient): Promise<(Slot | null)[]> {
  const got = await multicall(provider, pools.flatMap(p => [{ target: p.address, data: SLOT0 }, { target: p.address, data: LIQUIDITY }]), block, 200, lenient);
  return pools.map((_, i) => {
    const s = got[2 * i], l = got[2 * i + 1]; if (!s || !l) return null;
    const sqrtPriceX96 = word(s, 0); if (sqrtPriceX96 === 0n) return null;
    return { sqrtPriceX96, tick: Number(signed(word(s, 1))), liquidity: word(l, 0) };
  });
}

/** Bitmap words to load each side of the price. One word is 256 tick spacings: 2.6% of price at spacing 1, 29% at 10. */
const radius = (spacing: number) => (spacing === 1 ? 4 : 1);

/** Adds the ticks around the current price. Null if any of a pool's words could not be read, since a gap would give wrong quotes. */
export async function readTicks(provider: ethers.providers.Provider, pools: V3PoolRef[], slots: Slot[], block?: number, lenient?: Lenient): Promise<(V3State | null)[]> {
  const plan = pools.map((p, i) => {
    const spacing = spacingForFee(p.fee), at = Math.floor(Math.floor(slots[i].tick / spacing) / 256), r = radius(spacing);
    const limit = Math.floor(Math.floor(MAX_TICK / spacing) / 256), lowest = Math.floor(Math.ceil(MIN_TICK / spacing) / 256);
    return { spacing, lo: Math.max(lowest, at - r), hi: Math.min(limit, at + r) };
  });
  const calls = pools.flatMap((p, i) => { const c: Call[] = []; for (let w = plan[i].lo; w <= plan[i].hi; w++) c.push({ target: p.dex.tickLens, data: abi.encodeFunctionData('getPopulatedTicksInWord', [p.address, w]) }); return c; });
  // Each call reads up to 256 ticks, about 3M gas, so keep batches small.
  const got = await multicall(provider, calls, block, 10, lenient);
  // A call that ran out of gas inside a batch looks like any other failure, so ask again on its own.
  const failed = got.flatMap((r, i) => (r === null ? [i] : []));
  if (failed.length) (await multicall(provider, failed.map(i => calls[i]), block, 1, lenient)).forEach((r, j) => { got[failed[j]] = r; });
  let k = 0;
  return pools.map((p, i) => {
    const { spacing, lo, hi } = plan[i], ticks: V3Tick[] = []; let whole = true;
    for (let w = lo; w <= hi; w++) {
      const r = got[k++]; if (!r) { whole = false; continue; }
      const n = Number(word(r, 1));
      for (let j = 0; j < n; j++) ticks.push({ index: Number(signed(word(r, 2 + 3 * j))), net: signed(word(r, 3 + 3 * j)) });
    }
    if (!whole) return null;
    ticks.sort((a, b) => a.index - b.index);
    return { ...slots[i], fee: p.fee, tickSpacing: spacing, ticks, minTick: lo * 256 * spacing, maxTick: (hi * 256 + 255) * spacing };
  });
}

/** Leaves out empty pools and those with under a thousandth of the deepest in-range liquidity for the same pair. */
export function worthReading(pools: V3PoolRef[], slots: (Slot | null)[]): number[] {
  const best = new Map<string, bigint>(), key = (p: V3PoolRef) => `${p.token0}:${p.token1}`;
  pools.forEach((p, i) => { const L = slots[i]?.liquidity || 0n; if (L > (best.get(key(p)) || 0n)) best.set(key(p), L); });
  return pools.map((_, i) => i).filter(i => { const L = slots[i]?.liquidity || 0n; return L > 0n && L * 1000n >= (best.get(key(pools[i])) as bigint); });
}

/** A V3 pool that quotes from memory, tick by tick. A trade that runs past the ticks in memory quotes zero. */
export class V3Market extends EthMarket {
  readonly fee: number;
  /** The same tier, under the name the genetic router reads. */
  readonly feeTier: number;
  /** getTokensOut is exact and needs no RPC, so it is always the better source for a quote. */
  readonly quotesLocally = true;
  readonly quoter?: string;
  constructor(address: string, token0: string, token1: string, protocol: string, readonly state: V3State, quoter?: string) {
    super(address, [token0, token1], protocol, token0);
    this.fee = this.feeTier = state.fee; this.quoter = quoter;
  }
  async getTokensOut(tokenIn: string, tokenOut: string, amountIn: BigNumber): Promise<BigNumber> {
    const i = tokenIn.toLowerCase(), o = tokenOut.toLowerCase(), [t0, t1] = this.tokens.map(t => t.toLowerCase());
    if (!((i === t0 && o === t1) || (i === t1 && o === t0)) || amountIn.lte(0)) return BigNumber.from(0);
    return BigNumber.from((quoteExactInput(this.state, i === t0, amountIn.toBigInt()) || 0n).toString());
  }
  async updateReserves(): Promise<void> { /* the cache replaces the market instead */ }
  async getTradingFee(): Promise<BigNumber> { return BigNumber.from(this.fee); }
  /** The same pool, settled through this entry of the auction's liquidity list. */
  listedAs(auctionLiquidityIndex?: number): V3Market {
    const m = new V3Market(this.marketAddress, this.tokens[0], this.tokens[1], this.protocol, this.state, this.quoter);
    m.auctionLiquidityIndex = auctionLiquidityIndex;
    return m;
  }
}
export const marketFor = (p: V3PoolRef, s: V3State) => new V3Market(p.address, p.token0, p.token1, p.dex.name, s, p.dex.quoter);

/** Parses a concentrated-liquidity pool from an auction. Null unless it carries its ticks. */
export function marketFromAuction(pool: any): V3Market | null {
  try {
    const net = pool.liquidityNet ? Object.entries(pool.liquidityNet).map(([i, n]) => ({ index: Number(i), net: BigInt(String(n)) }))
      : Array.isArray(pool.ticks) ? pool.ticks.map((t: any) => ({ index: Number(t.index), net: BigInt(String(t.liquidityNet)) })) : [];
    const f = Number(pool.fee), fee = Math.round(f < 1 ? f * 1e6 : f); // CoW sends a decimal fraction
    if (!pool.address || !Array.isArray(pool.tokens) || pool.tokens.length !== 2 || net.length === 0 || !(fee > 0 && fee < 1e6) || pool.tick === undefined || pool.tick === null) return null;
    if (net.some((t: V3Tick) => !Number.isInteger(t.index) || t.index < MIN_TICK || t.index > MAX_TICK)) return null;
    const [t0, t1] = pool.tokens.map((t: string) => t.toLowerCase()).sort(), ticks = net.filter((t: V3Tick) => t.net !== 0n).sort((a: V3Tick, b: V3Tick) => a.index - b.index);
    if (ticks.length === 0) return null;
    const m = new V3Market(pool.address, t0, t1, 'CoW-ConcentratedLiquidity', {
      sqrtPriceX96: BigInt(pool.sqrtPriceX96 || pool.sqrtPrice), tick: Number(pool.tick), liquidity: BigInt(pool.liquidity), fee, tickSpacing: spacingForFee(fee), ticks,
      minTick: ticks[0].index, maxTick: ticks[ticks.length - 1].index,
    });
    m.auctionLiquidityIndex = pool.auctionLiquidityIndex;
    return m;
  } catch { return null; }
}
