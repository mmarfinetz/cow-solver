/**
 * Pool Index Type Definitions
 *
 * Discriminated union types for multi-DEX pool indexing on Arbitrum.
 * Used by the offline scanner (build-pool-index.ts) and startup loader (PoolIndexLoader.ts).
 */

/**
 * Base fields shared by all pool types
 */
interface BasePoolEntry {
  /** Checksummed pool contract address */
  address: string;
  /** Lowercase, sorted (lower address first) */
  token0: string;
  /** Lowercase, sorted (higher address second) */
  token1: string;
  /** ISO 8601 timestamp when this pool data was fetched */
  lastUpdated: string;
}

/**
 * SushiSwap V2 pool (constant product AMM)
 * Also used for compatible V2-style DEXes (PancakeSwap V2, Trader Joe V1)
 */
export interface SushiSwapPool extends BasePoolEntry {
  dex: 'sushiswap' | 'pancakeswapv2' | 'traderjoev1' | 'zyberswapv2';
  /** Fee in basis points (typically 25-30) */
  fee: number;
  /** Reserve of token0 as decimal string */
  reserve0: string;
  /** Reserve of token1 as decimal string */
  reserve1: string;
}

/**
 * Camelot V2 pool (variable fee constant product)
 */
export interface CamelotPool extends BasePoolEntry {
  dex: 'camelot';
  /** Fee in basis points (typically 30-100) */
  fee: number;
  /** Reserve of token0 as decimal string */
  reserve0: string;
  /** Reserve of token1 as decimal string */
  reserve1: string;
  /** Whether this pool has stable swap enabled */
  stableSwap?: boolean;
}

/**
 * Uniswap V3 pool (concentrated liquidity)
 */
export interface UniswapV3Pool extends BasePoolEntry {
  dex: 'uniswapv3' | 'pancakeswapv3';
  /** Fee tier (hundredths of a bip): 100 (0.01%), 500 (0.05%), 2500 (0.25%), 3000 (0.3%), 10000 (1%) */
  fee: 100 | 500 | 2500 | 3000 | 10000;
  /** sqrt(price) * 2^96, as decimal string */
  sqrtPriceX96: string;
  /** Active liquidity in the current tick range, as decimal string */
  liquidity: string;
  /** Current tick */
  tick: number;
}

/**
 * Balancer V2 pool types
 */
export type BalancerPoolType = 'weighted' | 'stable' | 'composableStable';

/**
 * Balancer V2 pool (weighted or stable)
 */
export interface BalancerPool extends BasePoolEntry {
  dex: 'balancer';
  /** 32-byte pool ID (hex string with 0x prefix) */
  poolId: string;
  /** Pool type determines the swap math */
  poolType: BalancerPoolType;
  /** All tokens in pool (can be 2-8), lowercase */
  tokens: string[];
  /** Balances for each token, as decimal strings, same order as tokens */
  balances: string[];
  /** Normalized weights for weighted pools (sum to 1e18), same order as tokens */
  weights?: string[];
  /** Swap fee in basis points (e.g., 10 = 0.1%) */
  swapFee: number;
  /** Amplification parameter for stable pools */
  amplification?: number;
}

/**
 * Curve pool (stable swap or crypto)
 */
export interface CurvePool extends BasePoolEntry {
  dex: 'curve';
  /** Pool type (stableswap or crypto) */
  poolType: 'stableswap' | 'crypto';
  /** All tokens in pool (can be 2-8), lowercase */
  tokens: string[];
  /** Balances for each token, as decimal strings, same order as tokens */
  balances: string[];
  /** Swap fee in basis points */
  fee: number;
  /** Amplification parameter (A) for stable pools */
  amplification?: number;
}

/**
 * Ramses V2 concentrated liquidity pool (Uniswap V3-style)
 */
export interface RamsesPool extends BasePoolEntry {
  dex: 'ramses';
  /** Fee tier (hundredths of a bip): 5 (0.005%), 10 (0.01%), 25 (0.025%), 50 (0.05%), 100 (0.1%), 300 (0.3%), 1000 (1%) */
  fee: 5 | 10 | 25 | 50 | 100 | 300 | 1000;
  /** sqrt(price) * 2^96, as decimal string */
  sqrtPriceX96: string;
  /** Active liquidity in the current tick range, as decimal string */
  liquidity: string;
  /** Current tick */
  tick: number;
}

