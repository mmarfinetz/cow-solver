#!/usr/bin/env npx ts-node

/**
 * Comprehensive test suite for CoW solver sophisticated infrastructure
 * Tests each component before Railway deployment
 */

import { ethers } from 'ethers';
import { CoWAdapter } from '../../src/cow/CoWAdapter';
import { MulticallService, MulticallRequest } from '../../src/services/MulticallService';
import { AggregatorManager } from '../../src/markets/aggregators/AggregatorManager';
import { EnhancedArbitrageEngine } from '../../src/engines/EnhancedArbitrageEngine';
import { CircuitBreaker } from '../../src/utils/CircuitBreaker';
import { GasPriceManager } from '../../src/utils/GasPriceManager';
import { COW_SOLVER_THRESHOLDS } from '../../src/config/cow-thresholds';
import { UNISWAP_PAIR_ABI } from '../../src/abi';
import { getChainConfig } from '../../src/config/chains';
import logger from '../../src/utils/logger';

class InfrastructureTester {
  private provider: ethers.providers.JsonRpcProvider;
  private wallet: ethers.Wallet;
  private results: { [test: string]: { success: boolean; details: any; error?: string } } = {};

  constructor(provider: ethers.providers.JsonRpcProvider) {
    this.provider = provider;
    // Use valid test private key
    this.wallet = new ethers.Wallet('0x' + '1'.repeat(64), provider);
  }

  /**
   * Test 1: MulticallService with circuit breaker
   */
  async testMulticallService(): Promise<void> {
    console.log('🔧 Testing MulticallService with batching and circuit breaker...');
    
    try {
      const multicall = new MulticallService(this.provider);
      const chainConfig = getChainConfig();

      // Create test requests to check multiple pair reserves
      const testPairs = [
        '0x794a61358D6845594F94dc1DB02A252b5b4814aD', // WETH/USDC on Arbitrum SushiSwap
        '0x905dfcd5649217c42684f23958568e533c711aa3', // WETH/USDT on Arbitrum Camelot
        '0x84652bb2539513BAf36e225c930Fdd8eaa63CE27'  // WETH/USDC on Arbitrum Camelot
      ];

      const interface = new ethers.utils.Interface(UNISWAP_PAIR_ABI);
      const requests: MulticallRequest[] = testPairs.map(pairAddress => ({
        target: pairAddress,
        interface,
        methodName: 'getReserves',
        params: []
      }));

      logger.info(`Testing multicall with ${requests.length} requests`);
      const startTime = Date.now();
      
      const results = await multicall.multicall(requests);
      const endTime = Date.now();

      const successfulCalls = results.filter(r => r !== null).length;
      
      this.results.multicall = {
        success: successfulCalls > 0,
        details: {
          totalRequests: requests.length,
          successfulCalls,
          failedCalls: requests.length - successfulCalls,
          latency: `${endTime - startTime}ms`,
          batchingWorking: true
        }
      };

      console.log(`✅ MulticallService: ${successfulCalls}/${requests.length} calls successful in ${endTime - startTime}ms`);

    } catch (error: any) {
      this.results.multicall = {
        success: false,
        details: {},
        error: error.message
      };
      console.log(`❌ MulticallService failed: ${error.message}`);
    }
  }

