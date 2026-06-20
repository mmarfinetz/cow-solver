import { expect } from "chai";
import { BigNumber } from "@ethersproject/bignumber";
import { DualDecompositionOptimizer } from "../../src/engines/DualDecompositionOptimizer";
import { DeterministicSplitOptimizer } from "../../src/engines/DeterministicSplitOptimizer";
import { MILPBaseline } from "../../src/engines/MILPBaseline";

function mockMarket(addr: string, tokens: string[], reserveMult: number = 100) {
  return {
    marketAddress: addr,
    tokens,
    protocol: "UniswapV2",
    getTokensOut: async (_in: string, _out: string, amount: BigNumber) => {
      const R = BigNumber.from(10).pow(18).mul(reserveMult);
      const denom = R.mul(1000).add(amount.mul(997));
      if (denom.isZero()) return BigNumber.from(0);
      return amount.mul(997).mul(R).div(denom);
    },
    getPriceImpact: async () => BigNumber.from(50),
    getLiquidity: async () => BigNumber.from(10).pow(18).mul(reserveMult),
    getTradingFee: async () => BigNumber.from(3000)
  } as any;
}

describe("Baselines: Deterministic split + MILP-like", () => {
  const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
  const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

  it("split optimizer runs and returns valid ratios", async () => {
    const path1 = { tokens: [WETH, USDC, WETH], markets: [mockMarket("0x1", [WETH, USDC]), mockMarket("0x2", [USDC, WETH])], expectedProfit: BigNumber.from(0), volume: BigNumber.from(0), priceImpact: BigNumber.from(0), complexity: 2 };
    const path2 = { tokens: [WETH, USDC, WETH], markets: [mockMarket("0x3", [WETH, USDC], 120), mockMarket("0x4", [USDC, WETH], 120)], expectedProfit: BigNumber.from(0), volume: BigNumber.from(0), priceImpact: BigNumber.from(0), complexity: 2 };
    const split = new DeterministicSplitOptimizer({ steps: 50, maxPaths: 3 });
    const res = await split.optimizeSplitsFromPaths([path1, path2], BigNumber.from(10).pow(18));
    expect(res.ratios.length).to.be.greaterThan(0);
    const sum = res.ratios.reduce((a,b)=>a+b,0);
    expect(Math.abs(sum - 1.0)).to.be.lessThan(0.05);
  });

  it("MILP-like baseline respects 2s timeout and yields ratios", async () => {
    const path1 = { tokens: [WETH, USDC, WETH], markets: [mockMarket("0x1", [WETH, USDC]), mockMarket("0x2", [USDC, WETH])], expectedProfit: BigNumber.from(0), volume: BigNumber.from(0), priceImpact: BigNumber.from(0), complexity: 2 };
    const path2 = { tokens: [WETH, USDC, WETH], markets: [mockMarket("0x3", [WETH, USDC], 150), mockMarket("0x4", [USDC, WETH], 150)], expectedProfit: BigNumber.from(0), volume: BigNumber.from(0), priceImpact: BigNumber.from(0), complexity: 2 };
    const milp = new MILPBaseline({ granularity: 0.1, maxPaths: 3 });
    const start = Date.now();
    const res = await milp.optimizeSplits([path1, path2], BigNumber.from(10).pow(18), 2000);
    const elapsed = Date.now() - start;
    expect(res.ratios.length).to.equal(2);
    expect(elapsed).to.be.lessThan(2400);
  });
});

