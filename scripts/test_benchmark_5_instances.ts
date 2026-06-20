#!/usr/bin/env ts-node
import { execSync } from 'child_process';
import path from 'path';
import fs from 'fs';

async function main() {
  const instancesDir = path.join(process.cwd(), 'benchmarks/instances');
  const instances = fs.readdirSync(instancesDir)
    .filter(f => f.endsWith('.json'))
    .slice(0, 5)
    .map(f => path.join(instancesDir, f));

  // Create temp directory with just 5 instances
  const tempDir = path.join(process.cwd(), 'benchmarks/temp_5');
  fs.mkdirSync(tempDir, { recursive: true });

  for (const src of instances) {
    const dest = path.join(tempDir, path.basename(src));
    fs.copyFileSync(src, dest);
  }

  console.log('Running benchmark on 5 instances with 2 seeds each...');
  console.log('This should take ~1-2 minutes.\n');

  const outPath = path.join(process.cwd(), 'benchmarks/results/test_5.json');
  try {
    execSync(
      `npx ts-node scripts/bench/run_benchmark.ts "${tempDir}" 2 "${outPath}" 2`,
      { cwd: process.cwd(), stdio: 'inherit' }
    );

    // Check results
    const results = JSON.parse(fs.readFileSync(outPath, 'utf-8'));
    console.log('\n=== RESULTS SUMMARY ===');
    console.log('Total runs:', results.length);

    let gaFound = 0;
    let splitFound = 0;
    let milpFound = 0;

    for (const r of results) {
      if (r.ga.gross !== '0') gaFound++;
      if (r.split.gross !== '0') splitFound++;
      if (r.milp.gross !== '0') milpFound++;
    }

    console.log('GA found profit:', gaFound, '/', results.length);
    console.log('Split found profit:', splitFound, '/', results.length);
    console.log('MILP found profit:', milpFound, '/', results.length);

    // Clean up
    fs.rmSync(tempDir, { recursive: true });

    if (splitFound > 0 || milpFound > 0) {
      console.log('\n✓ Success! Angeris baseline is finding opportunities for Split/MILP.');
    } else {
      console.log('\n⚠️ Warning: Baselines still returning 0 profit.');
    }
  } catch (e) {
    console.error('Benchmark failed:', e);
    process.exit(1);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
