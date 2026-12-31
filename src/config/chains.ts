/**
 * Multi-chain configuration for CoW Protocol Solver
 * Supports Ethereum Mainnet and Arbitrum
 */

export interface ChainConfig {
  chainId: number;
  name: string;
  rpcUrl: string;
  tokens: {
    WETH: string;
    USDC: string;
    USDT: string;
    DAI: string;
  };
  dexes: {
    [dexName: string]: {
      factory: string;
      router: string;
      fee: number; // basis points
    };
  };
  v3Dexes?: {
    [dexName: string]: {
      factory: string;
      quoter: string;
      quoterV2?: string;
      router?: string;
      swapRouter02?: string;
      positionManager?: string;
      feeTiers: number[]; // basis points
    };
  };
  clmmDexes?: {
    [dexName: string]: {
      type: 'algebra' | 'uniswap-v3';
      factory: string;
      quoter: string;
      router?: string;
      positionManager?: string;
    };
  };
  nonStandardDexes?: {
    balancer?: {
      vault: string;
      helpers?: string;
    };
    curve?: {
      addressProvider: string;
      tricryptoFactory?: string;
      registry?: string;
    };
    traderJoeLB?: {
      factory: string;
      router: string;
    };
    wombat?: {
      router: string;
      core: string;
      mainPool: string;
      wormholeAdaptor?: string;
    };
    shellProtocol?: {
      ocean: string;
      pools: { [poolName: string]: string };
    };
    antfarm?: {
      factory: string;
      router: string;
      position?: string;
      token?: string;
    };
  };
}

// Ethereum Mainnet Configuration
export const MAINNET_CONFIG: ChainConfig = {
  chainId: 1,
  name: 'mainnet',
  rpcUrl: process.env.ETHEREUM_RPC_URL || '',
  tokens: {
    WETH: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    USDC: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    USDT: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    DAI: '0x6B175474E89094C44Da98b954EedeAC495271d0F'
  },
  dexes: {
    UniswapV2: {
      factory: '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f',
      router: '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D',
      fee: 300
    },
    SushiSwap: {
      factory: '0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac',
      router: '0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F',
      fee: 300
    }
  }
};

