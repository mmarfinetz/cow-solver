#!/usr/bin/env ts-node
/**
 * Quick Baseline Comparison
 * Simplified test to demonstrate architectural improvement
 */

import { BigNumber } from '@ethersproject/bignumber';
import { DualDecompositionOptimizer } from '../../src/engines/DualDecompositionOptimizer';
import { DeterministicSplitOptimizer } from '../../src/engines/DeterministicSplitOptimizer';
import { FullBaselineSystem } from '../../src/engines/FullBaselineSystem';
import { MarketsByToken, EthMarket } from '../../src/types';

// Create synthetic test markets with actual arbitrage opportunity
function createTestMarkets(): MarketsByToken {
    const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
    const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
    const DAI = '0x6B175474E89094C44Da98b954EedeAC495271d0F';

    // Create markets with price discrepancies
    const createMarket = (addr: string, token0: string, token1: string, reserve0: string, reserve1: string) => ({
        marketAddress: addr,
        tokens: [token0, token1],
        protocol: 'UniswapV2',
        getTokensOut: async (tokenIn: string, tokenOut: string, amountIn: BigNumber) => {
            if (!amountIn || amountIn.lte(0)) return BigNumber.from(0);

            const r0 = BigNumber.from(reserve0);
            const r1 = BigNumber.from(reserve1);

            if (tokenIn === token0 && tokenOut === token1) {
                // x * y = k formula with 0.3% fee
                const num = amountIn.mul(997).mul(r1);
                const den = r0.mul(1000).add(amountIn.mul(997));
                return den.isZero() ? BigNumber.from(0) : num.div(den);
            } else if (tokenIn === token1 && tokenOut === token0) {
                const num = amountIn.mul(997).mul(r0);
                const den = r1.mul(1000).add(amountIn.mul(997));
                return den.isZero() ? BigNumber.from(0) : num.div(den);
            }
            return BigNumber.from(0);
        },
        getPriceImpact: async () => BigNumber.from(100), // 1% impact
        getTradingFee: async () => BigNumber.from(3000), // 0.3%
        getLiquidity: async () => BigNumber.from(reserve0),
        getReservesByToken: async (token: string) =>
            token === token0 ? BigNumber.from(reserve0) : BigNumber.from(reserve1),
    } as any);

    // Create markets with intentional price discrepancies for arbitrage
    // Market 1: WETH/USDC at 3700 USDC per WETH
    const market1 = createMarket(
        '0xmarket1',
        WETH,
        USDC,
        '1000000000000000000000', // 1000 WETH
        '3700000000000000'         // 3700M USDC (price = 3700)
    );

    // Market 2: WETH/DAI at 3650 DAI per WETH (cheaper WETH)
    const market2 = createMarket(
        '0xmarket2',
        WETH,
        DAI,
        '1000000000000000000000', // 1000 WETH
        '3650000000000000000000000' // 3650M DAI (price = 3650)
    );

    // Market 3: USDC/DAI at 0.99 DAI per USDC (DAI slightly cheaper)
    const market3 = createMarket(
        '0xmarket3',
        USDC,
        DAI,
        '5000000000000',           // 5M USDC
        '4950000000000000000000000' // 4.95M DAI (price = 0.99)
    );

    return {
        [WETH]: [market1, market2],
        [USDC]: [market1, market3],
        [DAI]: [market2, market3],
    };
}

