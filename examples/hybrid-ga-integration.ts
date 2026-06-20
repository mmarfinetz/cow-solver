/**
 * Example: Integrating Hybrid GA Engine with existing Arbitrage Bot
 * 
 * This demonstrates how to use the genetic algorithm-based routing
 * optimization as described in the CoW Protocol research paper.
 */

import { ethers, Wallet, providers, Contract, BigNumber } from "ethers";
import { FlashbotsBundleProvider } from "@flashbots/ethers-provider-bundle";
import { HybridGAEngine } from "../src/engines/HybridGAEngine";
import { DualDecompositionOptimizer } from "../src/engines/DualDecompositionOptimizer";
import { GeneticRouterEngine } from "../src/engines/GeneticRouterEngine";
import { CircuitBreaker } from "../src/utils/CircuitBreaker";
import { GasPriceManager } from "../src/utils/GasPriceManager";
import { UniswapV2EthPair } from "../src/UniswapV2EthPair";
import { MarketsByToken, CrossedMarketDetails } from "../src/types";
import { DEFAULT_THRESHOLDS } from "../src/config/thresholds";
import { WETH_ADDRESS } from "../src/addresses";
import { logInfo, logError } from "../src/utils/logger";

/**
 * Scenario 1: Drop-in replacement for Arbitrage.evaluateMarkets
 * 
 * The HybridGAEngine can directly replace your existing evaluation logic
 * with minimal changes to your architecture.
 */
async function scenario1_DropInReplacement() {
    logInfo("=== Scenario 1: Drop-in Replacement ===");

    // Setup (same as your existing code)
    const provider = new providers.JsonRpcProvider(process.env.JSON_RPC_URL);
    const wallet = new Wallet(process.env.PRIVATE_KEY!, provider);
    
    // Mock bundle executor contract (use your real one)
    const bundleExecutorContract = new Contract(
        process.env.BUNDLE_EXECUTOR_ADDRESS!,
        [], // ABI
        wallet
    );

    // Initialize utilities (same as existing)
    const circuitBreaker = new CircuitBreaker({
        maxFailures: 3,
        resetTimeoutMs: 60000,
        cooldownPeriodMs: 5000
    });

        const gasPriceManager = new GasPriceManager(provider, {
            maxFeePerGas: ethers.BigNumber.from("100000000000"), // 100 Gwei
            maxPriorityFeePerGas: ethers.BigNumber.from("2000000000"), // 2 Gwei
            minProfitMultiplier: 1.05,
            priorityFeePremium: 1.1
        });

    // Initialize Hybrid GA Engine
    const hybridEngine = new HybridGAEngine(
        wallet,
        provider,
        bundleExecutorContract,
        DEFAULT_THRESHOLDS,
        circuitBreaker,
        gasPriceManager,
        {
            useGA: true,
            gaTimeBudgetMs: 2000, // 2 seconds per evaluation
            minOrderSizeForGA: ethers.BigNumber.from(10).pow(18).mul(5), // 5 ETH
            adaptiveSelection: true, // Intelligently choose GA vs deterministic
            deterministicFallback: true // Always have a baseline
        }
    );

    // Fetch markets (same as existing)
    const marketsResult = await UniswapV2EthPair.getUniswapMarketsByToken(
        provider,
        [
            process.env.UNISWAP_V2_FACTORY!,
            process.env.SUSHISWAP_FACTORY!
        ],
        {} // impactAndFeeFuncs placeholder
    );
    const marketsByToken = marketsResult.marketsByToken;

    // Replace this:
    // const opportunities = await arbitrage.evaluateMarkets(marketsByToken);
    
    // With this:
    const opportunities = await hybridEngine.evaluateMarkets(
        marketsByToken,
        ethers.BigNumber.from(10).pow(18).mul(10) // 10 ETH order
    );

    logInfo("Found opportunities", {
        count: opportunities.length,
        profit: opportunities[0]?.profit || BigNumber.from(0)
    } as any);

    // Continue with execution as normal
    // await arbitrage.takeCrossedMarkets(opportunities, currentBlock, maxAttempts);

    return opportunities;
}

/**
 * Scenario 2: Use GA only for specific conditions
 * 
 * Run GA only when you detect fragmented liquidity or large orders,
 * otherwise use your fast deterministic method.
 */
