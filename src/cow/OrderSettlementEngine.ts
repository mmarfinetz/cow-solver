import { BigNumber } from "@ethersproject/bignumber";
import { providers } from "ethers";
import { formatEther } from "@ethersproject/units";
import logger from '../utils/logger';
import { MarketsByToken } from '../types';
import { EthMarket } from '../EthMarket';
import { CoWOrder, CoWLiquidity } from './types';
import { WETH_ADDRESS } from '../addresses';

/**
 * Represents a validated and parsed user order with computed properties
 */
export interface ParsedOrder {
  uid: string;
  sellToken: string;
  buyToken: string;
  sellAmount: BigNumber;
  buyAmount: BigNumber;
  kind: 'sell' | 'buy';
  limitPrice: BigNumber; // Price in 18 decimal fixed point
  partiallyFillable: boolean;
  validTo: number;
  owner: string;
  feeAmount: BigNumber;

  // Computed fields
  minBuyAmountAfterFee: BigNumber; // For sell orders
  maxSellAmountAfterFee: BigNumber; // For buy orders
}

/**
 * Represents a Coincidence of Wants (CoW) - direct order matching
 */
export interface CoincidenceOfWants {
  buyOrder: ParsedOrder; // Buys matchedToken, whichever kind of order it is
  sellOrder: ParsedOrder; // Sells matchedToken, whichever kind of order it is
  matchedToken: string; // The token being traded
  matchedAmount: BigNumber; // Amount of matchedToken that changes hands
  paidAmount: BigNumber; // What buyOrder pays for it, in the other token
  clearingPrice: BigNumber; // paidAmount per matchedAmount
  buyOrderSurplus: BigNumber; // In the token that order buys
  sellOrderSurplus: BigNumber; // In the token that order buys
  totalSurplus: BigNumber;
}

/**
 * Represents an order execution path through liquidity
 */
export interface OrderExecutionPath {
  order: ParsedOrder;
  route: EthMarket[]; // Sequence of markets to trade through
  inputAmount: BigNumber;
  outputAmount: BigNumber;
  estimatedGas: BigNumber;
  clearingPrice: BigNumber;
  surplus: BigNumber;
  // When present, the order is filled by splitting the input in PARALLEL across
  // several same-pair pools (each a single sell->buy hop) rather than a single
  // sequential route. Used when no one pool can meet the limit but the combined
  // depth can. inputAmount/outputAmount are the totals across the legs.
  splitLegs?: Array<{ market: EthMarket; inputAmount: BigNumber; outputAmount: BigNumber }>;
}

/**
 * Trade direction for uniform clearing price grouping
 */
interface TradeDirection {
  sellToken: string;
  buyToken: string;
}

/** Integer square root, rounded down */
function sqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2)); // never below the root
  for (;;) {
    const next = (x + n / x) >> 1n;
    if (next >= x) return x;
    x = next;
  }
}

/**
 * Order Settlement Engine - Core logic for CoW Protocol batch auction settlement
 *
 * This engine implements the correct optimization problem:
 * - Maximize total user surplus across all orders
 * - Find Coincidence of Wants (direct order matching)
 * - Route remaining orders through liquidity optimally
 * - Ensure uniform directional clearing prices
 * - Respect order acceptance sets and constraints
 */
export class OrderSettlementEngine {
  private readonly provider: providers.Provider;
  private readonly PRECISION = BigNumber.from('1000000000000000000'); // 18 decimals
  private readonly UNISWAP_FEE = BigNumber.from('997'); // 0.3% fee
  private readonly UNISWAP_FEE_DENOM = BigNumber.from('1000');

  constructor(provider: providers.Provider) {
    this.provider = provider;
  }

