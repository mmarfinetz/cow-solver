#!/usr/bin/env ts-node
/**
 * Setup Tenderly fork for mainnet validation
 *
 * Usage:
 *   npx ts-node scripts/tenderly/setup-fork.ts [blockNumber]
 *   npx ts-node scripts/tenderly/setup-fork.ts 19100000
 */

import { createTenderlyProvider } from '../../src/fork/TenderlyProvider';
import { logInfo, logError } from '../../src/utils/logger';

interface SetupOptions {
  blockNumber?: number;
  description?: string;
  createSnapshot?: boolean;
}

async function setupTenderlyFork(options: SetupOptions = {}): Promise<string> {
  try {
    logInfo('Setting up Tenderly fork', options);

    // Create Tenderly provider
    const tenderly = createTenderlyProvider({
      network: 'mainnet',
      blockNumber: options.blockNumber,
    });

    // Create fork
    const forkId = await tenderly.createFork(
      options.blockNumber,
      options.description || `mainnet-fork-${options.blockNumber || 'latest'}`
    );

    // Get provider and verify
    const provider = await tenderly.getProvider(forkId);
    const network = await provider.getNetwork();
    const currentBlock = await provider.getBlockNumber();

    logInfo('Tenderly fork ready', {
      forkId,
      chainId: network.chainId,
      blockNumber: currentBlock,
      rpcUrl: tenderly.getForkRpcUrl(forkId),
    });

    // Create initial snapshot if requested
    if (options.createSnapshot) {
      const snapshotId = await tenderly.createSnapshot('initial-state');
      logInfo('Initial snapshot created', { snapshotId });
    }

    // Output fork details
    console.log('\n' + '='.repeat(60));
    console.log('TENDERLY FORK CREATED');
    console.log('='.repeat(60));
    console.log(`Fork ID:      ${forkId}`);
    console.log(`Chain ID:     ${network.chainId}`);
    console.log(`Block Number: ${currentBlock}`);
    console.log(`RPC URL:      ${tenderly.getForkRpcUrl(forkId)}`);
    console.log(`Dashboard:    https://dashboard.tenderly.co/fork/${forkId}`);
    console.log('='.repeat(60));
    console.log('\nTo use this fork, set in your .env:');
    console.log(`TENDERLY_FORK_ID=${forkId}`);
    console.log(`FORK_RPC_URL=${tenderly.getForkRpcUrl(forkId)}`);
    console.log('='.repeat(60) + '\n');

    return forkId;
  } catch (error: any) {
    logError('Failed to setup Tenderly fork', error);
    throw error;
  }
}

/**
 * Main execution
 */
async function main() {
  const blockNumber = process.argv[2] ? parseInt(process.argv[2], 10) : undefined;
  const description = process.argv[3];

  if (blockNumber && isNaN(blockNumber)) {
    console.error('Error: Block number must be a valid integer');
    process.exit(1);
  }

  const forkId = await setupTenderlyFork({
    blockNumber,
    description,
    createSnapshot: true,
  });

  console.log('\n✅ Fork setup complete!');
  console.log(`\nNext steps:`);
  console.log(`  1. Extract pools: npx ts-node scripts/tenderly/extract-pools.ts ${forkId}`);
  console.log(`  2. Run validation: npx ts-node scripts/tenderly/validate-mainnet.ts ${forkId}`);
  console.log(`  3. View results: npx ts-node scripts/tenderly/analyze-profits.ts\n`);

  return forkId;
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('\n❌ Setup failed:', error.message);
      process.exit(1);
    });
}

export { setupTenderlyFork };
