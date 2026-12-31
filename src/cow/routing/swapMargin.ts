import { BigNumber } from 'ethers';
import { EthMarket } from '../../EthMarket';

const DEFAULT_BPS = 10;

/**
 * Basis points held back on each swap we send to a DEX router ourselves. Prices
 * move between quoting and settling, and a swap that pays less than promised
 * reverts the settlement or leaves the solver short.
 */
export function swapMarginBps(): number {
  const set = process.env.COW_SWAP_MARGIN_BPS, bps = set ? Number(set) : DEFAULT_BPS;
  return Number.isFinite(bps) && bps >= 0 && bps < 1000 ? bps : DEFAULT_BPS;
}

/** The part of a quote to promise. The driver settles pools from the auction's own list for the exact amount, so those keep all of it. */
export function promised(market: EthMarket, quoted: BigNumber, marginBps: number): BigNumber {
  return marginBps > 0 && market.auctionLiquidityIndex === undefined ? quoted.mul(1_000_000 - Math.round(marginBps * 100)).div(1_000_000) : quoted;
}
