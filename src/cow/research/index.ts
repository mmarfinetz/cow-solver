/**
 * CoW Orderflow Research Module
 *
 * This module provides tools for recording and analyzing CoW auction data.
 *
 * Enable recording with:
 *   ORDERFLOW_RESEARCH_ENABLED=true
 *
 * Run analysis with:
 *   npm run cow:research
 *
 * Data is stored in:
 *   data/research/{network}/{YYYY-MM-DD}/{auctionId}/
 */

export {
  OrderflowRecorder,
  orderflowRecorder,
  isOutcome,
  OrderRecord,
  LiquidityRecord,
  AuctionSummary,
  TokenFlowRecord,
  OwnerRecord,
  ResearchStats,
} from './OrderflowRecorder';
