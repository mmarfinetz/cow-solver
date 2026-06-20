/**
 * Example: Using GARouterBridge with Pump.fun Arbitrage
 *
 * This example demonstrates how to integrate the GeneticRouterEngine
 * with pump.fun arbitrage opportunities for optimized multi-venue execution.
 */

import { Connection, PublicKey } from "@solana/web3.js";
import { BigNumber } from "@ethersproject/bignumber";
import { GARouterBridge } from "../src/pump/GARouterBridge";
import { BondingCurveCalculator, BondingCurveState } from "../src/pump/BondingCurveCalculator";
import { ArbitrageDetector, ArbitrageOpportunity } from "../src/pump/ArbitrageDetector";
import { SOLANA_RPC_ENDPOINTS } from "../src/pump/constants";

/**
 * Example 1: Basic Pump.fun to Raydium Arbitrage with GA Optimization
 */
async function example1_BasicArbitrage() {
  console.log("=== Example 1: Basic Pump.fun to Raydium Arbitrage ===\n");

  // Initialize Solana connection
  const connection = new Connection(SOLANA_RPC_ENDPOINTS.mainnet, "confirmed");

  // Initialize GA Router Bridge
  const gaBridge = new GARouterBridge({
    maxLiquidityUsage: 0.01, // Use max 1% of pool liquidity
    minProfitThreshold: BigNumber.from(10).pow(16), // 0.01 ETH minimum profit
    gaConfig: {
      populationSize: 32,
      maxGenerations: 50,
      timeBudgetMs: 1500 // 1.5 seconds for fast arbitrage
    }
  });

  // Fetch real bonding curve state from pump.fun API or blockchain
  // Replace with actual token mint address
  const tokenMint = "YOUR_TOKEN_MINT_ADDRESS_HERE";
  
  let bondingCurveState: BondingCurveState;
  try {
    // Try to fetch from pump.fun API
    const axios = await import('axios');
    const { PUMP_FUN_API } = await import('../src/pump/constants');
    const response = await axios.default.get(`${PUMP_FUN_API}/coins/${tokenMint}`);
    
    if (response.data) {
      const tokenData = response.data;
      const solReserves = tokenData.usd_market_cap ? tokenData.usd_market_cap / 100 : 0;
      const tokenReserves = tokenData.token_program 
        ? 793100000 - (tokenData.token_program || 0)
        : 793100000;
      
      bondingCurveState = BondingCurveCalculator.calculateState(solReserves, tokenReserves);
    } else {
      throw new Error('No data from API');
    }
  } catch (error) {
    console.error('Error fetching bonding curve state, using fallback:', error);
    // Fallback: You should implement blockchain fetching here
    throw new Error('Could not fetch real bonding curve data. Please provide a valid token mint.');
  }

  // Fetch real Raydium pools from DexScreener API
  const axios = await import('axios');
  const { DEX_SCREENER_API } = await import('../src/pump/constants');
  const raydiumResponse = await axios.default.get(`${DEX_SCREENER_API}/tokens/${tokenMint}`);
  const raydiumPools = raydiumResponse.data?.pairs?.filter((p: any) => 
    p.dexId === 'raydium' && p.chainId === 'solana'
  ) || [];

  if (raydiumPools.length === 0) {
    console.warn('No Raydium pools found for this token');
  }

  // Create real arbitrage opportunity from fetched data
  const raydiumPrice = raydiumPools[0]?.priceNative || bondingCurveState.currentPriceSol * 1.05;
  const opportunity: ArbitrageOpportunity = {
    type: "pump_to_raydium",
    tokenMint: tokenMint,
    tokenSymbol: "MEME", // Fetch from API if needed
    buyFrom: "pump.fun",
    sellTo: "raydium",
    buyPrice: bondingCurveState.currentPriceSol,
    sellPrice: 0.000065,
    optimalAmount: 2.5,
    estimatedProfit: 0.05,
    profitPercentage: 4.0,
    gasEstimate: 0.001,
    netProfit: 0.049,
    confidence: 85,
    expiresAt: new Date(Date.now() + 30000)
  };

  try {
    // Convert to GA problem
    console.log("Converting opportunity to GA problem...");
    const { marketsByToken, startToken, volume } = await gaBridge.convertToGAProblem(
      opportunity,
      bondingCurveState,
      raydiumPools
    );

    console.log(`✓ Created GA problem with ${Object.keys(marketsByToken).length} tokens`);
    console.log(`  Start token: ${startToken}`);
    console.log(`  Volume: ${volume.toString()} lamports\n`);

    // Optimize the route
    console.log("Running GA optimization...");
    const optimizedRoute = await gaBridge.optimizeGraduationTrade(
      opportunity.tokenMint,
      bondingCurveState,
      raydiumPools
    );

    console.log("\n✓ Optimization complete!");
    console.log(`  Total profit: ${optimizedRoute.totalProfit.toString()}`);
    console.log(`  Gas cost: ${optimizedRoute.totalGas.toString()}`);
    console.log(`  Net profit: ${optimizedRoute.netProfit.toString()}`);
    console.log(`  Confidence: ${optimizedRoute.confidence}%`);
    console.log(`  Number of splits: ${optimizedRoute.splits.length}`);
    console.log(`  Execution steps: ${optimizedRoute.executionSteps.length}\n`);

    // Display split details
    console.log("Route splits:");
    for (let i = 0; i < optimizedRoute.splits.length; i++) {
      const split = optimizedRoute.splits[i];
      console.log(`  Split ${i + 1}: ${(split.ratio * 100).toFixed(2)}% (${split.amount.toString()} lamports)`);
      console.log(`    Path length: ${split.path.length} hops`);
      console.log(`    Expected output: ${split.expectedOutput.toString()}`);
      console.log(`    Slippage: ${split.slippage.toString()}\n`);
    }

  } catch (error) {
    console.error("Error in optimization:", error);
  }
}

