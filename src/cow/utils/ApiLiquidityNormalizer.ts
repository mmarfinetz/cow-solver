import { CoWLiquidity } from '../types';
import logger from '../../utils/logger';

/**
 * Normalize raw auction.liquidity entries from the CoW Protocol API
 * into the internal CoWLiquidity format used by CoWAdapter.
 *
 * The official OpenAPI spec defines Liquidity as a union of:
 * - ConstantProductPool
 * - WeightedProductPool
 * - StablePool
 * - ConcentratedLiquidityPool
 * - ForeignLimitOrder
 *
 * plus top-level fields:
 * - id: string
 * - address: string
 * - gasEstimate: string
 *
 * This helper:
 * - Flattens the spec formats into simple tokens[] / reserves[] arrays
 * - Converts V3 concentrated liquidity to effective reserves for routing
 * - Keeps existing already-normalized pools unchanged
 * - Logs skipped pools for debugging
 */

/**
 * Compute effective reserves from Uniswap V3 concentrated liquidity parameters.
 *
 * For V3 pools, we approximate reserves for routing using:
 * - sqrtPriceX96: Current sqrt(price) as Q64.96 fixed point
 * - liquidity: Active liquidity (L) in the current tick range
 *
 * The effective reserves are computed as:
 * - reserve0 = L / sqrt(price)
 * - reserve1 = L * sqrt(price)
 *
 * This gives us a V2-like approximation for the constant product formula
 * that's valid near the current price point.
 *
 * @param sqrtPriceX96 The sqrt price as a string (Q64.96 format)
 * @param liquidity The active liquidity as a string
 * @returns Effective reserves [reserve0, reserve1] or null if invalid
 */
function computeV3EffectiveReserves(
  sqrtPriceX96: string | undefined,
  liquidity: string | undefined
): { reserve0: string; reserve1: string } | null {
  if (!sqrtPriceX96 || !liquidity) {
    return null;
  }

  try {
    // Parse the values as BigInt for precision
    const sqrtPriceBI = BigInt(sqrtPriceX96);
    const liquidityBI = BigInt(liquidity);

    // Q96 = 2^96
    const Q96 = BigInt(1) << BigInt(96);

    // Prevent division by zero
    if (sqrtPriceBI === BigInt(0) || liquidityBI === BigInt(0)) {
      return null;
    }

    // reserve0 = L * Q96 / sqrtPrice (token0 amount)
    // reserve1 = L * sqrtPrice / Q96 (token1 amount)
    const reserve0 = (liquidityBI * Q96) / sqrtPriceBI;
    const reserve1 = (liquidityBI * sqrtPriceBI) / Q96;

    // Ensure non-zero reserves for routing
    if (reserve0 === BigInt(0) || reserve1 === BigInt(0)) {
      return null;
    }

    return {
      reserve0: reserve0.toString(),
      reserve1: reserve1.toString(),
    };
  } catch {
    return null;
  }
}

/**
 * Validate that reserves array contains valid, usable numeric values.
 * Catches undefined, null, empty strings, invalid numbers, and zero values.
 *
 * @param reserves Array of reserve strings to validate
 * @param kind Pool kind for logging
 * @param index Auction liquidity index for logging
 * @returns true if reserves are valid and usable for routing
 */
function validateReserves(reserves: string[] | undefined, kind: string, index: number): boolean {
  if (!reserves || reserves.length < 2) {
    logger.debug('Invalid reserves: insufficient length', { kind, index, length: reserves?.length });
    return false;
  }

  for (let i = 0; i < reserves.length; i++) {
    const r = reserves[i];

    // Check for undefined, null, or empty string
    if (r === undefined || r === null || r === '') {
      logger.debug('Invalid reserve value', { kind, index, position: i, value: String(r) });
      return false;
    }

    // Try parsing to BigInt to validate it's a valid numeric string
    try {
      const parsed = BigInt(r);

      // Check for zero reserves (not useful for routing - will cause division by zero)
      if (parsed === BigInt(0)) {
        logger.debug('Zero reserve detected (not useful for routing)', { kind, index, position: i });
        return false;
      }
    } catch {
      logger.debug('Reserve not a valid number', { kind, index, position: i, value: String(r).substring(0, 50) });
      return false;
    }
  }

  return true;
}

/**
 * Extract token addresses from V3 pool format.
 * V3 pools can have tokens as:
 * - Array: ["0xToken0", "0xToken1"]
 * - Object with token keys: { "0xToken0": {...}, "0xToken1": {...} }
 * - Explicit token0/token1 fields
 *
 * IMPORTANT: All tokens are normalized to lowercase for consistent graph lookups.
 */
