import { expect } from 'chai';
import { BigNumber, ethers } from 'ethers';
import { readFileSync } from 'fs';
import { join } from 'path';
import { liquidityAt, quoteExactInput, sqrtRatioAtTick, V3State } from '../../src/cow/pools/v3/V3Math';
import { HUBS, marketFromAuction, readSlots, readTicks, V3Market, V3PoolRef, V3_DEXES } from '../../src/cow/pools/v3/V3PoolReader';
import { resetV3PoolCache, V3PoolCache } from '../../src/cow/pools/v3/V3PoolCache';
import { normalizeAuctionLiquidity } from '../../src/cow/utils/ApiLiquidityNormalizer';
import { ProtocolAdapter } from '../../src/adapters/ProtocolAdapter';
import { CoWAdapter } from '../../src/cow/CoWAdapter';

const bn = BigNumber.from, E18 = bn(10).pow(18), [WETH, USDC] = HUBS, X = '0x' + 'ab'.repeat(20);
const vectors = JSON.parse(readFileSync(join(__dirname, '../fixtures/v3-swaps.json'), 'utf8')).cases;
const stateOf = (v: any): V3State => ({ sqrtPriceX96: BigInt(v.sq), tick: v.tick, liquidity: BigInt(v.L), fee: v.fee, tickSpacing: v.sp, ticks: v.ticks.map(([index, net]: any) => ({ index, net: BigInt(net) })), minTick: -887272, maxTick: 887272 });

const abi = new ethers.utils.Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) returns ((bool success, bytes returnData)[])', 'function slot0() returns (uint160,int24,uint16,uint16,uint16,uint32,bool)', 'function liquidity() returns (uint128)',
  'function getPool(address,address,uint24) returns (address)', 'function getPopulatedTicksInWord(address pool, int16 word) returns ((int24 tick, int128 liquidityNet, uint128 liquidityGross)[])',
]);
interface FakePool { address: string; a: string; b: string; fee: number; spacing: number; tick: number; L: bigint; ticks: [number, bigint][]; dex?: number }
/** A chain holding only these pools, answering through Multicall3 as the real contracts would. */
function chain(pools: FakePool[]) {
  const state = { count: {} as Record<string, number>, fail: false, gasLimit: Infinity, provider: null as any };
  state.provider = { call: async (tx: any) => {
    if (state.fail) throw Object.assign(new Error('https://secret-rpc/key'), { code: 'SERVER_ERROR' });
    // Like a real endpoint, refuse a batch that reads too many ticks.
    const words = abi.decodeFunctionData('aggregate3', tx.data)[0].filter((c: any) => c.callData.startsWith(abi.getSighash('getPopulatedTicksInWord'))).length;
    if (words > state.gasLimit) throw Object.assign(new Error('out of gas'), { code: 'CALL_EXCEPTION' });
    const out = abi.decodeFunctionData('aggregate3', tx.data)[0].map((c: any) => {
      const f = abi.getFunction(c.callData.slice(0, 10)), args = abi.decodeFunctionData(f, c.callData), at = (s: string) => pools.find(p => p.address === s.toLowerCase())!;
      state.count[f.name] = (state.count[f.name] || 0) + 1;
      const enc = (v: any[]) => ({ success: true, returnData: abi.encodeFunctionResult(f, v) });
      if (f.name === 'getPool') { const p = pools.find(q => V3_DEXES[q.dex || 0].factory === c.target && q.fee === args[2] && [q.a, q.b].sort().join() === [args[0], args[1]].map((t: string) => t.toLowerCase()).sort().join()); return enc([p ? p.address : ethers.constants.AddressZero]); }
      if (f.name === 'slot0') { const p = at(c.target); return enc([sqrtRatioAtTick(p.tick).toString(), p.tick, 0, 0, 0, 0, true]); }
      if (f.name === 'liquidity') return enc([at(c.target).L.toString()]);
      const p = at(args[0]); return enc([p.ticks.filter(([i]) => Math.floor(i / p.spacing / 256) === args[1]).map(([i, n]) => [i, n.toString(), (n < 0n ? -n : n).toString()]).reverse()]);
    });
    return abi.encodeFunctionResult('aggregate3', [out]);
  } };
  return state;
}
const id = (n: number) => ethers.utils.hexZeroPad(ethers.utils.hexlify(n), 20);
// WETH is token0 at about 3,000 USDC: tick = log(3000e6 / 1e18) / log(1.0001)
const wethUsdc = (n: number, L: bigint, extra: Partial<FakePool> = {}): FakePool => ({ address: id(n), a: WETH, b: USDC, fee: 500, spacing: 10, tick: -196250, L, ticks: [[-197000, L], [-195500, -L]], ...extra });
const ref = (p: FakePool): V3PoolRef => ({ address: p.address, token0: p.a, token1: p.b, fee: p.fee, dex: V3_DEXES[p.dex || 0] });

