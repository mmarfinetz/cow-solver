#!/usr/bin/env ts-node
import fs from 'fs';

const oldResults = JSON.parse(fs.readFileSync('benchmarks/results/results.json', 'utf-8'));
const newResults = JSON.parse(fs.readFileSync('benchmarks/results/results_angeris.json', 'utf-8'));

console.log('\n=== OLD RESULTS (Bellman-Ford) ===');
let oldGaPos = 0, oldSplitPos = 0, oldMilpPos = 0;
for (const r of oldResults) {
  if (parseFloat(r.ga.gross) > 0) oldGaPos++;
  if (parseFloat(r.split.gross) > 0) oldSplitPos++;
  if (parseFloat(r.milp.gross) > 0) oldMilpPos++;
}
console.log('GA profitable:', oldGaPos, '/', oldResults.length);
console.log('Split profitable:', oldSplitPos, '/', oldResults.length);
console.log('MILP profitable:', oldMilpPos, '/', oldResults.length);

console.log('\n=== NEW RESULTS (Angeris) ===');
let newGaPos = 0, newSplitPos = 0, newMilpPos = 0;
for (const r of newResults) {
  if (parseFloat(r.ga.gross) > 0) newGaPos++;
  if (parseFloat(r.split.gross) > 0) newSplitPos++;
  if (parseFloat(r.milp.gross) > 0) newMilpPos++;
}
console.log('GA profitable:', newGaPos, '/', newResults.length);
console.log('Split profitable:', newSplitPos, '/', newResults.length);
console.log('MILP profitable:', newMilpPos, '/', newResults.length);

// Check sample profitable instances
console.log('\n=== SAMPLE PROFITABLE INSTANCES (New) ===');
const profitable = newResults.filter((r: any) => parseFloat(r.split.gross) > 0).slice(0, 3);
for (const r of profitable) {
  console.log(`\n${r.id} (seed ${r.seed}):`);
  console.log('  GA gross:', r.ga.gross, '→ net:', r.ga.net);
  console.log('  Split gross:', r.split.gross, '→ net:', r.split.net);
  console.log('  MILP gross:', r.milp.gross, '→ net:', r.milp.net);
}
