import { BigNumber } from "@ethersproject/bignumber";
import { ethers } from "ethers";
import { MarketsByToken, CrossedMarketDetails } from "../types";
import { EthMarket, MarketType } from "../EthMarket";
import { logInfo, logError, logDebug, logWarn } from "../utils/logger";
import { DualDecompositionOptimizer, ArbitragePath } from "./DualDecompositionOptimizer";
import { MulticallQuoteService, QuoteRequest, QuoteResult } from "../services/MulticallQuoteService";
import { UniswapV3Pool, V3PoolFactory } from "../services/V3PoolSupport";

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
 * Genetic Algorithm Configuration for DEX Routing
 */
export interface GARouterConfig {
    populationSize: number;
    maxGenerations: number;
    crossoverRate: number;
    mutationRate: number;
    eliteCount: number;
    maxPathLength: number;
    maxSplitPaths: number; // Maximum paths for split-flow
    tournamentSize: number;
    convergenceThreshold: number;
    // Set false to use the whole time budget. The default check stops after two
    // generations that improve by under 1%, which is more than most splits gain.
    earlyStop?: boolean;
    timeBudgetMs: number; // Anytime operation budget
    minProfitThreshold: BigNumber;
    maxGasCost: BigNumber;
    profileEnabled?: boolean; // Optional profiling of runtime breakdown
    // When true, log all candidate fitness vectors across generations
    logCandidates?: boolean;
    // Executes a whole plan on one state. Required when distinct paths reuse a pool.
    evaluateJointPlan?: (chromosome: Chromosome, tradeVolume: BigNumber, targetToken?: string) => Promise<{
        surplus: BigNumber; gas: BigNumber; slippage?: BigNumber; risk?: number;
    }>;
    seedPlans?: Array<{ paths: RouteHop[][]; splitRatios: number[] }>;
}

/**
 * Hop in a trading route
 */
export interface RouteHop {
    fromToken: string;
    toToken: string;
    market: MarketType;
    protocol: string;
    poolId: string;
    feeTier?: number; // For Uniswap V3, etc.
    isSynthetic?: boolean; // True for markets created from router quotes (skip reserve fetching)
}

/**
 * Chromosome encoding: PathSet + Split ratios
 */
export interface Chromosome {
    id: string;
    paths: RouteHop[][]; // K paths, each with variable length
    splitRatios: number[]; // Fractions summing to 1.0
    fitness: FitnessVector;
    feasible: boolean;
}

/**
 * Multi-objective fitness vector
 */
export interface FitnessVector {
    surplus: BigNumber; // Primary: profit/surplus
    gas: BigNumber; // To minimize
    slippage: BigNumber; // Price impact
    risk: number; // Executability risk (0-100)
    dominates: (other: FitnessVector) => boolean; // Pareto dominance
}

/**
 * GA Optimization Result
 */
export interface GAOptimizationResult {
    bestChromosome: Chromosome;
    paretoFront: Chromosome[];
    generations: number;
    convergenceTime: number;
    totalEvaluations: number;
    // Optional: all candidate points observed during the run (for Pareto clouds)
    candidateLog?: Array<{ gen: number; surplus: string; gasUnits: string; feasible: boolean }>;
}

/**
 * Genetic Algorithm Router Engine
 * Implements NSGA-II style multi-objective optimization for DEX routing
 */
export class GeneticRouterEngine {
    private config: GARouterConfig;
    private population: Chromosome[] = [];
    private paretoFront: Chromosome[] = [];
    private generation = 0;
    private evaluationCount = 0;
    private candidateLog: Array<{ gen: number; surplus: string; gasUnits: string; feasible: boolean }> = [];
    
    // Token graph for feasibility checks
    private tokenGraph: Map<string, Set<string>> = new Map();
    private marketsByEdge: Map<string, MarketType[]> = new Map();
    
    // Seeding from deterministic optimizer
    private dualOptimizer: DualDecompositionOptimizer;

    // Multicall quote service for parallel processing
    private quoteService?: MulticallQuoteService;
    private v3PoolFactory?: V3PoolFactory;

    // Lightweight profiling (disabled by default)
    private profile = {
        enabled: false,
        timers: {
            fitnessEvalMs: 0,
            selectionMs: 0,
            crossoverMs: 0,
            mutationMs: 0,
            sortingMs: 0,
            batchQuoteMs: 0,  // Added for batch quote timing
        },
        counts: {
            fitnessEvals: 0,
            selections: 0,
            crossovers: 0,
            mutations: 0,
            sorts: 0,
            batchQuotes: 0,  // Added for batch quote count
        }
    };

    // Optional target token for user-directed routing (e.g. CoW orders)
    // When set, feasibility checks prefer paths that end at this token.
    private currentTargetToken?: string;

    // Minimum buy amount for user order surplus calculation (CoW Protocol)
    // When set, fitness = output - minBuyAmount (user surplus)
    // When not set, fitness = output - input (arbitrage profit)
    private currentMinBuyAmount?: BigNumber;

    // Order type for CoW Protocol (sell vs buy)
    // Sell: maximize output above minBuyAmount
    // Buy: minimize input below maxSellAmount
    private currentOrderKind?: 'sell' | 'buy';
    private currentMaxSellAmount?: BigNumber;

    constructor(
        dualOptimizer: DualDecompositionOptimizer,
        config?: Partial<GARouterConfig>,
        provider?: ethers.providers.Provider,
        network = 'mainnet'
    ) {
        this.dualOptimizer = dualOptimizer;

        // Initialize multicall quote service if provider is available
        if (provider) {
            this.quoteService = new MulticallQuoteService(provider, network);
            this.v3PoolFactory = new V3PoolFactory(
                provider,
                network,
                '0xb27308f9F90D607463bb33eA1BeBb41C27CE5AB6' // Default Uniswap V3 Quoter
            );
            logInfo("🚀 Parallel processing enabled with MulticallQuoteService", {
                network,
                multicall3: '0xcA11bde05977b3631167028862bE2a173976CA11'
            } as any);
        }
        
        this.config = {
            populationSize: 12, // REDUCED: 12 (was 24) for speed
            maxGenerations: 8, // REDUCED: 8 (was 20) for speed
            crossoverRate: 0.7,
            mutationRate: 0.25,
            eliteCount: 2, // REDUCED: 2 (was 3) for speed
            maxPathLength: 3, // REDUCED: 3 (was 4) for speed
            maxSplitPaths: 2,
            tournamentSize: 2, // Faster selection
            convergenceThreshold: 0.01, // RELAXED: 0.01 (was 0.005) - accept earlier convergence
            timeBudgetMs: 400, // REDUCED: 400ms (was 800ms) for speed
            minProfitThreshold: BigNumber.from(10).pow(16), // 0.01 ETH
            maxGasCost: BigNumber.from(10).pow(6).mul(100), // 100 Gwei * 1M gas
            ...config
        };

        logInfo("Genetic Router Engine initialized", {
            size: this.config.populationSize,
            pathLength: this.config.maxPathLength,
            splitPaths: this.config.maxSplitPaths
        } as any);

        // Enable profiling if configured
        this.profile.enabled = !!this.config.profileEnabled;
    }

    /**
     * An engine with the same settings and quote caches but its own search state,
     * so that searches can run at the same time.
     */
    fork(dualOptimizer: DualDecompositionOptimizer): GeneticRouterEngine {
        const engine = new GeneticRouterEngine(dualOptimizer, { ...this.config });
        engine.quoteService = this.quoteService;
        engine.v3PoolFactory = this.v3PoolFactory;
        return engine;
    }

    /**
     * Dynamically set the time budget for GA optimization
     * @param timeBudgetMs Time budget in milliseconds
     */
    setTimeBudget(timeBudgetMs: number): void {
        this.config.timeBudgetMs = timeBudgetMs;
    }

    /**
     * Get the current time budget
     */
    getTimeBudget(): number {
        return this.config.timeBudgetMs;
    }

    /**
     * Build token adjacency graph for feasibility checks
     */
    private buildTokenGraph(marketsByToken: MarketsByToken): void {
        this.tokenGraph.clear();
        this.marketsByEdge.clear();

        for (const [tokenAddress, markets] of Object.entries(marketsByToken)) {
            for (const market of markets) {
                // Skip markets without tokens array (defensive check for malformed markets)
                if (!market.tokens || !Array.isArray(market.tokens) || market.tokens.length < 2) {
                    logDebug(`Skipping market without valid tokens array: ${market.marketAddress}`);
                    continue;
                }

                for (let i = 0; i < market.tokens.length; i++) {
                    for (let j = 0; j < market.tokens.length; j++) {
                        if (i === j) continue;

                        // CRITICAL: Normalize tokens to lowercase for consistent lookups
                        // startToken and targetToken are lowercase, graph must match
                        const from = market.tokens[i].toLowerCase();
                        const to = market.tokens[j].toLowerCase();
                        const edgeKey = `${from}-${to}`;

                        // Add to adjacency graph
                        if (!this.tokenGraph.has(from)) {
                            this.tokenGraph.set(from, new Set());
                        }
                        this.tokenGraph.get(from)!.add(to);

                        // Store markets for this edge
                        if (!this.marketsByEdge.has(edgeKey)) {
                            this.marketsByEdge.set(edgeKey, []);
                        }
                        this.marketsByEdge.get(edgeKey)!.push(market);
                    }
                }
            }
        }

        logDebug("Built token graph", {
            nodeCount: this.tokenGraph.size,
            edgeCount: this.marketsByEdge.size
        } as any);
    }