async function scenario2_ConditionalGA() {
    logInfo("=== Scenario 2: Conditional GA Usage ===");

    const provider = new providers.JsonRpcProvider(process.env.JSON_RPC_URL);
    const wallet = new Wallet(process.env.PRIVATE_KEY!, provider);
    const bundleExecutorContract = new Contract(
        process.env.BUNDLE_EXECUTOR_ADDRESS!,
        [],
        wallet
    );

    const circuitBreaker = new CircuitBreaker({
        maxFailures: 3,
        resetTimeoutMs: 60000,
        cooldownPeriodMs: 5000
    });
    const gasPriceManager = new GasPriceManager(provider, {
        maxFeePerGas: ethers.BigNumber.from("100000000000"),
        maxPriorityFeePerGas: ethers.BigNumber.from("2000000000"),
        minProfitMultiplier: 1.05,
        priorityFeePremium: 1.1
    });

    // Separate engines for more control
    const dualOptimizer = new DualDecompositionOptimizer({
        maxIterations: 100,
        maxPathLength: 4,
        minProfitThreshold: ethers.BigNumber.from(10).pow(16)
    });

    const gaEngine = new GeneticRouterEngine(dualOptimizer, {
        populationSize: 64,
        maxGenerations: 100,
        timeBudgetMs: 3000,
        maxSplitPaths: 3 // Enable split-flow optimization
    });

    const marketsResult = await UniswapV2EthPair.getUniswapMarketsByToken(
        provider,
        [process.env.UNISWAP_V2_FACTORY!, process.env.SUSHISWAP_FACTORY!],
        {}
    );
    const marketsByToken = marketsResult.marketsByToken;

    const orderSize = ethers.BigNumber.from(10).pow(18).mul(20); // 20 ETH

    // Check if conditions warrant GA
    const shouldUseGA = checkIfGAWorthwhile(marketsByToken, orderSize);

    let opportunities: CrossedMarketDetails[];

    if (shouldUseGA) {
        logInfo("Using GA for this instance");
        
        // Run GA optimization
        const gaResult = await gaEngine.optimize(
            marketsByToken,
            WETH_ADDRESS,
            orderSize
        );

        // Check Pareto front for best trade-off
        const bestFromPareto = selectBestFromParetoFront(gaResult.paretoFront);
        
        opportunities = [
            gaEngine.convertToCrossedMarket(bestFromPareto, WETH_ADDRESS)
        ];

        logInfo("GA result", {
            surplus: gaResult.bestChromosome.fitness.surplus.toString(),
            gasUsed: gaResult.bestChromosome.fitness.gas.toString(),
            pathCount: gaResult.bestChromosome.paths.length,
            generationCount: gaResult.generations
        } as any);

    } else {
        logInfo("Using deterministic optimizer");
        
        // Fast deterministic path
        const dualResult = await dualOptimizer.optimize(marketsByToken);
        opportunities = dualOptimizer.convertPathsToCrossedMarkets(
            dualResult.optimalPaths
        );
    }

    return opportunities;
}

/**
 * Scenario 3: Advanced - Multi-objective Pareto optimization
 * 
 * Use the GA's Pareto front to select routes based on your
 * specific objectives (profit vs gas vs risk).
 */
async function scenario3_MultiObjectiveOptimization() {
    logInfo("=== Scenario 3: Multi-objective Optimization ===");

    const provider = new providers.JsonRpcProvider(process.env.JSON_RPC_URL);
    const wallet = new Wallet(process.env.PRIVATE_KEY!, provider);
    const bundleExecutorContract = new Contract(
        process.env.BUNDLE_EXECUTOR_ADDRESS!,
        [],
        wallet
    );

    const circuitBreaker = new CircuitBreaker({
        maxFailures: 3,
        resetTimeoutMs: 60000,
        cooldownPeriodMs: 5000
    });
    const gasPriceManager = new GasPriceManager(provider, {
        maxFeePerGas: ethers.BigNumber.from("100000000000"),
        maxPriorityFeePerGas: ethers.BigNumber.from("2000000000"),
        minProfitMultiplier: 1.05,
        priorityFeePremium: 1.1
    });

    const dualOptimizer = new DualDecompositionOptimizer();
    const gaEngine = new GeneticRouterEngine(dualOptimizer, {
        populationSize: 128, // Larger for better Pareto front
        maxGenerations: 150,
        timeBudgetMs: 5000
    });

    const marketsResult = await UniswapV2EthPair.getUniswapMarketsByToken(
        provider,
        [process.env.UNISWAP_V2_FACTORY!, process.env.SUSHISWAP_FACTORY!],
        {}
    );
    const marketsByToken = marketsResult.marketsByToken;

    // Run GA to get Pareto front
    const gaResult = await gaEngine.optimize(
        marketsByToken,
        WETH_ADDRESS,
        ethers.BigNumber.from(10).pow(18).mul(15)
    );

    logInfo("Pareto front analysis", {
        paretoSize: gaResult.paretoFront.length
    } as any);

    // Analyze trade-offs
    for (const chromosome of gaResult.paretoFront.slice(0, 5)) {
        logInfo("Pareto solution", {
            surplusValue: chromosome.fitness.surplus.toString(),
            gasUsed: chromosome.fitness.gas.toString(),
            slippageValue: chromosome.fitness.slippage.toString(),
            riskScore: chromosome.fitness.risk,
            pathCount: chromosome.paths.length,
            ratios: chromosome.splitRatios.map(r => `${(r * 100).toFixed(1)}%`).join(',')
        } as any);
    }

    // Select based on your criteria
    // Example: Prioritize high profit if gas is low
    const gasPrice = await provider.getGasPrice();
    const isLowGas = gasPrice.lt(ethers.BigNumber.from("50000000000")); // < 50 Gwei

    let selectedChromosome;
    if (isLowGas) {
        // When gas is low, maximize profit
        selectedChromosome = gaResult.paretoFront.reduce((best, current) => 
            current.fitness.surplus.gt(best.fitness.surplus) ? current : best
        );
        logInfo("Selected max-profit solution (low gas environment)");
    } else {
        // When gas is high, optimize for profit/gas ratio
        selectedChromosome = gaResult.paretoFront.reduce((best, current) => {
            const currentRatio = current.fitness.surplus.mul(1000).div(
                current.fitness.gas.add(1)
            );
            const bestRatio = best.fitness.surplus.mul(1000).div(
                best.fitness.gas.add(1)
            );
            return currentRatio.gt(bestRatio) ? current : best;
        });
        logInfo("Selected max-efficiency solution (high gas environment)");
    }

    const opportunity = gaEngine.convertToCrossedMarket(
        selectedChromosome,
        WETH_ADDRESS
    );

    return [opportunity];
}

