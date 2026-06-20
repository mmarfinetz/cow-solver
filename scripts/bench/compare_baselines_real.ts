#!/usr/bin/env ts-node
/**
 * Real Baseline Comparison using Actual Benchmark Data
 * Compares old baseline (external paths) vs new FullBaselineSystem
 */

import path from 'path';
import fs from 'fs';
import { BigNumber } from '@ethersproject/bignumber';
import { loadInstances, toMarketsByToken, gasPerSwapByProtocol, gasPriceForRegime } from './dataset/loader';
import { DualDecompositionOptimizer } from '../../src/engines/DualDecompositionOptimizer';
import { DeterministicSplitOptimizer } from '../../src/engines/DeterministicSplitOptimizer';
import { FullBaselineSystem } from '../../src/engines/FullBaselineSystem';

interface ComparisonResult {
    instance: string;
    seed: number;
    gasRegime: string;
    oldBaseline: {
        pathsFound: number;
        pathsUsed: number;
        grossProfit: string;
        netProfit: string;
        timeMs: number;
        swaps: number;
    };
    newBaseline: {
        pathsFound: number;
        pathsUsed: number;
        grossProfit: string;
        netProfit: string;
        timeMs: number;
        swaps: number;
    };
    improvement: {
        profitDiff: string;
        profitPercent: number;
    };
}

function makeLCGRng(seed: number) {
    let state = seed >>> 0;
    return function rand() {
        state = (1664525 * state + 1013904223) >>> 0;
        return (state & 0xfffffff) / 0x10000000;
    };
}

function estimateGasCost(swaps: number, gasPriceWei: BigNumber, perHop: number = 150000): BigNumber {
    const gas = BigNumber.from(swaps * perHop + 80000); // include base overhead
    return gas.mul(gasPriceWei);
}

async function runComparison(instancePath: string, numSeeds: number = 5): Promise<ComparisonResult[]> {
    const instance = JSON.parse(fs.readFileSync(instancePath, 'utf-8'));
    const results: ComparisonResult[] = [];

    console.log(`  Processing ${path.basename(instancePath)} with ${numSeeds} seeds...`);

    for (let seed = 0; seed < numSeeds; seed++) {
        const markets = toMarketsByToken(instance);
        const startToken = instance.meta.baseToken;
        const volume = BigNumber.from(instance.meta.orderSizeWei);
        const gasPrice = gasPriceForRegime(instance.meta.gasRegime);

        // Seed RNG (matching original benchmark)
        const rng = makeLCGRng((seed + 1) * 1337);
        const origRandom = Math.random;
        (Math as any).random = rng;

        try {
            // ============= OLD BASELINE: External paths + DeterministicSplitOptimizer =============
            const startOld = Date.now();

            // Step 1: External path discovery (mimicking what the old system needed)
            const dual = new DualDecompositionOptimizer({
                maxIterations: 50,
                maxPathLength: 4,
                minProfitThreshold: BigNumber.from(10).pow(16)
            });
            const dualResult = await dual.optimize(markets);
            const allPaths = dualResult.optimalPaths || [];

            // Filter paths that start with the correct token
            const filteredPaths = allPaths
                .filter(p => !startToken || p.tokens[0] === startToken)
                .slice(0, 8); // Take top 8 paths

            // Step 2: Split optimization on pre-discovered paths
            const splitOptimizer = new DeterministicSplitOptimizer({ steps: 60, maxPaths: 3 });
            const splitResult = await splitOptimizer.optimizeSplitsFromPaths(
                filteredPaths,
                volume,
                500 // 500ms budget
            );

            const oldTime = Date.now() - startOld;

            // Calculate old baseline metrics
            let oldSwaps = 0;
            let oldPathsUsed = 0;
            for (let i = 0; i < splitResult.ratios.length; i++) {
                if (splitResult.ratios[i] > 0.01) { // Path is actually used
                    oldPathsUsed++;
                    oldSwaps += filteredPaths[i].markets.length;
                }
            }

            const oldGasCost = estimateGasCost(oldSwaps, gasPrice);
            const oldNetProfit = splitResult.expectedProfit.sub(oldGasCost);

            // ============= NEW BASELINE: FullBaselineSystem (self-contained) =============
            const startNew = Date.now();

            const newBaseline = new FullBaselineSystem({
                maxPaths: 8,
                minProfitWei: BigNumber.from(10).pow(16)
            });

            // Single call - discovers paths AND optimizes splits
            const newCrossedMarkets = await newBaseline.optimize(markets, startToken, volume);
            const newTime = Date.now() - startNew;

            // Get paths for reporting
            const newPathsFound = await newBaseline.findPaths(markets, startToken);

            // Calculate new baseline metrics
            let newGrossProfit = BigNumber.from(0);
            let newSwaps = 0;
            for (const crossed of newCrossedMarkets) {
                newGrossProfit = newGrossProfit.add(crossed.profit || BigNumber.from(0));
                newSwaps += crossed.marketPairs?.length || 0;
            }

            const newGasCost = estimateGasCost(newSwaps, gasPrice);
            const newNetProfit = newGrossProfit.sub(newGasCost);

            // Calculate improvement
            const profitDiff = newNetProfit.sub(oldNetProfit);
            const profitPercent = oldNetProfit.isZero()
                ? (newNetProfit.gt(0) ? 100 : 0)
                : profitDiff.mul(10000).div(oldNetProfit.abs()).toNumber() / 100;

            results.push({
                instance: path.basename(instancePath),
                seed,
                gasRegime: instance.meta.gasRegime,
                oldBaseline: {
                    pathsFound: allPaths.length,
                    pathsUsed: oldPathsUsed,
                    grossProfit: splitResult.expectedProfit.toString(),
                    netProfit: oldNetProfit.toString(),
                    timeMs: oldTime,
                    swaps: oldSwaps
                },
                newBaseline: {
                    pathsFound: newPathsFound.length,
                    pathsUsed: newCrossedMarkets.length,
                    grossProfit: newGrossProfit.toString(),
                    netProfit: newNetProfit.toString(),
                    timeMs: newTime,
                    swaps: newSwaps
                },
                improvement: {
                    profitDiff: profitDiff.toString(),
                    profitPercent
                }
            });

        } catch (error) {
            console.error(`    Error processing seed ${seed}:`, error instanceof Error ? error.message : String(error));
        }

        // Restore Math.random
        (Math as any).random = origRandom;
    }

    return results;
}

