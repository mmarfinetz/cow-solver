/**
 * OrderflowRecorder - Records CoW auction data for research & analysis
 *
 * This module captures:
 * 1. Raw auction data (orders, liquidity, prices)
 * 2. Solution outcomes (wins/losses via /notify)
 * 3. Derived metrics (token flows, liquidity utilization, etc.)
 *
 * Data is stored in SQLite for efficient querying and analysis.
 */

import * as fs from 'fs';
import * as path from 'path';
import { gzip } from 'zlib';
import { promisify } from 'util';
import { CoWAuction, CoWOrder, CoWLiquidity, CoWSolution } from '../types';
import logger from '../../utils/logger';

// Research data structures
export interface OrderRecord {
  auctionId: string;
  orderId: string; // uid
  timestamp: string;
  network: string;
  env: string;

  // Order details
  sellToken: string;
  buyToken: string;
  sellAmount: string;
  buyAmount: string;
  kind: 'sell' | 'buy';
  partiallyFillable: boolean;
  owner: string;
  receiver?: string;
  feeAmount: string;
  validTo: number;
  appData: string;

  // Derived
  tokenPair: string; // sorted: "0xA-0xB"
  estimatedUsdValue?: string;
}

export interface LiquidityRecord {
  auctionId: string;
  timestamp: string;
  network: string;

  // Pool details
  kind: string; // UniswapV3, BalancerV2, Curve, etc.
  address?: string;
  tokens: string[];
  reserves: string[];
  fee?: string;
  gasEstimate: string;

  // V3-specific
  sqrtPriceX96?: string;
  tick?: number;
  liquidity?: string;
}

export interface AuctionSummary {
  auctionId: string;
  timestamp: string;
  network: string;
  env: string;

  // Counts
  orderCount: number;
  liquidityCount: number;
  uniqueTokens: number;
  uniqueTokenPairs: number;

  // Derived
  totalSellVolumeUsd?: string;
  totalBuyVolumeUsd?: string;
  effectiveGasPrice: string;

  // Solving
  solveTimeMs?: number;
  solutionCount?: number;
  bestSolutionScore?: string;

  // Outcome (from /notify)
  outcome?: string; // 'success', 'timeout', 'simulationFailed', etc.
  won?: boolean;
}

export interface TokenFlowRecord {
  auctionId: string;
  timestamp: string;
  network: string;

  token: string;
  totalSellVolume: string;
  totalBuyVolume: string;
  netFlow: string; // positive = more buying, negative = more selling
  orderCount: number;
}

export interface OwnerRecord {
  owner: string;
  firstSeen: string;
  lastSeen: string;
  network: string;

  totalOrders: number;
  totalSellVolumeUsd: string;
  totalBuyVolumeUsd: string;
  uniqueTokenPairs: number;
  avgOrderSizeUsd: string;
}

/**
 * OrderflowRecorder - Main class for recording auction data
 */
export class OrderflowRecorder {
  private readonly dataDir: string;
  private readonly enabled: boolean;
  private writeQueue: Promise<void> = Promise.resolve();
  /** Save only the compressed auction, our solutions and the summary. */
  private readonly rawOnly = process.env.ORDERFLOW_RAW_ONLY === 'true';
  /** Stop recording at this size so a volume never fills up. */
  private readonly maxBytes = (Number(process.env.ORDERFLOW_MAX_MB) || 400) * 1024 * 1024;
  private bytesUsed = 0;
  private pending = 0;
  private full = false;

  // In-memory aggregates (for fast queries without reading files)
  private tokenPairCounts: Map<string, number> = new Map();
  private protocolCounts: Map<string, number> = new Map();
  private ownerCounts: Map<string, number> = new Map();
  private outcomeCounts: Map<string, number> = new Map();
  private totalAuctions = 0;
  private totalOrders = 0;

  constructor(dataDir = 'data/research') {
    this.dataDir = dataDir;
    this.enabled = process.env.ORDERFLOW_RESEARCH_ENABLED === 'true';

    if (this.enabled) {
      logger.info(`OrderflowRecorder enabled, writing to ${this.dataDir}`);
      this.ensureDirectories();
    }
  }

