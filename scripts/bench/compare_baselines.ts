#!/usr/bin/env ts-node
/**
 * Baseline Comparison Script
 * Compares the old baseline (DeterministicSplitOptimizer with pre-supplied paths)
 * vs the new self-contained FullBaselineSystem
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
    oldBaseline: {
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
        pathDiscovery: 'self-contained' | 'external';
    };
}

function makeLCGRng(seed: number) {
    let state = seed >>> 0;
    return function rand() {
        state = (1664525 * state + 1013904223) >>> 0;
        return (state & 0xfffffff) / 0x10000000;
    };
}

function estimateGasCost(swaps: number, gasPriceWei: BigNumber, perHop: number = 100000): BigNumber {
    const gas = BigNumber.from(swaps * perHop + 80000); // include overhead per tx
    return gas.mul(gasPriceWei);
}

async function runComparison(instancePath: string, seeds: number = 5): Promise<ComparisonResult[]> {
    const instance = JSON.parse(fs.readFileSync(instancePath, 'utf-8'));
    const results: ComparisonResult[] = [];

    for (let seed = 0; seed < seeds; seed++) {
        const markets = toMarketsByToken(instance);
        const startToken = instance.meta.baseToken;
        const volume = BigNumber.from(instance.meta.orderSizeWei);
        const gasPrice = gasPriceForRegime(instance.meta.gasRegime);

        // Seed RNG
        const rng = makeLCGRng((seed + 1) * 1337);
        const origRandom = Math.random;
        (Math as any).random = rng;

        // OLD BASELINE: DualDecomposition for paths + DeterministicSplitOptimizer
        const startOld = Date.now();
        const dual = new DualDecompositionOptimizer({
            maxIterations: 50,
            maxPathLength: 4,
            minProfitThreshold: BigNumber.from(10).pow(16)
        });
        const dualResult = await dual.optimize(markets);
        const oldPaths = dualResult.optimalPaths || [];

        // Filter to start token and take top 8
        const filteredOldPaths = oldPaths
            .filter(p => !startToken || p.tokens[0] === startToken)
            .slice(0, 8);

        const oldSplitOptimizer = new DeterministicSplitOptimizer();
        const oldSplitResult = await oldSplitOptimizer.optimizeSplitsFromPaths(
            filteredOldPaths,
            volume,
            1000  // 1 second budget
        );
        const oldTime = Date.now() - startOld;

        // Calculate old baseline metrics
        let oldGrossProfit = oldSplitResult.expectedProfit;
        let oldSwaps = 0;
        let oldPathsUsed = 0;
        for (let i = 0; i < oldSplitResult.ratios.length; i++) {
            if (oldSplitResult.ratios[i] > 0) {
                oldPathsUsed++;
                oldSwaps += filteredOldPaths[i].markets.length;
            }
        }
        const oldGasCost = estimateGasCost(oldSwaps, gasPrice);
        const oldNetProfit = oldGrossProfit.sub(oldGasCost);

        // NEW BASELINE: FullBaselineSystem (self-contained)
        const startNew = Date.now();
        const newBaseline = new FullBaselineSystem({
            maxPaths: 8,
            minProfitWei: BigNumber.from(10).pow(16)
        });
        const newCrossedMarkets = await newBaseline.optimize(markets, startToken, volume);
        const newTime = Date.now() - startNew;

        // Get paths found for reporting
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
            oldBaseline: {
                pathsUsed: oldPathsUsed,
                grossProfit: oldGrossProfit.toString(),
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
                profitPercent,
                pathDiscovery: 'self-contained'
            }
        });

        // Restore Math.random
        (Math as any).random = origRandom;
    }

    return results;
}

async function main() {
    const outPath = path.join(process.cwd(), 'benchmarks/results/baseline_comparison.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });

    // Representative instances from different strata
    const testInstances = [
        'ex-homo-med-med-glow.json',     // homogeneous, medium/medium, low gas
        'ex-mixed-lg-high-ghigh.json',   // mixed AMMs, large order, high gas
        'ex-mixed-sm-low-gmed.json',     // mixed AMMs, small order, medium gas
        'ex-homo-sm-low-glow.json',      // homogeneous, small order, low gas
        'ex-mixed-med-med-gmed.json',    // mixed AMMs, medium order, medium gas
    ];

    const allResults: ComparisonResult[] = [];

    console.log('Baseline Comparison Test');
    console.log('=' .repeat(60));
    console.log('Comparing old baseline (external paths) vs new (self-contained)\n');

    for (const instanceName of testInstances) {
        const instancePath = path.join(process.cwd(), 'benchmarks/instances', instanceName);

        if (!fs.existsSync(instancePath)) {
            console.log(`⚠️  Skipping ${instanceName} (not found)`);
            continue;
        }

        console.log(`\nTesting: ${instanceName}`);
        console.log('-'.repeat(40));

        const results = await runComparison(instancePath, 30); // 30 seeds per instance
        allResults.push(...results);

        // Calculate aggregate statistics
        const avgOldProfit = results.reduce((sum, r) =>
            sum.add(BigNumber.from(r.oldBaseline.netProfit)), BigNumber.from(0))
            .div(results.length);
        const avgNewProfit = results.reduce((sum, r) =>
            sum.add(BigNumber.from(r.newBaseline.netProfit)), BigNumber.from(0))
            .div(results.length);
        const avgOldTime = results.reduce((sum, r) => sum + r.oldBaseline.timeMs, 0) / results.length;
        const avgNewTime = results.reduce((sum, r) => sum + r.newBaseline.timeMs, 0) / results.length;
        const avgPathsFound = results.reduce((sum, r) => sum + r.newBaseline.pathsFound, 0) / results.length;
        const avgImprovement = results.reduce((sum, r) => sum + r.improvement.profitPercent, 0) / results.length;

        console.log(`Old baseline (external): Avg profit ${avgOldProfit.div(10**15).toString()}e15 wei, ${avgOldTime.toFixed(1)}ms`);
        console.log(`New baseline (self-contained): Avg profit ${avgNewProfit.div(10**15).toString()}e15 wei, ${avgNewTime.toFixed(1)}ms`);
        console.log(`Paths discovered: ${avgPathsFound.toFixed(1)} (dynamic)`);
        console.log(`Improvement: ${avgImprovement.toFixed(2)}%`);
    }

    // Save detailed results
    fs.writeFileSync(outPath, JSON.stringify(allResults, null, 2));

    // Generate summary statistics for paper
    console.log('\n' + '='.repeat(60));
    console.log('SUMMARY FOR PAPER (Table 6)');
    console.log('='.repeat(60));

    const summary = {
        oldBaseline: {
            avgPathsUsed: allResults.reduce((sum, r) => sum + r.oldBaseline.pathsUsed, 0) / allResults.length,
            avgNetProfit: allResults.reduce((sum, r) =>
                sum.add(BigNumber.from(r.oldBaseline.netProfit)), BigNumber.from(0))
                .div(allResults.length),
            avgTimeMs: allResults.reduce((sum, r) => sum + r.oldBaseline.timeMs, 0) / allResults.length,
            pathSource: 'External (pre-supplied)'
        },
        newBaseline: {
            avgPathsFound: allResults.reduce((sum, r) => sum + r.newBaseline.pathsFound, 0) / allResults.length,
            avgPathsUsed: allResults.reduce((sum, r) => sum + r.newBaseline.pathsUsed, 0) / allResults.length,
            avgNetProfit: allResults.reduce((sum, r) =>
                sum.add(BigNumber.from(r.newBaseline.netProfit)), BigNumber.from(0))
                .div(allResults.length),
            avgTimeMs: allResults.reduce((sum, r) => sum + r.newBaseline.timeMs, 0) / allResults.length,
            pathSource: 'Self-contained (integrated)'
        },
        improvement: {
            profitIncrease: allResults.filter(r => BigNumber.from(r.improvement.profitDiff).gt(0)).length,
            profitDecrease: allResults.filter(r => BigNumber.from(r.improvement.profitDiff).lt(0)).length,
            profitSame: allResults.filter(r => BigNumber.from(r.improvement.profitDiff).isZero()).length,
            avgPercentImprovement: allResults.reduce((sum, r) => sum + r.improvement.profitPercent, 0) / allResults.length
        }
    };

    console.log('\nTable 6: Self-contained baseline vs. external path dependency');
    console.log('-'.repeat(60));
    console.log('Baseline Type         | Paths     | Avg Profit (ETH) | Time (ms)');
    console.log('-'.repeat(60));
    console.log(`External dependency   | Given (8) | ${(parseInt(summary.oldBaseline.avgNetProfit.toString()) / 1e18).toFixed(6)} | ${summary.oldBaseline.avgTimeMs.toFixed(1)}`);
    console.log(`Self-contained (new)  | ${summary.newBaseline.avgPathsFound.toFixed(0)}-${summary.newBaseline.avgPathsUsed.toFixed(0)} | ${(parseInt(summary.newBaseline.avgNetProfit.toString()) / 1e18).toFixed(6)} | ${summary.newBaseline.avgTimeMs.toFixed(1)}`);
    console.log('-'.repeat(60));
    console.log(`\nImprovement: ${summary.improvement.avgPercentImprovement.toFixed(2)}% average`);
    console.log(`Better: ${summary.improvement.profitIncrease}, Worse: ${summary.improvement.profitDecrease}, Same: ${summary.improvement.profitSame}`);

    // Save summary for easy reference
    fs.writeFileSync(
        path.join(path.dirname(outPath), 'baseline_comparison_summary.json'),
        JSON.stringify(summary, null, 2)
    );

    console.log(`\n✅ Results saved to ${outPath}`);
}

main().catch(console.error);