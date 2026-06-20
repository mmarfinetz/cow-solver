#!/usr/bin/env ts-node
import path from 'path';
import { BigNumber } from '@ethersproject/bignumber';
import { DualDecompositionOptimizer } from '../src/engines/DualDecompositionOptimizer';
import { GeneticRouterEngine } from '../src/engines/GeneticRouterEngine';
import { loadInstances, toMarketsByToken } from './bench/dataset/loader';

async function main() {
  const instancesDir = path.join(process.cwd(), 'benchmarks/instances');
  const instances = loadInstances(instancesDir);

  // Test on first small instance (more likely to have profitable cycles)
  const inst = instances.find(i => i.meta.orderSizeClass === 'small') || instances[0];
  console.log('\n=== COMPARING GA vs BASELINE ===');
  console.log('Instance:', inst.meta.id);
  console.log('Order size:', inst.meta.orderSizeClass);
  console.log('Fragmentation:', inst.meta.fragmentation);
  console.log('\n');

  const markets = toMarketsByToken(inst);
  const startToken = inst.meta.baseToken;
  const volume = BigNumber.from(inst.meta.orderSizeWei);

  // Test baseline
  console.log('=== BASELINE (DualDecompositionOptimizer) ===');
  const dual = new DualDecompositionOptimizer({
    maxIterations: 50,
    maxPathLength: 4,
    minProfitThreshold: BigNumber.from(10).pow(15) // 0.001 ETH (lower threshold)
  });

  const baselineResult = await dual.optimize(markets);
  console.log('Paths found:', baselineResult.optimalPaths.length);
  console.log('Total profit:', baselineResult.totalExpectedProfit.toString(), 'wei\n');

  // Test GA
  console.log('=== GA (GeneticRouterEngine) ===');
  const ga = new GeneticRouterEngine(dual, {
    populationSize: 64,
    maxGenerations: 1000,
    timeBudgetMs: 1000,
    maxSplitPaths: 3,
    profileEnabled: false,
    logCandidates: false
  });

  const gaResult = await ga.optimize(markets, startToken, volume);
  const gaChrom = gaResult.bestChromosome;
  const gaGross = gaChrom?.fitness?.surplus || BigNumber.from(0);

  console.log('Best chromosome found:', gaChrom ? 'Yes' : 'No');
  console.log('Gross surplus:', gaGross.toString(), 'wei');
  console.log('Feasible:', gaChrom?.feasible ?? false);
  console.log('Generations:', gaResult.generations);
  console.log('Evaluations:', gaResult.totalEvaluations);

  if (gaChrom && gaChrom.paths.length > 0) {
    console.log('\nGA Best Path:');
    const path = gaChrom.paths[0];
    console.log('  Hops:', path.length);
    console.log('  From:', path[0]?.fromToken.slice(0, 10));
    console.log('  To:', path[path.length - 1]?.toToken.slice(0, 10));
    console.log('  Is cycle?', path[0]?.fromToken === path[path.length - 1]?.toToken);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