/**
 * Scenario 4: Integration with existing EnhancedArbitrageEngine
 * 
 * Add GA as another layer in your existing engine stack.
 */
async function scenario4_EnhancedEngineIntegration() {
    logInfo("=== Scenario 4: Enhanced Engine Integration ===");

    // This shows how to add GA to your existing EnhancedArbitrageEngine
    
    const provider = new providers.JsonRpcProvider(process.env.JSON_RPC_URL);
    const wallet = new Wallet(process.env.PRIVATE_KEY!, provider);
    const bundleExecutorContract = new Contract(
        process.env.BUNDLE_EXECUTOR_ADDRESS!,
        [],
        wallet
    );

    const circuitBreaker = new CircuitBreaker({
        maxFailures: 3,
        resetTimeoutMs: 60000,
        cooldownPeriodMs: 5000
    });
    const gasPriceManager = new GasPriceManager(provider, {
        maxFeePerGas: ethers.BigNumber.from("100000000000"),
        maxPriorityFeePerGas: ethers.BigNumber.from("2000000000"),
        minProfitMultiplier: 1.05,
        priorityFeePremium: 1.1
    });

    // Your existing enhanced engine setup
    // const enhancedEngine = new EnhancedArbitrageEngine(...);

    // Add hybrid GA as an additional optimization layer
    const hybridEngine = new HybridGAEngine(
        wallet,
        provider,
        bundleExecutorContract,
        DEFAULT_THRESHOLDS,
        circuitBreaker,
        gasPriceManager
    );

    const marketsResult = await UniswapV2EthPair.getUniswapMarketsByToken(
        provider,
        [process.env.UNISWAP_V2_FACTORY!, process.env.SUSHISWAP_FACTORY!],
        {}
    );
    const marketsByToken = marketsResult.marketsByToken;

    // Parallel evaluation strategy
    const [
        // enhancedOpps,  // Your existing engine
        hybridOpps       // New GA engine
    ] = await Promise.all([
        // enhancedEngine.evaluateMarkets(marketsByToken),
        hybridEngine.evaluateMarkets(marketsByToken)
    ]);

    // Combine and deduplicate
    // const allOpportunities = [...enhancedOpps, ...hybridOpps];
    const allOpportunities = [...hybridOpps];
    
    // Sort by profit
    allOpportunities.sort((a, b) => b.profit.sub(a.profit).toNumber());

    logInfo("Combined results", {
        totalCount: allOpportunities.length,
        profit: allOpportunities[0]?.profit || BigNumber.from(0)
    } as any);

    return allOpportunities;
}

/**
 * Helper: Determine if GA is worthwhile for this instance
 */