  /**
   * Record a complete auction with all derived data
   */
  recordAuction(
    auction: CoWAuction,
    network: string,
    env: string,
    solutions?: CoWSolution[],
    solveTimeMs?: number
  ): void {
    if (!this.enabled || this.full) return;
    // Auctions can hold thousands of orders. Skip one rather than queue without limit.
    if (this.pending >= 3) {
      logger.warn(`OrderflowRecorder busy, skipping auction ${auction.id}`);
      return;
    }

    const timestamp = new Date().toISOString();
    const date = timestamp.split('T')[0];

    // Extract and record orders
    const orders = auction.orders.map((order) =>
      this.extractOrderRecord(order, auction.id, timestamp, network, env)
    );

    // Extract and record liquidity
    const liquidity = auction.liquidity.map((liq) =>
      this.extractLiquidityRecord(liq, auction.id, timestamp, network)
    );

    // Compute token flows
    const tokenFlows = this.computeTokenFlows(orders, auction.id, timestamp, network);

    // Build auction summary
    const summary = this.buildAuctionSummary(
      auction,
      orders,
      liquidity,
      network,
      env,
      timestamp,
      solutions,
      solveTimeMs
    );

    // Update in-memory aggregates
    this.updateAggregates(orders, liquidity);

    this.pending++;
    this.queueWrite(async () => {
      try {
        const dir = path.join(this.dataDir, network, date, String(auction.id));
        const packed = await promisify(gzip)(JSON.stringify({ network, env, timestamp, solveTimeMs, auction, solutions }));
        if (this.bytesUsed + packed.length > this.maxBytes) {
          this.full = true;
          logger.warn(`OrderflowRecorder reached ${Math.round(this.maxBytes / 1048576)} MB, recording stopped`);
          return;
        }
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(path.join(dir, 'auction.raw.json.gz'), packed);
        this.bytesUsed += packed.length;
        if (this.rawOnly) await fs.promises.writeFile(path.join(dir, 'summary.json'), JSON.stringify(summary));
      } finally {
        this.pending--;
      }
    });
    if (this.rawOnly) return;

    // Queue async writes
    this.queueWrite(async () => {
      const auctionDir = path.join(this.dataDir, network, date, auction.id);
      await fs.promises.mkdir(auctionDir, { recursive: true });

      await Promise.all([
        fs.promises.writeFile(
          path.join(auctionDir, 'summary.json'),
          JSON.stringify(summary, null, 2)
        ),
        fs.promises.writeFile(
          path.join(auctionDir, 'orders.json'),
          JSON.stringify(orders, null, 2)
        ),
        fs.promises.writeFile(
          path.join(auctionDir, 'liquidity.json'),
          JSON.stringify(liquidity, null, 2)
        ),
        fs.promises.writeFile(
          path.join(auctionDir, 'token_flows.json'),
          JSON.stringify(tokenFlows, null, 2)
        ),
        solutions
          ? fs.promises.writeFile(
              path.join(auctionDir, 'solutions.json'),
              JSON.stringify(solutions, null, 2)
            )
          : Promise.resolve(),
      ]);
    });

    // Also append to daily CSVs for easy analysis
    this.appendToDailyCsv(date, network, summary, orders);
  }

  /**
   * Record outcome from /notify
   */
  recordOutcome(
    auctionId: string,
    solutionId: number,
    kind: string,
    network: string,
    env: string
  ): void {
    if (!this.enabled) return;

    const timestamp = new Date().toISOString();
    const date = timestamp.split('T')[0];

    // Update outcome counts
    this.outcomeCounts.set(kind, (this.outcomeCounts.get(kind) || 0) + 1);

    this.queueWrite(async () => {
      const auctionDir = path.join(this.dataDir, network, date, auctionId);
      const outcomePath = path.join(auctionDir, 'outcome.json');

      const outcome = {
        auctionId,
        solutionId,
        kind,
        timestamp,
        network,
        env,
        won: kind === 'success',
      };

      await fs.promises.mkdir(auctionDir, { recursive: true });
      await fs.promises.writeFile(outcomePath, JSON.stringify(outcome, null, 2));

      // Also append to outcomes CSV
      const outcomesCsv = path.join(this.dataDir, network, date, 'outcomes.csv');
      const csvLine = `${timestamp},${auctionId},${solutionId},${kind},${kind === 'success'}\n`;

      try {
        await fs.promises.appendFile(outcomesCsv, csvLine);
      } catch {
        // File might not exist, create with header
        const header = 'timestamp,auctionId,solutionId,kind,won\n';
        await fs.promises.writeFile(outcomesCsv, header + csvLine);
      }
    });
  }

