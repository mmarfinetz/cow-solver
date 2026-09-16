/**
 * Regression test for the CoW GA router casing bug.
 *
 * The token graph lowercases addresses, but market quote functions match their
 * `tokens` array case-sensitively (checksummed). Passing lowercase tokens made
 * getTokensOut return 0, so every chromosome evaluated as infeasible and the
 * "best" chromosome came back feasible=true with a sentinel surplus of -1e18 —
 * producing 0 solutions even for a trivial 1 WETH -> USDC order.
 *
 * This reproduces the exact mismatch (checksummed market tokens, lowercase
 * target as CoW orders provide) and asserts a positive surplus is found.
 */

import { expect } from 'chai';
import { describe, it } from 'mocha';
import { BigNumber } from 'ethers';
import { GeneticRouterEngine } from '../../src/engines/GeneticRouterEngine';
import { DualDecompositionOptimizer } from '../../src/engines/DualDecompositionOptimizer';

// Checksummed, as on-chain markets store them.
const WETH = '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1';
const USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';

const mockMarket = (address: string, tokens: string[], reserve: number): any => ({
  marketAddress: address,
  tokens,
  tokenAddress: tokens[0],
  protocol: 'UniswapV2',
  // Case-sensitive token matching, like a real market adapter.
  getTokensOut: async (tokenIn: string, tokenOut: string, amountIn: BigNumber) => {
    if (!amountIn || amountIn.isZero() || amountIn.lt(0)) return BigNumber.from(0);
    if (tokenIn === tokenOut || !tokens.includes(tokenIn) || !tokens.includes(tokenOut)) {
      return BigNumber.from(0);
    }
    const r = BigNumber.from(10).pow(18).mul(reserve);
    return amountIn.mul(997).mul(r).div(r.mul(1000).add(amountIn.mul(997)));
  },
  getPriceImpact: async () => BigNumber.from(0),
  getTradingFee: async () => BigNumber.from(3000),
  getLiquidity: async () => BigNumber.from(10).pow(18).mul(reserve),
  getReserves: async () => BigNumber.from(10).pow(18).mul(reserve),
  getReservesByToken: async () => BigNumber.from(10).pow(18).mul(reserve),
  getBalance: async () => BigNumber.from(10).pow(18).mul(reserve),
  receiveDirectly: () => true,
  getVolatility: async () => BigNumber.from(100),
  updateReserves: async () => {},
  sellTokensToNextMarket: async () => ({ targets: [], data: [], payloads: [], values: [] }),
  sellTokens: async () => '0x'
});

describe('GA router token-address casing', () => {
  it('finds a positive-surplus route for 1 WETH -> USDC with a lowercase target', async () => {
    const markets: any = {
      [WETH]: [mockMarket('0xc35d', [WETH, USDC], 100)],
      [USDC]: [mockMarket('0xc35d', [USDC, WETH], 100)]
    };
    const ga = new GeneticRouterEngine(new DualDecompositionOptimizer(), {
      populationSize: 32,
      maxGenerations: 20,
      timeBudgetMs: 2000,
      maxSplitPaths: 2
    } as any);

    const oneWeth = BigNumber.from(10).pow(18);
    const expectedOut = await markets[WETH][0].getTokensOut(WETH, USDC, oneWeth);
    const minBuy = expectedOut.mul(995).div(1000); // 0.5% slippage tolerance

    // CoW orders provide lowercase addresses; markets above are checksummed.
    const result: any = await ga.optimize(
      markets,
      WETH,
      oneWeth,
      USDC.toLowerCase(),
      minBuy,
      'sell' as any,
      undefined
    );

    expect(result.bestChromosome, 'bestChromosome').to.not.be.null;
    expect(result.bestChromosome.feasible, 'feasible').to.equal(true);
    // Before the fix this was the -1e18 sentinel; it must now be a real surplus.
    expect(result.bestChromosome.fitness.surplus.gt(0), 'surplus > 0').to.equal(true);
    // Surplus is output minus the min-buy limit (~0.005 WETH-equivalent here).
    expect(result.bestChromosome.fitness.surplus.eq(expectedOut.sub(minBuy)), 'surplus == out - minBuy').to.equal(true);
  });
});
