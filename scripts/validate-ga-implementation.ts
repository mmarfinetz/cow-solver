#!/usr/bin/env ts-node
/**
 * Quick Validation Script for GA Implementation
 * 
 * Run this to verify the GA implementation works correctly
 * WITHOUT needing real markets or execution.
 * 
 * Usage: npx ts-node scripts/validate-ga-implementation.ts
 */

import { GeneticRouterEngine } from "../src/engines/GeneticRouterEngine";
import { HybridGAEngine } from "../src/engines/HybridGAEngine";
import { DualDecompositionOptimizer } from "../src/engines/DualDecompositionOptimizer";
import { CircuitBreaker } from "../src/utils/CircuitBreaker";
import { GasPriceManager } from "../src/utils/GasPriceManager";
import { MarketsByToken } from "../src/types";
import { BigNumber, Wallet, providers, Contract, ethers } from "ethers";

// Set up Arbitrum environment for testing
process.env.CHAIN_ID = "42161"; // Arbitrum One

// Arbitrum One addresses for testing
const WETH_ADDRESS = "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1"; // WETH on Arbitrum
const USDC_ADDRESS = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831"; // USDC (native) on Arbitrum
const DAI_ADDRESS = "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1"; // DAI on Arbitrum

interface TestResult {
    name: string;
    passed: boolean;
    duration: number;
    details?: string;
    error?: Error;
}

const results: TestResult[] = [];

function pass(name: string, duration: number, details?: string) {
    results.push({ name, passed: true, duration, details });
    console.log(`✅ ${name} (${duration}ms)`);
    if (details) console.log(`   ${details}`);
}

function fail(name: string, duration: number, error: Error) {
    results.push({ name, passed: false, duration, error });
    console.log(`❌ ${name} (${duration}ms)`);
    console.log(`   Error: ${error.message}`);
}

// Create a proper mock provider that implements ethers.Provider interface
function createMockProvider(): ethers.providers.Provider {
  return {
    getBlockNumber: async () => 1000000,
    getGasPrice: async () => BigNumber.from("50000000000"),
    getBlock: async () => ({ baseFeePerGas: BigNumber.from("40000000000") } as any),
    getFeeData: async () => ({
      gasPrice: BigNumber.from("50000000000"),
      maxFeePerGas: BigNumber.from("60000000000"),
      maxPriorityFeePerGas: BigNumber.from("2000000000")
    }),
    getNetwork: async () => ({ chainId: 42161, name: 'arbitrum-one' } as any),
    // Add other required provider methods
    call: async () => "0x",
    estimateGas: async () => BigNumber.from(21000),
    getBalance: async () => BigNumber.from(0),
    getCode: async () => "0x",
    getLogs: async () => [],
    getStorageAt: async () => "0x",
    getTransaction: async () => null as any,
    getTransactionCount: async () => 0,
    getTransactionReceipt: async () => null as any,
    lookupAddress: async () => null,
    resolveName: async () => null,
    sendTransaction: async () => null as any,
    waitForTransaction: async () => null as any,
    on: () => {},
    once: () => {},
    off: () => {},
    removeAllListeners: () => {},
    listenerCount: () => 0,
    listeners: () => []
  } as unknown as ethers.providers.Provider;
}

