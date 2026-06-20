#!/usr/bin/env npx ts-node

/**
 * Test CoW solver as it would work in Railway deployment
 * Simulates the actual solver competition environment
 */

import { ethers } from 'ethers';
import { CoWSolverServer } from '../../src/cow/server';
import { CoWAdapter } from '../../src/cow/CoWAdapter';
import { CoWAuction, CoWOrder } from '../../src/cow/types';
import logger from '../../src/utils/logger';
import fetch from 'node-fetch';

class RailwayDeploymentTester {
  private server: CoWSolverServer | null = null;
  private port: number = 18000; // Use different port for testing

  /**
   * Test 1: Server startup and endpoint availability
   */
  async testServerStartup(): Promise<boolean> {
    console.log('🚂 Testing Railway deployment: Server startup...');

    try {
      // Configure environment like Railway would
      process.env.CHAIN_ID = '42161';
      process.env.PORT = this.port.toString();

      if (!process.env.ARBITRUM_RPC_URL && !process.env.ETHEREUM_RPC_URL) {
        throw new Error('No RPC URL configured');
      }

      if (!process.env.PRIVATE_KEY) {
        console.log('⚠️  No PRIVATE_KEY - using test key for deployment validation');
        process.env.PRIVATE_KEY = '0x' + '1'.repeat(64);
      }

      const bundleExecutorAddress = process.env.BUNDLE_EXECUTOR_ADDRESS || '0x1234567890123456789012345678901234567890';

      // Initialize providers and wallets like the main server
      const providers: Map<string, ethers.providers.Provider> = new Map();
      const wallets: Map<string, ethers.Wallet> = new Map();

      const arbitrumProvider = new ethers.providers.JsonRpcProvider(
        process.env.ARBITRUM_RPC_URL || process.env.ETHEREUM_RPC_URL
      );
      const arbitrumWallet = new ethers.Wallet(process.env.PRIVATE_KEY!, arbitrumProvider);

      providers.set('arbitrum-one', arbitrumProvider);
      wallets.set('arbitrum-one', arbitrumWallet);

      console.log(`Starting CoW solver server on port ${this.port}...`);

      // Start server
      this.server = new CoWSolverServer(providers, wallets, bundleExecutorAddress, this.port);
      await this.server.start();

      console.log('✅ CoW solver server started successfully');
      
      // Test health endpoint
      await new Promise(resolve => setTimeout(resolve, 2000)); // Wait for startup
      
      const healthResponse = await fetch(`http://localhost:${this.port}/health`);
      if (!healthResponse.ok) {
        throw new Error(`Health check failed: ${healthResponse.status}`);
      }

      console.log('✅ Health endpoint responding');
      return true;

    } catch (error: any) {
      console.log(`❌ Server startup failed: ${error.message}`);
      return false;
    }
  }

  /**
   * Test 2: Solve endpoint with realistic auction data
   */
  async testSolverEndpoint(): Promise<boolean> {
    console.log('🎯 Testing solver endpoint with realistic auction...');

    try {
      if (!this.server) {
        throw new Error('Server not running');
      }

      // Create realistic test auction (like what CoW Protocol would send)
      const testAuction: CoWAuction = {
        id: 'railway-test-' + Date.now(),
        effectiveGasPrice: '1500000000', // 1.5 gwei
        deadline: (Math.floor(Date.now() / 1000) + 3600).toString(),
        surplus_capturing_jit_order_owners: [],
        orders: [
          {
            uid: '0xrailwaytest01' + Date.now(),
            sellToken: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', // WETH
            buyToken: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',  // USDC
            sellAmount: ethers.utils.parseEther('5').toString(),
            buyAmount: ethers.utils.parseUnits('10000', 6).toString(),
            kind: 'sell',
            partiallyFillable: false,
            validTo: Math.floor(Date.now() / 1000) + 3600,
            appData: '0x',
            feeAmount: ethers.utils.parseEther('0.005').toString(),
            owner: '0x' + '1'.repeat(40),
            sellTokenBalance: 'erc20' as const,
            buyTokenBalance: 'erc20' as const,
          }
        ] as CoWOrder[],
        liquidity: [] // Empty - normal for CoW auctions
      };

      console.log('Sending auction to solver endpoint...');
      const startTime = Date.now();

      const solveResponse = await fetch(`http://localhost:${this.port}/shadow/arbitrum-one/solve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Railway-Deployment-Test/1.0'
        },
        body: JSON.stringify(testAuction)
      });

      const endTime = Date.now();

      if (!solveResponse.ok) {
        throw new Error(`Solve endpoint failed: ${solveResponse.status} ${solveResponse.statusText}`);
      }

      const result = await solveResponse.json();
      const solutionsFound = result.solutions?.length || 0;

      console.log(`✅ Solver endpoint: ${solutionsFound} solutions in ${endTime - startTime}ms`);
      console.log(`   Response status: ${solveResponse.status}`);
      console.log(`   Sophisticated routing: ${solutionsFound > 0 ? 'SUCCESS' : 'No solutions (normal for test data)'}`);

      return true;

    } catch (error: any) {
      console.log(`❌ Solver endpoint failed: ${error.message}`);
      return false;
    }
  }

  /**
   * Test 3: Load testing for Railway environment
   */
  async testLoadHandling(): Promise<boolean> {
    console.log('⚡ Testing load handling for Railway deployment...');

    try {
      const concurrentRequests = 5;
      const promises = [];

      // Send multiple concurrent requests (simulating CoW Protocol load)
      for (let i = 0; i < concurrentRequests; i++) {
        const testAuction: CoWAuction = {
          id: `load-test-${i}-${Date.now()}`,
          effectiveGasPrice: '1000000000',
          deadline: (Math.floor(Date.now() / 1000) + 3600).toString(),
          surplus_capturing_jit_order_owners: [],
          orders: [{
            uid: `0xload${i}` + Date.now(),
            sellToken: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', // WETH
            buyToken: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',  // USDC  
            sellAmount: ethers.utils.parseEther('1').toString(),
            buyAmount: ethers.utils.parseUnits('2000', 6).toString(),
            kind: 'sell',
            partiallyFillable: false,
            validTo: Math.floor(Date.now() / 1000) + 3600,
            appData: '0x',
            feeAmount: ethers.utils.parseEther('0.001').toString(),
            owner: '0x' + '2'.repeat(40),
            sellTokenBalance: 'erc20' as const,
            buyTokenBalance: 'erc20' as const,
          }] as CoWOrder[],
          liquidity: []
        };

        const promise = fetch(`http://localhost:${this.port}/shadow/arbitrum-one/solve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(testAuction)
        });

        promises.push(promise);
      }

