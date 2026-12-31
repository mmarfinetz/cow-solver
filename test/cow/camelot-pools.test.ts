import { expect } from 'chai';
import { BigNumber, ethers } from 'ethers';
import { ReservePreloader } from '../../src/cow/pools/ReservePreloader';
import { getLiveQuoteProvider, PreloadedV2Market, setLiveQuoteProvider } from '../../src/cow/pools/PoolIndexLoader';
import { GeneticRouterEngine } from '../../src/engines/GeneticRouterEngine';

const E18 = BigNumber.from(10).pow(18), WSTETH = '0x5979d7b546e38e414f7e9822514be443a4800529', WETH = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1';
const selector = (s: string) => ethers.utils.id(s).slice(0, 10), pad = (x: any) => ethers.utils.hexZeroPad(ethers.utils.hexlify(x), 32).slice(2);
const multicall = new ethers.utils.Interface(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])']);
const NORMAL = '0x' + '01'.repeat(20), STABLE = '0x' + '02'.repeat(20), SILENT = '0x' + '03'.repeat(20), SUSHI = '0x' + '04'.repeat(20);

/** Four pools with the same reserves. Selling token0 costs 0.5% on Camelot, selling token1 costs 2%. */
class Chain extends ethers.providers.BaseProvider {
  stable = new Set([STABLE]);
  asked: string[] = [];
  constructor() { super({ chainId: 42161, name: 'arbitrum' }); }
  async detectNetwork() { return { chainId: 42161, name: 'arbitrum' }; }
  private answer(to: string, data: string): string | null {
    const reserves = pad(E18.mul(100)) + pad(E18.mul(120));
    switch (data.slice(0, 10)) {
      case selector('getReserves()'): return '0x' + reserves + (to === SUSHI ? pad(1700000000) : pad(500) + pad(2000));
      case selector('token0()'): return '0x' + pad(WSTETH);
      case selector('token1()'): return '0x' + pad(WETH);
      case selector('stableSwap()'): return to === SUSHI || to === SILENT ? null : '0x' + pad(this.stable.has(to) ? 1 : 0);
      default: return null;
    }
  }
  async perform(method: string, params: any): Promise<any> {
    if (method === 'getBlockNumber') return 100;
    if (method !== 'call') throw new Error('unexpected ' + method);
    const { to, data } = params.transaction;
    if (!data.startsWith(multicall.getSighash('aggregate3'))) { const d = this.answer(to.toLowerCase(), data); if (d === null) throw new Error('execution reverted'); return d; }
    const calls = multicall.decodeFunctionData('aggregate3', data)[0];
    this.asked.push(...calls.map((c: any) => c.callData));
    return multicall.encodeFunctionResult('aggregate3', [calls.map((c: any) => { const d = this.answer(c.target.toLowerCase(), c.callData); return { success: d !== null, returnData: d || '0x' }; })]);
  }
}

describe('Camelot pools', () => {
  const market = (address: string, protocol = 'Camelot') => new PreloadedV2Market(address, [WSTETH, WETH], protocol, WSTETH, 30, E18.mul(100).toString(), E18.mul(120).toString());
  const quote = (x: BigNumber, fee: number, ri: number, ro: number) => { const f = x.mul(100000 - fee); return f.mul(E18.mul(ro)).div(E18.mul(ri).mul(100000).add(f)).toString(); };
  const before = getLiveQuoteProvider();
  afterEach(() => { setLiveQuoteProvider(before as any); });

  it('keeps stable pools, and pools that do not say, out of the reserves that routing uses', async () => {
    const chain = new Chain(), preloader = new ReservePreloader(chain), pools = [NORMAL, STABLE, SILENT, SUSHI], refresh = () => (preloader as any).refreshReserves(pools);
    await refresh();
    expect(preloader.getCachedPools()).to.deep.equal([NORMAL, SUSHI]);
    expect(preloader.getReserves(NORMAL)!.fees).to.deep.equal([500, 2000]); expect(preloader.getReserves(SUSHI)!.fees).to.equal(undefined);
    const routed = preloader.filterToCachedPools({ [WSTETH]: pools.map(p => market(p)) }); expect(routed[WSTETH].map(m => m.marketAddress)).to.deep.equal([NORMAL, SUSHI]);
    chain.stable.add(NORMAL); await refresh(); expect(preloader.getCachedPools(), 'a pool can become stable later').to.deep.equal([SUSHI]);
  });

  it('asks only for what can change after the first refresh', async () => {
    const chain = new Chain(), preloader = new ReservePreloader(chain), refresh = async () => { chain.asked = []; await (preloader as any).refreshReserves([NORMAL, STABLE, SUSHI]); return chain.asked.length; };
    expect(await refresh()).to.equal(12); const first = [NORMAL, SUSHI].map(p => ({ ...preloader.getReserves(p)!, timestamp: 0 }));
    expect(await refresh()).to.equal(5); expect([NORMAL, SUSHI].map(p => ({ ...preloader.getReserves(p)!, timestamp: 0 }))).to.deep.equal(first);
    expect([first[1].token0, first[1].token1]).to.deep.equal([WSTETH, WETH]); expect(preloader.hasReserves(STABLE)).to.equal(false);
    chain.stable.clear(); await refresh(); expect(preloader.getReserves(STABLE)!.fees, 'no longer stable').to.deep.equal([500, 2000]);
  });

  it('charges the live fee for the token being sold, and quotes nothing for a stable or unknown pool', async () => {
    setLiveQuoteProvider(new Chain());
    expect((await market(NORMAL).getTokensOut(WSTETH, WETH, E18)).toString()).to.equal(quote(E18, 500, 100, 120));
    expect((await market(NORMAL).getTokensOut(WETH, WSTETH, E18)).toString()).to.equal(quote(E18, 2000, 120, 100));
    for (const p of [STABLE, SILENT]) expect((await market(p).getTokensOut(WSTETH, WETH, E18)).toString()).to.equal('0');
    expect((await market(SUSHI, 'SushiSwap').getTokensOut(WSTETH, WETH, E18)).toString()).to.equal(quote(E18, 300, 100, 120));
  });

  it('quotes nothing for a Camelot pool while it cannot be asked', async () => {
    setLiveQuoteProvider(null as any);
    expect((await market(NORMAL).getTokensOut(WSTETH, WETH, E18)).toString()).to.equal('0');
  });

  it('has the genetic search use the pool\'s own quote', async () => {
    setLiveQuoteProvider(new Chain());
    const engine = new GeneticRouterEngine({ populationSize: 4 }) as any, m = market(NORMAL);
    let asked = 0; engine.quoteService = { batchGetQuotes: async (rs: any[]) => { asked += rs.length; return rs.map(request => ({ request, success: true, amountOut: request.amountIn })); } };
    const sold: string[] = [], own = m.getTokensOut.bind(m); m.getTokensOut = async (i, o, x) => { sold.push(x.toString()); return own(i, o, x); };
    const hop = { market: m, poolId: NORMAL, protocol: 'Camelot', fromToken: WSTETH, toToken: WETH };
    await engine.evaluatePopulationParallel([{ paths: [[hop]], splitRatios: [1], feasible: true, fitness: 0 }], E18, WETH);
    expect(sold).to.deep.equal([E18.toString()]); expect(asked).to.equal(0);
  });
});