    /**
     * Seed population from deterministic paths + random diversity
     */
    private async seedPopulation(
        marketsByToken: MarketsByToken,
        startToken: string
    ): Promise<void> {
        this.population = [];
        for (const seed of this.config.seedPlans ?? []) {
            if (this.population.length >= this.config.populationSize) break;
            if (this.checkFeasibility(seed.paths)) this.population.push({
                id: this.generateChromosomeId(), paths: seed.paths.map(p => [...p]),
                splitRatios: [...seed.splitRatios], fitness: this.createEmptyFitness(), feasible: true
            });
        }

        // Skip arbitrage cycle detection when routing user orders (targetToken is set)
        // DualDecompositionOptimizer runs Bellman-Ford to find MEV cycles, which is
        // wrong for CoW Protocol order settlement where we need A->B paths, not cycles
        if (!this.currentTargetToken) {
            // 1. Seed from dual decomposition optimizer (top paths) - ONLY for arbitrage mode
            try {
                const dualResult = await this.dualOptimizer.optimize(marketsByToken);
                const topPaths = dualResult.optimalPaths.slice(0, Math.floor(this.config.populationSize * 0.6));

                for (const path of topPaths) {
                    if (this.population.length >= this.config.populationSize) break;
                    const chromosome = this.pathToChromosome(path, [1.0]); // Single path, 100%
                    if (chromosome) {
                        this.population.push(chromosome);
                    }
                }

                logDebug(`Seeded ${this.population.length} chromosomes from dual optimizer`);
            } catch (error) {
                logWarn("Failed to seed from dual optimizer", { error: error as Error });
            }
        } else {
            logDebug(`Skipping arbitrage cycle detection - routing user order for target token ${this.currentTargetToken}`);

            // For routing mode, try to seed with direct single-hop paths first
            const directChromosomes = this.generateDirectPathChromosomes(startToken, this.currentTargetToken);
            for (const chromosome of directChromosomes) {
                if (this.population.length < this.config.populationSize) {
                    this.population.push(chromosome);
                }
            }

            if (directChromosomes.length > 0) {
                logDebug(`Seeded ${directChromosomes.length} direct path chromosomes`);
            }
        }

        // 2. Add random diversity
        const remainingSlots = this.config.populationSize - this.population.length;
        for (let i = 0; i < remainingSlots; i++) {
            const chromosome = this.generateRandomChromosome(startToken);
            if (chromosome) {
                this.population.push(chromosome);
            }
        }

        // 3. If population is still empty for routing mode, try harder with BFS paths
        if (this.population.length === 0 && this.currentTargetToken) {
            const bfsPath = this.findPathBFS(startToken, this.currentTargetToken);
            if (bfsPath) {
                const chromosome: Chromosome = {
                    id: this.generateChromosomeId(),
                    paths: [bfsPath],
                    splitRatios: [1.0],
                    fitness: this.createEmptyFitness(),
                    feasible: true
                };
                this.population.push(chromosome);
                logDebug(`Seeded 1 BFS-based chromosome as fallback`);
            }
        }

        logDebug(`Population seeded: ${this.population.length} chromosomes`);
    }

    /**
     * Generate chromosomes using direct single-hop paths between start and target tokens
     * Returns all available direct market routes
     */
    private generateDirectPathChromosomes(startToken: string, targetToken: string): Chromosome[] {
        const chromosomes: Chromosome[] = [];
        const edgeKey = `${startToken}-${targetToken}`;
        const markets = this.marketsByEdge.get(edgeKey);

        if (!markets || markets.length === 0) {
            return chromosomes;
        }

        // Create a chromosome for each direct market (up to 5)
        const marketsToUse = markets.slice(0, 5);
        for (const market of marketsToUse) {
            const hop: RouteHop = {
                fromToken: startToken,
                toToken: targetToken,
                market,
                protocol: market.protocol || "UniswapV2",
                poolId: market.marketAddress,
                feeTier: (market as any).feeTier || (market as any)._fee,
                isSynthetic: (market as any).isSynthetic || false
            };

            chromosomes.push({
                id: this.generateChromosomeId(),
                paths: [[hop]],
                splitRatios: [1.0],
                fitness: this.createEmptyFitness(),
                feasible: true
            });
        }

        return chromosomes;
    }

    /**
     * Convert ArbitragePath to Chromosome
     */
    private pathToChromosome(
        path: ArbitragePath,
        splitRatios: number[]
    ): Chromosome | null {
        try {
            const hops: RouteHop[] = [];
            
            for (let i = 0; i < path.markets.length; i++) {
                const market = path.markets[i];
                const fromToken = path.tokens[i];
                const toToken = path.tokens[i + 1];

                hops.push({
                    fromToken,
                    toToken,
                    market,
                    protocol: market.protocol || "UniswapV2",
                    poolId: market.marketAddress,
                    feeTier: (market as any).feeTier || (market as any)._fee,
                    isSynthetic: (market as any).isSynthetic || false
                });
            }

            return {
                id: this.generateChromosomeId(),
                paths: [hops],
                splitRatios: splitRatios,
                fitness: this.createEmptyFitness(),
                feasible: true
            };
        } catch (error) {
            return null;
        }
    }

    /**
     * Generate random chromosome
     */
    private generateRandomChromosome(startToken: string): Chromosome | null {
        const numPaths = 1 + Math.floor(Math.random() * Math.max(1, this.config.maxSplitPaths));
        const paths: RouteHop[][] = [];
        const splitRatios: number[] = [];

        // Generate random split ratios with safety checks
        const ratios = new Array(numPaths).fill(0).map(() => Math.random() + 0.01); // Ensure > 0
        const sum = ratios.reduce((a, b) => a + b, 0);
        
        if (!isFinite(sum) || sum <= 0) {
            // Fallback to equal distribution
            for (let i = 0; i < numPaths; i++) {
                splitRatios.push(1.0 / numPaths);
            }
        } else {
            for (let i = 0; i < numPaths; i++) {
                const ratio = ratios[i] / sum;
                splitRatios.push(isFinite(ratio) ? ratio : (1.0 / numPaths));
            }
        }

        // Generate random paths
        for (let i = 0; i < numPaths; i++) {
            const path = this.generateRandomPath(startToken);
            if (path) {
                paths.push(path);
            }
        }

        if (paths.length === 0) {
            return null;
        }

        // Adjust split ratios if we got fewer paths than expected
        const finalRatios = splitRatios.slice(0, paths.length);
        const finalSum = finalRatios.reduce((a, b) => a + b, 0);
        const normalizedRatios = isFinite(finalSum) && finalSum > 0
            ? finalRatios.map(r => r / finalSum)
            : finalRatios.map(() => 1.0 / paths.length);

        return {
            id: this.generateChromosomeId(),
            paths,
            splitRatios: normalizedRatios,
            fitness: this.createEmptyFitness(),
            feasible: this.checkFeasibility(paths)
        };
    }

