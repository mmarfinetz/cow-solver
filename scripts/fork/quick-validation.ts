#!/usr/bin/env ts-node
/**
 * Quick validation: Extract one block and test the workflow
 * Use this before running full batch extraction
 */

import { setupFork, stopFork } from './setup-fork-simple';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

async function main() {
  console.log('\n=== QUICK VALIDATION TEST ===\n');
  console.log('This will:');
  console.log('  1. Fork mainnet at block 19100000');
  console.log('  2. Extract pool data');
  console.log('  3. Create 3 test instances');
  console.log('  4. Run GA benchmark (1 instance, 2 seeds)');
  console.log('  5. Show results\n');

  const testBlock = 19100000;

  // Step 1: Setup fork
  console.log('Step 1: Forking mainnet...');
  await setupFork({
    blockNumber: testBlock,
    description: 'Quick validation test',
  });

  // Step 2: Extract pools
  console.log('\nStep 2: Extracting pool data...');
  try {
    await execAsync(`npx ts-node scripts/fork/extract-pools.ts ${testBlock}`);
  } catch (error: any) {
    console.error('Extraction failed:', error.message);
    process.exit(1);
  }

  // Step 3: Check instances created
  console.log('\nStep 3: Verifying instances...');
  const fs = require('fs');
  const instanceDir = 'benchmarks/instances/mainnet';
  const files = fs.readdirSync(instanceDir).filter((f: string) => f.includes(`${testBlock}`));

  if (files.length === 0) {
    console.error('❌ No instances created');
    process.exit(1);
  }

  console.log(`✓ Created ${files.length} instances:`);
  files.forEach((f: string) => console.log(`  - ${f}`));

  // Step 4: Run quick benchmark (1 instance, 2 seeds)
  console.log('\nStep 4: Running GA benchmark (this takes 30-60 seconds)...');
  const testInstance = files[0];
  const testInstancePath = `${instanceDir}/${testInstance}`;

  try {
    // Create temp directory with just this instance
    const tempDir = 'benchmarks/instances/mainnet-test';
    fs.mkdirSync(tempDir, { recursive: true });
    fs.copyFileSync(testInstancePath, `${tempDir}/${testInstance}`);

    await execAsync(
      `npx ts-node scripts/bench/run_benchmark.ts ${tempDir} 2 benchmarks/results/mainnet/quick-test.json 1`
    );

    // Read results
    const results = JSON.parse(fs.readFileSync('benchmarks/results/mainnet/quick-test.json', 'utf-8'));

    console.log('\n✓ Benchmark complete!\n');

    // Analyze
    const parseWeiToEth = (s: string) => {
      const neg = s.startsWith('-');
      const t = neg ? s.slice(1) : s;
      const len = t.length;
      const eth = len > 18 ? t.slice(0, len - 18) + '.' + t.slice(len - 18) : '0.' + t.padStart(18, '0');
      const v = parseFloat(eth);
      return neg ? -v : v;
    };

    const profitable = results.filter((r: any) => {
      if (r.ga.gross === '-1000000000000000000') return false;
      return parseWeiToEth(r.ga.net) > 0;
    });

    console.log('QUICK TEST RESULTS:');
    console.log(`  Total runs: ${results.length}`);
    console.log(`  GA profitable: ${profitable.length}/${results.length}`);

    if (profitable.length > 0) {
      const avgProfit = profitable.reduce((sum: number, r: any) => sum + parseWeiToEth(r.ga.net), 0) / profitable.length;
      const avgTime = profitable.reduce((sum: number, r: any) => sum + r.ga.timeMs, 0) / profitable.length;
      const avgSwaps = profitable.reduce((sum: number, r: any) => sum + r.ga.swaps, 0) / profitable.length;

      console.log(`  Avg profit: ${avgProfit.toFixed(4)} ETH ($${(avgProfit * 2500).toFixed(2)})`);
      console.log(`  Avg time: ${avgTime.toFixed(0)} ms`);
      console.log(`  Avg swaps: ${avgSwaps.toFixed(1)}\n`);

      if (avgProfit > 0.05) {
        console.log('✅ VALIDATION PASSED');
        console.log('   Real mainnet profits look reasonable (>0.05 ETH)');
        console.log('   Ready to run full benchmark on all blocks\n');
        console.log('Next: npm run fork:extract  (extract all 10 blocks)');
      } else {
        console.log('⚠️  PROFITS LOW');
        console.log('   Profits are <0.05 ETH ($125)');
        console.log('   May need to lower profit thresholds or adjust GA params\n');
      }
    } else {
      console.log('❌ NO PROFITABLE OPPORTUNITIES FOUND');
      console.log('   GA could not find profitable routes on real data');
      console.log('   Recommendations:');
      console.log('   - Check if pools had actual arbitrage at this block');
      console.log('   - Lower minProfitThreshold in benchmark config');
      console.log('   - Try different historical block\n');
    }

    // Cleanup temp
    fs.rmSync(tempDir, { recursive: true, force: true });

  } catch (error: any) {
    console.error('Benchmark failed:', error.message);
    process.exit(1);
  }
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
