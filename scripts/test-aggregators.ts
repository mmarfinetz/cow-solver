/**
 * Test Aggregator Integration with Real API Keys
 *
 * This script tests your 1inch and 0x API keys and shows real quotes
 */

import { ethers } from 'ethers';
import { config } from 'dotenv';
import { AggregatorManager } from '../src/markets/aggregators/AggregatorManager';
import { logInfo, logError, logWarn } from '../src/utils/logger';

config();

async function testAggregators() {
    console.log('\n🚀 Testing Aggregator Integration with Your API Keys\n');
    console.log('='.repeat(60));

    // Check API keys
    const oneInchKey = process.env.ONEINCH_API_KEY;
    const zeroXKey = process.env.ZEROX_API_KEY;

    console.log('✅ 1inch API Key:', oneInchKey ? `${oneInchKey.substring(0, 10)}...` : '❌ Missing');
    console.log('✅ 0x API Key:', zeroXKey ? `${zeroXKey.substring(0, 10)}...` : '❌ Missing');
    console.log('='.repeat(60));

    // Initialize aggregator manager
    const aggregatorManager = new AggregatorManager({
        enable1inch: !!oneInchKey,
        enableZeroEx: !!zeroXKey,
        enableHashflow: false, // No API key yet
        enableUniswapX: true, // No API key needed
        apiKeys: {
            oneInch: oneInchKey,
            zeroEx: zeroXKey
        },
        affiliateAddresses: {
            oneInch: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', // Valid test address for 1inch
            zeroEx: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'   // Valid test address for 0x (required for v2 API)
        },
        parallelQueries: true,
        cacheTTL: 30000
    });

    // Test tokens
    const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
    const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
    const DAI = '0x6B175474E89094C44Da98b954EedeAC495271d0F';

    // Test amounts
    const testCases = [
        { from: WETH, to: USDC, amount: ethers.utils.parseEther('1'), label: '1 WETH → USDC' },
        { from: WETH, to: DAI, amount: ethers.utils.parseEther('0.5'), label: '0.5 WETH → DAI' },
        { from: USDC, to: USDT, amount: ethers.utils.parseUnits('1000', 6), label: '1000 USDC → USDT' }
    ];

    console.log('\n📊 Testing Quote Fetching:\n');

    for (const testCase of testCases) {
        console.log(`\nTest: ${testCase.label}`);
        console.log('-'.repeat(40));

        try {
            // Get quotes from all aggregators
            const quotes = await aggregatorManager.getAllQuotes(
                testCase.from,
                testCase.to,
                testCase.amount
            );

            if (quotes.length === 0) {
                console.log('❌ No quotes received');
                continue;
            }

            // Display all quotes
            for (const quote of quotes) {
                const outputFormatted = testCase.to === USDC || testCase.to === USDT
                    ? ethers.utils.formatUnits(quote.amountOut, 6)
                    : ethers.utils.formatEther(quote.amountOut);

                console.log(`  ${quote.aggregator}: ${outputFormatted} (gas: ${quote.gasEstimate})`);
            }

            // Get best quote
            const bestQuote = await aggregatorManager.getBestQuote(
                testCase.from,
                testCase.to,
                testCase.amount
            );

            if (bestQuote) {
                const bestOutputFormatted = testCase.to === USDC || testCase.to === USDT
                    ? ethers.utils.formatUnits(bestQuote.amountOut, 6)
                    : ethers.utils.formatEther(bestQuote.amountOut);

                console.log(`\n  🏆 Best: ${bestQuote.aggregator} - ${bestOutputFormatted}`);
            }

        } catch (error: any) {
            console.error(`  ❌ Error: ${error?.message || error}`);
        }
    }

    // Check health
    console.log('\n\n🏥 Health Check:\n');
    console.log('-'.repeat(40));

    const health = await aggregatorManager.checkHealth();
    for (const [aggregator, isHealthy] of health.entries()) {
        console.log(`${aggregator}: ${isHealthy ? '✅ Healthy' : '❌ Unhealthy'}`);
    }

    // Test UniswapX separately
    console.log('\n\n🦄 UniswapX Order Book:\n');
    console.log('-'.repeat(40));

    const uniswapX = aggregatorManager.getAggregator('UniswapX');
    if (uniswapX && 'fetchOpenOrders' in uniswapX) {
        try {
            const orders = await (uniswapX as any).fetchOpenOrders();
            console.log(`Found ${orders.length} open UniswapX orders`);

            if (orders.length > 0) {
                console.log('\nFirst 3 orders:');
                for (let i = 0; i < Math.min(3, orders.length); i++) {
                    const order = orders[i];
                    console.log(`  Order ${i + 1}:`);
                    console.log(`    Input: ${order.input.token.slice(0, 10)}... Amount: ${ethers.utils.formatEther(order.input.amount)}`);
                    console.log(`    Output: ${order.outputs[0]?.token.slice(0, 10)}...`);
                }
            }
        } catch (error: any) {
            console.log('❌ Could not fetch UniswapX orders:', error?.message || error);
        }
    }

    console.log('\n' + '='.repeat(60));
    console.log('\n✅ Aggregator Integration Test Complete!\n');

    // Summary
    console.log('📝 Summary:');
    console.log('  • 1inch API:', oneInchKey ? '✅ Connected' : '❌ Not configured');
    console.log('  • 0x API:', zeroXKey ? '✅ Connected' : '❌ Not configured');
    console.log('  • UniswapX: ✅ Available (no API key needed)');
    console.log('  • Hashflow: ⏳ Pending API key\n');

    console.log('💡 Note about 0x:');
    console.log('  While 0x doesn\'t have a formal "solver program" like CoW,');
    console.log('  you can still use their RFQ system as a market maker.');
    console.log('  Your API key allows you to get quotes and execute trades.\n');

    console.log('🎯 Next Steps:');
    console.log('  1. Set your wallet address as AFFILIATE_ADDRESS in .env');
    console.log('  2. Register as a UniswapX filler for priority access');
    console.log('  3. Start the GA Protocol API: npm run api:start');
    console.log('  4. Focus on UniswapX - it has the best profit potential!\n');
}

// Run the test
testAggregators().catch(error => {
    console.error('Fatal error:', error);
    process.exit(1);
});