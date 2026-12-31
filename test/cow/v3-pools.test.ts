import { expect } from 'chai';
import { BigNumber, ethers } from 'ethers';
import { readFileSync } from 'fs';
import { createServer } from 'http';
import { join } from 'path';
import { liquidityAt, quoteExactInput, sqrtRatioAtTick, V3State } from '../../src/cow/pools/v3/V3Math';
import { HUBS, marketFromAuction, multicall, readSlots, readTicks, V3Market, V3PoolRef, V3_DEXES } from '../../src/cow/pools/v3/V3PoolReader';
import { resetV3PoolCache, V3PoolCache } from '../../src/cow/pools/v3/V3PoolCache';
import { normalizeAuctionLiquidity } from '../../src/cow/utils/ApiLiquidityNormalizer';
import { ProtocolAdapter } from '../../src/adapters/ProtocolAdapter';
import { CoWAdapter } from '../../src/cow/CoWAdapter';
import { GeneticCoWRouter } from '../../src/cow/routing/GeneticCoWRouter';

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
  const state = { count: {} as Record<string, number>, calls: 0, fail: false, gasLimit: Infinity, failIf: null as null | ((names: string[]) => boolean), hangIf: null as null | ((names: string[]) => boolean), logs: null as any[] | null, block: 100, provider: null as any };
  state.provider = { call: async (tx: any) => {
    if (state.fail) throw Object.assign(new Error('https://secret-rpc/key'), { code: 'SERVER_ERROR' });
    const batch = abi.decodeFunctionData('aggregate3', tx.data)[0], names = batch.map((c: any) => abi.getFunction(c.callData.slice(0, 10)).name); state.calls++;
    if (state.hangIf?.(names)) return new Promise(() => {});
    if (state.failIf?.(names)) throw Object.assign(new Error('one batch'), { code: 'SERVER_ERROR' });
    // Like a real endpoint, refuse a batch that reads too many ticks.
    if (names.filter((n: string) => n === 'getPopulatedTicksInWord').length > state.gasLimit) throw Object.assign(new Error('out of gas'), { code: 'CALL_EXCEPTION' });
    const out = batch.map((c: any) => {
      const f = abi.getFunction(c.callData.slice(0, 10)), args = abi.decodeFunctionData(f, c.callData), at = (s: string) => pools.find(p => p.address === s.toLowerCase())!;
      state.count[f.name] = (state.count[f.name] || 0) + 1;
      const enc = (v: any[]) => ({ success: true, returnData: abi.encodeFunctionResult(f, v) });
      if (f.name === 'getPool') { const p = pools.find(q => V3_DEXES[q.dex || 0].factory === c.target && q.fee === args[2] && [q.a, q.b].sort().join() === [args[0], args[1]].map((t: string) => t.toLowerCase()).sort().join()); return enc([p ? p.address : ethers.constants.AddressZero]); }
      if (f.name === 'slot0') { const p = at(c.target); return enc([sqrtRatioAtTick(p.tick).toString(), p.tick, 0, 0, 0, 0, true]); }
      if (f.name === 'liquidity') return enc([at(c.target).L.toString()]);
      const p = at(args[0]); return enc([p.ticks.filter(([i]) => Math.floor(i / p.spacing / 256) === args[1]).map(([i, n]) => [i, n.toString(), (n < 0n ? -n : n).toString()]).reverse()]);
    });
    return abi.encodeFunctionResult('aggregate3', [out]);
  }, getBlockNumber: async () => state.block, getLogs: async (f: any) => {
    if (!state.logs) throw new Error('eth_getLogs is not served');
    return state.logs.filter(l => l.blockNumber >= f.fromBlock);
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
  it('splits only what the node itself refused, not a batch that met an overloaded endpoint', async () => {
    const calls = Array.from({ length: 16 }, () => ({ target: id(1), data: abi.encodeFunctionData('liquidity') }));
    const asked = async (answer: { status: number; body: string } | null, lenient?: any) => {
      let n = 0; const s = createServer((_q, r) => { n++; if (answer) { r.writeHead(answer.status, { 'content-type': 'application/json' }); r.end(answer.body); } }); await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
      const p = new ethers.providers.StaticJsonRpcProvider({ url: `http://127.0.0.1:${(s.address() as any).port}`, timeout: 300, throttleLimit: 1 }, 42161);
      const got = await multicall(p, calls, undefined, 16, lenient).catch(e => e.code); (s as any).closeAllConnections?.(); s.close(); return { n, got };
    };
    const rpc = (code: number, message: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code, message } });
    for (const [status, body] of [[429, 'slow down'], [503, 'down'], [200, rpc(-32005, 'rate limited')]] as [number, string][]) expect(await asked({ status, body }), `${status} ${body}`).to.deep.equal({ n: 1, got: 'CALL_EXCEPTION' });
    expect((await asked(null)).n, 'timeout').to.equal(1);
    expect((await asked({ status: 200, body: rpc(-32000, 'out of gas') })).n, 'halves, down to one call').to.equal(5);
    let told = 0; const soft = await asked({ status: 503, body: 'down' }, { ms: 1000, failed: () => { told++; } }); expect([soft.n, told]).to.deep.equal([1, 1]); expect(soft.got).to.deep.equal(calls.map(() => undefined));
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
    await c.prepare([[X.toUpperCase().replace('0X', '0x'), WETH]], 5000); const [m] = find(c, X);
    expect([m.marketAddress, m.protocol, m.fee]).to.deep.equal([id(3), 'PancakeSwapV3', 2500]);
  });
  it('follows the price without reloading ticks, and reloads when a position changes', async () => {
    let now = 1e6; const p = wethUsdc(1, 10n ** 18n), k = chain([p]), c = new V3PoolCache(k.provider, () => now); await c.prepare([], 5000);
    const reads = () => k.count.getPopulatedTicksInWord, first = reads();
    p.tick = -196100; now += 5000; await c.prepare([], 5000); expect(reads()).to.equal(first); expect(find(c, WETH)[0].state.tick).to.equal(-196100);
    p.L = 3n * 10n ** 18n; p.ticks = [[-197000, p.L], [-195500, -p.L]]; now += 5000; await c.prepare([], 5000);
    expect(reads()).to.be.greaterThan(first); expect(find(c, WETH)[0].state.ticks[0].net).to.equal(p.L);
  });
  it('stops offering pools once their price is ten seconds old, and keeps the RPC address out of its stats', async () => {
    let now = 1e6; const k = chain([wethUsdc(1, 10n ** 18n)]), c = new V3PoolCache(k.provider, () => now); await c.prepare([], 5000);
    k.fail = true; now += 9_000; await c.prepare([], 5000); expect(find(c, WETH).length).to.equal(1);
    now += 2_000; expect(find(c, WETH)).to.deep.equal([]); expect(c.stats().poolsLive, 'still healthy').to.equal(1); now += 50_000; expect(c.stats().poolsLive).to.equal(0); expect(c.stats().lastError).to.equal('SERVER_ERROR');
  });
  it('returns on time when the RPC hangs, and replaces stale markets without touching the original map', async () => {
    const hang = new V3PoolCache({ call: () => new Promise(() => {}) } as any), t = Date.now(); await hang.prepare([[X, WETH]], 50); expect(Date.now() - t).to.be.lessThan(500);
    const c = new V3PoolCache(chain([wethUsdc(1, 10n ** 18n)]).provider); await c.prepare([], 5000);
    const old: any = { marketAddress: id(1), tokens: [WETH, USDC] }, v2: any = { marketAddress: id(5), tokens: [WETH, USDC] }, base = { [WETH]: [old, v2] }, out = c.mergeInto(base);
    expect(out[WETH].length).to.equal(2); expect(out[WETH]).to.include(v2); expect(out[WETH]).to.not.include(old); expect(base[WETH]).to.deep.equal([old, v2]);
  });
  const Y = '0x' + 'cd'.repeat(20), sorted = (p: FakePool): FakePool => (p.a > p.b ? { ...p, a: p.b, b: p.a } : p);
  const other = (n: number, a: string, b: string, extra: Partial<FakePool> = {}) => sorted(wethUsdc(n, 10n ** 18n, { a, b, fee: 100, spacing: 1, tick: 0, ticks: [], ...extra }));
  it('merges requests while a read hangs, gives up on it, and serves the newest auction next', async function () {
    this.timeout(15000);
    const k = chain([wethUsdc(1, 10n ** 18n), other(2, X, WETH)]), c = new V3PoolCache(k.provider); await c.prepare([], 5000);
    let hung = 0; k.hangIf = () => hung++ === 0; await new Promise(r => setTimeout(r, 2100)); // prices are due again
    const before = k.calls, asked = Array.from({ length: 50 }, () => c.prepare([[X, WETH]], 6000)), t = Date.now(); await Promise.all(asked);
    expect(Date.now() - t, 'one read timed out, not fifty').to.be.lessThan(4000); expect(k.calls - before).to.be.lessThan(12);
    expect(find(c, X).map(m => m.marketAddress)).to.deep.equal([id(2)]);
  });
  it('keeps what arrived when one lookup batch fails, and asks only for the rest next time', async () => {
    let now = 1e6; const k = chain([wethUsdc(1, 10n ** 18n), ...Array.from({ length: 30 }, (_, i) => other(100 + i, id(5000 + i), WETH))]), c = new V3PoolCache(k.provider, () => now); await c.prepare([], 5000);
    const trades = Array.from({ length: 30 }, (_, i): [string, string] => [id(5000 + i), WETH]); let n = 0; k.failIf = names => names[0] === 'getPool' && ++n === 2; now += 5000;
    await c.prepare(trades, 5000); const live = c.mergeInto({})[WETH].length, looked = k.count.getPool; expect(live).to.be.greaterThan(10); expect(live).to.be.lessThan(31);
    expect(find(c, WETH).some(m => m.marketAddress === id(1)), 'known pools were refreshed').to.equal(true);
    now += 5000; await c.prepare(trades, 5000); expect(c.mergeInto({})[WETH].length).to.equal(31); expect(k.count.getPool - looked).to.equal(150);
  });
  it('keeps a pool in routing while its ticks reload', async () => {
    let now = 1e6; const p = wethUsdc(1, 10n ** 18n), k = chain([p]), c = new V3PoolCache(k.provider, () => now); await c.prepare([], 5000);
    p.L = 2n * 10n ** 18n; p.ticks = [[-197000, p.L], [-195500, -p.L]]; k.hangIf = names => names[0] === 'getPopulatedTicksInWord'; now += 5000; await c.prepare([], 100);
    expect(find(c, WETH)[0].state.liquidity).to.equal(10n ** 18n); now += 6000; expect(find(c, WETH), 'but not for long').to.deep.equal([]);
  });
  const mint = (address: string, amount: bigint, blockNumber: number) => ({ address, blockNumber, topics: [ethers.utils.id('Mint(address,address,int24,int24,uint128,uint256,uint256)')], data: ethers.utils.defaultAbiCoder.encode(['address', 'uint128', 'uint256', 'uint256'], [X, amount.toString(), 1, 1]) });
  const burn = (address: string, amount: bigint, blockNumber: number) => ({ address, blockNumber, topics: [ethers.utils.id('Burn(address,int24,int24,uint128,uint256,uint256)')], data: ethers.utils.defaultAbiCoder.encode(['uint128', 'uint256', 'uint256'], [amount.toString(), 0, 0]) });
  it('reloads ticks when a position outside the current range changes', async () => {
    let now = 1e6; const L = 10n ** 18n, far: [number, bigint][] = [[-198000, 5n * L], [-197500, -5n * L]], p = wethUsdc(1, L, { ticks: [...far, [-197000, L], [-195500, -L]] }), k = chain([p]), c = new V3PoolCache(k.provider, () => now); k.logs = [];
    await c.prepare([], 5000); expect(find(c, WETH)[0].state.ticks.length).to.equal(4); expect(c.stats().positionsWatched).to.equal(true);
    p.ticks = [[-197000, L], [-195500, -L]]; k.logs = [mint(p.address, 0n, 101), burn(id(9), L, 101)]; now += 5000; await c.prepare([], 5000); expect(find(c, WETH)[0].state.ticks.length, 'no change to this pool seen yet').to.equal(4);
    k.logs.push(burn(p.address, 5n * L, 102)); now += 5000; await c.prepare([], 5000); expect(find(c, WETH)[0].state.ticks.length).to.equal(2);
  });
  it('reloads ticks every minute when the RPC does not serve events', async () => {
    let now = 1e6; const L = 10n ** 18n, p = wethUsdc(1, L, { ticks: [[-198000, L], [-197500, -L], [-197000, L], [-195500, -L]] }), k = chain([p]), c = new V3PoolCache(k.provider, () => now); await c.prepare([], 5000);
    p.ticks = p.ticks.slice(2); for (let i = 0; i < 13; i++) { now += 5000; await c.prepare([], 5000); } expect(find(c, WETH)[0].state.ticks.length).to.equal(2); expect(c.stats().positionsWatched).to.equal(false);
  });
  it('refreshes only the hubs for an auction that trades only hubs', async () => {
    let now = 1e6; const k = chain([wethUsdc(1, 10n ** 18n), ...Array.from({ length: 40 }, (_, i) => other(100 + i, id(5000 + i), WETH))]), c = new V3PoolCache(k.provider, () => now);
    await c.prepare(Array.from({ length: 40 }, (_, i): [string, string] => [id(5000 + i), WETH]), 5000); expect(c.stats().tokensTracked).to.equal(40);
    const slots = k.count.slot0; now += 5000; await c.prepare([[WETH, USDC]], 5000); expect(k.count.slot0 - slots).to.equal(1);
  });
  it('finds the direct pool of each order however many tokens the auction names, and keeps it warm', async () => {
    let now = 1e6; const k = chain([wethUsdc(1, 10n ** 18n), other(2, X, Y)]), c = new V3PoolCache(k.provider, () => now);
    await c.prepare([...Array.from({ length: 25 }, (_, i): [string, string] => [id(5000 + i), WETH]), [X, Y]], 5000); expect(find(c, X).map(m => m.marketAddress)).to.deep.equal([id(2)]);
    expect((c as any).stillWanted().some((p: string[]) => p.includes(X) && p.includes(Y))).to.equal(true);
  });
  it('quotes a pool the auction listed without ticks from the live one, and keeps its place in the auction', async () => {
    const c = new V3PoolCache(chain([wethUsdc(1, 10n ** 18n)]).provider); await c.prepare([], 5000);
    const rough: any = { marketAddress: id(1), tokens: [WETH, USDC], auctionLiquidityIndex: 7 }, v2: any = { marketAddress: id(5), tokens: [WETH, USDC], auctionLiquidityIndex: 8 }, given = { [WETH]: [rough, v2], [USDC]: [rough, v2] }, out = c.requote(given);
    expect(out[WETH][0]).to.be.instanceOf(V3Market); expect(out[WETH][0].auctionLiquidityIndex).to.equal(7); expect(out[USDC][0]).to.equal(out[WETH][0]); expect(out[WETH][1]).to.equal(v2);
    expect(given[WETH][0]).to.equal(rough); expect(find(c, WETH)[0].auctionLiquidityIndex, 'the shared market is untouched').to.equal(undefined);
  });
  it('is quoted by the genetic router from memory, at its own fee, for any DEX', async () => {
    const c = new V3PoolCache(chain([wethUsdc(1, 10n ** 18n, { fee: 100, spacing: 1, dex: 1 })]).provider); await c.prepare([], 5000); const markets = c.mergeInto({}), x = E18.div(100);
    expect((find(c, WETH)[0] as any).feeTier).to.equal(100);
    const order: any = { uid: '0x' + '01'.repeat(56), sellToken: WETH, buyToken: USDC, sellAmount: x, buyAmount: bn(1), kind: 'sell', limitPrice: bn(1), partiallyFillable: false, feeAmount: bn(0), minBuyAmountAfterFee: bn(1), maxSellAmountAfterFee: x };
    const offline = new ethers.providers.StaticJsonRpcProvider('http://127.0.0.1:1', 42161), r = await new GeneticCoWRouter({ timeBudgetMs: 600 }, offline, 'arbitrum-one').findOptimalRoute(order, markets);
    expect(r!.totalOutput.toString()).to.equal((await find(c, WETH)[0].getTokensOut(WETH, USDC, x)).toString());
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
      const bought = s.interactions.reduce((a: BigNumber, i: any) => a.add(i.outputs?.[0].amount || i.outputAmount), bn(0));
      expect(bn(s.prices[WETH]).lte(bought), 'promises no more than the swaps guarantee').to.equal(true);
      for (const i of customs) { // each router is told to revert below the amount promised
        const word = (n: number) => bn('0x' + i.callData.slice(10 + 64 * n, 74 + 64 * n)), at = i.callData.startsWith('0x04e45aaf') ? 5 : 6;
        expect(word(at).toString()).to.equal(i.outputs[0].amount); expect(word(at - 1).toString()).to.equal(i.inputs[0].amount);
      }
      const sum = (l: any[], f: (i: any) => string) => l.reduce((a, i) => a.add(f(i)), bn(0));
      expect(sum(s.interactions, i => i.inputs?.[0].amount || i.inputAmount).toString()).to.equal(sell.toString());
      expect(sum(s.interactions, i => i.outputs?.[0].amount || i.outputAmount).gte(min)).to.equal(true);
    } finally { resetV3PoolCache(); }
  });
});
