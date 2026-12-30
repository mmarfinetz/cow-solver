import { BigNumber, ethers } from 'ethers';
import { EthMarket } from '../../EthMarket';
import { MarketsByToken } from '../../types';
import { ParsedOrder, OrderExecutionPath } from '../OrderSettlementEngine';
import { GeneticRouterEngine, GARouterConfig, Chromosome } from '../../engines/GeneticRouterEngine';
import { DualDecompositionOptimizer } from '../../engines/DualDecompositionOptimizer';
import { within } from '../utils/within';
import { promised } from './swapMargin';
import logger from '../../utils/logger';

/**
 * Safe allocation multiplication - handles NaN, Infinity, and out-of-range values
 */
function safeAllocationMultiply(amount: BigNumber, allocation: number): BigNumber {
  if (!Number.isFinite(allocation) || allocation <= 0 || allocation > 1) {
    return BigNumber.from(0);
  }
  const basisPoints = Math.floor(allocation * 10000);
  if (basisPoints <= 0 || basisPoints > 10000) {
    return BigNumber.from(0);
  }
  return amount.mul(basisPoints).div(10000);
}

/**
 * Split route result with multiple paths and allocations
 */
export interface GASplitRoute {
  order: ParsedOrder;
  routes: Array<{
    market: EthMarket;
    path: EthMarket[];
    /** Token before each hop plus the final one. A pool of three or more tokens does not say which pair is traded. */
    tokens: string[];
    inputAmount: BigNumber;
    outputAmount: BigNumber;
    allocation: number; // 0-1 ratio
  }>;
  totalInput: BigNumber;
  totalOutput: BigNumber;
  totalGas: BigNumber;
  surplus: BigNumber;
  clearingPrice: BigNumber;
  gaGenerations: number;
  gaEvaluations: number;
}

/**
 * Configuration for CoW GA Router
 */
export interface GeneticCoWRouterConfig {
  timeBudgetMs: number;
  populationSize: number;
  maxGenerations: number;
  maxSplitPaths: number;
  minProfitThreshold: BigNumber;
  fallbackOnFailure: boolean;
  /** Held back from the output of every pool the auction did not list. */
  marginBps: number;
}

const DEFAULT_CONFIG: GeneticCoWRouterConfig = {
  timeBudgetMs: 600, // RESTORED: 600ms per order - need time to find routes!
  populationSize: 16, // RESTORED: 16 individuals - larger search space
  maxGenerations: 10, // RESTORED: 10 generations - time to evolve
  maxSplitPaths: 2,   // Keep at 2
  minProfitThreshold: BigNumber.from(10).pow(15), // 0.001 ETH
  fallbackOnFailure: true,
  marginBps: 0
};

/**
 * Genetic Algorithm Router for CoW Protocol Order Optimization
 *
 * This router uses a genetic algorithm to find optimal split-flow routes
 * for CoW Protocol orders. It does NOT execute trades - it only finds
 * the optimal routing solution to return to CoW Protocol.
 *
 * Key features:
 * - Multi-path split optimization (order split across multiple DEXes)
 * - NSGA-II style multi-objective optimization (maximize output, minimize gas)
 * - Anytime operation with time budget
 * - Pareto-optimal solution selection
 */
export class GeneticCoWRouter {
  private config: GeneticCoWRouterConfig;
  private gaEngine: GeneticRouterEngine;
  private readonly PRECISION = BigNumber.from('1000000000000000000');
  private readonly MIN_PARTIAL_FILL_RATIO = 0.10; // 10% minimum for partial fills
  private provider?: ethers.providers.Provider;
  private network: string;

