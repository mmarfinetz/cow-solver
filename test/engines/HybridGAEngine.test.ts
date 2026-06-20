import { expect } from "chai";
import { BigNumber } from "@ethersproject/bignumber";
import { HybridGAEngine } from "../../src/engines/HybridGAEngine";
import { Wallet } from "@ethersproject/wallet";
import { providers, Contract } from "ethers";
import { CircuitBreaker } from "../../src/utils/CircuitBreaker";
import { GasPriceManager } from "../../src/utils/GasPriceManager";
import { MarketsByToken } from "../../src/types";
import { DEFAULT_THRESHOLDS } from "../../src/config/thresholds";

describe("HybridGAEngine", () => {
    let hybridEngine: HybridGAEngine;
    let mockWallet: Wallet;
    let mockProvider: providers.Provider;
    let mockContract: Contract;
    let circuitBreaker: CircuitBreaker;
    let gasPriceManager: GasPriceManager;

    beforeEach(() => {
        // Create mock provider
        mockProvider = {
            getBlockNumber: async () => 1000000,
            getGasPrice: async () => BigNumber.from("50000000000"), // 50 Gwei
            getBlock: async () => ({ baseFeePerGas: BigNumber.from("40000000000") }),
            getFeeData: async () => ({ 
                gasPrice: BigNumber.from("50000000000"),
                maxFeePerGas: BigNumber.from("60000000000"),
                maxPriorityFeePerGas: BigNumber.from("2000000000")
            })
        } as any;

        // Create mock wallet
        mockWallet = {
            address: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
            provider: mockProvider,
            signTransaction: async () => "0xsigned"
        } as any;

        // Create mock contract
        mockContract = {
            address: "0xBundleExecutorAddress",
            estimateGas: { uniswapWeth: async () => BigNumber.from(500000) },
            populateTransaction: { uniswapWeth: async () => ({ data: "0x", to: mockContract.address }) }
        } as any;

        // Initialize utilities
        circuitBreaker = new CircuitBreaker({
            maxFailures: 3,
            resetTimeoutMs: 60000,
            cooldownPeriodMs: 5000
        });

        gasPriceManager = new GasPriceManager(mockProvider, {
            maxGasPrice: BigNumber.from("100000000000"),
            maxPriorityFee: BigNumber.from("2000000000")
        });

        // Initialize hybrid engine
        hybridEngine = new HybridGAEngine(
            mockWallet,
            mockProvider,
            mockContract,
            DEFAULT_THRESHOLDS,
            circuitBreaker,
            gasPriceManager,
            {
                useGA: true,
                gaTimeBudgetMs: 1000, // Fast for testing
                minOrderSizeForGA: BigNumber.from(10).pow(18).mul(5),
                adaptiveSelection: true,
                deterministicFallback: true
            }
        );
    });

    describe("Configuration", () => {
        it("should initialize with correct config", () => {
            const config = hybridEngine.getConfig();
            
            expect(config.useGA).to.be.true;
            expect(config.gaTimeBudgetMs).to.equal(1000);
            expect(config.minOrderSizeForGA.eq(BigNumber.from(10).pow(18).mul(5))).to.be.true;
            expect(config.adaptiveSelection).to.be.true;
            expect(config.deterministicFallback).to.be.true;
        });

        it("should update configuration", () => {
            hybridEngine.updateConfig({
                useGA: false,
                gaTimeBudgetMs: 2000
            });

            const config = hybridEngine.getConfig();
            expect(config.useGA).to.be.false;
            expect(config.gaTimeBudgetMs).to.equal(2000);
        });

        it("should provide access to sub-engines", () => {
            const gaEngine = hybridEngine.getGAEngine();
            const dualEngine = hybridEngine.getDualEngine();

            expect(gaEngine).to.not.be.undefined;
            expect(dualEngine).to.not.be.undefined;
        });
    });

    describe("Adaptive Selection", () => {
        it("should profile instance characteristics", () => {
            const mockMarkets = createMockMarkets();
            const orderSize = BigNumber.from(10).pow(18).mul(10); // 10 ETH

            const profile = hybridEngine['profileInstance'](mockMarkets, orderSize);

            expect(profile).to.have.property('orderSize');
            expect(profile).to.have.property('fragmentationScore');
            expect(profile).to.have.property('marketDepth');
            expect(profile).to.have.property('tokenCount');
            expect(profile).to.have.property('marketCount');
            expect(profile).to.have.property('recommendGA');

            expect(profile.orderSize.eq(orderSize)).to.be.true;
            expect(profile.tokenCount).to.be.a('number');
            expect(profile.marketCount).to.be.a('number');
            expect(profile.recommendGA).to.be.a('boolean');
        });

        it("should recommend GA for large orders with fragmented liquidity", () => {
            const largeOrder = BigNumber.from(10).pow(18).mul(50); // 50 ETH
            const fragmentationScore = 60; // High fragmentation
            const marketDepth = BigNumber.from(10).pow(18).mul(1000);
            const marketCount = 20; // Many markets

            const shouldUse = hybridEngine['shouldUseGA'](
                largeOrder,
                fragmentationScore,
                marketDepth,
                marketCount
            );

            expect(shouldUse).to.be.true;
        });

        it("should not recommend GA for small orders", () => {
            const smallOrder = BigNumber.from(10).pow(18); // 1 ETH
            const fragmentationScore = 60;
            const marketDepth = BigNumber.from(10).pow(18).mul(1000);
            const marketCount = 20;

            const shouldUse = hybridEngine['shouldUseGA'](
                smallOrder,
                fragmentationScore,
                marketDepth,
                marketCount
            );

            expect(shouldUse).to.be.false;
        });

        it("should not recommend GA with low fragmentation", () => {
            const largeOrder = BigNumber.from(10).pow(18).mul(50);
            const fragmentationScore = 10; // Low fragmentation
            const marketDepth = BigNumber.from(10).pow(18).mul(1000);
            const marketCount = 20;

            const shouldUse = hybridEngine['shouldUseGA'](
                largeOrder,
                fragmentationScore,
                marketDepth,
                marketCount
            );

            expect(shouldUse).to.be.false;
        });

        it("should not recommend GA with insufficient markets", () => {
            const largeOrder = BigNumber.from(10).pow(18).mul(50);
            const fragmentationScore = 60;
            const marketDepth = BigNumber.from(10).pow(18).mul(1000);
            const marketCount = 3; // Too few markets

            const shouldUse = hybridEngine['shouldUseGA'](
                largeOrder,
                fragmentationScore,
                marketDepth,
                marketCount
            );

            expect(shouldUse).to.be.false;
        });

        it("should not recommend GA when circuit breaker is tripped", () => {
            // Trip the circuit breaker
            circuitBreaker.recordFailure();
            circuitBreaker.recordFailure();
            circuitBreaker.recordFailure();

            const largeOrder = BigNumber.from(10).pow(18).mul(50);
            const fragmentationScore = 60;
            const marketDepth = BigNumber.from(10).pow(18).mul(1000);
            const marketCount = 20;

            const shouldUse = hybridEngine['shouldUseGA'](
                largeOrder,
                fragmentationScore,
                marketDepth,
                marketCount
            );

            expect(shouldUse).to.be.false;
        });
    });

    describe("Post-Processing", () => {
        it("should validate executability", async () => {
            const validOpp = createMockOpportunity({
                volume: BigNumber.from(10).pow(18), // 1 ETH
                reserves: BigNumber.from(10).pow(18).mul(100) // 100 ETH reserves
            });

            const executable = await hybridEngine['validateExecutability'](validOpp);
            expect(executable).to.be.true;
        });

        it("should reject opportunities with insufficient reserves", async () => {
            const invalidOpp = createMockOpportunity({
                volume: BigNumber.from(10).pow(18).mul(200), // 200 ETH
                reserves: BigNumber.from(10).pow(18).mul(100) // 100 ETH reserves (insufficient!)
            });

            const executable = await hybridEngine['validateExecutability'](invalidOpp);
            expect(executable).to.be.false;
        });

        it("should check gas profitability", async () => {
            const profitableOpp = createMockOpportunity({
                profit: BigNumber.from(10).pow(18), // 1 ETH profit
                volume: BigNumber.from(10).pow(18)
            });

            const result = await hybridEngine['checkGasProfitability'](profitableOpp);
            expect(result).to.have.property('profitable');
            expect(result).to.have.property('gasCost');
            expect(result.gasCost.gte(0)).to.be.true;
        });

        it("should deduplicate opportunities", async () => {
            const opp1 = createMockOpportunity({ profit: BigNumber.from(10).pow(18) });
            const opp2 = createMockOpportunity({ profit: BigNumber.from(10).pow(18).mul(2) });
            const opp1Duplicate = createMockOpportunity({ profit: BigNumber.from(10).pow(17) }); // Same markets, different profit

            // Mock to make them have same markets
            opp1.buyFromMarket.marketAddress = "0xMarket1";
            opp1.sellToMarket.marketAddress = "0xMarket2";
            opp1Duplicate.buyFromMarket.marketAddress = "0xMarket1";
            opp1Duplicate.sellToMarket.marketAddress = "0xMarket2";
            opp2.buyFromMarket.marketAddress = "0xMarket3";
            opp2.sellToMarket.marketAddress = "0xMarket4";

            const opportunities = [opp1, opp2, opp1Duplicate];
            const deduplicated = hybridEngine['deduplicateOpportunities'](opportunities);

            // Should keep only unique market combinations
            expect(deduplicated.length).to.equal(2);
        });
    });

    describe("Statistics", () => {
        it("should track statistics", () => {
            const stats = hybridEngine.getStats();

            expect(stats).to.have.property('gaWins');
            expect(stats).to.have.property('dualWins');
            expect(stats).to.have.property('totalRuns');
            expect(stats).to.have.property('avgGATime');
            expect(stats).to.have.property('avgDualTime');

            expect(stats.gaWins).to.equal(0);
            expect(stats.dualWins).to.equal(0);
            expect(stats.totalRuns).to.equal(0);
        });

        it("should reset statistics", () => {
            hybridEngine.reset();
            const stats = hybridEngine.getStats();

            expect(stats.gaWins).to.equal(0);
            expect(stats.dualWins).to.equal(0);
            expect(stats.totalRuns).to.equal(0);
        });
    });

    describe("Integration", () => {
        it("should handle empty markets gracefully", async () => {
            const emptyMarkets: MarketsByToken = {};
            
            const opportunities = await hybridEngine.evaluateMarkets(emptyMarkets);
            
            expect(Array.isArray(opportunities)).to.be.true;
            expect(opportunities.length).to.equal(0);
        });

        it("should complete evaluation within reasonable time", async () => {
            const mockMarkets = createMockMarkets();
            
            const startTime = Date.now();
            await hybridEngine.evaluateMarkets(mockMarkets);
            const elapsed = Date.now() - startTime;
            
            // Should complete within a few seconds
            expect(elapsed).to.be.lessThan(5000);
        });

        it("should update stats after evaluation", async () => {
            const mockMarkets = createMockMarkets();
            const initialStats = hybridEngine.getStats();
            const initialRuns = initialStats.totalRuns;
            
            await hybridEngine.evaluateMarkets(mockMarkets);
            
            const updatedStats = hybridEngine.getStats();
            expect(updatedStats.totalRuns).to.be.greaterThan(initialRuns);
        });
    });
});