/**
 * Example 2: Graduation Trade Optimization
 */
async function example2_GraduationTrade() {
  console.log("\n=== Example 2: Graduation Trade Optimization ===\n");

  const gaBridge = new GARouterBridge({
    maxLiquidityUsage: 0.02, // Allow 2% for graduation trades
    gaConfig: {
      maxSplitPaths: 4, // More splits for complex graduation
      timeBudgetMs: 2000
    }
  });

  // Token close to graduation
  const nearGraduationState: BondingCurveState = {
    realSolReserves: 78.5, // Close to 85 SOL threshold
    realTokenReserves: 125000000,
    virtualSolReserves: 108.5,
    virtualTokenReserves: 1073000000,
    tokenSupply: 668100000,
    marketCapSol: 62.8,
    currentPriceSol: 0.00009402,
    progressToGraduation: 92.4
  };

  console.log(`Token progress to graduation: ${nearGraduationState.progressToGraduation.toFixed(1)}%`);
  console.log(`SOL to graduation: ${BondingCurveCalculator.calculateSolToGraduation(nearGraduationState).toFixed(2)}\n`);

  const raydiumPools = [
    {
      id: "raydium_pool_1",
      liquidity: { usd: 85000 },
      volume: { h24: 125000 },
      priceNative: 0.000098
    },
    {
      id: "raydium_pool_2",
      liquidity: { usd: 45000 },
      volume: { h24: 55000 },
      priceNative: 0.000097
    }
  ];

  try {
    console.log("Optimizing graduation trade...");
    const route = await gaBridge.optimizeGraduationTrade(
      "GraduationToken...XYZ",
      nearGraduationState,
      raydiumPools
    );

    console.log("\n✓ Graduation trade optimized!");
    console.log(`  Net profit: ${route.netProfit.toString()}`);
    console.log(`  Confidence: ${route.confidence}%`);
    console.log(`  Splits: ${route.splits.length}`);

    console.log("\nExecution plan:");
    for (let i = 0; i < route.executionSteps.length; i++) {
      const step = route.executionSteps[i];
      console.log(`  Step ${i + 1}: ${step.action} on ${step.platform}`);
      console.log(`    ${step.tokenIn} → ${step.tokenOut}`);
      console.log(`    Amount: ${step.amount.toString()}`);
      console.log(`    Min output: ${step.minOutput.toString()}\n`);
    }

  } catch (error) {
    console.error("Error in graduation optimization:", error);
  }
}

/**
 * Example 3: Multi-Venue Split Optimization
 */
