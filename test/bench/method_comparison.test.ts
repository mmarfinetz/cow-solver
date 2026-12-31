import { expect } from 'chai';
import fs from 'fs';
import { loadPools, enumerateRoutes, settle, greedySplit, WETH, USDC, DAI, USDT } from '../../scripts/bench/user_order_sim';
import { upperBound, localSearch, settleMerged } from '../../scripts/bench/method_comparison';

describe('method comparison', () => {
  const pools = loadPools(JSON.parse(fs.readFileSync('benchmarks/instances/tenderly-validation/tenderly-23635162-small-medium.json', 'utf8')));
  const routes = enumerateRoutes(pools, WETH, USDC, 3);
  const ref = { [WETH]: 3813e6 / 1e18, [USDC]: 1, [DAI]: 1e-12, [USDT]: 1 };
  const g = 1e10 * ref[WETH];
  it('no random plan beats the upper bound', () => {
    for (const size of [10e18, 200e18]) {
      const ub = upperBound(pools, [{ sell: WETH, buy: USDC, amount: size }], ref, g);
      for (let k = 0; k < 400; k++) {
        const plan = Array.from({ length: 1 + (k % 5) }, () => ({ route: routes[Math.floor(Math.random() * routes.length)], share: Math.random() + 0.01 }));
        const s = settle(pools, plan, size); expect(s.out - s.gas * g).to.be.at.most(ub * (1 + 1e-9));
      }
    }
  }).timeout(20000);
  it('local search lands between greedy and the bound', () => {
    const o = { sell: WETH, buy: USDC, amount: 200e18 };
    const val = (p: any) => { const m = settleMerged(pools, p, o.amount, WETH, USDC)!; return m.out - m.gas * g; };
    const l = val(localSearch(pools, routes, o, g));
    expect(l).to.be.at.least(val(greedySplit(pools, routes, o.amount, g)));
    expect(l).to.be.at.most(upperBound(pools, [o], ref, g) * (1 + 1e-9));
  }).timeout(20000);
  it('merged settlement equals the route simulator for a single route', () => {
    for (const r of routes.slice(0, 20)) expect(settleMerged(pools, [{ route: r, share: 1 }], 10e18, WETH, USDC)!.out).to.be.closeTo(settle(pools, [{ route: r, share: 1 }], 10e18).out, 1);
  });
});
