/**
 * Example: Using GA Engine with Aggregator Integration
 *
 * This shows how to:
 * 1. Initialize aggregator manager with all protocols
 * 2. Create enhanced GA engine with aggregator support
 * 3. Monitor UniswapX orders for fill opportunities
 * 4. Execute profitable routes across all sources
 */

import { ethers } from 'ethers';
import { config } from 'dotenv';
import { AggregatorManager } from '../src/markets/aggregators/AggregatorManager';
import { HybridGAEngineWithAggregators } from '../src/engines/HybridGAEngineWithAggregators';
import { UniswapXMarket } from '../src/markets/aggregators/UniswapXMarket';
import { CircuitBreaker } from '../src/utils/CircuitBreaker';
import { GasPriceManager } from '../src/utils/GasPriceManager';
import { logInfo, logError, logWarn } from '../src/utils/logger';
import { MarketThresholds } from '../src/config/thresholds';

config();

async function main() {
    // Setup provider and wallet
    const provider = new ethers.providers.JsonRpcProvider(process.env.ETHEREUM_RPC_URL);
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY!, provider);

    logInfo('Initializing GA Engine with Aggregator Support', {
        address: wallet.address
    });

    // Initialize aggregator manager with all protocols
    const aggregatorManager = new AggregatorManager({
        enable1inch: true,
        enableZeroEx: true,
        enableHashflow: true,
        enableUniswapX: true, // Most important!
        apiKeys: {
            oneInch: process.env.ONEINCH_API_KEY,
            zeroEx: process.env.ZEROX_API_KEY,
            hashflow: process.env.HASHFLOW_API_KEY,
            uniswapX: process.env.UNISWAPX_API_KEY // Optional
        },
        affiliateAddresses: {
            oneInch: wallet.address,
            zeroEx: wallet.address,
            hashflow: wallet.address,
            uniswapX: wallet.address
        },
        parallelQueries: true,
        cacheTTL: 30000
    });

    // Check aggregator health
    const health = await aggregatorManager.checkHealth();
    logInfo('Aggregator Health Check', Object.fromEntries(health));

    // Get UniswapX market for special handling
    const uniswapX = aggregatorManager.getAggregator('UniswapX') as UniswapXMarket;

    if (uniswapX) {
        // Register as a filler for priority access
        const registered = await uniswapX.registerAsFiller(wallet.address);
        logInfo('UniswapX Filler Registration', { success: registered });
    }

    // Setup utilities
    const circuitBreaker = new CircuitBreaker({
        maxFailures: 5,
        resetTimeout: 60000,
        halfOpenRetries: 2
    });

    const gasPriceManager = new GasPriceManager(provider, {
        maxGasPrice: ethers.utils.parseUnits('100', 'gwei'),
        updateInterval: 30000
    });

    // Market thresholds
    const thresholds: MarketThresholds = {
        minVolume: ethers.utils.parseEther('0.1'),
        maxGas: ethers.utils.parseUnits('50', 'gwei'),
        minProfitPercentage: 0.5,
        maxSlippage: 2,
        reserveRequirement: ethers.utils.parseEther('0.5')
    };

    // Create bundle executor contract instance (simplified)
    const bundleExecutorContract = new ethers.Contract(
        '0x0000000000000000000000000000000000000000', // Your contract
        [], // ABI
        wallet
    );

    // Initialize enhanced GA engine
    const gaEngine = new HybridGAEngineWithAggregators(
        wallet,
        provider,
        bundleExecutorContract,
        thresholds,
        circuitBreaker,
        gasPriceManager,
        aggregatorManager,
        {
            useGA: true,
            gaTimeBudgetMs: 3000, // 3 seconds for GA
            minOrderSizeForGA: ethers.utils.parseEther('1'), // Lower threshold
            useAggregators: true,
            uniswapXPriority: true, // Prioritize UniswapX orders
            aggregatorWeight: 0.8, // Strongly favor aggregator quotes
            maxAggregatorLatencyMs: 1500,
            parallelAggregatorQueries: true
        }
    );

    // Example: Monitor and execute opportunities
    async function monitorOpportunities() {
        logInfo('Starting opportunity monitoring...');

        // Get current markets (simplified - would come from your market discovery)
        const marketsByToken = {
            // WETH
            '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2': [
                // Markets trading WETH
            ],
            // USDC
            '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48': [
                // Markets trading USDC
            ],
            // Add more tokens and markets...
        };

        while (true) {
            try {
                // 1. Evaluate all opportunities
                const routes = await gaEngine.evaluateMarkets(
                    marketsByToken,
                    ethers.utils.parseEther('10') // 10 ETH target
                );

                if (routes.length > 0) {
                    const bestRoute = routes[0];

                    logInfo('Best route found', {
                        source: bestRoute.source,
                        profit: ethers.utils.formatEther(bestRoute.profit),
                        confidence: bestRoute.confidence,
                        gasEstimate: bestRoute.gasEstimate,
                        path: bestRoute.path
                    });

                    // 2. Execute based on source
                    if (bestRoute.source === 'UNISWAPX' && bestRoute.uniswapXOrder) {
                        // Fill UniswapX order
                        logInfo('Filling UniswapX order', {
                            orderHash: bestRoute.uniswapXOrder.orderHash
                        });

                        if (uniswapX) {
                            const fillResult = await uniswapX.submitFill(
                                bestRoute.uniswapXOrder.orderHash,
                                bestRoute, // Your optimized route
                                wallet.address
                            );

                            logInfo('UniswapX fill submitted', fillResult);
                        }
                    } else if (bestRoute.aggregatorQuote) {
                        // Execute through aggregator
                        const tx = await aggregatorManager.buildBestSwapTransaction(
                            bestRoute.path[0],
                            bestRoute.path[bestRoute.path.length - 1],
                            bestRoute.volume,
                            wallet.address,
                            0.01 // 1% slippage
                        );

                        logInfo('Executing aggregator swap', {
                            to: tx.to,
                            value: tx.value,
                            gasLimit: tx.gasLimit
                        });

                        // Send transaction
                        const receipt = await wallet.sendTransaction(tx);
                        await receipt.wait();

                        logInfo('Aggregator swap executed', {
                            txHash: receipt.hash
                        });
                    } else {
                        // Execute direct DEX arbitrage (your existing logic)
                        logInfo('Would execute direct DEX arbitrage');
                    }
                }

                // 3. Log statistics
                const stats = gaEngine.getStats();
                logInfo('Engine Statistics', {
                    totalRuns: stats.totalRuns,
                    gaWins: stats.gaWins,
                    aggregatorWins: stats.aggregatorWins,
                    uniswapXFills: stats.uniswapXFills,
                    totalProfit: ethers.utils.formatEther(stats.totalProfit)
                });

            } catch (error) {
                logError('Monitoring error', error);
                circuitBreaker.recordFailure();

                if (circuitBreaker.isTripped()) {
                    logWarn('Circuit breaker tripped, waiting...');
                    await new Promise(resolve => setTimeout(resolve, 60000));
                }
            }

            // Wait before next iteration
            await new Promise(resolve => setTimeout(resolve, 5000)); // 5 second interval
        }
    }

    // Start monitoring
    await monitorOpportunities();
}

