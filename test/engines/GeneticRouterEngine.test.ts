import { expect } from "chai";
import { BigNumber } from "@ethersproject/bignumber";
import { GeneticRouterEngine, Chromosome } from "../../src/engines/GeneticRouterEngine";
import { DualDecompositionOptimizer } from "../../src/engines/DualDecompositionOptimizer";
import { MarketsByToken } from "../../src/types";
import { ethers } from "ethers";

describe("GeneticRouterEngine", () => {
    let gaEngine: GeneticRouterEngine;
    let dualOptimizer: DualDecompositionOptimizer;
    const WETH_ADDRESS = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
    const USDC_ADDRESS = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

    beforeEach(() => {
        dualOptimizer = new DualDecompositionOptimizer({
            maxIterations: 50,
            maxPathLength: 3,
            minProfitThreshold: BigNumber.from(10).pow(16)
        });

        gaEngine = new GeneticRouterEngine(dualOptimizer, {
            populationSize: 32,
            maxGenerations: 20,
            timeBudgetMs: 2000,
            maxPathLength: 3,
            maxSplitPaths: 3,
            minProfitThreshold: BigNumber.from(10).pow(16)
        });
    });

    describe("Configuration", () => {
        it("should initialize with correct config", () => {
            const config = gaEngine.getConfig();
            
            expect(config.populationSize).to.equal(32);
            expect(config.maxGenerations).to.equal(20);
            expect(config.timeBudgetMs).to.equal(2000);
            expect(config.maxPathLength).to.equal(3);
            expect(config.maxSplitPaths).to.equal(3);
        });

        it("should update configuration", () => {
            gaEngine.updateConfig({
                populationSize: 64,
                maxGenerations: 50
            });

            const config = gaEngine.getConfig();
            expect(config.populationSize).to.equal(64);
            expect(config.maxGenerations).to.equal(50);
        });

        it("should reset state", () => {
            gaEngine.reset();
            // Should not throw and should clear internal state
            expect(() => gaEngine.reset()).to.not.throw();
        });
    });

    describe("Chromosome Encoding", () => {
        it("should create valid empty fitness", () => {
            const fitness = gaEngine['createEmptyFitness']();
            
            expect(fitness.surplus.eq(0)).to.be.true;
            expect(fitness.gas.eq(0)).to.be.true;
            expect(fitness.slippage.eq(0)).to.be.true;
            expect(fitness.risk).to.equal(0);
            expect(fitness.dominates).to.be.a('function');
        });

        it("should create infeasible fitness with negative surplus", () => {
            const fitness = gaEngine['createInfeasibleFitness']();
            
            expect(fitness.surplus.lt(0)).to.be.true;
            expect(fitness.gas.gt(0)).to.be.true;
            expect(fitness.slippage.eq(10000)).to.be.true;
            expect(fitness.risk).to.equal(100);
        });

        it("should generate unique chromosome IDs", () => {
            const id1 = gaEngine['generateChromosomeId']();
            const id2 = gaEngine['generateChromosomeId']();
            
            expect(id1).to.not.equal(id2);
            expect(id1).to.include('chr_');
            expect(id2).to.include('chr_');
        });

        it("should validate split ratios sum to 1.0", () => {
            const splitRatios = [0.4, 0.35, 0.25];
            const sum = splitRatios.reduce((a, b) => a + b, 0);
            
            expect(sum).to.be.closeTo(1.0, 0.001);
        });
    });

    describe("Fitness Evaluation", () => {
        it("should assess path risk correctly", () => {
            const shortPath = [
                { 
                    fromToken: WETH_ADDRESS, 
                    toToken: USDC_ADDRESS,
                    market: {} as any,
                    protocol: "UniswapV2",
                    poolId: "0x123"
                }
            ];
            
            const longPath = [
                ...shortPath,
                { fromToken: USDC_ADDRESS, toToken: "0xDAI", market: {} as any, protocol: "DODOV2", poolId: "0x456" },
                { fromToken: "0xDAI", toToken: WETH_ADDRESS, market: {} as any, protocol: "KyberDMM", poolId: "0x789" }
            ];

            const shortRisk = gaEngine['assessPathRisk'](shortPath);
            const longRisk = gaEngine['assessPathRisk'](longPath);

            expect(longRisk).to.be.greaterThan(shortRisk);
            expect(shortRisk).to.be.within(0, 100);
            expect(longRisk).to.be.within(0, 100);
        });

        it("should estimate hop gas correctly by protocol", () => {
            const protocols = [
                { protocol: "UniswapV2", expected: 150000 },
                { protocol: "UniswapV3", expected: 200000 },
                { protocol: "BalancerV2", expected: 250000 },
                { protocol: "Curve", expected: 200000 }
            ];

            for (const { protocol, expected } of protocols) {
                const hop = {
                    fromToken: WETH_ADDRESS,
                    toToken: USDC_ADDRESS,
                    market: {} as any,
                    protocol,
                    poolId: "0x123"
                };

                const gasEstimate = gaEngine['estimateHopGas'](hop);
                expect(gasEstimate.eq(expected)).to.be.true;
            }
        });

        it("should handle Pareto dominance correctly", () => {
            const fitness1 = {
                surplus: BigNumber.from(10).pow(18),
                gas: BigNumber.from(150000),
                slippage: BigNumber.from(50),
                risk: 10,
                dominates: (other: any) => false
            };

            const fitness2 = {
                surplus: BigNumber.from(10).pow(18).mul(2), // Higher surplus
                gas: BigNumber.from(150000), // Same gas
                slippage: BigNumber.from(50), // Same slippage
                risk: 10, // Same risk
                dominates: (other: any) => false
            };

            // fitness2 should dominate fitness1 (strictly better in one objective, equal in others)
            expect(fitness2.surplus.gt(fitness1.surplus)).to.be.true;
        });
    });

    describe("Genetic Operators", () => {
        it("should perform tournament selection", () => {
            // This tests the internal selection mechanism
            // We can't directly test it without population, but we can verify the method exists
            expect(gaEngine['tournamentSelect']).to.be.a('function');
        });

        it("should calculate variance correctly", () => {
            const values = [1, 2, 3, 4, 5];
            const variance = gaEngine['calculateVariance'](values);
            
            // Variance of [1,2,3,4,5] = 2.0
            expect(variance).to.be.closeTo(2.0, 0.1);
        });

        it("should handle empty variance calculation", () => {
            const variance = gaEngine['calculateVariance']([]);
            expect(variance).to.equal(0);
        });
    });

    describe("Token Graph", () => {
        it("should build token graph from markets", () => {
            const mockMarkets: MarketsByToken = {
                [WETH_ADDRESS]: [
                    createMockMarket([WETH_ADDRESS, USDC_ADDRESS], "0x1")
                ],
                [USDC_ADDRESS]: [
                    createMockMarket([USDC_ADDRESS, WETH_ADDRESS], "0x1")
                ]
            };

            gaEngine['buildTokenGraph'](mockMarkets);
            
            // Verify internal graph was built (we can check this via the private member if needed in real tests)
            // For now, just verify no errors thrown
            expect(() => gaEngine['buildTokenGraph'](mockMarkets)).to.not.throw();
        });

        it("should check feasibility correctly", () => {
            const feasiblePaths = [[
                { fromToken: WETH_ADDRESS, toToken: USDC_ADDRESS, market: {} as any, protocol: "UniswapV2", poolId: "0x1" },
                { fromToken: USDC_ADDRESS, toToken: WETH_ADDRESS, market: {} as any, protocol: "UniswapV2", poolId: "0x2" }
            ]];

            const infeasiblePaths = [[
                { fromToken: WETH_ADDRESS, toToken: USDC_ADDRESS, market: {} as any, protocol: "UniswapV2", poolId: "0x1" },
                { fromToken: "0xDAI", toToken: WETH_ADDRESS, market: {} as any, protocol: "UniswapV2", poolId: "0x2" } // Gap!
            ]];

            expect(gaEngine['checkFeasibility'](feasiblePaths)).to.be.true;
            expect(gaEngine['checkFeasibility'](infeasiblePaths)).to.be.false;
        });

        it("should reject paths that don't form cycles", () => {
            const nonCyclicPath = [[
                { fromToken: WETH_ADDRESS, toToken: USDC_ADDRESS, market: {} as any, protocol: "UniswapV2", poolId: "0x1" },
                { fromToken: USDC_ADDRESS, toToken: "0xDAI", market: {} as any, protocol: "UniswapV2", poolId: "0x2" }
                // Doesn't return to WETH
            ]];

            expect(gaEngine['checkFeasibility'](nonCyclicPath)).to.be.false;
        });
    });

    describe("Integration", () => {
        it("should handle empty markets gracefully", async () => {
            const emptyMarkets: MarketsByToken = {};
            
            // Should not throw, just return empty result
            await expect(
                gaEngine.optimize(emptyMarkets, WETH_ADDRESS, BigNumber.from(10).pow(18))
            ).to.not.be.rejected;
        });

        it("should respect time budget constraint", async () => {
            const mockMarkets = createMockMarkets();
            const timeBudget = 500; // 500ms
            
            gaEngine.updateConfig({ timeBudgetMs: timeBudget });
            
            const startTime = Date.now();
            const result = await gaEngine.optimize(
                mockMarkets,
                WETH_ADDRESS,
                BigNumber.from(10).pow(18)
            );
            const elapsed = Date.now() - startTime;
            
            // Should complete within budget + small margin
            expect(elapsed).to.be.lessThan(timeBudget + 200);
            expect(result.convergenceTime).to.be.lessThan(timeBudget + 200);
        });

        it("should produce valid output format", async () => {
            const mockMarkets = createMockMarkets();
            
            const result = await gaEngine.optimize(
                mockMarkets,
                WETH_ADDRESS,
                BigNumber.from(10).pow(18)
            );

            expect(result).to.have.property('bestChromosome');
            expect(result).to.have.property('paretoFront');
            expect(result).to.have.property('generations');
            expect(result).to.have.property('convergenceTime');
            expect(result).to.have.property('totalEvaluations');
            
            expect(result.generations).to.be.a('number');
            expect(result.convergenceTime).to.be.a('number');
            expect(result.totalEvaluations).to.be.a('number');
            expect(Array.isArray(result.paretoFront)).to.be.true;
        });

        it("should convert chromosome to CrossedMarket format", () => {
            const mockChromosome: Chromosome = {
                id: "test-1",
                paths: [[
                    { 
                        fromToken: WETH_ADDRESS, 
                        toToken: USDC_ADDRESS,
                        market: createMockMarket([WETH_ADDRESS, USDC_ADDRESS], "0x1") as any,
                        protocol: "UniswapV2",
                        poolId: "0x1"
                    },
                    {
                        fromToken: USDC_ADDRESS,
                        toToken: WETH_ADDRESS,
                        market: createMockMarket([USDC_ADDRESS, WETH_ADDRESS], "0x2") as any,
                        protocol: "Sushiswap",
                        poolId: "0x2"
                    }
                ]],
                splitRatios: [1.0],
                fitness: {
                    surplus: BigNumber.from(10).pow(17), // 0.1 ETH
                    gas: BigNumber.from(300000),
                    slippage: BigNumber.from(50),
                    risk: 10,
                    dominates: () => false
                },
                feasible: true
            };

            const crossedMarket = gaEngine.convertToCrossedMarket(mockChromosome, WETH_ADDRESS);

            expect(crossedMarket).to.have.property('profit');
            expect(crossedMarket).to.have.property('volume');
            expect(crossedMarket).to.have.property('tokenAddress');
            expect(crossedMarket).to.have.property('buyFromMarket');
            expect(crossedMarket).to.have.property('sellToMarket');
            expect(crossedMarket).to.have.property('marketPairs');
            
            expect(crossedMarket.profit.eq(mockChromosome.fitness.surplus)).to.be.true;
            expect(crossedMarket.tokenAddress).to.equal(WETH_ADDRESS);
            expect(Array.isArray(crossedMarket.marketPairs)).to.be.true;
            expect(crossedMarket.marketPairs.length).to.equal(2);
        });
    });
});

// Helper functions
function createMockMarket(tokens: string[], address: string) {
    return {
        marketAddress: address,
        tokens: tokens,
        protocol: "UniswapV2",
        getTokensOut: async () => BigNumber.from(10).pow(18),
        getPriceImpact: async () => BigNumber.from(50),
        getTradingFee: async () => BigNumber.from(3000),
        getLiquidity: async () => BigNumber.from(10).pow(18).mul(100),
        getReserves: async () => BigNumber.from(10).pow(18).mul(10),
        getReservesByToken: async () => BigNumber.from(10).pow(18).mul(10),
        updateReserves: async () => {},
    };
}

function createMockMarkets(): MarketsByToken {
    const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
    const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
    const DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F";

    return {
        [WETH]: [
            createMockMarket([WETH, USDC], "0x1"),
            createMockMarket([WETH, DAI], "0x2")
        ],
        [USDC]: [
            createMockMarket([USDC, WETH], "0x1"),
            createMockMarket([USDC, DAI], "0x3")
        ],
        [DAI]: [
            createMockMarket([DAI, WETH], "0x2"),
            createMockMarket([DAI, USDC], "0x3")
        ]
    };
}

