/**
 * EXPANDED DEX pool addresses for comprehensive arbitrage testing
 * Includes top pools by liquidity across multiple DEXes and token pairs
 * Enables GA to discover complex multi-hop arbitrage opportunities
 */

export const MAJOR_POOLS = {
  // Uniswap V2 - Core pairs
  uniswapV2: {
    WETH_USDC: '0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc',
    WETH_DAI: '0xA478c2975Ab1Ea89e8196811F51A7B7Ade33eB11',
    USDC_DAI: '0xAE461cA67B15dc8dc81CE7615e0320dA1A9aB8D5',
    WETH_USDT: '0x0d4a11d5EEaaC28EC3F61d100daF4d40471f1852',
    WETH_WBTC: '0xBb2b8038a1640196FbE3e38816F3e67Cba72D940',
    // Additional high-liquidity V2 pairs for multi-hop
    DAI_USDT: '0xB20bd5D04BE54f870D5C0d3cA85d82b34B836405',
    USDC_USDT: '0x3041CbD36888bECc7bbCBc0045E3B1f144466f5f',
    WETH_MKR: '0xC2aDdA861F89bBB333c90c492cB837741916A225',
    WETH_LINK: '0xa2107FA5B38d9bbd2C461D6EDf11B11A50F6b974',
    WETH_UNI: '0xd3d2E2692501A5c9Ca623199D38826e513033a17',
    WETH_AAVE: '0xDFC14d2Af169B0D36C4EFF567Ada9b2E0CAE044f',
    WETH_SNX: '0x43AE24960e5534731Fc831386c07755A2dc33D47',
    WETH_CRV: '0x3dA1313aE46132A397D90d95B1424A9A7e3e0fCE',
    USDC_WBTC: '0x004375Dff511095CC5A197A54140a24eFEF3A416',
  },

  // Uniswap V3 - Multiple fee tiers for same pairs
  uniswapV3: {
    // WETH/USDC - all fee tiers
    WETH_USDC_3000: '0x8ad599c3A0ff1De082011EFDDc58f1908eb6e6D8', // 0.3%
    WETH_USDC_500: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640',  // 0.05%
    WETH_USDC_10000: '0x7BeA39867e4169DBe237d55C8242a8f2fcDcc387', // 1%
    // WETH/DAI - multiple fee tiers
    WETH_DAI_3000: '0xC2e9F25Be6257c210d7Adf0D4Cd6E3E881ba25f8', // 0.3%
    WETH_DAI_500: '0x60594a405d53811d3BC4766596EFD80fd545A270',  // 0.05%
    // Stablecoin pairs - tight spreads
    USDC_DAI_100: '0x5777d92f208679DB4b9778590Fa3CAB3aC9e2168',  // 0.01%
    USDC_USDT_100: '0x3416cF6C708Da44DB2624D63ea0AAef7113527C6', // 0.01%
    DAI_USDT_100: '0x6c6Bc977E13Df9b0de53b251522280BB72383700',  // 0.01%
    // WETH/WBTC
    WETH_WBTC_3000: '0xCBCdF9626bC03E24f779434178A73a0B4bad62eD', // 0.3%
    WETH_WBTC_500: '0x4585FE77225b41b697C938B018E2Ac67Ac5a20c0',  // 0.05%
    // Additional high-volume pairs
    WETH_USDT_3000: '0x4e68Ccd3E89f51C3074ca5072bbAC773960dFa36', // 0.3%
    WETH_LINK_3000: '0xa6Cc3C2531FdaA6Ae1A3CA84c2855806728693e8', // 0.3%
    WETH_UNI_3000: '0x1d42064Fc4Beb5F8aAF85F4617AE8b3b5B8Bd801',  // 0.3%
    WETH_MKR_3000: '0xe8c6c9227491C0a8156A0106A0204d881BB7E531',  // 0.3%
    USDC_WBTC_3000: '0x99ac8cA7087fA4A2A1FB6357269965A2014ABc35', // 0.3%
  },

  // Sushiswap - More pairs for cross-DEX arb
  sushiswap: {
    WETH_USDC: '0x397FF1542f962076d0BFE58eA045FfA2d347ACa0',
    WETH_DAI: '0xC3D03e4F041Fd4cD388c549Ee2A29a9E5075882f',
    WETH_USDT: '0x06da0fd433C1A5d7a4faa01111c044910A184553',
    WETH_WBTC: '0xCEfF51756c56CeFFCA006cD410B03FFC46dd3a58',
    DAI_USDT: '0xB055E0AFF3005f5a1500BEB58246Ed4A925C7cFe',
    WETH_LINK: '0xC40D16476380e4037e6b1A2594cAF6a6cc8Da967',
    WETH_UNI: '0xdafd66636e2561b0284edde37e42d192f2844d40',
    WETH_AAVE: '0xD75EA151a61d06868E31F8988D28DFE5E9df57B4',
    WETH_SNX: '0xA1d7b2d891e3A1f9eF4bBC5be20630C2FEB1c470',
  },

  // Curve - Stablecoin and crypto pools
  curve: {
    TRIPOOL: '0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7',     // DAI/USDC/USDT
    FRAXUSDC: '0xDcEF968d416a41Cdac0ED8702fAC8128A64241A2',    // FRAX/USDC
    SUSD_POOL: '0xA5407eAE9Ba41422680e2e00537571bcC53efBfD',   // DAI/USDC/USDT/sUSD
    LUSD_POOL: '0xEd279fDD11cA84bEef15AF5D39BB4d4bEE23F0cA',   // LUSD/3Crv
    MIM_POOL: '0x5a6A4D54456819380173272A5E8E9B9904BdF41B',    // MIM/3Crv
    TRICRYPTO2: '0xD51a44d3FaE010294C616388b506AcdA1bfAAE46',  // USDT/WBTC/WETH
    STETH_ETH: '0xDC24316b9AE028F1497c275EB9192a3Ea0f67022',   // stETH/ETH
  },

  // Balancer V2 - Weighted and stable pools
  balancer: {
    WETH_DAI: '0x0b09deA16768f0799065C475bE02919503cB2a35',    // 80 WETH / 20 DAI
    WETH_USDC: '0x96646936b91d6B9D7D0c47C496AfBF3D6ec7B6f8',   // 50 WETH / 50 USDC
    WETH_WBTC: '0xA6F548DF93de924d73be7D25dC02554c6bD66dB5',   // 50 WETH / 50 WBTC
    BB_A_USD: '0x7B50775383d3D6f0215A8F290f2C9e2eEBBEceb2',    // DAI/USDC/USDT stable
    WETH_BAL: '0x5c6Ee304399DBdB9C8Ef030aB642B10820DB8F56',    // 80 BAL / 20 WETH
  }
};

export const TOKENS = {
  WETH: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  USDC: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  DAI: '0x6B175474E89094C44Da98b954EedeAC495271d0F',
  USDT: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
  WBTC: '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599',
};

export const POOL_ABIS = {
  uniswapV2: [
    'function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
    'function token0() external view returns (address)',
    'function token1() external view returns (address)',
  ],
  uniswapV3: [
    'function slot0() external view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
    'function liquidity() external view returns (uint128)',
    'function token0() external view returns (address)',
    'function token1() external view returns (address)',
    'function fee() external view returns (uint24)',
  ],
  curve: [
    'function balances(uint256) external view returns (uint256)',
    'function coins(uint256) external view returns (address)',
    'function A() external view returns (uint256)',
  ],
  balancer: [
    'function getPoolId() external view returns (bytes32)',
    'function getVault() external view returns (address)',
  ]
};

export const BALANCER_VAULT = '0xBA12222222228d8Ba445958a75a0704d566BF2C8';
export const BALANCER_VAULT_ABI = [
  'function getPoolTokens(bytes32 poolId) external view returns (address[] tokens, uint256[] balances, uint256 lastChangeBlock)',
];
