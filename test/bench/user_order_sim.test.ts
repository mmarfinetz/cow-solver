import { expect } from 'chai';
import fs from 'fs';
import { WeightedPool, V3Pool, StablePool, WETH, USDC, DAI, USDT, loadPools, enumerateRoutes, settle, bestSingleRoute, greedySplit } from '../../scripts/bench/user_order_sim';

const load = (b: string) => loadPools(JSON.parse(fs.readFileSync(`benchmarks/instances/tenderly-validation/tenderly-${b}-small-medium.json`, 'utf8')));

describe('user-order benchmark simulator', () => {
  it('matches the Uniswap V2 formula', () => {
    const p = new WeightedPool('p', 'UniswapV2', [WETH, USDC], 30, { [WETH]: 1000e18, [USDC]: 3e12 }, { [WETH]: 0.5, [USDC]: 0.5 });
    const dx = 10e18 * 0.997;
    expect(p.quote(WETH, USDC, 10e18)).to.be.closeTo((3e12 * dx) / (1000e18 + dx), 1);
  });
  it('V3: two half trades equal one full trade', () => {
    const p = new V3Pool('p', [USDC, WETH], 5, 1661898610680612107345835578238756 / 2 ** 96, 10501138413654514644);
    const full = p.quote(WETH, USDC, 100e18);
    const a = p.quote(WETH, USDC, 50e18); p.apply(WETH, USDC, 50e18);
    expect((a + p.quote(WETH, USDC, 50e18)) / full).to.be.closeTo(1, 1e-9);
  });
  it('StableSwap trades near 1:1 when balanced', () => {
    const p = new StablePool('p', [DAI, USDC, USDT], 4, { [DAI]: 5e7, [USDC]: 5e7, [USDT]: 5e7 }, 2000);
    expect(p.quote(DAI, USDC, 1000e18) / 1e6).to.be.closeTo(999.6, 0.01);
  });
  it('charges price impact when a plan reuses a pool, and merges identical routes', () => {
    const pools = load('19100000'); const r = enumerateRoutes(pools, WETH, USDC, 1)[0];
    const one = settle(pools, [{ route: r, share: 1 }], 100e18);
    const two = settle(pools, [{ route: r, share: 0.5 }, { route: r, share: 0.5 }], 100e18);
    expect(two.out).to.equal(one.out); expect(two.gas).to.equal(one.gas);
  });
  for (const b of ['19100000', '23635162']) it(`block ${b}: no profitable WETH round trip above 0.5%, split never loses to one route`, () => {
    const pools = load(b); const routes = enumerateRoutes(pools, WETH, USDC, 3);
    const usdc = settle(pools, bestSingleRoute(pools, routes, 1e18, 0), 1e18).out;
    const back = enumerateRoutes(pools, USDC, WETH, 3);
    expect(settle(pools, bestSingleRoute(pools, back, usdc, 0), usdc).out / 1e18).to.be.below(1.005);
    expect(settle(pools, greedySplit(pools, routes, 200e18, 0), 200e18).out).to.be.at.least(settle(pools, bestSingleRoute(pools, routes, 200e18, 0), 200e18).out);
  });
});