// Example: Testing specific aggregator quotes
async function testAggregatorQuotes() {
    const aggregatorManager = new AggregatorManager({
        enable1inch: true,
        enableZeroEx: true,
        enableHashflow: true,
        enableUniswapX: true
    });

    // Test quote for WETH -> USDC
    const weth = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
    const usdc = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const amount = ethers.utils.parseEther('1'); // 1 WETH

    // Get quotes from all aggregators
    const allQuotes = await aggregatorManager.getAllQuotes(weth, usdc, amount);

    console.log('All Aggregator Quotes:');
    for (const quote of allQuotes) {
        console.log(`${quote.aggregator}: ${ethers.utils.formatUnits(quote.amountOut, 6)} USDC`);
    }

    // Get best quote
    const bestQuote = await aggregatorManager.getBestQuote(weth, usdc, amount);
    if (bestQuote) {
        console.log(`\nBest Quote: ${bestQuote.aggregator} - ${ethers.utils.formatUnits(bestQuote.amountOut, 6)} USDC`);
    }
}

// Example: Monitor UniswapX orders specifically
async function monitorUniswapXOrders() {
    const aggregatorManager = new AggregatorManager({
        enableUniswapX: true
    });

    const uniswapX = aggregatorManager.getAggregator('UniswapX') as UniswapXMarket;

    if (!uniswapX) {
        console.error('UniswapX not available');
        return;
    }

    // Fetch current open orders
    const orders = await uniswapX.fetchOpenOrders();
    console.log(`Found ${orders.length} open UniswapX orders`);

    // Monitor specific order for opportunities
    if (orders.length > 0) {
        const order = orders[0];

        await uniswapX.monitorOrder(order.orderHash, async (opportunity) => {
            console.log('UniswapX Opportunity:', {
                orderHash: opportunity.orderHash,
                profit: ethers.utils.formatEther(opportunity.quotedAmount),
                gasEstimate: opportunity.gasEstimate
            });

            // Simulate fill to check profitability
            const simulation = await uniswapX.simulateFill(
                opportunity.orderHash,
                {} // Your route
            );

            if (simulation.success) {
                console.log('Fill simulation successful:', {
                    gasUsed: simulation.gasUsed,
                    profit: ethers.utils.formatEther(simulation.profit)
                });
            }
        });
    }
}

// Run the main function
if (require.main === module) {
    main().catch(error => {
        console.error('Fatal error:', error);
        process.exit(1);
    });
}

export { testAggregatorQuotes, monitorUniswapXOrders };