    /**
     * Generate random path using token graph
     * For user order routing (currentTargetToken set), try to reach the target token
     * For arbitrage (no target), try to form cycles back to start
     */
    private generateRandomPath(startToken: string): RouteHop[] | null {
        const targetToken = this.currentTargetToken?.toLowerCase();

        // For routing mode, try BFS-based path first (more reliable)
        if (targetToken) {
            const bfsPath = this.findPathBFS(startToken, targetToken);
            if (bfsPath) {
                return bfsPath;
            }
        }

        // Fall back to random walk
        const maxLength = 2 + Math.floor(Math.random() * (this.config.maxPathLength - 2));
        const path: RouteHop[] = [];
        const visited = new Set<string>([startToken]);
        let currentToken = startToken;

        for (let i = 0; i < maxLength; i++) {
            const neighbors = this.tokenGraph.get(currentToken);
            if (!neighbors || neighbors.size === 0) break;

            // When routing to a target token, prioritize reaching it
            if (targetToken && neighbors.has(targetToken) && !visited.has(targetToken)) {
                const edgeKey = `${currentToken}-${targetToken}`;
                const markets = this.marketsByEdge.get(edgeKey);
                if (markets && markets.length > 0) {
                    const market = markets[Math.floor(Math.random() * markets.length)];
                    path.push({
                        fromToken: currentToken,
                        toToken: targetToken,
                        market,
                        protocol: market.protocol || "UniswapV2",
                        poolId: market.marketAddress,
                        feeTier: (market as any).feeTier || (market as any)._fee,
                        isSynthetic: (market as any).isSynthetic || false
                    });
                    // Successfully reached target - path is complete
                    break;
                }
            }

            // Filter unvisited neighbors
            const unvisited = Array.from(neighbors).filter(t => !visited.has(t));
            if (unvisited.length === 0) {
                // Try to complete cycle (arbitrage mode only)
                if (!targetToken && neighbors.has(startToken) && path.length >= 2) {
                    const edgeKey = `${currentToken}-${startToken}`;
                    const markets = this.marketsByEdge.get(edgeKey);
                    if (markets && markets.length > 0) {
                        const market = markets[Math.floor(Math.random() * markets.length)];
                        path.push({
                            fromToken: currentToken,
                            toToken: startToken,
                            market,
                            protocol: market.protocol || "UniswapV2",
                            poolId: market.marketAddress,
                            feeTier: (market as any).feeTier || (market as any)._fee,
                            isSynthetic: (market as any).isSynthetic || false
                        });
                    }
                }
                break;
            }

            // Random next token
            const nextToken = unvisited[Math.floor(Math.random() * unvisited.length)];
            const edgeKey = `${currentToken}-${nextToken}`;
            const markets = this.marketsByEdge.get(edgeKey);

            if (!markets || markets.length === 0) break;

            // Pick random market for this edge
            const market = markets[Math.floor(Math.random() * markets.length)];

            path.push({
                fromToken: currentToken,
                toToken: nextToken,
                market,
                protocol: market.protocol || "UniswapV2",
                poolId: market.marketAddress,
                feeTier: (market as any).feeTier || (market as any)._fee,
                isSynthetic: (market as any).isSynthetic || false
            });

            visited.add(nextToken);
            currentToken = nextToken;

            // Check if we've reached the target token (for routing mode)
            if (targetToken && currentToken === targetToken) {
                break;
            }
        }

        // For routing mode: allow single-hop paths that reach the target
        // For arbitrage mode: require at least 2 hops for a cycle
        const minLength = targetToken ? 1 : 2;

        if (path.length === 0) return null;
        const lastHop = path[path.length - 1];

        if (targetToken) {
            // Routing mode: must end at target token
            return path.length >= minLength && lastHop.toToken === targetToken
                ? path
                : null;
        }

        // Arbitrage mode: the path must form a cycle back to the start token.
        // A random walk rarely lands back on the start within the hop budget, so
        // without closing the cycle here every random chromosome was rejected,
        // leaving the population empty and the GA never running (0 generations).
        // Close the cycle with a final hop to the start token when that edge
        // exists; the evaluator then ranks it (a poor cycle simply scores low).
        if (lastHop.toToken === startToken) {
            return path.length >= minLength ? path : null;
        }
        const closeKey = `${lastHop.toToken}-${startToken}`;
        const closeMarkets = this.marketsByEdge.get(closeKey);
        if (closeMarkets && closeMarkets.length > 0) {
            const market = closeMarkets[Math.floor(Math.random() * closeMarkets.length)];
            path.push({
                fromToken: lastHop.toToken,
                toToken: startToken,
                market,
                protocol: market.protocol || "UniswapV2",
                poolId: market.marketAddress,
                feeTier: (market as any).feeTier || (market as any)._fee,
                isSynthetic: (market as any).isSynthetic || false
            });
            return path.length >= minLength ? path : null;
        }

        return null;
    }

    // Hub tokens for bridging disconnected graph components (Arbitrum)
    private static readonly HUB_TOKENS = [
        '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', // WETH
        '0xaf88d065e77c8cc2239327c5edb3a432268e5831', // USDC
        '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', // USDC.e
        '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', // USDT
        '0x912ce59144191c1204e64559fe8253a0e49e6548', // ARB
    ];

    /**
     * BFS-based path finding for reliable routing to target token
     * Returns the shortest path from startToken to targetToken
     * If no direct path exists, tries routing through hub tokens (WETH, USDC, etc.)
     */
    private findPathBFS(startToken: string, targetToken: string): RouteHop[] | null {
        if (startToken === targetToken) return null;

        // First try direct BFS
        const directPath = this.bfsSearch(startToken, targetToken);
        if (directPath) return directPath;

        // If no direct path, try routing through hub tokens
        // This handles disconnected graph components
        for (const hubToken of GeneticRouterEngine.HUB_TOKENS) {
            if (hubToken === startToken || hubToken === targetToken) continue;
            if (!this.tokenGraph.has(hubToken)) continue;

            // Try: startToken -> hubToken -> targetToken
            const pathToHub = this.bfsSearch(startToken, hubToken);
            if (!pathToHub) continue;

            const pathFromHub = this.bfsSearch(hubToken, targetToken);
            if (!pathFromHub) continue;

            // Combine paths
            const combinedPath = [...pathToHub, ...pathFromHub];
            if (combinedPath.length <= this.config.maxPathLength) {
                logDebug(`Found hub-bridged path via ${hubToken.slice(0, 10)}`, {
                    startToken: startToken.slice(0, 10),
                    targetToken: targetToken.slice(0, 10),
                    hops: combinedPath.length
                });
                return combinedPath;
            }
        }

        return null;
    }

    /**
     * Core BFS search - finds shortest path between two tokens
     */
    private bfsSearch(startToken: string, targetToken: string): RouteHop[] | null {
        if (startToken === targetToken) return [];

        const queue: Array<{ token: string; path: RouteHop[] }> = [{ token: startToken, path: [] }];
        const visited = new Set<string>([startToken]);
        const maxDepth = this.config.maxPathLength;

        while (queue.length > 0) {
            const { token: current, path } = queue.shift()!;

            // Don't search beyond max path length
            if (path.length >= maxDepth) continue;

            const neighbors = this.tokenGraph.get(current);
            if (!neighbors) continue;

            for (const nextToken of neighbors) {
                // Check if we've reached the target
                const edgeKey = `${current}-${nextToken}`;
                const markets = this.marketsByEdge.get(edgeKey);
                if (!markets || markets.length === 0) continue;

                // Pick the first available market (could be improved to pick best)
                const market = markets[0];
                const hop: RouteHop = {
                    fromToken: current,
                    toToken: nextToken,
                    market,
                    protocol: market.protocol || "UniswapV2",
                    poolId: market.marketAddress,
                    feeTier: (market as any).feeTier || (market as any)._fee,  // V3 fee tier
                    isSynthetic: (market as any).isSynthetic || false
                };

                const newPath = [...path, hop];

                if (nextToken === targetToken) {
                    return newPath;
                }

                if (!visited.has(nextToken)) {
                    visited.add(nextToken);
                    queue.push({ token: nextToken, path: newPath });
                }
            }
        }

        return null;
    }

    /**
     * Check if paths are feasible
     * Arbitrage mode: requires closed cycles with 2+ hops
     * Routing mode: requires paths ending at target token, 1+ hops allowed
     */
    private checkFeasibility(paths: RouteHop[][]): boolean {
        // For routing mode: allow single-hop paths
        // For arbitrage mode: require at least 2 hops for a cycle
        const minLength = this.currentTargetToken ? 1 : 2;

        for (const path of paths) {
            if (path.length < minLength) return false;

            // Check token continuity
            for (let i = 0; i < path.length - 1; i++) {
                if (path[i].toToken !== path[i + 1].fromToken) {
                    return false;
                }
            }

            // When no target token is set (arbitrage mode), require closed cycles.
            // When a target token is set (routing mode), require that the path
            // ends at the target token instead. This allows open paths from
            // startToken -> targetToken for user order execution.
            if (!this.currentTargetToken) {
                if (path[0].fromToken !== path[path.length - 1].toToken) {
                    return false;
                }
            } else {
                const lastHop = path[path.length - 1];
                if (lastHop.toToken.toLowerCase() !== this.currentTargetToken.toLowerCase()) {
                    return false;
                }
            }
        }
        return true;
    }