  /**
   * Get research statistics
   */
  getStats(): ResearchStats {
    return {
      enabled: this.enabled,
      dataDir: this.dataDir,
      totalAuctions: this.totalAuctions,
      totalOrders: this.totalOrders,
      uniqueTokenPairs: this.tokenPairCounts.size,
      topTokenPairs: this.getTopN(this.tokenPairCounts, 10),
      protocolUsage: Object.fromEntries(this.protocolCounts),
      outcomeDistribution: Object.fromEntries(this.outcomeCounts),
      uniqueOwners: this.ownerCounts.size,
    };
  }

  // === Private methods ===

  private extractOrderRecord(
    order: CoWOrder,
    auctionId: string,
    timestamp: string,
    network: string,
    env: string
  ): OrderRecord {
    const tokens = [order.sellToken.toLowerCase(), order.buyToken.toLowerCase()].sort();
    const tokenPair = tokens.join('-');

    return {
      auctionId,
      orderId: order.uid,
      timestamp,
      network,
      env,
      sellToken: order.sellToken,
      buyToken: order.buyToken,
      sellAmount: order.sellAmount,
      buyAmount: order.buyAmount,
      kind: order.kind,
      partiallyFillable: order.partiallyFillable,
      owner: order.owner,
      receiver: order.receiver,
      feeAmount: order.feeAmount,
      validTo: order.validTo,
      appData: order.appData,
      tokenPair,
    };
  }

  private extractLiquidityRecord(
    liq: CoWLiquidity,
    auctionId: string,
    timestamp: string,
    network: string
  ): LiquidityRecord {
    return {
      auctionId,
      timestamp,
      network,
      kind: liq.kind,
      address: liq.address,
      tokens: liq.tokens,
      reserves: liq.reserves,
      fee: liq.fee,
      gasEstimate: liq.gasEstimate,
      sqrtPriceX96: (liq as any).sqrtPriceX96,
      tick: (liq as any).tick,
      liquidity: (liq as any).liquidity,
    };
  }

  private computeTokenFlows(
    orders: OrderRecord[],
    auctionId: string,
    timestamp: string,
    network: string
  ): TokenFlowRecord[] {
    const flows = new Map<
      string,
      { sellVolume: bigint; buyVolume: bigint; orderCount: number }
    >();

    for (const order of orders) {
      // Sell token flow
      const sellFlow = flows.get(order.sellToken) || {
        sellVolume: 0n,
        buyVolume: 0n,
        orderCount: 0,
      };
      sellFlow.sellVolume += BigInt(order.sellAmount);
      sellFlow.orderCount++;
      flows.set(order.sellToken, sellFlow);

      // Buy token flow
      const buyFlow = flows.get(order.buyToken) || {
        sellVolume: 0n,
        buyVolume: 0n,
        orderCount: 0,
      };
      buyFlow.buyVolume += BigInt(order.buyAmount);
      flows.set(order.buyToken, buyFlow);
    }

    return Array.from(flows.entries()).map(([token, flow]) => ({
      auctionId,
      timestamp,
      network,
      token,
      totalSellVolume: flow.sellVolume.toString(),
      totalBuyVolume: flow.buyVolume.toString(),
      netFlow: (flow.buyVolume - flow.sellVolume).toString(),
      orderCount: flow.orderCount,
    }));
  }

