import { expect } from 'chai';
import { normalizeAuctionLiquidity } from '../../src/cow/utils/ApiLiquidityNormalizer';

describe('ApiLiquidityNormalizer V3 Support', () => {
  it('should normalize V2 constantProduct pools from CoW API format', () => {
    const v2Pool = {
      id: 'pool-1',
      address: '0x1234567890123456789012345678901234567890',
      gasEstimate: '150000',
      kind: 'constantProduct',
      tokens: {
        '0xTokenA': { balance: '1000000000000000000000' },
        '0xTokenB': { balance: '2000000000000000000000' }
      },
      fee: '0.003',
      router: '0x1234567890123456789012345678901234567890'
    };

    const normalized = normalizeAuctionLiquidity([v2Pool]);

    expect(normalized).to.have.lengthOf(1);
    expect(normalized[0].kind).to.equal('ConstantProduct');
    expect(normalized[0].tokens).to.have.lengthOf(2);
    expect(normalized[0].reserves).to.have.lengthOf(2);
    expect(normalized[0].auctionLiquidityIndex).to.equal(0);
  });

  it('should normalize V3 concentratedLiquidity pools with balance fallback', () => {
    const v3Pool = {
      id: 'pool-2',
      address: '0x2345678901234567890123456789012345678901',
      gasEstimate: '200000',
      kind: 'concentratedLiquidity',
      tokens: {
        '0xTokenC': { balance: '500000000000000000000' },
        '0xTokenD': { balance: '1500000000000000000000' }
      },
      sqrtPrice: '79228162514264337593543950336',
      liquidity: '1000000000000000000',
      tick: 0,
      fee: '0.003',
      router: '0x2345678901234567890123456789012345678901'
    };

    const normalized = normalizeAuctionLiquidity([v3Pool]);

    expect(normalized).to.have.lengthOf(1);
    expect(normalized[0].kind).to.equal('ConcentratedLiquidity');
    expect(normalized[0].tokens).to.have.lengthOf(2);
    expect(normalized[0].reserves).to.have.lengthOf(2);
    // Should have computed reserves (non-zero)
    expect(BigInt(normalized[0].reserves[0]) > 0n).to.be.true;
    expect(BigInt(normalized[0].reserves[1]) > 0n).to.be.true;
    // Should preserve V3 fields
    expect(normalized[0].sqrtPriceX96).to.exist;
    expect(normalized[0].liquidity).to.exist;
    expect(normalized[0].auctionLiquidityIndex).to.equal(0);
  });

  it('should normalize V3 pools with token0/token1 format', () => {
    const v3Pool = {
      id: 'pool-3',
      address: '0x3456789012345678901234567890123456789012',
      gasEstimate: '200000',
      kind: 'concentratedLiquidity',
      token0: '0xTokenE',
      token1: '0xTokenF',
      sqrtPriceX96: '79228162514264337593543950336',
      liquidity: '5000000000000000000',
      tick: 100,
      fee: '0.003'
    };

    const normalized = normalizeAuctionLiquidity([v3Pool]);

    expect(normalized).to.have.lengthOf(1);
    expect(normalized[0].kind).to.equal('ConcentratedLiquidity');
    // Tokens are now normalized to lowercase for consistent graph lookups
    expect(normalized[0].tokens).to.include('0xtokene');
    expect(normalized[0].tokens).to.include('0xtokenf');
    expect(normalized[0].reserves).to.have.lengthOf(2);
  });

  it('should handle mixed pool types', () => {
    const pools = [
      {
        id: 'pool-v2',
        kind: 'constantProduct',
        tokens: {
          '0xA': { balance: '1000' },
          '0xB': { balance: '2000' }
        },
        router: '0xRouter',
        gasEstimate: '100000'
      },
      {
        id: 'pool-v3',
        kind: 'concentratedLiquidity',
        token0: '0xC',
        token1: '0xD',
        sqrtPriceX96: '79228162514264337593543950336',
        liquidity: '1000000000000000000',
        gasEstimate: '150000'
      },
      {
        id: 'pool-stable',
        kind: 'stable',
        tokens: {
          '0xE': { balance: '3000' },
          '0xF': { balance: '4000' }
        },
        router: '0xRouter2',
        gasEstimate: '120000',
        amplificationParameter: '100'
      }
    ];

    const normalized = normalizeAuctionLiquidity(pools);

    expect(normalized).to.have.lengthOf(3);
    expect(normalized[0].kind).to.equal('ConstantProduct');
    expect(normalized[1].kind).to.equal('ConcentratedLiquidity');
    expect(normalized[2].kind).to.equal('Stable');
  });

  it('should skip limit orders', () => {
    const pools = [
      {
        id: 'pool-1',
        kind: 'constantProduct',
        tokens: { '0xA': { balance: '1000' }, '0xB': { balance: '2000' } },
        router: '0xR',
        gasEstimate: '100000'
      },
      {
        id: 'limit-1',
        kind: 'limitOrder',
        tokens: ['0xC', '0xD'],
        gasEstimate: '50000'
      }
    ];

    const normalized = normalizeAuctionLiquidity(pools);

    expect(normalized).to.have.lengthOf(1);
    expect(normalized[0].kind).to.equal('ConstantProduct');
  });

  it('should preserve auctionLiquidityIndex for all pool types', () => {
    const pools = [
      { kind: 'constantProduct', tokens: { '0xA': { balance: '1' }, '0xB': { balance: '2' } }, router: '0xR', gasEstimate: '1' },
      { kind: 'limitOrder', tokens: ['0xC'], gasEstimate: '1' }, // Will be dropped
      { kind: 'concentratedLiquidity', token0: '0xD', token1: '0xE', sqrtPriceX96: '79228162514264337593543950336', liquidity: '1000', gasEstimate: '1' },
    ];

    const normalized = normalizeAuctionLiquidity(pools);

    expect(normalized).to.have.lengthOf(2);
    expect(normalized[0].auctionLiquidityIndex).to.equal(0); // First pool kept its index
    expect(normalized[1].auctionLiquidityIndex).to.equal(2); // Third pool (index 2) kept its index
  });
});