    /**
     * Evaluate fitness for multiple chromosomes in parallel using batch quotes
     * Uses hop-level parallelization: batch all hop-N quotes across chromosomes,
     * then propagate results to hop-N+1 and repeat.
     */
    private async evaluatePopulationParallel(
        chromosomes: Chromosome[],
        tradeVolume: BigNumber,
        targetToken?: string
    ): Promise<void> {
        for (const chromosome of chromosomes) {
            this.alignSplitRatios(chromosome);
            this.preparePlan(chromosome);
        }
        if (!this.quoteService || this.config.evaluateJointPlan) {
            // Fallback to sequential evaluation
            for (const chromosome of chromosomes) {
                chromosome.fitness = await this.evaluateFitness(chromosome, tradeVolume, targetToken);
            }
            return;
        }

        // Track evaluations for parallel processing
        this.evaluationCount += chromosomes.length;

        const t0 = this.profile.enabled ? Date.now() : 0;

        // Track state for each chromosome path
        interface PathState {
            chromosome: Chromosome;
            pathIndex: number;
            currentAmount: BigNumber;
            allocatedVolume: BigNumber;
            totalGas: BigNumber;
            failed: boolean;
        }

        const pathStates: PathState[] = [];

        // Initialize path states
        for (const chromosome of chromosomes) {
            if (!chromosome.feasible) {
                chromosome.fitness = this.createInfeasibleFitness();
                continue;
            }

            for (let pathIdx = 0; pathIdx < chromosome.paths.length; pathIdx++) {
                const ratio = chromosome.splitRatios[pathIdx];

                if (!isFinite(ratio) || ratio <= 0 || ratio > 1) {
                    chromosome.fitness = this.createInfeasibleFitness();
                    continue;
                }

                const allocatedVolume = this.allocatedAmounts(chromosome, tradeVolume)[pathIdx];
                pathStates.push({
                    chromosome,
                    pathIndex: pathIdx,
                    currentAmount: allocatedVolume,
                    allocatedVolume,
                    totalGas: BigNumber.from(0),
                    failed: false
                });
            }
        }

        // Find max path length
        const maxHops = Math.max(
            ...chromosomes.map(c => Math.max(...c.paths.map(p => p.length), 0)),
            0
        );

        // Process hop by hop (allows proper amount propagation)
        for (let hopIdx = 0; hopIdx < maxHops; hopIdx++) {
            // Collect requests for this hop level
            const hopRequests: Array<{ state: PathState; request: QuoteRequest }> = [];

            for (const state of pathStates) {
                if (state.failed) continue;

                const path = state.chromosome.paths[state.pathIndex];
                if (hopIdx >= path.length) continue;

                const hop = path[hopIdx];
                // Determine pool type based on protocol
                // V3 pools use the real Quoter for accurate quotes
                const isV3 = hop.protocol === 'UniswapV3' ||
                             hop.protocol?.toLowerCase().includes('v3');
                hopRequests.push({
                    state,
                    request: {
                        poolAddress: hop.poolId || '',
                        poolType: isV3 ? 'v3' : 'v2',
                        tokenIn: this.canonicalToken(hop.market, hop.fromToken),
                        tokenOut: this.canonicalToken(hop.market, hop.toToken),
                        amountIn: state.currentAmount,
                        fee: hop.feeTier,
                        isSynthetic: hop.isSynthetic
                    }
                });
            }

            if (hopRequests.length === 0) continue;

            // Pools that hold their full state quote themselves. The quote service would ask
            // Uniswap's quoter instead, which does not know other DEXes' pools.
            const results: QuoteResult[] = new Array(hopRequests.length);
            const remote: number[] = [];
            await Promise.all(hopRequests.map(async ({ state, request }, i) => {
                const market = state.chromosome.paths[state.pathIndex][hopIdx].market as { quotesLocally?: boolean } & MarketType;
                if (!market?.quotesLocally) { remote.push(i); return; }
                const amountOut = await market.getTokensOut(request.tokenIn, request.tokenOut, request.amountIn).catch(() => BigNumber.from(0));
                results[i] = { request, amountOut, success: amountOut.gt(0), gasEstimate: this.estimateHopGas(state.chromosome.paths[state.pathIndex][hopIdx]) };
            }));

            // Batch fetch the rest of this hop's quotes
            if (remote.length > 0) {
                const fetched = await this.quoteService.batchGetQuotes(remote.map(i => hopRequests[i].request));
                remote.forEach((i, k) => { results[i] = fetched[k]; });
            }

            // Process results and update states
            for (let i = 0; i < hopRequests.length; i++) {
                const { state } = hopRequests[i];
                const result = results[i];

                if (!result.success || result.amountOut.isZero()) {
                    state.failed = true;
                    continue;
                }

                state.currentAmount = result.amountOut;
                state.totalGas = state.totalGas.add(result.gasEstimate || BigNumber.from(60000));
            }
        }

        // Calculate final fitness for each chromosome
        const chromosomeFitness = new Map<Chromosome, {
            totalOutput: BigNumber;
            totalInput: BigNumber;
            totalGas: BigNumber;
            anyFailed: boolean;
        }>();

        // Initialize
        for (const chromosome of chromosomes) {
            if (!chromosome.feasible) continue;
            chromosomeFitness.set(chromosome, {
                totalOutput: BigNumber.from(0),
                totalInput: BigNumber.from(0),
                totalGas: BigNumber.from(0),
                anyFailed: false
            });
        }

        // Aggregate path results
        for (const state of pathStates) {
            const fitness = chromosomeFitness.get(state.chromosome);
            if (!fitness) continue;

            if (state.failed) {
                fitness.anyFailed = true;
                continue;
            }

            fitness.totalOutput = fitness.totalOutput.add(state.currentAmount);
            fitness.totalInput = fitness.totalInput.add(state.allocatedVolume);
            fitness.totalGas = fitness.totalGas.add(state.totalGas);
        }

        // Set final fitness
        for (const [chromosome, fitness] of chromosomeFitness.entries()) {
            if (fitness.anyFailed) {
                // Quotes failed: the route is not actually usable. Keep the
                // feasible flag consistent with reality so the consumer does not
                // treat a zero-output chromosome as a solution.
                chromosome.feasible = false;
                chromosome.fitness = this.createInfeasibleFitness();
                continue;
            }

            // Calculate surplus based on order type
            let surplus: BigNumber;
            if (this.currentOrderKind === 'buy' && this.currentMaxSellAmount) {
                surplus = this.currentMaxSellAmount.sub(fitness.totalInput);
            } else if (this.currentMinBuyAmount) {
                surplus = fitness.totalOutput.sub(this.currentMinBuyAmount);
            } else {
                surplus = fitness.totalOutput.sub(fitness.totalInput);
            }

            chromosome.fitness = {
                surplus,
                gas: fitness.totalGas,
                slippage: BigNumber.from(0),
                risk: 0,
                dominates: (other: FitnessVector) => {
                    return surplus.gt(other.surplus) && fitness.totalGas.lte(other.gas);
                }
            };
        }

        if (this.profile.enabled) {
            this.profile.timers.batchQuoteMs += (Date.now() - t0);
            this.profile.counts.batchQuotes += 1;
        }

        logDebug(`⚡ Parallel evaluation: ${chromosomes.length} chromosomes, ${maxHops} hop levels`);
    }

    /**
     * Resolve a token address to the exact casing the market expects.
     * The token graph and hops are lowercased (see buildTokenGraph), but market
     * quote functions match their `tokens` array case-sensitively (checksummed).
     * Passing the lowercase form makes getTokensOut return 0, which made every
     * chromosome evaluate as infeasible. Resolve back to the market's own casing.
     */
    private canonicalToken(market: any, token: string): string {
        const lc = token.toLowerCase();
        const match = market?.tokens?.find((t: string) => t.toLowerCase() === lc);
        return match ?? token;
    }

