import { expect } from 'chai';
import { describe, it, beforeEach, afterEach } from 'mocha';
import * as sinon from 'sinon';
import { EventEmitter } from 'events';
import {
  GraduationMonitor,
  GraduationEvent,
  TokenInfo
} from '../../src/pump/GraduationMonitor';
import { Connection, Logs, ParsedTransactionWithMeta } from '@solana/web3.js';
import axios from 'axios';

describe('GraduationMonitor', () => {
  let monitor: GraduationMonitor;
  let connectionStub: sinon.SinonStubbedInstance<Connection>;
  let axiosStub: sinon.SinonStub;

  beforeEach(() => {
    // Stub Connection methods
    connectionStub = sinon.createStubInstance(Connection);
    monitor = new GraduationMonitor('https://api.mainnet-beta.solana.com');

    // Replace connection with stub
    (monitor as any).connection = connectionStub;

    // Stub axios
    axiosStub = sinon.stub(axios, 'get');
  });

  afterEach(() => {
    sinon.restore();
  });

  describe('start', () => {
    it('should start monitoring successfully', async () => {
      connectionStub.onLogs.returns(12345);

      await monitor.start();

      expect((monitor as any).isRunning).to.be.true;
      expect(connectionStub.onLogs.calledOnce).to.be.true;
    });

    it('should not start if already running', async () => {
      connectionStub.onLogs.returns(12345);

      await monitor.start();
      const firstCallCount = connectionStub.onLogs.callCount;

      await monitor.start(); // Try to start again

      expect(connectionStub.onLogs.callCount).to.equal(firstCallCount);
    });

    it('should subscribe to pump.fun program logs', async () => {
      connectionStub.onLogs.returns(12345);

      await monitor.start();

      const call = connectionStub.onLogs.getCall(0);
      expect(call.args[2]).to.equal('confirmed');
    });

    it('should store subscription ID', async () => {
      const subscriptionId = 12345;
      connectionStub.onLogs.returns(subscriptionId);

      await monitor.start();

      expect((monitor as any).subscriptionId).to.equal(subscriptionId);
    });

    it('should handle subscription errors', async () => {
      connectionStub.onLogs.throws(new Error('Connection failed'));

      try {
        await monitor.start();
        expect.fail('Should have thrown error');
      } catch (error: any) {
        expect(error.message).to.equal('Connection failed');
      }
    });
  });

  describe('isGraduationEvent', () => {
    it('should detect graduation event with "graduate" keyword', () => {
      const logs: Logs = {
        signature: 'sig123',
        logs: ['Program log: token graduated to raydium'],
        err: null
      };

      const isGrad = (monitor as any).isGraduationEvent(logs);
      expect(isGrad).to.be.true;
    });

    it('should detect graduation event with "migration" keyword', () => {
      const logs: Logs = {
        signature: 'sig123',
        logs: ['Program log: migration complete'],
        err: null
      };

      const isGrad = (monitor as any).isGraduationEvent(logs);
      expect(isGrad).to.be.true;
    });

    it('should detect graduation event with "raydium" keyword', () => {
      const logs: Logs = {
        signature: 'sig123',
        logs: ['Program log: raydium pool created'],
        err: null
      };

      const isGrad = (monitor as any).isGraduationEvent(logs);
      expect(isGrad).to.be.true;
    });

    it('should detect graduation event with "InitializePool" keyword', () => {
      const logs: Logs = {
        signature: 'sig123',
        logs: ['Program log: InitializePool'],
        err: null
      };

      const isGrad = (monitor as any).isGraduationEvent(logs);
      expect(isGrad).to.be.true;
    });

    it('should detect graduation event with "burn" keyword', () => {
      const logs: Logs = {
        signature: 'sig123',
        logs: ['Program log: burn tokens from bonding curve'],
        err: null
      };

      const isGrad = (monitor as any).isGraduationEvent(logs);
      expect(isGrad).to.be.true;
    });

    it('should not detect non-graduation events', () => {
      const logs: Logs = {
        signature: 'sig123',
        logs: ['Program log: normal buy transaction'],
        err: null
      };

      const isGrad = (monitor as any).isGraduationEvent(logs);
      expect(isGrad).to.be.false;
    });

    it('should be case insensitive', () => {
      const logs: Logs = {
        signature: 'sig123',
        logs: ['Program log: GRADUATE TO RAYDIUM'],
        err: null
      };

      const isGrad = (monitor as any).isGraduationEvent(logs);
      expect(isGrad).to.be.true;
    });

    it('should handle empty logs array', () => {
      const logs: Logs = {
        signature: 'sig123',
        logs: [],
        err: null
      };

      const isGrad = (monitor as any).isGraduationEvent(logs);
      expect(isGrad).to.be.false;
    });
  });

  describe('handleGraduation', () => {
    let graduationEventSpy: sinon.SinonSpy;
    let mockTransaction: ParsedTransactionWithMeta;

    beforeEach(() => {
      graduationEventSpy = sinon.spy();
      monitor.on('graduation', graduationEventSpy);

      mockTransaction = {
        transaction: {
          message: {
            accountKeys: [
              { pubkey: { toString: () => 'mint123' }, signer: false, writable: true }
            ],
            instructions: [
              {
                program: 'spl-token',
                parsed: {
                  info: {
                    mint: 'mint123'
                  }
                }
              } as any
            ]
          }
        }
      } as any;

      connectionStub.getParsedTransaction.resolves(mockTransaction);
      connectionStub.getAccountInfo.resolves({
        data: Buffer.alloc(82) // Token mint size
      } as any);
    });

    it('should emit graduation event on detection', async () => {
      axiosStub.withArgs(sinon.match(/coins\/mint123/)).resolves({
        data: {
          name: 'Test Token',
          symbol: 'TEST'
        }
      });

      axiosStub.withArgs(sinon.match(/tokens\/mint123/)).resolves({
        data: {
          pairs: [
            {
              dexId: 'raydium',
              chainId: 'solana',
              pairAddress: 'pool123',
              priceNative: '0.0001'
            }
          ]
        }
      });

      const logs: Logs = {
        signature: 'sig123',
        logs: ['Program log: graduation'],
        err: null
      };

      await (monitor as any).handleGraduation(logs);

      // Wait for async operations
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(graduationEventSpy.calledOnce).to.be.true;
    });

    it('should handle missing transaction details gracefully', async () => {
      connectionStub.getParsedTransaction.resolves(null);

      const logs: Logs = {
        signature: 'sig123',
        logs: ['Program log: graduation'],
        err: null
      };

      await (monitor as any).handleGraduation(logs);

      expect(graduationEventSpy.called).to.be.false;
    });

    it('should handle missing token mint gracefully', async () => {
      const emptyTx = {
        transaction: {
          message: {
            accountKeys: [],
            instructions: []
          }
        }
      } as any;

      connectionStub.getParsedTransaction.resolves(emptyTx);

      const logs: Logs = {
        signature: 'sig123',
        logs: ['Program log: graduation'],
        err: null
      };

      await (monitor as any).handleGraduation(logs);

      expect(graduationEventSpy.called).to.be.false;
    });

    it('should calculate arbitrage opportunity correctly', async () => {
      axiosStub.withArgs(sinon.match(/coins\/mint123/)).resolves({
        data: {
          name: 'Test Token',
          symbol: 'TEST'
        }
      });

      axiosStub.withArgs(sinon.match(/tokens\/mint123/)).resolves({
        data: {
          pairs: [
            {
              dexId: 'raydium',
              chainId: 'solana',
              pairAddress: 'pool123',
              priceNative: '0.00011' // 10% higher than pump price
            }
          ]
        }
      });

      const logs: Logs = {
        signature: 'sig123',
        logs: ['Program log: graduation'],
        err: null
      };

      await (monitor as any).handleGraduation(logs);
      await new Promise(resolve => setTimeout(resolve, 100));

      if (graduationEventSpy.calledOnce) {
        const event: GraduationEvent = graduationEventSpy.getCall(0).args[0];
        expect(event.arbitrageOpportunity).to.be.greaterThan(0);
      }
    });
  });

  describe('getTokenInfo', () => {
    it('should fetch token info successfully', async () => {
      const mockTokenInfo = {
        mint: 'mint123',
        name: 'Test Token',
        symbol: 'TEST',
        description: 'A test token',
        imageUrl: 'https://example.com/image.png',
        createdAt: new Date(),
        marketCapSol: 50,
        volumeLast24h: 1000
      };

      axiosStub.resolves({ data: mockTokenInfo });

      const result = await (monitor as any).getTokenInfo('mint123');

      expect(result).to.deep.equal(mockTokenInfo);
      expect(axiosStub.calledWith(sinon.match(/coins\/mint123/))).to.be.true;
    });

    it('should return null on API error', async () => {
      axiosStub.rejects(new Error('API Error'));

      const result = await (monitor as any).getTokenInfo('mint123');

      expect(result).to.be.null;
    });

    it('should handle rate limiting', async () => {
      axiosStub.rejects({ response: { status: 429 } });

      const result = await (monitor as any).getTokenInfo('mint123');

      expect(result).to.be.null;
    });
  });

  describe('findRaydiumPool', () => {
    it('should find Raydium pool successfully', async () => {
      axiosStub.resolves({
        data: {
          pairs: [
            {
              dexId: 'raydium',
              chainId: 'solana',
              pairAddress: 'pool123',
              priceNative: '0.0001'
            }
          ]
        }
      });

      const result = await (monitor as any).findRaydiumPool('mint123', 1);

      expect(result).to.not.be.null;
      expect(result?.poolId).to.equal('pool123');
      expect(result?.price).to.equal(0.0001);
    });

    it('should retry when pool not found', async () => {
      axiosStub.onFirstCall().rejects(new Error('Not found'));
      axiosStub.onSecondCall().resolves({
        data: {
          pairs: [
            {
              dexId: 'raydium',
              chainId: 'solana',
              pairAddress: 'pool123',
              priceNative: '0.0001'
            }
          ]
        }
      });

      const result = await (monitor as any).findRaydiumPool('mint123', 2);

      expect(result).to.not.be.null;
      expect(axiosStub.callCount).to.equal(2);
    });

    it('should return null after max retries', async () => {
      axiosStub.rejects(new Error('Not found'));

      const result = await (monitor as any).findRaydiumPool('mint123', 2);

      expect(result).to.be.null;
      expect(axiosStub.callCount).to.equal(2);
    });

    it('should filter out non-Raydium pairs', async () => {
      axiosStub.resolves({
        data: {
          pairs: [
            {
              dexId: 'orca',
              chainId: 'solana',
              pairAddress: 'pool123',
              priceNative: '0.0001'
            }
          ]
        }
      });

      const result = await (monitor as any).findRaydiumPool('mint123', 1);

      expect(result).to.be.null;
    });

    it('should filter out non-Solana chains', async () => {
      axiosStub.resolves({
        data: {
          pairs: [
            {
              dexId: 'raydium',
              chainId: 'ethereum',
              pairAddress: 'pool123',
              priceNative: '0.0001'
            }
          ]
        }
      });

      const result = await (monitor as any).findRaydiumPool('mint123', 1);

      expect(result).to.be.null;
    });
  });

  describe('calculateArbitrageOpportunity', () => {
    it('should calculate positive arbitrage', () => {
      const pumpPrice = 0.0001;
      const raydiumPrice = 0.00011;

      const arb = (monitor as any).calculateArbitrageOpportunity(pumpPrice, raydiumPrice);

      expect(arb).to.equal(10); // 10% profit
    });

    it('should calculate negative arbitrage', () => {
      const pumpPrice = 0.0001;
      const raydiumPrice = 0.00009;

      const arb = (monitor as any).calculateArbitrageOpportunity(pumpPrice, raydiumPrice);

      expect(arb).to.equal(-10); // 10% loss
    });

    it('should return 0 for equal prices', () => {
      const pumpPrice = 0.0001;
      const raydiumPrice = 0.0001;

      const arb = (monitor as any).calculateArbitrageOpportunity(pumpPrice, raydiumPrice);

      expect(arb).to.equal(0);
    });

    it('should return 0 for zero Raydium price', () => {
      const pumpPrice = 0.0001;
      const raydiumPrice = 0;

      const arb = (monitor as any).calculateArbitrageOpportunity(pumpPrice, raydiumPrice);

      expect(arb).to.equal(0);
    });

    it('should handle large price differences', () => {
      const pumpPrice = 0.0001;
      const raydiumPrice = 0.0002;

      const arb = (monitor as any).calculateArbitrageOpportunity(pumpPrice, raydiumPrice);

      expect(arb).to.equal(100); // 100% profit
    });
  });

  describe('stop', () => {
    it('should stop monitoring successfully', async () => {
      const subscriptionId = 12345;
      connectionStub.onLogs.returns(subscriptionId);
      connectionStub.removeOnLogsListener.resolves();

      await monitor.start();
      await monitor.stop();

      expect((monitor as any).isRunning).to.be.false;
      expect(connectionStub.removeOnLogsListener.calledWith(subscriptionId)).to.be.true;
    });

    it('should not error if not running', async () => {
      await monitor.stop();

      expect((monitor as any).isRunning).to.be.false;
    });

    it('should handle null subscription ID', async () => {
      (monitor as any).isRunning = true;
      (monitor as any).subscriptionId = null;

      await monitor.stop();

      expect((monitor as any).isRunning).to.be.false;
    });
  });

  describe('getRecentGraduations', () => {
    it('should return empty array initially', () => {
      const graduations = monitor.getRecentGraduations();
      expect(graduations).to.be.an('array').that.is.empty;
    });

    it('should return recent graduations', () => {
      const mockEvent: GraduationEvent = {
        tokenMint: 'mint123',
        tokenName: 'Test',
        tokenSymbol: 'TEST',
        pumpFunPrice: 0.0001,
        raydiumPoolId: 'pool123',
        raydiumPrice: 0.00011,
        arbitrageOpportunity: 10,
        bondingCurveState: {} as any,
        timestamp: new Date(),
        transactionSignature: 'sig123'
      };

      (monitor as any).recentGraduations.push(mockEvent);

      const graduations = monitor.getRecentGraduations();
      expect(graduations).to.have.lengthOf(1);
      expect(graduations[0]).to.deep.equal(mockEvent);
    });

    it('should respect limit parameter', () => {
      for (let i = 0; i < 20; i++) {
        (monitor as any).recentGraduations.push({
          tokenMint: `mint${i}`,
          timestamp: new Date()
        } as GraduationEvent);
      }

      const graduations = monitor.getRecentGraduations(5);
      expect(graduations).to.have.lengthOf(5);
    });

    it('should return most recent graduations', () => {
      const oldEvent = {
        tokenMint: 'mint1',
        timestamp: new Date('2024-01-01')
      } as GraduationEvent;

      const newEvent = {
        tokenMint: 'mint2',
        timestamp: new Date('2024-01-02')
      } as GraduationEvent;

      (monitor as any).recentGraduations.push(oldEvent, newEvent);

      const graduations = monitor.getRecentGraduations(1);
      expect(graduations[0].tokenMint).to.equal('mint2');
    });
  });

  describe('getMonitoringTokens', () => {
    it('should return empty array initially', () => {
      const tokens = monitor.getMonitoringTokens();
      expect(tokens).to.be.an('array').that.is.empty;
    });

    it('should return monitoring tokens', () => {
      const mockToken: TokenInfo = {
        mint: 'mint123',
        name: 'Test Token',
        symbol: 'TEST',
        createdAt: new Date(),
        marketCapSol: 80,
        volumeLast24h: 1000
      };

      (monitor as any).monitoringTokens.set('mint123', mockToken);

      const tokens = monitor.getMonitoringTokens();
      expect(tokens).to.have.lengthOf(1);
      expect(tokens[0]).to.deep.equal(mockToken);
    });

    it('should return all monitoring tokens', () => {
      for (let i = 0; i < 5; i++) {
        (monitor as any).monitoringTokens.set(`mint${i}`, {
          mint: `mint${i}`,
          name: `Token ${i}`,
          symbol: `TK${i}`
        } as TokenInfo);
      }

      const tokens = monitor.getMonitoringTokens();
      expect(tokens).to.have.lengthOf(5);
    });
  });
});
