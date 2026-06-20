#!/usr/bin/env ts-node
/**
 * Run mainnet validation using Tenderly fork and real pool data
 *
 * This is the main validation script that:
 * 1. Creates/connects to Tenderly fork
 * 2. Extracts real pool data
 * 3. Runs GA benchmarks
 * 4. Compares with synthetic results
 * 5. Generates profitability report
 *
 * Usage:
 *   Quick test (1 block):
 *     npx ts-node scripts/tenderly/validate-mainnet.ts --quick
 *
 *   Full validation (10+ blocks):
 *     npx ts-node scripts/tenderly/validate-mainnet.ts --full
 *
 *   Custom blocks:
 *     npx ts-node scripts/tenderly/validate-mainnet.ts 19100000 19100100
 */

import dotenv from 'dotenv';
dotenv.config();

import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { createTenderlyProvider } from '../../src/fork/TenderlyProvider';
import { TenderlyPoolExtractor } from '../../src/fork/TenderlyPoolExtractor';
import { HISTORICAL_BLOCKS } from './extract-pools';
import { logInfo, logError } from '../../src/utils/logger';

const execAsync = promisify(exec);

interface ValidationOptions {
  mode: 'quick' | 'full' | 'custom';
  blockNumbers?: number[];
  seeds?: number;
  outputDir?: string;
}

interface ValidationResult {
  mode: string;
  blocksProcessed: number;
  totalPools: number;
  totalInstances: number;
  totalRuns: number;
  profitableRuns: number;
  avgProfitEth: number;
  avgProfitUsd: number;
  avgExecutionTimeMs: number;
  successRate: number;
  totalTimeMs: number;
}

/**
 * Parse Wei string to ETH float
 */
function parseWeiToEth(weiStr: string): number {
  const isNegative = weiStr.startsWith('-');
  const absStr = isNegative ? weiStr.slice(1) : weiStr;
  const len = absStr.length;
  const ethStr = len > 18 ? absStr.slice(0, len - 18) + '.' + absStr.slice(len - 18) : '0.' + absStr.padStart(18, '0');
  const value = parseFloat(ethStr);
  return isNegative ? -value : value;
}

/**
 * Run validation
 */