    /**
     * Evaluate fitness for a chromosome (fallback when not using batch quotes)
     */
    private async evaluateFitness(
        chromosome: Chromosome,
        tradeVolume: BigNumber,
        targetToken?: string
    ): Promise<FitnessVector> {
        this.evaluationCount++;
        const t0 = this.profile.enabled ? Date.now() : 0;
        this.preparePlan(chromosome);

        if (!chromosome.feasible) {
            const res = this.createInfeasibleFitness();
            if (this.profile.enabled) {
                this.profile.timers.fitnessEvalMs += (Date.now() - t0);
                this.profile.counts.fitnessEvals += 1;
            }
            return res;
        }

        if (this.config.evaluateJointPlan) {
            try {
                const result = await this.config.evaluateJointPlan(chromosome, tradeVolume, targetToken);
                if (result.gas.lt(0)) throw new Error('Negative joint gas estimate');
                const slippage = result.slippage ?? BigNumber.from(0);
                const risk = result.risk ?? 0;
                return { ...result, slippage, risk, dominates: other =>
                    result.surplus.gte(other.surplus) && result.gas.lte(other.gas) &&
                    slippage.lte(other.slippage) && risk <= other.risk &&
                    (result.surplus.gt(other.surplus) || result.gas.lt(other.gas) || slippage.lt(other.slippage) || risk < other.risk)
                };
            } catch {
                chromosome.feasible = false;
                return this.createInfeasibleFitness();
            }
        }

        let totalSurplus = BigNumber.from(0);
        let totalGas = BigNumber.from(0);
        let totalSlippage = BigNumber.from(0);
        let totalRisk = 0;

        // Defense-in-depth: guarantee splitRatios line up with paths and sum to 1
        // before allocating volume, so a length mismatch cannot silently
        // under-allocate the trade (partial fill -> negative surplus).
        this.alignSplitRatios(chromosome);

        // Evaluate each path with its allocated volume
        for (let pathIdx = 0; pathIdx < chromosome.paths.length; pathIdx++) {
            const path = chromosome.paths[pathIdx];
            const ratio = chromosome.splitRatios[pathIdx];

            // Validate ratio
            if (!isFinite(ratio) || ratio <= 0 || ratio > 1) {
                const res = this.createInfeasibleFitness();
                if (this.profile.enabled) {
                    this.profile.timers.fitnessEvalMs += (Date.now() - t0);
                    this.profile.counts.fitnessEvals += 1;
                }
                return res;
            }

            const allocatedVolume = this.allocatedAmounts(chromosome, tradeVolume)[pathIdx];

            let currentAmount = allocatedVolume;
            let pathGas = BigNumber.from(0);
            let pathSlippage = BigNumber.from(0);

            // Simulate trades along path
            for (const hop of path) {
                try {
                    // Calculate output (resolve tokens to the market's casing)
                    const outputAmount = await hop.market.getTokensOut(
                        this.canonicalToken(hop.market, hop.fromToken),
                        this.canonicalToken(hop.market, hop.toToken),
                        currentAmount
                    );

                    if (outputAmount.isZero()) {
                        chromosome.feasible = false;
                        const res = this.createInfeasibleFitness();
                        if (this.profile.enabled) {
                            this.profile.timers.fitnessEvalMs += (Date.now() - t0);
                            this.profile.counts.fitnessEvals += 1;
                        }
                        return res;
                    }

                    // Accumulate gas (estimate per swap)
                    const hopGas = this.estimateHopGas(hop);
                    pathGas = pathGas.add(hopGas);

                    // Calculate price impact
                    const priceImpact = await hop.market.getPriceImpact(
                        this.canonicalToken(hop.market, hop.fromToken),
                        currentAmount
                    );
                    pathSlippage = pathSlippage.add(priceImpact);

                    currentAmount = outputAmount;
                } catch (error) {
                    const res = this.createInfeasibleFitness();
                    if (this.profile.enabled) {
                        this.profile.timers.fitnessEvalMs += (Date.now() - t0);
                        this.profile.counts.fitnessEvals += 1;
                    }
                    return res;
                }
            }

            // If a target token is specified (user-directed routing), require
            // that the final hop delivers that token. This prevents using
            // cycles or routes that do not end in the user's buy token.
            if (targetToken) {
                const lastHop = path[path.length - 1];
                if (lastHop.toToken.toLowerCase() !== targetToken.toLowerCase()) {
                    const res = this.createInfeasibleFitness();
                    if (this.profile.enabled) {
                        this.profile.timers.fitnessEvalMs += (Date.now() - t0);
                        this.profile.counts.fitnessEvals += 1;
                    }
                    return res;
                }
            }

            // Calculate surplus for this path based on order type
            // SELL order: surplus = output - minBuyAmount (maximize output above limit)
            // BUY order: surplus = maxSellAmount - input (minimize input below limit)
            // Arbitrage: surplus = output - input (profit from cycle)
            let pathSurplus: BigNumber;
            if (this.currentOrderKind === 'buy' && this.currentMaxSellAmount) {
                // Buy order: track how much input we're SAVING vs max allowed
                // Higher is better (using less input than allowed)
                pathSurplus = this.currentMaxSellAmount.mul(chromosome.splitRatios[pathIdx] * 1e18 | 0).div(BigNumber.from(10).pow(18)).sub(allocatedVolume);
            } else if (this.currentOrderKind === 'sell' || this.currentMinBuyAmount) {
                // Sell order: track output, we'll subtract minBuyAmount at end
                pathSurplus = currentAmount;
            } else {
                // Arbitrage: profit = output - input
                pathSurplus = currentAmount.sub(allocatedVolume);
            }
            totalSurplus = totalSurplus.add(pathSurplus);
            totalGas = totalGas.add(pathGas);
            totalSlippage = totalSlippage.add(pathSlippage);

            // Risk assessment (higher for longer paths, exotic protocols)
            const riskScore = this.assessPathRisk(path);
            totalRisk = Math.max(totalRisk, riskScore);
        }

        // Calculate final surplus based on order type
        let finalSurplus: BigNumber;
        if (this.currentOrderKind === 'buy' && this.currentMaxSellAmount) {
            // Buy order: totalSurplus already represents input savings
            finalSurplus = totalSurplus;
        } else if (this.currentMinBuyAmount) {
            // Sell order: surplus = total output - minBuyAmount
            finalSurplus = totalSurplus.sub(this.currentMinBuyAmount);
        } else {
            // Arbitrage or no limit set
            finalSurplus = totalSurplus;
        }

        const out: FitnessVector = {
            surplus: finalSurplus,
            gas: totalGas,
            slippage: totalSlippage,
            risk: totalRisk,
            dominates: (other: FitnessVector) => {
                // Proper Pareto dominance: weakly better on every objective AND
                // strictly better on at least one. Without the strict clause,
                // equal solutions mutually "dominate", so updateParetoFront
                // excludes all of them and the front collapses to empty.
                const weaklyBetter =
                    this.dominatesInObjective(totalSurplus, other.surplus, true) &&
                    this.dominatesInObjective(totalGas, other.gas, false) &&
                    this.dominatesInObjective(totalSlippage, other.slippage, false) &&
                    totalRisk <= other.risk;
                if (!weaklyBetter) return false;
                return (
                    totalSurplus.gt(other.surplus) ||
                    totalGas.lt(other.gas) ||
                    totalSlippage.lt(other.slippage) ||
                    totalRisk < other.risk
                );
            }
        };
        if (this.profile.enabled) {
            this.profile.timers.fitnessEvalMs += (Date.now() - t0);
            this.profile.counts.fitnessEvals += 1;
        }
        return out;
    }

    /**
     * Helper for Pareto dominance comparison
     */
    private dominatesInObjective(
        thisVal: BigNumber | number,
        otherVal: BigNumber | number,
        maximize: boolean
    ): boolean {
        const thisNum = BigNumber.isBigNumber(thisVal) ? thisVal.toBigInt() : BigInt(thisVal);
        const otherNum = BigNumber.isBigNumber(otherVal) ? otherVal.toBigInt() : BigInt(otherVal);
        
        return maximize ? thisNum >= otherNum : thisNum <= otherNum;
    }

    /**
     * Estimate gas cost for a hop
     */
    private estimateHopGas(hop: RouteHop): BigNumber {
        // Protocol-specific gas estimates
        const gasEstimates: { [key: string]: number } = {
            "UniswapV2": 150000,
            "Sushiswap": 150000,
            "UniswapV3": 200000,
            "BalancerV2": 250000,
            "Curve": 200000,
            "DODOV2": 180000,
            "KyberDMM": 180000
        };

        const estimate = gasEstimates[hop.protocol] || 150000;
        return BigNumber.from(estimate);
    }

    /**
     * Assess risk score for a path
     */
    private assessPathRisk(path: RouteHop[]): number {
        let risk = 0;
        
        // Length penalty
        risk += path.length * 5;
        
        // Protocol risk
        for (const hop of path) {
            if (hop.protocol === "DODOV2" || hop.protocol === "KyberDMM") {
                risk += 10; // Newer/less tested protocols
            }
        }
        
        // Cap at 100
        return Math.min(risk, 100);
    }

    /**
     * Tournament selection
     */
    private tournamentSelect(): Chromosome {
        const t0 = this.profile.enabled ? Date.now() : 0;
        const tournament: Chromosome[] = [];
        
        for (let i = 0; i < this.config.tournamentSize; i++) {
            const idx = Math.floor(Math.random() * this.population.length);
            tournament.push(this.population[idx]);
        }

        // Select best by Pareto rank
        tournament.sort((a, b) => {
            if (a.fitness.dominates(b.fitness)) return -1;
            if (b.fitness.dominates(a.fitness)) return 1;
            // Tie-break by surplus
            const diff = b.fitness.surplus.sub(a.fitness.surplus);
            return diff.isZero() ? 0 : (diff.isNegative() ? -1 : 1);
        });

        const sel = tournament[0];
        if (this.profile.enabled) {
            this.profile.timers.selectionMs += (Date.now() - t0);
            this.profile.counts.selections += 1;
        }
        return sel;
    }

