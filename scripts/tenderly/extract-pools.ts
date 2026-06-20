#!/usr/bin/env ts-node
/**
 * Extract pool data from Tenderly fork
 *
 * Usage:
 *   npx ts-node scripts/tenderly/extract-pools.ts [forkId] [blockNumbers...]
 *   npx ts-node scripts/tenderly/extract-pools.ts abc123 19100000 19100100 19100200
 */

import fs from 'fs';
import path from 'path';
import { createTenderlyProvider } from '../../src/fork/TenderlyProvider';
import { TenderlyPoolExtractor, BatchExtractionResult } from '../../src/fork/TenderlyPoolExtractor';
import { logInfo, logError } from '../../src/utils/logger';

interface ExtractionOptions {
  forkId?: string;
  blockNumbers: number[];
  outputDir?: string;
  createBenchmarkInstances?: boolean;
}

/**
 * Historical blocks with known arbitrage opportunities
 */
export const HISTORICAL_BLOCKS = [
  { block: 19100000, description: 'High volatility period', gasRegime: 'medium' },
  { block: 19100100, description: 'Large arbitrage opportunity', gasRegime: 'high' },
  { block: 19100200, description: 'Multi-path arbitrage', gasRegime: 'medium' },
  { block: 19100300, description: 'Cross-DEX opportunity', gasRegime: 'low' },
  { block: 19100400, description: 'Fragmented liquidity', gasRegime: 'medium' },
  { block: 19200000, description: 'V2/V3 arbitrage', gasRegime: 'high' },
  { block: 19200100, description: 'Stablecoin arbitrage', gasRegime: 'low' },
  { block: 19200200, description: 'Multiple token pairs', gasRegime: 'medium' },
  { block: 19300000, description: 'Large order opportunity', gasRegime: 'high' },
  { block: 19300100, description: 'Split-flow scenario', gasRegime: 'medium' },
];

/**
 * Create benchmark instances from extracted pools
 */
function createBenchmarkInstances(result: BatchExtractionResult, gasRegime: string): any[] {
  const instances: any[] = [];

  // Determine fragmentation
  const fragmentation = result.pools.length > 15 ? 'high' : result.pools.length > 8 ? 'medium' : 'low';

  // Determine AMM diversity
  const protocols = new Set(result.pools.map(p => p.protocol));
  const ammDiversity =
    protocols.size > 2 ? 'mixed_v2_v3_curve' : protocols.size > 1 ? 'mixed' : 'homogeneous_v2';

  // Create instances for different order sizes
  const orderSizes = [
    { class: 'small', wei: '1000000000000000000' }, // 1 ETH
    { class: 'medium', wei: '10000000000000000000' }, // 10 ETH
    { class: 'large', wei: '50000000000000000000' }, // 50 ETH
  ];

  for (const orderSize of orderSizes) {
    instances.push({
      meta: {
        id: `tenderly-${result.blockNumber}-${orderSize.class}-${gasRegime}`,
        orderSizeClass: orderSize.class,
        fragmentation,
        ammDiversity,
        gasRegime,
        baseToken: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', // WETH
        quoteToken: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', // USDC
        orderSizeWei: orderSize.wei,
        blockNumber: result.blockNumber,
        timestamp: result.timestamp,
        gasPrice: result.gasPrice,
        baseFee: result.baseFee,
      },
      markets: result.pools,
    });
  }

  return instances;
}

/**
 * Extract pools from specified blocks
 */