async function runComparison() {
    const markets = createTestMarkets();
    const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
    const volume = BigNumber.from(10).pow(18).mul(10); // 10 WETH

    console.log('=' .repeat(60));
    console.log('BASELINE ARCHITECTURE COMPARISON');
    console.log('=' .repeat(60));
    console.log();

    // OLD APPROACH: External path discovery + separate split optimization
    console.log('OLD BASELINE (External Dependencies):');
    console.log('-'.repeat(40));

    const startOld = Date.now();

    // Step 1: External path discovery
    const dual = new DualDecompositionOptimizer({
        maxIterations: 50,
        maxPathLength: 4,
        minProfitThreshold: BigNumber.from(0)
    });
    const dualResult = await dual.optimize(markets);
    const paths = (dualResult.optimalPaths || []).filter(p => p.tokens[0] === WETH).slice(0, 8);

    console.log(`  Path Discovery: External (DualDecomposition)`);
    console.log(`  Paths Found: ${dualResult.optimalPaths?.length || 0}`);
    console.log(`  Paths Used: ${paths.length}`);

    // Step 2: Separate split optimization
    const splitOptimizer = new DeterministicSplitOptimizer();
    const splitResult = await splitOptimizer.optimizeSplitsFromPaths(paths, volume, 1000);

    const oldTime = Date.now() - startOld;
    console.log(`  Expected Profit: ${splitResult.expectedProfit.div(10**15).toString()}e15 wei`);
    console.log(`  Time: ${oldTime}ms`);
    console.log(`  Architecture: Requires pre-discovered paths`);
    console.log();

    // NEW APPROACH: Self-contained baseline
    console.log('NEW BASELINE (Self-Contained):');
    console.log('-'.repeat(40));

    const startNew = Date.now();

    const newBaseline = new FullBaselineSystem({
        maxPaths: 8,
        minProfitWei: BigNumber.from(0)
    });

    // Single call handles both path discovery and splitting
    const result = await newBaseline.optimize(markets, WETH, volume);

    // Get paths for reporting
    const newPaths = await newBaseline.findPaths(markets, WETH);

    const newTime = Date.now() - startNew;

    let totalProfit = BigNumber.from(0);
    for (const crossed of result) {
        totalProfit = totalProfit.add(crossed.profit || BigNumber.from(0));
    }

    console.log(`  Path Discovery: Integrated (self-contained)`);
    console.log(`  Paths Found: ${newPaths.length} (dynamic)`);
    console.log(`  Paths Used: ${result.length}`);
    console.log(`  Expected Profit: ${totalProfit.div(10**15).toString()}e15 wei`);
    console.log(`  Time: ${newTime}ms`);
    console.log(`  Architecture: Fully self-contained, no dependencies`);
    console.log();

    // COMPARISON
    console.log('ARCHITECTURAL IMPROVEMENTS:');
    console.log('-'.repeat(40));
    console.log('✅ Self-contained: No external path sets required');
    console.log('✅ Integrated: Path discovery + splitting in one system');
    console.log('✅ Dynamic: Adapts paths based on market conditions');
    console.log('✅ Production-ready: Complete fallback without dependencies');

    const profitDiff = totalProfit.sub(splitResult.expectedProfit);
    const perfChange = splitResult.expectedProfit.isZero() ? 'N/A' :
        profitDiff.mul(100).div(splitResult.expectedProfit).toString() + '%';

    console.log();
    console.log('PERFORMANCE COMPARISON:');
    console.log(`  Profit Change: ${perfChange}`);
    console.log(`  Time Difference: ${newTime - oldTime}ms`);
    console.log();

    // Data for paper table
    console.log('=' .repeat(60));
    console.log('DATA FOR PAPER (Table 6):');
    console.log('=' .repeat(60));
    console.log();
    console.log('\\begin{table}[h]');
    console.log('\\centering');
    console.log('\\caption{Self-contained baseline vs. external path dependency}');
    console.log('\\begin{tabular}{lccr}');
    console.log('\\toprule');
    console.log('Baseline Type & Path Source & Paths & Time (ms) \\\\');
    console.log('\\midrule');
    console.log(`External dependency & Pre-supplied & ${paths.length} & ${oldTime} \\\\`);
    console.log(`Self-contained (new) & Integrated & ${newPaths.length} & ${newTime} \\\\`);
    console.log('\\bottomrule');
    console.log('\\end{tabular}');
    console.log('\\label{tab:baseline-architecture}');
    console.log('\\end{table}');
}

runComparison().catch(console.error);