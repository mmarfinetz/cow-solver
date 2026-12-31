import { BigNumber } from 'ethers';

const GAS_PER_ORDER = 150000; // one swap

interface Trade { sellToken: string; buyToken: string; sellAmount: BigNumber | string; buyAmount: BigNumber | string }

/**
 * Orders whose limit is easiest to meet first. An auction holds far more orders than there is time to
 * route, and most ask for more than the market pays, the largest ones included.
 *
 * Ranks by the share of the sold value left over at the auction's reference prices, after gas for one
 * swap. Gas keeps out orders too small to be worth settling. An order with an unpriced token counts as
 * priced at the market, and equal orders keep the order they came in, which is CoW's own ranking.
 */
export function easiestFirst<T extends Trade>(orders: T[], price: (token: string) => BigNumber | string | null | undefined, gasPrice: BigNumber | string): T[] {
  const gas = (Number(gasPrice) || 0) * GAS_PER_ORDER;
  const spare = (o: T): number => {
    const sold = Number(o.sellAmount) * Number(price(o.sellToken) || 0) / 1e18, asked = Number(o.buyAmount) * Number(price(o.buyToken) || 0) / 1e18;
    return sold > 0 && asked > 0 ? (sold - asked - gas) / sold : 0;
  };
  return orders.map(o => ({ o, x: spare(o) })).sort((a, b) => b.x - a.x).map(e => e.o);
}
