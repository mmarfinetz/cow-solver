/**
 * Arbitrum-specific unit tests for CoW Protocol Solver
 *
 * These tests validate the GA implementation works correctly with Arbitrum markets.
 * Run with: npm run cow:test:arbitrum (if added to package.json)
 */

import { expect } from 'chai';
import { BigNumber } from '@ethersproject/bignumber';
import { ethers } from 'ethers';
import { GeneticRouterEngine } from '../../src/engines/GeneticRouterEngine';
import { DualDecompositionOptimizer } from '../../src/engines/DualDecompositionOptimizer';
import { MarketsByToken } from '../../src/types';
import { ARBITRUM_CONFIG } from '../../src/config/chains';

// Arbitrum One token addresses
const WETH = '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1';
const USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'; // Native USDC
const DAI = '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1';
const USDT = '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9';

// Mock provider removed - using undefined provider to avoid MulticallQuoteService initialization

// Create mock markets using real Arbitrum DEX factories
function createArbitrumMockMarkets(): MarketsByToken {
  const mockMarket = (addr: string, tokens: string[], reserveMultiplier: number = 100) => ({
    marketAddress: addr,
    tokens,
    tokenAddress: tokens[0],
    protocol: 'UniswapV2',
    getTokensOut: async (tokenIn: string, tokenOut: string, amountIn: BigNumber) => {
      if (!amountIn || amountIn.isZero() || amountIn.lt(0)) {
        return BigNumber.from(0);
      }

      if (tokenIn === tokenOut || !tokens.includes(tokenIn) || !tokens.includes(tokenOut)) {
        return BigNumber.from(0);
      }

      const reserve = BigNumber.from(10).pow(18).mul(reserveMultiplier);
      const denominator = reserve.mul(1000).add(amountIn.mul(997));

      if (denominator.isZero()) {
        return BigNumber.from(0);
      }

      const outputAmount = amountIn.mul(997).mul(reserve).div(denominator);
      return outputAmount.gt(0) ? outputAmount : BigNumber.from(0);
    },
    getPriceImpact: async () => BigNumber.from(50),
    getTradingFee: async () => BigNumber.from(3000), // 0.3%
    getLiquidity: async () => BigNumber.from(10).pow(18).mul(reserveMultiplier),
    getReserves: async () => BigNumber.from(10).pow(18).mul(reserveMultiplier),
    getReservesByToken: async () => BigNumber.from(10).pow(18).mul(reserveMultiplier),
    getBalance: async () => BigNumber.from(10).pow(18).mul(reserveMultiplier),
    receiveDirectly: (token: string) => true,
    getVolatility: async () => BigNumber.from(100),
    updateReserves: async () => {},
    sellTokensToNextMarket: async () => ({ targets: [], data: [], payloads: [], values: [] }),
    sellTokens: async () => '0xdata'
  });

  return {
    [WETH]: [
      // WETH/USDC on SushiSwap (real Arbitrum factory)
      mockMarket('0xc35dadb65012ec5796536bd9864ed8773abc74c4', [WETH, USDC], 200),
      // WETH/USDT on PancakeSwap
      mockMarket('0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749E', [WETH, USDT], 150),
      // WETH/DAI on Camelot
      mockMarket('0x6EcCab422D763aC031210895C81787E87B43A652', [WETH, DAI], 120)
    ],
    [USDC]: [
      // USDC/WETH on SushiSwap
      mockMarket('0xc35dadb65012ec5796536bd9864ed8773abc74c4', [USDC, WETH], 200),
      // USDC/USDT on Zyberswap
      mockMarket('0xaC2ee06A14c52570Ef3B9812Ed240BCe359772e7', [USDC, USDT], 300),
      // USDC/DAI on Ramses
      mockMarket('0xc2eeea673141f3f992ea03353510266f0a14f8a6', [USDC, DAI], 250)
    ],
    [USDT]: [
      // USDT/WETH on PancakeSwap
      mockMarket('0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749E', [USDT, WETH], 150),
      // USDT/USDC on Zyberswap
      mockMarket('0xaC2ee06A14c52570Ef3B9812Ed240BCe359772e7', [USDT, USDC], 300),
      // USDT/DAI on Chronos
      mockMarket('0xCe9240869391928253Ed9cc9Bcb8cb98CB5B0722', [USDT, DAI], 180)
    ],
    [DAI]: [
      // DAI/WETH on Camelot
      mockMarket('0x6EcCab422D763aC031210895C81787E87B43A652', [DAI, WETH], 120),
      // DAI/USDC on Ramses
      mockMarket('0xc2eeea673141f3f992ea03353510266f0a14f8a6', [DAI, USDC], 250),
      // DAI/USDT on Chronos
      mockMarket('0xCe9240869391928253Ed9cc9Bcb8cb98CB5B0722', [DAI, USDT], 180)
    ]
  };
}

