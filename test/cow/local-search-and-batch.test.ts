import { expect } from 'chai';
import { BigNumber, ethers } from 'ethers';
import { LocalSearchRouter } from '../../src/cow/routing/LocalSearchRouter';
import { easiestFirst } from '../../src/cow/routing/orderPriority';
import { BatchMatcher, BatchMatch } from '../../src/cow/BatchMatcher';
import { CoWAdapter } from '../../src/cow/CoWAdapter';
import { buildAuctionPoolMatcherIndex, findMatchingAuctionLiquidity } from '../../src/cow/utils/AuctionLiquidityMatcher';
import { ParsedOrder } from '../../src/cow/OrderSettlementEngine';
import { GeneticCoWRouter } from '../../src/cow/routing/GeneticCoWRouter';
import { AuctionWeightedPool } from '../../src/cow/pools/AuctionWeightedPool';
import { ProtocolAdapter } from '../../src/adapters/ProtocolAdapter';

const A = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', B = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', C = '0x6b175474e89094c44da98b954eedeac495271d0f';
const E18 = BigNumber.from(10).pow(18), E6 = BigNumber.from(10).pow(6), bn = BigNumber.from;
const REF = new Map([[A, E18], [B, E18.mul(bn(10).pow(12)).div(3000)], [C, E18.div(3000)]]);

const pool = (id: number, a: string, ra: BigNumber, b: string, rb: BigNumber): any => ({
  marketAddress: ethers.utils.hexZeroPad(ethers.utils.hexlify(id), 20), tokens: [a, b], protocol: 'UniswapV2', auctionLiquidityIndex: id,
  getTokensOut: async (i: string, _o: string, x: BigNumber) => { const [ri, ro] = i === a ? [ra, rb] : [rb, ra]; const f = x.mul(997); return f.mul(ro).div(ri.mul(1000).add(f)); },
});
const index = (ps: any[]) => { const m: any = {}; for (const p of ps) for (const t of p.tokens) (m[t] = m[t] || []).push(p); return m; };
const markets = () => index([
  pool(1, A, E18.mul(1000), B, E6.mul(3_000_000)), pool(2, A, E18.mul(400), B, E6.mul(1_201_000)),
  pool(3, A, E18.mul(800), C, E18.mul(2_400_000)), pool(4, B, E6.mul(5_000_000), C, E18.mul(5_000_000)),
]);
let n = 0;
const order = (sell: string, buy: string, amount: BigNumber, min: BigNumber, kind: 'sell' | 'buy' = 'sell'): ParsedOrder => ({
  uid: '0x' + (++n).toString(16).padStart(112, '0'), sellToken: sell, buyToken: buy, sellAmount: amount, buyAmount: min, kind, limitPrice: min.mul(E18).div(amount),
  partiallyFillable: false, validTo: 9e9, owner: '0x', feeAmount: bn(0), minBuyAmountAfterFee: kind === 'sell' ? min : bn(0), maxSellAmountAfterFee: amount,
});

async function checkMatch(m: BatchMatch) {
  const bal = new Map<string, BigNumber>(); const add = (t: string, x: BigNumber) => bal.set(t, (bal.get(t) || bn(0)).add(x));
  for (const o of m.orders) {
    const pb = m.prices.get(o.buyToken)!, buy = o.sellAmount.mul(m.prices.get(o.sellToken)!).add(pb).sub(1).div(pb);
    expect(buy.gte(o.buyAmount), 'limit price').to.equal(true);
    for (const x of [o.sellAmount.mul(m.prices.get(o.sellToken)!), o.buyAmount.mul(pb), buy.mul(pb)]) expect(x.lt(bn(2).pow(256)), 'fits uint256').to.equal(true);
    add(o.sellToken, o.sellAmount); add(o.buyToken, buy.mul(-1));
  }
  const pools = new Set<string>();
  for (const plan of m.residual) for (const l of plan.legs) {
    let x = l.input; for (let h = 0; h < l.path.length; h++) { x = await l.path[h].getTokensOut(l.tokens[h], l.tokens[h + 1], x); expect(pools.has(l.path[h].marketAddress)).to.equal(false); pools.add(l.path[h].marketAddress); }
    add(l.tokens[0], l.input.mul(-1)); add(l.tokens[l.tokens.length - 1], x);
  }
  for (const [t, b] of bal) expect(b.gte(0), `balance ${t} ${b}`).to.equal(true);
}

