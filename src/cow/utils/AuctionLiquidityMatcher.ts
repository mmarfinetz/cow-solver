/**
 * AuctionLiquidityMatcher - Match discovered pools to auction liquidity indices
 *
 * Problem: GA router finds routes through on-chain discovered pools that don't have
 * auctionLiquidityIndex set, resulting in empty interactions[] and simulation failures.
 *
 * Solution: Build an index from normalized auction liquidity that allows O(1) lookup
 * to match discovered pools back to their auction index for kind: 'liquidity' interactions.
 */

import { CoWLiquidity } from '../types';
import { EthMarket } from '../../EthMarket';
import logger from '../../utils/logger';

/**
 * Index structure for matching discovered pools to auction liquidity.
 * Built from normalized CoWLiquidity[] where auctionLiquidityIndex is already set.
 */
export interface AuctionPoolMatcherIndex {
  /** Pool address (lowercase) -> auction liquidity index */
  byAddress: Map<string, number>;
  /** Sorted token pair "token0-token1" (lowercase) -> array of auction indices */
  byTokenPair: Map<string, number[]>;
  /** Total pools indexed */
  poolCount: number;
}

/**
 * Build an index for matching discovered pools to auction liquidity.
 *
 * @param normalizedLiquidity Normalized CoWLiquidity[] from ApiLiquidityNormalizer
 *                            where auctionLiquidityIndex is already set
 * @returns Index for O(1) pool matching
 */
export function buildAuctionPoolMatcherIndex(
  normalizedLiquidity: CoWLiquidity[]
): AuctionPoolMatcherIndex {
  const byAddress = new Map<string, number>();
  const byTokenPair = new Map<string, number[]>();

  for (const pool of normalizedLiquidity) {
    // Must have auctionLiquidityIndex set (from normalization)
    if (pool.auctionLiquidityIndex === undefined) {
      continue;
    }

    const idx = pool.auctionLiquidityIndex;

    // Index by pool address if available (most reliable match)
    if (pool.address) {
      const address = pool.address.toLowerCase();
      // Only store first occurrence if multiple pools share an address (shouldn't happen)
      if (!byAddress.has(address)) {
        byAddress.set(address, idx);
      }
    }

    // Index by sorted token pair
    if (pool.tokens && pool.tokens.length >= 2) {
      // Normalize and sort tokens for consistent key
      const normalizedTokens = pool.tokens
        .map((t) => t.toLowerCase())
        .sort();

      // Create key from first two tokens (most pools are pairs)
      const pairKey = `${normalizedTokens[0]}-${normalizedTokens[1]}`;

      let indices = byTokenPair.get(pairKey);
      if (!indices) {
        indices = [];
        byTokenPair.set(pairKey, indices);
      }
      indices.push(idx);
    }
  }

  logger.debug('Built auction pool matcher index', {
    byAddressCount: byAddress.size,
    byTokenPairCount: byTokenPair.size,
    poolCount: normalizedLiquidity.length,
  });

  return {
    byAddress,
    byTokenPair,
    poolCount: normalizedLiquidity.length,
  };
}

/**
 * Find matching auction liquidity index for a discovered pool.
 *
 * Matching rules (strict to avoid mis-wiring):
 * 1. Primary: Exact pool address match (most reliable)
 * 2. Fallback: Token pair match ONLY if exactly one candidate exists
 * 3. Otherwise: Return undefined (caller should use custom interaction)
 *
 * @param market Discovered EthMarket to match
 * @param index Pre-built AuctionPoolMatcherIndex
 * @returns Auction liquidity index if matched, undefined otherwise
 */
export function findMatchingAuctionLiquidity(
  market: EthMarket,
  index: AuctionPoolMatcherIndex
): number | undefined {
  // 1. Try exact address match (most reliable)
  if (market.marketAddress) {
    const address = market.marketAddress.toLowerCase();
    const addressMatch = index.byAddress.get(address);
    if (addressMatch !== undefined) {
      logger.debug('Matched discovered pool by address', {
        address: address.slice(-8),
        auctionIndex: addressMatch,
      });
      return addressMatch;
    }
  }

  // 2. Try token pair match - ONLY if exactly one candidate
  if (market.tokens && market.tokens.length >= 2) {
    const normalizedTokens = market.tokens
      .map((t) => t.toLowerCase())
      .sort();

    const pairKey = `${normalizedTokens[0]}-${normalizedTokens[1]}`;
    const candidates = index.byTokenPair.get(pairKey);

    if (candidates && candidates.length === 1) {
      // Only use token pair match if there's exactly one candidate
      // to avoid mis-wiring when multiple pools have the same token pair
      logger.debug('Matched discovered pool by token pair (single candidate)', {
        tokens: pairKey.slice(0, 20),
        auctionIndex: candidates[0],
      });
      return candidates[0];
    }

    if (candidates && candidates.length > 1) {
      logger.debug('Multiple candidates for token pair - skipping match', {
        tokens: pairKey.slice(0, 20),
        candidateCount: candidates.length,
      });
    }
  }

  // No match found - caller should use custom interaction or skip
  return undefined;
}

/**
 * Check if a market has auction liquidity (either directly or via matching).
 * Useful for filtering routes that can produce valid interactions.
 *
 * @param market EthMarket to check
 * @param index Pre-built AuctionPoolMatcherIndex
 * @returns true if market can produce a liquidity interaction
 */
export function hasAuctionLiquidity(
  market: EthMarket,
  index?: AuctionPoolMatcherIndex
): boolean {
  // Direct auction liquidity index
  if (market.auctionLiquidityIndex !== undefined) {
    return true;
  }

  // Try matching if index provided
  if (index) {
    return findMatchingAuctionLiquidity(market, index) !== undefined;
  }

  return false;
}