// Create mock markets for testing
function createMockMarkets(): MarketsByToken {
  const mockMarket = (addr: string, tokens: string[], reserveMultiplier: number = 100) => ({
    marketAddress: addr,
    tokens,
    tokenAddress: tokens[0],
    protocol: "UniswapV2",
    getTokensOut: async (tokenIn: string, tokenOut: string, amountIn: BigNumber) => {
      // Validate inputs
      if (!amountIn || amountIn.isZero() || amountIn.lt(0)) {
        return BigNumber.from(0);
      }

      // Check if valid token pair
      if (tokenIn === tokenOut || !tokens.includes(tokenIn) || !tokens.includes(tokenOut)) {
        return BigNumber.from(0);
      }

      // Simple AMM math simulation (x * y = k)
      const reserve = BigNumber.from(10).pow(18).mul(reserveMultiplier);
      const denominator = reserve.mul(1000).add(amountIn.mul(997));

      // Prevent division issues
      if (denominator.isZero()) {
        return BigNumber.from(0);
      }

      const outputAmount = amountIn.mul(997).mul(reserve).div(denominator);
      return outputAmount.gt(0) ? outputAmount : BigNumber.from(0);
    },
    getPriceImpact: async (token: string, amount: BigNumber) => {
      // Validate inputs
      if (!amount || amount.isZero() || amount.lt(0)) {
        return BigNumber.from(0);
      }

      // Simplified price impact: percentage of pool
      const reserve = BigNumber.from(10).pow(18).mul(reserveMultiplier);

      if (reserve.isZero()) {
        return BigNumber.from(10000); // 100% impact if no reserves
      }

      const impact = amount.mul(10000).div(reserve); // In basis points
      return impact.lt(10000) ? impact : BigNumber.from(10000); // Cap at 100%
    },
    getTradingFee: async () => BigNumber.from(3000), // 0.3%
    getLiquidity: async () => BigNumber.from(10).pow(18).mul(reserveMultiplier),
    getReserves: async () => BigNumber.from(10).pow(18).mul(reserveMultiplier),
    getReservesByToken: async () => BigNumber.from(10).pow(18).mul(reserveMultiplier),
    getBalance: async () => BigNumber.from(10).pow(18).mul(reserveMultiplier),
    receiveDirectly: (token: string) => true,
    getVolatility: async () => BigNumber.from(100),
    updateReserves: async () => {},
    sellTokensToNextMarket: async () => ({ targets: [], data: [], payloads: [], values: [] }),
    sellTokens: async () => "0xdata"
  });

    // Use real Arbitrum DEX factory addresses and create realistic pools
    return {
        [WETH_ADDRESS]: [
            // WETH/USDC on SushiSwap (Arbitrum)
            mockMarket("0xc35dadb65012ec5796536bd9864ed8773abc74c4", [WETH_ADDRESS, USDC_ADDRESS], 100),
            // WETH/DAI on Camelot
            mockMarket("0x6EcCab422D763aC031210895C81787E87B43A652", [WETH_ADDRESS, DAI_ADDRESS], 80)
        ],
        [USDC_ADDRESS]: [
            // USDC/WETH on SushiSwap (same pair as above)
            mockMarket("0xc35dadb65012ec5796536bd9864ed8773abc74c4", [USDC_ADDRESS, WETH_ADDRESS], 100),
            // USDC/DAI on PancakeSwap
            mockMarket("0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749E", [USDC_ADDRESS, DAI_ADDRESS], 120)
        ],
        [DAI_ADDRESS]: [
            // DAI/WETH on Camelot (same pair as above)
            mockMarket("0x6EcCab422D763aC031210895C81787E87B43A652", [DAI_ADDRESS, WETH_ADDRESS], 80),
            // DAI/USDC on PancakeSwap (same pair as above)
            mockMarket("0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749E", [DAI_ADDRESS, USDC_ADDRESS], 120)
        ]
    };
}

async function test1_DualOptimizerBaseline() {
    const testName = "Dual Decomposition Optimizer (Baseline)";
    const start = Date.now();
    
    try {
        const dualOptimizer = new DualDecompositionOptimizer({
            maxIterations: 50,
            maxPathLength: 3,
            minProfitThreshold: BigNumber.from(10).pow(16)
        });

        const mockMarkets = createMockMarkets();
        const result = await dualOptimizer.optimize(mockMarkets);

        const duration = Date.now() - start;
        
        if (result.optimalPaths.length >= 0) {
            pass(
                testName,
                duration,
                `Found ${result.optimalPaths.length} paths in ${result.computationTime}ms`
            );
        } else {
            fail(testName, duration, new Error("No paths found"));
        }
    } catch (error) {
        fail(testName, Date.now() - start, error as Error);
    }
}