/**
 * Discriminated union of all pool types
 */
export type PoolIndexEntry = SushiSwapPool | UniswapV3Pool | CamelotPool | BalancerPool | CurvePool | RamsesPool;

/**
 * Statistics about the pool index
 */
export interface PoolIndexStats {
  /** Total number of pools in the index */
  totalPools: number;
  /** Pool count by DEX */
  byDex: {
    sushiswap: number;
    uniswapv3: number;
    camelot: number;
    balancer: number;
    traderjoev1?: number;
    pancakeswapv2?: number;
    pancakeswapv3?: number;
    zyberswapv2?: number;
    curve?: number;
    ramses?: number;
  };
  /** Number of unique tokens across all pools */
  uniqueTokens: number;
}

/**
 * Root structure of the pool index JSON file
 */
export interface PoolIndex {
  /** Schema version for backwards compatibility */
  version: '1.0.0';
  /** Network identifier */
  network: 'arbitrum-one';
  /** Chain ID */
  chainId: 42161;
  /** ISO 8601 timestamp when the index was generated */
  generatedAt: string;
  /** Version of the generator script */
  generatorVersion: string;
  /** Aggregate statistics */
  stats: PoolIndexStats;
  /** Array of all indexed pools */
  pools: PoolIndexEntry[];
}

/**
 * Priority tokens for Arbitrum (always index pools containing these)
 * Expanded list to capture more routing opportunities
 */
export const ARBITRUM_PRIORITY_TOKENS = {
  // Major tokens
  WETH: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
  USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  'USDC.e': '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8',
  USDT: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
  ARB: '0x912CE59144191C1204E64559FE8253a0e49E6548',
  WBTC: '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f',
  GMX: '0xfc5A1A6EB076a2C7aD06eD22C90d7E710E35ad0a',
  DAI: '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1',
  LINK: '0xf97f4df75117a78c1A5a0DBb814Af92458539FB4',
  // Stablecoins and wrapped assets
  FRAX: '0x17FC002b466eEc40DaE837Fc4bE5c67993ddBd6F',
  MIM: '0xFEa7a6a0B346362BF88A9e4A88416B77a57D6c2A',
  LUSD: '0x93b346b6BC2548dA6A1E7d98E9a421B42541425b',
  // LSDs
  wstETH: '0x5979D7b546E38E414F7E9822514be443A4800529',
  rETH: '0xEC70Dcb4A1EFa46b8F2D97C310C9c4790ba5ffA8',
  weETH: '0xe50fa9b3c56ffb159cb0fca61f5c9d750e8128c8',
  // DeFi tokens
  MAGIC: '0x539bdE0d7Dbd336b79148AA742883198BBF60342',
  PENDLE: '0x0c880f6761F1af8d9Aa9C466984b80DAb9a8c9e8',
  RDNT: '0x3082CC23568eA640225c2467653dB90e9250AaA0',
  GNS: '0x18c11FD286C5EC11c3b683Caa813B77f5163A122',
  GRAIL: '0x3d9907F9a368ad0a51Be60f7Da3b97cf940982D8',
  JOE: '0x371c7ec6D8039ff7933a2AA28EB827Ffe1F52f07',
  SUSHI: '0xd4d42F0b6DEF4CE0383636770eF773390d85c61A',
  // Meme/popular tokens
  PEPE: '0x25d887Ce7a35172C62FeBFD67a1856F20FaEbB00',
} as const;

/**
 * DEX factory/vault addresses on Arbitrum
 */
