#!/usr/bin/env npx ts-node

/**
 * Monitor the Railway-deployed CoW solver for health and performance
 */

import fetch from 'node-fetch';

const RAILWAY_URL = 'https://cow-solver-production.up.railway.app';

async function monitorSolver() {
  console.log('🔍 Monitoring CoW Solver on Railway\n');
  console.log(`URL: ${RAILWAY_URL}`);

  try {
    // Test 1: Health check
    console.log('🏥 Testing health endpoint...');
    const healthResponse = await fetch(`${RAILWAY_URL}/health`, {
      timeout: 5000
    });

    if (healthResponse.ok) {
      const healthData = await healthResponse.text();
      console.log('✅ Health: OK');
      console.log(`   Response: ${healthData}`);
    } else {
      console.log(`❌ Health: Failed (${healthResponse.status})`);
    }

    // Test 2: Info endpoint
    console.log('\n📊 Testing info endpoint...');
    const infoResponse = await fetch(`${RAILWAY_URL}/info`, {
      timeout: 5000
    });

    if (infoResponse.ok) {
      const infoData = await infoResponse.json();
      console.log('✅ Info: Available');
      console.log(`   Supported networks: ${infoData.supportedNetworks || 'Unknown'}`);
      console.log(`   Solver features: ${JSON.stringify(infoData.features || {}, null, 2)}`);
    } else {
      console.log(`❌ Info: Failed (${infoResponse.status})`);
    }

    // Test 3: Simple solver test
    console.log('\n🎯 Testing solver endpoint...');
    const testAuction = {
      id: 'railway-monitor-' + Date.now(),
      effectiveGasPrice: '1000000000',
      deadline: (Math.floor(Date.now() / 1000) + 3600).toString(),
      surplus_capturing_jit_order_owners: [],
      orders: [],
      liquidity: []
    };

    const solveResponse = await fetch(`${RAILWAY_URL}/shadow/arbitrum-one/solve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(testAuction),
      timeout: 10000
    });

    if (solveResponse.ok) {
      const solveData = await solveResponse.json();
      console.log('✅ Solver: Responding');
      console.log(`   Solutions: ${solveData.solutions?.length || 0}`);
      console.log(`   Response time: <10s`);
    } else {
      console.log(`❌ Solver: Failed (${solveResponse.status})`);
    }

    console.log('\n🎉 Railway deployment monitoring complete!');
    console.log('\nNext steps:');
    console.log('1. Monitor Railway logs for WETH balance errors (should be reduced)');
    console.log('2. Watch for incoming CoW Protocol auctions');
    console.log('3. Check solver performance in shadow competition');

  } catch (error: any) {
    console.error(`\n❌ Monitoring failed: ${error.message}`);
    process.exit(1);
  }
}

// Run monitoring
monitorSolver()
  .then(() => process.exit(0))
  .catch(error => {
    console.error('❌ Monitor failed:', error);
    process.exit(1);
  });