describe('LocalSearchRouter', () => {
  it('splits a large order, beats every single pool, and never reuses a pool', async () => {
    const ms = markets(), x = E18.mul(100), plan = (await new LocalSearchRouter({ timeBudgetMs: 1000 }).route(A, B, x, ms))!;
    for (const p of ms[A].filter((q: any) => q.tokens.includes(B))) expect(plan.output.gt(await p.getTokensOut(A, B, x))).to.equal(true);
    expect(plan.legs.length).to.be.greaterThan(1);
    expect(plan.legs.reduce((a, l) => a.add(l.input), bn(0)).eq(x)).to.equal(true);
    const used = plan.legs.flatMap(l => l.path.map(p => p.marketAddress)); expect(new Set(used).size).to.equal(used.length);
  });
  it('is deterministic', async () => {
    const run = async () => (await new LocalSearchRouter({ timeBudgetMs: 5000 }).route(A, B, E18.mul(77), markets()))!.output.toString();
    expect(await run()).to.equal(await run());
  });
  it('does not split when gas costs more than the gain', async () => {
    const r = new LocalSearchRouter({ timeBudgetMs: 1000 }); r.setGasContext(bn(10).pow(11), REF);
    expect((await r.route(A, B, E18, markets()))!.legs.length).to.equal(1);
  });
  it('fills a buy order exactly and within its maximum', async () => {
    const o = order(A, B, E18.mul(11), E6.mul(30000), 'buy'), r = (await new LocalSearchRouter().findOptimalRoute(o, markets()))!;
    expect(r.totalOutput.eq(o.buyAmount)).to.equal(true); expect(r.totalInput.lt(o.sellAmount)).to.equal(true);
    expect(r.routes.reduce((a, l) => a.add(l.outputAmount), bn(0)).gte(o.buyAmount)).to.equal(true);
  });
  it('returns null when the limit cannot be met, and skips placeholder quotes', async () => {
    expect(await new LocalSearchRouter().findOptimalRoute(order(A, B, E18, E6.mul(3100)), markets())).to.equal(null);
    const fake = { ...pool(9, A, E18, B, E6), placeholderQuotes: true, getTokensOut: async (_i: string, _o: string, x: BigNumber) => x };
    expect(await new LocalSearchRouter().route(A, B, E18, index([fake]))).to.equal(null);
  });
  it('finds a pool that is listed under only one of its tokens, on every hop', async () => {
    const T = (i: number) => ethers.utils.hexZeroPad(ethers.utils.hexlify(9000 + i), 20), r = new LocalSearchRouter({ timeBudgetMs: 2000 });
    // Like the pool index: the hub lists 20 of its pools, every other token lists its own.
    const all = Array.from({ length: 60 }, (_, i) => pool(100 + i, A, E18.mul(1000), T(i), E18.mul(1000))), ms: any = { [A]: all.slice(0, 20) };
    all.forEach((p, i) => { ms[T(i)] = [p]; }); ms[C] = [pool(300, T(41), E18.mul(1000), C, E18.mul(1000))];
    expect((await r.route(A, T(40), E18, ms))!.legs[0].path[0].marketAddress).to.equal(all[40].marketAddress);
    expect((await r.route(T(30), T(40), E18, ms))!.legs[0].tokens).to.deep.equal([T(30), A, T(40)]);
    expect((await r.route(A, C, E18, ms))!.legs[0].tokens).to.deep.equal([A, T(41), C]);
    expect((await r.route(T(30), C, E18, ms))!.legs[0].tokens, 'three hops').to.deep.equal([T(30), A, T(41), C]);
    expect((await r.route(C, T(30), E18, ms))!.legs[0].tokens, 'three hops back').to.deep.equal([C, T(41), A, T(30)]);
  });
  it('holds a margin back from pools it must swap through itself, and none from the auction\'s own', async () => {
    const r = new LocalSearchRouter({ marginBps: 10 }), listed = pool(1, A, E18.mul(1000), B, E6.mul(3_000_000)), found = { ...listed, auctionLiquidityIndex: undefined }, x = await listed.getTokensOut(A, B, E18);
    expect((await r.route(A, B, E18, index([listed])))!.output.toString()).to.equal(x.toString());
    expect((await r.route(A, B, E18, index([found])))!.output.toString()).to.equal(x.mul(999).div(1000).toString());
  });
  it('keeps to its time budget when pools quote slowly', async () => {
    const slow = Array.from({ length: 20 }, (_, i) => { const p = pool(20 + i, A, E18.mul(1000), B, E6.mul(3_000_000 + i)); return { ...p, getTokensOut: async (a: string, b: string, x: BigNumber) => { await new Promise(r => setTimeout(r, 50)); return p.getTokensOut(a, b, x); } }; });
    let t = Date.now(); const plan = await new LocalSearchRouter().route(A, B, E18, index(slow), undefined, 120);
    expect(Date.now() - t).to.be.lessThan(250); expect(plan!.output.gt(0)).to.equal(true); // quotes run side by side, so one round fits
    const hung = { ...pool(50, A, E18, B, E6), getTokensOut: () => new Promise<BigNumber>(() => { /* never answers */ }) };
    t = Date.now(); const r = new LocalSearchRouter({ totalBudgetMs: 150 });
    expect(await r.findOptimalRoutes([order(A, B, E18, E6)], index([hung]))).to.deep.equal([]); expect(Date.now() - t).to.be.lessThan(300);
  });
  it('uses a fast pool even if another never answers', async () => {
    const hung = { ...pool(50, A, E18, B, E6), getTokensOut: () => new Promise<BigNumber>(() => { /* never answers */ }) };
    const plan = await new LocalSearchRouter().route(A, B, E18, index([hung, pool(1, A, E18.mul(1000), B, E6.mul(3_000_000))]), undefined, 60);
    expect(plan!.legs.length).to.equal(1);
  });
  it('says which tokens each leg trades', async () => {
    const r = (await new LocalSearchRouter().findOptimalRoute(order(A, B, E18, E6), markets()))!;
    for (const l of r.routes) { expect(l.tokens.length).to.equal(l.path.length + 1); expect([l.tokens[0], l.tokens[l.tokens.length - 1]]).to.deep.equal([A, B]); }
  });
});