export const ARBITRUM_DEX_ADDRESSES = {
  sushiswap: {
    factory: '0xc35DADB65012eC5796536bD9864eD8773aBc74C4',
    name: 'SushiSwap V2',
  },
  uniswapv3: {
    factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
    quoter: '0xb27308f9F90D607463bb33eA1BeBb41C27CE5AB6',
    name: 'Uniswap V3',
  },
  camelot: {
    factory: '0x6EcCab422D763aC031210895C81787E87B43A652',
    name: 'Camelot V2',
  },
  balancer: {
    vault: '0xBA12222222228d8Ba445958a75a0704d566BF2C8',
    name: 'Balancer V2',
  },
  // Additional DEXes
  traderjoe: {
    lbFactory: '0x8e42f2F4101563bF679975178e880FD87d3eFd4e', // LB Factory V2.1
    legacyFactory: '0xaE4EC9901c3076D0DdBe76A520F9E90a6227aCB7', // V1 factory
    name: 'Trader Joe',
  },
  zyberswapv2: {
    factory: '0xaC2ee06A14c52570Ef3B9812Ed240BCe359772e7',
    name: 'Zyberswap V2',
  },
  pancakeswap: {
    v3Factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
    v2Factory: '0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749E',
    name: 'PancakeSwap V3',
  },
  curve: {
    stableswapFactory: '0xb17b674D9c5CB2e441F8e196a2f048A81355d031',
    twocryptoFactory: '0x98EE851a00abeE0d95D08cF4CA2BdCE32aeaAF7F',
    name: 'Curve',
  },
  ramses: {
    clFactory: '0xAA2cd7477c451E703f3B9Da5d7399c1f59d6E02F',
    v2Factory: '0xa67f82621540017a679153423CA0B8a1b4518B49',
    name: 'Ramses V2',
  },
} as const;

/**
 * Multicall3 address (same on all EVM chains)
 */
export const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';

/**
 * Type guard to check if a pool is a SushiSwap pool
 */
export function isSushiSwapPool(pool: PoolIndexEntry): pool is SushiSwapPool {
  return pool.dex === 'sushiswap' ||
    pool.dex === 'pancakeswapv2' ||
    pool.dex === 'traderjoev1' ||
    pool.dex === 'zyberswapv2';
}

/**
 * Type guard to check if a pool is a Uniswap V3 pool
 */
export function isUniswapV3Pool(pool: PoolIndexEntry): pool is UniswapV3Pool {
  return pool.dex === 'uniswapv3' || pool.dex === 'pancakeswapv3';
}

/**
 * Type guard to check if a pool is a Camelot pool
 */
export function isCamelotPool(pool: PoolIndexEntry): pool is CamelotPool {
  return pool.dex === 'camelot';
}

/**
 * Type guard to check if a pool is a Balancer pool
 */
export function isBalancerPool(pool: PoolIndexEntry): pool is BalancerPool {
  return pool.dex === 'balancer';
}

/**
 * Type guard to check if a pool is a Curve pool
 */
export function isCurvePool(pool: PoolIndexEntry): pool is CurvePool {
  return pool.dex === 'curve';
}

/**
 * Type guard to check if a pool is a Ramses pool
 */
export function isRamsesPool(pool: PoolIndexEntry): pool is RamsesPool {
  return pool.dex === 'ramses';
}

/**
 * Type guard to check if a pool is a V2-style (constant product) pool
 */
export function isV2StylePool(pool: PoolIndexEntry): pool is SushiSwapPool | CamelotPool {
  return isSushiSwapPool(pool) || pool.dex === 'camelot';
}

/**
 * Get the canonical pair key for a pool (sorted token addresses)
 */
export function getPairKey(token0: string, token1: string): string {
  const [lower, higher] = [token0.toLowerCase(), token1.toLowerCase()].sort();
  return `${lower}-${higher}`;
}

/**
 * Sort tokens to ensure consistent ordering (lower address first)
 */
export function sortTokenPair(tokenA: string, tokenB: string): [string, string] {
  const a = tokenA.toLowerCase();
  const b = tokenB.toLowerCase();
  return a < b ? [a, b] : [b, a];
}

// ============================================================================
// Aave V3 aToken Support (Arbitrum)
// ============================================================================

/**
 * Aave V3 Pool address on Arbitrum
 * Used for withdraw() calls to unwrap aTokens to underlying
 */
export const AAVE_V3_POOL_ARBITRUM = '0x794a61358D6845594F94dc1DB02A252b5b4814aD';

/**
 * Aave V3 aTokens on Arbitrum mapped to their underlying assets
 * Key: aToken address (lowercase)
 * Value: { underlying: address, symbol: string, underlyingSymbol: string }
 */
