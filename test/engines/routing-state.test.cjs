// Analytical constant-product pools; these are mathematical unit tests, not historical liquidity claims.
require('ts-node').register({ transpileOnly: true, skipProject: true, compilerOptions: { target: 'ES2020', module: 'CommonJS', moduleResolution: 'node', esModuleInterop: true } });
const test = require('node:test');
const assert = require('node:assert/strict');
const { BigNumber: BN } = require('@ethersproject/bignumber');
const { GeneticRouterEngine } = require('../../src/engines/GeneticRouterEngine');
const { DualDecompositionOptimizer } = require('../../src/engines/DualDecompositionOptimizer');
const A = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', B = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', C = '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599';
const engine = config => new GeneticRouterEngine(new DualDecompositionOptimizer(), { populationSize: 2, maxGenerations: 1, maxSplitPaths: 2, timeBudgetMs: 1, ...config });
const market = (id, tokens, reserveOut, onQuote = () => {}) => ({ marketAddress: id, tokens, protocol: 'UniswapV2',
  getTokensOut: async (a, b, n) => { onQuote(); return BN.from(reserveOut).mul(n).div(BN.from(1000).add(n)); }, getPriceImpact: async () => BN.from(0) });
const hop = (m, from = A, to = B) => ({ market: m, poolId: m.marketAddress, protocol: m.protocol, fromToken: from, toToken: to });
const chromosome = (e, paths, ratios) => ({ id: 'analytical', paths, splitRatios: ratios, fitness: e.createEmptyFitness(), feasible: true });

test('expired initialization returns the best evaluated direct pool, regardless of insertion order', async () => {
  let time = 0; const now = Date.now; Date.now = () => time;
  try {
    const low = market('low', [A, B], 1000, () => time += 10), high = market('high', [A, B], 2000, () => time += 10);
    const result = await engine().optimize({ [A]: [low, high], [B]: [low, high] }, A, BN.from(100), B, BN.from(0), 'sell');
    assert.equal(result.generations, 0);
    assert.equal(result.bestChromosome.paths[0][0].poolId, 'high');
    assert.equal(result.bestChromosome.fitness.surplus.toString(), '181');
  } finally { Date.now = now; }
});

test('duplicate paths quote the combined input, including the rounding remainder', async () => {
  const e = engine(), pool = market('same', [A, B], 1000);
  e.currentOrderKind = 'sell'; e.currentMinBuyAmount = BN.from(0);
  const c = chromosome(e, [[hop(pool)], [hop(pool)]], [0.5, 0.5]);
  const fitness = await e.evaluateFitness(c, BN.from(101), B);
  assert.equal(c.paths.length, 1);
  assert.equal(fitness.surplus.toString(), '91');
});

test('shared distinct paths require joint evaluation and observe the mutated shared reserve', async () => {
  const p = market('prefix1', [A, C], 1000), q = market('prefix2', [A, C], 1000), shared = market('shared', [C, B], 1000);
  const paths = [[hop(p, A, C), hop(shared, C, B)], [hop(q, A, C), hop(shared, C, B)]];
  const rejected = engine(), invalid = chromosome(rejected, paths, [0.5, 0.5]);
  await rejected.evaluateFitness(invalid, BN.from(101), B); assert.equal(invalid.feasible, false);
  let called = 0;
  const joint = engine({ evaluateJointPlan: async (plan, amount) => {
    called++; let x = 1000n, y = 1000n, output = 0n, allocated = 0n;
    for (let i = 0; i < plan.paths.length; i++) {
      const n = i + 1 === plan.paths.length ? amount.toBigInt() - allocated : amount.toBigInt() * BigInt(Math.round(plan.splitRatios[i] * 10000)) / 10000n;
      allocated += n; const out = y * n / (x + n); x += n; y -= out; output += out;
    }
    return { surplus: BN.from(output), gas: BN.from(100000) };
  } });
  const c = chromosome(joint, paths, [0.5, 0.5]);
  const fitness = await joint.evaluateFitness(c, BN.from(101), B);
  assert.equal(called, 1); assert.equal(fitness.surplus.toString(), '91');
  assert.ok(fitness.surplus.lt(95)); // Independent quotes give 47 + 48, overstating joint output.
});

test('a split limit of two can initialize two paths', () => {
  const e = engine(), pool = market('same', [A, B], 1000), random = Math.random;
  e.generateRandomPath = () => [hop(pool)];
  Math.random = () => 0.99;
  try { const c = e.generateRandomChromosome(A); assert.equal(c.paths.length, 2); }
  finally { Math.random = random; }
});

test('repeated preparation preserves basis points and mutation cannot alter the evaluated parent', () => {
  const e = engine(), p = market('first', [A, B], 1000), q = market('second', [A, B], 2000);
  const c = chromosome(e, [[hop(p)], [hop(q)]], [0.2911, 0.7089]);
  for (let i = 0; i < 100; i++) e.preparePlan(c);
  assert.deepEqual(c.splitRatios, [0.2911, 0.7089]);
  const random = Math.random; Math.random = () => 0.6;
  try { e.mutate(c); assert.deepEqual(c.splitRatios, [0.2911, 0.7089]); }
  finally { Math.random = random; }
});

test('the final permitted generation can replace the best seed without exceeding maxGenerations', async () => {
  const e = engine({populationSize:2,eliteCount:1,maxGenerations:1,timeBudgetMs:10000,crossoverRate:0,mutationRate:1});
  const first = market('first', [A,B], 1000), second = market('second', [A,B], 2000), third = market('third', [A,B], 3000);
  // The first two direct pools fill the initial population; a valid mutation
  // reaches the third real analytical pool on the final allowed generation.
  e.mutate = () => chromosome(e, [[hop(third)]], [1]);
  const result = await e.optimize({[A]:[first,second,third],[B]:[first,second,third]}, A, BN.from(100), B, BN.from(0), 'sell');
  assert.equal(result.generations, 1);
  assert.equal(result.bestChromosome.paths[0][0].poolId, 'third');
  assert.equal(result.bestChromosome.fitness.surplus.toString(), '272');
});