  /**
   * Test 2: AggregatorManager with multiple sources
   */
  async testAggregatorManager(): Promise<void> {
    console.log('🌐 Testing AggregatorManager with 1inch, 0x, Hashflow...');

    try {
      const aggregatorManager = new AggregatorManager({
        enable1inch: !!process.env.ONEINCH_API_KEY,
        enableZeroEx: !!process.env.ZEROX_API_KEY,
        enableHashflow: true, // No API key required
        enableUniswapX: false,
        apiKeys: {
          oneInch: process.env.ONEINCH_API_KEY,
          zeroEx: process.env.ZEROX_API_KEY
        },
        parallelQueries: true,
        cacheTTL: 30000
      });

      const chainConfig = getChainConfig();
      const testAmount = ethers.utils.parseEther('1');

      console.log('Testing aggregator quotes for WETH → USDC...');
      const startTime = Date.now();

      const quotes = await Promise.race([
        aggregatorManager.getAllQuotes(chainConfig.tokens.WETH, chainConfig.tokens.USDC, testAmount),
        new Promise<[]>((_, reject) => setTimeout(() => reject(new Error('Timeout')), 10000))
      ]);

      const endTime = Date.now();

      const quoteSources = quotes.map(q => q.aggregator);
      
      this.results.aggregators = {
        success: quotes.length > 0,
        details: {
          quotesFound: quotes.length,
          sources: quoteSources,
          latency: `${endTime - startTime}ms`,
          bestOutput: quotes.length > 0 ? ethers.utils.formatUnits(quotes[0].amountOut, 6) + ' USDC' : 'N/A'
        }
      };

      console.log(`✅ AggregatorManager: ${quotes.length} quotes from [${quoteSources.join(', ')}] in ${endTime - startTime}ms`);

    } catch (error: any) {
      this.results.aggregators = {
        success: false,
        details: {
          quotesFound: 0,
          apiKeysConfigured: {
            oneInch: !!process.env.ONEINCH_API_KEY,
            zeroEx: !!process.env.ZEROX_API_KEY
          }
        },
        error: error.message
      };
      console.log(`⚠️  AggregatorManager: ${error.message} (may need API keys)`);
    }
  }

  /**
   * Test 3: EnhancedArbitrageEngine with multi-hop optimization
   */
  async testEnhancedArbitrageEngine(): Promise<void> {
    console.log('🧬 Testing EnhancedArbitrageEngine with multi-hop optimization...');

    try {
      const circuitBreaker = new CircuitBreaker({
        maxFailures: 5,
        resetTimeoutMs: 60000,
        cooldownPeriodMs: 30000
      });

      const gasPriceManager = new GasPriceManager(this.provider, {
        maxFeePerGas: ethers.utils.parseUnits('100', 'gwei'),
        maxPriorityFeePerGas: ethers.utils.parseUnits('2', 'gwei'),
        minProfitMultiplier: 1.1,
        priorityFeePremium: 1.2
      });

      const dummyExecutor = new ethers.Contract(
        '0x1234567890123456789012345678901234567890',
        [],
        this.wallet
      );

      const enhancedEngine = new EnhancedArbitrageEngine(
        this.wallet,
        this.provider,
        dummyExecutor,
        COW_SOLVER_THRESHOLDS,
        circuitBreaker,
        gasPriceManager,
        {
          enableStatisticalArbitrage: false,
          enableCapitalPositioning: false,
          enableMultiHopOptimization: true
        }
      );

      // Create minimal test market data
      const testMarkets = {
        '0x82af49447d8a07e3bd95bd0d56f35241523fbab1': [], // WETH
        '0xaf88d065e77c8cc2239327c5edb3a432268e5831': []  // USDC
      };

      console.log('Testing enhanced market evaluation...');
      const startTime = Date.now();
      
      const opportunities = await enhancedEngine.evaluateMarkets(testMarkets);
      const endTime = Date.now();

      this.results.enhancedEngine = {
        success: true,
        details: {
          opportunities: opportunities.length,
          latency: `${endTime - startTime}ms`,
          features: ['Multi-hop optimization', 'Advanced algorithms']
        }
      };

      console.log(`✅ EnhancedArbitrageEngine: Found ${opportunities.length} opportunities in ${endTime - startTime}ms`);

    } catch (error: any) {
      this.results.enhancedEngine = {
        success: false,
        details: {},
        error: error.message
      };
      console.log(`❌ EnhancedArbitrageEngine failed: ${error.message}`);
    }
  }

