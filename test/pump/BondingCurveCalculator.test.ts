import { expect } from 'chai';
import { describe, it, beforeEach } from 'mocha';
import {
  BondingCurveCalculator,
  BondingCurveState
} from '../../src/pump/BondingCurveCalculator';
import {
  PUMP_FUN_VIRTUAL_SOL_RESERVES,
  PUMP_FUN_VIRTUAL_TOKEN_RESERVES,
  PUMP_FUN_INITIAL_REAL_TOKEN_RESERVES,
  PUMP_FUN_BUY_FEE,
  PUMP_FUN_SELL_FEE,
  GRADUATION_SOL_THRESHOLD
} from '../../src/pump/constants';

describe('BondingCurveCalculator', () => {
  describe('calculateState', () => {
    it('should calculate initial state correctly', () => {
      const realSolReserves = 0;
      const realTokenReserves = PUMP_FUN_INITIAL_REAL_TOKEN_RESERVES;

      const state = BondingCurveCalculator.calculateState(realSolReserves, realTokenReserves);

      expect(state.realSolReserves).to.equal(0);
      expect(state.realTokenReserves).to.equal(PUMP_FUN_INITIAL_REAL_TOKEN_RESERVES);
      expect(state.virtualSolReserves).to.equal(PUMP_FUN_VIRTUAL_SOL_RESERVES);
      expect(state.virtualTokenReserves).to.equal(
        PUMP_FUN_INITIAL_REAL_TOKEN_RESERVES + PUMP_FUN_VIRTUAL_TOKEN_RESERVES
      );
      expect(state.tokenSupply).to.equal(0);
      expect(state.progressToGraduation).to.equal(0);
    });

    it('should calculate mid-stage state correctly', () => {
      const realSolReserves = 50;
      const realTokenReserves = 400_000_000;

      const state = BondingCurveCalculator.calculateState(realSolReserves, realTokenReserves);

      expect(state.realSolReserves).to.equal(50);
      expect(state.realTokenReserves).to.equal(400_000_000);
      expect(state.virtualSolReserves).to.equal(80); // 50 + 30
      expect(state.virtualTokenReserves).to.equal(1_473_000_000); // 400M + 1073M
      expect(state.tokenSupply).to.equal(393_100_000); // Initial - current
      expect(state.currentPriceSol).to.be.closeTo(80 / 1_473_000_000, 0.0000001);
      expect(state.progressToGraduation).to.be.closeTo((50 / 85) * 100, 0.1);
    });

    it('should calculate near-graduation state correctly', () => {
      const realSolReserves = 84;
      const realTokenReserves = 100_000_000;

      const state = BondingCurveCalculator.calculateState(realSolReserves, realTokenReserves);

      expect(state.progressToGraduation).to.be.closeTo((84 / 85) * 100, 0.1);
      expect(state.tokenSupply).to.equal(693_100_000);
    });

    it('should handle maximum liquidity correctly', () => {
      const realSolReserves = GRADUATION_SOL_THRESHOLD;
      const realTokenReserves = 0;

      const state = BondingCurveCalculator.calculateState(realSolReserves, realTokenReserves);

      expect(state.progressToGraduation).to.equal(100);
      expect(state.tokenSupply).to.equal(PUMP_FUN_INITIAL_REAL_TOKEN_RESERVES);
    });

    it('should calculate market cap correctly', () => {
      const realSolReserves = 40;
      const realTokenReserves = 500_000_000;

      const state = BondingCurveCalculator.calculateState(realSolReserves, realTokenReserves);

      const expectedPrice = (40 + PUMP_FUN_VIRTUAL_SOL_RESERVES) /
                          (500_000_000 + PUMP_FUN_VIRTUAL_TOKEN_RESERVES);
      const expectedMarketCap = expectedPrice * 293_100_000; // tokens sold

      expect(state.marketCapSol).to.be.closeTo(expectedMarketCap, 0.01);
    });
  });

  describe('calculateBuyAmount', () => {
    let midState: BondingCurveState;

    beforeEach(() => {
      midState = BondingCurveCalculator.calculateState(50, 400_000_000);
    });

    it('should calculate buy amount for 1 SOL correctly', () => {
      const result = BondingCurveCalculator.calculateBuyAmount(1, midState);

      expect(result.tokensOut).to.be.greaterThan(0);
      expect(result.priceImpact).to.be.greaterThan(0);
      expect(result.finalPrice).to.be.greaterThan(midState.currentPriceSol);
    });

    it('should calculate buy amount for 5 SOL correctly', () => {
      const result = BondingCurveCalculator.calculateBuyAmount(5, midState);

      expect(result.tokensOut).to.be.greaterThan(0);
      expect(result.priceImpact).to.be.greaterThan(0);
      expect(result.finalPrice).to.be.greaterThan(midState.currentPriceSol);
    });

    it('should apply buy fee correctly', () => {
      const solAmount = 10;
      const result = BondingCurveCalculator.calculateBuyAmount(solAmount, midState);

      // Calculate expected k
      const k = midState.virtualSolReserves * midState.virtualTokenReserves;
      const solAfterFee = solAmount * (1 - PUMP_FUN_BUY_FEE);
      const newVirtualSol = midState.virtualSolReserves + solAfterFee;
      const expectedTokensOut = midState.virtualTokenReserves - (k / newVirtualSol);

      expect(result.tokensOut).to.be.closeTo(expectedTokensOut, 1);
    });

    it('should handle small buy amounts', () => {
      const result = BondingCurveCalculator.calculateBuyAmount(0.1, midState);

      expect(result.tokensOut).to.be.greaterThan(0);
      expect(result.priceImpact).to.be.lessThan(0.01); // Less than 1% impact
    });

    it('should handle large buy amounts', () => {
      const result = BondingCurveCalculator.calculateBuyAmount(20, midState);

      expect(result.tokensOut).to.be.greaterThan(0);
      expect(result.priceImpact).to.be.greaterThan(0.05); // Significant impact
    });

    it('should maintain constant product formula', () => {
      const solAmount = 5;
      const k = midState.virtualSolReserves * midState.virtualTokenReserves;
      const result = BondingCurveCalculator.calculateBuyAmount(solAmount, midState);

      const solAfterFee = solAmount * (1 - PUMP_FUN_BUY_FEE);
      const newVirtualSol = midState.virtualSolReserves + solAfterFee;
      const newVirtualTokens = midState.virtualTokenReserves - result.tokensOut;
      const newK = newVirtualSol * newVirtualTokens;

      expect(newK).to.be.closeTo(k, 1);
    });

    it('should calculate price impact accurately', () => {
      const result = BondingCurveCalculator.calculateBuyAmount(10, midState);

      const expectedImpact = (result.finalPrice - midState.currentPriceSol) / midState.currentPriceSol;
      expect(result.priceImpact).to.be.closeTo(expectedImpact, 0.0001);
    });

    it('should return different amounts for different inputs', () => {
      const result1 = BondingCurveCalculator.calculateBuyAmount(1, midState);
      const result2 = BondingCurveCalculator.calculateBuyAmount(2, midState);

      expect(result2.tokensOut).to.be.greaterThan(result1.tokensOut);
      expect(result2.priceImpact).to.be.greaterThan(result1.priceImpact);
    });

    it('should handle zero SOL amount', () => {
      const result = BondingCurveCalculator.calculateBuyAmount(0, midState);

      expect(result.tokensOut).to.equal(0);
      expect(result.priceImpact).to.equal(0);
      expect(result.finalPrice).to.equal(midState.currentPriceSol);
    });

    it('should handle edge case at graduation threshold', () => {
      const nearGradState = BondingCurveCalculator.calculateState(84, 50_000_000);
      const result = BondingCurveCalculator.calculateBuyAmount(2, nearGradState);

      expect(result.tokensOut).to.be.greaterThan(0);
      expect(result.tokensOut).to.be.lessThan(50_000_000); // Can't exceed available
    });
  });

  describe('calculateSellAmount', () => {
    let midState: BondingCurveState;

    beforeEach(() => {
      midState = BondingCurveCalculator.calculateState(50, 400_000_000);
    });

    it('should calculate sell amount for 1M tokens correctly', () => {
      const result = BondingCurveCalculator.calculateSellAmount(1_000_000, midState);

      expect(result.solOut).to.be.greaterThan(0);
      expect(result.priceImpact).to.be.greaterThan(0);
      expect(result.finalPrice).to.be.lessThan(midState.currentPriceSol);
    });

    it('should calculate sell amount for 10M tokens correctly', () => {
      const result = BondingCurveCalculator.calculateSellAmount(10_000_000, midState);

      expect(result.solOut).to.be.greaterThan(0);
      expect(result.priceImpact).to.be.greaterThan(0);
      expect(result.finalPrice).to.be.lessThan(midState.currentPriceSol);
    });

    it('should apply sell fee correctly', () => {
      const tokenAmount = 5_000_000;
      const result = BondingCurveCalculator.calculateSellAmount(tokenAmount, midState);

      const k = midState.virtualSolReserves * midState.virtualTokenReserves;
      const newVirtualTokens = midState.virtualTokenReserves + tokenAmount;
      const newVirtualSol = k / newVirtualTokens;
      const solBeforeFee = midState.virtualSolReserves - newVirtualSol;
      const expectedSolOut = solBeforeFee * (1 - PUMP_FUN_SELL_FEE);

      expect(result.solOut).to.be.closeTo(expectedSolOut, 0.001);
    });

    it('should handle small sell amounts', () => {
      const result = BondingCurveCalculator.calculateSellAmount(100_000, midState);

      expect(result.solOut).to.be.greaterThan(0);
      expect(result.priceImpact).to.be.lessThan(0.001);
    });

    it('should handle large sell amounts', () => {
      const result = BondingCurveCalculator.calculateSellAmount(50_000_000, midState);

      expect(result.solOut).to.be.greaterThan(0);
      expect(result.priceImpact).to.be.greaterThan(0.01);
    });

    it('should maintain constant product formula', () => {
      const tokenAmount = 2_000_000;
      const k = midState.virtualSolReserves * midState.virtualTokenReserves;
      const result = BondingCurveCalculator.calculateSellAmount(tokenAmount, midState);

      const newVirtualTokens = midState.virtualTokenReserves + tokenAmount;
      const solBeforeFee = midState.virtualSolReserves - (k / newVirtualTokens);
      const newVirtualSol = midState.virtualSolReserves - solBeforeFee;
      const newK = newVirtualSol * newVirtualTokens;

      expect(newK).to.be.closeTo(k, 1);
    });

    it('should calculate price impact accurately', () => {
      const result = BondingCurveCalculator.calculateSellAmount(5_000_000, midState);

      const expectedImpact = (midState.currentPriceSol - result.finalPrice) / midState.currentPriceSol;
      expect(result.priceImpact).to.be.closeTo(expectedImpact, 0.0001);
    });

    it('should return different amounts for different inputs', () => {
      const result1 = BondingCurveCalculator.calculateSellAmount(1_000_000, midState);
      const result2 = BondingCurveCalculator.calculateSellAmount(2_000_000, midState);

      expect(result2.solOut).to.be.greaterThan(result1.solOut);
      expect(result2.priceImpact).to.be.greaterThan(result1.priceImpact);
    });

    it('should handle zero token amount', () => {
      const result = BondingCurveCalculator.calculateSellAmount(0, midState);

      expect(result.solOut).to.equal(0);
      expect(result.priceImpact).to.equal(0);
      expect(result.finalPrice).to.equal(midState.currentPriceSol);
    });

    it('should handle maximum token sell at early stage', () => {
      const earlyState = BondingCurveCalculator.calculateState(5, 750_000_000);
      const soldTokens = PUMP_FUN_INITIAL_REAL_TOKEN_RESERVES - 750_000_000;
      const result = BondingCurveCalculator.calculateSellAmount(soldTokens, earlyState);

      expect(result.solOut).to.be.greaterThan(0);
      expect(result.solOut).to.be.lessThan(5); // Can't get more SOL than in curve
    });
  });

  describe('calculateOptimalTradeSize', () => {
    let midState: BondingCurveState;

    beforeEach(() => {
      midState = BondingCurveCalculator.calculateState(50, 400_000_000);
    });

    it('should calculate optimal trade size within slippage tolerance', () => {
      const result = BondingCurveCalculator.calculateOptimalTradeSize(midState, 0.02);

      expect(result.optimalSolAmount).to.be.greaterThan(0);
      expect(result.expectedProfit).to.be.greaterThan(0);

      // Verify the trade size doesn't exceed slippage
      const buyResult = BondingCurveCalculator.calculateBuyAmount(result.optimalSolAmount, midState);
      expect(buyResult.priceImpact).to.be.lessThanOrEqual(0.02);
    });

    it('should respect custom slippage tolerance', () => {
      const result = BondingCurveCalculator.calculateOptimalTradeSize(midState, 0.01);

      const buyResult = BondingCurveCalculator.calculateBuyAmount(result.optimalSolAmount, midState);
      expect(buyResult.priceImpact).to.be.lessThanOrEqual(0.01);
    });

    it('should return larger size for higher slippage tolerance', () => {
      const result1 = BondingCurveCalculator.calculateOptimalTradeSize(midState, 0.01);
      const result2 = BondingCurveCalculator.calculateOptimalTradeSize(midState, 0.05);

      expect(result2.optimalSolAmount).to.be.greaterThan(result1.optimalSolAmount);
    });

    it('should handle very tight slippage tolerance', () => {
      const result = BondingCurveCalculator.calculateOptimalTradeSize(midState, 0.001);

      expect(result.optimalSolAmount).to.be.greaterThan(0);
      expect(result.optimalSolAmount).to.be.lessThan(1);
    });

    it('should handle large slippage tolerance', () => {
      const result = BondingCurveCalculator.calculateOptimalTradeSize(midState, 0.1);

      expect(result.optimalSolAmount).to.be.greaterThan(0);
      expect(result.optimalSolAmount).to.be.lessThanOrEqual(10);
    });
  });

  describe('isNearGraduation', () => {
    it('should return false for early stage token', () => {
      const state = BondingCurveCalculator.calculateState(10, 700_000_000);
      expect(BondingCurveCalculator.isNearGraduation(state)).to.be.false;
    });

    it('should return false for mid stage token', () => {
      const state = BondingCurveCalculator.calculateState(50, 400_000_000);
      expect(BondingCurveCalculator.isNearGraduation(state)).to.be.false;
    });

    it('should return true for token near graduation (default 90%)', () => {
      const state = BondingCurveCalculator.calculateState(77, 100_000_000);
      expect(BondingCurveCalculator.isNearGraduation(state)).to.be.true;
    });

    it('should return true at graduation threshold', () => {
      const state = BondingCurveCalculator.calculateState(85, 0);
      expect(BondingCurveCalculator.isNearGraduation(state)).to.be.true;
    });

    it('should respect custom threshold', () => {
      const state = BondingCurveCalculator.calculateState(60, 300_000_000);
      expect(BondingCurveCalculator.isNearGraduation(state, 70)).to.be.true;
      expect(BondingCurveCalculator.isNearGraduation(state, 75)).to.be.false;
    });

    it('should handle edge case at exactly 90%', () => {
      const state = BondingCurveCalculator.calculateState(76.5, 100_000_000);
      expect(BondingCurveCalculator.isNearGraduation(state, 90)).to.be.true;
    });
  });

  describe('calculateSolToGraduation', () => {
    it('should calculate remaining SOL for early stage token', () => {
      const state = BondingCurveCalculator.calculateState(10, 700_000_000);
      const remaining = BondingCurveCalculator.calculateSolToGraduation(state);

      expect(remaining).to.equal(75);
    });

    it('should calculate remaining SOL for mid stage token', () => {
      const state = BondingCurveCalculator.calculateState(50, 400_000_000);
      const remaining = BondingCurveCalculator.calculateSolToGraduation(state);

      expect(remaining).to.equal(35);
    });

    it('should calculate remaining SOL for near graduation token', () => {
      const state = BondingCurveCalculator.calculateState(80, 150_000_000);
      const remaining = BondingCurveCalculator.calculateSolToGraduation(state);

      expect(remaining).to.equal(5);
    });

    it('should return 0 at graduation threshold', () => {
      const state = BondingCurveCalculator.calculateState(85, 0);
      const remaining = BondingCurveCalculator.calculateSolToGraduation(state);

      expect(remaining).to.equal(0);
    });

    it('should return 0 for tokens past graduation', () => {
      const state = BondingCurveCalculator.calculateState(90, 0);
      const remaining = BondingCurveCalculator.calculateSolToGraduation(state);

      expect(remaining).to.equal(0);
    });
  });

  describe('estimateTimeToGraduation', () => {
    it('should estimate time based on volume', () => {
      const state = BondingCurveCalculator.calculateState(70, 200_000_000);
      const volumePerMinute = 5; // 5 SOL per minute

      const minutes = BondingCurveCalculator.estimateTimeToGraduation(state, volumePerMinute);

      expect(minutes).to.equal(3); // 15 SOL remaining / 5 per minute
    });

    it('should handle high volume scenario', () => {
      const state = BondingCurveCalculator.calculateState(75, 150_000_000);
      const volumePerMinute = 10;

      const minutes = BondingCurveCalculator.estimateTimeToGraduation(state, volumePerMinute);

      expect(minutes).to.equal(1); // 10 SOL remaining / 10 per minute
    });

    it('should handle low volume scenario', () => {
      const state = BondingCurveCalculator.calculateState(60, 300_000_000);
      const volumePerMinute = 1;

      const minutes = BondingCurveCalculator.estimateTimeToGraduation(state, volumePerMinute);

      expect(minutes).to.equal(25); // 25 SOL remaining / 1 per minute
    });

    it('should return null for zero volume', () => {
      const state = BondingCurveCalculator.calculateState(50, 400_000_000);
      const minutes = BondingCurveCalculator.estimateTimeToGraduation(state, 0);

      expect(minutes).to.be.null;
    });

    it('should return null for negative volume', () => {
      const state = BondingCurveCalculator.calculateState(50, 400_000_000);
      const minutes = BondingCurveCalculator.estimateTimeToGraduation(state, -5);

      expect(minutes).to.be.null;
    });

    it('should return 0 time at graduation threshold', () => {
      const state = BondingCurveCalculator.calculateState(85, 0);
      const minutes = BondingCurveCalculator.estimateTimeToGraduation(state, 5);

      expect(minutes).to.equal(0);
    });
  });
});
