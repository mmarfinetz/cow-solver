#!/usr/bin/env ts-node
import path from 'path';
import { loadInstances } from './loader';

const DIR = process.argv[2] || path.join(process.cwd(), 'benchmarks/instances');

function main() {
  const instances = loadInstances(DIR);
  const counts = new Map<string, number>();
  for (const inst of instances) {
    const m = inst.meta;
    const key = `${m.orderSizeClass}|${m.fragmentation}|${m.ammDiversity}|${m.gasRegime}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const summary = Array.from(counts.entries()).map(([k, v]) => ({ stratum: k, count: v }));
  console.log(JSON.stringify({ total: instances.length, strata: summary }, null, 2));
}

main();