// Arbitrum One Configuration
export const ARBITRUM_CONFIG: ChainConfig = {
  chainId: 42161,
  name: 'arbitrum',
  rpcUrl: process.env.ARBITRUM_RPC_URL || process.env.ETHEREUM_RPC_URL || 'https://arb1.arbitrum.io/rpc',
  tokens: {
    WETH: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',    // USDC (native)
    USDT: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
    DAI: '0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1'
  },
  dexes: {
    // V2-style AMMs (most compatible with current infrastructure)
    UniswapV2: {
      factory: '0xf1D7CC64Fb4452F05c498126312eBE29f30Fbcf9',  // Uniswap V2
      router: '0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24',
      fee: 300
    },
    SushiSwapV2: {
      factory: '0xc35dadb65012ec5796536bd9864ed8773abc74c4',  // SushiSwap V2
      router: '0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506',
      fee: 300
    },
    CamelotV2: {
      factory: '0x6EcCab422D763aC031210895C81787E87B43A652',  // Camelot V2
      router: '0xc873fEcbd354f5A56E00E710B90EF4201db2448d',
      fee: 300
    },
    PancakeSwapV2: {
      factory: '0x02a84c1b3BBD7401a5f7fa98a384EBC70bB5749E',  // PancakeSwap V2
      router: '0x8cFe327CEc66d1C090Dd72bd0FF11d690C33a2Eb',
      fee: 250
    },
    ZyberswapV2: {
      factory: '0xaC2ee06A14c52570Ef3B9812Ed240BCe359772e7',  // Zyberswap V2
      router: '0x16e71B13fE6079B4312063F7E81F76d165Ad32Ad',
      fee: 250
    },
    TraderJoeV1: {
      factory: '0xaE4EC9901c3076D0DdBe76A520F9E90a6227aCB7',  // Trader Joe V1
      router: '0xbeE5c10Cf6E4F68f831E11C1D9E59B43560B3642',
      fee: 300
    },
    RamsesLegacy: {
      factory: '0xc2eeea673141f3f992ea03353510266f0a14f8a6',  // Ramses Legacy V2
      router: '0xAAA87963EFeB6f7E0a2711F397663105Acb1805e',
      fee: 25
    },
    ChronosV2: {
      factory: '0xCe9240869391928253Ed9cc9Bcb8cb98CB5B0722',  // Chronos pairFactory
      router: '0xE708aA9E887980750C040a6A2Cb901c37Aa34f3b',
      fee: 25
    },
    SolidLizard: {
      factory: '0x0EFc2D2D054383462F2cD72eA2526Ef7687E1016',  // SolidLizard
      router: '0xF26515D5482e2C2FD237149bF6A653dA4794b3D0',
      fee: 25
    }
  },
  v3Dexes: {
    UniswapV3: {
      factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
      quoter: '0xb27308f9F90D607463bb33eA1BeBb41C27CE5AB6',
      quoterV2: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e',
      router: '0xE592427A0AEce92De3Edee1F18E0157C05861564',
      swapRouter02: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45',
      positionManager: '0xC36442b4a4522E871399CD717aBDD847Ab11FE88',
      feeTiers: [100, 500, 3000, 10000]
    },
    PancakeSwapV3: {
      factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
      quoter: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997',  // QuoterV2
      quoterV2: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997',
      router: '0x1b81D678ffb9C0263b24A97847620C99d213eB14',
      positionManager: '0x46A15B0b27311cedF172AB29E4f4766fbE7F4364',
      feeTiers: [100, 500, 2500, 10000]
    }
  },
  clmmDexes: {
    CamelotV3: {
      type: 'algebra',
      factory: '0x1a3c9B1d2F0529D97f2afC5136Cc23e58f1FD35B',
      quoter: '0x0Fc73040b26E9bC8514fA028D998E73A254Fa76E',
      router: '0x1F721E2E82F6676FCE4eA07A5958cF098D339e18',
      positionManager: '0x00c7f3082833e796A5b3e4Bd59f6642FF44DCD15'
    },
    CamelotV4: {
      type: 'algebra',
      factory: '0xBefC4b405041c5833f53412fF997ed2f697a2f37',
      quoter: '0xFe24b2cDfF01B644995bc248bA8497467d688F7B',
      router: '0x4ee15342d6Deb297c3A2aA7CFFd451f788675F53',
      positionManager: '0xA602E7195fcC9364210181DffA33482B5adCE9d8'
    },
    ZyberswapV3: {
      type: 'algebra',
      factory: '0x9C2ABD632771b433E5E7507BcaA41cA3b25D8544',
      quoter: '0xAeD211346Fa2E6A5063b4f273BCf7DDbD0368d62',
      router: '0xFa58b8024B49836772180f2Df902f231ba712F72',
      positionManager: '0xCB0347cc2c07f827Fdd49eD86Ee867A754b647DC'
    }
  },
  nonStandardDexes: {
    balancer: {
      vault: '0xBA12222222228d8Ba445958a75a0704d566BF2C8',
      helpers: '0x77d46184d22CA6a3726a2F500c776767b6A3d6Ab'
    },
    curve: {
      addressProvider: '0x0000000022D53366457F9d5E68Ec105046FC4383',
      tricryptoFactory: '0xbC0797015fcFc47d9C1856639CaE50D0e69FbEE8'
    },
    traderJoeLB: {
      factory: '0x8e42f2F4101563bF679975178e880FD87d3eFd4e',  // LB Factory v2.1
      router: '0xb4315e873dBcf96Ffd0acd8EA43f689D8c20fB30'    // LB Router v2.1
    },
    wombat: {
      router: '0xc4B2F992496376C6127e73F1211450322E580668',
      core: '0xae5E8171707d1eF76208700555a32F572A5ECBdC',
      mainPool: '0xc6bc781E20f9323012F6e422bdf552Ff06bA6CD1',
      wormholeAdaptor: '0xdAA1918e5C8Ed59C9889adb171F0ef7a09170211'
    },
    shellProtocol: {
      ocean: '0x96B4f4E401cCD70Ec850C1CF8b405Ad58FD5fB7a',
      pools: {
        'shell+eth': '0xC32A9fC5665aFFCe85CF043472F718029577F7E0',
        'dai+usdc': '0x96C7dC9d473e621a1e3968Cb862803EAEDe21888',
        'usdt+usdc': '0x0cb736ea2AD425221c368407CAAFDD323b7bDc83',
        'stablepool': '0x4f9d367636d5d2056f848803C11872Fdbc2afc47',
        'eth+usd': '0xa2dB39e781A5Eee0EAA625dace6F097c17dfF7Ea',
        'wbtc+usd': '0x3402D87DF0817b2A96b210b8873d33dD979C8D19',
        'wsteth+eth': '0x2EaB95A938d1fAbb1b62132bDB0C5A2405a57887',
        'arb+eth': '0xA16F40437213020A167c230E4667ff8f13640f75',
        'toucoin+eth': '0x81F6F6664E8Ece1E81bc9097084373c1dDDb8Daa',
        'magic+eth': '0x0699645f2fd448398272ae07f82eee8d0388de1c',
        'smolpool': '0x6896177ee52659f22a87b180e8fcb2c850a7427e',
        'reuni+eth': '0x3917c74FDeC42071E29461c849bceB81cBC3059c',
        'stg+eth': '0xe043EB17Cc12C3fD4f5EaC765D0f1b965975F470'
      }
    },
    antfarm: {
      factory: '0x61f4ECD130291e5D5D7809A112f9F9081b8Ed3A5',
      router: '0x1272BA8C0BD855Ff15C4B29bAD660E6F154Fca28',
      position: '0x15b1954FabFf96f7e9231A7CA3976595095537B5',
      token: '0xFB9fbcB328317123f5275CDA30b6589d5841216B'
    }
  }
};

// Get current chain config based on CHAIN_ID env variable
export function getChainConfig(): ChainConfig {
  const chainId = parseInt(process.env.CHAIN_ID || '1');
  
  switch (chainId) {
    case 42161:
      return ARBITRUM_CONFIG;
    case 1:
      return MAINNET_CONFIG;
    default:
      return MAINNET_CONFIG;
  }
}

// Export current chain config
export const CURRENT_CHAIN = getChainConfig();

// Helper to get token address for current chain
export function getTokenAddress(symbol: 'WETH' | 'USDC' | 'USDT' | 'DAI'): string {
  return CURRENT_CHAIN.tokens[symbol];
}

// Helper to check if we're on Arbitrum
export function isArbitrum(): boolean {
  return CURRENT_CHAIN.chainId === 42161;
}

// Helper to check if we're on mainnet
export function isMainnet(): boolean {
  return CURRENT_CHAIN.chainId === 1;
}

