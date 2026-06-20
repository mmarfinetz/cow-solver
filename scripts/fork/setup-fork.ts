#!/usr/bin/env ts-node
import { ethers } from "hardhat";
import { providers } from 'ethers';

/**
 * Helper script to setup and manage Hardhat mainnet fork for testing
 */

export interface ForkConfig {
  blockNumber: number;
  description?: string;
}

/**
 * Setup mainnet fork at specific block
 */
export async function setupFork(config: ForkConfig): Promise<providers.JsonRpcProvider> {
  const provider = ethers.provider;

  console.log(`Forking mainnet at block ${config.blockNumber}...`);
  if (config.description) {
    console.log(`Description: ${config.description}`);
  }

  // Reset to specific block
  await provider.send('hardhat_reset', [
    {
      forking: {
        jsonRpcUrl: process.env.ETHEREUM_RPC_URL || process.env.ETH_MAINNET_URL,
        blockNumber: config.blockNumber,
      },
    },
  ]);

  // Verify fork
  const currentBlock = await provider.getBlockNumber();
  console.log(`✓ Forked to block ${currentBlock}`);

  return provider;
}

/**
 * Get block timestamp for reference
 */
export async function getBlockInfo(blockNumber: number) {
  const { providers: ethersProviders } = await import('ethers');
  const provider = new ethersProviders.JsonRpcProvider(
    process.env.ETHEREUM_RPC_URL || process.env.ETH_MAINNET_URL
  );

  const block = await provider.getBlock(blockNumber);

  return {
    number: block.number,
    timestamp: block.timestamp,
    date: new Date(block.timestamp * 1000).toISOString(),
    gasLimit: block.gasLimit.toString(),
    gasUsed: block.gasUsed.toString(),
    baseFeePerGas: block.baseFeePerGas?.toString() || 'N/A',
  };
}

/**
 * Main CLI
 */
async function main() {
  const blockNumber = parseInt(process.argv[2] || '19000000', 10);

  console.log('\n=== Mainnet Fork Setup ===\n');

  // Get block info
  console.log('Fetching block info from mainnet...');
  const blockInfo = await getBlockInfo(blockNumber);

  console.log('\nBlock Information:');
  console.log(`  Number: ${blockInfo.number}`);
  console.log(`  Date: ${blockInfo.date}`);
  console.log(`  Base Fee: ${blockInfo.baseFeePerGas} wei`);
  console.log(`  Gas Used: ${parseInt(blockInfo.gasUsed).toLocaleString()} / ${parseInt(blockInfo.gasLimit).toLocaleString()}\n`);

  // Setup fork
  await setupFork({
    blockNumber,
    description: `Historical block for arbitrage testing`,
  });

  console.log('\n✓ Fork ready for testing');
  console.log('\nYou can now run:');
  console.log('  npx hardhat console --network hardhat');
  console.log('  npx ts-node scripts/fork/extract-pools.ts');
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