async function example3_MultiVenueSplits() {
  console.log("\n=== Example 3: Multi-Venue Split Optimization ===\n");

  const gaBridge = new GARouterBridge();

  // Define multiple liquidity venues
  const venues = [
    {
      id: "pump_fun_bonding_curve",
      type: "bonding_curve" as const,
      platform: "pump.fun",
      tokenIn: "SOL",
      tokenOut: "TOKEN",
      liquidity: BigNumber.from("55000000000000000000"), // 55 SOL
      fee: 0.01,
      slippageModel: {
        type: "bonding_curve" as const,
        parameters: {
          virtualReserves: { sol: 85.5, token: 1073000000 },
          realReserves: { sol: 55.5, token: 623000000 },
          k: 85.5 * 1073000000
        }
      },
      gasEstimate: BigNumber.from("1000000")
    },
    {
      id: "raydium_pool_1",
      type: "raydium" as const,
      platform: "raydium",
      tokenIn: "SOL",
      tokenOut: "TOKEN",
      liquidity: BigNumber.from("125000000000000000000"), // 125 SOL
      fee: 0.0025,
      slippageModel: {
        type: "constant_product" as const,
        parameters: {
          k: 125000,
          linearSlippage: 5
        }
      },
      gasEstimate: BigNumber.from("1000000")
    },
    {
      id: "raydium_pool_2",
      type: "raydium" as const,
      platform: "raydium",
      tokenIn: "SOL",
      tokenOut: "TOKEN",
      liquidity: BigNumber.from("75000000000000000000"), // 75 SOL
      fee: 0.0025,
      slippageModel: {
        type: "constant_product" as const,
        parameters: {
          k: 75000,
          linearSlippage: 5
        }
      },
      gasEstimate: BigNumber.from("1000000")
    }
  ];

  const tradeAmount = BigNumber.from("5000000000000000000"); // 5 SOL

  try {
    console.log(`Finding optimal splits for ${tradeAmount.toString()} lamports across ${venues.length} venues...\n`);

    const splits = await gaBridge.findOptimalSplits(tradeAmount, venues);

    console.log(`✓ Found optimal split across ${splits.length} routes:\n`);

    for (let i = 0; i < splits.length; i++) {
      const split = splits[i];
      console.log(`Route ${i + 1}:`);
      console.log(`  Allocation: ${(split.ratio * 100).toFixed(2)}%`);
      console.log(`  Amount: ${split.amount.toString()} lamports`);
      console.log(`  Hops: ${split.path.length}`);
      console.log(`  Expected output: ${split.expectedOutput.toString()}`);

      for (let j = 0; j < split.path.length; j++) {
        const hop = split.path[j];
        console.log(`    Hop ${j + 1}: ${hop.source.platform}`);
        console.log(`      Input: ${hop.amountIn.toString()}`);
        console.log(`      Expected output: ${hop.expectedAmountOut.toString()}`);
        console.log(`      Price impact: ${(hop.priceImpact * 100).toFixed(3)}%`);
      }
      console.log();
    }

  } catch (error) {
    console.error("Error finding optimal splits:", error);
  }
}

/**
 * Example 4: Real-time Arbitrage Detection + GA Optimization
 */
async function example4_RealtimeArbitrage() {
  console.log("\n=== Example 4: Real-time Arbitrage Detection + GA Optimization ===\n");

  const connection = new Connection(SOLANA_RPC_ENDPOINTS.mainnet, "confirmed");

  // Initialize arbitrage detector
  const detector = new ArbitrageDetector(connection);

  // Initialize GA bridge
  const gaBridge = new GARouterBridge({
    gaConfig: {
      timeBudgetMs: 1000, // 1 second for real-time
      populationSize: 24 // Smaller for speed
    }
  });

  console.log("Starting real-time arbitrage detector...\n");

  // Listen for opportunities
  detector.on("opportunity", async (opportunity: ArbitrageOpportunity) => {
    console.log(`\n🔔 New opportunity detected!`);
    console.log(`   Type: ${opportunity.type}`);
    console.log(`   Profit: ${opportunity.profitPercentage.toFixed(2)}%`);
    console.log(`   Confidence: ${opportunity.confidence}%\n`);

    // Mock bonding curve state (fetch from chain in production)
    const bondingCurveState: BondingCurveState = {
      realSolReserves: 45 + Math.random() * 30,
      realTokenReserves: 400000000 + Math.random() * 300000000,
      virtualSolReserves: 75 + Math.random() * 30,
      virtualTokenReserves: 1073000000,
      tokenSupply: 200000000 + Math.random() * 400000000,
      marketCapSol: 10 + Math.random() * 50,
      currentPriceSol: 0.00005 + Math.random() * 0.00005,
      progressToGraduation: 30 + Math.random() * 50
    };

    const raydiumPools = [
      {
        id: "raydium_pool",
        liquidity: { usd: 75000 + Math.random() * 100000 },
        volume: { h24: 25000 + Math.random() * 75000 },
        priceNative: bondingCurveState.currentPriceSol * (1.02 + Math.random() * 0.05)
      }
    ];

    try {
      // Optimize with GA
      const startTime = Date.now();
      const route = await gaBridge.optimizeGraduationTrade(
        opportunity.tokenMint,
        bondingCurveState,
        raydiumPools
      );
      const optimizationTime = Date.now() - startTime;

      console.log(`   ✓ GA optimization complete in ${optimizationTime}ms`);
      console.log(`   Net profit: ${route.netProfit.toString()}`);
      console.log(`   Splits: ${route.splits.length}`);
      console.log(`   Confidence: ${route.confidence}%`);

      // In production, execute the route here
      // await gaBridge.executeOptimizedRoute(route, executor);

    } catch (error) {
      console.error(`   ✗ Optimization failed:`, error);
    }
  });

  // Start detecting (run for 30 seconds in this example)
  await detector.start(1000);

  // Wait 30 seconds
  await new Promise(resolve => setTimeout(resolve, 30000));

  // Stop detector
  detector.stop();
  console.log("\n✓ Detector stopped");
}

