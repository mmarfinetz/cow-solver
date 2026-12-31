import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { BigNumber, ethers } from 'ethers';
import { CompetitionReplay, RateLimited, tradeScore, ApiOrder } from '../../src/cow/research/CompetitionReplay';
import { ArbitrumPoolReader } from '../../src/cow/research/ArbitrumPoolReader';
import { v2FeeBps, getPoolIndex } from '../../src/cow/pools/PoolIndexLoader';

const bn = BigNumber.from;
const real = JSON.parse(fs.readFileSync('benchmarks/real/real-competitions-2026-12-29.json', 'utf8')).find((c: any) => c.auctionId === 14571199);
const trade = real.solutions[0].orders[0];
const order: ApiOrder = { uid: trade.id, sellAmount: '170394611000', buyAmount: '170417012043084928461272', sellToken: trade.sellToken, buyToken: trade.buyToken, kind: 'sell', partiallyFillable: false };
const comp = { ...real, auction: { orders: [], prices: real.prices } };

describe('Competition replay', () => {
  it('reproduces all 16 published scores of a real auction exactly', () => {
    for (const s of real.solutions) expect(tradeScore(order, bn(s.orders[0].sellAmount), bn(s.orders[0].buyAmount), bn(real.prices[trade.buyToken.toLowerCase()])).toString()).to.equal(s.score);
  });

  it('explains a published score as surplus plus the protocol fee', () => {
    // Arbitrum auction 10502367, two of the 16 bids. The volume fee was 2 bps.
    const o = { sellAmount: '400000000000000000', buyAmount: '613635584', kind: 'sell' } as ApiOrder, price = bn('649850071162811018496704512');
    for (const [buy, published] of [['616693855', 2067585081314019], ['614800632', 837027686859977]] as const) {
      const shown = Number(tradeScore(o, bn(o.sellAmount), bn(buy), price).toString());
      expect((published - shown) / 4e17 * 1e4).to.be.closeTo(2, 0.05);
    }
  });

  const run = async (outPerIn: string) => {
    const a = trade.sellToken.toLowerCase(), b = trade.buyToken.toLowerCase();
    const m: any = { marketAddress: '0x1', tokens: [a, b], protocol: 'test', getTokensOut: async (_i: string, _o: string, x: BigNumber) => x.mul(outPerIn).div('170394611000') };
    const reader = { read: async () => ({ v2: {}, all: { [a]: [m], [b]: [m] }, v2Count: 0, v3Count: 1 }), verify: async (p: any) => p.output, gasPrice: async () => bn(0) };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-'));
    const r = new CompetitionReplay(reader as any, 'x', dir, async u => (u.includes('latest') ? comp : order));
    await r.tick(); await r.tick(); // the second sees the same auction and does nothing
    const s = r.summary(), lines = fs.readdirSync(dir).flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n'));
    fs.rmSync(dir, { recursive: true }); return { s, lines };
  };
  it('ranks us first with a better price and last with a worse one', async () => {
    const win = await run('170440000000000000000000'); expect(win.lines.length).to.equal(1);
    expect(win.s.recent[0].v2v3!.rank).to.equal(1); expect(win.s.recent[0].v2v3!.gapBps).to.be.lessThan(0); expect(win.s.recent[0].feeBps).to.equal(0); expect(win.s.scoreCheckFailed).to.equal(0);
    expect(win.s.recent[0].v2).to.equal(null);
    const lose = await run('170400000000000000000000'); expect(lose.s.recent[0].v2v3!.rank).to.equal(17); expect(lose.s.v2v3.validBids).to.equal(0);
  });

  it('routes native ETH orders through WETH pools, for sells and buys', async () => {
    const U = '0xaf88d065e77c8cc2239327c5edb3a432268e5831', W = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', ETH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
    const m: any = { marketAddress: '0x1', tokens: [U, W], protocol: 'test', getTokensOut: async (_i: string, _o: string, x: BigNumber) => x.mul(bn(10).pow(12)).div(1500) };
    const reader = { read: async (a: string, b: string) => { expect([a, b]).to.deep.equal([U, W]); const all = { [U]: [m], [W]: [m] }; return { v2: all, all, v2Count: 1, v3Count: 0 }; }, verify: async (p: any) => p.output, gasPrice: async () => bn(0) };
    for (const kind of ['sell', 'buy'] as const) {
      const [sa, ba] = kind === 'sell' ? ['1500000000', '990000000000000000'] : ['1515000000', '1000000000000000000'], t = { id: '0x1', sellToken: U, buyToken: ETH, sellAmount: '1500000000', buyAmount: '1000000000000000000' };
      const c: any = { auctionId: 1, auctionStartBlock: 5, auction: { orders: [], prices: { [U]: '666666666666666666666666666', [ETH]: '1000000000000000000' } }, solutions: [{ solverAddress: 'a', score: '1', ranking: 1, isWinner: true, orders: [t] }] };
      const [row] = await new CompetitionReplay(reader as any, 'x', os.tmpdir(), async () => ({ uid: '0x1', sellToken: U, buyToken: ETH, sellAmount: sa, buyAmount: ba, kind, partiallyFillable: false })).replay(c);
      expect(row.v2v3!.rank).to.equal(1); expect(Number(row.v2v3!.score) / 1e18).to.be.closeTo(0.01, 0.0002);
    }
  });

  it('stops asking after a rate limit until the pause ends', async () => {
    let calls = 0; const r = new CompetitionReplay({} as any, 'x', os.tmpdir(), async () => { calls++; throw new RateLimited(300000); });
    await r.tick(); await r.tick(); await r.tick();
    expect(calls).to.equal(1); expect(r.summary().pausedForSeconds).to.be.greaterThan(290); expect(r.summary().errors).to.equal(0);
  });

  const two = (() => { const s = real.solutions[0], t2 = { ...trade, id: '0x' + 'ab'.repeat(56) }; return { ...comp, solutions: [...real.solutions, { ...s, orders: [t2] }] }; })();
  const market = (a: string, b: string, quote: (x: BigNumber) => BigNumber = x => x.mul('170440000000000000000000').div('170394611000'), n = 1): any => {
    const ms = Array.from({ length: n }, (_, i) => ({ marketAddress: `0x${i + 1}`, tokens: [a, b], protocol: 'test', getTokensOut: async (_i: string, _o: string, x: BigNumber) => quote(x) })); return { [a]: ms, [b]: ms };
  };
  const reader = (m = market(trade.sellToken.toLowerCase(), trade.buyToken.toLowerCase())): any => ({ read: async () => ({ v2: {}, all: m, v2Count: 0, v3Count: 1 }), verify: async (p: any) => p.output, gasPrice: async () => bn(0) });
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rp-'));

  it('keeps the other orders when one lookup fails, and says why', async () => {
    const dir = tmp(), r = new CompetitionReplay(reader(), 'x', dir, async u => { if (u.includes('latest')) return two; if (u.endsWith(trade.id)) throw new TypeError('boom'); return order; });
    await r.tick(); fs.rmSync(dir, { recursive: true });
    const rows = r.summary().recent; expect(rows.length).to.equal(2);
    expect(rows[0].note).to.equal('failed: TypeError'); expect(rows[1].v2v3).to.not.equal(null);
  });
  it('keeps finished orders when rate limited partway, and tries an auction again if nothing was saved', async () => {
    let dir = tmp(), r = new CompetitionReplay(reader(), 'x', dir, async u => { if (u.includes('latest')) return two; if (u.endsWith(trade.id)) return order; throw new RateLimited(300000); });
    await r.tick(); fs.rmSync(dir, { recursive: true });
    expect(r.summary().orders).to.equal(1); expect(r.summary().rateLimited).to.equal(1); expect(r.summary().pausedForSeconds).to.be.greaterThan(290);
    dir = tmp(); let fail = true; const pools = reader(); pools.gasPrice = async () => { if (fail) throw new Error('down'); return bn(0); };
    r = new CompetitionReplay(pools, 'x', dir, async u => (u.includes('latest') ? comp : order));
    await r.tick(); expect(r.summary().orders).to.equal(0); fail = false; await r.tick(); fs.rmSync(dir, { recursive: true });
    expect(r.summary().orders).to.equal(1);
  });
  it('never publishes or stores the RPC address', async () => {
    const url = 'http://127.0.0.1:1/v2/SECRETKEY', dir = tmp(), pools = reader();
    pools.read = async () => { throw Object.assign(new Error(`timeout (requestBody="{}", url="${url}", code=TIMEOUT)`), { code: 'TIMEOUT' }); };
    const r = new CompetitionReplay(pools, 'x', dir, async u => (u.includes('latest') ? comp : order)); await r.tick();
    expect(r.summary().lastError).to.equal('request failed: TIMEOUT');
    const stored = fs.readdirSync(dir).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join(''); fs.rmSync(dir, { recursive: true });
    expect(stored).to.include('TIMEOUT'); expect(stored + JSON.stringify(r.summary())).to.not.match(/SECRETKEY|127\.0\.0\.1/);
  });
  it('lets a live auction interrupt a search, then finishes it', async function () {
    this.timeout(20000);
    const spin = (x: BigNumber) => { const end = Date.now() + 1; while (Date.now() < end) { /* a costly quote */ } return x.mul('170440000000000000000000').div('170394611000'); };
    const dir = tmp(); let live = false, quotes = 0, during = 0, stall = 0, last = Date.now();
    const m = market(trade.sellToken.toLowerCase(), trade.buyToken.toLowerCase(), x => { quotes++; if (live) during++; return spin(x); }, 10);
    const beat = setInterval(() => { stall = Math.max(stall, Date.now() - last); last = Date.now(); }, 1);
    const r = new CompetitionReplay(reader(m), 'x', dir, async u => (u.includes('latest') ? comp : order), () => live), run = r.tick();
    while (quotes < 20) await new Promise(res => setImmediate(res));
    live = true; await new Promise(res => setTimeout(res, 200)); live = false; await run; clearInterval(beat); fs.rmSync(dir, { recursive: true });
    expect(stall).to.be.lessThan(60); expect(during).to.be.lessThan(15); expect(r.summary().recent[0].v2v3).to.not.equal(null);
  });

  it('decodes pool state, applies live Camelot fees and skips stable pools', async () => {
    const abi = new ethers.utils.Interface(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) returns ((bool success, bytes returnData)[])']);
    const W = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', U = '0xaf88d065e77c8cc2239327c5edb3a432268e5831', pad = (x: any) => ethers.utils.hexZeroPad(ethers.utils.hexlify(x), 32).slice(2);
    const pool = '0x' + '12'.repeat(20), blocks: any[] = [], id = (s: string) => ethers.utils.id(s).slice(0, 10), Q96 = bn(2).pow(96);
    const provider: any = { call: async (tx: any, block: any) => {
      blocks.push(block);
      const out = abi.decodeFunctionData('aggregate3', tx.data)[0].map((c: any) => {
        const sig = c.callData.slice(0, 10); let d = '0x';
        if (sig === id('stableSwap()')) d = '0x' + pad(0);
        else if (sig === id('token0()')) d = '0x' + pad(W);
        else if (sig === id('getReserves()')) d = '0x' + pad(bn(10).pow(20)) + pad(bn(10).pow(12)) + pad(300) + pad(500);
        else if (sig === id('getPool(address,address,uint24)')) { const [x, y, f] = ethers.utils.defaultAbiCoder.decode(['address', 'address', 'uint24'], '0x' + c.callData.slice(10)); d = '0x' + pad([x, y].map((q: string) => q.toLowerCase()).sort().join() === [W, U].sort().join() && f === 500 ? pool : 0); }
        else if (sig === id('slot0()')) d = '0x' + pad(Q96) + '0'.repeat(384);
        else if (sig === id('liquidity()')) d = '0x' + pad(bn(10).pow(24));
        else if (sig === id('getPopulatedTicksInWord(address,int16)')) d = '0x' + pad(32) + pad(0);
        return { success: true, returnData: d };
      });
      return abi.encodeFunctionResult('aggregate3', [out]);
    } };
    const r = await new ArbitrumPoolReader(provider).read(W, U, 123);
    expect(blocks.every(b => b === 123)).to.equal(true); expect(r.v3Count).to.be.greaterThan(0); expect(r.v2Count).to.be.greaterThan(0);
    const x = bn(10).pow(18), cam = r.v2[W].find((m: any) => m.protocol === 'camelot')!, f = x.mul(99700);
    expect((await cam.getTokensOut(W, U, x)).toString()).to.equal(f.mul(bn(10).pow(12)).div(bn(10).pow(20).mul(100000).add(f)).toString());
    const v3 = r.all[W].find((m: any) => m.protocol === 'UniswapV3')! as any, y = await v3.getTokensOut(W, U, x); // price 1, 0.05% fee
    expect(Number(y.toString()) / 1e18).to.be.closeTo(0.9995 * (1 - 0.9995e-6), 1e-9);
  });

  it('reads Camelot index fees out of 100000 and others in basis points', () => {
    expect(v2FeeBps({ dex: 'camelot', fee: 300 })).to.equal(30); expect(v2FeeBps({ dex: 'sushiswap', fee: 30 })).to.equal(30);
    expect(getPoolIndex()!.pools.filter((p: any) => p.dex === 'camelot').length).to.be.greaterThan(3000);
  });
});
