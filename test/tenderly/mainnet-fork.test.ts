import { expect } from 'chai';
import { createTenderlyProvider } from '../../src/fork/TenderlyProvider';
import { ethers } from 'ethers';

describe('Tenderly Fork Integration', function () {
  this.timeout(60000); // 60 second timeout for API calls

  let tenderly: ReturnType<typeof createTenderlyProvider>;
  let forkId: string;

  before(function () {
    // Skip if no Tenderly credentials
    if (!process.env.TENDERLY_API_KEY || !process.env.TENDERLY_USER || !process.env.TENDERLY_PROJECT) {
      console.log('⚠️  Skipping Tenderly tests - missing credentials');
      this.skip();
    }
  });

  describe('Fork Creation', () => {
    it('should create a new Tenderly fork', async () => {
      tenderly = createTenderlyProvider({
        network: 'mainnet',
        blockNumber: 19100000,
      });

      forkId = await tenderly.createFork(19100000, 'test-fork');

      expect(forkId).to.be.a('string');
      expect(forkId).to.have.lengthOf.at.least(8);
    });

    it('should provide a valid RPC URL', () => {
      const rpcUrl = tenderly.getForkRpcUrl(forkId);

      expect(rpcUrl).to.include('https://rpc.tenderly.co/fork/');
      expect(rpcUrl).to.include(forkId);
    });

    it('should return a working provider', async () => {
      const provider = await tenderly.getProvider(forkId);

      expect(provider).to.be.instanceOf(ethers.providers.JsonRpcProvider);

      const network = await provider.getNetwork();
      expect(network.chainId).to.equal(1);
    });
  });

  describe('Fork State Management', () => {
    it('should read block data from the fork', async () => {
      const provider = await tenderly.getProvider(forkId);
      const block = await provider.getBlock(19100000);

      expect(block).to.exist;
      expect(block.number).to.equal(19100000);
      expect(block.timestamp).to.be.a('number');
    });

    it('should read ETH balance', async () => {
      const provider = await tenderly.getProvider(forkId);

      // Vitalik's address as test
      const vitalikAddress = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
      const balance = await provider.getBalance(vitalikAddress);

      expect(balance).to.be.instanceOf(ethers.BigNumber);
      expect(balance.gt(0)).to.be.true;
    });

    it('should read smart contract state', async () => {
      const provider = await tenderly.getProvider(forkId);

      // WETH contract
      const wethAddress = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
      const wethAbi = ['function totalSupply() view returns (uint256)'];
      const weth = new ethers.Contract(wethAddress, wethAbi, provider);

      const totalSupply = await weth.totalSupply();

      expect(totalSupply).to.be.instanceOf(ethers.BigNumber);
      expect(totalSupply.gt(0)).to.be.true;
    });
  });

  describe('Snapshot Management', () => {
    let snapshotId: string;

    it('should create a snapshot', async () => {
      snapshotId = await tenderly.createSnapshot('test-snapshot');

      expect(snapshotId).to.be.a('string');
      expect(snapshotId).to.have.lengthOf.at.least(8);
    });

    it('should restore to a snapshot', async () => {
      // This test validates the snapshot restore API works
      // Actual state restoration is harder to test without making state changes
      await expect(tenderly.restoreSnapshot(snapshotId)).to.not.be.rejected;
    });
  });

  describe('Transaction Simulation', () => {
    it('should simulate a simple ETH transfer', async () => {
      const provider = await tenderly.getProvider(forkId);

      const fromAddress = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'; // Vitalik
      const toAddress = '0x0000000000000000000000000000000000000001';

      const simulation = await tenderly.simulateTransaction({
        network_id: '1',
        block_number: 19100000,
        from: fromAddress,
        to: toAddress,
        input: '0x',
        value: ethers.utils.parseEther('0.1').toString(),
      });

      expect(simulation).to.exist;
      expect(simulation.transaction).to.exist;
    });

    it('should simulate a contract call', async () => {
      const provider = await tenderly.getProvider(forkId);

      // Simulate WETH deposit
      const wethAddress = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
      const wethInterface = new ethers.utils.Interface(['function deposit() payable']);
      const data = wethInterface.encodeFunctionData('deposit');

      const simulation = await tenderly.simulateTransaction({
        network_id: '1',
        block_number: 19100000,
        from: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
        to: wethAddress,
        input: data,
        value: ethers.utils.parseEther('1').toString(),
      });

      expect(simulation).to.exist;
      expect(simulation.transaction).to.exist;
    });
  });

  describe('Fork Information', () => {
    it('should get fork info', async () => {
      const info = await tenderly.getForkInfo(forkId);

      expect(info).to.exist;
      expect(info.simulation_fork).to.exist;
      expect(info.simulation_fork.id).to.equal(forkId);
    });

    it('should list all forks', async () => {
      const forks = await tenderly.listForks();

      expect(forks).to.be.an('array');
      expect(forks.length).to.be.at.least(1);

      const ourFork = forks.find((f: any) => f.id === forkId);
      expect(ourFork).to.exist;
    });
  });

  describe('Fork Cleanup', () => {
    it('should delete the fork', async () => {
      await tenderly.deleteFork(forkId);

      // Verify it's deleted by checking current fork ID is null
      expect(tenderly.getCurrentForkId()).to.be.null;
    });
  });

  describe('Caching', () => {
    it('should cache forks by block number', async () => {
      const tenderly2 = createTenderlyProvider({ network: 'mainnet' });

      const forkId1 = await tenderly2.createFork(19100100, 'cache-test-1');
      const forkId2 = await tenderly2.createFork(19100100, 'cache-test-2');

      // Second call should return cached fork
      expect(forkId2).to.equal(forkId1);

      await tenderly2.deleteFork(forkId1);
    });
  });
});
