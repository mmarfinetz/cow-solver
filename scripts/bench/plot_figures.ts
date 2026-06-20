#!/usr/bin/env ts-node
import fs from 'fs';
import path from 'path';

type Rec = {
  gasRegime: 'low'|'medium'|'high'|string;
  orderSizeClass?: string;
  fragmentation?: string;
  ammDiversity?: string;
  ga: { gross: string; net: string; swaps: number; timeMs?: number };
  gaCandidates?: { gen: number; gasUnits: number; gasCost: string; gross: string; net: string }[];
  split: { gross: string; net: string; swaps: number; timeMs?: number };
  milp: { gross: string; net: string; swaps: number; timeMs?: number };
};

function parseWeiToEthFloat(s: string): number {
  const neg = s.startsWith('-');
  const t = neg ? s.slice(1) : s;
  const len = t.length;
  const eth = len > 18 ? t.slice(0, len - 18) + '.' + t.slice(len - 18) : '0.' + t.padStart(18, '0');
  const v = parseFloat(eth);
  return neg ? -v : v;
}

function unique<T>(arr: T[]): T[] { return Array.from(new Set(arr)); }

function ensureDir(p: string) { fs.mkdirSync(p, { recursive: true }); }

function writeFile(fp: string, content: string) {
  ensureDir(path.dirname(fp));
  fs.writeFileSync(fp, content);
}

function computeECDF(values: number[]) {
  const s = [...values].sort((a,b)=>a-b);
  return s.map((v,i)=>({x:v,y:(i+1)/s.length}));
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
  return sorted[idx];
}

function computeNonDominated(points: {x:number;y:number}[]) {
  // minimize x (gas), maximize y (surplus)
  const sorted = [...points].sort((a,b)=> a.x - b.x || b.y - a.y);
  const front: {x:number;y:number}[] = [];
  let bestY = -Infinity;
  for (const p of sorted) {
    if (p.y > bestY) {
      front.push(p);
      bestY = p.y;
    }
  }
  return front;
}

function svgLinePath(data: {x:number;y:number}[], xScale:(n:number)=>number, yScale:(n:number)=>number) {
  if (data.length === 0) return '';
  return data.map((d,i)=> `${i===0?'M':'L'}${xScale(d.x).toFixed(2)},${yScale(d.y).toFixed(2)}`).join(' ');
}

function makeAxisTicks(min:number,max:number,steps:number) {
  const arr:number[] = [];
  const step = (max-min)/steps;
  for (let i=0;i<=steps;i++) arr.push(min + i*step);
  return arr;
}

