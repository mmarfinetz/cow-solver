import { BigNumber } from "ethers";

// Minimal EthMarket stub for aggregator integrations.
// This intentionally differs from src/EthMarket.ts to avoid coupling.
export interface MarketType {
    marketAddress: string;
    tokenAddress?: string;
    protocol: string;
    tokens: string[];
}

export class EthMarket {
    public readonly marketAddress: string;
    public readonly tokens: string[];
    public readonly protocol: string;
    public readonly fee: BigNumber;
    public gasEstimate: number;
    public readonly tokenAddress?: string;

    constructor(
        marketAddress: string,
        tokens: string[],
        protocol: string,
        fee: BigNumber = BigNumber.from(0),
        gasEstimate: number = 150000
    ) {
        this.marketAddress = marketAddress;
        this.tokens = tokens;
        this.protocol = protocol;
        this.fee = fee;
        this.gasEstimate = gasEstimate;
    }

    // The aggregator adapters don't rely on these methods; they exist to satisfy typing.
    async updateReserves(): Promise<void> { throw new Error("Not implemented"); }
    async getTradingFee(): Promise<BigNumber> { throw new Error("Not implemented"); }
    async getBalance(_tokenAddress: string): Promise<BigNumber> { throw new Error("Not implemented"); }
    async getReserves(_tokenAddress?: string): Promise<BigNumber> { throw new Error("Not implemented"); }
    async getPriceImpact(_tokenAddress: string, _tradeSize: BigNumber): Promise<BigNumber> { throw new Error("Not implemented"); }
    async sellTokensToNextMarket(_tokenIn: string, _amountIn: BigNumber, _sellToMarket: MarketType | EthMarket): Promise<any> { throw new Error("Not implemented"); }
    async getTokensOut(_tokenIn: string, _tokenOut: string, _amountIn: BigNumber): Promise<BigNumber> { throw new Error("Not implemented"); }
    async sellTokens(_tokenIn: string, _amountIn: BigNumber, _recipient: string): Promise<string> { throw new Error("Not implemented"); }
    receiveDirectly(_tokenAddress: string): boolean { return false; }
    async getVolatility(): Promise<BigNumber> { throw new Error("Not implemented"); }
    async getLiquidity(): Promise<BigNumber> { throw new Error("Not implemented"); }
    async getReservesByToken(_tokenAddress?: string): Promise<BigNumber | BigNumber[]> { throw new Error("Not implemented"); }
}
