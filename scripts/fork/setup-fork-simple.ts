#!/usr/bin/env ts-node
import { providers } from 'ethers';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

export interface ForkConfig {
  blockNumber: number;
  description?: string;
}

/**
 * Start Hardhat node forked at specific block
 * Returns provider connected to the fork
 */
export async function setupFork(config: ForkConfig): Promise<providers.JsonRpcProvider> {
  console.log(`Setting up Hardhat fork at block ${config.blockNumber}...`);
  if (config.description) {
    console.log(`Description: ${config.description}`);
  }

  // Kill any existing hardhat node
  try {
    await execAsync('pkill -f "hardhat node"');
    await new Promise(resolve => setTimeout(resolve, 1000));
  } catch {
    // No existing node, that's fine
  }

  // Start hardhat node in background with forking
  const forkCommand = `npx hardhat node --fork ${process.env.ETHEREUM_RPC_URL} --fork-block-number ${config.blockNumber} > /tmp/hardhat-node.log 2>&1 &`;

  console.log('Starting Hardhat node...');
  exec(forkCommand);

  // Wait for node to be ready (retry connection)
  const provider = new providers.JsonRpcProvider('http://127.0.0.1:8545');
  const maxRetries = 20;
  const retryDelay = 500; // ms

  for (let i = 0; i < maxRetries; i++) {
    try {
      const currentBlock = await provider.getBlockNumber();
      console.log(`✓ Forked to block ${currentBlock}`);
      return provider;
    } catch (error) {
      if (i === maxRetries - 1) {
        throw new Error(`Failed to connect to Hardhat fork after ${maxRetries} attempts. Check /tmp/hardhat-node.log for errors.`);
      }
      await new Promise(resolve => setTimeout(resolve, retryDelay));
    }
  }

  throw new Error('Unreachable');
}

/**
 * Get block info from mainnet
 */
export async function getBlockInfo(blockNumber: number) {
  const provider = new providers.JsonRpcProvider(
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
 * Stop Hardhat node
 */
export async function stopFork() {
  try {
    await execAsync('pkill -f "hardhat node"');
    console.log('✓ Hardhat node stopped');
  } catch {
    // Already stopped
  }
}

/**
 * Main CLI
 */
async function main() {
  const blockNumber = parseInt(process.argv[2] || '19100000', 10);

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
  const provider = await setupFork({
    blockNumber,
    description: `Historical block for arbitrage testing`,
  });

  console.log('\n✓ Fork ready for testing');
  console.log('\nHardhat node running at http://127.0.0.1:8545');
  console.log('\nPress Ctrl+C to stop');

  // Keep process alive
  await new Promise(() => {});
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
