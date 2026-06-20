export type OrderSizeClass = 'small' | 'medium' | 'large';
export type FragmentationClass = 'low' | 'medium' | 'high';
export type AMMDiversity = 'homogeneous_v2' | 'mixed_v2_v3_curve';
export type GasRegime = 'low' | 'medium' | 'high';

export interface MarketSnapshot {
  marketAddress: string;
  protocol: 'UniswapV2' | 'UniswapV3' | 'Curve' | 'BalancerV2' | 'DODOV2' | 'KyberDMM';
  tokens: [string, string];
  feeBps?: number;           // e.g., 30 = 0.3%
  reserves?: { [token: string]: string }; // raw units as strings
  // Optional Uniswap V3 parameters
  sqrtPriceX96?: string;     // current sqrt price in Q96
  liquidity?: string;        // in-range liquidity
  tickSpacing?: number;
  // Optional tick state for precise math
  tickCurrent?: number;
  tickLower?: number;        // active lower tick index
  tickUpper?: number;        // active upper tick index
  // Optional Curve parameters (2-coin)
  ampA?: number;             // amplification factor A
}

export interface InstanceMeta {
  id: string;
  orderSizeClass: OrderSizeClass;
  fragmentation: FragmentationClass;
  ammDiversity: AMMDiversity;
  gasRegime: GasRegime;
  baseToken: string;         // e.g., WETH
  quoteToken: string;        // e.g., USDC
  orderSizeWei: string;      // base token amount in wei (string)
}

export interface BenchmarkInstance {
  meta: InstanceMeta;
  markets: MarketSnapshot[];
}