export const AAVE_ATOKENS_ARBITRUM: Record<string, { underlying: string; symbol: string; underlyingSymbol: string }> = {
  // aArbWETH -> WETH
  '0xe50fa9b3c56ffb159cb0fca61f5c9d750e8128c8': {
    underlying: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
    symbol: 'aArbWETH',
    underlyingSymbol: 'WETH',
  },
  // aArbUSDC (native) -> USDC
  '0x724dc807b04555b71ed48a6896b6f41593b8c637': {
    underlying: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    symbol: 'aArbUSDCn',
    underlyingSymbol: 'USDC',
  },
  // aArbUSDC.e (bridged) -> USDC.e
  '0x625e7708f30ca75bfd92586e17077590c60eb4cd': {
    underlying: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8',
    symbol: 'aArbUSDC',
    underlyingSymbol: 'USDC.e',
  },
  // aArbUSDT -> USDT
  '0x6ab707aca953edaefbc4fd23ba73294241490620': {
    underlying: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9',
    symbol: 'aArbUSDT',
    underlyingSymbol: 'USDT',
  },
  // aArbDAI -> DAI
  '0x82e64f49ed5ec1bc6e43dad4fc8af9bb3a2312ee': {
    underlying: '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1',
    symbol: 'aArbDAI',
    underlyingSymbol: 'DAI',
  },
  // aArbLINK -> LINK
  '0x191c10aa4af7c30e871e70c95db0e4eb77237530': {
    underlying: '0xf97f4df75117a78c1a5a0dbb814af92458539fb4',
    symbol: 'aArbLINK',
    underlyingSymbol: 'LINK',
  },
  // aArbWBTC -> WBTC
  '0x078f358208685046a11c85e8ad32895ded33a249': {
    underlying: '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f',
    symbol: 'aArbWBTC',
    underlyingSymbol: 'WBTC',
  },
  // aArbARB -> ARB
  '0x6533afac2e7bccb20dca161449a13a32d391fb00': {
    underlying: '0x912ce59144191c1204e64559fe8253a0e49e6548',
    symbol: 'aArbARB',
    underlyingSymbol: 'ARB',
  },
  // aArbwstETH -> wstETH
  '0x513c7e3a9c69ca3e22550ef58ac1c0088e918fff': {
    underlying: '0x5979d7b546e38e414f7e9822514be443a4800529',
    symbol: 'aArbwstETH',
    underlyingSymbol: 'wstETH',
  },
  // aArbrETH -> rETH
  '0x8eb270e296023e9d92081fdf967ddd7878724424': {
    underlying: '0xec70dcb4a1efa46b8f2d97c310c9c4790ba5ffa8',
    symbol: 'aArbrETH',
    underlyingSymbol: 'rETH',
  },
  // aArbFRAX -> FRAX
  '0x38d693ce1df5aadf7bc62595a37d667ad57922e5': {
    underlying: '0x17fc002b466eec40dae837fc4be5c67993ddbd6f',
    symbol: 'aArbFRAX',
    underlyingSymbol: 'FRAX',
  },
  // aArbLUSD -> LUSD
  '0x8ffdf2de812095b1d19cb146e4c004587c0a0692': {
    underlying: '0x93b346b6bc2548da6a1e7d98e9a421b42541425b',
    symbol: 'aArbLUSD',
    underlyingSymbol: 'LUSD',
  },
  // aArbGMX -> GMX
  '0x8e7e9ea9023b81457ae7e6d2a51b003d421e5408': {
    underlying: '0xfc5a1a6eb076a2c7ad06ed22c90d7e710e35ad0a',
    symbol: 'aArbGMX',
    underlyingSymbol: 'GMX',
  },
  // aArbweETH -> weETH
  '0x7dfbb57c59234e3faa8c5e4b1c69e42f3226fcfe': {
    underlying: '0x35751007a407ca6feffe80b3cb397736d2cf4dbe',
    symbol: 'aArbweETH',
    underlyingSymbol: 'weETH',
  },
};

/**
 * Check if a token is an Aave aToken on Arbitrum
 */
export function isAaveAToken(tokenAddress: string): boolean {
  return tokenAddress.toLowerCase() in AAVE_ATOKENS_ARBITRUM;
}

/**
 * Get the underlying token for an aToken
 * Returns null if not an aToken
 */
export function getAaveUnderlyingToken(aTokenAddress: string): string | null {
  const info = AAVE_ATOKENS_ARBITRUM[aTokenAddress.toLowerCase()];
  return info ? info.underlying : null;
}

/**
 * Get full aToken info (underlying, symbols)
 * Returns null if not an aToken
 */
export function getAaveTokenInfo(aTokenAddress: string): { underlying: string; symbol: string; underlyingSymbol: string } | null {
  return AAVE_ATOKENS_ARBITRUM[aTokenAddress.toLowerCase()] || null;
}