// Helper functions
function createMockMarket(address: string, tokens: string[]) {
    return {
        marketAddress: address,
        tokens: tokens,
        protocol: "UniswapV2",
        getTokensOut: async () => BigNumber.from(10).pow(18),
        getPriceImpact: async () => BigNumber.from(50),
        getTradingFee: async () => BigNumber.from(3000),
        getLiquidity: async () => BigNumber.from(10).pow(18).mul(100),
        getReserves: async () => BigNumber.from(10).pow(18).mul(10),
        getReservesByToken: async () => BigNumber.from(10).pow(18).mul(100),
        updateReserves: async () => {},
        sellTokensToNextMarket: async () => ({ targets: [], data: [] }),
        sellTokens: async () => "0xdata"
    };
}

function createMockMarkets(): MarketsByToken {
    const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
    const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
    const DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F";

    return {
        [WETH]: [
            createMockMarket("0x1", [WETH, USDC]),
            createMockMarket("0x2", [WETH, DAI])
        ],
        [USDC]: [
            createMockMarket("0x1", [USDC, WETH]),
            createMockMarket("0x3", [USDC, DAI])
        ],
        [DAI]: [
            createMockMarket("0x2", [DAI, WETH]),
            createMockMarket("0x3", [DAI, USDC])
        ]
    };
}

function createMockOpportunity(overrides: any = {}) {
    const defaults = {
        profit: BigNumber.from(10).pow(17), // 0.1 ETH
        volume: BigNumber.from(10).pow(18), // 1 ETH
        tokenAddress: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
        reserves: BigNumber.from(10).pow(18).mul(100) // 100 ETH
    };

    const params = { ...defaults, ...overrides };

    const mockMarket = {
        marketAddress: "0xMarket" + Math.random().toString(36).substr(2, 9),
        tokens: [params.tokenAddress, "0xOther"],
        getReservesByToken: async () => params.reserves,
        getPriceImpact: async () => BigNumber.from(50)
    };

    return {
        profit: params.profit,
        volume: params.volume,
        tokenAddress: params.tokenAddress,
        buyFromMarket: mockMarket as any,
        sellToMarket: { ...mockMarket, marketAddress: mockMarket.marketAddress + "_sell" } as any,
        marketPairs: []
    };
}