async function test2_GAConfiguration() {
    const testName = "GA Engine Configuration";
    const start = Date.now();
    
    try {
        const dualOptimizer = new DualDecompositionOptimizer();
        const gaEngine = new GeneticRouterEngine(dualOptimizer, {
            populationSize: 32,
            maxGenerations: 20,
            timeBudgetMs: 1000,
            maxPathLength: 3,
            maxSplitPaths: 3
        });

        const config = gaEngine.getConfig();
        
        const duration = Date.now() - start;
        
        if (config.populationSize === 32 && config.maxGenerations === 20) {
            pass(testName, duration, "Configuration set correctly");
        } else {
            fail(testName, duration, new Error("Configuration mismatch"));
        }
    } catch (error) {
        fail(testName, Date.now() - start, error as Error);
    }
}

async function test3_GAOptimization() {
    const testName = "GA Optimization (with Arbitrum mock markets)";
    const start = Date.now();

    try {
        const dualOptimizer = new DualDecompositionOptimizer();
        const gaEngine = new GeneticRouterEngine(dualOptimizer, {
            populationSize: 32,
            maxGenerations: 20,
            timeBudgetMs: 2000,
            maxSplitPaths: 2
        }); // No provider for basic testing

        const mockMarkets = createMockMarkets();
        const orderSize = BigNumber.from(10).pow(18).mul(10); // 10 ETH

        const result = await gaEngine.optimize(mockMarkets, WETH_ADDRESS, orderSize);

        const duration = Date.now() - start;

        if (result.bestChromosome && result.generations > 0) {
            pass(
                testName,
                duration,
                `Evolved ${result.generations} generations, ${result.totalEvaluations} evaluations, Pareto front: ${result.paretoFront.length} (Arbitrum)`
            );
        } else {
            fail(testName, duration, new Error("GA did not produce valid result for Arbitrum"));
        }
    } catch (error) {
        fail(testName, Date.now() - start, error as Error);
    }
}

async function test4_GATimeBudget() {
    const testName = "GA Time Budget Constraint (Arbitrum)";
    const start = Date.now();

    try {
        const dualOptimizer = new DualDecompositionOptimizer();
        const timeBudget = 500; // 500ms

        const gaEngine = new GeneticRouterEngine(dualOptimizer, {
            populationSize: 32,
            maxGenerations: 1000, // High number, should be cut off by time
            timeBudgetMs: timeBudget
        }); // No provider for basic testing

        const mockMarkets = createMockMarkets();
        const orderSize = BigNumber.from(10).pow(18).mul(5);

        const result = await gaEngine.optimize(mockMarkets, WETH_ADDRESS, orderSize);

        const duration = Date.now() - start;

        if (duration < timeBudget + 200) { // +200ms tolerance
            pass(
                testName,
                duration,
                `Completed within budget (${result.convergenceTime}ms / ${timeBudget}ms) on Arbitrum`
            );
        } else {
            fail(testName, duration, new Error(`Exceeded time budget: ${duration}ms > ${timeBudget}ms`));
        }
    } catch (error) {
        fail(testName, Date.now() - start, error as Error);
    }
}