  constructor(
    config?: Partial<GeneticCoWRouterConfig>,
    provider?: ethers.providers.Provider,
    network = 'mainnet'
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.provider = provider;
    this.network = network;

    // Initialize dual decomposition optimizer (required by GA engine for seeding)
    const dualOptimizer = this.newDualOptimizer();

    // Initialize genetic router engine with provider for parallel processing
    const gaConfig: Partial<GARouterConfig> = {
      populationSize: this.config.populationSize,
      maxGenerations: this.config.maxGenerations,
      timeBudgetMs: this.config.timeBudgetMs,
      maxSplitPaths: this.config.maxSplitPaths,
      maxPathLength: 3, // Shorter paths = faster evaluation
      crossoverRate: 0.7,
      mutationRate: 0.25,
      eliteCount: 3, // Fewer elites for smaller population
      tournamentSize: 2, // Faster selection
      convergenceThreshold: 0.005, // Earlier convergence detection
      minProfitThreshold: this.config.minProfitThreshold
    };

    this.gaEngine = new GeneticRouterEngine(
      dualOptimizer,
      gaConfig,
      provider,  // Pass provider for parallel processing
      network
    );

    logger.info('GeneticCoWRouter initialized', {
      timeBudgetMs: this.config.timeBudgetMs,
      populationSize: this.config.populationSize,
      maxSplitPaths: this.config.maxSplitPaths,
      parallelProcessing: !!provider,
      network: network
    });
  }

  private newDualOptimizer(): DualDecompositionOptimizer {
    return new DualDecompositionOptimizer({
      maxIterations: 50,
      maxPathLength: 4,
      minProfitThreshold: this.config.minProfitThreshold
    });
  }

  /** Both the engine and its optimizer keep the search in progress, and auctions can overlap, so each run gets its own. */
  private newEngine(): GeneticRouterEngine {
    return this.gaEngine.fork(this.newDualOptimizer());
  }

  /**
   * Dynamically set the time budget for GA optimization
   * Call this before findOptimalRoutes() to adjust based on auction deadline
   *
   * @param timeBudgetMs Time budget in milliseconds
   */
  setTimeBudget(timeBudgetMs: number): void {
    // Enforce reasonable bounds
    const MIN_BUDGET = 500;   // Minimum 500ms for any meaningful GA run
    const MAX_BUDGET = 10000; // Maximum 10s to prevent runaway optimization

    const boundedBudget = Math.max(MIN_BUDGET, Math.min(MAX_BUDGET, timeBudgetMs));

    this.config.timeBudgetMs = boundedBudget;

    // Update the GA engine config as well
    this.gaEngine.setTimeBudget(boundedBudget);

    logger.debug('[GA Router] Time budget updated', {
      requestedMs: timeBudgetMs,
      appliedMs: boundedBudget,
      wasLimited: timeBudgetMs !== boundedBudget
    });
  }

  /**
   * Get the current time budget
   */
  getTimeBudget(): number {
    return this.config.timeBudgetMs;
  }

