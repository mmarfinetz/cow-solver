import { BigNumber, ethers } from 'ethers';
import { EthMarket } from '../../EthMarket';
import { MarketsByToken } from '../../types';
import { getPoolIndex, v2FeeBps } from '../pools/PoolIndexLoader';
import { RoutedPlan } from '../routing/LocalSearchRouter';
import { Call, findPools, HUBS, marketFor, multicall, poolSlots, readSlots, readTicks, V3Market, V3PoolRef, worthReading } from '../pools/v3/V3PoolReader';

const V2_DEXES = new Set(['sushiswap', 'camelot', 'pancakeswapv2', 'traderjoev1', 'zyberswapv2']);
const abi = new ethers.utils.Interface([
  'function getReserves()', 'function stableSwap() view returns (bool)', 'function token0() view returns (address)',
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160, uint32, uint256)',
]);
const words = (hex: string, n: number) => Array.from({ length: n }, (_, i) => BigNumber.from('0x' + hex.slice(2 + 64 * i, 66 + 64 * i)));

export interface BlockPools { v2: MarketsByToken; all: MarketsByToken; v2Count: number; v3Count: number }
export interface PoolReader {
  read(sell: string, buy: string, block: number): Promise<BlockPools>;
  /** Exact output of a plan at a block, from the V3 quoter contracts where a leg uses them. */
  verify(plan: RoutedPlan, block: number): Promise<BigNumber | null>;
  gasPrice(): Promise<BigNumber>;
}

/** Reads pool state at one past block for the tokens an order can plausibly route through. */
export class ArbitrumPoolReader implements PoolReader {
  private v3Pools = new Map<string, V3PoolRef | null>();
  private stable = new Map<string, boolean>();
  constructor(private provider: ethers.providers.Provider) {}

  gasPrice() { return this.provider.getGasPrice(); }

  private calls(list: Call[], block: number) { return multicall(this.provider, list, block); }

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
    const slots = poolSlots(pairs), unknown = slots.filter(s => !this.v3Pools.has(s.key));
    (await findPools(this.provider, unknown, block)).forEach((p, i) => { if (p !== undefined) this.v3Pools.set(unknown[i].key, p); });
    const known = slots.map(s => this.v3Pools.get(s.key)).filter((p): p is V3PoolRef => !!p);
    const heads = await readSlots(this.provider, known, block), pick = worthReading(known, heads), v3 = pick.map(i => known[i]);
    const ticked = await readTicks(this.provider, v3, pick.map(i => heads[i]!), block);

    const state = await this.calls(v2.flatMap(p => [{ target: p.address, data: abi.encodeFunctionData('getReserves') }, { target: p.address, data: abi.encodeFunctionData('token0') }]), block);

    const res: BlockPools = { v2: {}, all: {}, v2Count: 0, v3Count: 0 };
    const add = (m: EthMarket, isV2: boolean) => {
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
    v3.forEach((p, i) => { const t = ticked[i]; if (t) add(marketFor(p, t), false); });
    return res;
  }

  async verify(plan: RoutedPlan, block: number): Promise<BigNumber | null> {
    let amounts = plan.legs.map(l => l.input);
    for (let h = 0; h < Math.max(...plan.legs.map(l => l.path.length)); h++) {
      const next = amounts.slice(), ask: { i: number; call: Call }[] = [];
      for (let i = 0; i < plan.legs.length; i++) {
        const l = plan.legs[i], m = l.path[h]; if (!m) continue;
        if (m instanceof V3Market && m.quoter) ask.push({ i, call: { target: m.quoter, data: abi.encodeFunctionData('quoteExactInputSingle', [{ tokenIn: l.tokens[h], tokenOut: l.tokens[h + 1], amountIn: amounts[i], fee: m.fee, sqrtPriceLimitX96: 0 }]) } });
        else next[i] = await m.getTokensOut(l.tokens[h], l.tokens[h + 1], amounts[i]);
      }
      const got = await this.calls(ask.map(a => a.call), block);
      for (let k = 0; k < ask.length; k++) { const r = got[k]; if (!r) return null; next[ask[k].i] = words(r, 1)[0]; }
      amounts = next;
    }
    return amounts.reduce((a, b) => a.add(b), BigNumber.from(0));
  }
}

function market(address: string, tokens: string[], protocol: string, quote: (tokenIn: string, x: BigNumber) => BigNumber): EthMarket {
  return { marketAddress: address, tokens, protocol, getTokensOut: async (i: string, _o: string, x: BigNumber) => quote(i.toLowerCase(), x) } as unknown as EthMarket;
}