  private buildAuctionSummary(
    auction: CoWAuction,
    orders: OrderRecord[],
    liquidity: LiquidityRecord[],
    network: string,
    env: string,
    timestamp: string,
    solutions?: CoWSolution[],
    solveTimeMs?: number
  ): AuctionSummary {
    const uniqueTokens = new Set<string>();
    const uniquePairs = new Set<string>();

    for (const order of orders) {
      uniqueTokens.add(order.sellToken);
      uniqueTokens.add(order.buyToken);
      uniquePairs.add(order.tokenPair);
    }

    return {
      auctionId: auction.id,
      timestamp,
      network,
      env,
      orderCount: orders.length,
      liquidityCount: liquidity.length,
      uniqueTokens: uniqueTokens.size,
      uniqueTokenPairs: uniquePairs.size,
      effectiveGasPrice: auction.effectiveGasPrice,
      solveTimeMs,
      solutionCount: solutions?.length,
      bestSolutionScore: solutions?.[0]?.score,
    };
  }

  private updateAggregates(orders: OrderRecord[], liquidity: LiquidityRecord[]): void {
    this.totalAuctions++;
    this.totalOrders += orders.length;

    for (const order of orders) {
      // Token pair counts
      this.tokenPairCounts.set(
        order.tokenPair,
        (this.tokenPairCounts.get(order.tokenPair) || 0) + 1
      );

      // Owner counts
      this.ownerCounts.set(order.owner, (this.ownerCounts.get(order.owner) || 0) + 1);
    }

    for (const liq of liquidity) {
      // Protocol counts
      this.protocolCounts.set(liq.kind, (this.protocolCounts.get(liq.kind) || 0) + 1);
    }
  }

  private getTopN(map: Map<string, number>, n: number): Array<{ key: string; count: number }> {
    return Array.from(map.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([key, count]) => ({ key, count }));
  }

  private appendToDailyCsv(
    date: string,
    network: string,
    summary: AuctionSummary,
    orders: OrderRecord[]
  ): void {
    this.queueWrite(async () => {
      const dailyDir = path.join(this.dataDir, network, date);
      await fs.promises.mkdir(dailyDir, { recursive: true });

      // Auctions CSV
      const auctionsCsv = path.join(dailyDir, 'auctions.csv');
      const auctionLine = `${summary.timestamp},${summary.auctionId},${summary.orderCount},${summary.liquidityCount},${summary.uniqueTokens},${summary.uniqueTokenPairs},${summary.effectiveGasPrice},${summary.solveTimeMs || ''}\n`;

      try {
        await fs.promises.appendFile(auctionsCsv, auctionLine);
      } catch {
        const header =
          'timestamp,auctionId,orderCount,liquidityCount,uniqueTokens,uniqueTokenPairs,gasPrice,solveTimeMs\n';
        await fs.promises.writeFile(auctionsCsv, header + auctionLine);
      }

      // Orders CSV
      const ordersCsv = path.join(dailyDir, 'orders.csv');
      for (const order of orders) {
        const orderLine = `${order.timestamp},${order.auctionId},${order.orderId},${order.sellToken},${order.buyToken},${order.sellAmount},${order.buyAmount},${order.kind},${order.owner},${order.tokenPair}\n`;

        try {
          await fs.promises.appendFile(ordersCsv, orderLine);
        } catch {
          const header =
            'timestamp,auctionId,orderId,sellToken,buyToken,sellAmount,buyAmount,kind,owner,tokenPair\n';
          await fs.promises.writeFile(ordersCsv, header + orderLine);
        }
      }
    });
  }

  private queueWrite(fn: () => Promise<void>): void {
    this.writeQueue = this.writeQueue.then(fn).catch((err) => {
      logger.warn(`OrderflowRecorder write error: ${err.message}`);
    });
  }

  private async ensureDirectories(): Promise<void> {
    try {
      await fs.promises.mkdir(this.dataDir, { recursive: true });
      this.bytesUsed = await dirSize(this.dataDir);
    } catch (err) {
      logger.warn(`Failed to create research directory: ${(err as Error).message}`);
    }
  }
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    total += e.isDirectory() ? await dirSize(p) : (await fs.promises.stat(p)).size;
  }
  return total;
}

export interface ResearchStats {
  enabled: boolean;
  dataDir: string;
  totalAuctions: number;
  totalOrders: number;
  uniqueTokenPairs: number;
  topTokenPairs: Array<{ key: string; count: number }>;
  protocolUsage: Record<string, number>;
  outcomeDistribution: Record<string, number>;
  uniqueOwners: number;
}

// Singleton
export const orderflowRecorder = new OrderflowRecorder();
