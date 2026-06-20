#!/usr/bin/env ts-node
import path from 'path';
import fs from 'fs';
import { BigNumber } from '@ethersproject/bignumber';
import { DualDecompositionOptimizer } from '../src/engines/DualDecompositionOptimizer';
import { loadInstances, toMarketsByToken } from './bench/dataset/loader';

async function main() {
  const instancesDir = path.join(process.cwd(), 'benchmarks/instances');
  const instances = loadInstances(instancesDir);

  // Test on first instance
  const inst = instances[0];
  console.log('\n=== TESTING BASELINE ON SINGLE INSTANCE ===');
  console.log('Instance:', inst.meta.id);
  console.log('Order size:', inst.meta.orderSizeClass);
  console.log('Fragmentation:', inst.meta.fragmentation);
  console.log('Gas regime:', inst.meta.gasRegime);
  console.log('Markets count:', inst.markets.length);
  console.log('\n');

  const markets = toMarketsByToken(inst);
  const dual = new DualDecompositionOptimizer({
    maxIterations: 50,
    maxPathLength: 4,
    minProfitThreshold: BigNumber.from(0) // NO threshold - find any cycle
  });

  console.log('Running DualDecompositionOptimizer...\n');
  const result = await dual.optimize(markets);

  // Get graph statistics
  const stats = dual.getGraphStatistics();
  console.log('\n=== GRAPH STATISTICS ===');
  console.log('Nodes (tokens):', stats.nodes);
  console.log('Edges:', stats.edges);
  console.log('Average degree:', stats.avgDegree.toFixed(2));
  console.log('Max path length:', stats.maxPathLength);

  console.log('\n=== RESULTS ===');
  console.log('Optimal paths found:', result.optimalPaths.length);
  console.log('Total expected profit:', result.totalExpectedProfit.toString());
  console.log('Computation time:', result.computationTime, 'ms');

  if (result.optimalPaths.length > 0) {
    console.log('\nFirst path details:');
    const path = result.optimalPaths[0];
    console.log('  Tokens:', path.tokens.map(t => t.slice(0, 10)).join(' -> '));
    console.log('  Profit:', path.expectedProfit.toString());
    console.log('  Volume:', path.volume.toString());
    console.log('  Complexity:', path.complexity);
  } else {
    console.log('\n⚠️ No profitable paths found!');
    console.log('This explains why baselines return empty results.\n');
  }
}

main().catch(e => { console.error(e); process.exit(1); });
