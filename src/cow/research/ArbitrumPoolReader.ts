import { BigNumber, ethers } from 'ethers';
import { EthMarket } from '../../EthMarket';
import { MarketsByToken } from '../../types';
import { getPoolIndex, v2FeeBps } from '../pools/PoolIndexLoader';
import { RoutedPlan } from '../routing/LocalSearchRouter';

const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const V2_DEXES = new Set(['sushiswap', 'camelot', 'pancakeswapv2', 'traderjoev1', 'zyberswapv2']);
const V3 = [
  { name: 'UniswapV3', factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984', quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', fees: [100, 500, 3000, 10000] },
  { name: 'PancakeSwapV3', factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865', quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997', fees: [100, 500, 2500, 10000] },
];
/** WETH, USDC, USDC.e, USDT, ARB, WBTC, DAI */
export const HUBS = [
  '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', '0xaf88d065e77c8cc2239327c5edb3a432268e5831', '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8',
  '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', '0x912ce59144191c1204e64559fe8253a0e49e6548', '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f',
  '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1',
];
const abi = new ethers.utils.Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
  'function getReserves()', 'function stableSwap() view returns (bool)', 'function token0() view returns (address)', 'function slot0()', 'function liquidity() view returns (uint128)',
  'function getPool(address,address,uint24) view returns (address)',
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160, uint32, uint256)',
]);
const words = (hex: string, n: number) => Array.from({ length: n }, (_, i) => BigNumber.from('0x' + hex.slice(2 + 64 * i, 66 + 64 * i)));
type Call = { target: string; data: string };
type SnapshotMarket = EthMarket & { v3?: { quoter: string; fee: number } };

export interface BlockPools { v2: MarketsByToken; all: MarketsByToken; v2Count: number; v3Count: number }
export interface PoolReader {
  read(sell: string, buy: string, block: number): Promise<BlockPools>;
  /** Exact output of a plan at a block, from the V3 quoter contracts where a leg uses them. */
  verify(plan: RoutedPlan, block: number): Promise<BigNumber | null>;
  gasPrice(): Promise<BigNumber>;
}

/** Reads pool state at one past block for the tokens an order can plausibly route through. */
export class ArbitrumPoolReader implements PoolReader {
  private v3Addresses = new Map<string, string | null>();
  private stable = new Map<string, boolean>();
  constructor(private provider: ethers.providers.Provider) {}

  gasPrice() { return this.provider.getGasPrice(); }

  private async calls(list: Call[], block: number): Promise<(string | null)[]> {
    const out: (string | null)[] = [];
    for (let i = 0; i < list.length; i += 150) {
      const data = abi.encodeFunctionData('aggregate3', [list.slice(i, i + 150).map(c => ({ target: c.target, allowFailure: true, callData: c.data }))]);
      const raw = await this.provider.call({ to: MULTICALL3, data }, block);
      for (const r of abi.decodeFunctionResult('aggregate3', raw)[0]) out.push(r.success && r.returnData !== '0x' ? r.returnData : null);
    }
    return out;
  }