async function runValidation(options: ValidationOptions): Promise<ValidationResult> {
  const startTime = Date.now();

  try {
    logInfo('Starting Tenderly mainnet validation', options);

    // Determine blocks to process
    let blockNumbers: number[];

    // Get current block number if needed
    const getCurrentBlock = async (): Promise<number> => {
      const ethers = require('ethers');
      const provider = new ethers.providers.JsonRpcProvider(process.env.ETHEREUM_RPC_URL);
      return await provider.getBlockNumber();
    };

    if (options.mode === 'quick') {
      // Use current block for quick validation
      const currentBlock = await getCurrentBlock();
      blockNumbers = [currentBlock];
      console.log(`\n🔄 QUICK VALIDATION (current block: ${currentBlock}, ~5 minutes)\n`);
    } else if (options.mode === 'full') {
      // Use recent blocks for full validation (last 10 blocks)
      const currentBlock = await getCurrentBlock();
      blockNumbers = Array.from({ length: 10 }, (_, i) => currentBlock - i * 10);
      console.log(`\n🔄 FULL VALIDATION (10 recent blocks: ${currentBlock} to ${currentBlock - 90})\n`);
    } else {
      blockNumbers = options.blockNumbers || [];
      console.log(`\n🔄 CUSTOM VALIDATION (${blockNumbers.length} blocks)\n`);
    }

    if (blockNumbers.length === 0) {
      throw new Error('No blocks specified for validation');
    }

    console.log('Steps:');
    console.log('  1. Create Tenderly fork');
    console.log('  2. Extract pool data');
    console.log('  3. Run GA benchmarks');
    console.log('  4. Analyze results\n');

    // Step 1: Create Tenderly fork
    console.log('Step 1: Creating Tenderly fork...');
    const tenderly = createTenderlyProvider({ network: 'mainnet' });
    const forkId = await tenderly.createFork(blockNumbers[0], 'mainnet-validation');
    console.log(`✓ Fork created: ${forkId}\n`);

    // Step 2: Extract pool data
    console.log('Step 2: Extracting pool data...');
    const extractor = new TenderlyPoolExtractor(tenderly);

    const extractionResults = await extractor.extractMultipleBlocks(blockNumbers);
    const totalPools = extractionResults.reduce((sum, r) => sum + r.pools.length, 0);

    console.log(`✓ Extracted ${totalPools} pools from ${blockNumbers.length} blocks\n`);

    // Create benchmark instances
    console.log('Step 3: Creating benchmark instances...');
    const benchmarkDir = path.join(__dirname, '../../benchmarks/instances/tenderly-validation');
    fs.mkdirSync(benchmarkDir, { recursive: true });

    let totalInstances = 0;

    for (const result of extractionResults) {
      const historicalBlock = HISTORICAL_BLOCKS.find(h => h.block === result.blockNumber);
      const gasRegime = historicalBlock?.gasRegime || 'medium';

      // Determine fragmentation
      const fragmentation = result.pools.length > 15 ? 'high' : result.pools.length > 8 ? 'medium' : 'low';
      const protocols = new Set(result.pools.map(p => p.protocol));
      const ammDiversity = protocols.size > 2 ? 'mixed_v2_v3_curve' : protocols.size > 1 ? 'mixed' : 'homogeneous_v2';

      // Create instances for different order sizes
      const orderSizes = [
        { class: 'small', wei: '1000000000000000000' },
        { class: 'medium', wei: '10000000000000000000' },
        { class: 'large', wei: '50000000000000000000' },
      ];

      for (const orderSize of orderSizes) {
        const instance = {
          meta: {
            id: `tenderly-${result.blockNumber}-${orderSize.class}-${gasRegime}`,
            orderSizeClass: orderSize.class,
            fragmentation,
            ammDiversity,
            gasRegime,
            baseToken: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
            quoteToken: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
            orderSizeWei: orderSize.wei,
            blockNumber: result.blockNumber,
            timestamp: result.timestamp,
          },
          markets: result.pools,
        };

        const filename = `${instance.meta.id}.json`;
        fs.writeFileSync(path.join(benchmarkDir, filename), JSON.stringify(instance, null, 2));
        totalInstances++;
      }
    }

    console.log(`✓ Created ${totalInstances} benchmark instances\n`);

    // Step 4: Run GA benchmarks
    console.log('Step 4: Running GA benchmarks...');
    const seeds = options.seeds || (options.mode === 'quick' ? 2 : 5);
    const resultsFile = path.join(
      __dirname,
      `../../benchmarks/results/tenderly-${options.mode}-${Date.now()}.json`
    );

    fs.mkdirSync(path.dirname(resultsFile), { recursive: true });

    console.log(`  Seeds: ${seeds}`);
    console.log(`  Instances: ${totalInstances}`);
    console.log(`  Total runs: ${totalInstances * seeds}`);
    console.log(`  (This may take ${options.mode === 'quick' ? '2-5' : '30-90'} minutes)\n`);

    try {
      await execAsync(
        `npx ts-node scripts/bench/run_benchmark.ts ${benchmarkDir} ${seeds} ${resultsFile} 1`
      );
    } catch (error: any) {
      console.error('Warning: Benchmark execution had issues, continuing with analysis...');
    }

    // Step 5: Analyze results
    console.log('\n\nStep 5: Analyzing results...');

    if (!fs.existsSync(resultsFile)) {
      throw new Error(`Results file not found: ${resultsFile}`);
    }

    const results = JSON.parse(fs.readFileSync(resultsFile, 'utf-8'));

    // Filter profitable runs
    const profitable = results.filter((r: any) => {
      if (r.ga.gross === '-1000000000000000000') return false;
      return parseWeiToEth(r.ga.net) > 0;
    });

    const validationResult: ValidationResult = {
      mode: options.mode,
      blocksProcessed: blockNumbers.length,
      totalPools,
      totalInstances,
      totalRuns: results.length,
      profitableRuns: profitable.length,
      avgProfitEth:
        profitable.length > 0
          ? profitable.reduce((sum: number, r: any) => sum + parseWeiToEth(r.ga.net), 0) / profitable.length
          : 0,
      avgProfitUsd:
        profitable.length > 0
          ? (profitable.reduce((sum: number, r: any) => sum + parseWeiToEth(r.ga.net), 0) / profitable.length) *
            2500
          : 0,
      avgExecutionTimeMs:
        profitable.length > 0
          ? profitable.reduce((sum: number, r: any) => sum + r.ga.timeMs, 0) / profitable.length
          : 0,
      successRate: results.length > 0 ? (profitable.length / results.length) * 100 : 0,
      totalTimeMs: Date.now() - startTime,
    };

    // Print summary
    console.log('\n' + '='.repeat(70));
    console.log('TENDERLY MAINNET VALIDATION RESULTS');
    console.log('='.repeat(70));
    console.log(`Mode:                    ${options.mode.toUpperCase()}`);
    console.log(`Blocks processed:        ${validationResult.blocksProcessed}`);
    console.log(`Total pools extracted:   ${validationResult.totalPools}`);
    console.log(`Benchmark instances:     ${validationResult.totalInstances}`);
    console.log(`Total GA runs:           ${validationResult.totalRuns}`);
    console.log('='.repeat(70));
    console.log(`Profitable runs:         ${validationResult.profitableRuns} / ${validationResult.totalRuns}`);
    console.log(`Success rate:            ${validationResult.successRate.toFixed(1)}%`);
    console.log(`Avg profit:              ${validationResult.avgProfitEth.toFixed(4)} ETH`);
    console.log(`Avg profit (USD):        $${validationResult.avgProfitUsd.toFixed(2)}`);
    console.log(`Avg execution time:      ${validationResult.avgExecutionTimeMs.toFixed(0)} ms`);
    console.log(`Total validation time:   ${(validationResult.totalTimeMs / 60000).toFixed(1)} minutes`);
    console.log('='.repeat(70));

    // Interpretation
    console.log('\nINTERPRETATION:\n');

    if (validationResult.avgProfitUsd > 250) {
      console.log('✅ EXCELLENT - Real mainnet profits look very promising!');
      console.log(`   Average $${validationResult.avgProfitUsd.toFixed(0)} per opportunity`);
      console.log(`   With 5-8 opportunities/day → $${(validationResult.avgProfitUsd * 6).toFixed(0)}/day potential`);
      console.log('   Recommendation: Proceed with production infrastructure build\n');
    } else if (validationResult.avgProfitUsd > 100) {
      console.log('✅ GOOD - Real mainnet profits are acceptable');
      console.log(`   Average $${validationResult.avgProfitUsd.toFixed(0)} per opportunity`);
      console.log(`   With 8-12 opportunities/day → $${(validationResult.avgProfitUsd * 10).toFixed(0)}/day potential`);
      console.log('   Recommendation: Proceed with production, focus on execution speed\n');
    } else if (validationResult.avgProfitUsd > 50) {
      console.log('⚠️  MARGINAL - Real mainnet profits are low but workable');
      console.log(`   Average $${validationResult.avgProfitUsd.toFixed(0)} per opportunity`);
      console.log(`   Would need 15-20 opportunities/day for $100/day target`);
      console.log('   Recommendation: Optimize GA speed, lower thresholds, or pivot to CoW\n');
    } else {
      console.log('❌ LOW PROFITS - Below viable threshold');
      console.log(`   Average $${validationResult.avgProfitUsd.toFixed(0)} per opportunity`);
      console.log('   Recommendation: Focus on CoW Protocol solver instead of MEV\n');
    }

    // Save validation report
    const reportFile = path.join(
      __dirname,
      `../../data/tenderly-validation-report-${Date.now()}.json`
    );
    fs.mkdirSync(path.dirname(reportFile), { recursive: true });
    fs.writeFileSync(reportFile, JSON.stringify(validationResult, null, 2));

    console.log(`\n📊 Full report saved: ${reportFile}\n`);

    return validationResult;
  } catch (error: any) {
    logError('Validation failed', error);
    throw error;
  }
}