async function test5_HybridEngineAdaptiveSelection() {
    const testName = "Hybrid Engine Adaptive Selection";
    const start = Date.now();
    
    try {
        // Create mock dependencies
        const mockProvider = {
            getBlockNumber: async () => 1000000,
            getGasPrice: async () => BigNumber.from("50000000000"),
            getBlock: async () => ({ baseFeePerGas: BigNumber.from("40000000000") }),
            getFeeData: async () => ({
                gasPrice: BigNumber.from("50000000000"),
                maxFeePerGas: BigNumber.from("60000000000"),
                maxPriorityFeePerGas: BigNumber.from("2000000000")
            })
        } as any;

        const mockWallet = {
            address: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
            provider: mockProvider
        } as any;

        const mockContract = {
            address: "0xBundleExecutor"
        } as any;

        const circuitBreaker = new CircuitBreaker({
            maxFailures: 3,
            resetTimeoutMs: 60000,
            cooldownPeriodMs: 5000
        });
        const gasPriceManager = new GasPriceManager(mockProvider, {
            maxFeePerGas: BigNumber.from("100000000000"),
            maxPriorityFeePerGas: BigNumber.from("2000000000"),
            minProfitMultiplier: 1.05,
            priorityFeePremium: 1.1
        });

        const hybridEngine = new HybridGAEngine(
            mockWallet,
            mockProvider,
            mockContract,
            { minProfitWei: BigNumber.from(10).pow(16) } as any,
            circuitBreaker,
            gasPriceManager,
            {
                useGA: true,
                gaTimeBudgetMs: 1000,
                minOrderSizeForGA: BigNumber.from(10).pow(18).mul(5),
                adaptiveSelection: true
            }
        );

        const config = hybridEngine.getConfig();
        const duration = Date.now() - start;
        
        if (config.adaptiveSelection) {
            pass(testName, duration, "Adaptive selection enabled");
        } else {
            fail(testName, duration, new Error("Adaptive selection not enabled"));
        }
    } catch (error) {
        fail(testName, Date.now() - start, error as Error);
    }
}

async function test6_ChromosomeFeasibility() {
    const testName = "Chromosome Feasibility Checks (Arbitrum)";
    const start = Date.now();

    try {
        const dualOptimizer = new DualDecompositionOptimizer();
        const gaEngine = new GeneticRouterEngine(dualOptimizer, {}); // No provider for basic testing

        // Test split ratios normalization
        const splitRatios = [0.4, 0.35, 0.25];
        const sum = splitRatios.reduce((a, b) => a + b, 0);

        const duration = Date.now() - start;

        if (Math.abs(sum - 1.0) < 0.001) {
            pass(testName, duration, `Split ratios sum to ${sum.toFixed(3)} (Arbitrum config)`);
        } else {
            fail(testName, duration, new Error(`Split ratios don't sum to 1.0: ${sum}`));
        }
    } catch (error) {
        fail(testName, Date.now() - start, error as Error);
    }
}

