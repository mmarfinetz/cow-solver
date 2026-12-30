import { BigNumber, ethers } from 'ethers';

export const GET_RESERVES_CALL = ethers.utils.id('getReserves()').slice(0, 10);
export const STABLE_SWAP_CALL = ethers.utils.id('stableSwap()').slice(0, 10);

export interface CamelotState {
  reserves: [BigNumber, BigNumber];
  /** Fee for selling token0 and for selling token1, out of 100000. */
  fees: [number, number];
}

const words = (data: string) => (data.length - 2) / 64;

/** Camelot's getReserves() returns four words, its reserves and fees. Every other V2 pair returns three. */
export const isCamelotReserves = (getReserves: string): boolean => words(getReserves) === 4;

/**
 * Camelot V2 has two kinds of pool. Most follow x*y=k, but "stable" ones follow
 * x³y+y³x=k, which the constant-product formula can overquote by more than double.
 * Returns the state of a constant-product pool, and null for a stable pool or one
 * that did not say which kind it is.
 */
export function camelotState(getReserves: string, stableSwap: string): CamelotState | null {
  if (!isCamelotReserves(getReserves) || words(stableSwap) !== 1 || !BigNumber.from(stableSwap).isZero()) return null;
  const [reserve0, reserve1, fee0, fee1] = ethers.utils.defaultAbiCoder.decode(['uint112', 'uint112', 'uint16', 'uint16'], getReserves);
  return { reserves: [reserve0, reserve1], fees: [fee0, fee1] };
}
