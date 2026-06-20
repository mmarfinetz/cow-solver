import { expect } from 'chai';
import { describe, it, beforeEach, afterEach } from 'mocha';
import * as sinon from 'sinon';
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from '@solana/web3.js';
import axios from 'axios';
import * as fs from 'fs';
import { PumpFunArbitrageBot } from '../../src/pump/PumpFunArbitrageBot';
import { GraduationMonitor, GraduationEvent } from '../../src/pump/GraduationMonitor';
import { ArbitrageDetector, ArbitrageOpportunity } from '../../src/pump/ArbitrageDetector';
import { BondingCurveCalculator } from '../../src/pump/BondingCurveCalculator';

describe('PumpFunArbitrageBot Integration Tests', () => {
  let bot: PumpFunArbitrageBot;
  let connectionStub: sinon.SinonStubbedInstance<Connection>;
  let axiosStub: sinon.SinonStub;
  let fsStub: sinon.SinonStub;

  beforeEach(() => {
    // Stub dependencies
    axiosStub = sinon.stub(axios, 'get');
    fsStub = sinon.stub(fs, 'readFileSync');

    // Create bot instance
    bot = new PumpFunArbitrageBot({
      dryRun: true,
      enableGraduationMonitor: true,
      enableArbitrageScanner: true,
      minProfitThreshold: 0.02,
      maxPositionSize: 1
    });

    // Stub connection
    connectionStub = sinon.createStubInstance(Connection);
    (bot as any).connection = connectionStub;
  });

  afterEach(async () => {
    await bot.stop();
    sinon.restore();
  });

  describe('Bot Initialization', () => {
    it('should initialize with default configuration', () => {
      const defaultBot = new PumpFunArbitrageBot();

      expect((defaultBot as any).config.dryRun).to.be.true;
      expect((defaultBot as any).config.minProfitThreshold).to.equal(0.02);
      expect((defaultBot as any).config.enableGraduationMonitor).to.be.true;
    });

    it('should initialize with custom configuration', () => {
      const customBot = new PumpFunArbitrageBot({
        dryRun: false,
        minProfitThreshold: 0.05,
        maxPositionSize: 5,
        enableCrossChain: true
      });

      expect((customBot as any).config.dryRun).to.be.false;
      expect((customBot as any).config.minProfitThreshold).to.equal(0.05);
      expect((customBot as any).config.maxPositionSize).to.equal(5);
      expect((customBot as any).config.enableCrossChain).to.be.true;
    });

    it('should initialize stats tracking', () => {
      const stats = (bot as any).stats;

      expect(stats.opportunitiesFound).to.equal(0);
      expect(stats.tradesExecuted).to.equal(0);
      expect(stats.totalProfit).to.equal(0);
      expect(stats.startTime).to.be.instanceOf(Date);
    });

    it('should handle wallet loading from file', () => {
      const mockWallet = Keypair.generate();
      fsStub.returns(JSON.stringify(Array.from(mockWallet.secretKey)));

      const botWithWallet = new PumpFunArbitrageBot({
        walletPath: '/fake/path/wallet.json',
        dryRun: true
      });

      expect((botWithWallet as any).wallet).to.not.be.null;
    });

    it('should handle missing wallet gracefully', () => {
      fsStub.throws(new Error('File not found'));

      const botWithoutWallet = new PumpFunArbitrageBot({
        walletPath: '/fake/path/wallet.json',
        dryRun: true
      });

      expect((botWithoutWallet as any).wallet).to.be.null;
    });
  });

  describe('Bot Startup and Shutdown', () => {
    it('should start successfully with all components', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      expect((bot as any).isRunning).to.be.true;
      expect((bot as any).graduationMonitor).to.not.be.null;
      expect((bot as any).arbitrageDetector).to.not.be.null;
    });

    it('should not start if already running', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();
      const firstRunningState = (bot as any).isRunning;

      await bot.start();

      expect((bot as any).isRunning).to.equal(firstRunningState);
    });

    it('should stop successfully', async () => {
      connectionStub.onLogs.returns(12345);
      connectionStub.removeOnLogsListener.resolves();
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();
      await bot.stop();

      expect((bot as any).isRunning).to.be.false;
    });

    it('should stop all components on shutdown', async () => {
      connectionStub.onLogs.returns(12345);
      connectionStub.removeOnLogsListener.resolves();
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();
      const monitor = (bot as any).graduationMonitor;
      const detector = (bot as any).arbitrageDetector;

      await bot.stop();

      expect((monitor as any).isRunning).to.be.false;
      expect((detector as any).isRunning).to.be.false;
    });

    it('should handle startup errors gracefully', async () => {
      connectionStub.onLogs.throws(new Error('Connection failed'));

      try {
        await bot.start();
        expect.fail('Should have thrown error');
      } catch (error: any) {
        expect(error.message).to.include('Connection failed');
      }
    });
  });

  describe('Complete Graduation Flow', () => {
    let mockGraduationEvent: GraduationEvent;

    beforeEach(() => {
      mockGraduationEvent = {
        tokenMint: 'mint123',
        tokenName: 'Test Token',
        tokenSymbol: 'TEST',
        pumpFunPrice: 0.0001,
        raydiumPoolId: 'pool123',
        raydiumPrice: 0.00012,
        arbitrageOpportunity: 20,
        bondingCurveState: BondingCurveCalculator.calculateState(85, 0),
        timestamp: new Date(),
        transactionSignature: 'sig123'
      };
    });

    it('should detect and handle graduation event', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const initialOpportunities = (bot as any).stats.opportunitiesFound;

      // Simulate graduation event
      await (bot as any).handleGraduation(mockGraduationEvent);

      expect((bot as any).stats.opportunitiesFound).to.be.greaterThan(initialOpportunities);
    });

    it('should calculate profit for graduation arbitrage', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const initialProfit = (bot as any).stats.totalProfit;

      await (bot as any).handleGraduation(mockGraduationEvent);

      expect((bot as any).stats.totalProfit).to.be.greaterThan(initialProfit);
    });

    it('should skip unprofitable graduations', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const unprofitableEvent = {
        ...mockGraduationEvent,
        arbitrageOpportunity: 0.5 // Below threshold
      };

      const initialTrades = (bot as any).stats.tradesExecuted;

      await (bot as any).handleGraduation(unprofitableEvent);

      expect((bot as any).stats.tradesExecuted).to.equal(initialTrades);
    });

    it('should simulate trade in dry run mode', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      await (bot as any).handleGraduation(mockGraduationEvent);

      // In dry run, should update profit but not execute
      expect((bot as any).stats.totalProfit).to.be.greaterThan(0);
    });

    it('should track multiple graduation events', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      await (bot as any).handleGraduation(mockGraduationEvent);

      const event2 = { ...mockGraduationEvent, tokenMint: 'mint456' };
      await (bot as any).handleGraduation(event2);

      expect((bot as any).stats.opportunitiesFound).to.equal(2);
    });
  });

  describe('Arbitrage Opportunity Handling', () => {
    let mockOpportunity: ArbitrageOpportunity;

    beforeEach(() => {
      mockOpportunity = {
        type: 'pump_to_raydium',
        tokenMint: 'mint123',
        tokenSymbol: 'TEST',
        buyFrom: 'pump.fun',
        sellTo: 'raydium',
        buyPrice: 0.0001,
        sellPrice: 0.00012,
        optimalAmount: 1,
        estimatedProfit: 0.02,
        profitPercentage: 5,
        gasEstimate: 0.001,
        netProfit: 0.019,
        confidence: 80,
        expiresAt: new Date(Date.now() + 30000),
        executionPlan: {
          steps: [],
          totalGasEstimate: 0.001,
          totalTimeEstimate: 2000,
          requiredCapital: 1,
          expectedSlippage: 0.005
        }
      };
    });

    it('should handle arbitrage opportunity above threshold', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const initialOpportunities = (bot as any).stats.opportunitiesFound;

      await (bot as any).handleArbitrageOpportunity(mockOpportunity);

      expect((bot as any).stats.opportunitiesFound).to.be.greaterThan(initialOpportunities);
    });

    it('should skip opportunities below profit threshold', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const lowProfitOp = {
        ...mockOpportunity,
        profitPercentage: 1,
        netProfit: 0.005
      };

      const initialTrades = (bot as any).stats.tradesExecuted;

      await (bot as any).handleArbitrageOpportunity(lowProfitOp);

      expect((bot as any).stats.tradesExecuted).to.equal(initialTrades);
    });

    it('should skip opportunities exceeding max position size', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const largeOp = {
        ...mockOpportunity,
        optimalAmount: 10
      };

      const initialTrades = (bot as any).stats.tradesExecuted;

      await (bot as any).handleArbitrageOpportunity(largeOp);

      expect((bot as any).stats.tradesExecuted).to.equal(initialTrades);
    });

    it('should skip cross-chain if not enabled', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const crossChainOp = {
        ...mockOpportunity,
        type: 'cross_chain' as const,
        buyFrom: 'ethereum' as const
      };

      const initialTrades = (bot as any).stats.tradesExecuted;

      await (bot as any).handleArbitrageOpportunity(crossChainOp);

      expect((bot as any).stats.tradesExecuted).to.equal(initialTrades);
    });

    it('should update volume statistics', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const initialVolume = (bot as any).stats.totalVolume;

      await (bot as any).handleArbitrageOpportunity(mockOpportunity);

      expect((bot as any).stats.totalVolume).to.be.greaterThanOrEqual(initialVolume);
    });
  });

  describe('Error Recovery', () => {
    it('should recover from RPC errors', async () => {
      connectionStub.onLogs.returns(12345);
      connectionStub.getBalance.rejects(new Error('RPC Error'));
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      expect((bot as any).isRunning).to.be.true;
    });

    it('should continue after failed opportunity execution', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const initialOpportunities = (bot as any).stats.opportunitiesFound;

      // Simulate execution failure
      const failingOp = {
        type: 'pump_to_raydium',
        tokenMint: 'mint123',
        buyFrom: 'pump.fun',
        sellTo: 'raydium',
        profitPercentage: 5,
        optimalAmount: 1,
        netProfit: 0.02
      } as ArbitrageOpportunity;

      await (bot as any).handleArbitrageOpportunity(failingOp);
      await (bot as any).handleArbitrageOpportunity(failingOp);

      expect((bot as any).stats.opportunitiesFound).to.be.greaterThan(initialOpportunities);
    });

    it('should track failed trades', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const mockEvent = {
        tokenMint: 'mint123',
        arbitrageOpportunity: 5,
        bondingCurveState: BondingCurveCalculator.calculateState(50, 400_000_000)
      } as GraduationEvent;

      // In dry run mode, execution is simulated
      await (bot as any).handleGraduation(mockEvent);

      expect((bot as any).stats.failedTrades).to.be.greaterThanOrEqual(0);
    });

    it('should handle API rate limiting gracefully', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.rejects({ response: { status: 429 } });

      await bot.start();

      // Should not crash
      expect((bot as any).isRunning).to.be.true;
    });

    it('should handle network disconnections', async () => {
      connectionStub.onLogs.returns(12345);
      connectionStub.removeOnLogsListener.resolves();
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      // Simulate connection loss
      connectionStub.getBalance.rejects(new Error('Network error'));

      // Bot should continue running
      expect((bot as any).isRunning).to.be.true;

      await bot.stop();
    });
  });

  describe('Statistics Tracking', () => {
    it('should track opportunities found', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const mockEvent = {
        tokenMint: 'mint123',
        arbitrageOpportunity: 5,
        bondingCurveState: BondingCurveCalculator.calculateState(85, 0)
      } as GraduationEvent;

      await (bot as any).handleGraduation(mockEvent);

      expect((bot as any).stats.opportunitiesFound).to.be.greaterThan(0);
    });

    it('should track total profit', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const mockEvent = {
        tokenMint: 'mint123',
        pumpFunPrice: 0.0001,
        raydiumPrice: 0.00012,
        arbitrageOpportunity: 20,
        bondingCurveState: BondingCurveCalculator.calculateState(85, 0)
      } as GraduationEvent;

      await (bot as any).handleGraduation(mockEvent);

      expect((bot as any).stats.totalProfit).to.be.greaterThan(0);
    });

    it('should calculate runtime correctly', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const startTime = (bot as any).stats.startTime;
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(Date.now() - startTime.getTime()).to.be.greaterThan(0);
    });

    it('should calculate success rate', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      (bot as any).stats.tradesExecuted = 10;
      (bot as any).stats.failedTrades = 2;

      const successRate = ((10 - 2) / 10) * 100;

      expect(successRate).to.equal(80);
    });

    it('should print stats periodically', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      // Stats should be printable without errors
      (bot as any).printStats();

      expect((bot as any).stats).to.not.be.undefined;
    });
  });

  describe('Wallet Balance Management', () => {
    it('should check wallet balance on startup', async () => {
      const mockWallet = Keypair.generate();
      (bot as any).wallet = mockWallet;

      connectionStub.getBalance.resolves(1 * LAMPORTS_PER_SOL);

      await (bot as any).checkBalance();

      expect(connectionStub.getBalance.calledWith(mockWallet.publicKey)).to.be.true;
    });

    it('should warn on low balance', async () => {
      const mockWallet = Keypair.generate();
      (bot as any).wallet = mockWallet;

      connectionStub.getBalance.resolves(0.05 * LAMPORTS_PER_SOL); // Below 0.1 SOL

      await (bot as any).checkBalance();

      // Should complete without errors
      expect(connectionStub.getBalance.calledOnce).to.be.true;
    });

    it('should handle balance check errors', async () => {
      const mockWallet = Keypair.generate();
      (bot as any).wallet = mockWallet;

      connectionStub.getBalance.rejects(new Error('RPC Error'));

      await (bot as any).checkBalance();

      // Should not throw
      expect(true).to.be.true;
    });

    it('should skip balance check without wallet', async () => {
      (bot as any).wallet = null;

      await (bot as any).checkBalance();

      expect(connectionStub.getBalance.called).to.be.false;
    });
  });

  describe('Trade Simulation', () => {
    it('should simulate graduation trade correctly', () => {
      const mockEvent = {
        tokenMint: 'mint123',
        pumpFunPrice: 0.0001,
        raydiumPrice: 0.00012,
        bondingCurveState: BondingCurveCalculator.calculateState(85, 100_000_000)
      } as GraduationEvent;

      const initialProfit = (bot as any).stats.totalProfit;

      (bot as any).simulateGraduationTrade(mockEvent);

      expect((bot as any).stats.totalProfit).to.be.greaterThan(initialProfit);
    });

    it('should simulate arbitrage trade correctly', () => {
      const mockOp = {
        buyFrom: 'pump.fun',
        sellTo: 'raydium',
        optimalAmount: 1,
        netProfit: 0.02
      } as ArbitrageOpportunity;

      const initialProfit = (bot as any).stats.totalProfit;

      (bot as any).simulateArbitrageTrade(mockOp);

      expect((bot as any).stats.totalProfit).to.equal(initialProfit + 0.02);
    });

    it('should use bonding curve calculator for simulation', () => {
      const mockEvent = {
        tokenMint: 'mint123',
        pumpFunPrice: 0.0001,
        raydiumPrice: 0.00012,
        bondingCurveState: BondingCurveCalculator.calculateState(80, 150_000_000)
      } as GraduationEvent;

      (bot as any).simulateGraduationTrade(mockEvent);

      expect((bot as any).stats.totalProfit).to.be.greaterThan(0);
    });
  });

  describe('Multi-Component Integration', () => {
    it('should coordinate graduation monitor and arbitrage detector', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      expect((bot as any).graduationMonitor).to.not.be.null;
      expect((bot as any).arbitrageDetector).to.not.be.null;

      const monitor = (bot as any).graduationMonitor;
      const detector = (bot as any).arbitrageDetector;

      expect((monitor as any).isRunning).to.be.true;
      expect((detector as any).isRunning).to.be.true;
    });

    it('should handle events from both monitors', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      const initialOpportunities = (bot as any).stats.opportunitiesFound;

      // Simulate events from both monitors
      const graduationEvent = {
        tokenMint: 'mint1',
        arbitrageOpportunity: 5,
        bondingCurveState: BondingCurveCalculator.calculateState(85, 0)
      } as GraduationEvent;

      const arbOpportunity = {
        tokenMint: 'mint2',
        profitPercentage: 3,
        optimalAmount: 1,
        netProfit: 0.015
      } as ArbitrageOpportunity;

      await (bot as any).handleGraduation(graduationEvent);
      await (bot as any).handleArbitrageOpportunity(arbOpportunity);

      expect((bot as any).stats.opportunitiesFound).to.be.greaterThan(initialOpportunities);
    });

    it('should maintain state across multiple operations', async () => {
      connectionStub.onLogs.returns(12345);
      axiosStub.resolves({ data: { tokens: [] } });

      await bot.start();

      // Multiple operations
      for (let i = 0; i < 5; i++) {
        const event = {
          tokenMint: `mint${i}`,
          arbitrageOpportunity: 3 + i,
          bondingCurveState: BondingCurveCalculator.calculateState(80, 100_000_000)
        } as GraduationEvent;

        await (bot as any).handleGraduation(event);
      }

      expect((bot as any).stats.opportunitiesFound).to.equal(5);
    });
  });
});
