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
import { CoWAdapter } from '../../src/cow/CoWAdapter';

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
    // Both must be filled completely, so they trade 1 WETH for 2500 USDC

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

    // Order 2: Sell 2200 USDC for ≥ 1 WETH. Neither may be filled in part, so only 2200 USDC per WETH works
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

    const wethSeller = [cow.sellOrder, cow.buyOrder].find(o => o.uid === '0xeee555')!, sells = cow.sellOrder === wethSeller;
    const [weth, usdc] = sells ? [cow.matchedAmount, cow.paidAmount] : [cow.paidAmount, cow.matchedAmount];
    expect(weth.toString()).to.equal(PRECISION.toString());
    expect(usdc.toString()).to.equal('2200000000');

    // The WETH seller gets 200 USDC above the limit, and the USDC seller exactly the limit
    expect((sells ? cow.sellOrderSurplus : cow.buyOrderSurplus).toString()).to.equal('200000000');
    expect((sells ? cow.buyOrderSurplus : cow.sellOrderSurplus).toString()).to.equal('0');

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
    const daiSeller = createSellOrder('0x333', DAI, USDC, PRECISION.toString(), '990000');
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

  describe('settling a match', () => {
    const engine = new OrderSettlementEngine(new providers.StaticJsonRpcProvider('http://127.0.0.1:1', 1));
    const adapter = new CoWAdapter(new providers.StaticJsonRpcProvider('http://127.0.0.1:1', 1)) as any;
    const [A, B] = [WETH, USDC].map(t => t.toLowerCase()), prices = new Map([[A, PRECISION], [B, PRECISION.mul(10 ** 12).div(3000)]]);
    let n = 0;
    const order = (kind: 'sell' | 'buy', sellToken: string, sell: BigNumber, buy: BigNumber, partiallyFillable = false): ParsedOrder => ({
      ...createSellOrder('0x' + (++n).toString(16).padStart(112, '0'), sellToken, sellToken === A ? B : A, sell.toString(), buy.toString()), kind, partiallyFillable
    });
    const auction = (orders: ParsedOrder[]) => ({ orders: orders.map(o => ({ ...o, sellAmount: o.sellAmount.toString(), buyAmount: o.buyAmount.toString() })) });

    /** Runs the settlement contract's arithmetic on the solution built for a match. */
    const settle = (cow: CoincidenceOfWants) => {
      const s = adapter.buildCoWSolution(cow, 0, prices), got = new Map<string, { sold: BigNumber; bought: BigNumber }>();
      for (const o of [cow.sellOrder, cow.buyOrder]) {
        const x = BigNumber.from(s.trades.find((t: any) => t.order === o.uid).executedAmount), ps = BigNumber.from(s.prices[o.sellToken]), pb = BigNumber.from(s.prices[o.buyToken]);
        const [sold, bought] = o.kind === 'sell' ? [x, x.mul(ps).add(pb).sub(1).div(pb)] : [x.mul(pb).div(ps), x];
        expect(o.sellAmount.mul(ps).gte(o.buyAmount.mul(pb)), 'limit price').to.equal(true);
        expect(x.lte(o.kind === 'sell' ? o.sellAmount : o.buyAmount), 'not overfilled').to.equal(true);
        if (!o.partiallyFillable) expect(x.toString(), 'filled completely').to.equal((o.kind === 'sell' ? o.sellAmount : o.buyAmount).toString());
        expect(o.sellAmount.mul(ps).lt(BigNumber.from(2).pow(256)), 'fits uint256').to.equal(true);
        got.set(o.uid, { sold, bought });
      }
      const x = got.get(cow.sellOrder.uid)!, y = got.get(cow.buyOrder.uid)!;
      expect([x.sold, y.sold].map(String), 'each gets what the other gives').to.deep.equal([y.bought, x.bought].map(String));
      expect(BigNumber.from(s.score).gt(0)).to.equal(true); expect(adapter.filterInvalidSolutions([s], auction([cow.sellOrder, cow.buyOrder])).length).to.equal(1);
      return { ...got.get(cow.sellOrder.uid)!, score: BigNumber.from(s.score) };
    };

    it('keeps both limits and balances exactly, for every mix of order kinds and fill rules', () => {
      let seed = 7; const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
      const seen = new Set<string>();
      for (let i = 0; i < 4000; i++) {
        const weth = 0.001 + random() * 20, kinds = [random(), random()].map(x => (x < 0.5 ? 'sell' : 'buy') as 'sell' | 'buy'), partial = [random() < 0.5, random() < 0.5];
        const limit = [2700 + random() * 400, 2900 + random() * 400], fit = random(); // some pairs trade the same WETH, some the same USDC
        const size = fit < 0.3 ? weth / 0.999 : fit < 0.6 ? weth * limit[0] / limit[1] : weth * (0.2 + random() * 3);
        const eth = (x: number) => BigNumber.from(Math.round(x * 1e9)).mul(1e9), usd = (x: number) => BigNumber.from(Math.round(x * 1e6));
        const o1 = order(kinds[0], A, eth(weth), usd(weth * limit[0]), partial[0]), o2 = order(kinds[1], B, fit >= 0.3 && fit < 0.6 ? o1.buyAmount : usd(size * limit[1]), eth(size * 0.999), partial[1]);
        const crosses = o1.buyAmount.mul(o2.buyAmount).lte(o1.sellAmount.mul(o2.sellAmount)), cows = engine.findCoincidenceOfWants([o1, o2]), atMarket = engine.findCoincidenceOfWants([o1, o2], prices);
        for (const cow of atMarket) { settle(cow); const x = Number(cow.matchedAmount) * Number(prices.get(cow.matchedToken)), y = Number(cow.paidAmount) * Number(prices.get(cow.sellOrder.buyToken)); expect(x / y, 'near the market price').to.be.within(0.99499, 1.00503); }
        if (atMarket.length > 0) expect(cows.length).to.equal(1);
        if (!crosses) { expect(cows.length).to.equal(0); continue; }
        if (partial[0] && partial[1]) expect(cows.length, 'two partly fillable orders that cross always match').to.equal(1);
        for (const cow of cows) { settle(cow); seen.add([...kinds, ...partial].join()); }
      }
      expect(seen.size).to.equal(16);
    });

    it('splits the gain when one order may be filled in part', () => {
      const [cow] = engine.findCoincidenceOfWants([order('sell', A, PRECISION, BigNumber.from(2000e6)), order('sell', B, BigNumber.from(25000e6), PRECISION.mul(10), true)]);
      settle(cow);
      const [weth, usdc] = cow.sellOrder.sellToken === A ? [cow.matchedAmount, cow.paidAmount] : [cow.paidAmount, cow.matchedAmount];
      expect(weth.toString()).to.equal(PRECISION.toString()); expect(usdc.toNumber() / 1e6).to.be.closeTo(Math.sqrt(2000 * 2500), 1e-5);
    });

    it('does not match fill-or-kill orders whose amounts cannot fit', () => {
      // 1 WETH for at least 2000 USDC, against 25000 USDC for at least 10 WETH: the prices cross but neither can be split.
      expect(engine.findCoincidenceOfWants([order('sell', A, PRECISION, BigNumber.from(2000e6)), order('sell', B, BigNumber.from(25000e6), PRECISION.mul(10))])).to.deep.equal([]);
      expect(engine.findCoincidenceOfWants([order('buy', A, PRECISION, BigNumber.from(2000e6)), order('sell', B, BigNumber.from(2500e6), PRECISION)])).to.deep.equal([]);
    });

    it('trades at the market price, and leaves out a match that would cost one side', () => {
      const wide = [order('sell', A, PRECISION, BigNumber.from(2000e6)), order('sell', B, BigNumber.from(50000e6), PRECISION.mul(10), true)], [cow] = engine.findCoincidenceOfWants(wide, prices); settle(cow);
      expect(Number(cow.paidAmount) * Number(prices.get(cow.sellOrder.buyToken)) / (Number(cow.matchedAmount) * Number(prices.get(cow.matchedToken)))).to.be.closeTo(1, 1e-6);
      // Both limits hold at 1 WETH for 50000 USDC, but the USDC seller would lose 94% against the market.
      const loose = [order('sell', A, PRECISION, BigNumber.from(2000e6)), order('sell', B, BigNumber.from(50000e6), PRECISION.div(1000))];
      expect(engine.findCoincidenceOfWants(loose).length).to.equal(1); expect(engine.findCoincidenceOfWants(loose, prices)).to.deep.equal([]);
      expect(engine.findCoincidenceOfWants(wide, new Map([[A, PRECISION]])), 'no price for one token').to.deep.equal([]);
    });

    it('offers a match only if neither order gains more alone, and uses each order once', () => {
      const [seller, buyer, smaller] = [order('sell', A, PRECISION, BigNumber.from(2900e6), true), order('sell', B, BigNumber.from(6000e6), PRECISION.mul(19).div(10), true), order('sell', A, PRECISION.div(2), BigNumber.from(1400e6), true)];
      const cows = engine.findCoincidenceOfWants([seller, buyer, smaller], prices); expect(cows.length).to.equal(2);
      const alone = (o: ParsedOrder, score: BigNumber) => [{ id: 0, prices: {}, trades: [{ kind: 'fulfillment', order: o.uid, executedAmount: '1' }], interactions: [], score: score.toString() }];
      const offer = (single: any[]) => adapter.buildCoWSolutions(cows, single, 5, prices).map((s: any) => s.trades.map((t: any) => t.order).sort());
      const first = cows.find(c => [c.sellOrder, c.buyOrder].includes(seller))!, second = cows.find(c => c !== first)!, uids = (c: CoincidenceOfWants) => [c.sellOrder.uid, c.buyOrder.uid].sort();
      const gain = (c: CoincidenceOfWants) => (c.sellOrder === seller ? c.sellOrderSurplus : c.buyOrderSurplus).mul(prices.get(B)!).div(PRECISION);
      expect(offer([])).to.deep.equal([uids(first)]); expect(offer(alone(seller, gain(first)))).to.deep.equal([uids(first)]);
      expect(offer(alone(seller, gain(first).add(1)))).to.deep.equal([uids(second)]); expect(offer(alone(buyer, PRECISION))).to.deep.equal([]);
    });

    it('answers an auction with a buy order and a sell order that fill each other', async function () {
      this.timeout(30000);
      const os = [order('buy', A, PRECISION.mul(102).div(100), BigNumber.from(3000e6)), order('sell', B, BigNumber.from(9000e6), PRECISION.mul(295).div(100), true)];
      const raw = (o: ParsedOrder) => ({ uid: o.uid, sellToken: o.sellToken, buyToken: o.buyToken, sellAmount: o.sellAmount.toString(), buyAmount: o.buyAmount.toString(), kind: o.kind, partiallyFillable: o.partiallyFillable, validTo: 9e9, appData: '0x', feeAmount: '0', owner: o.owner, sellTokenBalance: 'erc20', buyTokenBalance: 'erc20' });
      // The only pool is far from the market, so neither order can be filled alone.
      const pool = { kind: 'ConstantProduct', address: '0x' + '11'.repeat(20), tokens: [A, B], reserves: [PRECISION.toString(), '1000000'], router: '0x' + '00'.repeat(20), gasEstimate: '110000', fee: '0.003' };
      const { solutions } = await adapter.solve({ id: '1', orders: os.map(raw), liquidity: [pool], effectiveGasPrice: '1000000000', deadline: new Date(Date.now() + 20000).toISOString(), surplus_capturing_jit_order_owners: [], tokens: { [A]: { decimals: 18, referencePrice: prices.get(A)!.toString() }, [B]: { decimals: 6, referencePrice: prices.get(B)!.toString() } } } as any, 3000);
      expect(solutions.length).to.equal(1); const [s] = solutions, executed = (o: ParsedOrder) => s.trades.find((t: any) => t.order === o.uid).executedAmount;
      expect(executed(os[0])).to.equal(String(3000e6)); expect(executed(os[1])).to.equal(String(3000e6)); expect(s.interactions).to.deep.equal([]);
      expect(Number(s.prices[A]) / Number(s.prices[B]) * 1e12).to.be.closeTo(3000, 1e-3); // the market price
    });

    it('never sends a solution that is below an order\'s limit', () => {
      const o = order('sell', A, PRECISION, BigNumber.from(2000e6)), at = (usdc: number) => ({ id: 0, prices: { [A]: String(usdc), [B]: PRECISION.toString() }, trades: [{ kind: 'fulfillment', order: o.uid, executedAmount: PRECISION.toString() }], interactions: [], score: '1' });
      expect(adapter.filterInvalidSolutions([at(2000e6), at(2000e6 - 1)], auction([o])).map((s: any) => s.prices[A])).to.deep.equal([String(2000e6)]);
    });
  });
});