  /**
   * Find optimal split-flow route for a single order using genetic algorithm
   *
   * @param order The parsed order to route
   * @param marketsByToken Available DEX markets indexed by token
   * @param engine Search engine to use; not shared with any other search
   * @returns Optimal split route or null if no valid route found
   */
  async findOptimalRoute(
    order: ParsedOrder,
    marketsByToken: MarketsByToken,
    engine = this.newEngine()
  ): Promise<GASplitRoute | null> {
    const startTime = Date.now();

    logger.debug(`[GA Router] Finding optimal route for order ${order.uid.substring(0, 10)}...`, {
      sellToken: order.sellToken.substring(0, 10),
      buyToken: order.buyToken.substring(0, 10),
      sellAmount: order.sellAmount.toString()
    });

    try {
      // Use sellToken as starting point for the GA
      const startToken = order.sellToken.toLowerCase();
      const buyToken = order.buyToken.toLowerCase();
      const tradeVolume = order.sellAmount.sub(order.feeAmount);

      // Guard against zero trade volume (can happen with edge case fee calculations)
      if (tradeVolume.isZero() || tradeVolume.isNegative()) {
        logger.debug(`[GA Router] Skipping order ${order.uid.substring(0, 10)} - zero or negative trade volume`, {
          sellAmount: order.sellAmount.toString(),
          feeAmount: order.feeAmount.toString()
        });
        return null;
      }

      // REMOVED: Connectivity pre-filter was blocking GA from finding multi-hop routes
      // GA's strength is finding paths through hub tokens (WETH/USDC)
      // Even low-connectivity tokens can be routed via hubs
      // Let GA try ALL orders

      // Run genetic algorithm optimization
      // Pass order parameters so GA optimizes for correct surplus formula:
      // SELL orders: maximize (output - minBuyAmount)
      // BUY orders: maximize (maxSellAmount - input)
      const gaResult = await engine.optimize(
        marketsByToken,
        startToken,
        tradeVolume,
        order.buyToken.toLowerCase(),
        order.kind === 'sell' ? order.minBuyAmountAfterFee : undefined,  // Sell: limit price
        order.kind as 'sell' | 'buy',  // Order type
        order.kind === 'buy' ? order.maxSellAmountAfterFee : undefined   // Buy: max input
      );

      const elapsed = Date.now() - startTime;

      // Check if we found a valid solution
      if (!gaResult.bestChromosome ||
          !gaResult.bestChromosome.feasible ||
          !gaResult.bestChromosome.paths ||
          gaResult.bestChromosome.paths.length === 0) {
        logger.debug(`[GA Router] No feasible route for order ${order.uid.substring(0, 10)} after ${gaResult.generations} gens`);
        return null;
      }

      // Convert GA chromosome to split route
      const splitRoute = await this.convertChromosomeToRoute(
        order,
        gaResult.bestChromosome,
        tradeVolume,
        gaResult.generations,
        gaResult.totalEvaluations
      );

      // Validate the route meets order requirements
      if (!this.validateRoute(order, splitRoute)) {
        // Calculate fill ratio for diagnostics
        const fillRatio = order.buyAmount.isZero()
          ? 0
          : splitRoute.totalOutput.mul(10000).div(order.buyAmount).toNumber() / 100;
        logger.debug(`[GA Router] Route validation failed: ${order.uid.substring(0, 10)} fill=${fillRatio.toFixed(1)}%`);
        return null;
      }

      logger.debug(`[GA Router] Found optimal route for order ${order.uid.substring(0, 10)}`, {
        routes: splitRoute.routes.length,
        totalOutput: splitRoute.totalOutput.toString(),
        surplus: splitRoute.surplus.toString(),
        generations: gaResult.generations,
        evaluations: gaResult.totalEvaluations,
        elapsedMs: elapsed
      });

      return splitRoute;

    } catch (error) {
      logger.error(`[GA Router] Optimization failed for order ${order.uid.substring(0, 10)}`, {
        error: error instanceof Error ? error.message : String(error)
      });
      return null;
    }
  }