function renderSVG({width,height,padLeft,padBottom,title,xLabel,yLabel,curve,color,points,vline,frontierLine,annotations,scatterPoints}:{
  width:number;height:number;padLeft:number;padBottom:number;title:string;xLabel:string;yLabel:string;curve?:{data:{x:number;y:number}[];xMin:number;xMax:number;yMin:number;yMax:number};color?:string;points?:{data:{x:number;y:number}[];color?:string;radius?:number}[];vline?:number;frontierLine?:{data:{x:number;y:number}[];color?:string;label?:string};annotations?:{x:number;y:number;text:string}[];scatterPoints?:{data:{x:number;y:number}[];xMin:number;xMax:number;yMin:number;yMax:number;color?:string;radius?:number}[]
}) {
  const w = width, h = height, pl = padLeft, pb = padBottom, pr=20, pt=30;
  const plotW = w - pl - pr, plotH = h - pt - pb;

  // Use scatterPoints bounds if provided, otherwise fall back to curve bounds
  const bounds = scatterPoints?.[0] || curve || {xMin:0, xMax:1, yMin:0, yMax:1};
  const xScale = (x:number)=> pl + ( (x-bounds.xMin) / Math.max(1e-12,(bounds.xMax-bounds.xMin)) ) * plotW;
  const yScale = (y:number)=> pt + plotH - ( (y-bounds.yMin) / Math.max(1e-12,(bounds.yMax-bounds.yMin)) ) * plotH;

  const pathD = curve ? svgLinePath(curve.data, xScale, yScale) : '';
  const xticks = makeAxisTicks(bounds.xMin, bounds.xMax, 4);
  const yticks = makeAxisTicks(bounds.yMin, bounds.yMax, 4);

  // Render old-style points (for backward compatibility)
  const pointCircles = points ? points.map(pset => pset.data.map(p=>`<circle cx='${xScale(p.x).toFixed(2)}' cy='${yScale(p.y).toFixed(2)}' r='${pset.radius||2}' fill='${pset.color||'#444'}' opacity='0.6' />`).join('\n')).join('\n') : '';

  // Render new scatter points (each set can have different color/radius)
  const scatterCircles = scatterPoints ? scatterPoints.map(sset => sset.data.map(p=>`<circle cx='${xScale(p.x).toFixed(2)}' cy='${yScale(p.y).toFixed(2)}' r='${sset.radius||2}' fill='${sset.color||'#999'}' opacity='0.5' />`).join('\n')).join('\n') : '';

  const vlineEl = vline !== undefined && vline >= bounds.xMin && vline <= bounds.xMax ?
    `<line x1='${xScale(vline)}' y1='${pt}' x2='${xScale(vline)}' y2='${pt+plotH}' stroke='#cc0000' stroke-width='1.5' stroke-dasharray='4,4'/>` : '';
  const frontierPath = frontierLine ? svgLinePath(frontierLine.data, xScale, yScale) : '';
  const frontierEl = frontierLine ? `<path d='${frontierPath}' fill='none' stroke='${frontierLine.color||'#d62728'}' stroke-width='2.5' stroke-dasharray='none'/>` : '';
  const frontierLabel = frontierLine?.label ? `<text x='${pl+plotW-10}' y='${pt+15}' font-size='11' text-anchor='end' font-family='sans-serif' fill='${frontierLine.color||'#d62728'}'>${frontierLine.label}</text>` : '';
  const annotationEls = annotations ? annotations.map(a=>`<text x='${xScale(a.x)}' y='${yScale(a.y)-5}' font-size='9' text-anchor='middle' font-family='sans-serif' fill='#555'>${a.text}</text>`).join('') : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}'>
  <rect x='0' y='0' width='${w}' height='${h}' fill='white' />
  <text x='${w/2}' y='18' font-family='sans-serif' font-size='14' text-anchor='middle'>${title}</text>
  <!-- Axes -->
  <line x1='${pl}' y1='${pt}' x2='${pl}' y2='${pt+plotH}' stroke='#000'/>
  <line x1='${pl}' y1='${pt+plotH}' x2='${pl+plotW}' y2='${pt+plotH}' stroke='#000'/>
  <!-- Ticks X -->
  ${xticks.map(t=>`<line x1='${xScale(t)}' y1='${pt+plotH}' x2='${xScale(t)}' y2='${pt+plotH+5}' stroke='#000'/>`).join('')}
  ${xticks.map(t=>`<text x='${xScale(t)}' y='${pt+plotH+18}' font-size='10' text-anchor='middle' font-family='sans-serif'>${t.toFixed(2)}</text>`).join('')}
  <!-- Ticks Y -->
  ${yticks.map(t=>`<line x1='${pl-5}' y1='${yScale(t)}' x2='${pl}' y2='${yScale(t)}' stroke='#000'/>`).join('')}
  ${yticks.map(t=>`<text x='${pl-8}' y='${yScale(t)+3}' font-size='10' text-anchor='end' font-family='sans-serif'>${t.toFixed(2)}</text>`).join('')}
  <!-- Labels -->
  <text x='${pl+plotW/2}' y='${h-5}' font-family='sans-serif' font-size='12' text-anchor='middle'>${xLabel}</text>
  <text transform='translate(12,${pt+plotH/2}) rotate(-90)' font-family='sans-serif' font-size='12' text-anchor='middle'>${yLabel}</text>
  <!-- Reference Lines -->
  ${vlineEl}
  <!-- Data: path first (bottom layer) -->
  ${curve ? `<path d='${pathD}' fill='none' stroke='${color||'#000'}' stroke-width='2'/>` : ''}
  <!-- Scatter points (middle layer) -->
  ${scatterCircles}
  ${pointCircles}
  <!-- Frontier (top layer) -->
  ${frontierEl}
  ${frontierLabel}
  ${annotationEls}