    /**
     * Edge-preserving crossover
     */
    private crossover(parent1: Chromosome, parent2: Chromosome): Chromosome {
        const t0 = this.profile.enabled ? Date.now() : 0;
        // Path-set crossover: combine paths from both parents
        const childPaths: RouteHop[][] = [];
        const childRatios: number[] = [];

        // Take random subset from each parent
        const take1 = Math.random() > 0.5;
        const sourcePaths = take1 ? parent1.paths : parent2.paths;
        const otherPaths = take1 ? parent2.paths : parent1.paths;

        // Add 1-2 paths from primary parent
        const numFromPrimary = 1 + Math.floor(Math.random() * Math.min(2, sourcePaths.length));
        for (let i = 0; i < numFromPrimary && childPaths.length < this.config.maxSplitPaths; i++) {
            const idx = Math.floor(Math.random() * sourcePaths.length);
            childPaths.push([...sourcePaths[idx]]);
        }

        // Maybe add one from other parent
        if (Math.random() < 0.3 && childPaths.length < this.config.maxSplitPaths && otherPaths.length > 0) {
            const idx = Math.floor(Math.random() * otherPaths.length);
            childPaths.push([...otherPaths[idx]]);
        }

        // Recalculate split ratios with safety checks
        const ratios = new Array(childPaths.length).fill(0).map(() => Math.random() + 0.01); // Ensure > 0
        const sum = ratios.reduce((a, b) => a + b, 0);
        
        if (!isFinite(sum) || sum <= 0) {
            // Fallback to equal distribution
            for (let i = 0; i < childPaths.length; i++) {
                childRatios.push(1.0 / childPaths.length);
            }
        } else {
            for (let i = 0; i < childPaths.length; i++) {
                const ratio = ratios[i] / sum;
                childRatios.push(isFinite(ratio) ? ratio : (1.0 / childPaths.length));
            }
        }

        const child = {
            id: this.generateChromosomeId(),
            paths: childPaths,
            splitRatios: childRatios,
            fitness: this.createEmptyFitness(),
            feasible: this.checkFeasibility(childPaths)
        };
        if (this.profile.enabled) {
            this.profile.timers.crossoverMs += (Date.now() - t0);
            this.profile.counts.crossovers += 1;
        }
        return child;
    }

    /**
     * Mutation operator
     */
    private mutate(chromosome: Chromosome): Chromosome {
        const t0 = this.profile.enabled ? Date.now() : 0;
        const mutated: Chromosome = {
            ...chromosome,
            id: this.generateChromosomeId(),
            paths: chromosome.paths.map(p => [...p]),
            splitRatios: [...chromosome.splitRatios]
        };

        const mutationType = Math.random();

        if (mutationType < 0.4) {
            // Splice mutation: replace a hop
            this.spliceMutation(mutated);
        } else if (mutationType < 0.7) {
            // Split ratio mutation
            this.splitRatioMutation(mutated);
        } else {
            // Add/remove path
            this.pathMutation(mutated);
        }

        mutated.feasible = this.checkFeasibility(mutated.paths);
        if (this.profile.enabled) {
            this.profile.timers.mutationMs += (Date.now() - t0);
            this.profile.counts.mutations += 1;
        }
        return mutated;
    }

    /**
     * Splice mutation: replace a hop in a path
     */
    private spliceMutation(chromosome: Chromosome): void {
        if (chromosome.paths.length === 0) return;

        const pathIdx = Math.floor(Math.random() * chromosome.paths.length);
        const path = chromosome.paths[pathIdx];
        
        if (path.length < 2) return;

        const hopIdx = Math.floor(Math.random() * path.length);
        const hop = path[hopIdx];

        // Try to find alternative market for same edge
        const edgeKey = `${hop.fromToken}-${hop.toToken}`;
        const markets = this.marketsByEdge.get(edgeKey);

        if (markets && markets.length > 1) {
            const altMarkets = markets.filter(m => m.marketAddress !== hop.market.marketAddress);
            if (altMarkets.length > 0) {
                const newMarket = altMarkets[Math.floor(Math.random() * altMarkets.length)];
                path[hopIdx] = {
                    ...hop,
                    market: newMarket,
                    protocol: newMarket.protocol || "UniswapV2",
                    poolId: newMarket.marketAddress,
                    isSynthetic: (newMarket as any).isSynthetic || false
                };
            }
        }
    }

    /**
     * Split ratio mutation
     */
    private splitRatioMutation(chromosome: Chromosome): void {
        if (chromosome.splitRatios.length === 0) return;

        // Add small Gaussian noise
        const idx = Math.floor(Math.random() * chromosome.splitRatios.length);
        const noise = (Math.random() - 0.5) * 0.2; // ±10%
        chromosome.splitRatios[idx] = Math.max(0.01, Math.min(0.99, chromosome.splitRatios[idx] + noise));

        // Renormalize with safety checks
        const sum = chromosome.splitRatios.reduce((a, b) => a + b, 0);
        
        if (!isFinite(sum) || sum <= 0) {
            // Reset to equal distribution if invalid
            const equal = 1.0 / chromosome.splitRatios.length;
            chromosome.splitRatios = chromosome.splitRatios.map(() => equal);
        } else {
            chromosome.splitRatios = chromosome.splitRatios.map(r => {
                const normalized = r / sum;
                return isFinite(normalized) ? normalized : (1.0 / chromosome.splitRatios.length);
            });
        }
    }

    /**
     * Normalize split ratios safely (helper method)
     */
    /**
     * Ensure splitRatios has exactly one entry per path and sums to 1.
     * Pads missing entries and drops extras (which would otherwise cause the
     * evaluator to allocate only a prefix of the trade volume -> partial fill ->
     * negative surplus), then normalizes.
     */
    private alignSplitRatios(chromosome: Chromosome): void {
        const n = chromosome.paths.length;
        if (n === 0) {
            chromosome.splitRatios = [];
            return;
        }
        if (chromosome.splitRatios.length !== n) {
            const equal = 1.0 / n;
            const aligned: number[] = [];
            for (let i = 0; i < n; i++) {
                const r = chromosome.splitRatios[i];
                aligned.push(isFinite(r) && r > 0 ? r : equal);
            }
            chromosome.splitRatios = aligned;
        }
        this.normalizeSplitRatios(chromosome);
    }

    private normalizeSplitRatios(chromosome: Chromosome): void {
        if (chromosome.splitRatios.length === 0) return;

        const sum = chromosome.splitRatios.reduce((a, b) => a + b, 0);
        
        if (!isFinite(sum) || sum <= 0) {
            // Reset to equal distribution if invalid
            const equal = 1.0 / chromosome.splitRatios.length;
            chromosome.splitRatios = chromosome.splitRatios.map(() => equal);
        } else {
            chromosome.splitRatios = chromosome.splitRatios.map(r => {
                const normalized = r / sum;
                return isFinite(normalized) && normalized > 0 
                    ? normalized 
                    : (1.0 / chromosome.splitRatios.length);
            });
        }
    }

    /**
     * Path mutation: add or remove a path
     */
    private pathMutation(chromosome: Chromosome): void {
        if (Math.random() < 0.5 && chromosome.paths.length < this.config.maxSplitPaths) {
            // Add new random path
            const startToken = chromosome.paths[0]?.[0]?.fromToken;
            if (startToken) {
                const newPath = this.generateRandomPath(startToken);
                if (newPath) {
                    chromosome.paths.push(newPath);
                    chromosome.splitRatios.push(1.0 / (chromosome.paths.length));
                    
                    // Renormalize with safety
                    this.normalizeSplitRatios(chromosome);
                }
            }
        } else if (chromosome.paths.length > 1) {
            // Remove random path
            const idx = Math.floor(Math.random() * chromosome.paths.length);
            chromosome.paths.splice(idx, 1);
            chromosome.splitRatios.splice(idx, 1);
            
            // Renormalize with safety
            if (chromosome.splitRatios.length > 0) {
                this.normalizeSplitRatios(chromosome);
            }
        }
    }

