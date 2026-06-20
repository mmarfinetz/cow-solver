import { expect } from 'chai';
import { createTenderlyProvider } from '../../src/fork/TenderlyProvider';
import { TenderlyPoolExtractor } from '../../src/fork/TenderlyPoolExtractor';

describe('Tenderly Pool Extraction', function () {
  this.timeout(120000); // 2 minute timeout for extraction

  let tenderly: ReturnType<typeof createTenderlyProvider>;
  let extractor: TenderlyPoolExtractor;
  let forkId: string;

  before(async function () {
    // Skip if no Tenderly credentials
    if (!process.env.TENDERLY_API_KEY || !process.env.TENDERLY_USER || !process.env.TENDERLY_PROJECT) {
      console.log('⚠️  Skipping Tenderly pool extraction tests - missing credentials');
      this.skip();
    }

    // Create fork
    tenderly = createTenderlyProvider({
      network: 'mainnet',
      blockNumber: 19100000,
    });

    forkId = await tenderly.createFork(19100000, 'pool-extraction-test');
    extractor = new TenderlyPoolExtractor(tenderly);
  });

  after(async function () {
    if (forkId) {
      await tenderly.deleteFork(forkId);
    }
  });

  describe('Single Block Extraction', () => {
    it('should extract pools from a single block', async () => {
      const result = await extractor.extractPoolsAtBlock(19100000);

      expect(result).to.exist;
      expect(result.blockNumber).to.equal(19100000);
      expect(result.pools).to.be.an('array');
      expect(result.pools.length).to.be.greaterThan(0);
    });

    it('should extract pools with correct structure', async () => {
      const result = await extractor.extractPoolsAtBlock(19100000);
      const pool = result.pools[0];

      expect(pool).to.have.property('marketAddress');
      expect(pool).to.have.property('protocol');
      expect(pool).to.have.property('tokens');
      expect(pool).to.have.property('feeBps');
      expect(pool).to.have.property('blockNumber');

      expect(pool.tokens).to.be.an('array');
      expect(pool.tokens.length).to.be.at.least(2);
      expect(pool.feeBps).to.be.a('number');
    });

    it('should extract Uniswap V2 pools', async () => {
      const result = await extractor.extractPoolsAtBlock(19100000);
      const uniV2Pools = result.pools.filter(p => p.protocol === 'UniswapV2');

      expect(uniV2Pools.length).to.be.greaterThan(0);

      const pool = uniV2Pools[0];
      expect(pool.reserves).to.exist;
      expect(pool.tokens.length).to.equal(2);
      expect(pool.feeBps).to.equal(30);
    });

    it('should extract Uniswap V3 pools', async () => {
      const result = await extractor.extractPoolsAtBlock(19100000);
      const uniV3Pools = result.pools.filter(p => p.protocol === 'UniswapV3');

      expect(uniV3Pools.length).to.be.greaterThan(0);

      const pool = uniV3Pools[0];
      expect(pool.sqrtPriceX96).to.exist;
      expect(pool.liquidity).to.exist;
      expect(pool.tokens.length).to.equal(2);
    });

    it('should extract Sushiswap pools', async () => {
      const result = await extractor.extractPoolsAtBlock(19100000);
      const sushiPools = result.pools.filter(p => p.protocol === 'Sushiswap');

      expect(sushiPools.length).to.be.greaterThan(0);

      const pool = sushiPools[0];
      expect(pool.reserves).to.exist;
      expect(pool.tokens.length).to.equal(2);
    });

    it('should include gas price and base fee', async () => {
      const result = await extractor.extractPoolsAtBlock(19100000);

      expect(result.gasPrice).to.exist;
      expect(result.baseFee).to.exist;
      expect(result.gasPrice).to.be.a('string');
      expect(result.baseFee).to.be.a('string');
    });

    it('should complete extraction in reasonable time', async () => {
      const start = Date.now();
      await extractor.extractPoolsAtBlock(19100000);
      const duration = Date.now() - start;

      // Should complete within 30 seconds
      expect(duration).to.be.lessThan(30000);
    });
  });

  describe('Multi-Block Extraction', () => {
    it('should extract pools from multiple blocks', async () => {
      const blockNumbers = [19100000, 19100100];
      const results = await extractor.extractMultipleBlocks(blockNumbers);

      expect(results).to.be.an('array');
      expect(results.length).to.equal(2);

      expect(results[0].blockNumber).to.equal(19100000);
      expect(results[1].blockNumber).to.equal(19100100);

      expect(results[0].pools.length).to.be.greaterThan(0);
      expect(results[1].pools.length).to.be.greaterThan(0);
    });

    it('should handle extraction errors gracefully', async () => {
      // Block 1 doesn't exist, should handle gracefully
      const results = await extractor.extractMultipleBlocks([19100000, 1]);

      expect(results).to.be.an('array');
      // Should still have the successful extraction
      expect(results.length).to.be.greaterThan(0);
    });
  });

  describe('Pool Data Validation', () => {
    let result: any;

    before(async () => {
      result = await extractor.extractPoolsAtBlock(19100000);
    });

    it('should have valid token addresses', () => {
      for (const pool of result.pools) {
        for (const token of pool.tokens) {
          expect(token).to.match(/^0x[a-fA-F0-9]{40}$/);
        }
      }
    });

    it('should have valid market addresses', () => {
      for (const pool of result.pools) {
        expect(pool.marketAddress).to.match(/^0x[a-fA-F0-9]{40}$/);
      }
    });

    it('should have positive reserves for V2 pools', () => {
      const v2Pools = result.pools.filter((p: any) => p.protocol === 'UniswapV2' || p.protocol === 'Sushiswap');

      for (const pool of v2Pools) {
        expect(pool.reserves).to.exist;

        for (const token of pool.tokens) {
          expect(pool.reserves[token]).to.exist;
          expect(BigInt(pool.reserves[token])).to.be.greaterThan(0n);
        }
      }
    });

    it('should have positive liquidity for V3 pools', () => {
      const v3Pools = result.pools.filter((p: any) => p.protocol === 'UniswapV3');

      for (const pool of v3Pools) {
        expect(pool.liquidity).to.exist;
        expect(BigInt(pool.liquidity)).to.be.greaterThan(0n);
      }
    });
  });

  describe('Caching', () => {
    it('should cache extracted pools', async () => {
      // First extraction
      const start1 = Date.now();
      await extractor.extractPoolsAtBlock(19100200);
      const duration1 = Date.now() - start1;

      // Second extraction (should use cache)
      const start2 = Date.now();
      await extractor.extractPoolsAtBlock(19100200);
      const duration2 = Date.now() - start2;

      // Cached version should be much faster
      expect(duration2).to.be.lessThan(duration1 * 0.1);
    });

    it('should report cache size', () => {
      const cacheSize = extractor.getCacheSize();
      expect(cacheSize).to.be.greaterThan(0);
    });

    it('should clear cache', () => {
      extractor.clearCache();
      const cacheSize = extractor.getCacheSize();
      expect(cacheSize).to.equal(0);
    });
  });

  describe('Protocol Coverage', () => {
    let result: any;

    before(async () => {
      result = await extractor.extractPoolsAtBlock(19100000);
    });

    it('should extract multiple protocols', () => {
      const protocols = new Set(result.pools.map((p: any) => p.protocol));

      expect(protocols.size).to.be.at.least(3);
      expect(protocols.has('UniswapV2')).to.be.true;
      expect(protocols.has('UniswapV3')).to.be.true;
    });

    it('should extract sufficient pools for testing', () => {
      // Need at least 10 pools for meaningful arbitrage testing
      expect(result.pools.length).to.be.at.least(10);
    });

    it('should have diverse token pairs', () => {
      const tokens = new Set();
      for (const pool of result.pools) {
        for (const token of pool.tokens) {
          tokens.add(token);
        }
      }

      // Should have at least 5 unique tokens
      expect(tokens.size).to.be.at.least(5);
    });
  });
});