  /**
   * Find optimal routes for multiple orders
   * Processes orders with priority-based filtering and dynamic time budgets
   *
   * @param orders Array of parsed orders
   * @param marketsByToken Available DEX markets
   * @param totalBudgetMs Time allowed for all orders together
   * @returns Array of optimal routes (one per order that could be routed)
   */
  async findOptimalRoutes(
    orders: ParsedOrder[],
    marketsByToken: MarketsByToken,
    totalBudgetMs = 1500
  ): Promise<GASplitRoute[]> {
    const results: GASplitRoute[] = [];
    const startTime = Date.now();
    const engine = this.newEngine();

    // Total time budget for ALL orders, with some held back for finishing up
    const TOTAL_TIME_BUDGET_MS = totalBudgetMs;
    const usableBudgetMs = TOTAL_TIME_BUDGET_MS - Math.min(200, TOTAL_TIME_BUDGET_MS * 0.2);

    // RESTORED: Process top 20 orders - need coverage to find routable ones
    const MAX_ORDERS_TO_PROCESS = Math.min(orders.length, 20);
    const MIN_ORDER_VALUE_ETH = 0.0001; // Much lower threshold - include micro orders for GA advantage

    // Prioritize by ROUTING COMPLEXITY, not just order size
    // Exotic tokens with no direct liquidity are where GA shines
    const prioritizedOrders = this.prioritizeByRoutingOpportunity(orders, marketsByToken, MIN_ORDER_VALUE_ETH);
    const ordersToProcess = prioritizedOrders.slice(0, MAX_ORDERS_TO_PROCESS);

    // FASTER GA: Reduce minimum budget per order to process more orders  
    // With Alchemy RPC, we can process more orders in parallel
    const MIN_EFFECTIVE_BUDGET_PER_ORDER = 80; // Reduced from 100ms with fast RPC
    const maxEffectiveOrders = Math.max(1, Math.floor(usableBudgetMs / MIN_EFFECTIVE_BUDGET_PER_ORDER));

    // Process as many orders as possible within time budget
    const effectiveOrdersToProcess = ordersToProcess.slice(0, Math.min(ordersToProcess.length, maxEffectiveOrders));

    logger.debug(`[GA Router] Processing ${effectiveOrdersToProcess.length}/${orders.length} orders (budget: ${TOTAL_TIME_BUDGET_MS}ms)`);

    // Dynamic time budget per order - FASTER GA for more orders
    // Allow variable budget: exotic tokens get more time, simple routes get less
    const avgOrderBudget = Math.max(
      MIN_EFFECTIVE_BUDGET_PER_ORDER,
      Math.floor(usableBudgetMs / Math.max(1, effectiveOrdersToProcess.length))
    );

    // Boost budget for complex routing orders (they need more time to find multi-hop paths)
    const allocateBudget = (order: ParsedOrder, index: number): number => {
      const sellTokenMarkets = marketsByToken[order.sellToken.toLowerCase()] || [];
      const buyTokenMarkets = marketsByToken[order.buyToken.toLowerCase()] || [];

      const sellConnectivity = sellTokenMarkets.length;
      const buyConnectivity = buyTokenMarkets.length;
      const isExotic = sellConnectivity <= 2 || buyConnectivity <= 2;

      // Exotic tokens get 1.5x budget for multi-hop path finding
      const baseBudget = Math.min(avgOrderBudget, 200); // Cap at 200ms
      return isExotic ? Math.floor(baseBudget * 1.5) : baseBudget;
    };

    for (let i = 0; i < effectiveOrdersToProcess.length; i++) {
      const order = effectiveOrdersToProcess[i];

      // Check if we've exceeded time budget
      const elapsed = Date.now() - startTime;
      if (elapsed >= TOTAL_TIME_BUDGET_MS) {
        logger.warn(`[GA Router] Time budget exhausted after ${results.length}/${effectiveOrdersToProcess.length} orders (${elapsed}ms)`);
        break;
      }

      // Allocate budget based on routing complexity
      const orderBudget = Math.min(allocateBudget(order, i), TOTAL_TIME_BUDGET_MS - elapsed);

      // Reset GA state between orders
      engine.reset();

      // Set dynamic time budget for this order
      engine.setTimeBudget(orderBudget);

      try {
        // A generation waiting on RPC quotes does not check the clock, so bound it from outside too.
        const route = await within(TOTAL_TIME_BUDGET_MS - elapsed, this.findOptimalRoute(order, marketsByToken, engine));
        if (route) {
          results.push(route);
        }
      } catch (error) {
        logger.debug(`GA routing failed for order ${order.uid.substring(0, 10)}: ${error instanceof Error ? error.message : String(error)}`);
        // Continue to next order
      }
    }

    const totalElapsed = Date.now() - startTime;

    // Diagnostic: Why did orders fail?
    const failedCount = effectiveOrdersToProcess.length - results.length;
    if (failedCount > 0 && results.length === 0) {
      // All orders failed - log diagnostic info
      logger.warn(`[GA Router] ⚠️ All ${effectiveOrdersToProcess.length} orders failed routing`, {
        elapsedMs: totalElapsed,
        avgMsPerOrder: Math.round(totalElapsed / effectiveOrdersToProcess.length),
        hint: 'Check if tokens are in the 8000 cached pools (ReservePreloader)',
      });
    }

    // Log at INFO level so we can see GA routing success in production
    logger.info(`[GA Router] ✅ Routed ${results.length}/${effectiveOrdersToProcess.length} orders in ${totalElapsed}ms`);
    return results;
  }

