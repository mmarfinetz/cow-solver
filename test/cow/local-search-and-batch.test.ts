import { expect } from 'chai';
import { BigNumber, ethers } from 'ethers';
import { LocalSearchRouter } from '../../src/cow/routing/LocalSearchRouter';
import { BatchMatcher, BatchMatch } from '../../src/cow/BatchMatcher';
import { CoWAdapter } from '../../src/cow/CoWAdapter';
import { ParsedOrder } from '../../src/cow/OrderSettlementEngine';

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
});
