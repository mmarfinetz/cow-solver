/**
 * Aave aToken Detection and Unwrapping Utilities
 *
 * Provides functions to detect if a token is an Aave aToken and build
 * pre-interactions for unwrapping aTokens to their underlying tokens.
 */

import { BigNumber, ethers } from 'ethers';
import {
  getAaveConfig,
  AAVE_V3_POOL_ABI,
  AAVE_WITHDRAW_GAS_ESTIMATE,
  COW_SETTLEMENT_ADDRESS
} from '../../config/aave';
import { CoWCustomInteractionWire } from '../types';
import logger from '../../utils/logger';

/**
 * Result of aToken detection
 */
export interface ATokenDetectionResult {
  /** Whether the token is a known Aave aToken */
  isAToken: boolean;
  /** The underlying token address (if aToken detected) */
  underlyingToken?: string;
  /** The Aave V3 Pool address for this chain (if aToken detected) */
  aavePoolAddress?: string;
}

/**
 * Check if a token is an Aave aToken and get its underlying token
 *
 * @param tokenAddress The token address to check
 * @param network The network name (e.g., 'arbitrum-one')
 * @returns Detection result with underlying token info if found
 */
export function detectAToken(tokenAddress: string, network: string): ATokenDetectionResult {
  const aaveConfig = getAaveConfig(network);

  if (!aaveConfig) {
    return { isAToken: false };
  }

  const normalizedAddress = tokenAddress.toLowerCase();
  const underlyingToken = aaveConfig.aTokenMappings[normalizedAddress];

  if (underlyingToken) {
    return {
      isAToken: true,
      underlyingToken: underlyingToken.toLowerCase(),
      aavePoolAddress: aaveConfig.poolAddress
    };
  }

  return { isAToken: false };
}

/**
 * Build a pre-interaction for Aave V3 withdraw
 *
 * The withdraw function signature:
 *   function withdraw(address asset, uint256 amount, address to) external returns (uint256)
 *
 * This pre-interaction will:
 * 1. Burn the aTokens from the settlement contract
 * 2. Transfer the underlying tokens to the settlement contract
 *
 * @param underlyingToken The underlying token to withdraw (asset)
 * @param amount The amount of aTokens to withdraw (1:1 ratio with underlying)
 * @param aavePoolAddress The Aave V3 Pool contract address
 * @param aTokenAddress The aToken being unwrapped
 * @returns CoWCustomInteractionWire for the pre-interaction
 */
export function buildAaveWithdrawPreInteraction(
  underlyingToken: string,
  amount: BigNumber,
  aavePoolAddress: string,
  aTokenAddress: string
): CoWCustomInteractionWire {
  // Encode the withdraw call
  // withdraw(address asset, uint256 amount, address to)
  const poolInterface = new ethers.utils.Interface(AAVE_V3_POOL_ABI);
  const callData = poolInterface.encodeFunctionData('withdraw', [
    underlyingToken,          // asset: the underlying token address
    amount,                   // amount: how much to withdraw
    COW_SETTLEMENT_ADDRESS    // to: send to settlement contract
  ]);

  logger.info('Built Aave withdraw pre-interaction', {
    aToken: aTokenAddress.slice(-8),
    underlying: underlyingToken.slice(-8),
    amount: amount.toString(),
    pool: aavePoolAddress.slice(-8)
  });

  return {
    kind: 'custom',
    internalize: false,
    target: aavePoolAddress,
    value: '0',
    callData,
    // Input: the aToken that settlement contract holds
    inputs: [{ token: aTokenAddress, amount: amount.toString() }],
    // Output: the underlying token we get from withdraw (1:1 ratio for aTokens)
    outputs: [{ token: underlyingToken, amount: amount.toString() }],
    // Aave Pool needs allowance to burn the aTokens
    allowances: [
      {
        token: aTokenAddress,
        spender: aavePoolAddress,
        amount: amount.toString()
      }
    ]
  };
}

/**
 * Get gas estimate for Aave withdraw operation
 * @returns Gas estimate in gas units
 */
export function getAaveWithdrawGasEstimate(): number {
  return AAVE_WITHDRAW_GAS_ESTIMATE;
}