</svg>`;
}

function extent<T>(arr: T[], accessor: (t: T) => number): {min:number;max:number} {
  let min = Infinity;
  let max = -Infinity;
  for (const el of arr) {
    const v = accessor(el);
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min)) min = 0;
  if (!Number.isFinite(max)) max = 1;
  return { min, max };
}

function renderBarChart({width, height, padLeft, padBottom, title, xLabel, yLabel, bars, yMax}:{
  width:number; height:number; padLeft:number; padBottom:number; title:string; xLabel:string; yLabel:string; bars:{label:string;value:number}[]; yMax:number;
}) {
  const w = width, h = height, pl = padLeft, pb = padBottom, pr=20, pt=30;
  const plotW = w - pl - pr, plotH = h - pt - pb;
  const barWidth = plotW / (bars.length * 1.5);
  const barSpacing = barWidth * 0.5;
  const yScale = (y:number)=> pt + plotH - (y / Math.max(1e-12, yMax)) * plotH;
  const yticks = makeAxisTicks(0, yMax, 4);

  const barEls = bars.map((b,i)=> {
    const x = pl + i * (barWidth + barSpacing) + barSpacing/2;
    const barH = plotH * (b.value / Math.max(1e-12, yMax));
    const y = pt + plotH - barH;
    return `<rect x='${x.toFixed(2)}' y='${y.toFixed(2)}' width='${barWidth.toFixed(2)}' height='${barH.toFixed(2)}' fill='#1f77b4' stroke='#333' stroke-width='1'/>
    <text x='${(x+barWidth/2).toFixed(2)}' y='${(pt+plotH+15).toFixed(2)}' font-size='9' text-anchor='middle' font-family='sans-serif'>${b.label}</text>
    <text x='${(x+barWidth/2).toFixed(2)}' y='${(y-3).toFixed(2)}' font-size='9' text-anchor='middle' font-family='sans-serif'>${(b.value*100).toFixed(1)}%</text>`;
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}'>
  <rect x='0' y='0' width='${w}' height='${h}' fill='white' />
  <text x='${w/2}' y='18' font-family='sans-serif' font-size='14' text-anchor='middle'>${title}</text>
  <!-- Y-axis -->
  <line x1='${pl}' y1='${pt}' x2='${pl}' y2='${pt+plotH}' stroke='#000'/>
  <line x1='${pl}' y1='${pt+plotH}' x2='${pl+plotW}' y2='${pt+plotH}' stroke='#000'/>
  <!-- Ticks Y -->
  ${yticks.map(t=>`<line x1='${pl-5}' y1='${yScale(t)}' x2='${pl}' y2='${yScale(t)}' stroke='#000'/>`).join('')}
  ${yticks.map(t=>`<text x='${pl-8}' y='${yScale(t)+3}' font-size='10' text-anchor='end' font-family='sans-serif'>${(t*100).toFixed(0)}%</text>`).join('')}
  <!-- Labels -->
  <text x='${pl+plotW/2}' y='${h-5}' font-family='sans-serif' font-size='12' text-anchor='middle'>${xLabel}</text>
  <text transform='translate(12,${pt+plotH/2}) rotate(-90)' font-family='sans-serif' font-size='12' text-anchor='middle'>${yLabel}</text>
  <!-- Bars -->
  ${barEls}
</svg>`;
}