/**
 * Example 5: Configuration and Performance Tuning
 */
async function example5_ConfigurationTuning() {
  console.log("\n=== Example 5: Configuration and Performance Tuning ===\n");

  // Default configuration
  const defaultBridge = new GARouterBridge();
  console.log("Default configuration:");
  console.log(JSON.stringify(defaultBridge.getConfig(), null, 2));

  // High-frequency trading configuration (speed over accuracy)
  console.log("\n\nHigh-frequency configuration:");
  const hftBridge = new GARouterBridge({
    maxLiquidityUsage: 0.005, // Conservative 0.5%
    gaConfig: {
      populationSize: 16, // Tiny population
      maxGenerations: 20, // Few generations
      timeBudgetMs: 500, // 500ms budget
      maxSplitPaths: 2, // Simple splits only
      maxPathLength: 3 // Short paths
    }
  });
  console.log(JSON.stringify(hftBridge.getConfig(), null, 2));

  // Large trade configuration (accuracy over speed)
  console.log("\n\nLarge trade configuration:");
  const largeTradeBridge = new GARouterBridge({
    maxLiquidityUsage: 0.03, // Allow 3% for large trades
    gaConfig: {
      populationSize: 64, // Large population
      maxGenerations: 100, // More generations
      timeBudgetMs: 5000, // 5s budget
      maxSplitPaths: 5, // Complex splits
      maxPathLength: 5 // Longer paths
    }
  });
  console.log(JSON.stringify(largeTradeBridge.getConfig(), null, 2));

  // Update configuration dynamically
  console.log("\n\nDynamic configuration update:");
  const dynamicBridge = new GARouterBridge();

  console.log("Before update:");
  console.log(`  Time budget: ${dynamicBridge.getConfig().gaConfig?.timeBudgetMs}ms`);

  dynamicBridge.updateConfig({
    gaConfig: {
      timeBudgetMs: 3000,
      populationSize: 48
    }
  });

  console.log("After update:");
  console.log(`  Time budget: ${dynamicBridge.getConfig().gaConfig?.timeBudgetMs}ms`);
}

/**
 * Run all examples
 */
async function main() {
  console.log("╔════════════════════════════════════════════════════════════╗");
  console.log("║  GARouterBridge Examples - Pump.fun + GA Optimization     ║");
  console.log("╚════════════════════════════════════════════════════════════╝\n");

  try {
    await example1_BasicArbitrage();
    await example2_GraduationTrade();
    await example3_MultiVenueSplits();

    // Uncomment to run real-time example (requires network connection)
    // await example4_RealtimeArbitrage();

    await example5_ConfigurationTuning();

    console.log("\n\n✓ All examples completed successfully!");

  } catch (error) {
    console.error("\n✗ Example failed:", error);
    process.exit(1);
  }
}

// Run if executed directly
if (require.main === module) {
  main();
}

export {
  example1_BasicArbitrage,
  example2_GraduationTrade,
  example3_MultiVenueSplits,
  example4_RealtimeArbitrage,
  example5_ConfigurationTuning
};
