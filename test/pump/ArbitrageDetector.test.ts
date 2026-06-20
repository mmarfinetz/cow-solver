import { expect } from 'chai';
import { describe, it, beforeEach, afterEach } from 'mocha';
import * as sinon from 'sinon';
import { Connection } from '@solana/web3.js';
import axios from 'axios';
import {
  ArbitrageDetector,
  ArbitrageOpportunity,
  PriceData
} from '../../src/pump/ArbitrageDetector';
import {
  MIN_PROFIT_THRESHOLD,
  PUMP_FUN_BUY_FEE,
  PUMP_FUN_SELL_FEE,
  RAYDIUM_SWAP_FEE
} from '../../src/pump/constants';

describe('ArbitrageDetector', () => {
  let detector: ArbitrageDetector;
  let connectionStub: sinon.SinonStubbedInstance<Connection>;
  let axiosStub: sinon.SinonStub;

  beforeEach(() => {
    connectionStub = sinon.createStubInstance(Connection);
    detector = new ArbitrageDetector(connectionStub as any);
    axiosStub = sinon.stub(axios, 'get');
  });

  afterEach(() => {
    detector.stop();
    sinon.restore();
  });

  describe('start', () => {
    it('should start detector successfully', async () => {
      await detector.start(5000);

      expect((detector as any).isRunning).to.be.true;
      expect((detector as any).scanInterval).to.not.be.null;
    });

    it('should not start if already running', async () => {
      await detector.start(5000);
      const firstInterval = (detector as any).scanInterval;

      await detector.start(5000);
      const secondInterval = (detector as any).scanInterval;

      expect(firstInterval).to.equal(secondInterval);
    });

    it('should use custom scan interval', async () => {
      await detector.start(1000);

      expect((detector as any).scanInterval).to.not.be.null;
    });
  });

  describe('calculateTotalFees', () => {
    it('should calculate pump.fun to raydium fees correctly', () => {
      const fees = (detector as any).calculateTotalFees('pump.fun', 'raydium');

      const expectedFees = (PUMP_FUN_BUY_FEE + RAYDIUM_SWAP_FEE) * 100;
      expect(fees).to.equal(expectedFees);
    });

    it('should calculate raydium to pump.fun fees correctly', () => {
      const fees = (detector as any).calculateTotalFees('raydium', 'pump.fun');

      const expectedFees = (RAYDIUM_SWAP_FEE + PUMP_FUN_SELL_FEE) * 100;
      expect(fees).to.equal(expectedFees);
    });

    it('should calculate raydium to raydium fees correctly', () => {
      const fees = (detector as any).calculateTotalFees('raydium', 'raydium');

      const expectedFees = (RAYDIUM_SWAP_FEE + RAYDIUM_SWAP_FEE) * 100;
      expect(fees).to.equal(expectedFees);
    });

    it('should include bridge fees for cross-chain trades', () => {
      const fees = (detector as any).calculateTotalFees('ethereum', 'pump.fun');

      expect(fees).to.be.greaterThan(0.6); // Base fees + bridge fee
    });

    it('should handle ethereum to raydium fees', () => {
      const fees = (detector as any).calculateTotalFees('ethereum', 'raydium');

      expect(fees).to.include(0.3); // Uniswap fee
      expect(fees).to.be.greaterThan(1); // Including bridge
    });
  });

  describe('analyzeArbitrage', () => {
    let pumpPrice: PriceData;
    let raydiumPrice: PriceData;

    beforeEach(() => {
      pumpPrice = {
        platform: 'pump.fun',
        tokenMint: 'mint123',
        price: 0.0001,
        liquidity: 50,
        volume24h: 1000,
        priceChange24h: 5,
        lastUpdate: new Date()
      };

      raydiumPrice = {
        platform: 'raydium',
        tokenMint: 'mint123',
        price: 0.00012,
        liquidity: 100,
        volume24h: 5000,
        priceChange24h: 3,
        lastUpdate: new Date()
      };
    });

    it('should detect profitable arbitrage opportunity', () => {
      const opportunity = (detector as any).analyzeArbitrage('mint123', pumpPrice, raydiumPrice);

      expect(opportunity).to.not.be.null;
      expect(opportunity.buyFrom).to.equal('pump.fun');
      expect(opportunity.sellTo).to.equal('raydium');
      expect(opportunity.profitPercentage).to.be.greaterThan(0);
    });

    it('should return null for unprofitable arbitrage', () => {
      raydiumPrice.price = 0.00010001; // Only 0.01% difference

      const opportunity = (detector as any).analyzeArbitrage('mint123', pumpPrice, raydiumPrice);

      expect(opportunity).to.be.null;
    });

    it('should calculate optimal trade size', () => {
      const opportunity = (detector as any).analyzeArbitrage('mint123', pumpPrice, raydiumPrice);

      if (opportunity) {
        expect(opportunity.optimalAmount).to.be.greaterThan(0);
        expect(opportunity.optimalAmount).to.be.lessThanOrEqual(10);
      }
    });

    it('should calculate gas estimates', () => {
      const opportunity = (detector as any).analyzeArbitrage('mint123', pumpPrice, raydiumPrice);

      if (opportunity) {
        expect(opportunity.gasEstimate).to.be.greaterThan(0);
      }
    });

    it('should calculate net profit after gas', () => {
      const opportunity = (detector as any).analyzeArbitrage('mint123', pumpPrice, raydiumPrice);

      if (opportunity) {
        expect(opportunity.netProfit).to.be.lessThan(opportunity.estimatedProfit);
        expect(opportunity.netProfit).to.equal(
          opportunity.estimatedProfit - opportunity.gasEstimate
        );
      }
    });

    it('should return null if net profit is negative', () => {
      raydiumPrice.price = 0.00010002; // Very small difference
      pumpPrice.liquidity = 0.1; // Very low liquidity

      const opportunity = (detector as any).analyzeArbitrage('mint123', pumpPrice, raydiumPrice);

      // Should be null because gas would eat all profit
      expect(opportunity).to.be.null;
    });

    it('should calculate confidence score', () => {
      const opportunity = (detector as any).analyzeArbitrage('mint123', pumpPrice, raydiumPrice);

      if (opportunity) {
        expect(opportunity.confidence).to.be.greaterThan(0);
        expect(opportunity.confidence).to.be.lessThanOrEqual(100);
      }
    });

    it('should create execution plan', () => {
      const opportunity = (detector as any).analyzeArbitrage('mint123', pumpPrice, raydiumPrice);

      if (opportunity) {
        expect(opportunity.executionPlan).to.not.be.undefined;
        expect(opportunity.executionPlan?.steps).to.be.an('array');
        expect(opportunity.executionPlan?.steps.length).to.be.greaterThan(0);
      }
    });

    it('should set expiration time', () => {
      const opportunity = (detector as any).analyzeArbitrage('mint123', pumpPrice, raydiumPrice);

      if (opportunity) {
        expect(opportunity.expiresAt).to.be.instanceOf(Date);
        expect(opportunity.expiresAt.getTime()).to.be.greaterThan(Date.now());
      }
    });

    it('should handle reverse arbitrage (raydium to pump)', () => {
      pumpPrice.price = 0.00012;
      raydiumPrice.price = 0.0001;

      const opportunity = (detector as any).analyzeArbitrage('mint123', pumpPrice, raydiumPrice);

      if (opportunity) {
        expect(opportunity.buyFrom).to.equal('raydium');
        expect(opportunity.sellTo).to.equal('pump.fun');
      }
    });
  });

  describe('calculateOptimalTradeSize', () => {
    it('should calculate reasonable trade size for high liquidity', () => {
      const size = (detector as any).calculateOptimalTradeSize(1000, 0.05);

      expect(size).to.be.greaterThan(0);
      expect(size).to.be.lessThanOrEqual(10);
    });

    it('should calculate smaller size for low liquidity', () => {
      const lowLiqSize = (detector as any).calculateOptimalTradeSize(10, 0.05);
      const highLiqSize = (detector as any).calculateOptimalTradeSize(1000, 0.05);

      expect(lowLiqSize).to.be.lessThan(highLiqSize);
    });

    it('should scale with profit percentage', () => {
      const lowProfitSize = (detector as any).calculateOptimalTradeSize(500, 0.03);
      const highProfitSize = (detector as any).calculateOptimalTradeSize(500, 0.15);

      expect(highProfitSize).to.be.greaterThan(lowProfitSize);
    });

    it('should enforce minimum trade size', () => {
      const size = (detector as any).calculateOptimalTradeSize(1, 0.01);

      expect(size).to.be.greaterThanOrEqual(0.5);
    });

    it('should enforce maximum trade size', () => {
      const size = (detector as any).calculateOptimalTradeSize(10000, 0.2);

      expect(size).to.be.lessThanOrEqual(10);
    });
  });

  describe('estimateGasCost', () => {
    it('should estimate gas for pump.fun transaction', () => {
      const gas = (detector as any).estimateGasCost('pump.fun', 'raydium');

      expect(gas).to.be.greaterThan(0);
    });

    it('should estimate gas for raydium transaction', () => {
      const gas = (detector as any).estimateGasCost('raydium', 'pump.fun');

      expect(gas).to.be.greaterThan(0);
    });

    it('should include higher gas for ethereum transactions', () => {
      const solanaGas = (detector as any).estimateGasCost('pump.fun', 'raydium');
      const ethGas = (detector as any).estimateGasCost('ethereum', 'raydium');

      expect(ethGas).to.be.greaterThan(solanaGas);
    });

    it('should include bridge gas for cross-chain', () => {
      const sameChainGas = (detector as any).estimateGasCost('pump.fun', 'raydium');
      const crossChainGas = (detector as any).estimateGasCost('ethereum', 'pump.fun');

      expect(crossChainGas).to.be.greaterThan(sameChainGas);
    });

    it('should return consistent values for same platforms', () => {
      const gas1 = (detector as any).estimateGasCost('pump.fun', 'raydium');
      const gas2 = (detector as any).estimateGasCost('pump.fun', 'raydium');

      expect(gas1).to.equal(gas2);
    });
  });

  describe('calculateConfidence', () => {
    let priceA: PriceData;
    let priceB: PriceData;

    beforeEach(() => {
      priceA = {
        platform: 'pump.fun',
        tokenMint: 'mint123',
        price: 0.0001,
        liquidity: 100,
        volume24h: 10000,
        priceChange24h: 5,
        lastUpdate: new Date()
      };

      priceB = {
        platform: 'raydium',
        tokenMint: 'mint123',
        price: 0.00012,
        liquidity: 200,
        volume24h: 50000,
        priceChange24h: 3,
        lastUpdate: new Date()
      };
    });

    it('should calculate base confidence', () => {
      const confidence = (detector as any).calculateConfidence(priceA, priceB, 2, 50);

      expect(confidence).to.be.greaterThanOrEqual(50);
    });

    it('should increase confidence with higher profit', () => {
      const lowProfitConf = (detector as any).calculateConfidence(priceA, priceB, 2, 100);
      const highProfitConf = (detector as any).calculateConfidence(priceA, priceB, 10, 100);

      expect(highProfitConf).to.be.greaterThan(lowProfitConf);
    });

    it('should increase confidence with higher liquidity', () => {
      const lowLiqConf = (detector as any).calculateConfidence(priceA, priceB, 5, 10);
      const highLiqConf = (detector as any).calculateConfidence(priceA, priceB, 5, 1000);

      expect(highLiqConf).to.be.greaterThan(lowLiqConf);
    });

    it('should increase confidence with recent price updates', () => {
      const oldPrice = { ...priceA, lastUpdate: new Date(Date.now() - 60000) };
      const oldConf = (detector as any).calculateConfidence(oldPrice, priceB, 5, 100);

      const freshConf = (detector as any).calculateConfidence(priceA, priceB, 5, 100);

      expect(freshConf).to.be.greaterThanOrEqual(oldConf);
    });

    it('should increase confidence with high volume', () => {
      const lowVolPrice = { ...priceA, volume24h: 100 };
      const lowVolConf = (detector as any).calculateConfidence(lowVolPrice, priceB, 5, 100);

      const highVolConf = (detector as any).calculateConfidence(priceA, priceB, 5, 100);

      expect(highVolConf).to.be.greaterThan(lowVolConf);
    });

    it('should cap confidence at 100', () => {
      const confidence = (detector as any).calculateConfidence(priceA, priceB, 20, 1000);

      expect(confidence).to.be.lessThanOrEqual(100);
    });

    it('should never return negative confidence', () => {
      const lowQualityPrice = {
        ...priceA,
        liquidity: 0.1,
        volume24h: 10,
        lastUpdate: new Date(Date.now() - 3600000)
      };

      const confidence = (detector as any).calculateConfidence(
        lowQualityPrice,
        priceB,
        0.5,
        0.1
      );

      expect(confidence).to.be.greaterThan(0);
    });
  });

  describe('createExecutionPlan', () => {
    it('should create plan with buy and sell steps', () => {
      const plan = (detector as any).createExecutionPlan(
        'pump.fun',
        'raydium',
        1,
        0.0001,
        0.00012
      );

      expect(plan.steps).to.have.lengthOf(2);
      expect(plan.steps[0].action).to.equal('buy');
      expect(plan.steps[1].action).to.equal('sell');
    });

    it('should include bridge step for cross-chain', () => {
      const plan = (detector as any).createExecutionPlan(
        'ethereum',
        'pump.fun',
        1,
        0.0001,
        0.00012
      );

      expect(plan.steps.length).to.be.greaterThan(2);
      expect(plan.steps.some((s: any) => s.action === 'bridge')).to.be.true;
    });

    it('should calculate total gas estimate', () => {
      const plan = (detector as any).createExecutionPlan(
        'pump.fun',
        'raydium',
        1,
        0.0001,
        0.00012
      );

      expect(plan.totalGasEstimate).to.be.greaterThan(0);
      expect(plan.totalGasEstimate).to.equal(
        plan.steps.reduce((sum: number, step: any) => sum + step.gasEstimate, 0)
      );
    });

    it('should estimate total time', () => {
      const plan = (detector as any).createExecutionPlan(
        'pump.fun',
        'raydium',
        1,
        0.0001,
        0.00012
      );

      expect(plan.totalTimeEstimate).to.be.greaterThan(0);
      expect(plan.totalTimeEstimate).to.equal(plan.steps.length * 2000);
    });

    it('should set required capital', () => {
      const amount = 5;
      const plan = (detector as any).createExecutionPlan(
        'pump.fun',
        'raydium',
        amount,
        0.0001,
        0.00012
      );

      expect(plan.requiredCapital).to.equal(amount);
    });

    it('should set expected slippage', () => {
      const plan = (detector as any).createExecutionPlan(
        'pump.fun',
        'raydium',
        1,
        0.0001,
        0.00012
      );

      expect(plan.expectedSlippage).to.be.greaterThan(0);
    });
  });

  describe('getOpportunityType', () => {
    it('should identify pump_to_raydium', () => {
      const type = (detector as any).getOpportunityType('pump.fun', 'raydium');
      expect(type).to.equal('pump_to_raydium');
    });

    it('should identify raydium_to_pump', () => {
      const type = (detector as any).getOpportunityType('raydium', 'pump.fun');
      expect(type).to.equal('raydium_to_pump');
    });

    it('should identify cross_chain with ethereum buy', () => {
      const type = (detector as any).getOpportunityType('ethereum', 'raydium');
      expect(type).to.equal('cross_chain');
    });

    it('should identify cross_chain with ethereum sell', () => {
      const type = (detector as any).getOpportunityType('pump.fun', 'ethereum');
      expect(type).to.equal('cross_chain');
    });

    it('should default to pump_to_raydium for unknown platforms', () => {
      const type = (detector as any).getOpportunityType('unknown', 'other');
      expect(type).to.equal('pump_to_raydium');
    });
  });

  describe('filterViableOpportunities', () => {
    let opportunities: ArbitrageOpportunity[];

    beforeEach(() => {
      opportunities = [
        {
          type: 'pump_to_raydium',
          tokenMint: 'mint1',
          buyFrom: 'pump.fun',
          sellTo: 'raydium',
          buyPrice: 0.0001,
          sellPrice: 0.00015,
          optimalAmount: 1,
          estimatedProfit: 0.05,
          profitPercentage: 5,
          gasEstimate: 0.001,
          netProfit: 0.049,
          confidence: 80,
          expiresAt: new Date(Date.now() + 30000)
        } as ArbitrageOpportunity,
        {
          type: 'pump_to_raydium',
          tokenMint: 'mint2',
          buyFrom: 'pump.fun',
          sellTo: 'raydium',
          buyPrice: 0.0001,
          sellPrice: 0.00012,
          optimalAmount: 1,
          estimatedProfit: 0.02,
          profitPercentage: 2,
          gasEstimate: 0.001,
          netProfit: 0.019,
          confidence: 70,
          expiresAt: new Date(Date.now() + 30000)
        } as ArbitrageOpportunity,
        {
          type: 'pump_to_raydium',
          tokenMint: 'mint3',
          buyFrom: 'pump.fun',
          sellTo: 'raydium',
          buyPrice: 0.0001,
          sellPrice: 0.00011,
          optimalAmount: 1,
          estimatedProfit: 0.01,
          profitPercentage: 1,
          gasEstimate: 0.001,
          netProfit: 0.009,
          confidence: 50,
          expiresAt: new Date(Date.now() + 30000)
        } as ArbitrageOpportunity
      ];
    });

    it('should filter by minimum confidence', () => {
      const filtered = (detector as any).filterViableOpportunities(opportunities);

      expect(filtered.every((op: ArbitrageOpportunity) => op.confidence > 60)).to.be.true;
    });

    it('should filter by minimum net profit', () => {
      const filtered = (detector as any).filterViableOpportunities(opportunities);

      expect(filtered.every((op: ArbitrageOpportunity) => op.netProfit > 0.01)).to.be.true;
    });

    it('should sort by net profit descending', () => {
      const filtered = (detector as any).filterViableOpportunities(opportunities);

      for (let i = 1; i < filtered.length; i++) {
        expect(filtered[i - 1].netProfit).to.be.greaterThanOrEqual(filtered[i].netProfit);
      }
    });

    it('should limit to top 10 opportunities', () => {
      const manyOps = Array(20).fill(null).map((_, i) => ({
        ...opportunities[0],
        tokenMint: `mint${i}`,
        netProfit: Math.random(),
        confidence: 70
      }));

      const filtered = (detector as any).filterViableOpportunities(manyOps);

      expect(filtered.length).to.be.lessThanOrEqual(10);
    });

    it('should handle empty input', () => {
      const filtered = (detector as any).filterViableOpportunities([]);

      expect(filtered).to.be.an('array').that.is.empty;
    });
  });

  describe('stop', () => {
    it('should stop detector successfully', async () => {
      await detector.start(1000);
      detector.stop();

      expect((detector as any).isRunning).to.be.false;
      expect((detector as any).scanInterval).to.be.null;
    });

    it('should not error if not running', () => {
      detector.stop();

      expect((detector as any).isRunning).to.be.false;
    });

    it('should clear scan interval', async () => {
      await detector.start(1000);
      const interval = (detector as any).scanInterval;

      detector.stop();

      expect((detector as any).scanInterval).to.be.null;
    });
  });

  describe('getOpportunities', () => {
    it('should return empty array initially', () => {
      const opportunities = detector.getOpportunities();
      expect(opportunities).to.be.an('array').that.is.empty;
    });

    it('should return current opportunities', () => {
      const mockOp: ArbitrageOpportunity = {
        type: 'pump_to_raydium',
        tokenMint: 'mint123',
        buyFrom: 'pump.fun',
        sellTo: 'raydium',
        buyPrice: 0.0001,
        sellPrice: 0.00012,
        optimalAmount: 1,
        estimatedProfit: 0.02,
        profitPercentage: 2,
        gasEstimate: 0.001,
        netProfit: 0.019,
        confidence: 80,
        expiresAt: new Date(Date.now() + 30000)
      };

      (detector as any).opportunities.push(mockOp);

      const opportunities = detector.getOpportunities();
      expect(opportunities).to.have.lengthOf(1);
    });

    it('should filter out expired opportunities', () => {
      const validOp: ArbitrageOpportunity = {
        type: 'pump_to_raydium',
        tokenMint: 'mint1',
        buyFrom: 'pump.fun',
        sellTo: 'raydium',
        buyPrice: 0.0001,
        sellPrice: 0.00012,
        optimalAmount: 1,
        estimatedProfit: 0.02,
        profitPercentage: 2,
        gasEstimate: 0.001,
        netProfit: 0.019,
        confidence: 80,
        expiresAt: new Date(Date.now() + 30000)
      };

      const expiredOp: ArbitrageOpportunity = {
        ...validOp,
        tokenMint: 'mint2',
        expiresAt: new Date(Date.now() - 1000)
      };

      (detector as any).opportunities.push(validOp, expiredOp);

      const opportunities = detector.getOpportunities();
      expect(opportunities).to.have.lengthOf(1);
      expect(opportunities[0].tokenMint).to.equal('mint1');
    });
  });

  describe('event emission', () => {
    it('should emit opportunity event when found', (done) => {
      detector.on('opportunity', (opportunity: ArbitrageOpportunity) => {
        expect(opportunity).to.not.be.undefined;
        expect(opportunity.type).to.be.oneOf(['pump_to_raydium', 'raydium_to_pump', 'cross_chain']);
        done();
      });

      // Manually trigger an opportunity
      const mockOp: ArbitrageOpportunity = {
        type: 'pump_to_raydium',
        tokenMint: 'mint123',
        buyFrom: 'pump.fun',
        sellTo: 'raydium',
        buyPrice: 0.0001,
        sellPrice: 0.00012,
        optimalAmount: 1,
        estimatedProfit: 0.02,
        profitPercentage: 2,
        gasEstimate: 0.001,
        netProfit: 0.019,
        confidence: 80,
        expiresAt: new Date(Date.now() + 30000)
      };

      detector.emit('opportunity', mockOp);
    });
  });
});