async function main() {
  const resultsPath = process.argv[2] || path.join(process.cwd(), 'benchmarks/results/results.json');
  const outDir = process.argv[3] || path.join(process.cwd(), 'docs/figures');
  ensureDir(outDir);
  const raw = JSON.parse(fs.readFileSync(resultsPath, 'utf-8')) as Rec[];
  const regimes = unique(raw.map(r=>r.gasRegime));
  const latencySummary: Record<string, {p50:number;p90:number;p95:number;p99:number}> = {};

  // ECDF of absolute Δ net surplus (ETH) per gas regime - NO DIVISION
  for (const regime of regimes) {
    const subset = raw.filter(r=> r.gasRegime === regime);
    const deltaETH = subset.map(r => {
      const ga = parseWeiToEthFloat(r.ga.net);
      const base = Math.max(parseWeiToEthFloat(r.split.net), parseWeiToEthFloat(r.milp.net));
      return ga - base; // absolute ETH improvement
    });
    const ecdf = computeECDF(deltaETH);
    const xExt = extent(deltaETH, (x:number)=>x);
    const xMin = Math.min(xExt.min * 1.1, -0.1);
    const xMax = Math.max(xExt.max * 1.1, 0.1);
    const svg = renderSVG({
      width: 520, height: 360, padLeft: 60, padBottom: 40,
      title: `ECDF of Δ net surplus (ETH), ${regime} gas`, xLabel: 'Δ Net surplus (ETH)', yLabel: 'ECDF',
      curve: { data: ecdf, xMin, xMax, yMin: 0, yMax: 1 }, color: '#1f77b4'
    });
    writeFile(path.join(outDir, `ecdf_delta_surplus_gas_${regime}.svg`), svg);
  }

  // Win rate bar charts by fragmentation and gas regime
  const frags = unique(raw.map(r=>r.fragmentation).filter(x=>x)) as string[];
  const winRateByFrag = frags.map(f => {
    const subset = raw.filter(r=> r.fragmentation === f);
    const wins = subset.filter(r => {
      const ga = parseWeiToEthFloat(r.ga.net);
      const base = Math.max(parseWeiToEthFloat(r.split.net), parseWeiToEthFloat(r.milp.net));
      return ga > base;
    }).length;
    return { label: f, value: wins / Math.max(subset.length, 1) };
  });
  const fragBarSvg = renderBarChart({
    width: 520, height: 360, padLeft: 60, padBottom: 50,
    title: 'Win rate by fragmentation', xLabel: 'Fragmentation', yLabel: 'Win rate',
    bars: winRateByFrag, yMax: 1.0
  });
  writeFile(path.join(outDir, 'winrate_by_fragmentation.svg'), fragBarSvg);

  const winRateByGas = regimes.map(g => {
    const subset = raw.filter(r=> r.gasRegime === g);
    const wins = subset.filter(r => {
      const ga = parseWeiToEthFloat(r.ga.net);
      const base = Math.max(parseWeiToEthFloat(r.split.net), parseWeiToEthFloat(r.milp.net));
      return ga > base;
    }).length;
    return { label: String(g), value: wins / Math.max(subset.length, 1) };
  });
  const gasBarSvg = renderBarChart({
    width: 520, height: 360, padLeft: 60, padBottom: 50,
    title: 'Win rate by gas regime', xLabel: 'Gas regime', yLabel: 'Win rate',
    bars: winRateByGas, yMax: 1.0
  });
  writeFile(path.join(outDir, 'winrate_by_gas.svg'), gasBarSvg);

  // Pareto fronts per regime: trade-off between net surplus (ETH) and gas cost (ETH)
  // NOW WITH: baseline overlay, "empirical Pareto frontier" label, gas price annotations
  for (const regime of regimes) {
    const subset = raw.filter(r=> r.gasRegime === regime);
    const gweiByRegime: Record<string, number> = { low: 10, medium: 30, high: 80 };
    const gasGwei = gweiByRegime[String(regime)] ?? 30;
    const pts: {x:number;y:number}[] = [];
    const baselinePts: {x:number;y:number}[] = [];

    for (const r of subset as any[]) {
      // Collect GA candidate cloud
      if (Array.isArray(r.gaCandidates) && r.gaCandidates.length > 0) {
        for (const c of r.gaCandidates) {
          const x = parseWeiToEthFloat(String(c.gasCost));
          const y = parseWeiToEthFloat(String(c.net));
          const grossStr = String((c as any).gross ?? '');
          const gasUnitsVal = (() => {
            try { return BigInt((c as any).gasUnits); } catch { return 0n; }
          })();
          const looksInfeasible = grossStr === '-1000000000000000000' || gasUnitsVal > 10000000n;
          const looksCrazy = x <= 0 || x > 5 || !isFinite(x) || !isFinite(y) || Math.abs(y) > 1000;
          if (!looksInfeasible && !looksCrazy) pts.push({ x, y });
        }
      } else {
        const gasUnits = (r.ga?.swaps || 0) * 150000 + 80000;
        const gasCostEth = gasUnits * gasGwei * 1e-9;
        const netEth = parseWeiToEthFloat(r.ga?.net || '0');
        if (isFinite(gasCostEth) && isFinite(netEth)) pts.push({ x: gasCostEth, y: netEth });
      }
      // Collect baseline points (split and MILP)
      const splitGas = (r.split?.swaps || 0) * 150000 + 80000;
      const splitCost = splitGas * gasGwei * 1e-9;
      const splitNet = parseWeiToEthFloat(r.split?.net || '0');
      if (isFinite(splitCost) && isFinite(splitNet) && splitCost > 0) baselinePts.push({ x: splitCost, y: splitNet });

      const milpGas = (r.milp?.swaps || 0) * 150000 + 80000;
      const milpCost = milpGas * gasGwei * 1e-9;
      const milpNet = parseWeiToEthFloat(r.milp?.net || '0');
      if (isFinite(milpCost) && isFinite(milpNet) && milpCost > 0) baselinePts.push({ x: milpCost, y: milpNet });
    }

    // Keep only profitable (net surplus > 0)
    const ptsPos = pts.filter(p => isFinite(p.y) && p.y > 0 && isFinite(p.x) && p.x >= 0);
    const basePtsPos = baselinePts.filter(p => isFinite(p.y) && p.y > 0 && isFinite(p.x) && p.x >= 0);
    const front = computeNonDominated(ptsPos);

    // Robust axis ranges
    let xMin = 0, xMax = 1, yMin = 0, yMax = 1;
    const allPtsForRange = [...ptsPos, ...basePtsPos];
    if (allPtsForRange.length > 0) {
      const xs = [...allPtsForRange.map(p=>p.x)].sort((a,b)=>a-b);
      const ys = [...allPtsForRange.map(p=>p.y)].sort((a,b)=>a-b);
      const q01x = quantile(xs, 0.01);
      const q99x = quantile(xs, 0.99);
      const q01y = quantile(ys, 0.01);
      const q99y = quantile(ys, 0.99);
      xMin = Math.max(0, q01x * 0.95);
      xMax = Math.max(q99x * 1.05, xMin + 1e-4);
      yMin = Math.max(0, q01y * 0.95);
      yMax = Math.max(q99y * 1.05, yMin + 1e-4);
    }

    // Annotations: gas price in top-right
    const gasAnnotation = `${gasGwei} gwei`;
    const annotations = [{x: xMax * 0.9, y: yMax * 0.95, text: gasAnnotation}];

    // Use scatterPoints for proper point rendering (not connected lines)
    const svg = renderSVG({
      width: 520, height: 360, padLeft: 60, padBottom: 40,
      title: `Pareto: net surplus (post-gas) vs gas cost (${regime})`,
      xLabel: 'Gas cost (ETH)', yLabel: 'Net surplus (ETH, post-gas)',
      scatterPoints: [
        { data: ptsPos, xMin, xMax, yMin, yMax, color: '#cccccc', radius: 2.5 },  // GA cloud in light gray
      ],
      points: [
        { data: basePtsPos, color: '#ff7f0e', radius: 3.5 }  // baseline in orange (larger)
      ],
      frontierLine: { data: front, color: '#d62728', label: 'Empirical Pareto frontier' },
      annotations
    });
    writeFile(path.join(outDir, `pareto_gas_${regime}.svg`), svg);
  }

  // Latency ECDFs (GA convergence time) per gas regime + quantiles
  // NOW WITH: vertical 1.00-s reference line and quantiles in caption
  for (const regime of regimes) {
    const subset = raw.filter(r=> r.gasRegime === regime);
    const latS = subset.map(r => (r.ga.timeMs ?? 0) / 1000).filter(x => isFinite(x) && x >= 0);
    if (latS.length === 0) continue;
    const ecdf = computeECDF(latS);
    const sorted = [...latS].sort((a,b)=>a-b);
    const p50 = quantile(sorted, 0.50);
    const p90 = quantile(sorted, 0.90);
    const p95 = quantile(sorted, 0.95);
    const p99 = quantile(sorted, 0.99);

    latencySummary[regime] = { p50, p90, p95, p99 };

    // GA time budget is 1 s (soft cap); plotting window extends to 1.2 s to show overhead
    const xMin = 0;
    const xMax = 1.2;
    const titleWithQuantiles = `ECDF of GA search time (${regime} gas; 1 s soft cap). p50=${p50.toFixed(3)}s, p90=${p90.toFixed(3)}s, p95=${p95.toFixed(3)}s, p99=${p99.toFixed(3)}s`;

    const svg = renderSVG({
      width: 600, height: 360, padLeft: 60, padBottom: 60,
      title: titleWithQuantiles, xLabel: 'Search time (s)', yLabel: 'ECDF',
      curve: { data: ecdf, xMin, xMax, yMin: 0, yMax: 1 }, color: '#ff7f0e',
      vline: 1.0  // vertical reference line at 1.0 s
    });
    writeFile(path.join(outDir, `ecdf_latency_ga_${regime}.svg`), svg);
  }

  // Write latency summary JSON next to aggregate output
  try {
    const summaryPath = path.join(path.dirname(resultsPath), 'latency_summary.json');
    fs.writeFileSync(summaryPath, JSON.stringify(latencySummary, null, 2));
  } catch {}

  // Supplemental: ECDF by order size and fragmentation (absolute Δ ETH, NO DIVISION)
  const orderSizes = unique((raw as any).map((r:any)=> r.orderSizeClass).filter((x:any)=>x));
  for (const os of orderSizes) {
    const subset = (raw as any).filter((r:any)=> r.orderSizeClass === os);
    if (subset.length === 0) continue;
    const deltaETH = subset.map((r:any) => {
      const ga = parseWeiToEthFloat(r.ga.net);
      const base = Math.max(parseWeiToEthFloat(r.split.net), parseWeiToEthFloat(r.milp.net));
      return ga - base;
    });
    const ecdf = computeECDF(deltaETH);
    const xExt = extent(deltaETH, (x:number)=>x);
    const xMin = Math.min(xExt.min * 1.1, -0.1);
    const xMax = Math.max(xExt.max * 1.1, 0.1);
    const svg = renderSVG({ width: 520, height: 360, padLeft: 60, padBottom: 40,
      title: `ECDF of Δ net surplus (ETH), order=${os}`, xLabel: 'Δ Net surplus (ETH)', yLabel: 'ECDF',
      curve: { data: ecdf, xMin, xMax, yMin: 0, yMax: 1 }, color: '#2ca02c' });
    writeFile(path.join(outDir, `ecdf_delta_surplus_order_${os}.svg`), svg);
  }

  const fragsForECDF = unique((raw as any).map((r:any)=> r.fragmentation).filter((x:any)=>x));
  for (const f of fragsForECDF) {
    const subset = (raw as any).filter((r:any)=> r.fragmentation === f);
    if (subset.length === 0) continue;
    const deltaETH = subset.map((r:any) => {
      const ga = parseWeiToEthFloat(r.ga.net);
      const base = Math.max(parseWeiToEthFloat(r.split.net), parseWeiToEthFloat(r.milp.net));
      return ga - base;
    });
    const ecdf = computeECDF(deltaETH);
    const xExt = extent(deltaETH, (x:number)=>x);
    const xMin = Math.min(xExt.min * 1.1, -0.1);
    const xMax = Math.max(xExt.max * 1.1, 0.1);
    const svg = renderSVG({ width: 520, height: 360, padLeft: 60, padBottom: 40,
      title: `ECDF of Δ net surplus (ETH), fragmentation=${f}`, xLabel: 'Δ Net surplus (ETH)', yLabel: 'ECDF',
      curve: { data: ecdf, xMin, xMax, yMin: 0, yMax: 1 }, color: '#9467bd' });
    writeFile(path.join(outDir, `ecdf_delta_surplus_fragmentation_${f}.svg`), svg);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