  async read(sell: string, buy: string, block: number): Promise<BlockPools> {
    sell = sell.toLowerCase(); buy = buy.toLowerCase();
    const set = new Set([sell, buy, ...HUBS]);
    const v2 = (getPoolIndex()?.pools || []).filter((p: any) => V2_DEXES.has(p.dex) && set.has(p.token0.toLowerCase()) && set.has(p.token1.toLowerCase())) as any[];

    // Which Camelot pools use the stable curve never changes, so ask once.
    const ask = v2.filter(p => p.dex === 'camelot' && !this.stable.has(p.address));
    (await this.calls(ask.map(p => ({ target: p.address, data: abi.encodeFunctionData('stableSwap') })), block)).forEach((r, i) => { if (r) this.stable.set(ask[i].address, !BigNumber.from(r).isZero()); });

    const tokens = [...set], pairs: [string, string][] = [];
    for (let i = 0; i < tokens.length; i++) for (let j = i + 1; j < tokens.length; j++) {
      // Hub-to-hub pools matter only when the order itself trades a hub, or as the middle of a longer route.
      if ([sell, buy].includes(tokens[i]) || [sell, buy].includes(tokens[j])) pairs.push([tokens[i], tokens[j]]);
    }
    const slots = pairs.flatMap(([a, b]) => V3.flatMap(d => d.fees.map(fee => ({ a, b, d, fee, key: `${d.name}:${a}:${b}:${fee}` }))));
    const unknown = slots.filter(s => !this.v3Addresses.has(s.key));
    (await this.calls(unknown.map(s => ({ target: s.d.factory, data: abi.encodeFunctionData('getPool', [s.a, s.b, s.fee]) })), block)).forEach((r, i) => {
      if (r) { const a = '0x' + r.slice(-40); this.v3Addresses.set(unknown[i].key, /^0x0+$/.test(a) ? null : a); }
    });
    const v3 = slots.filter(s => this.v3Addresses.get(s.key));

    const state = await this.calls([
      ...v2.flatMap(p => [{ target: p.address, data: abi.encodeFunctionData('getReserves') }, { target: p.address, data: abi.encodeFunctionData('token0') }]),
      ...v3.flatMap(s => { const t = this.v3Addresses.get(s.key) as string; return [{ target: t, data: abi.encodeFunctionData('slot0') }, { target: t, data: abi.encodeFunctionData('liquidity') }]; }),
    ], block);

    const res: BlockPools = { v2: {}, all: {}, v2Count: 0, v3Count: 0 };
    const add = (m: SnapshotMarket, isV2: boolean) => {
      for (const t of m.tokens) { (res.all[t] = res.all[t] || []).push(m); if (isV2) (res.v2[t] = res.v2[t] || []).push(m); }
      if (isV2) res.v2Count++; else res.v3Count++;
    };
    v2.forEach((p, i) => {
      const r = state[2 * i], t0 = state[2 * i + 1]; if (!r || !t0 || (p.dex === 'camelot' && this.stable.get(p.address) !== false)) return;
      const [a, b] = words(r, 2); if (a.isZero() || b.isZero()) return;
      const first = '0x' + t0.slice(-40).toLowerCase(), second = [p.token0, p.token1].map((t: string) => t.toLowerCase()).find(t => t !== first) as string;
      // Camelot returns each token's current fee with its reserves.
      const live = p.dex === 'camelot' && r.length >= 258 ? words(r, 4) : null, listed = Math.round(v2FeeBps(p) * 10);
      const feeFor = (tin: string) => 100000 - (live ? live[tin === first ? 2 : 3].toNumber() : listed);
      add(market(p.address, [first, second], p.dex, (tin, x) => { const [ri, ro] = tin === first ? [a, b] : [b, a], f = x.mul(feeFor(tin)); return f.mul(ro).div(ri.mul(100000).add(f)); }), true);
    });
    v3.forEach((s, i) => {
      const s0 = state[2 * (v2.length + i)], l = state[2 * (v2.length + i) + 1]; if (!s0 || !l) return;
      const sp = BigInt(words(s0, 1)[0].toString()), L = BigInt(BigNumber.from(l).toString()); if (sp === 0n || L === 0n) return;
      const [t0, t1] = s.a < s.b ? [s.a, s.b] : [s.b, s.a], Q = 1n << 96n;
      // In-range liquidity held constant while searching. verify() then asks the quoter for the exact output.
      const quote = (tin: string, x: BigNumber) => {
        const dx = BigInt(x.toString()) * BigInt(1000000 - s.fee) / 1000000n; if (dx === 0n) return BigNumber.from(0);
        if (tin === t0) { const n = L * Q * sp / (L * Q + dx * sp); return BigNumber.from((L * (sp - n) / Q).toString()); }
        const n = sp + dx * Q / L; return BigNumber.from((L * Q / sp - L * Q / n).toString());
      };
      add(market(this.v3Addresses.get(s.key) as string, [t0, t1], s.d.name, quote, { quoter: s.d.quoter, fee: s.fee }), false);
    });
    return res;
  }

  async verify(plan: RoutedPlan, block: number): Promise<BigNumber | null> {
    let amounts = plan.legs.map(l => l.input);
    for (let h = 0; h < Math.max(...plan.legs.map(l => l.path.length)); h++) {
      const next = amounts.slice(), ask: { i: number; call: Call }[] = [];
      for (let i = 0; i < plan.legs.length; i++) {
        const l = plan.legs[i], m = l.path[h] as SnapshotMarket; if (!m) continue;
        if (m.v3) ask.push({ i, call: { target: m.v3.quoter, data: abi.encodeFunctionData('quoteExactInputSingle', [{ tokenIn: l.tokens[h], tokenOut: l.tokens[h + 1], amountIn: amounts[i], fee: m.v3.fee, sqrtPriceLimitX96: 0 }]) } });
        else next[i] = await m.getTokensOut(l.tokens[h], l.tokens[h + 1], amounts[i]);
      }
      const got = await this.calls(ask.map(a => a.call), block);
      for (let k = 0; k < ask.length; k++) { const r = got[k]; if (!r) return null; next[ask[k].i] = words(r, 1)[0]; }
      amounts = next;
    }
    return amounts.reduce((a, b) => a.add(b), BigNumber.from(0));
  }
}

function market(address: string, tokens: string[], protocol: string, quote: (tokenIn: string, x: BigNumber) => BigNumber, v3?: { quoter: string; fee: number }): SnapshotMarket {
  return { marketAddress: address, tokens, protocol, v3, getTokensOut: async (i: string, _o: string, x: BigNumber) => quote(i.toLowerCase(), x) } as unknown as SnapshotMarket;
}