  /**
   * Main entry point: Settle a batch of orders
   *
   * @param orders User orders from CoW auction
   * @param liquidity Available liquidity sources
   * @param marketsByToken Pre-parsed market data
   * @returns Array of settlement solutions (CoWs and liquidity routes)
   */
  public async settleBatch(
    orders: CoWOrder[],
    liquidity: CoWLiquidity[],
    marketsByToken: MarketsByToken
  ): Promise<{
    cows: CoincidenceOfWants[];
    liquiditySettlements: OrderExecutionPath[];
    unsettledOrders: ParsedOrder[];
  }> {
    logger.info('Starting batch settlement', {
      orderCount: orders.length,
      liquiditySourceCount: liquidity.length
    });

    // Step 1: Parse and validate all orders
    const parsedOrders = await this.parseOrders(orders);
    logger.info(`Parsed ${parsedOrders.length}/${orders.length} valid orders`);

    // Step 2: Find Coincidence of Wants (direct order matching)
    const cows = this.findCoincidenceOfWants(parsedOrders);
    logger.info(`Found ${cows.length} CoW matches`, {
      totalCoWSurplus: cows.reduce((sum, cow) => sum.add(cow.totalSurplus), BigNumber.from(0)).toString()
    });

    // Step 3: Get remaining orders that weren't matched in CoWs
    const settledOrderUids = new Set(
      cows.flatMap(cow => [cow.buyOrder.uid, cow.sellOrder.uid])
    );
    const remainingOrders = parsedOrders.filter(order => !settledOrderUids.has(order.uid));

    // Step 4: Find optimal liquidity routes for remaining orders
    const liquiditySettlements = await this.findLiquidityRoutes(
      remainingOrders,
      marketsByToken
    );
    logger.info(`Settled ${liquiditySettlements.length}/${remainingOrders.length} orders via liquidity`);

    // Step 5: Validate uniform clearing prices
    this.validateUniformClearingPrices([...cows, ...liquiditySettlements]);

    // Step 6: Identify unsettled orders
    const settledViaLiquidity = new Set(liquiditySettlements.map(s => s.order.uid));
    const unsettledOrders = remainingOrders.filter(order => !settledViaLiquidity.has(order.uid));

    logger.info('Batch settlement complete', {
      cowMatches: cows.length,
      liquiditySettlements: liquiditySettlements.length,
      unsettledOrders: unsettledOrders.length
    });

    return {
      cows,
      liquiditySettlements,
      unsettledOrders
    };
  }