async function main() {
    const outPath = path.join(process.cwd(), 'benchmarks/results/baseline_comparison_real.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });

    // Use a subset of actual benchmark instances for testing
    const testInstances = [
        'ex-homo-med-med-glow.json',     // homogeneous, medium/medium, low gas
        'ex-homo-med-med-gmed.json',     // homogeneous, medium/medium, medium gas
        'ex-mixed-lg-high-ghigh.json',   // mixed AMMs, large order, high gas
        'ex-mixed-sm-low-glow.json',     // mixed AMMs, small order, low gas
        'ex-mixed-sm-low-gmed.json',     // mixed AMMs, small order, medium gas
        'ex-mixed-med-med-gmed.json',    // mixed AMMs, medium order, medium gas
    ];

    const allResults: ComparisonResult[] = [];

    console.log('=' .repeat(70));
    console.log('BASELINE COMPARISON WITH REAL BENCHMARK DATA');
    console.log('=' .repeat(70));
    console.log('Comparing: External paths + split optimizer vs Self-contained baseline\n');

    for (const instanceName of testInstances) {
        const instancePath = path.join(process.cwd(), 'benchmarks/instances', instanceName);

        if (!fs.existsSync(instancePath)) {
            console.log(`⚠️  Skipping ${instanceName} (not found)`);
            continue;
        }

        console.log(`\n📊 Testing: ${instanceName}`);
        console.log('-'.repeat(50));

        const results = await runComparison(instancePath, 10); // 10 seeds per instance
        allResults.push(...results);

        // Calculate and display aggregate statistics
        if (results.length > 0) {
            const avgOldProfit = results.reduce((sum, r) =>
                sum.add(BigNumber.from(r.oldBaseline.netProfit)), BigNumber.from(0))
                .div(results.length);
            const avgNewProfit = results.reduce((sum, r) =>
                sum.add(BigNumber.from(r.newBaseline.netProfit)), BigNumber.from(0))
                .div(results.length);
            const avgOldTime = results.reduce((sum, r) => sum + r.oldBaseline.timeMs, 0) / results.length;
            const avgNewTime = results.reduce((sum, r) => sum + r.newBaseline.timeMs, 0) / results.length;
            const avgOldPaths = results.reduce((sum, r) => sum + r.oldBaseline.pathsFound, 0) / results.length;
            const avgNewPaths = results.reduce((sum, r) => sum + r.newBaseline.pathsFound, 0) / results.length;
            const avgImprovement = results.reduce((sum, r) => sum + r.improvement.profitPercent, 0) / results.length;

            console.log(`\n  Results Summary:`);
            console.log(`  ├─ Old (external paths):`);
            console.log(`  │  ├─ Avg paths found: ${avgOldPaths.toFixed(1)}`);
            console.log(`  │  ├─ Avg net profit: ${avgOldProfit.div(10**15).toString()}e15 wei`);
            console.log(`  │  └─ Avg time: ${avgOldTime.toFixed(1)}ms`);
            console.log(`  ├─ New (self-contained):`);
            console.log(`  │  ├─ Avg paths found: ${avgNewPaths.toFixed(1)}`);
            console.log(`  │  ├─ Avg net profit: ${avgNewProfit.div(10**15).toString()}e15 wei`);
            console.log(`  │  └─ Avg time: ${avgNewTime.toFixed(1)}ms`);
            console.log(`  └─ Improvement: ${avgImprovement > 0 ? '+' : ''}${avgImprovement.toFixed(2)}%`);
        }
    }

    // Save detailed results
    fs.writeFileSync(outPath, JSON.stringify(allResults, null, 2));

    // Generate overall summary
    console.log('\n' + '=' .repeat(70));
    console.log('OVERALL SUMMARY');
    console.log('=' .repeat(70));

    if (allResults.length > 0) {
        const summary = {
            totalInstances: testInstances.length,
            totalTests: allResults.length,
            oldBaseline: {
                avgPathsFound: allResults.reduce((sum, r) => sum + r.oldBaseline.pathsFound, 0) / allResults.length,
                avgPathsUsed: allResults.reduce((sum, r) => sum + r.oldBaseline.pathsUsed, 0) / allResults.length,
                avgNetProfit: allResults.reduce((sum, r) =>
                    sum.add(BigNumber.from(r.oldBaseline.netProfit)), BigNumber.from(0))
                    .div(allResults.length),
                avgTimeMs: allResults.reduce((sum, r) => sum + r.oldBaseline.timeMs, 0) / allResults.length,
            },
            newBaseline: {
                avgPathsFound: allResults.reduce((sum, r) => sum + r.newBaseline.pathsFound, 0) / allResults.length,
                avgPathsUsed: allResults.reduce((sum, r) => sum + r.newBaseline.pathsUsed, 0) / allResults.length,
                avgNetProfit: allResults.reduce((sum, r) =>
                    sum.add(BigNumber.from(r.newBaseline.netProfit)), BigNumber.from(0))
                    .div(allResults.length),
                avgTimeMs: allResults.reduce((sum, r) => sum + r.newBaseline.timeMs, 0) / allResults.length,
            },
            improvement: {
                betterCount: allResults.filter(r => BigNumber.from(r.improvement.profitDiff).gt(0)).length,
                worseCount: allResults.filter(r => BigNumber.from(r.improvement.profitDiff).lt(0)).length,
                sameCount: allResults.filter(r => BigNumber.from(r.improvement.profitDiff).isZero()).length,
                avgPercentImprovement: allResults.reduce((sum, r) => sum + r.improvement.profitPercent, 0) / allResults.length
            }
        };

        console.log('\n📋 Table 6: Self-contained baseline vs. external path dependency');
        console.log('-'.repeat(70));
        console.log('| Baseline Type        | Path Discovery | Avg Paths | Avg Profit (ETH) | Time (ms) |');
        console.log('|---------------------|---------------|-----------|-----------------|-----------|');
        console.log(`| External dependency  | Pre-supplied  | ${summary.oldBaseline.avgPathsFound.toFixed(1).padEnd(9)} | ${(parseInt(summary.oldBaseline.avgNetProfit.toString()) / 1e18).toFixed(6).padEnd(15)} | ${summary.oldBaseline.avgTimeMs.toFixed(1).padEnd(9)} |`);
        console.log(`| Self-contained (new) | Integrated    | ${summary.newBaseline.avgPathsFound.toFixed(1).padEnd(9)} | ${(parseInt(summary.newBaseline.avgNetProfit.toString()) / 1e18).toFixed(6).padEnd(15)} | ${summary.newBaseline.avgTimeMs.toFixed(1).padEnd(9)} |`);
        console.log('-'.repeat(70));
        console.log(`\n📈 Performance Comparison:`);
        console.log(`  • Average improvement: ${summary.improvement.avgPercentImprovement > 0 ? '+' : ''}${summary.improvement.avgPercentImprovement.toFixed(2)}%`);
        console.log(`  • Better: ${summary.improvement.betterCount}/${allResults.length} tests`);
        console.log(`  • Worse: ${summary.improvement.worseCount}/${allResults.length} tests`);
        console.log(`  • Same: ${summary.improvement.sameCount}/${allResults.length} tests`);

        // Save summary
        fs.writeFileSync(
            path.join(path.dirname(outPath), 'baseline_comparison_summary_real.json'),
            JSON.stringify(summary, null, 2)
        );
    }

    console.log(`\n✅ Results saved to:`);
    console.log(`  • ${outPath}`);
    console.log(`  • ${path.join(path.dirname(outPath), 'baseline_comparison_summary_real.json')}`);
}

main().catch(console.error);