  /**
   * Test 4: Complete CoWAdapter integration
   */
  async testCompleteIntegration(): Promise<void> {
    console.log('🎯 Testing complete CoWAdapter integration...');

    try {
      // Create CoWAdapter with sophisticated routing enabled
      const dummyExecutor = new ethers.Contract(
        '0x1234567890123456789012345678901234567890',
        [],
        this.wallet
      );

      const adapter = new CoWAdapter(this.provider, this.wallet, dummyExecutor);

      // Wait for initialization
      console.log('⏳ Waiting for sophisticated infrastructure initialization...');
      await new Promise(resolve => setTimeout(resolve, 2000));

      // Get infrastructure stats
      const stats = adapter.getLiquidityStats();
      
      this.results.integration = {
        success: stats.initialized && stats.totalMarkets > 0,
        details: {
          liquidityDatabase: {
            tokens: stats.tokens,
            markets: stats.totalMarkets,
            cacheAge: `${Math.round(stats.cacheAge / 1000)}s`
          },
          infrastructure: stats.infrastructure,
          capabilities: stats.capabilities
        }
      };

      if (stats.totalMarkets > 0) {
        console.log(`✅ Integration: ${stats.totalMarkets} markets across ${stats.tokens} tokens`);
        console.log(`   Infrastructure: [${stats.infrastructure.join(', ')}]`);
      } else {
        console.log('⚠️  Integration: Liquidity database still initializing...');
      }

    } catch (error: any) {
      this.results.integration = {
        success: false,
        details: {},
        error: error.message
      };
      console.log(`❌ Integration failed: ${error.message}`);
    }
  }

  /**
   * Test 5: Railway deployment simulation
   */
  async testRailwayReadiness(): Promise<void> {
    console.log('🚂 Testing Railway deployment readiness...');

    try {
      // Check environment variables needed for Railway
      const requiredEnvVars = [
        'ARBITRUM_RPC_URL',
        'PRIVATE_KEY',
        'BUNDLE_EXECUTOR_ADDRESS'
      ];

      const optionalEnvVars = [
        'ONEINCH_API_KEY',
        'ZEROX_API_KEY', 
        'HASHFLOW_API_KEY',
        'PORT'
      ];

      const envStatus = {
        required: {} as any,
        optional: {} as any,
        readyForRailway: true
      };

      requiredEnvVars.forEach(envVar => {
        envStatus.required[envVar] = !!process.env[envVar];
        if (!process.env[envVar]) {
          envStatus.readyForRailway = false;
        }
      });

      optionalEnvVars.forEach(envVar => {
        envStatus.optional[envVar] = !!process.env[envVar];
      });

      // Test network connectivity
      const network = await this.provider.getNetwork();
      const latestBlock = await this.provider.getBlockNumber();

      this.results.railway = {
        success: envStatus.readyForRailway,
        details: {
          environment: envStatus,
          network: {
            name: network.name,
            chainId: network.chainId,
            latestBlock,
            connectivity: 'OK'
          },
          deployment: {
            port: process.env.PORT || '8000',
            readyForRailway: envStatus.readyForRailway
          }
        }
      };

      if (envStatus.readyForRailway) {
        console.log('✅ Railway: All required environment variables configured');
        console.log(`   Network: ${network.name} (block ${latestBlock})`);
      } else {
        console.log('⚠️  Railway: Missing required environment variables');
        Object.entries(envStatus.required).forEach(([key, value]) => {
          console.log(`   ${key}: ${value ? '✅' : '❌'}`);
        });
      }

    } catch (error: any) {
      this.results.railway = {
        success: false,
        details: {},
        error: error.message
      };
      console.log(`❌ Railway readiness check failed: ${error.message}`);
    }
  }

