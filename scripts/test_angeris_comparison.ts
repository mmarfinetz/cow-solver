#!/usr/bin/env ts-node
import path from 'path';
import { BigNumber } from '@ethersproject/bignumber';
import { DualDecompositionOptimizer } from '../src/engines/DualDecompositionOptimizer';
import { AngerisBaseline } from '../src/engines/AngerisBaseline';
import { loadInstances, toMarketsByToken } from './bench/dataset/loader';

async function main() {
  const instancesDir = path.join(process.cwd(), 'benchmarks/instances');
  const instances = loadInstances(instancesDir);

  // Test on first small instance
  const inst = instances.find(i => i.meta.orderSizeClass === 'small') || instances[0];
  console.log('\n=== COMPARING BASELINES ===');
  console.log('Instance:', inst.meta.id);
  console.log('Order size:', inst.meta.orderSizeClass);
  console.log('Fragmentation:', inst.meta.fragmentation);
  console.log('Markets:', inst.markets.length);
  console.log('\n');

  const marketsByToken = toMarketsByToken(inst);
  const markets = Object.values(marketsByToken).flat();

  // Remove duplicate markets (same marketAddress)
  const uniqueMarkets = Array.from(
    new Map(markets.map(m => [m.marketAddress, m])).values()
  );

  console.log('Total market entries:', markets.length);
  console.log('Unique markets:', uniqueMarkets.length);
  console.log('\n');

  // Test old Bellman-Ford baseline
  console.log('=== OLD BASELINE (Bellman-Ford) ===');
  const dual = new DualDecompositionOptimizer({
    maxIterations: 50,
    maxPathLength: 4,
    minProfitThreshold: BigNumber.from(0)
  });

  const oldResult = await dual.optimize(marketsByToken);
  console.log('Paths found:', oldResult.optimalPaths.length);
  console.log('Total profit:', oldResult.totalExpectedProfit.toString(), 'wei');
  console.log('\n');

  // Test new Angeris baseline
  console.log('=== NEW ANGERIS BASELINE ===');
  const angeris = new AngerisBaseline({
    maxIters: 100,
    verbose: false
  });

  const angerisResult = await angeris.optimize(uniqueMarkets);
  console.log('Paths found:', angerisResult.length);

  if (angerisResult.length > 0) {
    const totalProfit = angerisResult.reduce(
      (sum, path) => sum.add(path.expectedProfit),
      BigNumber.from(0)
    );
    console.log('Total profit:', totalProfit.toString(), 'wei');

    console.log('\nTop path:');
    const path = angerisResult[0];
    console.log('  Profit:', path.expectedProfit.toString(), 'wei');
    console.log('  Volume:', path.volume.toString(), 'wei');
    console.log('  Tokens:', path.tokens.map(t => t.slice(0, 10)).join(' -> '));
  } else {
    console.log('Total profit: 0 wei');
  }

  console.log('\n=== SUMMARY ===');
  console.log('Old baseline works:', oldResult.optimalPaths.length > 0 ? 'YES ✓' : 'NO ✗');
  console.log('Angeris works:', angerisResult.length > 0 ? 'YES ✓' : 'NO ✗');
}

main().catch(e => { console.error(e); process.exit(1); });