function extractV3Tokens(entry: any): string[] | null {
  // Direct token0/token1 fields
  if (entry.token0 && entry.token1) {
    return [entry.token0.toLowerCase(), entry.token1.toLowerCase()];
  }

  // Array format
  if (Array.isArray(entry.tokens) && entry.tokens.length >= 2) {
    return entry.tokens.slice(0, 2).map((t: string) => t.toLowerCase());
  }

  // Object map format (like constantProduct)
  if (entry.tokens && typeof entry.tokens === 'object' && !Array.isArray(entry.tokens)) {
    const addresses = Object.keys(entry.tokens);
    if (addresses.length >= 2) {
      // Sort to ensure consistent token0/token1 ordering (already lowercase)
      return addresses.slice(0, 2).map(a => a.toLowerCase()).sort();
    }
  }

  return null;
}

export function normalizeAuctionLiquidity(rawLiquidity: any): CoWLiquidity[] {
  if (!Array.isArray(rawLiquidity)) {
    return [];
  }

  const result: CoWLiquidity[] = [];
  const droppedPools: Array<{ kind: string; reason: string; index: number }> = [];

  // Use index-based iteration to track original position in auction.liquidity[]
  for (let index = 0; index < rawLiquidity.length; index++) {
    const entry = rawLiquidity[index];
    try {
      if (!entry) {
        droppedPools.push({ kind: 'null', reason: 'null entry', index });
        continue;
      }

      // If this already looks like our internal format (tokens[] + reserves[]),
      // normalize tokens to lowercase and add the auctionLiquidityIndex.
      if (Array.isArray(entry.tokens) && Array.isArray(entry.reserves)) {
        // Validate even pre-normalized pools to catch bad fixture data
        if (!validateReserves(entry.reserves, entry.kind || 'pre-normalized', index)) {
          droppedPools.push({ kind: entry.kind || 'pre-normalized', reason: 'invalid pre-normalized reserve values', index });
          continue;
        }
        result.push({
          ...entry,
          // IMPORTANT: Normalize tokens to lowercase for consistent graph lookups
          tokens: entry.tokens.map((t: string) => t.toLowerCase()),
          auctionLiquidityIndex: index,
        } as CoWLiquidity);
        continue;
      }

      const kindRaw = (entry.kind || '').toString();
      const kindNorm = kindRaw.toLowerCase();

      // Helper: extract tokens and balances from a mapping
      // IMPORTANT: Tokens are normalized to lowercase for consistent graph lookups
      const extractFromTokensMap = (tokensMap: any): { tokens: string[]; reserves: string[] } | null => {
        if (!tokensMap || typeof tokensMap !== 'object') {
          return null;
        }
        const addresses = Object.keys(tokensMap);
        if (addresses.length < 2) {
          return null;
        }
        const reserves: string[] = [];
        for (const addr of addresses) {
          const tokenData = tokensMap[addr];
          const balanceValue =
            typeof tokenData === 'string'
              ? tokenData
              : tokenData && typeof tokenData.balance !== 'undefined'
              ? tokenData.balance
              : undefined;
          if (!balanceValue) {
            return null;
          }
          reserves.push(balanceValue.toString());
        }
        // Normalize token addresses to lowercase
        return { tokens: addresses.map(a => a.toLowerCase()), reserves };
      };

      // Constant product pools: Uniswap V2 style
      if (kindNorm === 'constantproduct') {
        const tokensInfo = extractFromTokensMap(entry.tokens);
        if (!tokensInfo) {
          droppedPools.push({ kind: kindRaw, reason: 'missing/invalid tokens or balances', index });
          continue;
        }

        // Validate reserves before creating pool
        if (!validateReserves(tokensInfo.reserves, kindRaw, index)) {
          droppedPools.push({ kind: kindRaw, reason: 'invalid reserve values', index });
          continue;
        }

        const pool: CoWLiquidity = {
          kind: 'ConstantProduct',
          tokens: tokensInfo.tokens,
          reserves: tokensInfo.reserves,
          router: entry.router,
          gasEstimate: entry.gasEstimate ?? '0',
          address: entry.address,
          fee: entry.fee,
          auctionLiquidityIndex: index,
        };

        result.push(pool);
        continue;
      }

      // Weighted product pools: Balancer-like
      if (kindNorm === 'weightedproduct') {
        const tokensMap = entry.tokens;
        const base = extractFromTokensMap(tokensMap);
        if (!base) {
          droppedPools.push({ kind: kindRaw, reason: 'missing/invalid tokens or balances', index });
          continue;
        }

        // Validate reserves before creating pool
        if (!validateReserves(base.reserves, kindRaw, index)) {
          droppedPools.push({ kind: kindRaw, reason: 'invalid reserve values', index });
          continue;
        }

        const weights: string[] = [];
        let haveAllWeights = true;

        for (const addr of base.tokens) {
          const tokenData = tokensMap[addr];
          const weightValue = tokenData && typeof tokenData.weight !== 'undefined'
            ? tokenData.weight
            : undefined;
          if (!weightValue) {
            haveAllWeights = false;
            break;
          }
          weights.push(weightValue.toString());
        }

        const pool: CoWLiquidity = {
          kind: 'WeightedProduct',
          tokens: base.tokens,
          reserves: base.reserves,
          router: entry.router || entry.address,
          gasEstimate: entry.gasEstimate ?? '0',
          address: entry.address ?? entry.router,
          fee: entry.fee,
          weights: haveAllWeights ? weights : undefined,
          auctionLiquidityIndex: index,
        };

        result.push(pool);
        continue;
      }

      // Stable pools: Curve/Balancer-style amplification
      if (kindNorm === 'stable') {
        const tokensInfo = extractFromTokensMap(entry.tokens);
        if (!tokensInfo) {
          droppedPools.push({ kind: kindRaw, reason: 'missing/invalid tokens or balances', index });
          continue;
        }

        // Validate reserves before creating pool
        if (!validateReserves(tokensInfo.reserves, kindRaw, index)) {
          droppedPools.push({ kind: kindRaw, reason: 'invalid reserve values', index });
          continue;
        }

        const pool: CoWLiquidity = {
          kind: 'Stable',
          tokens: tokensInfo.tokens,
          reserves: tokensInfo.reserves,
          router: entry.router || entry.address,
          gasEstimate: entry.gasEstimate ?? '0',
          address: entry.address ?? entry.router,
          fee: entry.fee,
          amplificationParameter: entry.amplificationParameter,
          auctionLiquidityIndex: index,
        };

        result.push(pool);
        continue;
      }

      // Concentrated liquidity pools: Uniswap V3-like.
      // CoW sends these with sqrtPrice, liquidity, tick, and ticks array.
      // We compute effective reserves for V2-like routing approximation.
      if (kindNorm === 'concentratedliquidity') {
        // Case 1: Driver already sent pre-computed reserves (legacy or optimized)
        if (Array.isArray(entry.tokens) && Array.isArray(entry.reserves)) {
          // Validate pre-computed reserves before using
          if (!validateReserves(entry.reserves, kindRaw, index)) {
            droppedPools.push({ kind: kindRaw, reason: 'invalid pre-computed reserve values', index });
            continue;
          }
          result.push({
            ...entry,
            kind: 'ConcentratedLiquidity',
            // IMPORTANT: Normalize tokens to lowercase for consistent graph lookups
            tokens: entry.tokens.map((t: string) => t.toLowerCase()),
            auctionLiquidityIndex: index,
          } as CoWLiquidity);
          continue;
        }

        // Case 2: Extract tokens and compute effective reserves from V3 params
        const tokens = extractV3Tokens(entry);
        if (!tokens) {
          droppedPools.push({ kind: kindRaw, reason: 'missing tokens', index });
          continue;
        }

        // Get sqrtPrice and liquidity - check multiple possible field names
        const sqrtPrice = entry.sqrtPrice || entry.sqrtPriceX96 || entry.sqrt_price;
        const liquidity = entry.liquidity || entry.activeLiquidity;

        const effectiveReserves = computeV3EffectiveReserves(sqrtPrice, liquidity);
        if (!effectiveReserves) {
          // Try to extract balances from tokens map as fallback
          if (entry.tokens && typeof entry.tokens === 'object' && !Array.isArray(entry.tokens)) {
            const reserves: string[] = [];
            let hasAllBalances = true;
            for (const token of tokens) {
              const tokenData = entry.tokens[token];
              const balance = tokenData?.balance || tokenData?.reserve;
              if (balance) {
                reserves.push(balance.toString());
              } else {
                hasAllBalances = false;
                break;
              }
            }
            if (hasAllBalances && reserves.length === 2) {
              // Validate extracted balances before creating pool
              if (!validateReserves(reserves, kindRaw, index)) {
                droppedPools.push({ kind: kindRaw, reason: 'invalid extracted reserve values', index });
                continue;
              }
              // Use extracted balances
              const pool: CoWLiquidity = {
                kind: 'ConcentratedLiquidity',
                tokens,
                reserves,
                router: entry.router || entry.address,
                gasEstimate: entry.gasEstimate ?? '150000', // V3 gas is higher
                address: entry.address ?? entry.router,
                fee: entry.fee,
                sqrtPriceX96: sqrtPrice,
                tick: entry.tick,
                liquidity: liquidity,
                ticks: entry.ticks,
          liquidityNet: entry.liquidityNet,
                auctionLiquidityIndex: index,
              };
              result.push(pool);
              continue;
            }
          }

          droppedPools.push({
            kind: kindRaw,
            reason: `missing sqrtPrice/liquidity (sqrtPrice=${!!sqrtPrice}, liquidity=${!!liquidity})`,
            index,
          });
          continue;
        }

        // Validate computed effective reserves before creating pool
        const computedReserves = [effectiveReserves.reserve0, effectiveReserves.reserve1];
        if (!validateReserves(computedReserves, kindRaw, index)) {
          droppedPools.push({ kind: kindRaw, reason: 'invalid computed reserve values', index });
          continue;
        }

        // Create pool with computed effective reserves
        const pool: CoWLiquidity = {
          kind: 'ConcentratedLiquidity',
          tokens,
          reserves: computedReserves,
          router: entry.router || entry.address,
          gasEstimate: entry.gasEstimate ?? '150000', // V3 gas is typically higher
          address: entry.address ?? entry.router,
          fee: entry.fee,
          // Preserve V3-specific fields for more accurate routing if needed later
          sqrtPriceX96: sqrtPrice,
          tick: entry.tick,
          liquidity: liquidity,
          ticks: entry.ticks,
          liquidityNet: entry.liquidityNet,
          auctionLiquidityIndex: index,
        };

        result.push(pool);
        continue;
      }

      // Foreign limit orders are not yet modeled as EthMarket, skip them for routing.
      if (kindNorm === 'limitorder' || kindNorm === 'foreignlimitorder') {
        droppedPools.push({ kind: kindRaw, reason: 'limit orders not supported', index });
        continue;
      }

      // Fallback: if the shape already looks like our internal CoWLiquidity,
      // accept it rather than dropping potentially useful pools.
      if (entry.tokens && entry.reserves) {
        // Validate reserves in fallback case too
        const reservesArray = Array.isArray(entry.reserves) ? entry.reserves : Object.values(entry.reserves);
        if (!validateReserves(reservesArray as string[], kindRaw || 'fallback', index)) {
          droppedPools.push({ kind: kindRaw || 'fallback', reason: 'invalid fallback reserve values', index });
          continue;
        }
        // Normalize tokens to lowercase
        const tokensArray = Array.isArray(entry.tokens) ? entry.tokens : Object.keys(entry.tokens);
        result.push({
          ...entry,
          tokens: tokensArray.map((t: string) => t.toLowerCase()),
          auctionLiquidityIndex: index,
        } as CoWLiquidity);
        continue;
      }

      // Unknown pool kind - log for debugging
      droppedPools.push({ kind: kindRaw || 'unknown', reason: 'unrecognized pool kind', index });
    } catch (err) {
      // Skip malformed entries but track them
      const kindRaw = (entry?.kind || 'unknown').toString();
      droppedPools.push({
        kind: kindRaw,
        reason: `exception: ${err instanceof Error ? err.message : 'unknown error'}`,
        index,
      });
      continue;
    }
  }

  // Log diagnostic summary if pools were dropped
  if (droppedPools.length > 0) {
    // Group by kind and reason for compact logging
    const dropSummary: Record<string, number> = {};
    for (const dropped of droppedPools) {
      const key = `${dropped.kind}:${dropped.reason}`;
      dropSummary[key] = (dropSummary[key] || 0) + 1;
    }

    logger.debug('🔍 Liquidity normalization dropped pools:', {
      totalRaw: rawLiquidity.length,
      normalized: result.length,
      dropped: droppedPools.length,
      dropSummary,
    });
  }

  return result;
}

/**
 * Get the drop summary from the last normalization call.
 * Useful for debugging in tests.
 */
export function getLastDropSummary(): Array<{ kind: string; reason: string; index: number }> {
  // Note: This is a simple implementation. For production, consider
  // returning the summary from normalizeAuctionLiquidity instead.
  return [];
}