/**
 * Main execution
 */
async function main() {
  const args = process.argv.slice(2);

  let options: ValidationOptions;

  if (args.includes('--quick')) {
    options = { mode: 'quick' };
  } else if (args.includes('--full')) {
    options = { mode: 'full' };
  } else if (args.length > 0 && !isNaN(parseInt(args[0]))) {
    options = {
      mode: 'custom',
      blockNumbers: args.map(arg => parseInt(arg, 10)),
    };
  } else {
    console.log('Usage:');
    console.log('  Quick validation:   npx ts-node scripts/tenderly/validate-mainnet.ts --quick');
    console.log('  Full validation:    npx ts-node scripts/tenderly/validate-mainnet.ts --full');
    console.log('  Custom blocks:      npx ts-node scripts/tenderly/validate-mainnet.ts 19100000 19100100\n');
    process.exit(0);
  }

  const result = await runValidation(options);

  console.log('\n✅ Validation complete!');
  console.log('\nNext steps:');
  console.log('  1. Review detailed results in benchmarks/results/');
  console.log('  2. Compare with synthetic: npx ts-node scripts/tenderly/compare-results.ts');
  console.log('  3. If profitable, proceed with production build\n');
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('\n❌ Validation failed:', error.message);
      process.exit(1);
    });
}

export { runValidation };
