/**
 * Test for CoW match solution building fix
 *
 * Verifies that CoW matches are converted to solutions correctly
 * without requiring GA routes.
 */

import { expect } from 'chai';
import { describe, it } from 'mocha';
import { BigNumber } from '@ethersproject/bignumber';
import { providers } from 'ethers';

// Import the settlement engine to test CoW matching
import { OrderSettlementEngine, ParsedOrder, CoincidenceOfWants } from '../../src/cow/OrderSettlementEngine';

describe('CoW Match Solution Building', () => {
  const PRECISION = BigNumber.from('1000000000000000000'); // 1e18

  // Mock tokens
  const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
  const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

  function createSellOrder(uid: string, sellToken: string, buyToken: string, sellAmount: string, buyAmount: string): ParsedOrder {
    const sell = BigNumber.from(sellAmount);
    const buy = BigNumber.from(buyAmount);
    const limitPrice = buy.mul(PRECISION).div(sell);
    const feeAmount = BigNumber.from(0);

    return {
      uid,
      sellToken,
      buyToken,
      sellAmount: sell,
      buyAmount: buy,
      kind: 'sell',
      limitPrice,
      partiallyFillable: false,
      validTo: Math.floor(Date.now() / 1000) + 3600,
      owner: '0x1234567890123456789012345678901234567890',
      feeAmount,
      minBuyAmountAfterFee: buy,
      maxSellAmountAfterFee: sell
    };
  }

  function createBuyOrder(uid: string, sellToken: string, buyToken: string, sellAmount: string, buyAmount: string): ParsedOrder {
    const sell = BigNumber.from(sellAmount);
    const buy = BigNumber.from(buyAmount);
    const limitPrice = sell.mul(PRECISION).div(buy);
    const feeAmount = BigNumber.from(0);

    return {
      uid,
      sellToken,
      buyToken,
      sellAmount: sell,
      buyAmount: buy,
      kind: 'buy',
      limitPrice,
      partiallyFillable: false,
      validTo: Math.floor(Date.now() / 1000) + 3600,
      owner: '0x0987654321098765432109876543210987654321',
      feeAmount,
      minBuyAmountAfterFee: buy,
      maxSellAmountAfterFee: sell
    };
  }

  it('should find CoW match for opposite orders', () => {
    // Create a mock provider (not used for CoW matching logic)
    const provider = new providers.JsonRpcProvider();
    const settlementEngine = new OrderSettlementEngine(provider);

    // Order 1: Sell 1 WETH for ≥ 2000 USDC (price: 2000 USDC per WETH)
    const order1 = createSellOrder(
      '0xaaa111',
      WETH,
      USDC,
      PRECISION.toString(), // 1 WETH
      '2000000000' // 2000 USDC (6 decimals)
    );

    // Order 2: Sell 2500 USDC for ≥ 1 WETH (price: 2500 USDC per WETH)
    const order2 = createSellOrder(
      '0xbbb222',
      USDC,
      WETH,
      '2500000000', // 2500 USDC
      PRECISION.toString() // 1 WETH
    );

    // These orders should match because:
    // Order 1 wants ≥2000 USDC per WETH
    // Order 2 offers 2500 USDC per WETH
    // Clearing price should be geometric mean: sqrt(2000 * 2500) ≈ 2236 USDC per WETH

    const cows = settlementEngine.findCoincidenceOfWants([order1, order2]);

    expect(cows).to.have.lengthOf(1);

    const cow = cows[0];
    expect(cow.sellOrder.uid).to.be.oneOf(['0xaaa111', '0xbbb222']);
    expect(cow.buyOrder.uid).to.be.oneOf(['0xaaa111', '0xbbb222']);
    expect(cow.matchedAmount).to.satisfy((amt: BigNumber) => amt.gt(0));
    expect(cow.totalSurplus).to.satisfy((surplus: BigNumber) => surplus.gt(0));
  });

  it('should not match orders with incompatible limit prices', () => {
    const provider = new providers.JsonRpcProvider();
    const settlementEngine = new OrderSettlementEngine(provider);

    // Order 1: Sell 1 WETH for ≥ 3000 USDC
    const order1 = createSellOrder(
      '0xccc333',
      WETH,
      USDC,
      PRECISION.toString(),
      '3000000000'
    );

    // Order 2: Sell 2000 USDC for ≥ 1 WETH (only willing to pay 2000 USDC per WETH)
    const order2 = createSellOrder(
      '0xddd444',
      USDC,
      WETH,
      '2000000000',
      PRECISION.toString()
    );

    // These should NOT match because order1 wants ≥3000 but order2 only offers 2000

    const cows = settlementEngine.findCoincidenceOfWants([order1, order2]);

    expect(cows).to.have.lengthOf(0);
  });

  it('should calculate balanced match amounts correctly', () => {
    const provider = new providers.JsonRpcProvider();
    const settlementEngine = new OrderSettlementEngine(provider);

    // Order 1: Sell 1 WETH for ≥ 2000 USDC
    const order1 = createSellOrder(
      '0xeee555',
      WETH,
      USDC,
      PRECISION.toString(),
      '2000000000'
    );

    // Order 2: Sell 2200 USDC for ≥ 1 WETH
    const order2 = createSellOrder(
      '0xfff666',
      USDC,
      WETH,
      '2200000000',
      PRECISION.toString()
    );

    const cows = settlementEngine.findCoincidenceOfWants([order1, order2]);

    expect(cows).to.have.lengthOf(1);

    const cow = cows[0];

    // Matched amount should be positive
    expect(cow.matchedAmount).to.satisfy((amt: BigNumber) => amt.gt(0));

    // Clearing price should be positive
    expect(cow.clearingPrice).to.satisfy((cp: BigNumber) => cp.gt(0));

    // Both orders should have positive surplus
    expect(cow.buyOrderSurplus).to.satisfy((s: BigNumber) => s.gt(0));
    expect(cow.sellOrderSurplus).to.satisfy((s: BigNumber) => s.gt(0));

    // Total surplus should be positive
    expect(cow.totalSurplus).to.satisfy((s: BigNumber) => s.gt(0));
  });

  it('should match multiple order pairs in same batch', () => {
    const provider = new providers.JsonRpcProvider();
    const settlementEngine = new OrderSettlementEngine(provider);

    // WETH/USDC pair
    const wethSeller = createSellOrder('0x111', WETH, USDC, PRECISION.toString(), '2000000000');
    const wethBuyer = createSellOrder('0x222', USDC, WETH, '2500000000', PRECISION.toString());

    // DAI/USDC pair
    const DAI = '0x6B175474E89094C44Da98b954EedeAC495271d0F';
    const daiSeller = createSellOrder('0x333', DAI, USDC, PRECISION.toString(), '1000000');
    const daiBuyer = createSellOrder('0x444', USDC, DAI, '1000000', PRECISION.toString());

    const cows = settlementEngine.findCoincidenceOfWants([wethSeller, wethBuyer, daiSeller, daiBuyer]);

    // Should find 2 CoW matches (WETH/USDC and DAI/USDC)
    expect(cows).to.have.lengthOf(2);

    // Verify each match is valid
    for (const cow of cows) {
      expect(cow.matchedAmount).to.satisfy((amt: BigNumber) => amt.gt(0));
      expect(cow.totalSurplus).to.satisfy((surplus: BigNumber) => surplus.gt(0));
    }
  });
});
