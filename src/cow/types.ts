import { BigNumber } from 'ethers';

/**
 * Token metadata provided by CoW Protocol in auctions
 * Used for pricing, internalization (CIP-2), and scoring
 */
export interface CoWTokenInfo {
  decimals: number;
  alias?: string;
  /** WETH-normalized reference price for scoring */
  referencePrice?: string;
  /** Internal settlement buffer balance - for CIP-2 internalization */
  availableBalance?: string;
  /** Whether token can be internalized (CIP-2) */
  trusted?: boolean;
  /** External price (alternative field name) */
  externalPrice?: string;
  /** Symbol (if provided) */
  symbol?: string;
}

export interface CoWAuction {
  id: string;
  orders: CoWOrder[];
  liquidity: CoWLiquidity[];
  effectiveGasPrice: string;
  deadline: string;
  surplus_capturing_jit_order_owners: string[];
  /** Token metadata indexed by address - contains prices, balances, trust status */
  tokens?: { [address: string]: CoWTokenInfo };
}

export interface CoWOrder {
  uid: string;
  sellToken: string;
  buyToken: string;
  sellAmount: string;
  buyAmount: string;
  kind: 'sell' | 'buy';
  partiallyFillable: boolean;
  validTo: number;
  appData: string;
  feeAmount: string;
  receiver?: string;
  owner: string;
  sellTokenBalance: 'erc20' | 'internal' | 'external';
  buyTokenBalance: 'erc20' | 'internal';
}

export interface CoWLiquidity {
  kind: string; // "UniswapV2", "ConstantProduct", "WeightedProduct", "Stable", "ConcentratedLiquidity"
  tokens: string[];
  reserves: string[];
  router: string;
  gasEstimate: string;
  address?: string;
  fee?: string;
  weights?: string[]; // For Balancer
  amplificationParameter?: string; // For Curve

  // UniswapV3 / ConcentratedLiquidity fields
  /** Current sqrt price as Q64.96 fixed point */
  sqrtPriceX96?: string;
  /** Current tick index */
  tick?: number;
  /** Active liquidity at current tick */
  liquidity?: string;
  /** Tick data for accurate swaps (optional - subset of ticks around current) */
  ticks?: Array<{
    index: number;
    liquidityNet: string;
    liquidityGross?: string;
  }>;
  /** Tick index to liquidity change, as CoW's driver sends it. */
  liquidityNet?: Record<string, string>;

  /**
   * Index into auction.liquidity[] array.
   * Used to emit CoWLiquidityInteractionWire with correct `id` field.
   * Set during normalization in ApiLiquidityNormalizer.
   */
  auctionLiquidityIndex?: number;
}

/**
 * Wire format for CoW Protocol API - MUST match OpenAPI spec exactly
 * Do NOT add fields that aren't in the spec
 */
export interface CoWSolutionWire {
  id: number;
  prices: { [token: string]: string };
  trades: CoWTradeWire[];
  interactions: CoWInteractionWire[];
  preInteractions?: CoWInteractionWire[];
  postInteractions?: CoWInteractionWire[];
  gas?: number;
  // NOTE: 'score' is NOT part of wire format - CoW Protocol calculates it
}

export interface CoWTradeWire {
  kind: 'fulfillment' | 'jit';
  order: string; // UID
  executedAmount: string;
  fee?: string;
}

/**
 * Wire format for liquidity interaction
 * id is REQUIRED and must be the index into auction.liquidity array
 */
export interface CoWLiquidityInteractionWire {
  kind: 'liquidity';
  internalize: boolean;
  id: number;  // Required: index into auction.liquidity array
  inputToken: string;
  outputToken: string;
  inputAmount: string;
  outputAmount: string;
}

/**
 * Wire format for custom interaction (direct contract call)
 */
export interface CoWCustomInteractionWire {
  kind: 'custom';
  internalize: boolean;
  target: string;
  value: string;
  callData: string;
  inputs: Array<{ token: string; amount: string }>;
  outputs: Array<{ token: string; amount: string }>;
  allowances?: Array<{ token: string; spender: string; amount: string }>;
}

export type CoWInteractionWire = CoWLiquidityInteractionWire | CoWCustomInteractionWire;

/**
 * Internal solution type with extra fields for logging/debugging
 * Strip these before sending to CoW Protocol
 */
export interface CoWSolution extends Omit<CoWSolutionWire, 'interactions'> {
  interactions: CoWInteractionWire[];
  // Internal fields - NOT sent to CoW
  score?: string;
  internalScore?: {
    solverSurplus: string;
    riskAdjusted?: string;
  };
}

// Legacy aliases for backward compatibility
export type CoWTrade = CoWTradeWire;
export type CoWInteraction = CoWInteractionWire;

export interface SolverResponse {
  solutions: CoWSolutionWire[];
}

/**
 * Strip internal fields and return wire-format response
 * Only include optional fields if they have values (avoid sending undefined/null)
 */
export function toWireResponse(solutions: CoWSolution[]): SolverResponse {
  return {
    solutions: solutions.map(sol => {
      const wireSolution: CoWSolutionWire = {
        id: sol.id,
        prices: sol.prices,
        trades: sol.trades,
        interactions: sol.interactions,
      };

      // Only include optional fields if defined
      if (sol.preInteractions && sol.preInteractions.length > 0) {
        wireSolution.preInteractions = sol.preInteractions;
      }
      if (sol.postInteractions && sol.postInteractions.length > 0) {
        wireSolution.postInteractions = sol.postInteractions;
      }
      if (sol.gas !== undefined) {
        wireSolution.gas = sol.gas;
      }

      // Explicitly exclude: score, internalScore, debug, etc.
      return wireSolution;
    })
  };
}