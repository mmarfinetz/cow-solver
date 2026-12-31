import { BigNumber } from 'ethers';
import { EthMarket } from '../../EthMarket';

/** Balancer refuses to trade more than this share of the balance sold into. */
const MAX_IN_RATIO = 0.3;
/** Balancer rounds its power function against the trader by about 1e-14 of the balance. */
const ROUNDING = 2e-14;

/**
 * A Balancer weighted pool as an auction lists it, quoted from the balances,
 * weights and fee in the auction without asking the chain.
 *
 * out = balanceOut * (1 - (balanceIn / (balanceIn + in)) ^ (weightIn / weightOut))
 */
export class AuctionWeightedPool extends EthMarket {
  /** getTokensOut needs no RPC. */
  readonly quotesLocally = true;
  private readonly balances: number[];

  constructor(address: string, tokens: string[], reserves: BigNumber[], private readonly weights: number[], private readonly fee: number) {
    super(address, tokens, 'BalancerWeighted', tokens[0]);
    this.balances = reserves.map(r => parseFloat(r.toString()));
  }

  async getTokensOut(tokenIn: string, tokenOut: string, amountIn: BigNumber): Promise<BigNumber> {
    const at = (t: string) => this.tokens.findIndex(x => x.toLowerCase() === t.toLowerCase()), i = at(tokenIn), o = at(tokenOut), x = parseFloat(amountIn.toString());
    if (i < 0 || o < 0 || i === o || !(x > 0) || x > this.balances[i] * MAX_IN_RATIO) return BigNumber.from(0);
    const net = x * (1 - this.fee);
    // log1p and expm1 stay exact for trades that are tiny next to the pool.
    const share = -Math.expm1(this.weights[i] / this.weights[o] * Math.log1p(-net / (this.balances[i] + net)));
    const out = Math.floor(this.balances[o] * (share * (1 - 1e-12) - ROUNDING)) - 1;
    return out > 0 ? BigNumber.from(BigInt(out).toString()) : BigNumber.from(0);
  }
  async updateReserves(): Promise<void> { /* the next auction brings a new market */ }
  async getTradingFee(): Promise<BigNumber> { return BigNumber.from(Math.round(this.fee * 1e4)); }
}
