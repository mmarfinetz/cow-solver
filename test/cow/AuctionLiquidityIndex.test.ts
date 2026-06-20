import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import { CoWAuction } from '../../src/cow/types';
import {
  buildLiquidityIndex,
  getLiquidityForPair,
} from '../../src/cow/utils/AuctionLiquidityIndex';

describe('AuctionLiquidityIndex', () => {
  let auction: CoWAuction;

  before(() => {
    const fixturePath = path.join(__dirname, '..', '..', 'test-auction.json');
    const raw = fs.readFileSync(fixturePath, 'utf8');
    auction = JSON.parse(raw);
  });

  it('builds a tokenA -> tokenB -> [indices] index from auction.liquidity', () => {
    const index = buildLiquidityIndex(auction);

    // Sanity check: index should not be empty for the fixture
    expect(Object.keys(index).length).to.be.greaterThan(0);

    const sellToken = auction.orders[0].sellToken;
    const buyToken = auction.orders[0].buyToken;

    const indices = getLiquidityForPair(index, sellToken, buyToken);
    expect(indices).to.be.an('array');
    expect(indices.length).to.equal(1);
    expect(indices[0]).to.equal(0); // Only one pool in test-auction.json

    const pool = auction.liquidity[indices[0]];
    expect(pool.tokens).to.include(sellToken);
    expect(pool.tokens).to.include(buyToken);
  });

  it('indexes both directions for a pair (sell->buy and buy->sell)', () => {
    const index = buildLiquidityIndex(auction);

    const sellToken = auction.orders[0].sellToken;
    const buyToken = auction.orders[0].buyToken;

    const forward = getLiquidityForPair(index, sellToken, buyToken);
    const reverse = getLiquidityForPair(index, buyToken, sellToken);

    expect(forward.length).to.be.greaterThan(0);
    expect(reverse.length).to.be.greaterThan(0);
  });

  it('returns empty array when no liquidity exists for a pair', () => {
    const modifiedAuction: CoWAuction = {
      ...auction,
      liquidity: [],
    };

    const index = buildLiquidityIndex(modifiedAuction);
    const indices = getLiquidityForPair(
      index,
      auction.orders[0].sellToken,
      auction.orders[0].buyToken
    );

    expect(indices).to.be.an('array').that.is.empty;
  });
}
);

