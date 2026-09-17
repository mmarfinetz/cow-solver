/**
 * Regression tests for the GA router producing negative surplus / partial fills.
 *
 * Two independent things are verified:
 *   1. The constant-product AMM math is correct and decimal-agnostic
 *      (1 WETH -> ~2987 USDC through a 1000 WETH / 3,000,000 USDC pool).
 *   2. GeneticRouterEngine.mutate() does not corrupt the PARENT chromosome's
 *      splitRatios. The original bug shared the splitRatios array by reference,
 *      so pathMutation() spliced the parent's ratios, desyncing paths<->ratios
 *      and under-allocating the trade volume (the observed 4.4% fill / negative
 *      surplus on a trivial 1 WETH -> USDC order).
 */

import { expect } from 'chai';
import { describe, it } from 'mocha';
import { BigNumber } from '@ethersproject/bignumber';
import { providers } from 'ethers';
import { GeneticRouterEngine } from '../../src/engines/GeneticRouterEngine';
import { MulticallQuoteService } from '../../src/services/MulticallQuoteService';

// Valid provider object for contract construction; no network call is made by
// the pure calculateV2Output() math path being tested.
const stubProvider = new providers.JsonRpcProvider('http://127.0.0.1:8545');

const WETH = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1';
const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';

describe('GA surplus / split-ratio integrity', () => {
  describe('constant-product AMM math (decimals)', () => {
    it('1 WETH -> ~2987 USDC and positive surplus vs a 2900 USDC limit', () => {
      // provider is unused by the pure math path
      const quoteService = new MulticallQuoteService(stubProvider, 'arbitrum-one');

      const reserves = {
        token0: WETH,
        token1: USDC,
        reserve0: BigNumber.from('1000000000000000000000'), // 1000 WETH (18 dec)
        reserve1: BigNumber.from('3000000000000'),          // 3,000,000 USDC (6 dec)
      };

      const amountIn = BigNumber.from('1000000000000000000'); // 1 WETH
      const out: BigNumber = (quoteService as any).calculateV2Output(
        amountIn,
        reserves,
        WETH,
        USDC
      );

      const outUsdc = out.toNumber() / 1e6;
      // x*y=k with 0.3% fee => ~2988 USDC
      expect(outUsdc).to.be.greaterThan(2980);
      expect(outUsdc).to.be.lessThan(2995);

      const minBuy = BigNumber.from('2900000000'); // 2900 USDC limit
      const surplus = out.sub(minBuy);
      expect(surplus.gt(0)).to.equal(true, 'surplus must be positive');
    });
  });

  describe('GeneticRouterEngine.mutate()', () => {
    function makeEngine(): any {
      return new GeneticRouterEngine(null as any, { maxSplitPaths: 3 });
    }

    function twoPathParent(): any {
      const hop = (from: string, to: string) => ({
        fromToken: from,
        toToken: to,
        market: { marketAddress: `0x${from.slice(2, 6)}${to.slice(2, 6)}` },
        protocol: 'UniswapV2',
        poolId: `0x${from.slice(2, 6)}${to.slice(2, 6)}`,
        isSynthetic: false,
      });
      return {
        id: 'parent',
        paths: [[hop(WETH, USDC)], [hop(WETH, USDC)]],
        splitRatios: [0.5, 0.5],
        fitness: undefined,
        feasible: true,
      };
    }

    it('does not mutate the parent chromosome (forced path-remove branch)', () => {
      const engine = makeEngine();
      const parent = twoPathParent();

      // Stub the id generator so it doesn't consume our seeded Math.random values.
      engine.generateChromosomeId = () => 'child';

      // Force: mutationType>=0.7 (pathMutation), then >=0.5 (remove branch), idx 0.
      const seq = [0.8, 0.9, 0.0];
      let i = 0;
      const orig = Math.random;
      Math.random = () => seq[i++ % seq.length];
      try {
        engine.mutate(parent);
      } finally {
        Math.random = orig;
      }

      expect(parent.paths.length).to.equal(2, 'parent paths must be untouched');
      expect(parent.splitRatios.length).to.equal(2, 'parent splitRatios must be untouched');
      const sum = parent.splitRatios.reduce((a: number, b: number) => a + b, 0);
      expect(sum).to.be.closeTo(1, 1e-9);
    });

    it('survives many random mutations without desyncing parent paths<->ratios', () => {
      const engine = makeEngine();
      const parent = twoPathParent();
      for (let k = 0; k < 3000; k++) {
        engine.mutate(parent);
      }
      expect(parent.splitRatios.length).to.equal(parent.paths.length);
      const sum = parent.splitRatios.reduce((a: number, b: number) => a + b, 0);
      expect(sum).to.be.closeTo(1, 1e-9);
    });
  });

  describe('alignSplitRatios()', () => {
    it('repairs a ratios/paths length mismatch and re-normalizes to 1', () => {
      const engine: any = new GeneticRouterEngine(null as any, { maxSplitPaths: 3 });
      const chromo = {
        paths: [[{}], [{}], [{}]], // 3 paths
        splitRatios: [0.5, 0.5],   // only 2 ratios
      };
      engine.alignSplitRatios(chromo);
      expect(chromo.splitRatios.length).to.equal(3);
      const sum = chromo.splitRatios.reduce((a: number, b: number) => a + b, 0);
      expect(sum).to.be.closeTo(1, 1e-9);
    });
  });
});