    /**
     * Main GA optimization loop (anytime)
     * @param minBuyAmount - For sell orders: user's minimum acceptable output
     * @param orderKind - 'sell' or 'buy' (affects surplus calculation)
     * @param maxSellAmount - For buy orders: user's maximum acceptable input
     */
    async optimize(
        marketsByToken: MarketsByToken,
        startToken: string,
        tradeVolume: BigNumber,
        targetToken?: string,
        minBuyAmount?: BigNumber,
        orderKind?: 'sell' | 'buy',
        maxSellAmount?: BigNumber
    ): Promise<GAOptimizationResult> {
        const setupStartTime = Date.now();
        
        // MEMORY FIX: Properly clear old data to prevent leaks
        if (this.population && this.population.length > 0) {
            this.population.length = 0;  // Clear in-place, helps GC
        }
        if (this.paretoFront && this.paretoFront.length > 0) {
            this.paretoFront.length = 0;
        }
        if (this.candidateLog && this.candidateLog.length > 0) {
            this.candidateLog.length = 0;
        }
        
        this.generation = 0;
        this.evaluationCount = 0;
        this.currentTargetToken = targetToken ? targetToken.toLowerCase() : undefined;
        this.currentMinBuyAmount = minBuyAmount;
        this.currentOrderKind = orderKind;
        this.currentMaxSellAmount = maxSellAmount;
        if (this.profile.enabled) {
            this.profile.timers.fitnessEvalMs = 0;
            this.profile.timers.selectionMs = 0;
            this.profile.timers.crossoverMs = 0;
            this.profile.timers.mutationMs = 0;
            this.profile.timers.sortingMs = 0;
            this.profile.counts.fitnessEvals = 0;
            this.profile.counts.selections = 0;
            this.profile.counts.crossovers = 0;
            this.profile.counts.mutations = 0;
            this.profile.counts.sorts = 0;
        }

        // Normalize startToken for consistent graph lookups
        const normalizedStartToken = startToken.toLowerCase();

        // Build graph and seed population
        this.buildTokenGraph(marketsByToken);
        await this.seedPopulation(marketsByToken, normalizedStartToken);

        // Evaluate initial population (in parallel if available)
        // NOTE: This can take 500-1200ms on cold cache, so timer starts AFTER
        if (this.quoteService) {
            await this.evaluatePopulationParallel(this.population, tradeVolume, targetToken);
        } else {
            for (const individual of this.population) {
                individual.fitness = await this.evaluateFitness(individual, tradeVolume, targetToken);
            }
        }

        const setupTime = Date.now() - setupStartTime;
        logDebug(`GA setup completed in ${setupTime}ms`, { populationSize: this.population.length });

        // CRITICAL FIX: Include setup time in total budget
        // Previously, timer reset here hiding 500-1200ms of setup time
        // Now evolution timer starts from setupStartTime to include ALL processing
        const evolutionStartTime = setupStartTime; // Use same start time to include setup in budget

        // Handle empty population - return early with null bestChromosome
        if (this.population.length === 0) {
            const startInGraph = this.tokenGraph.has(startToken);
            const targetInGraph = this.currentTargetToken ? this.tokenGraph.has(this.currentTargetToken) : false;
            const reason = !startInGraph ? 'sell token not in graph' :
                           !targetInGraph ? 'buy token not in graph' :
                           'no multi-hop path exists (disconnected components)';

            logWarn("GA population is empty - no path found", {
                tokenGraphSize: this.tokenGraph.size,
                marketEdges: this.marketsByEdge.size,
                sellToken: startToken,
                buyToken: this.currentTargetToken,
                sellTokenInGraph: startInGraph,
                buyTokenInGraph: targetInGraph,
                sellTokenNeighbors: startInGraph ? this.tokenGraph.get(startToken)?.size : 0,
                buyTokenNeighbors: targetInGraph && this.currentTargetToken ? this.tokenGraph.get(this.currentTargetToken)?.size : 0,
                reason
            } as any);
            return {
                bestChromosome: null as any, // Explicitly null - caller must check
                paretoFront: [],
                generations: 0,
                convergenceTime: setupTime,
                totalEvaluations: 0,
                candidateLog: []
            };
        }

        // Log initial population (generation 0)
        if (this.config.logCandidates) {
            for (const ind of this.population) {
                if (!ind || !ind.fitness || !ind.feasible) continue;
                this.candidateLog.push({
                    gen: 0,
                    surplus: ind.fitness.surplus.toString(),
                    gasUnits: ind.fitness.gas.toString(),
                    feasible: true
                });
            }
        }

        // A deadline may expire before evolution. Select the best evaluated feasible seed.
        this.population.sort((a, b) => this.comparePlans(a, b));
        this.updateParetoFront();
        let bestEver: Chromosome = this.population[0];

        // Dynamic MIN_GENERATIONS based on remaining time budget
        // If setup already consumed most of the budget, skip or minimize evolution
        const elapsedAfterSetup = Date.now() - evolutionStartTime;
        const remainingBudget = this.config.timeBudgetMs - elapsedAfterSetup;

        // If we've already exceeded 80% of budget in setup, return best from initial population
        if (remainingBudget < this.config.timeBudgetMs * 0.2) {
            logDebug(`GA returning early - setup consumed ${elapsedAfterSetup}ms of ${this.config.timeBudgetMs}ms budget`);
            return {
                bestChromosome: bestEver,
                paretoFront: this.paretoFront,
                generations: 0,
                convergenceTime: elapsedAfterSetup,
                totalEvaluations: this.evaluationCount,
                candidateLog: this.candidateLog
            };
        }

        // Main evolution loop (anytime)
        while (
            this.generation < this.config.maxGenerations &&
            (Date.now() - evolutionStartTime) < this.config.timeBudgetMs
        ) {
            const nextGeneration: Chromosome[] = [];

            // Elitism: keep top performers
            const sortStart = this.profile.enabled ? Date.now() : 0;
            const sorted = [...this.population].sort((a, b) => this.comparePlans(a, b));
            if (this.profile.enabled) {
                this.profile.timers.sortingMs += (Date.now() - sortStart);
                this.profile.counts.sorts += 1;
            }
            
            for (let i = 0; i < Math.min(this.config.eliteCount, sorted.length); i++) {
                nextGeneration.push(sorted[i]);
            }

            // Generate offspring
            const offspringToEvaluate: Chromosome[] = [];
            while (nextGeneration.length + offspringToEvaluate.length < this.config.populationSize) {
                let offspring: Chromosome;

                if (Math.random() < this.config.crossoverRate) {
                    // Crossover
                    const parent1 = this.tournamentSelect();
                    const parent2 = this.tournamentSelect();
                    offspring = this.crossover(parent1, parent2);
                } else {
                    // Clone
                    offspring = { ...this.tournamentSelect() };
                    offspring.id = this.generateChromosomeId();
                }

                // Mutation
                if (Math.random() < this.config.mutationRate) {
                    offspring = this.mutate(offspring);
                }

                offspringToEvaluate.push(offspring);
            }

            // Evaluate all offspring in parallel
            if (this.quoteService) {
                await this.evaluatePopulationParallel(offspringToEvaluate, tradeVolume, targetToken);
            } else {
                for (const offspring of offspringToEvaluate) {
                    offspring.fitness = await this.evaluateFitness(offspring, tradeVolume, targetToken);
                }
            }

            // Add evaluated offspring to next generation
            nextGeneration.push(...offspringToEvaluate);

            this.population = nextGeneration;
            this.generation++;

            // Log this generation's population
            if (this.config.logCandidates) {
                for (const ind of this.population) {
                    if (!ind || !ind.fitness || !ind.feasible) continue;
                    this.candidateLog.push({
                        gen: this.generation,
                        surplus: ind.fitness.surplus.toString(),
                        gasUnits: ind.fitness.gas.toString(),
                        feasible: true
                    });
                }
            }

            // Update best
            const generationBest = [...this.population].sort((a, b) => this.comparePlans(a, b))[0];
            if (this.comparePlans(generationBest, bestEver) < 0) {
                bestEver = generationBest;
            }

            // Update Pareto front
            this.updateParetoFront();

            // Log progress
            if (this.generation % 10 === 0) {
                logDebug(`GA Generation ${this.generation}`, {
                    surplus: bestEver.fitness.surplus.toString(),
                    paretoSize: this.paretoFront.length,
                    evalCount: this.evaluationCount
                } as any);
            }

            // Check convergence
            if (this.config.earlyStop !== false && this.checkConvergence()) {
                logDebug("GA converged early", { gen: this.generation } as any);
                break;
            }
        }

        // Clear target token context after optimization completes
        this.currentTargetToken = undefined;

        const evolutionTime = Date.now() - evolutionStartTime;
        const totalTime = evolutionTime;

        logDebug("GA optimization completed", {
            gens: this.generation,
            evals: this.evaluationCount,
            setupMs: setupTime,
            evolutionMs: evolutionTime,
            totalMs: totalTime,
            surplus: bestEver.fitness.surplus.toString(),
            paretoSize: this.paretoFront.length
        } as any);

        return {
            bestChromosome: bestEver,
            paretoFront: this.paretoFront,
            generations: this.generation,
            convergenceTime: totalTime,
            totalEvaluations: this.evaluationCount,
            candidateLog: this.config.logCandidates ? this.candidateLog : undefined
        };
    }