describe('Uniswap V3 swap maths', () => {
  it('matches the Uniswap SDK to the last wei, across ticks', () => {
    for (const v of vectors) expect(quoteExactInput(stateOf(v), v.z, BigInt(v.x))!.toString()).to.equal(v.out);
  });
  it('refuses a trade that runs past the ticks it knows, instead of guessing', () => {
    const s: V3State = { sqrtPriceX96: 1n << 96n, tick: 0, liquidity: 10n ** 18n, fee: 500, tickSpacing: 10, ticks: [], minTick: -100, maxTick: 100 };
    expect(quoteExactInput(s, true, 10n ** 15n)! > 0n).to.equal(true); expect(quoteExactInput(s, true, 10n ** 18n)).to.equal(null); expect(quoteExactInput(s, false, 10n ** 18n)).to.equal(null);
  });
  it('knows a near-empty range is not deep: the flaw that lost whole orders in the replay', () => {
    const L = 10n ** 18n, s: V3State = { sqrtPriceX96: 1n << 96n, tick: 0, liquidity: L, fee: 500, tickSpacing: 10, ticks: [{ index: -10, net: L - 1000n }, { index: 10, net: -L }], minTick: -2560, maxTick: 2550 };
    expect(quoteExactInput(s, true, L)).to.equal(null); // holding L constant would have promised about half
  });
  it('walks liquidity to another tick', () => {
    const s = { ...stateOf(vectors[0]), tick: 5, liquidity: 100n, ticks: [{ index: -10, net: 60n }, { index: 10, net: -40n }] };
    expect([-11, -10, 9, 10].map(t => liquidityAt(s, t))).to.deep.equal([40n, 100n, 100n, 60n]);
  });
});