  /**
   * Parse and validate user orders
   */
  public async parseOrders(orders: CoWOrder[]): Promise<ParsedOrder[]> {
    const parsed: ParsedOrder[] = [];

    for (const order of orders) {
      try {
        const sellAmount = BigNumber.from(order.sellAmount);
        const buyAmount = BigNumber.from(order.buyAmount);
        const feeAmount = BigNumber.from(order.feeAmount || '0');

        // Calculate limit price (how much buy token per sell token)
        // For sell orders: limitPrice = buyAmount / sellAmount
        // For buy orders: limitPrice = buyAmount / sellAmount (same formula)
        const limitPrice = buyAmount.mul(this.PRECISION).div(sellAmount);

        // Calculate acceptance constraints
        let minBuyAmountAfterFee = BigNumber.from(0);
        let maxSellAmountAfterFee = BigNumber.from(0);

        if (order.kind === 'sell') {
          // Sell order: User sells exactly sellAmount, expects at least buyAmount
          // After fee: net sell amount = sellAmount - feeAmount
          const netSellAmount = sellAmount.sub(feeAmount);
          minBuyAmountAfterFee = netSellAmount.mul(limitPrice).div(this.PRECISION);
        } else {
          // Buy order: User wants exactly buyAmount, willing to pay up to sellAmount
          // After fee: max sell = sellAmount + feeAmount
          maxSellAmountAfterFee = sellAmount.add(feeAmount);
        }

        const parsedOrder: ParsedOrder = {
          uid: order.uid,
          sellToken: order.sellToken.toLowerCase(),
          buyToken: order.buyToken.toLowerCase(),
          sellAmount,
          buyAmount,
          kind: order.kind,
          limitPrice,
          partiallyFillable: order.partiallyFillable,
          validTo: order.validTo,
          owner: order.owner,
          feeAmount,
          minBuyAmountAfterFee,
          maxSellAmountAfterFee
        };

        parsed.push(parsedOrder);

      } catch (error) {
        logger.warn(`Failed to parse order ${order.uid}`, {
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    return parsed;
  }

  /**
   * Find Coincidence of Wants - orders that can be matched directly
   *
   * A CoW exists when:
   * - One user wants to buy token A with token B
   * - Another user wants to buy token B with token A
   * - Their limit prices cross (allowing profitable matching)
   *
   * @param referencePrices market prices by token. With them, matches trade at the market
   *   price where the limits allow it, and never leave an order clearly below it.
   */
  public findCoincidenceOfWants(orders: ParsedOrder[], referencePrices?: Map<string, BigNumber>): CoincidenceOfWants[] {
    const cows: CoincidenceOfWants[] = [];

    // Group orders by token pair
    const ordersByPair = new Map<string, ParsedOrder[]>();

    for (const order of orders) {
      // Create canonical pair key (sorted)
      const tokens = [order.sellToken, order.buyToken].sort();
      const pairKey = `${tokens[0]}-${tokens[1]}`;

      if (!ordersByPair.has(pairKey)) {
        ordersByPair.set(pairKey, []);
      }
      ordersByPair.get(pairKey)!.push(order);
    }

    // For each token pair, find matching orders
    for (const [pairKey, pairOrders] of Array.from(ordersByPair.entries())) {
      if (pairOrders.length < 2) continue;

      // Split into two directions
      const direction1 = pairOrders.filter(o =>
        o.sellToken < o.buyToken
      );
      const direction2 = pairOrders.filter(o =>
        o.sellToken > o.buyToken
      );

      // Try to match orders from opposite directions
      for (const order1 of direction1) {
        for (const order2 of direction2) {
          const cow = this.tryMatchOrders(order1, order2, referencePrices);
          if (cow) {
            cows.push(cow);
          }
        }
      }
    }

    // Sort by total surplus descending
    cows.sort((a, b) => b.totalSurplus.gt(a.totalSurplus) ? 1 : -1);

    return cows;
  }

  /**
   * Try to match two orders directly. The two amounts traded are also the clearing
   * prices, so each order gets exactly what the other one gives, with no rounding.
   * A fill-or-kill order must be filled completely, so two of them match only
   * if their amounts fit each other.
   */
  private tryMatchOrders(sellOrder: ParsedOrder, buyOrder: ParsedOrder, referencePrices?: Map<string, BigNumber>): CoincidenceOfWants | null {
    if (sellOrder.sellToken !== buyOrder.buyToken || sellOrder.buyToken !== buyOrder.sellToken) return null;
    if (sellOrder.feeAmount.gt(0) || buyOrder.feeAmount.gt(0)) return null;

    const big = (o: ParsedOrder) => ({ order: o, sell: BigInt(o.sellAmount.toString()), buy: BigInt(o.buyAmount.toString()) });
    const a = big(sellOrder), b = big(buyOrder);
    if (a.sell <= 0n || a.buy <= 0n || b.sell <= 0n || b.buy <= 0n) return null;
    if (a.buy * b.buy > a.sell * b.sell) return null; // the limit prices do not cross

    // Tokens paid per token matched, scaled by 2^128: the market price kept just inside
    // the two limits, or halfway between the limits if no market prices are given.
    let rate = sqrt((a.buy * b.sell << 256n) / (a.sell * b.buy)), fair = (_matched: bigint, _paid: bigint) => true;
    if (referencePrices) {
      const [p, q] = [sellOrder.sellToken, sellOrder.buyToken].map(t => BigInt((referencePrices.get(t) || 0).toString()));
      if (p <= 0n || q <= 0n) return null;
      const low = (a.buy << 128n) / a.sell, high = (b.sell << 128n) / b.buy, margin = (high - low) / 100n, market = (p << 128n) / q;
      rate = market < low + margin ? low + margin : market > high - margin ? high - margin : market;
      fair = (matched, paid) => matched * p * 1000n >= paid * q * 995n && paid * q * 1000n >= matched * p * 995n;
    }
    if (rate === 0n) return null;
    const paidFor = (matched: bigint) => matched * rate >> 128n, matchedFor = (paid: bigint) => (paid << 128n) / rate;

    // Each candidate fills one order completely, and the first fills both.
    const candidates: [bigint, bigint][] = [
      a.order.kind === 'sell' ? [a.sell, paidFor(a.sell)] : [matchedFor(a.buy), a.buy],
      b.order.kind === 'sell' ? [matchedFor(b.sell), b.sell] : [b.buy, paidFor(b.buy)],
    ];
    if (a.order.kind === b.order.kind) candidates.unshift(a.order.kind === 'sell' ? [a.sell, b.sell] : [b.buy, a.buy]);

    const accepts = (o: typeof a, sold: bigint, bought: bigint) => {
      const [executed, full] = o.order.kind === 'sell' ? [sold, o.sell] : [bought, o.buy];
      return sold > 0n && bought > 0n && sold * o.buy <= bought * o.sell // the limit price holds
        && (executed === full || (o.order.partiallyFillable && executed < full))
        && o.sell * bought < 1n << 256n; // the settlement contract multiplies amounts by prices
    };
    const match = candidates.find(([matched, paid]) => accepts(a, matched, paid) && accepts(b, paid, matched) && fair(matched, paid));
    if (!match) return null;

    const [matched, paid] = match, bn = (x: bigint) => BigNumber.from(x.toString());
    const surplus = (o: typeof a, sold: bigint, bought: bigint) => bn(bought - (sold * o.buy + o.sell - 1n) / o.sell);
    const sellOrderSurplus = surplus(a, matched, paid), buyOrderSurplus = surplus(b, paid, matched);
    const totalSurplus = sellOrderSurplus.add(buyOrderSurplus);
    if (totalSurplus.lte(0)) return null;

    return {
      buyOrder,
      sellOrder,
      matchedToken: sellOrder.sellToken,
      matchedAmount: bn(matched),
      paidAmount: bn(paid),
      clearingPrice: bn(paid).mul(this.PRECISION).div(bn(matched)),
      buyOrderSurplus,
      sellOrderSurplus,
      totalSurplus
    };
  }

  /**
   * Find optimal liquidity routes for orders that couldn't be matched directly
   */
  public async findLiquidityRoutes(
    orders: ParsedOrder[],
    marketsByToken: MarketsByToken
  ): Promise<OrderExecutionPath[]> {
    const settlements: OrderExecutionPath[] = [];

    for (const order of orders) {
      try {
        const path = await this.findOptimalPath(order, marketsByToken);
        if (path) {
          settlements.push(path);
        }
      } catch (error) {
        logger.debug(`Failed to find liquidity route for order ${order.uid}`, {
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    return settlements;
  }

  /**
   * Find optimal execution path for a single order through available liquidity
   *
   * Implements multi-hop pathfinding through intermediary tokens:
   * - Direct swaps (1 hop)
   * - Intermediate routing (2-3 hops) through common tokens (WETH, USDC, USDT, DAI, WBTC)
   * - Accounts for gas costs per hop
   * - Selects path with maximum net surplus
   */
  private async findOptimalPath(
    order: ParsedOrder,
    marketsByToken: MarketsByToken
  ): Promise<OrderExecutionPath | null> {
    const sellToken = order.sellToken.toLowerCase();
    const buyToken = order.buyToken.toLowerCase();

    const sellMarkets = marketsByToken[sellToken] || [];
    const buyMarkets = marketsByToken[buyToken] || [];

    // Removed verbose market lookup log to reduce log volume

    // Find markets that have both tokens (direct swap)
    const directMarkets = sellMarkets.filter(market =>
      buyMarkets.includes(market)
    );

    // Removed verbose direct markets log to reduce log volume

    // Collect all possible paths (direct + multi-hop)
    const candidatePaths: OrderExecutionPath[] = [];

    // Try direct paths (most gas efficient)
    for (const market of directMarkets) {
      try {
        const path = await this.evaluateMarketForOrder(order, market as EthMarket);
        if (path && path.surplus.gt(0)) {
          candidatePaths.push(path);
        }
      } catch (error) {
        continue;
      }
    }

    // Try multi-hop paths if no direct path or to find better execution
    const multiHopPaths = await this.findMultiHopPaths(order, marketsByToken);
    candidatePaths.push(...multiHopPaths);

    if (candidatePaths.length === 0) {
      logger.debug('No viable paths found for order', { orderUid: order.uid });
      return null;
    }

    // Select path with highest surplus
    // Note: CoW Protocol handles gas costs separately - we maximize user surplus in output token units
    let bestPath: OrderExecutionPath | null = null;
    let bestSurplus = BigNumber.from(0);

    for (const path of candidatePaths) {
      // Select path with highest surplus (in output token units)
      if (path.surplus.gt(bestSurplus)) {
        bestPath = path;
        bestSurplus = path.surplus;
      }
    }

    return bestPath;
  }

  /**
   * Find all viable multi-hop paths for an order
   *
   * Uses BFS-based pathfinding to discover routes through intermediary tokens:
   * - 2-hop: sellToken → intermediary → buyToken
   * - 3-hop: sellToken → intermediary1 → intermediary2 → buyToken
   *
   * Common intermediaries: WETH, USDC, USDT, DAI, WBTC
   */
  private async findMultiHopPaths(
    order: ParsedOrder,
    marketsByToken: MarketsByToken
  ): Promise<OrderExecutionPath[]> {
    const MAX_HOPS = 3; // Limit to 3 hops to control gas costs
    const paths: OrderExecutionPath[] = [];

    // Common intermediary tokens (normalized to lowercase)
    const intermediaryTokens = [
      WETH_ADDRESS.toLowerCase(), // WETH
      '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
      '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
      '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
      '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'  // WBTC
    ];

    const sellToken = order.sellToken.toLowerCase();
    const buyToken = order.buyToken.toLowerCase();

    // Filter out sell/buy tokens from intermediaries
    const validIntermediaries = intermediaryTokens.filter(
      t => t !== sellToken && t !== buyToken
    );

    // BFS structure: [currentToken, pathSoFar, currentAmount]
    interface PathNode {
      token: string;
      markets: EthMarket[];
      amount: BigNumber;
      hopCount: number;
    }

    const queue: PathNode[] = [{
      token: sellToken,
      markets: [],
      amount: order.sellAmount.sub(order.feeAmount),
      hopCount: 0
    }];

    const visited = new Set<string>(); // Track visited tokens to prevent loops

    while (queue.length > 0) {
      const current = queue.shift()!;

      if (current.hopCount >= MAX_HOPS) {
        continue; // Don't explore beyond max hops
      }

      // Mark as visited
      const visitKey = `${current.token}-${current.hopCount}`;
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);

      // Get markets for current token
      const currentMarkets = marketsByToken[current.token] || [];

      for (const market of currentMarkets) {
        const ethMarket = market as EthMarket;

        // Find which token we would receive from this market
        const outputToken = ethMarket.tokens
          .find(t => t.toLowerCase() !== current.token)
          ?.toLowerCase();

        if (!outputToken) continue;

        // Skip if we've seen this token in current path (prevent loops)
        if (current.markets.some(m => m.tokens?.some(t => t.toLowerCase() === outputToken))) {
          continue;
        }

        try {
          // Calculate output amount for this hop
          const reserves = await ethMarket.getReservesByToken();
          if (!Array.isArray(reserves) || reserves.length !== 2) continue;

          const tokenIndexIn = ethMarket.tokens.findIndex(t => t.toLowerCase() === current.token);
          const tokenIndexOut = ethMarket.tokens.findIndex(t => t.toLowerCase() === outputToken);

          if (tokenIndexIn === -1 || tokenIndexOut === -1) continue;

          const reserveIn = reserves[tokenIndexIn];
          const reserveOut = reserves[tokenIndexOut];

          if (reserveIn.isZero() || reserveOut.isZero()) continue;

          // Calculate output using constant product formula
          const amountInWithFee = current.amount.mul(this.UNISWAP_FEE);
          const numerator = amountInWithFee.mul(reserveOut);
          const denominator = reserveIn.mul(this.UNISWAP_FEE_DENOM).add(amountInWithFee);
          const outputAmount = numerator.div(denominator);

          if (outputAmount.isZero()) continue;

          const newPath = [...current.markets, ethMarket];
          const newHopCount = current.hopCount + 1;

          // Check if we reached the target token
          if (outputToken === buyToken) {
            // Complete path found!
            // CoW settlement: buyAmount = sellAmount * prices[sell] / prices[buy]
            // prices[buy] = inputAmount * PRECISION / outputAmount
            const clearingPrice = order.sellAmount.sub(order.feeAmount).mul(this.PRECISION).div(outputAmount);

            let surplus: BigNumber;
            if (order.kind === 'sell') {
              surplus = outputAmount.sub(order.minBuyAmountAfterFee);
            } else {
              // For buy orders: calculate how much input we actually need
              const maxInput = order.maxSellAmountAfterFee;
              surplus = maxInput.sub(order.sellAmount.sub(order.feeAmount));
            }

            if (surplus.gt(0)) {
              paths.push({
                order,
                route: newPath,
                inputAmount: order.sellAmount.sub(order.feeAmount),
                outputAmount,
                estimatedGas: BigNumber.from(150000 + 100000 * (newHopCount - 1)), // Base + per hop
                clearingPrice,
                surplus
              });

              // Removed verbose multi-hop path log
            }
          } else if (validIntermediaries.includes(outputToken)) {
            // This is a valid intermediary - continue exploring
            queue.push({
              token: outputToken,
              markets: newPath,
              amount: outputAmount,
              hopCount: newHopCount
            });
          }
        } catch (error) {
          // Skip this market on error
          continue;
        }
      }
    }

    return paths;
  }

  /**
   * Evaluate a specific market for order execution
   */
  private async evaluateMarketForOrder(
    order: ParsedOrder,
    market: EthMarket
  ): Promise<OrderExecutionPath | null> {
    const reserves = await market.getReservesByToken();
    if (!Array.isArray(reserves) || reserves.length !== 2) {
      return null;
    }

    // Determine correct reserve order based on token positions
    const tokenIndexIn = market.tokens.findIndex(t => t.toLowerCase() === order.sellToken.toLowerCase());
    const tokenIndexOut = market.tokens.findIndex(t => t.toLowerCase() === order.buyToken.toLowerCase());

    if (tokenIndexIn === -1 || tokenIndexOut === -1) {
      return null; // Market doesn't have both tokens
    }

    const reserveIn = reserves[tokenIndexIn];
    const reserveOut = reserves[tokenIndexOut];

    if (reserveIn.isZero() || reserveOut.isZero()) {
      return null; // Invalid reserves
    }

    // Calculate output amount using constant product formula with fee
    const inputAmount = order.sellAmount.sub(order.feeAmount);
    const amountInWithFee = inputAmount.mul(this.UNISWAP_FEE);
    const numerator = amountInWithFee.mul(reserveOut);
    const denominator = reserveIn.mul(this.UNISWAP_FEE_DENOM).add(amountInWithFee);
    const outputAmount = numerator.div(denominator);

    // CoW settlement computes: executedBuyAmount = executedSellAmount * prices[sellToken] / prices[buyToken]
    // With prices[sellToken] = PRECISION, prices[buyToken] = inputAmount * PRECISION / outputAmount
    const clearingPrice = inputAmount.mul(this.PRECISION).div(outputAmount);

    // Calculate surplus based on order type
    let surplus: BigNumber;

    if (order.kind === 'sell') {
      // Sell order surplus: output amount - minimum acceptable output
      const minOutput = order.minBuyAmountAfterFee;
      surplus = outputAmount.sub(minOutput);
    } else {
      // Buy order surplus: maximum acceptable input - actual input
      const maxInput = order.maxSellAmountAfterFee;
      // Calculate actual input needed to get desired output
      const requiredInput = reserveIn.mul(order.buyAmount).mul(this.UNISWAP_FEE_DENOM)
        .div(reserveOut.sub(order.buyAmount).mul(this.UNISWAP_FEE));
      surplus = maxInput.sub(requiredInput);
    }

    // Only accept if surplus is positive
    if (surplus.lte(0)) {
      return null;
    }

    return {
      order,
      route: [market],
      inputAmount,
      outputAmount,
      estimatedGas: BigNumber.from(150000), // Single swap gas estimate
      clearingPrice,
      surplus
    };
  }

  /**
   * Validate and ENFORCE uniform directional clearing prices
   * If prices aren't uniform, adjust to median price (fair to all users)
   *
   * All orders trading the same token pair in the same direction must have the same clearing price
   */
  private validateUniformClearingPrices(
    settlements: Array<CoincidenceOfWants | OrderExecutionPath>
  ): void {
    // Group by trade direction
    const settlementsByDirection = new Map<string, Array<CoincidenceOfWants | OrderExecutionPath>>();

    for (const settlement of settlements) {
      let sellToken: string;
      let buyToken: string;

      if ('matchedToken' in settlement) {
        sellToken = settlement.sellOrder.sellToken;
        buyToken = settlement.sellOrder.buyToken;
      } else {
        sellToken = settlement.order.sellToken;
        buyToken = settlement.order.buyToken;
      }

      const directionKey = `${sellToken}-${buyToken}`;

      if (!settlementsByDirection.has(directionKey)) {
        settlementsByDirection.set(directionKey, []);
      }
      settlementsByDirection.get(directionKey)!.push(settlement);
    }

    // For each direction, enforce uniform pricing
    for (const [direction, directionSettlements] of Array.from(settlementsByDirection.entries())) {
      if (directionSettlements.length <= 1) continue;

      // Calculate median clearing price (most fair)
      const prices = directionSettlements.map(s =>
        'matchedToken' in s ? s.clearingPrice : s.clearingPrice
      );

      prices.sort((a, b) => a.gt(b) ? 1 : -1);
      const medianPrice = prices[Math.floor(prices.length / 2)];

      // Check if uniform
      const allSame = prices.every(p => p.eq(medianPrice));

      if (!allSame) {
        logger.info(`Enforcing uniform price for ${direction}`, {
          priceRange: `${formatEther(prices[0])} - ${formatEther(prices[prices.length - 1])}`,
          enforcedPrice: formatEther(medianPrice)
        });

        // Update all settlements to use median price
        for (const settlement of directionSettlements) {
          if ('matchedToken' in settlement) {
            settlement.clearingPrice = medianPrice;
            // Recalculate surplus with new price
            const cow = settlement;
            cow.buyOrderSurplus = this.recalculateSurplus(cow.buyOrder, medianPrice);
            cow.sellOrderSurplus = this.recalculateSurplus(cow.sellOrder, medianPrice);
            cow.totalSurplus = cow.buyOrderSurplus.add(cow.sellOrderSurplus);
          } else {
            settlement.clearingPrice = medianPrice;
            // Recalculate output amount and surplus
            settlement.surplus = this.recalculateLiquiditySurplus(settlement.order, medianPrice);
          }
        }
      }
    }
  }

  /**
   * Recalculate surplus for an order given a new clearing price
   */
  private recalculateSurplus(order: ParsedOrder, clearingPrice: BigNumber): BigNumber {
    if (order.kind === 'sell') {
      const actualReceive = order.sellAmount.mul(clearingPrice).div(this.PRECISION);
      const minReceive = order.minBuyAmountAfterFee;
      return actualReceive.sub(minReceive);
    } else {
      const maxPay = order.maxSellAmountAfterFee;
      const actualPay = order.buyAmount.mul(this.PRECISION).div(clearingPrice);
      return maxPay.sub(actualPay);
    }
  }

  /**
   * Recalculate surplus for liquidity settlement with new clearing price
   */
  private recalculateLiquiditySurplus(order: ParsedOrder, clearingPrice: BigNumber): BigNumber {
    // Recalculate what user gets/pays at new clearing price
    const inputAmount = order.sellAmount.sub(order.feeAmount);
    const outputAmount = inputAmount.mul(clearingPrice).div(this.PRECISION);

    if (order.kind === 'sell') {
      return outputAmount.sub(order.minBuyAmountAfterFee);
    } else {
      const requiredInput = order.buyAmount.mul(this.PRECISION).div(clearingPrice);
      return order.maxSellAmountAfterFee.sub(requiredInput);
    }
  }
}