#!/usr/bin/env ts-node
import path from 'path';
import { AngerisBaseline } from '../src/engines/AngerisBaseline';
import { loadInstances, toMarketsByToken } from './bench/dataset/loader';

async function main() {
  const instancesDir = path.join(process.cwd(), 'benchmarks/instances');
  const instances = loadInstances(instancesDir);

  // Test on first small instance (more likely to have profitable cycles)
  const inst = instances.find(i => i.meta.orderSizeClass === 'small') || instances[0];
  console.log('\n=== TESTING ANGERIS BASELINE ===');
  console.log('Instance:', inst.meta.id);
  console.log('Order size:', inst.meta.orderSizeClass);
  console.log('Fragmentation:', inst.meta.fragmentation);
  console.log('Markets:', inst.markets.length);
  console.log('\n');

  const marketsByToken = toMarketsByToken(inst);
  const markets = Object.values(marketsByToken).flat();

  const angeris = new AngerisBaseline({
    maxIters: 100,
    verbose: true
  });

  console.log('Running Angeris dual decomposition...\n');
  const paths = await angeris.optimize(markets);

  console.log('\n=== RESULTS ===');
  console.log('Profitable paths found:', paths.length);

  if (paths.length > 0) {
    console.log('\nTop 3 paths:');
    for (let i = 0; i < Math.min(3, paths.length); i++) {
      const path = paths[i];
      console.log(`\nPath ${i + 1}:`);
      console.log('  Profit:', path.expectedProfit.toString(), 'wei');
      console.log('  Volume:', path.volume.toString(), 'wei');
      console.log('  Tokens:', path.tokens.map(t => t.slice(0, 10)).join(' -> '));
      console.log('  Markets:', path.markets.length);
    }
  } else {
    console.log('\n⚠️ No profitable paths found');
    console.log('This may indicate the instance legitimately has no arbitrage opportunities.');
  }
}

main().catch(e => { console.error(e); process.exit(1); });