describe('Reading V3 pools', () => {
  it('decodes negative ticks and liquidity through the multicall', async () => {
    const p = wethUsdc(1, 10n ** 18n), c = chain([p]), [slot] = await readSlots(c.provider, [ref(p)]); expect(slot!.tick).to.equal(-196250);
    const [s] = await readTicks(c.provider, [ref(p)], [slot!]);
    expect(s!.ticks).to.deep.equal([{ index: -197000, net: 10n ** 18n }, { index: -195500, net: -(10n ** 18n) }]);
    expect(s!.minTick <= -198810 && s!.maxTick >= -193690).to.equal(true);
  });
  it('splits a batch the endpoint refuses for gas, and still gets every tick', async () => {
    const pools = Array.from({ length: 12 }, (_, i) => wethUsdc(i + 1, 10n ** 18n)), c = chain(pools), refs = pools.map(ref);
    const slots = (await readSlots(c.provider, refs)).map(s => s!), want = await readTicks(c.provider, refs, slots);
    c.gasLimit = 2; expect(await readTicks(c.provider, refs, slots)).to.deep.equal(want); expect(want.every(s => s!.ticks.length === 2)).to.equal(true);
  });
  it('reads auction pools in CoW\'s own format, and quotes them tick by tick', async () => {
    for (const v of vectors) {
      const entry = { kind: 'concentratedLiquidity', id: '0', address: id(9), router: id(10), gasEstimate: '110000', tokens: [WETH, USDC], sqrtPrice: v.sq, liquidity: v.L, tick: v.tick, liquidityNet: Object.fromEntries(v.ticks), fee: String(v.fee / 1e6) };
      const [pool] = normalizeAuctionLiquidity([entry]); if (!pool) continue; // the normaliser drops pools with nothing in range
      const m = marketFromAuction(pool)!; expect(m.fee).to.equal(v.fee); expect(m.auctionLiquidityIndex).to.equal(0);
      const [i, o] = v.z ? [WETH, USDC] : [USDC, WETH]; expect((await m.getTokensOut(i, o, bn(v.x))).toString()).to.equal(v.out);
    }
    expect(marketFromAuction({ address: id(9), tokens: [WETH, USDC], sqrtPriceX96: '1', liquidity: '1', tick: 0, fee: '0.0005' })).to.equal(null);
  });
  it('encodes each router\'s own call: Pancake\'s takes a deadline, SwapRouter02 does not', async () => {
    const a = new ProtocolAdapter(new ethers.providers.JsonRpcProvider('http://127.0.0.1:1', 42161) as any);
    const enc = (router: string) => a.encodeSwap({ protocol: 'uniswap-v3', poolAddress: id(1), tokenIn: WETH, tokenOut: USDC, amountIn: E18, minAmountOut: bn(1), recipient: X, metadata: { router, fee: 500 } } as any);
    expect((await enc('0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45')).calldata.slice(0, 10)).to.equal('0x04e45aaf');
    const p = await enc('0x1b81D678ffb9C0263b24A97847620C99d213eB14'); expect(p.calldata.slice(0, 10)).to.equal('0x414bf389');
    expect(Number(BigInt('0x' + p.calldata.slice(10 + 64 * 4, 10 + 64 * 5)))).to.be.greaterThan(Date.now() / 1000);
  });
});