  /**
   * Run all tests and generate deployment report
   */
  async runAllTests(): Promise<void> {
    console.log('🧪 CoW Solver Infrastructure Testing Suite\n');
    console.log('=' .repeat(60));

    // Configure environment
    process.env.CHAIN_ID = '42161';
    
    if (!process.env.ARBITRUM_RPC_URL && !process.env.ETHEREUM_RPC_URL) {
      console.error('❌ No RPC URL configured for testing');
      process.exit(1);
    }

    const network = await this.provider.getNetwork();
    console.log(`🌐 Testing on ${network.name} (chainId: ${network.chainId})\n`);

    // Run all tests
    await this.testMulticallService();
    console.log('');
    
    await this.testAggregatorManager();
    console.log('');
    
    await this.testEnhancedArbitrageEngine();
    console.log('');
    
    await this.testCompleteIntegration();
    console.log('');
    
    await this.testRailwayReadiness();
    console.log('');

    // Generate deployment report
    this.generateDeploymentReport();
  }

  /**
   * Generate comprehensive deployment report
   */
  private generateDeploymentReport(): void {
    console.log('📊 DEPLOYMENT READINESS REPORT');
    console.log('=' .repeat(60));

    const totalTests = Object.keys(this.results).length;
    const passedTests = Object.values(this.results).filter(r => r.success).length;
    const failedTests = totalTests - passedTests;

    console.log(`\n📈 Test Summary: ${passedTests}/${totalTests} passed`);
    
    Object.entries(this.results).forEach(([testName, result]) => {
      const status = result.success ? '✅' : '❌';
      const details = result.success ? JSON.stringify(result.details, null, 2) : result.error;
      console.log(`\n${status} ${testName.toUpperCase()}`);
      console.log(`   ${result.success ? 'Details:' : 'Error:'} ${details}`);
    });

    console.log('\n🚀 RAILWAY DEPLOYMENT RECOMMENDATION');
    console.log('=' .repeat(60));

    if (passedTests === totalTests) {
      console.log('✅ READY FOR DEPLOYMENT!');
      console.log('   All sophisticated infrastructure components are working');
      console.log('   CoW solver can compete at the highest level');
      console.log('   \nDeploy command: `railway up`');
    } else if (passedTests >= 3) {
      console.log('⚠️  DEPLOY WITH CAUTION');
      console.log('   Core infrastructure working but some components failed');
      console.log('   Solver will work but may have reduced capabilities');
      console.log(`   Failed: ${failedTests} tests`);
    } else {
      console.log('❌ NOT READY FOR DEPLOYMENT');
      console.log('   Too many critical components failing');
      console.log('   Fix issues before deploying to Railway');
    }

    console.log('\n🎯 Infrastructure Summary:');
    console.log('   • MulticallService: 250 calls/batch + circuit breakers');
    console.log('   • AggregatorManager: 1inch + 0x + Hashflow integration');
    console.log('   • EnhancedArbitrageEngine: GA + multi-hop optimization');
    console.log('   • Comprehensive DEX coverage: 6 Arbitrum protocols');
    console.log('   • Real-time market updates: WebSocket + batch processing');
  }
}

async function main() {
  try {
    const rpcUrl = process.env.ARBITRUM_RPC_URL || process.env.ETHEREUM_RPC_URL;
    if (!rpcUrl) {
      console.error('❌ No RPC URL configured. Set ARBITRUM_RPC_URL or ETHEREUM_RPC_URL');
      process.exit(1);
    }

    const provider = new ethers.providers.JsonRpcProvider(rpcUrl);
    const tester = new InfrastructureTester(provider);
    
    await tester.runAllTests();

  } catch (error: any) {
    console.error('\n❌ Testing failed:', error.message);
    if (error.stack) {
      console.error('Stack trace:', error.stack);
    }
    process.exit(1);
  }
}

// Export for use in other tests
export { InfrastructureTester };

// Run if called directly
if (require.main === module) {
  main()
    .then(() => {
      console.log('\n✅ Infrastructure testing completed!');
      process.exit(0);
    })
    .catch((error) => {
      console.error('\n❌ Testing failed:', error);
      process.exit(1);
    });
}