describe('easiestFirst', () => {
  const rank = (os: ParsedOrder[], gasPrice = '0') => easiestFirst(os, t => REF.get(t), gasPrice).map(o => os.indexOf(o));
  it('puts the orders with the most room to their limit first, however small', () => {
    const above = order(A, B, E18.mul(1000), E6.mul(3_300_000)), near = order(A, B, E18.mul(100), E6.mul(300_300)), easy = order(B, A, E6.mul(60), E18.div(100)), buy = order(A, C, E18.mul(2), E18.mul(4500), 'buy');
    expect(rank([above, near, easy, buy])).to.deep.equal([2, 3, 1, 0]);
  });
  it('leaves orders worth less than their gas until last', () => {
    const dust = order(A, B, E18.div(1_000_000), bn(1)), fair = order(A, B, E18, E6.mul(3000)); expect(rank([fair, dust])).to.deep.equal([1, 0]);
    expect(rank([dust, fair], '1000000000')).to.deep.equal([1, 0]);
  });
  it('takes an unpriced order to be at the market, and keeps the order it was given between equals', () => {
    const X = '0x' + '9'.repeat(40), easy = order(A, B, E18, E6.mul(2000)), hard = order(A, B, E18, E6.mul(4000));
    expect(rank([hard, order(X, A, E18, E18), order(A, X, E18, E18), easy])).to.deep.equal([3, 1, 2, 0]);
  });
});