describe('V3 pool cache', () => {
  const find = (c: V3PoolCache, t: string) => (c.mergeInto({})[t] || []) as V3Market[];
  it('keeps hub pools ready, finds an auction token\'s pools, and drops dust', async () => {
    const p = [wethUsdc(1, 10n ** 18n), wethUsdc(2, 10n ** 10n, { fee: 3000, spacing: 60, ticks: [] }), wethUsdc(3, 10n ** 18n, { a: X, b: WETH, dex: 1, fee: 2500, spacing: 50, ticks: [] })].map(q => (q.a > q.b ? { ...q, a: q.b, b: q.a } : q));
    const c = new V3PoolCache(chain(p).provider); await c.prepare([], 5000);
    expect(find(c, WETH).map(m => m.marketAddress)).to.deep.equal([id(1)]);
    await c.prepare([X.toUpperCase().replace('0X', '0x')], 5000); const [m] = find(c, X);
    expect([m.marketAddress, m.protocol, m.fee]).to.deep.equal([id(3), 'PancakeSwapV3', 2500]);
  });
  it('follows the price without reloading ticks, and reloads when a position changes', async () => {
    let now = 1e6; const p = wethUsdc(1, 10n ** 18n), k = chain([p]), c = new V3PoolCache(k.provider, () => now); await c.prepare([], 5000);
    const reads = () => k.count.getPopulatedTicksInWord, first = reads();
    p.tick = -196100; now += 5000; await c.prepare([], 5000); expect(reads()).to.equal(first); expect(find(c, WETH)[0].state.tick).to.equal(-196100);
    p.L = 3n * 10n ** 18n; p.ticks = [[-197000, p.L], [-195500, -p.L]]; now += 5000; await c.prepare([], 5000);
    expect(reads()).to.be.greaterThan(first); expect(find(c, WETH)[0].state.ticks[0].net).to.equal(p.L);
  });
  it('stops offering pools once their price is a minute old, and keeps the RPC address out of its stats', async () => {
    let now = 1e6; const k = chain([wethUsdc(1, 10n ** 18n)]), c = new V3PoolCache(k.provider, () => now); await c.prepare([], 5000);
    k.fail = true; now += 50_000; await c.prepare([], 5000); expect(find(c, WETH).length).to.equal(1);
    now += 15_000; expect(find(c, WETH)).to.deep.equal([]); expect(c.stats().lastError).to.equal('SERVER_ERROR');
  });
  it('returns on time when the RPC hangs, and replaces stale markets without touching the original map', async () => {
    const hang = new V3PoolCache({ call: () => new Promise(() => {}) } as any), t = Date.now(); await hang.prepare([X], 50); expect(Date.now() - t).to.be.lessThan(500);
    const c = new V3PoolCache(chain([wethUsdc(1, 10n ** 18n)]).provider); await c.prepare([], 5000);
    const old: any = { marketAddress: id(1), tokens: [WETH, USDC] }, v2: any = { marketAddress: id(5), tokens: [WETH, USDC] }, base = { [WETH]: [old, v2] }, out = c.mergeInto(base);
    expect(out[WETH].length).to.equal(2); expect(out[WETH]).to.include(v2); expect(out[WETH]).to.not.include(old); expect(base[WETH]).to.deep.equal([old, v2]);
  });
  it('routes a live auction through V3 pools the auction did not list, with calls each router accepts', async function () {
    this.timeout(30000);
    const L = 4n * 10n ** 18n, k = chain([wethUsdc(1, L, { ticks: [[-197000, L], [-195500, -L]] }), wethUsdc(2, L, { dex: 1, ticks: [[-197000, L], [-195500, -L]] })]);
    const c = new V3PoolCache(k.provider); await c.prepare([], 5000); resetV3PoolCache(c);
    try {
      const adapter = new CoWAdapter(new ethers.providers.JsonRpcProvider('http://127.0.0.1:1', 42161), undefined, undefined, 'arbitrum-one', { [WETH]: [], [USDC]: [] } as any);
      const uid = '0x' + '01'.repeat(56), sell = E18.mul(200), min = bn(10).pow(6).mul(590_000);
      const cp = { kind: 'constantProduct', id: '0', address: id(77), router: id(78), gasEstimate: '110000', fee: '0.003', tokens: { [WETH]: { balance: E18.toString() }, [USDC]: { balance: '2990000000' } } };
      const { solutions } = await adapter.solve({ id: '1', liquidity: [cp], effectiveGasPrice: '10000000', deadline: new Date(Date.now() + 20000).toISOString(), surplus_capturing_jit_order_owners: [],
        tokens: { [WETH]: { decimals: 18, referencePrice: E18.toString() }, [USDC]: { decimals: 6, referencePrice: E18.mul(bn(10).pow(12)).div(3000).toString() } },
        orders: [{ uid, sellToken: WETH, buyToken: USDC, sellAmount: sell.toString(), buyAmount: min.toString(), kind: 'sell', partiallyFillable: false, validTo: 9e9, appData: '0x', feeAmount: '0', owner: X, sellTokenBalance: 'erc20', buyTokenBalance: 'erc20' }] } as any, 6000);
      const s = solutions.find((q: any) => q.interactions.some((i: any) => i.kind === 'custom')) as any; expect(s, 'a V3 solution').to.not.equal(undefined);
      const customs = s.interactions.filter((i: any) => i.kind === 'custom');
      expect(customs.map((i: any) => i.callData.slice(0, 10)).sort()).to.deep.equal(['0x04e45aaf', '0x414bf389']);
      const sum = (l: any[], f: (i: any) => string) => l.reduce((a, i) => a.add(f(i)), bn(0));
      expect(sum(s.interactions, i => i.inputs?.[0].amount || i.inputAmount).toString()).to.equal(sell.toString());
      expect(sum(s.interactions, i => i.outputs?.[0].amount || i.outputAmount).gte(min)).to.equal(true);
    } finally { resetV3PoolCache(); }
  });
});
