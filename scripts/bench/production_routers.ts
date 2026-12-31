/** The solver's own routers and batch matcher on mainnet snapshots, against the upper limit in method_comparison. */
import fs from 'fs';
import { BigNumber } from 'ethers';
import { LocalSearchRouter } from '../../src/cow/routing/LocalSearchRouter';
import { GeneticCoWRouter } from '../../src/cow/routing/GeneticCoWRouter';
import { BatchMatcher } from '../../src/cow/BatchMatcher';
import { upperBound } from './method_comparison';
import { Pool, WETH, USDC, DAI, USDT, loadPools, enumerateRoutes, bestSingleRoute, settle } from './user_order_sim';

const big = (x: number) => BigNumber.from(BigInt(Math.floor(x)).toString());
const n = (b: BigNumber) => Number(b.toString());
const T = [WETH, USDC, DAI, USDT];
function markets(pools: Pool[]) {
  const m: any = {};
  for (const p of pools) { const tk = p.tokens.map(t => t.toLowerCase()), up = (t: string) => p.tokens[tk.indexOf(t.toLowerCase())];
    const q = { marketAddress: p.id, tokens: tk, protocol: p.protocol, getTokensOut: async (i: string, o: string, x: BigNumber) => big(p.quote(up(i), up(o), n(x))), getPriceImpact: async () => BigNumber.from(0) };
    for (const t of tk) (m[t] = m[t] || []).push(q); }
  return m;
}
let id = 0;
const order = (s: string, b: string, amount: number, min: number): any => { const sell = big(amount), buy = big(min); return { uid: '0x' + ++id, sellToken: s.toLowerCase(), buyToken: b.toLowerCase(), sellAmount: sell, buyAmount: buy, kind: 'sell', limitPrice: buy.mul(BigNumber.from(10).pow(18)).div(sell), partiallyFillable: false, validTo: 9e9, owner: '0x', feeAmount: BigNumber.from(0), minBuyAmountAfterFee: buy, maxSellAmountAfterFee: sell }; };

(async () => {
  for (const b of ['19100000', '23635162']) {
    const pools = loadPools(JSON.parse(fs.readFileSync(`benchmarks/instances/tenderly-validation/tenderly-${b}-small-medium.json`, 'utf8'))), M = markets(pools);
    const px = (t: string, x: number) => t === USDC ? 1 : settle(pools, bestSingleRoute(pools, enumerateRoutes(pools, t, USDC, 3), x, 0), x).out / x;
    const ref: Record<string, number> = { [WETH]: px(WETH, 1e15), [USDC]: 1, [DAI]: px(DAI, 1e18), [USDT]: px(USDT, 1e6) };
    const refBN = new Map(T.map(t => [t.toLowerCase(), big(ref[t] / ref[WETH] * 1e18)]));
    const g = 1e9 * ref[WETH]; // 1 gwei
    for (const size of [10, 50, 200, 500]) {
      const o = order(WETH, USDC, size * 1e18, size * 1e18 * ref[WETH] * 0.9), ub = upperBound(pools, [{ sell: WETH, buy: USDC, amount: size * 1e18 }], ref, 0);
      const local = new LocalSearchRouter(); local.setGasContext(big(1e9), refBN);
      let t = Date.now(); const l = await local.findOptimalRoute(o, M); const lt = Date.now() - t;
      const gas: number[] = []; let gt = 0;
      for (let k = 0; k < 10; k++) { t = Date.now(); const r = await new GeneticCoWRouter({ timeBudgetMs: 600 }).findOptimalRoute(o, M); gt += Date.now() - t; gas.push(r ? n(r.totalOutput) : 0); }
      const bp = (x: number) => ((ub - x) / ub * 1e4).toFixed(3), avg = gas.reduce((a, x) => a + x, 0) / 10;
      console.log('ROW', b, size, 'local bps', bp(n(l!.totalOutput)), 'legs', l!.routes.length, lt + 'ms', '| GA bps avg', bp(avg), 'best', bp(Math.max(...gas)), gt / 10 + 'ms', '| local-GA avg $', ((n(l!.totalOutput) - avg) / 1e6).toFixed(2));
    }
    const amt = (eth: number, t: string) => eth * 1e18 * ref[WETH] / ref[t], mk = (s: string, t: string, e: number) => order(s, t, amt(e, s), amt(e, t) * 0.99);
    const B: Record<string, any[]> = { 'half opposing': [mk(WETH, USDC, 200), mk(USDC, WETH, 100)], ring: [mk(WETH, USDC, 200), mk(USDC, DAI, 150), mk(DAI, WETH, 150)] };
    for (const [name, os] of Object.entries(B)) {
      const r = new LocalSearchRouter({ timeBudgetMs: 1000 }); const t = Date.now(), ms = await new BatchMatcher(r, { timeBudgetMs: 3000 }).findMatches(os, M, refBN), dt = Date.now() - t;
      let solo = 0, got = 0; const val = (o: any, x: BigNumber) => n(x) * ref[T.find(q => q.toLowerCase() === o.buyToken)!] / 1e6;
      for (const o of os) { const s = val(o, (await r.route(o.sellToken, o.buyToken, o.sellAmount, M))!.output); solo += s; const m = ms.find(m => m.orders.includes(o)); got += m ? val(o, m.executedBuy.get(o.uid)!) : s; }
      console.log('BATCH', b, name, 'matched', ms.map(m => m.orders.length), dt + 'ms', 'gain $', (got - solo).toFixed(0), 'bps', ((got - solo) / solo * 1e4).toFixed(2));
    }
  }
  process.exit(0);
})();