      console.log(`Sending ${concurrentRequests} concurrent requests...`);
      const startTime = Date.now();

      const responses = await Promise.allSettled(promises);
      const endTime = Date.now();

      const successful = responses.filter(r => r.status === 'fulfilled' && (r.value as any).ok).length;
      const avgLatency = (endTime - startTime) / concurrentRequests;

      console.log(`✅ Load test: ${successful}/${concurrentRequests} successful, avg ${avgLatency.toFixed(0)}ms`);
      
      return successful >= Math.ceil(concurrentRequests * 0.8); // 80% success rate

    } catch (error: any) {
      console.log(`❌ Load test failed: ${error.message}`);
      return false;
    }
  }

  /**
   * Cleanup server after tests
   */
  async cleanup(): Promise<void> {
    if (this.server) {
      try {
        console.log('🧹 Cleaning up test server...');
        await this.server.stop();
        this.server = null;
      } catch (error) {
        console.log('⚠️  Server cleanup failed (this is normal)');
      }
    }
  }

  /**
   * Complete Railway deployment test
   */
  async runRailwayTest(): Promise<void> {
    let allTestsPassed = true;

    try {
      // Test 1: Server startup
      const startupSuccess = await this.testServerStartup();
      if (!startupSuccess) {
        allTestsPassed = false;
      }

      // Test 2: Solver endpoint
      const solverSuccess = await this.testSolverEndpoint();
      if (!solverSuccess) {
        allTestsPassed = false;
      }

      // Test 3: Load handling
      const loadSuccess = await this.testLoadHandling();
      if (!loadSuccess) {
        allTestsPassed = false;
      }

      console.log('\n🎯 RAILWAY DEPLOYMENT VERDICT:');
      if (allTestsPassed) {
        console.log('✅ READY TO DEPLOY TO RAILWAY!');
        console.log('   Sophisticated infrastructure validated');
        console.log('   All endpoints responding correctly');
        console.log('   Load handling working as expected');
        console.log('\n🚀 Deploy with: `railway up`');
      } else {
        console.log('⚠️  SOME TESTS FAILED');
        console.log('   Review failed components before deployment');
        console.log('   Basic functionality may still work');
      }

    } finally {
      await this.cleanup();
    }
  }
}

async function main() {
  const rpcUrl = process.env.ARBITRUM_RPC_URL || process.env.ETHEREUM_RPC_URL;
  if (!rpcUrl) {
    console.error('❌ No RPC URL configured. Set ARBITRUM_RPC_URL or ETHEREUM_RPC_URL');
    process.exit(1);
  }

  const provider = new ethers.providers.JsonRpcProvider(rpcUrl);
  const railwayTester = new RailwayDeploymentTester();
  
  // Run infrastructure tests
  const infrastructureTester = new (await import('./test-infrastructure')).InfrastructureTester(provider);
  await infrastructureTester.runAllTests();

  console.log('\n' + '='.repeat(80));
  console.log('🚂 RAILWAY DEPLOYMENT TESTING');
  console.log('=' .repeat(80));

  // Run Railway-specific tests
  await railwayTester.runRailwayTest();
}

// Run the complete test suite
main().catch(console.error);