  /**
   * Prioritize orders by potential value for routing
   * Higher value orders are processed first
   */
  private prioritizeOrders(orders: ParsedOrder[], minValueEth: number): ParsedOrder[] {
    const minValueWei = BigNumber.from(10).pow(18).mul(Math.floor(minValueEth * 1000)).div(1000);

    return orders
      // Filter out micro-orders (sellAmount is a good proxy for order value)
      .filter(order => {
        // Use sellAmount as proxy for order value
        // For most orders, sellAmount in wei should be > minValueWei for 18-decimal tokens
        // This is a heuristic - could be improved with actual price data
        return order.sellAmount.gt(minValueWei);
      })
      // Sort by sellAmount descending (larger orders first)
      .sort((a, b) => {
        const diff = b.sellAmount.sub(a.sellAmount);
        return diff.isZero() ? 0 : (diff.isNegative() ? -1 : 1);
      });
  }

  /**
   * Prioritize orders by routing opportunity - where GA multi-hop routing gives advantage
   * Prioritizes exotic tokens that need multi-hop paths over simple direct routes
   */
  private prioritizeByRoutingOpportunity(
    orders: ParsedOrder[],
    marketsByToken: MarketsByToken,
    minValueEth: number
  ): ParsedOrder[] {
    const minValueWei = BigNumber.from(10).pow(18).mul(Math.floor(minValueEth * 1000)).div(1000);

    // CRITICAL FIX: Track orders skipped due to tokens not in graph
    let skippedNotInGraph = 0;

    // Calculate routing complexity score for each order
    const ordersWithComplexity = orders
      .filter(order => order.sellAmount.gt(minValueWei))
      .map(order => {
        const sellTokenMarkets = marketsByToken[order.sellToken.toLowerCase()] || [];
        const buyTokenMarkets = marketsByToken[order.buyToken.toLowerCase()] || [];

        // Token connectivity (how many markets each token has)
        const sellConnectivity = sellTokenMarkets.length;
        const buyConnectivity = buyTokenMarkets.length;

        // CRITICAL FIX: Skip orders with insufficient connectivity
        // If a token isn't in the graph at all, GA can't find any path
        // Don't waste 50-100ms per order confirming "sell token not in graph"
        if (sellConnectivity === 0 || buyConnectivity === 0) {
          skippedNotInGraph++;
          return null;
        }

        // REMOVED: Connectivity filters were blocking GA from finding multi-hop routes
        // GA can find routes through hub tokens even for low-connectivity tokens
        // Let GA attempt all orders

        // Direct pair exists?
        const hasDirectPair = sellTokenMarkets.some(market =>
          market.tokens?.some(token => token.toLowerCase() === order.buyToken.toLowerCase())
        );

        // Routing complexity score (higher = more valuable for GA)
        let complexityScore = 0;

        // 🚀 REVISED: Prioritize ROUTABLE orders with moderate connectivity
        // Don't prioritize orders that are too hard to route (connectivity ≤ 2 already filtered)
        // Instead, prioritize orders that BENEFIT from GA multi-hop routing
        
        // Medium connectivity (3-10) = good GA opportunity
        if (sellConnectivity >= 3 && sellConnectivity <= 10) complexityScore += 10;
        if (buyConnectivity >= 3 && buyConnectivity <= 10) complexityScore += 10;

        // No direct pair = needs multi-hop routing (GA's strength!)
        if (!hasDirectPair) complexityScore += 20; // ✅ Increased from 15

        // Large orders get higher priority (more surplus potential)
        if (order.sellAmount.gt(BigNumber.from(10).pow(18).mul(10))) complexityScore += 5; // ✅ Increased from 2

        return {
          order,
          complexityScore,
          hasDirectPair,
          sellConnectivity,
          buyConnectivity
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    if (skippedNotInGraph > 0) {
      logger.info(`[GA Router] 🚫 Pre-filtered ${skippedNotInGraph}/${orders.length} unroutable orders (low connectivity)`, {
        remainingCandidates: ordersWithComplexity.length,
        timeSaved: `~${skippedNotInGraph * 80}ms`,
      });
    }

    // Sort by complexity score descending (most complex routing first)
    return ordersWithComplexity
      .sort((a, b) => b.complexityScore - a.complexityScore)
      .map(item => item.order);
  }

  /**
   * Convert GA chromosome to CoW-compatible split route format
   */
  private async convertChromosomeToRoute(
    order: ParsedOrder,
    chromosome: Chromosome,
    tradeVolume: BigNumber,
    generations: number,
    evaluations: number
  ): Promise<GASplitRoute> {
    const routes: GASplitRoute['routes'] = [];
    let totalOutput = BigNumber.from(0);
    let totalGas = BigNumber.from(0);

    // Process each path in the chromosome
    for (let i = 0; i < chromosome.paths.length; i++) {
      const path = chromosome.paths[i];
      const allocation = chromosome.splitRatios[i];
      const allocatedVolume = safeAllocationMultiply(tradeVolume, allocation);

      if (allocatedVolume.isZero() || path.length === 0) continue;

      // Only consider paths that route from the user's sell token
      // to the desired buy token. This prevents using pure arbitrage
      // cycles or paths that end in unrelated assets.
      const firstHop = path[0];
      const lastHop = path[path.length - 1];
      if (
        firstHop.fromToken.toLowerCase() !== order.sellToken.toLowerCase() ||
        lastHop.toToken.toLowerCase() !== order.buyToken.toLowerCase()
      ) {
        logger.debug('[GA Router] Skipping path that does not route sellToken -> buyToken', {
          orderUid: order.uid.substring(0, 10),
          pathFrom: firstHop.fromToken.substring(0, 10),
          pathTo: lastHop.toToken.substring(0, 10)
        });
        continue;
      }

      // Get markets from the path
      const markets: EthMarket[] = path.map(hop => hop.market as EthMarket);

      // Calculate output through this path
      let currentAmount = allocatedVolume;
      for (const hop of path) {
        try {
          const output = await hop.market.getTokensOut(
            hop.fromToken,
            hop.toToken,
            currentAmount
          );
          currentAmount = promised(hop.market as EthMarket, output, this.config.marginBps);
        } catch (error) {
          logger.debug(`[GA Router] Hop calculation error: ${error instanceof Error ? error.message : String(error)}`);
          currentAmount = BigNumber.from(0);
          break;
        }
      }

      // Estimate gas for this path
      const pathGas = BigNumber.from(150000).mul(path.length); // ~150k gas per swap

      routes.push({
        market: markets[0], // Primary market for this split
        path: markets,
        tokens: [path[0].fromToken, ...path.map(hop => hop.toToken)].map(t => t.toLowerCase()),
        inputAmount: allocatedVolume,
        outputAmount: currentAmount,
        allocation
      });

      totalOutput = totalOutput.add(currentAmount);
      totalGas = totalGas.add(pathGas);
    }

    // Calculate clearing price and surplus
    // CoW settlement: buyAmount = sellAmount * prices[sell] / prices[buy]
    // prices[buy] = inputAmount * PRECISION / outputAmount
    const clearingPrice = tradeVolume.gt(0)
      ? tradeVolume.mul(this.PRECISION).div(totalOutput)
      : BigNumber.from(0);

    let surplus: BigNumber;
    if (order.kind === 'sell') {
      // Surplus is in buy token units: how much more than the
      // minimum required amount (after fees) the user receives.
      const minBuyAfterFee = order.minBuyAmountAfterFee;
      surplus = totalOutput.sub(minBuyAfterFee);
    } else {
      // Buy order: user wants exact buyAmount, willing to pay up to
      // maxSellAmountAfterFee. Surplus is how much sell token they save.
      const maxSellAfterFee = order.maxSellAmountAfterFee;
      if (clearingPrice.gt(0)) {
        const requiredInput = order.buyAmount.mul(this.PRECISION).div(clearingPrice);
        surplus = maxSellAfterFee.sub(requiredInput);
      } else {
        surplus = BigNumber.from(0);
      }
    }

    return {
      order,
      routes,
      totalInput: tradeVolume,
      totalOutput,
      totalGas,
      surplus,
      clearingPrice,
      gaGenerations: generations,
      gaEvaluations: evaluations
    };
  }

  /**
   * Validate that the route meets order requirements
   */
  private validateRoute(order: ParsedOrder, route: GASplitRoute): boolean {
    // Calculate fill ratio for partial fill validation
    const fillRatio = order.buyAmount.isZero()
      ? BigNumber.from(0)
      : route.totalOutput.mul(10000).div(order.buyAmount); // Basis points (100% = 10000)

    const minPartialFillBps = Math.floor(this.MIN_PARTIAL_FILL_RATIO * 10000); // 10% = 1000 bps

    // Check that output meets minimum requirement
    if (order.kind === 'sell') {
      // For sell orders, output must be >= buyAmount (limit price)
      if (route.totalOutput.lt(order.minBuyAmountAfterFee)) {
        // If order allows partial fills, accept if above minimum ratio
        if (order.partiallyFillable && fillRatio.gte(minPartialFillBps)) {
          logger.debug(`[GA Router] Accepting partial fill for sell order: ${fillRatio.toNumber() / 100}%`);
          return true; // Accept partial fill - will use reduced executedAmount
        }
        return false;
      }
    } else {
      // For buy orders, ensure we buy at least the requested amount
      // and do not exceed the user's maximum sell amount (after fees).
      if (route.totalOutput.lt(order.buyAmount)) {
        // If order allows partial fills, accept if above minimum ratio
        if (order.partiallyFillable && fillRatio.gte(minPartialFillBps)) {
          logger.debug(`[GA Router] Accepting partial fill for buy order: ${fillRatio.toNumber() / 100}%`);
          return true; // Accept partial fill
        }
        return false;
      }

      const actualInput = route.totalInput.add(order.feeAmount);
      if (actualInput.gt(order.maxSellAmountAfterFee)) {
        return false;
      }
    }

    // Check that we have at least one valid route
    if (route.routes.length === 0) {
      return false;
    }

    // Check that total input matches expected
    const expectedInput = order.sellAmount.sub(order.feeAmount);
    const totalInputFromRoutes = route.routes.reduce(
      (sum, r) => sum.add(r.inputAmount),
      BigNumber.from(0)
    );

    // Allow 0.1% slippage in input allocation
    const tolerance = expectedInput.div(1000);
    if (totalInputFromRoutes.lt(expectedInput.sub(tolerance))) {
      return false;
    }

    return true;
  }

  /**
   * Convert GASplitRoute to OrderExecutionPath format for compatibility
   */
  toExecutionPath(splitRoute: GASplitRoute): OrderExecutionPath {
    // If single route, return as-is
    if (splitRoute.routes.length === 1) {
      return {
        order: splitRoute.order,
        route: splitRoute.routes[0].path,
        inputAmount: splitRoute.totalInput,
        outputAmount: splitRoute.totalOutput,
        estimatedGas: splitRoute.totalGas,
        clearingPrice: splitRoute.clearingPrice,
        surplus: splitRoute.surplus
      };
    }

    // For multi-route splits, combine into single execution path
    // The actual split information is preserved in the GASplitRoute
    const allMarkets: EthMarket[] = [];
    for (const route of splitRoute.routes) {
      allMarkets.push(...route.path);
    }

    return {
      order: splitRoute.order,
      route: allMarkets,
      inputAmount: splitRoute.totalInput,
      outputAmount: splitRoute.totalOutput,
      estimatedGas: splitRoute.totalGas,
      clearingPrice: splitRoute.clearingPrice,
      surplus: splitRoute.surplus
    };
  }

  /**
   * Get current configuration
   */
  getConfig(): GeneticCoWRouterConfig {
    return { ...this.config };
  }

  /**
   * Update configuration
   */
  updateConfig(newConfig: Partial<GeneticCoWRouterConfig>): void {
    this.config = { ...this.config, ...newConfig };
    logger.info('[GA Router] Configuration updated', {
      updated: Object.keys(newConfig).join(', ')
    });
  }
}
