#!/usr/bin/env ts-node
import fs from 'fs';

// Read aggregate.json
const data = JSON.parse(fs.readFileSync('benchmarks/results/aggregate.json', 'utf-8'));

console.log('% Table 5 data - Generated from aggregate.json with n=30 per stratum');
console.log('\\begin{tabular}{llllrrrr}');
console.log('\\toprule');
console.log('Order & Frag. & AMM & Gas & Mean $\\Delta S$ & 95\\% CI & $p$-value & $d$ \\\\ \\midrule');

// Sort strata by order size, fragmentation, and other attributes
const sorted = data.strata.sort((a: any, b: any) => {
  const orderMap: any = { small: 1, medium: 2, large: 3 };
  const fragMap: any = { low: 1, medium: 2, high: 3 };
  const gasMap: any = { low: 1, medium: 2, high: 3 };

  if (orderMap[a.key.orderSizeClass] !== orderMap[b.key.orderSizeClass]) {
    return orderMap[a.key.orderSizeClass] - orderMap[b.key.orderSizeClass];
  }
  if (fragMap[a.key.fragmentation] !== fragMap[b.key.fragmentation]) {
    return fragMap[a.key.fragmentation] - fragMap[b.key.fragmentation];
  }
  if (a.key.ammDiversity !== b.key.ammDiversity) {
    return a.key.ammDiversity.localeCompare(b.key.ammDiversity);
  }
  return gasMap[a.key.gasRegime] - gasMap[b.key.gasRegime];
});

for (const stratum of sorted) {
  const key = stratum.key;
  const mean = stratum.bootstrap.mean.toFixed(3);
  const ciLo = stratum.bootstrap.ci[0].toFixed(3);
  const ciHi = stratum.bootstrap.ci[1].toFixed(3);
  const pval = stratum.wilcoxon.p.toExponential(2);
  const d = stratum.effectSize.toFixed(2);

  // Format mean with sign
  const meanStr = parseFloat(mean) >= 0 ? `$+${mean}$` : `$${mean}$`;

  // Shorten AMM diversity names
  const amm = key.ammDiversity.replace('homogeneous_v2', 'homo\\_v2')
                               .replace('mixed_v2_v3_curve', 'mixed');

  console.log(`${key.orderSizeClass} & ${key.fragmentation} & ${amm} & ${key.gasRegime} & ${meanStr} & [${ciLo}, ${ciHi}] & ${pval} & ${d} \\\\`);
}

console.log('\\bottomrule');
console.log('\\end{tabular}');

// Also output summary statistics
console.log('\n% Summary statistics:');
const posCount = sorted.filter((s: any) => s.bootstrap.mean > 0).length;
const negCount = sorted.filter((s: any) => s.bootstrap.mean < 0).length;
const sigCount = sorted.filter((s: any) => s.wilcoxon.p < 0.05).length;

console.log(`% Positive improvements: ${posCount}/${sorted.length}`);
console.log(`% Negative improvements: ${negCount}/${sorted.length}`);
console.log(`% Statistically significant (p<0.05): ${sigCount}/${sorted.length}`);
console.log(`% All with n=${sorted[0]?.n || 'unknown'} seeds per stratum`);