    /**
     * Update Pareto front
     */
    private updateParetoFront(): void {
        this.paretoFront = [];

        for (const individual of this.population) {
            if (!individual.feasible) continue;

            let dominated = false;
            for (const other of this.population) {
                if (other.id === individual.id) continue;
                if (other.fitness.dominates(individual.fitness)) {
                    dominated = true;
                    break;
                }
            }

            if (!dominated) {
                this.paretoFront.push(individual);
            }
        }
    }

    // Track best surplus for early convergence detection
    private previousBestSurplus: BigNumber = BigNumber.from(0);
    private stagnantGenerations = 0;

    /**
     * Check convergence - now more aggressive for faster termination
     */
    private checkConvergence(): boolean {
        // Start checking at generation 2 (after MIN_GENERATIONS)
        if (this.generation < 2) return false;

        // Get current best surplus
        const currentBest = this.population
            .filter(c => c.feasible)
            .reduce((best, c) => c.fitness.surplus.gt(best) ? c.fitness.surplus : best, BigNumber.from(0));

        // Check if improvement is < 1% over previous best
        if (this.previousBestSurplus.gt(0)) {
            const improvement = currentBest.sub(this.previousBestSurplus);
            const threshold = this.previousBestSurplus.div(100); // 1% improvement threshold

            if (improvement.lte(threshold)) {
                this.stagnantGenerations++;
                // Exit if stagnant for 2+ generations
                if (this.stagnantGenerations >= 2) {
                    return true;
                }
            } else {
                this.stagnantGenerations = 0;
            }
        }

        this.previousBestSurplus = currentBest;

        // Also check variance-based convergence for population diversity
        const recent = this.population.slice(0, 5);
        const surpluses = recent
            .filter(c => c.feasible && c.fitness.surplus.gte(0))
            .map(c => parseFloat(ethers.utils.formatEther(c.fitness.surplus)));

        if (surpluses.length < 3) return false;

        const variance = this.calculateVariance(surpluses);
        if (!isFinite(variance)) return false;

        return variance < this.config.convergenceThreshold;
    }

    /**
     * Calculate variance
     */
    private calculateVariance(values: number[]): number {
        if (values.length === 0) return 0;
        
        const mean = values.reduce((a, b) => a + b, 0) / values.length;
        
        // Handle NaN in mean
        if (!isFinite(mean)) return 0;
        
        const squaredDiffs = values.map(v => {
            const diff = v - mean;
            return isFinite(diff) ? Math.pow(diff, 2) : 0;
        });
        
        const variance = squaredDiffs.reduce((a, b) => a + b, 0) / values.length;
        
        // Return safe value if variance is NaN
        return isFinite(variance) ? variance : 0;
    }

    /**
     * Convert best chromosome to CrossedMarketDetails
     */
    convertToCrossedMarket(
        chromosome: Chromosome,
        tokenAddress: string
    ): CrossedMarketDetails {
        // Take the primary path (highest ratio)
        const maxRatioIdx = chromosome.splitRatios.indexOf(
            Math.max(...chromosome.splitRatios)
        );
        const primaryPath = chromosome.paths[maxRatioIdx];

        return {
            profit: chromosome.fitness.surplus,
            volume: chromosome.fitness.surplus, // Will be recalculated
            tokenAddress,
            buyFromMarket: primaryPath[0].market as any,
            sellToMarket: primaryPath[primaryPath.length - 1].market as any,
            marketPairs: primaryPath.map((hop, idx) => ({
                market: hop.market,
                tokens: [hop.fromToken, hop.toToken]
            }))
        };
    }

    /**
     * Helper methods
     */
    private comparePlans(a: Chromosome, b: Chromosome): number {
        if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
        if (!a.fitness.surplus.eq(b.fitness.surplus)) return a.fitness.surplus.gt(b.fitness.surplus) ? -1 : 1;
        return a.fitness.gas.eq(b.fitness.gas) ? 0 : a.fitness.gas.lt(b.fitness.gas) ? -1 : 1;
    }

    private preparePlan(chromosome: Chromosome): void {
        if (!chromosome.feasible) return;
        const ratios = chromosome.splitRatios;
        if (!chromosome.paths.length || chromosome.paths.length !== ratios.length ||
            ratios.some(r => !Number.isFinite(r) || r <= 0 || r > 1) ||
            Math.abs(ratios.reduce((a, b) => a + b, 0) - 1) > 1e-6) {
            chromosome.feasible = false;
            return;
        }
        const merged = new Map<string, { path: RouteHop[]; ratio: number }>();
        chromosome.paths.forEach((path, i) => {
            const key = path.map(h => [h.protocol, h.poolId.toLowerCase(), h.fromToken.toLowerCase(), h.toToken.toLowerCase(), h.feeTier ?? 0].join(':')).join('/');
            const previous = merged.get(key);
            if (previous) previous.ratio += ratios[i];
            else merged.set(key, { path, ratio: ratios[i] });
        });
        const entries = [...merged.values()];
        const weights = entries.map(e => Math.floor(e.ratio * 10000 + 1e-8));
        weights[weights.length - 1] += 10000 - weights.reduce((a, b) => a + b, 0);
        if (weights.some(w => w <= 0)) { chromosome.feasible = false; return; }
        chromosome.paths = entries.map(e => [...e.path]);
        chromosome.splitRatios = weights.map(w => w / 10000);
        const touched = new Set<string>();
        for (const path of chromosome.paths) for (const hop of path) {
            const key = `${hop.protocol}:${hop.poolId.toLowerCase()}`;
            if (touched.has(key) && !this.config.evaluateJointPlan) {
                // Independent spot quotes cannot price state changes across shared pools.
                chromosome.feasible = false;
                return;
            }
            touched.add(key);
        }
    }

    private allocatedAmounts(chromosome: Chromosome, volume: BigNumber): BigNumber[] {
        let allocated = BigNumber.from(0);
        return chromosome.splitRatios.map((ratio, i) => {
            const amount = i + 1 === chromosome.splitRatios.length ? volume.sub(allocated) :
                volume.mul(Math.round(ratio * 10000)).div(10000);
            allocated = allocated.add(amount);
            return amount;
        });
    }

    private generateChromosomeId(): string {
        return `chr_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    }

    private createEmptyFitness(): FitnessVector {
        return {
            surplus: BigNumber.from(0),
            gas: BigNumber.from(0),
            slippage: BigNumber.from(0),
            risk: 0,
            dominates: () => false
        };
    }

    private createInfeasibleFitness(): FitnessVector {
        return {
            surplus: BigNumber.from(-1).mul(BigNumber.from(10).pow(18)),
            gas: BigNumber.from(10).pow(18),
            slippage: BigNumber.from(10000),
            risk: 100,
            dominates: () => false
        };
    }

    /**
     * Get configuration
     */
    getConfig(): GARouterConfig {
        return { ...this.config };
    }

    /**
     * Update configuration
     */
    updateConfig(newConfig: Partial<GARouterConfig>): void {
        this.config = { ...this.config, ...newConfig };
        logInfo("GA Router configuration updated", {
            updated: Object.keys(newConfig).join(',')
        } as any);
    }

    /**
     * Reset state
     */
    reset(): void {
        this.population = [];
        this.paretoFront = [];
        this.generation = 0;
        this.evaluationCount = 0;
        this.tokenGraph.clear();
        this.marketsByEdge.clear();
        this.currentTargetToken = undefined;
        // Reset convergence tracking
        this.previousBestSurplus = BigNumber.from(0);
        this.stagnantGenerations = 0;
        if (this.profile.enabled) {
            this.profile.timers.fitnessEvalMs = 0;
            this.profile.timers.selectionMs = 0;
            this.profile.timers.crossoverMs = 0;
            this.profile.timers.mutationMs = 0;
            this.profile.timers.sortingMs = 0;
            this.profile.counts.fitnessEvals = 0;
            this.profile.counts.selections = 0;
            this.profile.counts.crossovers = 0;
            this.profile.counts.mutations = 0;
            this.profile.counts.sorts = 0;
        }
        logInfo("GA Router reset");
    }

    /**
     * Get profiling summary (enabled via config.profileEnabled)
     */
    getProfilingSummary() {
        if (!this.profile.enabled) {
            return { enabled: false } as const;
        }
        const t = this.profile.timers;
        const c = this.profile.counts;
        return {
            enabled: true,
            timersMs: { ...t },
            counts: { ...c },
            avgEvalMs: c.fitnessEvals > 0 ? t.fitnessEvalMs / c.fitnessEvals : 0,
            avgSelectionMs: c.selections > 0 ? t.selectionMs / c.selections : 0,
            avgCrossoverMs: c.crossovers > 0 ? t.crossoverMs / c.crossovers : 0,
            avgMutationMs: c.mutations > 0 ? t.mutationMs / c.mutations : 0,
            avgSortMs: c.sorts > 0 ? t.sortingMs / c.sorts : 0,
        };
    }
}
