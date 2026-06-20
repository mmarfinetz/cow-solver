/**
 * Aave V3 Protocol Configuration
 *
 * Contains pool addresses and aToken-to-underlying mappings for supported chains.
 * Used by the CoW solver to detect aTokens and build unwrap pre-interactions.
 */

/**
 * Aave V3 protocol configuration per chain
 */
export interface AaveConfig {
  /** Aave V3 Pool contract address */
  poolAddress: string;
  /** Map of aToken addresses (lowercase) to their underlying token addresses (lowercase) */
  aTokenMappings: { [aToken: string]: string };
}

/**
 * Arbitrum One Aave V3 Configuration
 * Pool: https://arbiscan.io/address/0x794a61358D6845594F94dc1DB02A252b5b4814aD
 */
export const ARBITRUM_AAVE_CONFIG: AaveConfig = {
  poolAddress: '0x794a61358D6845594F94dc1DB02A252b5b4814aD',
  aTokenMappings: {
    // aArbWETH -> WETH
    '0xe50fa9b3c56ffb159cb0fca61f5c9d750e8128c8': '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
    // aArbUSDC (native) -> USDC
    '0x724dc807b04555b71ed48a6896b6f41593b8c637': '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    // aArbUSDC.e (bridged) -> USDC.e
    '0x625e7708f30ca75bfd92586e17077590c60eb4cd': '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8',
    // aArbUSDT -> USDT
    '0x6ab707aca953edaefbc4fd23ba73294241490620': '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9',
    // aArbDAI -> DAI
    '0x82e64f49ed5ec1bc6e43dad4fc8af9bb3a2312ee': '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1',
    // aArbLINK -> LINK
    '0x191c10aa4af7c30e871e70c95db0e4eb77237530': '0xf97f4df75117a78c1a5a0dbb814af92458539fb4',
    // aArbWBTC -> WBTC
    '0x078f358208685046a11c85e8ad32895ded33a249': '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f',
    // aArbARB -> ARB
    '0x6533afac2e7bccb20dca161449a13a32d391fb00': '0x912ce59144191c1204e64559fe8253a0e49e6548',
    // aArbwstETH -> wstETH
    '0x513c7e3a9c69ca3e22550ef58ac1c0088e918fff': '0x5979d7b546e38e414f7e9822514be443a4800529',
    // aArbrETH -> rETH
    '0x8eb270e296023e9d92081fdf967ddd7878724424': '0xec70dcb4a1efa46b8f2d97c310c9c4790ba5ffa8',
    // aArbFRAX -> FRAX
    '0x38d693ce1df5aadf7bc62595a37d667ad57922e5': '0x17fc002b466eec40dae837fc4be5c67993ddbd6f',
    // aArbLUSD -> LUSD
    '0x8ffdf2de812095b1d19cb146e4c004587c0a0692': '0x93b346b6bc2548da6a1e7d98e9a421b42541425b',
    // aArbGMX -> GMX
    '0x8e7e9ea9023b81457ae7e6d2a51b003d421e5408': '0xfc5a1a6eb076a2c7ad06ed22c90d7e710e35ad0a',
    // aArbweETH -> weETH
    '0x7dfbb57c59234e3faa8c5e4b1c69e42f3226fcfe': '0x35751007a407ca6feffe80b3cb397736d2cf4dbe',
  }
};

/**
 * Ethereum Mainnet Aave V3 Configuration
 * Pool: https://etherscan.io/address/0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2
 */
export const MAINNET_AAVE_CONFIG: AaveConfig = {
  poolAddress: '0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2',
  aTokenMappings: {
    // To be populated when mainnet support is needed
  }
};

/**
 * Get Aave V3 config for a specific network
 * @param network Network name (arbitrum-one, mainnet, etc.)
 * @returns AaveConfig or null if network not supported
 */
export function getAaveConfig(network: string): AaveConfig | null {
  switch (network.toLowerCase()) {
    case 'arbitrum-one':
    case 'arbitrum':
      return ARBITRUM_AAVE_CONFIG;
    case 'mainnet':
    case 'ethereum':
      return MAINNET_AAVE_CONFIG;
    default:
      return null;
  }
}

/**
 * Aave V3 Pool ABI fragment for withdraw function
 *
 * function withdraw(address asset, uint256 amount, address to) external returns (uint256)
 * - asset: The underlying token address to withdraw
 * - amount: The amount of underlying to withdraw (use type(uint256).max for all)
 * - to: The address that will receive the underlying tokens
 */
export const AAVE_V3_POOL_ABI = [
  'function withdraw(address asset, uint256 amount, address to) external returns (uint256)'
];

/**
 * Gas estimate for Aave V3 withdraw operation (conservative)
 * Includes: aToken burn, underlying transfer, state updates
 */
export const AAVE_WITHDRAW_GAS_ESTIMATE = 200000;

/**
 * CoW Protocol Settlement contract address (same across all networks)
 */
export const COW_SETTLEMENT_ADDRESS = '0x9008D19f58AAbD9eD0D60971565AA8510560ab41';