async function extractPools(options: ExtractionOptions): Promise<void> {
  try {
    logInfo('Starting Tenderly pool extraction', {
      forkId: options.forkId,
      blockCount: options.blockNumbers.length,
    });

    // Create or connect to Tenderly fork
    const tenderly = createTenderlyProvider({ network: 'mainnet' });

    let forkId = options.forkId;
    if (!forkId) {
      logInfo('No fork ID provided, creating new fork');
      forkId = await tenderly.createFork(options.blockNumbers[0], 'pool-extraction');
    }

    // Create pool extractor
    const extractor = new TenderlyPoolExtractor(tenderly);

    // Extract pools from all blocks
    const results: BatchExtractionResult[] = [];

    for (const blockNumber of options.blockNumbers) {
      console.log(`\nExtracting block ${blockNumber}...`);

      const result = await extractor.extractPoolsAtBlock(blockNumber);
      results.push(result);

      console.log(`✓ Extracted ${result.pools.length} pools in ${result.extractionTimeMs}ms`);
      console.log(`  Gas Price: ${(parseInt(result.gasPrice) / 1e9).toFixed(2)} gwei`);
      console.log(`  Base Fee: ${(parseInt(result.baseFee) / 1e9).toFixed(2)} gwei`);
    }

    // Save results
    const outputDir = options.outputDir || path.join(__dirname, '../../data/tenderly-pools');
    fs.mkdirSync(outputDir, { recursive: true });

    // Save raw extraction results
    const resultsFile = path.join(outputDir, 'extraction-results.json');
    fs.writeFileSync(resultsFile, JSON.stringify(results, null, 2));
    console.log(`\n✓ Saved extraction results: ${resultsFile}`);

    // Create benchmark instances if requested
    if (options.createBenchmarkInstances) {
      console.log('\nCreating benchmark instances...');

      const benchmarkDir = path.join(__dirname, '../../benchmarks/instances/tenderly');
      fs.mkdirSync(benchmarkDir, { recursive: true });

      let totalInstances = 0;

      for (const result of results) {
        // Find gas regime for this block
        const historicalBlock = HISTORICAL_BLOCKS.find(h => h.block === result.blockNumber);
        const gasRegime = historicalBlock?.gasRegime || 'medium';

        const instances = createBenchmarkInstances(result, gasRegime);

        for (const instance of instances) {
          const filename = `${instance.meta.id}.json`;
          const filepath = path.join(benchmarkDir, filename);
          fs.writeFileSync(filepath, JSON.stringify(instance, null, 2));
          totalInstances++;
        }
      }

      console.log(`✓ Created ${totalInstances} benchmark instances in ${benchmarkDir}`);
    }

    // Summary
    console.log('\n' + '='.repeat(60));
    console.log('EXTRACTION COMPLETE');
    console.log('='.repeat(60));
    console.log(`Blocks processed: ${results.length}`);
    console.log(`Total pools: ${results.reduce((sum, r) => sum + r.pools.length, 0)}`);
    console.log(`Avg pools per block: ${(results.reduce((sum, r) => sum + r.pools.length, 0) / results.length).toFixed(1)}`);
    console.log(`Total time: ${results.reduce((sum, r) => sum + r.extractionTimeMs, 0)}ms`);
    console.log('='.repeat(60));

    // Protocol breakdown
    const protocolCounts: Record<string, number> = {};
    for (const result of results) {
      for (const pool of result.pools) {
        protocolCounts[pool.protocol] = (protocolCounts[pool.protocol] || 0) + 1;
      }
    }

    console.log('\nProtocol Breakdown:');
    for (const [protocol, count] of Object.entries(protocolCounts).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${protocol.padEnd(15)}: ${count} pools`);
    }
    console.log('='.repeat(60) + '\n');

  } catch (error: any) {
    logError('Pool extraction failed', error);
    throw error;
  }
}

/**
 * Main execution
 */
async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    console.log('Usage: npx ts-node scripts/tenderly/extract-pools.ts [forkId] [blockNumbers...]');
    console.log('\nExamples:');
    console.log('  Extract from specific blocks:');
    console.log('    npx ts-node scripts/tenderly/extract-pools.ts abc123 19100000 19100100');
    console.log('  Extract from historical blocks (no fork ID):');
    console.log('    npx ts-node scripts/tenderly/extract-pools.ts 19100000 19100100');
    console.log('  Extract all historical blocks:');
    console.log('    npx ts-node scripts/tenderly/extract-pools.ts --all\n');
    process.exit(0);
  }

  let forkId: string | undefined;
  let blockNumbers: number[];

  // Check if first arg is --all flag
  if (args[0] === '--all') {
    blockNumbers = HISTORICAL_BLOCKS.map(h => h.block);
    console.log(`\nExtracting ${blockNumbers.length} historical blocks with known arbitrage opportunities\n`);
  } else {
    // Check if first arg looks like a fork ID (not a number)
    if (isNaN(parseInt(args[0]))) {
      forkId = args[0];
      blockNumbers = args.slice(1).map(arg => parseInt(arg, 10));
    } else {
      blockNumbers = args.map(arg => parseInt(arg, 10));
    }

    // Validate block numbers
    if (blockNumbers.some(isNaN)) {
      console.error('Error: All block numbers must be valid integers');
      process.exit(1);
    }

    if (blockNumbers.length === 0) {
      console.error('Error: At least one block number is required');
      process.exit(1);
    }
  }

  await extractPools({
    forkId,
    blockNumbers,
    createBenchmarkInstances: true,
  });

  console.log('\n✅ Pool extraction complete!');
  console.log('\nNext steps:');
  console.log('  1. Run benchmarks: npm run bench:tenderly');
  console.log('  2. Analyze results: npx ts-node scripts/tenderly/analyze-profits.ts\n');
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('\n❌ Extraction failed:', error.message);
      process.exit(1);
    });
}

export { extractPools };