describe('BatchMatcher', () => {
  const matcher = () => new BatchMatcher(new LocalSearchRouter(), { timeBudgetMs: 5000 });
  it('settles unequal opposing orders and routes the remainder', async () => {
    const os = [order(A, B, E18.mul(50), E6.mul(140000)), order(B, A, E6.mul(60000), E18.mul(19))];
    const [m] = await matcher().findMatches(os, markets(), REF);
    expect(m.orders.length).to.equal(2); expect(m.residual.length).to.equal(1); await checkMatch(m);
    const solo = (await new LocalSearchRouter({ timeBudgetMs: 1000 }).route(A, B, os[0].sellAmount, markets()))!.output;
    expect(m.executedBuy.get(os[0].uid)!.gt(solo)).to.equal(true);
  });
  it('keeps amount times price inside uint256 between two 18-decimal tokens', async () => {
    const os = [order(A, C, E18.mul(50), E18.mul(140000)), order(C, A, E18.mul(60000), E18.mul(19))];
    const [m] = await matcher().findMatches(os, markets(), REF);
    expect(m.orders.length).to.equal(2); await checkMatch(m);
  });
  it('considers every direct pair, most valuable first, before longer rings', () => {
    const T = Array.from({ length: 12 }, (_, i) => ethers.utils.hexZeroPad(ethers.utils.hexlify(i + 1), 20)), edges = new Map(T.map(t => [t, new Map()]));
    T.forEach((a, i) => T.forEach((b, j) => { if (i !== j) edges.get(a)!.set(b, [order(a, b, bn(1 + i * j), bn(1))]); }));
    const cycles: string[][] = (matcher() as any).cycles(edges, (o: ParsedOrder) => Number(o.sellAmount));
    expect(cycles.slice(0, 66).every(c => c.length === 2)).to.equal(true); expect(new Set(cycles.slice(0, 66).map(c => c.join())).size).to.equal(66);
    expect(cycles[0]).to.deep.equal([T[10], T[11]]); expect(cycles[66].length).to.equal(3); expect(cycles[cycles.length - 1].length).to.equal(4);
  });
  it('stops at its time budget when a pool never answers', async () => {
    const hung = { ...pool(50, A, E18, B, E6), getTokensOut: () => new Promise<BigNumber>(() => { /* never answers */ }) }, t = Date.now();
    expect(await matcher().findMatches([order(A, B, E18.mul(50), E6), order(B, A, E6.mul(60000), E18)], index([hung]), REF, 150)).to.deep.equal([]);
    expect(Date.now() - t).to.be.lessThan(300);
  });
  it('settles a three-token ring', async () => {
    const os = [order(A, B, E18.mul(20), E6.mul(57000)), order(B, C, E6.mul(45000), E18.mul(44000)), order(C, A, E18.mul(51000), E18.mul(16))];
    const [m] = await matcher().findMatches(os, markets(), REF);
    expect(m.orders.length).to.equal(3); await checkMatch(m);
  });
  it('settles rings where one token, or every token, balances exactly', async () => {
    const one = [order(A, B, E18.mul(20), E6.mul(57000)), order(B, C, E6.mul(45000), E18.mul(44000)), order(C, A, E18.mul(45000), E18.mul(14))];
    const all = [order(A, B, E18.mul(15), E6.mul(44000)), order(B, C, E6.mul(45000), E18.mul(44000)), order(C, A, E18.mul(45000), E18.mul(14))];
    for (const [os, trades] of [[one, 1], [all, 0]] as const) {
      const [m] = await matcher().findMatches(os, markets(), REF);
      expect(m.orders.length).to.equal(3); expect(m.residual.length).to.equal(trades); await checkMatch(m);
    }
  });
  it('drops an order whose limit does not clear and keeps the rest', async () => {
    const os = [order(A, B, E18.mul(50), E6.mul(140000)), order(A, B, E18.mul(5), E6.mul(15050)), order(B, A, E6.mul(60000), E18.mul(19))];
    const [m] = await matcher().findMatches(os, markets(), REF);
    expect(m.orders.map(o => o.uid)).to.not.include(os[1].uid); await checkMatch(m);
  });
  it('finds nothing without opposing flow', async () => {
    expect(await matcher().findMatches([order(A, B, E18, E6), order(A, C, E18, E18)], markets(), REF)).to.deep.equal([]);
  });
  it('holds exact balances over 60 random batches', async function () {
    this.timeout(60000); let s = 7; const r = () => (s = (s * 16807) % 2147483647) / 2147483647; let hits = 0;
    const amt = (t: string, eth: number) => { const x = bn(Math.floor(eth * 1e6)); return t === A ? x.mul(bn(10).pow(12)) : t === B ? x.mul(3000) : x.mul(3000).mul(bn(10).pow(12)); };
    for (let k = 0; k < 60; k++) {
      const os = Array.from({ length: 2 + Math.floor(r() * 5) }, () => { const T = [A, B, C], i = Math.floor(r() * 3), j = (i + 1 + Math.floor(r() * 2)) % 3, v = 0.5 + r() * 60; return order(T[i], T[j], amt(T[i], v), amt(T[j], v * (0.9 + r() * 0.1))); });
      for (const m of await matcher().findMatches(os, markets(), REF)) { hits++; await checkMatch(m); }
    }
    expect(hits).to.be.greaterThan(20);
  });
});

