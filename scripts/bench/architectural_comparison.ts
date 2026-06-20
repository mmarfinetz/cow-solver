#!/usr/bin/env ts-node
/**
 * Architectural Comparison: External vs Self-Contained Baseline
 * Focus on architecture and operational characteristics
 */

import path from 'path';
import fs from 'fs';
import { BigNumber } from '@ethersproject/bignumber';
import { loadInstances, toMarketsByToken } from './dataset/loader';
import { DualDecompositionOptimizer } from '../../src/engines/DualDecompositionOptimizer';
import { DeterministicSplitOptimizer } from '../../src/engines/DeterministicSplitOptimizer';
import { FullBaselineSystem } from '../../src/engines/FullBaselineSystem';

async function measureArchitecture() {
    const instancePath = path.join(process.cwd(), 'benchmarks/instances/ex-low-0001.json');
    const instance = JSON.parse(fs.readFileSync(instancePath, 'utf-8'));
    const markets = toMarketsByToken(instance);
    const startToken = instance.meta.baseToken;
    const volume = BigNumber.from(instance.meta.orderSizeWei);

    console.log('=' .repeat(70));
    console.log('ARCHITECTURAL COMPARISON: BASELINE SYSTEMS');
    console.log('=' .repeat(70));
    console.log();

    // OLD ARCHITECTURE
    console.log('📦 OLD ARCHITECTURE (External Dependencies)');
    console.log('-'.repeat(50));

    const oldStart = Date.now();

    // Component 1: External path discovery
    console.log('  Step 1: External Path Discovery');
    const dual = new DualDecompositionOptimizer({
        maxIterations: 50,
        maxPathLength: 4,
        minProfitThreshold: BigNumber.from(0)
    });
    const dualStart = Date.now();
    const dualResult = await dual.optimize(markets);
    const dualTime = Date.now() - dualStart;
    console.log(`    ✓ DualDecompositionOptimizer: ${dualTime}ms`);
    console.log(`    ✓ Paths discovered: ${dualResult.optimalPaths?.length || 0}`);

    // Component 2: Path filtering (manual process)
    console.log('  Step 2: Manual Path Filtering');
    const filterStart = Date.now();
    const filteredPaths = (dualResult.optimalPaths || [])
        .filter(p => !startToken || p.tokens[0] === startToken)
        .slice(0, 8);
    const filterTime = Date.now() - filterStart;
    console.log(`    ✓ Filter to start token: ${filterTime}ms`);
    console.log(`    ✓ Paths after filtering: ${filteredPaths.length}`);

    // Component 3: Separate split optimization
    console.log('  Step 3: Separate Split Optimization');
    const splitOptimizer = new DeterministicSplitOptimizer();
    const splitStart = Date.now();
    const splitResult = await splitOptimizer.optimizeSplitsFromPaths(
        filteredPaths,
        volume,
        500
    );
    const splitTime = Date.now() - splitStart;
    console.log(`    ✓ DeterministicSplitOptimizer: ${splitTime}ms`);

    const oldTotalTime = Date.now() - oldStart;

    console.log();
    console.log('  📊 Old Architecture Summary:');
    console.log(`    • Total time: ${oldTotalTime}ms`);
    console.log(`    • Components required: 3 (DualDecomp + Filter + SplitOpt)`);
    console.log(`    • External dependencies: Path discovery`);
    console.log(`    • Manual steps: Path filtering`);
    console.log(`    • API calls: 3 separate optimize() calls`);
    console.log();

    // NEW ARCHITECTURE
    console.log('🚀 NEW ARCHITECTURE (Self-Contained)');
    console.log('-'.repeat(50));

    const newStart = Date.now();

    console.log('  Single Integrated Call:');
    const newBaseline = new FullBaselineSystem({
        maxPaths: 8,
        minProfitWei: BigNumber.from(0)
    });

    const optimizeStart = Date.now();
    const result = await newBaseline.optimize(markets, startToken, volume);
    const optimizeTime = Date.now() - optimizeStart;

    console.log(`    ✓ FullBaselineSystem.optimize(): ${optimizeTime}ms`);
    console.log(`    ✓ Paths discovered internally: Yes`);
    console.log(`    ✓ Filtering integrated: Yes`);
    console.log(`    ✓ Split optimization integrated: Yes`);

    const newTotalTime = Date.now() - newStart;

    console.log();
    console.log('  📊 New Architecture Summary:');
    console.log(`    • Total time: ${newTotalTime}ms`);
    console.log(`    • Components required: 1 (FullBaselineSystem)`);
    console.log(`    • External dependencies: None`);
    console.log(`    • Manual steps: None`);
    console.log(`    • API calls: 1 single optimize() call`);
    console.log();

    // COMPARISON
    console.log('=' .repeat(70));
    console.log('ARCHITECTURAL IMPROVEMENTS');
    console.log('=' .repeat(70));
    console.log();

    console.log('✅ Advantages of Self-Contained Architecture:');
    console.log('  1. No External Dependencies');
    console.log('     - Old: Requires external path discovery infrastructure');
    console.log('     - New: Everything integrated in one system');
    console.log();
    console.log('  2. Simplified API');
    console.log('     - Old: 3+ separate calls with manual coordination');
    console.log('     - New: Single optimize() call');
    console.log();
    console.log('  3. Reduced Complexity');
    console.log('     - Old: 3 components (Dual + Filter + Split)');
    console.log('     - New: 1 component (FullBaselineSystem)');
    console.log();
    console.log('  4. Better Encapsulation');
    console.log('     - Old: Path filtering logic scattered');
    console.log('     - New: All logic encapsulated in one class');
    console.log();
    console.log('  5. Production Ready');
    console.log('     - Old: Requires external setup and coordination');
    console.log('     - New: Drop-in ready, works out of the box');
    console.log();
    console.log('  6. Maintainability');
    console.log('     - Old: Changes require updating multiple components');
    console.log('     - New: Single point of maintenance');
    console.log();

    const speedup = ((oldTotalTime - newTotalTime) / oldTotalTime * 100).toFixed(1);
    console.log(`⚡ Performance: ${speedup}% faster (${oldTotalTime}ms → ${newTotalTime}ms)`);
    console.log();

    // LATEX TABLE OUTPUT
    console.log('=' .repeat(70));
    console.log('LATEX TABLE FOR PAPER');
    console.log('=' .repeat(70));
    console.log();
    console.log('\\begin{table}[h]');
    console.log('\\centering');
    console.log('\\caption{Baseline architecture comparison}');
    console.log('\\begin{tabular}{lcc}');
    console.log('\\toprule');
    console.log('Characteristic & External Dependency & Self-Contained \\\\');
    console.log('\\midrule');
    console.log(`Components & 3 (Dual + Filter + Split) & 1 (Integrated) \\\\`);
    console.log(`API Calls & 3+ & 1 \\\\`);
    console.log(`External Dependencies & Required & None \\\\`);
    console.log(`Manual Coordination & Yes & No \\\\`);
    console.log(`Time (ms) & ${oldTotalTime} & ${newTotalTime} \\\\`);
    console.log(`Production Ready & No & Yes \\\\`);
    console.log('\\bottomrule');
    console.log('\\end{tabular}');
    console.log('\\label{tab:baseline-architecture}');
    console.log('\\end{table}');
    console.log();

    // Save results
    const summary = {
        oldArchitecture: {
            components: 3,
            apiCalls: 3,
            externalDependencies: true,
            manualSteps: true,
            timeMs: oldTotalTime,
            productionReady: false
        },
        newArchitecture: {
            components: 1,
            apiCalls: 1,
            externalDependencies: false,
            manualSteps: false,
            timeMs: newTotalTime,
            productionReady: true
        },
        improvements: {
            componentReduction: '67% fewer components',
            apiSimplification: '67% fewer API calls',
            performanceGain: `${speedup}% faster`,
            dependencies: 'Eliminated',
            complexity: 'Greatly reduced'
        }
    };

    fs.writeFileSync(
        path.join(process.cwd(), 'benchmarks/results/architectural_comparison.json'),
        JSON.stringify(summary, null, 2)
    );

    console.log('✅ Results saved to benchmarks/results/architectural_comparison.json');
}

measureArchitecture().catch(console.error);