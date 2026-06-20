import { BigNumber } from 'ethers';
import logger from '../../utils/logger';
import { CoWAuction, CoWTokenInfo } from '../types';

/**
 * Parsed token metadata with BigNumber values
 */
export interface ParsedTokenMetadata {
  address: string;
  decimals: number;
  alias?: string;
  symbol?: string;
  /** WETH-normalized reference price for scoring */
  referencePrice?: BigNumber;
  /** Internal settlement buffer balance - for CIP-2 internalization */
  availableBalance?: BigNumber;
  /** Whether token can be internalized (CIP-2) */
  trusted: boolean;
}

/**
 * TokenMetadataExtractor - Extracts and parses token metadata from CoW auctions
 *
 * CoW Protocol provides rich token metadata in the `tokens` field:
 * - referencePrice: WETH-normalized price for scoring solutions
 * - availableBalance: Internal buffer balance for CIP-2 internalization
 * - trusted: Whether token can be internalized
 *
 * This metadata enables:
 * 1. More accurate solution scoring (using referencePrice)
 * 2. CIP-2 internalization (using availableBalance + trusted)
 * 3. Better gas optimization (internalizing trusted tokens saves gas)
 */
export class TokenMetadataExtractor {
  /**
   * Extract all token metadata from an auction
   * @returns Map of lowercase address -> metadata
   */
  static extract(auction: CoWAuction): Map<string, ParsedTokenMetadata> {
    const result = new Map<string, ParsedTokenMetadata>();

    // Handle missing or invalid tokens field
    if (!auction.tokens || typeof auction.tokens !== 'object') {
      logger.debug(`Auction ${auction.id}: No tokens metadata provided`);
      return result;
    }

    for (const [addr, info] of Object.entries(auction.tokens)) {
      try {
        const parsed = this.parseTokenInfo(addr, info);
        result.set(addr.toLowerCase(), parsed);
      } catch (err) {
        const error = err as Error;
        logger.warn(`Failed to parse token metadata for ${addr}: ${error.message}`);
      }
    }

    logger.debug(`Extracted metadata for ${result.size} tokens from auction ${auction.id}`);
    return result;
  }

  /**
   * Parse a single token's info
   */
  private static parseTokenInfo(address: string, info: CoWTokenInfo): ParsedTokenMetadata {
    const parsed: ParsedTokenMetadata = {
      address,
      decimals: info.decimals ?? 18, // Default to 18 decimals
      alias: info.alias,
      symbol: info.symbol,
      trusted: info.trusted ?? false,
    };

    // Parse reference price (try multiple field names CoW might use)
    const priceStr = info.referencePrice || info.externalPrice;
    if (priceStr) {
      try {
        parsed.referencePrice = BigNumber.from(priceStr);
      } catch {
        logger.debug(`Invalid referencePrice for ${address}: ${priceStr}`);
      }
    }

    // Parse available balance
    if (info.availableBalance) {
      try {
        parsed.availableBalance = BigNumber.from(info.availableBalance);
      } catch {
        logger.debug(`Invalid availableBalance for ${address}: ${info.availableBalance}`);
      }
    }

    return parsed;
  }

  /**
   * Get WETH-normalized price for a token
   * @returns Price as BigNumber, or undefined if not available
   */
  static getEthPrice(
    metadata: Map<string, ParsedTokenMetadata>,
    tokenAddress: string
  ): BigNumber | undefined {
    const token = metadata.get(tokenAddress.toLowerCase());
    return token?.referencePrice;
  }

  /**
   * Check if a token amount can be internalized (CIP-2)
   *
   * Internalization means using the settlement contract's internal buffer
   * instead of hitting an AMM, saving significant gas.
   *
   * Requirements:
   * 1. Token must be "trusted"
   * 2. Available balance must be >= requested amount
   */
  static canInternalize(
    metadata: Map<string, ParsedTokenMetadata>,
    tokenAddress: string,
    amount: BigNumber
  ): boolean {
    const token = metadata.get(tokenAddress.toLowerCase());

    if (!token) return false;
    if (!token.trusted) return false;
    if (!token.availableBalance) return false;

    return token.availableBalance.gte(amount);
  }

  /**
   * Get the internalization capacity for a token
   * @returns Available balance if trusted, otherwise 0
   */
  static getInternalizationCapacity(
    metadata: Map<string, ParsedTokenMetadata>,
    tokenAddress: string
  ): BigNumber {
    const token = metadata.get(tokenAddress.toLowerCase());

    if (!token?.trusted || !token.availableBalance) {
      return BigNumber.from(0);
    }

    return token.availableBalance;
  }

  /**
   * Convert an amount to WETH-equivalent value for scoring
   * @returns WETH-equivalent value, or undefined if price unavailable
   */
  static toEthValue(
    metadata: Map<string, ParsedTokenMetadata>,
    tokenAddress: string,
    amount: BigNumber
  ): BigNumber | undefined {
    const token = metadata.get(tokenAddress.toLowerCase());

    if (!token?.referencePrice) return undefined;

    // referencePrice is typically in wei per token unit
    // Value = amount * price / 10^decimals
    try {
      return amount.mul(token.referencePrice).div(BigNumber.from(10).pow(token.decimals));
    } catch {
      return undefined;
    }
  }

  /**
   * Get all trusted tokens from the metadata
   */
  static getTrustedTokens(metadata: Map<string, ParsedTokenMetadata>): string[] {
    const trusted: string[] = [];
    for (const [addr, info] of metadata) {
      if (info.trusted) {
        trusted.push(addr);
      }
    }
    return trusted;
  }

  /**
   * Summary of token metadata for logging
   */
  static summarize(metadata: Map<string, ParsedTokenMetadata>): {
    total: number;
    withPrice: number;
    trusted: number;
    withBalance: number;
  } {
    let withPrice = 0;
    let trusted = 0;
    let withBalance = 0;

    for (const info of metadata.values()) {
      if (info.referencePrice) withPrice++;
      if (info.trusted) trusted++;
      if (info.availableBalance && !info.availableBalance.isZero()) withBalance++;
    }

    return {
      total: metadata.size,
      withPrice,
      trusted,
      withBalance,
    };
  }
}
