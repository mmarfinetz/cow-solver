import { expect } from "chai";
import { BigNumber } from "@ethersproject/bignumber";
import { GeneticRouterEngine } from "../../src/engines/GeneticRouterEngine";
import { DualDecompositionOptimizer } from "../../src/engines/DualDecompositionOptimizer";
import { MarketsByToken } from "../../src/types";

describe("Fuzz: Chromosome feasibility and ratios", () => {
  const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
  const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
  const DAI  = "0x6B175474E89094C44Da98b954EedeAC495271d0F";

  function createMockMarket(tokens: string[], address: string, reserveMultiplier: number = 100) {
    return {
      marketAddress: address,
      tokens,
      protocol: "UniswapV2",
      getTokensOut: async () => BigNumber.from(10).pow(18),
      getPriceImpact: async () => BigNumber.from(50),
      getReservesByToken: async () => BigNumber.from(10).pow(18).mul(reserveMultiplier),
    } as any;
  }

  function createMockMarkets(): MarketsByToken {
    return {
      [WETH]: [ createMockMarket([WETH, USDC], "0x1"), createMockMarket([WETH, DAI], "0x2") ],
      [USDC]: [ createMockMarket([USDC, WETH], "0x1"), createMockMarket([USDC, DAI], "0x3") ],
      [DAI]:  [ createMockMarket([DAI, WETH],  "0x2"), createMockMarket([DAI, USDC],  "0x3") ],
    };
  }

  it("split ratios remain normalized under random mutations", async () => {
    const dual = new DualDecompositionOptimizer();
    const ga = new GeneticRouterEngine(dual, { populationSize: 16, maxGenerations: 50, timeBudgetMs: 250 });
    const mkts = createMockMarkets();
    const start = WETH;
    const vol = BigNumber.from(10).pow(18).mul(5);

    const res = await ga.optimize(mkts, start, vol);
    for (const c of (ga as any).population as any[]) {
      const sum = (c.splitRatios as number[]).reduce((a,b)=>a+b, 0);
      expect(sum).to.be.greaterThan(0.99).and.lessThan(1.01);
      for (const r of c.splitRatios) expect(r).to.be.greaterThan(0);
      expect((ga as any)['checkFeasibility'](c.paths)).to.be.a('boolean');
    }
  });
});