describe('CoWAdapter with local search and matching (offline)', () => {
  it('returns a combined solution for opposing fill-or-kill orders', async function () {
    this.timeout(30000);
    const adapter = new CoWAdapter(new ethers.providers.JsonRpcProvider('http://127.0.0.1:1', 1));
    const raw = (o: ParsedOrder) => ({ uid: o.uid, sellToken: o.sellToken, buyToken: o.buyToken, sellAmount: o.sellAmount.toString(), buyAmount: o.buyAmount.toString(), kind: o.kind, partiallyFillable: false, validTo: 9e9, appData: '0x', feeAmount: '0', owner: ethers.constants.AddressZero, sellTokenBalance: 'erc20', buyTokenBalance: 'erc20' });
    const os = [order(A, B, E18.mul(50), E6.mul(140000)), order(B, A, E6.mul(60000), E18.mul(19))];
    const cp = (id: number, ra: BigNumber, rb: BigNumber) => ({ kind: 'ConstantProduct', address: ethers.utils.hexZeroPad(ethers.utils.hexlify(id), 20), tokens: [A, B], reserves: [ra.toString(), rb.toString()], router: ethers.constants.AddressZero, gasEstimate: '110000', fee: '0.003' });
    const { solutions } = await adapter.solve({ id: '1', orders: os.map(raw) as any, liquidity: [cp(1001, E18.mul(1000), E6.mul(3_000_000)), cp(1002, E18.mul(400), E6.mul(1_201_000))] as any, effectiveGasPrice: '1000000000', deadline: new Date(Date.now() + 20000).toISOString(), surplus_capturing_jit_order_owners: [], tokens: { [A]: { decimals: 18, referencePrice: REF.get(A)!.toString() }, [B]: { decimals: 6, referencePrice: REF.get(B)!.toString() } } }, 5000);
    const s = solutions[0]; expect(s.trades.length).to.equal(2);
    for (const t of s.trades) expect(t.executedAmount).to.equal(os.find(o => o.uid === t.order)!.sellAmount.toString());
    const bal: Record<string, BigNumber> = { [A]: bn(0), [B]: bn(0) };
    for (const o of os) { const ps = bn(s.prices[o.sellToken]), pb = bn(s.prices[o.buyToken]); bal[o.sellToken] = bal[o.sellToken].add(o.sellAmount); bal[o.buyToken] = bal[o.buyToken].sub(o.sellAmount.mul(ps).add(pb).sub(1).div(pb)); }
    for (const i of s.interactions as any[]) { const a = i.inputToken.toLowerCase(), b = i.outputToken.toLowerCase(); bal[a] = bal[a].sub(i.inputAmount); bal[b] = bal[b].add(i.outputAmount); }
    expect(bal[A].gte(0) && bal[B].gte(0)).to.equal(true);
    expect(solutions.length).to.be.greaterThan(1); // each order routed alone is still offered
  });

  const raw = (o: ParsedOrder) => ({ uid: o.uid, sellToken: o.sellToken, buyToken: o.buyToken, sellAmount: o.sellAmount.toString(), buyAmount: o.buyAmount.toString(), kind: o.kind, partiallyFillable: false, validTo: 9e9, appData: '0x', feeAmount: '0', owner: ethers.constants.AddressZero, sellTokenBalance: 'erc20', buyTokenBalance: 'erc20' });
  const cp = (id: number, ra: BigNumber, rb: BigNumber) => ({ kind: 'ConstantProduct', address: ethers.utils.hexZeroPad(ethers.utils.hexlify(id), 20), tokens: [A, B], reserves: [ra.toString(), rb.toString()], router: ethers.constants.AddressZero, gasEstimate: '110000', fee: '0.003' });
  const auction = (id: string, os: ParsedOrder[], liquidity: any[]): any => ({ id, orders: os.map(raw), liquidity, effectiveGasPrice: '1000000000', deadline: new Date(Date.now() + 20000).toISOString(), surplus_capturing_jit_order_owners: [], tokens: { [A]: { decimals: 18, referencePrice: REF.get(A)!.toString() }, [B]: { decimals: 6, referencePrice: REF.get(B)!.toString() } } });
  const offline = () => new CoWAdapter(new ethers.providers.JsonRpcProvider('http://127.0.0.1:1', 1)) as any;

  it('uses each auction\'s own reserves and pool ids, never an earlier auction\'s', async function () {
    this.timeout(30000);
    const adapter = offline(), outs: BigNumber[] = [], ids: any[][] = [];
    for (const [id, reserve, before] of [['1', 3_000_000, 0], ['2', 2_000_000, 3]] as const) {
      const other = Array.from({ length: before }, (_, i) => ({ ...cp(2000 + i, E18, E18), tokens: [A, C] }));
      const { solutions } = await adapter.solve(auction(id, [order(A, B, E18, E6)], [...other, cp(1001, E18.mul(1000), E6.mul(reserve))]), 3000);
      expect(solutions.length).to.be.greaterThan(0);
      const i = solutions[0].interactions[0]; outs.push(bn(i.outputAmount)); ids.push(solutions[0].interactions.map((x: any) => Number(x.id)));
    }
    expect(outs[0].gt(E6.mul(2900))).to.equal(true); expect(outs[1].lt(E6.mul(2000))).to.equal(true);
    expect(ids).to.deep.equal([[0], [3]]);
    expect(Object.values(adapter.cachedMarketsByToken).flat().filter((m: any) => m.auctionLiquidityIndex !== undefined)).to.deep.equal([]);
  });

  const route = (o: ParsedOrder, legs: { path: any[]; tokens: string[] }[], input: BigNumber, output: BigNumber): any => ({
    order: o, totalInput: input, totalOutput: output, totalGas: bn(0), surplus: output.sub(o.buyAmount), clearingPrice: bn(1), gaGenerations: 0, gaEvaluations: 0,
    routes: legs.map(l => ({ market: l.path[0], ...l, inputAmount: input.div(legs.length), outputAmount: output.div(legs.length), allocation: 1 / legs.length })),
  });
  const build = (r: any, liquidityIndex?: any) => offline().buildSplitRouteSolution(r, 1, bn(0), REF, liquidityIndex);

  it('pays exactly what the pools deliver, whatever the decimals', async () => {
    // 1 atom of the sell token buys 1e17 atoms: a price scaled to 1e18 has one digit left.
    const input = E6.mul(100), output = bn('9970000000000000000000000'), o = order(B, C, input, output.mul(9999).div(10000));
    const s = await build(route(o, [{ path: [pool(1, B, E6, C, E18)], tokens: [B, C] }], input, output));
    const ps = bn(s.prices[B]), pb = bn(s.prices[C]);
    expect(input.mul(ps).add(pb).sub(1).div(pb).toString()).to.equal(output.toString());
  });
  it('trades the right pair of a three-token pool, and drops a split it cannot execute in full', async () => {
    const three = { ...pool(5, A, E18.mul(1000), B, E6.mul(3_000_000)), tokens: [C, A, B] }, o = order(A, B, E18, E6);
    const s = await build(route(o, [{ path: [three], tokens: [A, B] }], E18, E6.mul(2900)));
    expect(s.interactions.length).to.equal(1); expect(s.interactions[0].outputToken).to.equal(B);
    const broken = { ...pool(6, A, E18, B, E6), auctionLiquidityIndex: undefined };
    expect((await build(route(o, [{ path: [three], tokens: [A, B] }, { path: [broken], tokens: [A, B] }], E18, E6.mul(2900)))).interactions).to.deep.equal([]);
  });
  it('never maps another pool for the same tokens onto an auction pool, or uses one twice', async () => {
    const mine = pool(7, A, E18.mul(1000), B, E6.mul(3_000_000)), liquidityIndex = buildAuctionPoolMatcherIndex([{ kind: 'ConstantProduct', address: mine.marketAddress, tokens: [A, B], auctionLiquidityIndex: 7 } as any]);
    const copy = { ...mine, auctionLiquidityIndex: undefined }, other = { ...pool(8, A, E18, B, E6), auctionLiquidityIndex: undefined };
    expect(findMatchingAuctionLiquidity(copy, liquidityIndex)).to.equal(7); expect(findMatchingAuctionLiquidity(other, liquidityIndex)).to.equal(undefined);
    const o = order(A, B, E18, E6), leg = (p: any) => ({ path: [p], tokens: [A, B] });
    expect((await build(route(o, [leg(mine), leg(copy)], E18, E6.mul(2900)), liquidityIndex)).interactions).to.deep.equal([]);
  });
  it('stays inside the compute budget when nothing can be routed', async function () {
    this.timeout(30000);
    const T = Array.from({ length: 12 }, (_, i) => ethers.utils.hexZeroPad(ethers.utils.hexlify(5000 + i), 20));
    const os = T.map((t, i) => order(t, T[(i + 5) % 12], E18.mul(50), E18.mul(1000)));
    const pools = T.flatMap((t, i) => T.slice(i + 1).map((u, j) => ({ ...cp(6000 + i * 20 + j, E18.mul(100), E18.mul(100)), tokens: [t, u] })));
    const adapter = offline(); await adapter.solve(auction('0', os.slice(0, 1), pools), 3500); // first call also initialises
    let genetic = -1; const find = adapter.geneticRouter.findOptimalRoutes.bind(adapter.geneticRouter);
    adapter.geneticRouter.findOptimalRoutes = (o: any, m: any, ms: number) => { genetic = ms; return find(o, m, ms); };
    const t = Date.now(); await adapter.solve({ ...auction('1', os, pools), tokens: {} }, 1000);
    expect(genetic).to.be.lessThan(667); expect(Date.now() - t).to.be.lessThan(1000);
  });

  it('starts with the orders that are easiest to fill, in every search and when loading V3 pools', async function () {
    this.timeout(30000);
    const adapter = offline(), hard = Array.from({ length: 160 }, (_, i) => order(A, B, E18.mul(500 + i), E6.mul(4000 * (500 + i)))), easy = [2900, 2500, 2000].map(p => order(B, A, E6.mul(30), E18.mul(30).div(p * 2)));
    const seen: Record<string, string[]> = { local: [], direct: [] }, given = auction('1', [...hard, ...easy], [cp(1001, E18.mul(1000), E6.mul(3_000_000))]), local = LocalSearchRouter.prototype.findOptimalRoutes;
    LocalSearchRouter.prototype.findOptimalRoutes = async os => { seen.local = os.map(o => o.uid); return []; };
    adapter.geneticRouter.findOptimalRoutes = async () => []; adapter.routeOrderViaDirectQuotes = async (o: ParsedOrder) => { seen.direct.push(o.uid); return null; };
    try { await adapter.solve(given, 5000); } finally { LocalSearchRouter.prototype.findOptimalRoutes = local; }
    const first = easy.map(o => o.uid); expect(seen.local.slice(0, 3)).to.deep.equal(first); expect(seen.local.length).to.equal(163);
    expect(seen.direct.slice(0, 3)).to.deep.equal(first); expect(adapter.v3Pairs(given).slice(0, 4)).to.deep.equal([[B, A], [B, A], [B, A], [A, B]]);
  });

  it('hands each hop only what the one before guarantees, and tells every router to revert below its promise', async () => {
    const adapter = offline(), listed = buildAuctionPoolMatcherIndex([]), free = (p: any) => ({ ...p, protocol: 'sushiswap', auctionLiquidityIndex: undefined }), p1 = free(pool(1, A, E18.mul(1000), B, E6.mul(3_000_000))), p2 = free(pool(2, B, E6.mul(5_000_000), C, E18.mul(5_000_000)));
    const y1 = (await p1.getTokensOut(A, B, E18)).mul(999).div(1000), y2 = (await p2.getTokensOut(B, C, y1)).mul(999).div(1000), o = order(A, C, E18, E18);
    const [i1, i2] = await adapter.computeRouteInteractions([p1, p2], [A, B, C], E18, listed); const word = (i: any, n: number) => bn('0x' + i.callData.slice(10 + 64 * n, 74 + 64 * n)).toString();
    expect([i1.kind, i2.kind]).to.deep.equal(['custom', 'custom']); expect(i1.outputs[0].amount).to.equal(y1.toString()); expect(i2.inputs[0].amount).to.equal(y1.toString()); expect(i2.outputs[0].amount).to.equal(y2.toString());
    expect([word(i1, 1), word(i2, 0), word(i2, 1)]).to.deep.equal([y1, y1, y2].map(String));
    // The route was found at a better price than the pools quote now: promise what they pay, or drop it.
    const s = await adapter.buildSplitRouteSolution(route(o, [{ path: [p1, p2], tokens: [A, B, C] }], E18, y2.mul(2)), 1, bn(0), REF, listed); expect(s.prices[A]).to.equal(y2.toString());
    const tight = order(A, C, E18, y2.add(1)); expect((await adapter.buildSplitRouteSolution(route(tight, [{ path: [p1, p2], tokens: [A, B, C] }], E18, y2.mul(2)), 1, bn(0), REF, listed)).interactions).to.deep.equal([]);
  });
  it('calls Camelot\'s router with the only swap it has', async () => {
    const swap = (router: string) => new ProtocolAdapter(new ethers.providers.StaticJsonRpcProvider('http://127.0.0.1:1', 42161)).encodeSwap({ protocol: 'uniswap-v2', poolAddress: A, tokenIn: A, tokenOut: B, amountIn: E18, minAmountOut: E6, recipient: C, metadata: { router } } as any);
    const camelot = (await swap('0xc873fEcbd354f5A56E00E710B90EF4201db2448d')).calldata, abi = new ethers.utils.Interface(['function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256,address[],address,address,uint256)']);
    expect(camelot.slice(0, 10)).to.equal('0xac3893ba'); const args = abi.decodeFunctionData('swapExactTokensForTokensSupportingFeeOnTransferTokens', camelot);
    expect([args[0].toString(), args[1].toString(), args[2].map((t: string) => t.toLowerCase()), args[3].toLowerCase(), args[4]]).to.deep.equal([E18.toString(), E6.toString(), [A, B], C, ethers.constants.AddressZero]);
    expect((await swap('0xbeE5c10Cf6E4F68f831E11C1D9E59B43560B3642')).calldata.slice(0, 10)).to.equal('0x38ed1739');
  });
  it('quotes a weighted pool by its weights, never above what Balancer pays', async () => {
    const even = new AuctionWeightedPool(A, [A, B], [E18.mul(1000), E18.mul(3000)], [0.5, 0.5], 0.003), x = E18.mul(7), f = x.mul(997), exact = f.mul(E18.mul(3000)).div(E18.mul(1_000_000).add(f)), got = await even.getTokensOut(A, B, x);
    expect(got.lte(exact)).to.equal(true); expect(exact.sub(got).mul(1e10).lt(exact), 'within 1e-10').to.equal(true);
    const uneven = new AuctionWeightedPool(A, [A, B], [E18.mul(800), E18.mul(200)], [0.8, 0.2], 0.003); // both tokens are worth the same
    for (const [i, o] of [[A, B], [B, A]]) expect(Number(ethers.utils.formatEther(await uneven.getTokensOut(i.toUpperCase().replace('0X', '0x'), o, E18)))).to.be.within(0.985, 0.997);
    expect((await uneven.getTokensOut(A, B, E18.mul(241))).isZero(), 'above the 30% limit').to.equal(true); expect((await uneven.getTokensOut(A, C, E18)).isZero()).to.equal(true);
  });
  it('does not price an auction\'s 80/20 pool as a 50/50 one', async () => {
    const weighted = { kind: 'WeightedProduct', address: C, tokens: [A, B], reserves: [E18.mul(800).toString(), E18.mul(200).toString()], weights: ['0.8', '0.2'], fee: '0.003', router: ethers.constants.AddressZero, gasEstimate: '100000' }, adapter = offline();
    const bid = async (o: ParsedOrder, liquidity: any[]) => (await adapter.solve(auction('1', [o], liquidity), 3000)).solutions[0];
    const s = await bid(order(B, A, E18, E18.mul(9).div(10)), [weighted]); expect(Number(ethers.utils.formatEther(s.interactions[0].outputAmount))).to.be.within(0.985, 0.997);
    expect(await bid(order(B, A, E18, E18.mul(3)), [weighted]), 'not worth 3').to.equal(undefined);
    expect(await bid(order(B, A, E18, E18.mul(9).div(10)), [{ ...weighted, weights: undefined }]), 'unknown weights').to.equal(undefined);
  }).timeout(30000);
  it('keeps the gas price and token prices of overlapping auctions apart', async function () {
    this.timeout(30000);
    const adapter = offline(), ps = Array.from({ length: 5 }, (_, i) => cp(1001 + i, E18.mul(1000), E6.mul(3_000_000))), at = (id: string, gas: string, tokens?: any) => ({ ...auction(id, [order(A, B, E18.mul(20), E6)], ps), effectiveGasPrice: gas, ...(tokens && { tokens }) });
    const legs = async (a: any) => (await adapter.solve(a, 4000)).solutions[0].interactions.length;
    const dear = '2000000000000', alone = await legs(at('1', dear)), free = await legs(at('2', '0')); expect(alone).to.be.lessThan(free);
    const [a, b, c] = await Promise.all([legs(at('3', dear)), legs(at('4', '0')), legs(at('5', dear, {}))]); expect([a, b]).to.deep.equal([alone, free]); expect(c).to.equal(free);
  });
  it('keeps overlapping genetic searches apart', async function () {
    this.timeout(30000);
    const ms = index([1, 2, 3].flatMap(i => [pool(i, A, E18.mul(1000 * i), B, E6.mul(3_000_000 * i)), pool(10 + i, B, E6.mul(5_000_000), C, E18.mul(5_000_000 + i))])), r = new GeneticCoWRouter({ timeBudgetMs: 400, populationSize: 16, maxGenerations: 6 });
    const os = [order(A, B, E18, E6), order(C, A, E18.mul(100), bn(1)), order(B, C, E6.mul(100), bn(1)), order(A, C, E18.mul(2), E18)], got = await Promise.all(os.map(o => r.findOptimalRoutes([o], ms, 2000)));
    got.forEach(([x], i) => { expect(x.order.uid).to.equal(os[i].uid); for (const l of x.routes) { expect(l.tokens[0].toLowerCase()).to.equal(os[i].sellToken); expect(l.tokens[l.tokens.length - 1].toLowerCase()).to.equal(os[i].buyToken); } });
  });
});