describe('Arbitrum CoW Solver Tests', () => {
  let gaEngine: GeneticRouterEngine;
  let dualOptimizer: DualDecompositionOptimizer;
  let arbitrumMarkets: MarketsByToken;

  beforeEach(() => {
    // Set Arbitrum chain ID
    process.env.CHAIN_ID = '42161';

    dualOptimizer = new DualDecompositionOptimizer({
      maxIterations: 50,
      maxPathLength: 3,
      minProfitThreshold: BigNumber.from(10).pow(16)
    });

    gaEngine = new GeneticRouterEngine(dualOptimizer, {
      populationSize: 24, // Smaller for faster tests
      maxGenerations: 15,
      timeBudgetMs: 1000, // 1 second for unit tests
      maxSplitPaths: 2,
      minProfitThreshold: BigNumber.from(10).pow(16)
    }, undefined, 'arbitrum-one');

    arbitrumMarkets = createArbitrumMockMarkets();
  });

  describe('Arbitrum Token Addresses', () => {
    it('should use correct Arbitrum WETH address', () => {
      expect(ARBITRUM_CONFIG.tokens.WETH).to.equal(WETH);
    });

    it('should use correct Arbitrum USDC address', () => {
      expect(ARBITRUM_CONFIG.tokens.USDC).to.equal(USDC);
    });

    it('should use correct Arbitrum DAI address', () => {
      expect(ARBITRUM_CONFIG.tokens.DAI).to.equal(DAI);
    });
  });

  describe('Arbitrum DEX Integration', () => {
    it('should recognize Arbitrum SushiSwap factory', () => {
      expect(ARBITRUM_CONFIG.dexes.SushiSwapV2.factory).to.equal('0xc35dadb65012ec5796536bd9864ed8773abc74c4');
    });

    it('should recognize Arbitrum Camelot factory', () => {
      expect(ARBITRUM_CONFIG.dexes.CamelotV2.factory).to.equal('0x6EcCab422D763aC031210895C81787E87B43A652');
    });

    it('should recognize Arbitrum PancakeSwap factory', () => {
      expect(ARBITRUM_CONFIG.dexes.PancakeSwapV2.factory).to.equal('0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749E');
    });
  });

  describe('GA Optimization on Arbitrum Markets', () => {
    it('should find arbitrage paths on Arbitrum WETH/USDC markets', async function () {
      this.timeout(5000);

      const orderSize = BigNumber.from(10).pow(18).mul(5); // 5 WETH

      const result = await gaEngine.optimize(arbitrumMarkets, WETH, orderSize);

      expect(result.bestChromosome).to.not.be.undefined;
      expect(result.generations).to.be.greaterThan(0);
      expect(result.totalEvaluations).to.be.greaterThan(0);
    });

    it('should find arbitrage paths on Arbitrum USDC/USDT markets', async function () {
      this.timeout(5000);

      const orderSize = BigNumber.from(10).pow(6).mul(1000); // 1000 USDC

      const result = await gaEngine.optimize(arbitrumMarkets, USDC, orderSize);

      expect(result.bestChromosome).to.not.be.undefined;
      expect(result.generations).to.be.greaterThan(0);
    });

    it('should respect time budget on Arbitrum', async function () {
      this.timeout(3000);

      const startTime = Date.now();
      const orderSize = BigNumber.from(10).pow(18).mul(1); // 1 WETH

      await gaEngine.optimize(arbitrumMarkets, WETH, orderSize);

      const duration = Date.now() - startTime;
      expect(duration).to.be.lessThan(1500); // Should complete within 1.5s
    });

    it('should generate Pareto front for Arbitrum markets', async function () {
      this.timeout(5000);

      const orderSize = BigNumber.from(10).pow(18).mul(10); // 10 WETH

      const result = await gaEngine.optimize(arbitrumMarkets, WETH, orderSize);

      expect(result.paretoFront).to.be.an('array');
      expect(result.paretoFront.length).to.be.greaterThan(0);

      // Verify Pareto dominance (no solution dominates another)
      for (let i = 0; i < result.paretoFront.length; i++) {
        for (let j = 0; j < result.paretoFront.length; j++) {
          if (i !== j) {
            const dominates = result.paretoFront[i].fitness.dominates(
              result.paretoFront[j].fitness
            );
            expect(dominates).to.be.false;
          }
        }
      }
    });
  });

  describe('Arbitrum Market Liquidity', () => {
    it('should have sufficient WETH markets', () => {
      expect(arbitrumMarkets[WETH]).to.have.lengthOf(3);
    });

    it('should have sufficient USDC markets', () => {
      expect(arbitrumMarkets[USDC]).to.have.lengthOf(3);
    });

    it('should have cross-connected token pairs', () => {
      // Verify that tokens are connected through markets
      const tokens = [WETH, USDC, USDT, DAI];
      for (const token of tokens) {
        expect(arbitrumMarkets[token]).to.have.length.above(0);
      }
    });
  });

  describe('Arbitrum Network Configuration', () => {
    it('should use correct Arbitrum chain ID', () => {
      expect(ARBITRUM_CONFIG.chainId).to.equal(42161);
    });

    it('should have valid Arbitrum RPC URL', () => {
      expect(ARBITRUM_CONFIG.rpcUrl).to.not.be.empty;
    });

    it('should have Arbitrum V3 DEX configuration', () => {
      expect(ARBITRUM_CONFIG.v3Dexes).to.not.be.undefined;
      expect(ARBITRUM_CONFIG.v3Dexes).to.have.property('UniswapV3');
      expect(ARBITRUM_CONFIG.v3Dexes!.UniswapV3.quoter).to.equal('0xb27308f9F90D607463bb33eA1BeBb41C27CE5AB6');
    });
  });
});