function checkIfGAWorthwhile(
    marketsByToken: MarketsByToken,
    orderSize: ethers.BigNumber
): boolean {
    // Criteria from the paper:
    
    // 1. Order size large enough (gas overhead worth it)
    const MIN_ORDER_SIZE = ethers.BigNumber.from(10).pow(18).mul(5); // 5 ETH
    if (orderSize.lt(MIN_ORDER_SIZE)) {
        return false;
    }

    // 2. Liquidity fragmentation (multiple markets per token)
    const avgMarketsPerToken = Object.values(marketsByToken)
        .reduce((sum, markets) => sum + markets.length, 0) / 
        Object.keys(marketsByToken).length;
    
    if (avgMarketsPerToken < 2.5) {
        return false; // Not enough fragmentation
    }

    // 3. Enough markets for multi-hop
    const totalMarkets = Object.values(marketsByToken).flat().length;
    if (totalMarkets < 10) {
        return false;
    }

    return true;
}

/**
 * Helper: Select best solution from Pareto front
 */
function selectBestFromParetoFront(
    paretoFront: Array<{ fitness: any; [key: string]: any }>
): any {
    // Simple scalarization: weighted sum
    // In production, use more sophisticated selection
    
    const SURPLUS_WEIGHT = 0.7;
    const GAS_WEIGHT = 0.2;
    const RISK_WEIGHT = 0.1;

    let best = paretoFront[0];
    let bestScore = -Infinity;

    for (const solution of paretoFront) {
        // Normalize and combine objectives
        const surplusScore = solution.fitness.surplus.div(ethers.BigNumber.from(10).pow(16)).toNumber();
        const gasScore = -solution.fitness.gas.div(ethers.BigNumber.from(10).pow(6)).toNumber();
        const riskScore = -solution.fitness.risk;

        const totalScore = 
            SURPLUS_WEIGHT * surplusScore +
            GAS_WEIGHT * gasScore +
            RISK_WEIGHT * riskScore;

        if (totalScore > bestScore) {
            bestScore = totalScore;
            best = solution;
        }
    }

    return best;
}

/**
 * Performance comparison utility
 */
async function comparePerformance() {
    logInfo("=== Performance Comparison ===");

    const provider = new providers.JsonRpcProvider(process.env.JSON_RPC_URL);
    const wallet = new Wallet(process.env.PRIVATE_KEY!, provider);
    const bundleExecutorContract = new Contract(
        process.env.BUNDLE_EXECUTOR_ADDRESS!,
        [],
        wallet
    );

    const circuitBreaker = new CircuitBreaker({
        maxFailures: 3,
        resetTimeoutMs: 60000,
        cooldownPeriodMs: 5000
    });
    const gasPriceManager = new GasPriceManager(provider, {
        maxFeePerGas: ethers.BigNumber.from("100000000000"),
        maxPriorityFeePerGas: ethers.BigNumber.from("2000000000"),
        minProfitMultiplier: 1.05,
        priorityFeePremium: 1.1
    });

    const hybridEngine = new HybridGAEngine(
        wallet,
        provider,
        bundleExecutorContract,
        DEFAULT_THRESHOLDS,
        circuitBreaker,
        gasPriceManager
    );

    const marketsResult = await UniswapV2EthPair.getUniswapMarketsByToken(
        provider,
        [process.env.UNISWAP_V2_FACTORY!, process.env.SUSHISWAP_FACTORY!],
        {}
    );
    const marketsByToken = marketsResult.marketsByToken;

    // Run multiple evaluations
    const iterations = 10;
    for (let i = 0; i < iterations; i++) {
        await hybridEngine.evaluateMarkets(marketsByToken);
    }

    // Get statistics
    const stats = hybridEngine.getStats();
    
    logInfo("Performance statistics", {
        runs: stats.totalRuns,
        gaWinCount: stats.gaWins,
        dualWinCount: stats.dualWins,
        winRate: `${((stats.gaWins / Math.max(1, stats.gaWins + stats.dualWins)) * 100).toFixed(1)}%`,
        gaTime: `${stats.avgGATime.toFixed(0)}ms`,
        dualTime: `${stats.avgDualTime.toFixed(0)}ms`
    } as any);
}

/**
 * Main demonstration
 */
async function main() {
    try {
        // Run different scenarios
        logInfo("Starting Hybrid GA Integration Examples");

        // Uncomment scenarios to run:
        
        // await scenario1_DropInReplacement();
        // await scenario2_ConditionalGA();
        // await scenario3_MultiObjectiveOptimization();
        // await scenario4_EnhancedEngineIntegration();
        // await comparePerformance();

        logInfo("Examples completed successfully");

    } catch (error) {
        logError("Example execution failed", { error: error as Error });
        process.exit(1);
    }
}

// Export for use in other modules
export {
    scenario1_DropInReplacement,
    scenario2_ConditionalGA,
    scenario3_MultiObjectiveOptimization,
    scenario4_EnhancedEngineIntegration,
    comparePerformance
};

// Run if called directly
if (require.main === module) {
    main();
}

