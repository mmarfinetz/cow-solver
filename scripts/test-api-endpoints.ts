#!/usr/bin/env ts-node

/**
 * Test different API endpoint configurations to find the correct ones
 */

import axios from 'axios';
import { config } from 'dotenv';

config();

async function testEndpoint(
  name: string,
  url: string,
  headers: any = {},
  params: any = {}
): Promise<void> {
  try {
    const response = await axios.get(url, {
      headers,
      params,
      timeout: 5000,
      validateStatus: (status) => true // Accept any status for testing
    });

    if (response.status === 200) {
      console.log(`✅ ${name}: SUCCESS (${url})`);
      console.log(`   Response keys: ${Object.keys(response.data).slice(0, 5).join(', ')}`);
    } else {
      console.log(`⚠️  ${name}: Status ${response.status} (${url})`);
      if (response.data?.message || response.data?.error) {
        console.log(`   Message: ${response.data.message || response.data.error}`);
      }
    }
  } catch (error: any) {
    console.log(`❌ ${name}: FAILED (${url})`);
    console.log(`   Error: ${error.message}`);
  }
}

async function test1inchEndpoints() {
  console.log('\n🔧 Testing 1inch API Endpoints:\n');

  const apiKey = process.env.ONEINCH_API_KEY;
  if (!apiKey) {
    console.log('❌ Missing ONEINCH_API_KEY');
    return;
  }

  const headers = {
    'Authorization': `Bearer ${apiKey}`,
    'Accept': 'application/json'
  };

  const params = {
    src: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', // WETH
    dst: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', // USDC
    amount: '1000000000000000000' // 1 ETH
  };

  // Test different API versions and endpoints
  await testEndpoint('1inch v5.0', 'https://api.1inch.dev/swap/v5.0/1/quote', headers, params);
  await testEndpoint('1inch v5.2', 'https://api.1inch.dev/swap/v5.2/1/quote', headers, params);
  await testEndpoint('1inch v6.0', 'https://api.1inch.dev/swap/v6.0/1/quote', headers, params);

  // Try without /swap prefix
  await testEndpoint('1inch v5.2 (no swap)', 'https://api.1inch.dev/v5.2/1/quote', headers, params);
  await testEndpoint('1inch v6.0 (no swap)', 'https://api.1inch.dev/v6.0/1/quote', headers, params);

  // Try fusion API
  await testEndpoint('1inch Fusion', 'https://api.1inch.dev/fusion/v1/1/quote', headers, params);
}

async function test0xEndpoints() {
  console.log('\n🔧 Testing 0x API Endpoints:\n');

  const apiKey = process.env.ZEROX_API_KEY;
  if (!apiKey) {
    console.log('❌ Missing ZEROX_API_KEY');
    return;
  }

  const headers = {
    '0x-api-key': apiKey,
    '0x-chain-id': '1',
    'Accept': 'application/json'
  };

  const params = {
    sellToken: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', // WETH
    buyToken: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', // USDC
    sellAmount: '1000000000000000000' // 1 ETH
  };

  // Test different endpoints
  await testEndpoint('0x /swap/v1/price', 'https://api.0x.org/swap/v1/price', headers, params);
  await testEndpoint('0x /swap/v1/quote', 'https://api.0x.org/swap/v1/quote', headers, params);

  // Try v2 endpoints
  await testEndpoint('0x /swap/v2/price', 'https://api.0x.org/swap/v2/price', headers, params);
  await testEndpoint('0x /swap/v2/quote', 'https://api.0x.org/swap/v2/quote', headers, params);

  // Try tx-relay API
  await testEndpoint('0x /tx-relay/v1/price', 'https://api.0x.org/tx-relay/v1/swap/price', headers, params);

  // Try without headers to see if API key is the issue
  console.log('\n  Testing without API key:');
  await testEndpoint('0x /swap/v1/price (no key)', 'https://api.0x.org/swap/v1/price', {}, params);
}

async function testUniswapXEndpoints() {
  console.log('\n🔧 Testing UniswapX API Endpoints:\n');

  // UniswapX doesn't require API key
  const headers = {
    'Accept': 'application/json'
  };

  // Test different endpoints
  await testEndpoint('UniswapX Orders', 'https://api.uniswap.org/v2/orders', headers, {
    orderStatus: 'open',
    chainId: 1
  });

  await testEndpoint('UniswapX Quote', 'https://api.uniswap.org/v1/quote', headers, {
    tokenInAddress: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    tokenOutAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    tokenInChainId: 1,
    tokenOutChainId: 1,
    amount: '1000000000000000000',
    type: 'EXACT_INPUT'
  });
}

async function main() {
  console.log('\n🚀 API Endpoint Discovery Tool\n');
  console.log('=' .repeat(60));

  await test1inchEndpoints();
  await test0xEndpoints();
  await testUniswapXEndpoints();

  console.log('\n' + '='.repeat(60));
  console.log('\n✅ Endpoint discovery complete!\n');
  console.log('Update your aggregator implementations with the working endpoints above.\n');
}

main().catch(console.error);