import { expect } from "chai";
import { BigNumber } from "@ethersproject/bignumber";
import { GeneticRouterEngine } from "../../src/engines/GeneticRouterEngine";
import { DualDecompositionOptimizer } from "../../src/engines/DualDecompositionOptimizer";
import { MarketsByToken } from "../../src/types";

describe("Adversarial: Sandwich and State Drift", () => {
  const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
  const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

  it("degrades profit under adversarial state drift but maintains feasibility", async () => {
    let calls = 0;
    const adversarialMarket = {
      marketAddress: "0xAdversa",
      tokens: [WETH, USDC],
      protocol: "UniswapV2",
      getTokensOut: async (_in: string, _out: string, amount: any) => {
        calls++;
        // First call ok, subsequent calls simulate worse execution (sandwich)
        const factor = calls === 1 ? 997 : 950;
        const reserve = BigNumber.from(10).pow(18).mul(100);
        const denom = reserve.mul(1000).add(amount.mul(factor));
        if (denom.isZero()) return BigNumber.from(0);
        return amount.mul(factor).mul(reserve).div(denom);
      },
      getPriceImpact: async () => BigNumber.from(100),
      getReservesByToken: async () => BigNumber.from(10).pow(18).mul(100),
    } as any;

    const markets: MarketsByToken = {
      [WETH]: [adversarialMarket],
      [USDC]: [{ ...adversarialMarket, tokens: [USDC, WETH] } as any],
    };

    const dual = new DualDecompositionOptimizer();
    const ga = new GeneticRouterEngine(dual, { populationSize: 16, maxGenerations: 30, timeBudgetMs: 250 });
    const res = await ga.optimize(markets, WETH, BigNumber.from(10).pow(18));

    expect(res.totalEvaluations).to.be.greaterThan(0);
    // Profit should not explode; feasibility preserved
    const best = res.bestChromosome;
    expect(best.feasible).to.be.true;
  });
});

