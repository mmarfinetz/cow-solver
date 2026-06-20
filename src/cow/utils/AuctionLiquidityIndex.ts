import { CoWAuction, CoWLiquidity } from '../types';

/**
 * In-memory index for auction-provided liquidity.
 *
 * Structure:
 *   tokenIn (lowercase) -> tokenOut (lowercase) -> [indices into auction.liquidity]
 *
 * This lets you do O(1) lookups per order:
 *   const indices = getLiquidityForPair(index, sellToken, buyToken);
 *   const pools = indices.map(i => auction.liquidity[i]);
 *
 * No RPC calls, no promises, minimal memory.
 */
export interface CoWLiquidityIndex {
  [tokenIn: string]: {
    [tokenOut: string]: number[];
  };
}

/**
 * Build an in-memory index from auction.liquidity.
 *
 * - Uses only the data embedded in the auction.
 * - Stores integer indices into auction.liquidity to avoid duplicating pool objects.
 * - Handles both array and object formats for pool.tokens.
 * - Indexes all directed token pairs within a pool (tokenA -> tokenB and tokenB -> tokenA).
 */
export function buildLiquidityIndex(auction: CoWAuction): CoWLiquidityIndex {
  const index: CoWLiquidityIndex = Object.create(null);
  const pools: CoWLiquidity[] = Array.isArray(auction.liquidity) ? auction.liquidity : [];

  for (let i = 0; i < pools.length; i++) {
    const pool = pools[i];
    if (!pool || !pool.tokens) continue;

    // Handle both array and object formats for tokens
    const tokensArray: string[] = Array.isArray(pool.tokens)
      ? pool.tokens
      : Object.keys(pool.tokens);

    if (tokensArray.length < 2) continue;

    // Normalize to lowercase and deduplicate within the pool
    const normalizedTokens = Array.from(
      new Set(tokensArray.map((t) => t.toLowerCase()))
    );

    if (normalizedTokens.length < 2) continue;

    // For N tokens in a pool, index all ordered pairs tokenA -> tokenB
    for (let a = 0; a < normalizedTokens.length; a++) {
      const tokenIn = normalizedTokens[a];
      let byTokenOut = index[tokenIn];
      if (!byTokenOut) {
        byTokenOut = index[tokenIn] = Object.create(null);
      }

      for (let b = 0; b < normalizedTokens.length; b++) {
        if (a === b) continue;
        const tokenOut = normalizedTokens[b];

        let list = byTokenOut[tokenOut];
        if (!list) {
          list = byTokenOut[tokenOut] = [];
        }

        list.push(i);
      }
    }
  }

  return index;
}

/**
 * Get liquidity source indices for a given token pair.
 *
 * @param index   Pre-built CoWLiquidityIndex
 * @param tokenIn  Sell token address (any casing)
 * @param tokenOut Buy token address (any casing)
 * @returns Array of indices into auction.liquidity (may be empty)
 */
export function getLiquidityForPair(
  index: CoWLiquidityIndex,
  tokenIn: string,
  tokenOut: string
): number[] {
  const from = tokenIn.toLowerCase();
  const to = tokenOut.toLowerCase();

  const byTokenOut = index[from];
  if (!byTokenOut) return [];

  const list = byTokenOut[to];
  return list ? list : [];
}