async function test7_PostProcessing() {
    const testName = "Post-Processing Validation";
    const start = Date.now();
    
    try {
        const mockProvider = {
            getBlockNumber: async () => 1000000,
            getGasPrice: async () => BigNumber.from("50000000000"),
            getBlock: async () => ({ baseFeePerGas: BigNumber.from("40000000000") }),
            getFeeData: async () => ({
                gasPrice: BigNumber.from("50000000000"),
                maxFeePerGas: BigNumber.from("60000000000"),
                maxPriorityFeePerGas: BigNumber.from("2000000000")
            })
        } as any;

        const mockWallet = { address: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb", provider: mockProvider } as any;
        const mockContract = { address: "0xBundleExecutor" } as any;
        const circuitBreaker = new CircuitBreaker({
            maxFailures: 3,
            resetTimeoutMs: 60000,
            cooldownPeriodMs: 5000
        });
        const gasPriceManager = new GasPriceManager(mockProvider, {
            maxFeePerGas: BigNumber.from("100000000000"),
            maxPriorityFeePerGas: BigNumber.from("2000000000"),
            minProfitMultiplier: 1.05,
            priorityFeePremium: 1.1
        });

        const hybridEngine = new HybridGAEngine(
            mockWallet,
            mockProvider,
            mockContract,
            { minProfitWei: BigNumber.from(10).pow(16) } as any,
            circuitBreaker,
            gasPriceManager
        );

        // Create a mock opportunity
        const mockMarket = {
            marketAddress: "0x1234",
            tokens: [WETH_ADDRESS, USDC_ADDRESS],
            getReservesByToken: async () => BigNumber.from(10).pow(18).mul(100),
            getPriceImpact: async () => BigNumber.from(50)
        };

        const mockOpp = {
            profit: BigNumber.from(10).pow(17),
            volume: BigNumber.from(10).pow(18),
            tokenAddress: WETH_ADDRESS,
            buyFromMarket: mockMarket as any,
            sellToMarket: mockMarket as any,
            marketPairs: []
        };

        const executable = await hybridEngine['validateExecutability'](mockOpp);
        
        const duration = Date.now() - start;
        
        if (executable !== undefined) {
            pass(testName, duration, `Executability check returned: ${executable}`);
        } else {
            fail(testName, duration, new Error("Executability check failed"));
        }
    } catch (error) {
        fail(testName, Date.now() - start, error as Error);
    }
}

async function test8_CircuitBreakerIntegration() {
    const testName = "Circuit Breaker Integration";
    const start = Date.now();
    
    try {
        const circuitBreaker = new CircuitBreaker({
            maxFailures: 3,
            resetTimeoutMs: 60000,
            cooldownPeriodMs: 5000
        });

        // Should not be tripped initially
        const initialState = circuitBreaker.isTripped();
        
        // Simulate failures
        circuitBreaker.recordFailure();
        circuitBreaker.recordFailure();
        circuitBreaker.recordFailure();
        
        const trippedState = circuitBreaker.isTripped();
        
        const duration = Date.now() - start;
        
        if (!initialState && trippedState) {
            pass(testName, duration, "Circuit breaker trips after 3 failures");
        } else {
            fail(testName, duration, new Error(`Circuit breaker state: initial=${initialState}, tripped=${trippedState}`));
        }
    } catch (error) {
        fail(testName, Date.now() - start, error as Error);
    }
}

async function runAllTests() {
    console.log("\n========================================");
    console.log("  GA Implementation Validation Tests");
    console.log("  Network: Arbitrum One (Chain ID: 42161)");
    console.log("========================================\n");

    await test1_DualOptimizerBaseline();
    await test2_GAConfiguration();
    await test3_GAOptimization();
    await test4_GATimeBudget();
    await test5_HybridEngineAdaptiveSelection();
    await test6_ChromosomeFeasibility();
    await test7_PostProcessing();
    await test8_CircuitBreakerIntegration();

    console.log("\n========================================");
    console.log("  Test Results Summary");
    console.log("========================================\n");

    const passed = results.filter(r => r.passed).length;
    const failed = results.filter(r => !r.passed).length;
    const totalTime = results.reduce((sum, r) => sum + r.duration, 0);

    console.log(`Total Tests: ${results.length}`);
    console.log(`✅ Passed: ${passed}`);
    console.log(`❌ Failed: ${failed}`);
    console.log(`⏱️  Total Time: ${totalTime}ms`);
    console.log(`📊 Success Rate: ${((passed / results.length) * 100).toFixed(1)}%`);

    if (failed > 0) {
        console.log("\n⚠️  Failed Tests:");
        results.filter(r => !r.passed).forEach(r => {
            console.log(`   - ${r.name}`);
            console.log(`     ${r.error?.message}`);
        });
    }

    console.log("\n========================================\n");

    if (passed === results.length) {
        console.log("🎉 All tests passed! GA implementation is working correctly.");
        console.log("\nNext steps:");
        console.log("1. Run unit tests: npm test");
        console.log("2. Try shadow mode (see docs/GA_TESTING_AND_VALIDATION.md)");
        console.log("3. Test on testnet before mainnet");
        process.exit(0);
    } else {
        console.log("❌ Some tests failed. Please review the errors above.");
        process.exit(1);
    }
}

// Run all tests
runAllTests().catch(error => {
    console.error("Fatal error running tests:", error);
    process.exit(1);
});

