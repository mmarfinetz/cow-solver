import { BigNumber } from 'ethers';
import logger from '../../utils/logger';

interface Pool {
  address: string;
  token0: string;
  token1: string;
  reserve0?: string;
  reserve1?: string;
  protocol?: string;
}

interface PoolScore {
  address: string;
  liquidityScore: number;
  betweennessScore: number;
  hubConnectivity: number;
  combinedScore: number;
  connectsIsolatedToken: boolean;
}

interface TokenNode {
  address: string;
  poolCount: number;
  isHub: boolean;
  connectedTokens: Set<string>;
}

/**
 * Graph-based pool analysis for optimal liquidity coverage
 * 
 * Instead of just selecting top pools by liquidity, this analyzer:
 * 1. Identifies hub tokens (WETH, USDC, etc.)
 * 2. Calculates betweenness centrality (which pools are critical bridges)
 * 3. Scores pools by: liquidity × connectivity × hub_bonus
 * 4. Ensures every token has at least 1 path to a hub token
 * 
 * Result: Better token coverage with same number of cached pools
 */
export class GraphAnalyzer {
  // Hub tokens on Arbitrum - these are the most connected tokens
  private static readonly HUB_TOKENS = new Set([
    '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', // WETH
    '0xaf88d065e77c8cc2239327c5edb3a432268e5831', // USDC
    '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', // USDC.e
    '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', // USDT
    '0x912ce59144191c1204e64559fe8253a0e49e6548', // ARB
    '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f', // WBTC
    '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1', // DAI
  ].map(addr => addr.toLowerCase()));

  private tokenGraph: Map<string, TokenNode> = new Map();
  private pools: Pool[] = [];

  /**
   * Analyze pool index and return optimized pool selection
   * 
   * @param pools All available pools from pool index
   * @param targetCount How many pools to select (e.g., 8000)
   * @returns Prioritized list of pool addresses
   */
  analyzeAndPrioritize(pools: Pool[], targetCount: number): string[] {
    this.pools = pools;
    const startTime = Date.now();

    logger.info('🔍 Starting graph-based pool analysis', {
      totalPools: pools.length,
      targetCount,
    });

    // Step 1: Build token graph
    this.buildTokenGraph(pools);

    // Step 2: Identify hub tokens (update if more than our hardcoded list)
    const hubTokens = this.identifyHubTokens();

    // Step 3: Score each pool
    const poolScores = this.scoreAllPools(pools, hubTokens);

    // Step 4: Select pools to maximize coverage
    const selectedPools = this.selectOptimalPools(poolScores, hubTokens, targetCount);

    const elapsed = Date.now() - startTime;
    logger.info('✅ Graph analysis complete', {
      elapsed,
      poolsSelected: selectedPools.length,
      tokensInGraph: this.tokenGraph.size,
      hubTokens: hubTokens.size,
    });

    return selectedPools;
  }

  /**
   * Build token connectivity graph
   */
  private buildTokenGraph(pools: Pool[]): void {
    for (const pool of pools) {
      const token0 = pool.token0.toLowerCase();
      const token1 = pool.token1.toLowerCase();

      // Add token0
      if (!this.tokenGraph.has(token0)) {
        this.tokenGraph.set(token0, {
          address: token0,
          poolCount: 0,
          isHub: GraphAnalyzer.HUB_TOKENS.has(token0),
          connectedTokens: new Set(),
        });
      }

      // Add token1
      if (!this.tokenGraph.has(token1)) {
        this.tokenGraph.set(token1, {
          address: token1,
          poolCount: 0,
          isHub: GraphAnalyzer.HUB_TOKENS.has(token1),
          connectedTokens: new Set(),
        });
      }

      // Add edges
      const node0 = this.tokenGraph.get(token0)!;
      const node1 = this.tokenGraph.get(token1)!;

      node0.poolCount++;
      node1.poolCount++;
      node0.connectedTokens.add(token1);
      node1.connectedTokens.add(token0);
    }

    logger.debug('Token graph built', {
      tokens: this.tokenGraph.size,
      pools: pools.length,
    });
  }

  /**
   * Identify hub tokens (high connectivity)
   * Auto-detect additional hubs beyond hardcoded list
   */
  private identifyHubTokens(): Set<string> {
    const hubs = new Set(GraphAnalyzer.HUB_TOKENS);

    // Find tokens with >50 pools (likely hubs)
    for (const [tokenAddr, node] of this.tokenGraph) {
      if (node.poolCount >= 50) {
        hubs.add(tokenAddr);
        node.isHub = true;
      }
    }

    logger.debug('Hub tokens identified', {
      hardcoded: GraphAnalyzer.HUB_TOKENS.size,
      autoDetected: hubs.size - GraphAnalyzer.HUB_TOKENS.size,
      total: hubs.size,
    });

    return hubs;
  }

  /**
   * Score each pool by connectivity + liquidity
   * 
   * Scoring formula:
   * score = liquidity × connectivity_multiplier
   * 
   * connectivity_multiplier:
   * - Hub-to-hub: 5x (important but already well-covered)
   * - Hub-to-token: 100x (CRITICAL - bridges exotic tokens to liquidity)
   * - Token-to-token: 1x (low priority unless high liquidity)
   * - Isolated token bridge: 500x (connects previously disconnected components)
   */
  private scoreAllPools(pools: Pool[], hubTokens: Set<string>): PoolScore[] {
    const scores: PoolScore[] = [];

    for (const pool of pools) {
      const token0 = pool.token0.toLowerCase();
      const token1 = pool.token1.toLowerCase();

      const node0 = this.tokenGraph.get(token0);
      const node1 = this.tokenGraph.get(token1);

      if (!node0 || !node1) continue;

      // Calculate liquidity score (use reserves if available)
      const reserve0 = pool.reserve0 ? BigInt(pool.reserve0) : 0n;
      const reserve1 = pool.reserve1 ? BigInt(pool.reserve1) : 0n;
      const totalLiquidity = reserve0 + reserve1;
      const liquidityScore = Number(totalLiquidity / 1000000n); // Scale down to prevent overflow

      // Determine pool type
      const isHub0 = hubTokens.has(token0);
      const isHub1 = hubTokens.has(token1);
      const isHubToHub = isHub0 && isHub1;
      const isHubToToken = (isHub0 && !isHub1) || (!isHub0 && isHub1);
      const isTokenToToken = !isHub0 && !isHub1;

      // Check if this pool connects an isolated token (connectivity = 1)
      const connectsIsolatedToken = node0.poolCount === 1 || node1.poolCount === 1;

      // Calculate connectivity multiplier
      let connectivityMultiplier = 1;

      if (connectsIsolatedToken) {
        // HIGHEST PRIORITY: This is the ONLY pool for a token!
        connectivityMultiplier = 500;
      } else if (isHubToToken) {
        // CRITICAL: Bridges between hub and non-hub tokens
        connectivityMultiplier = 100;
      } else if (isHubToHub) {
        // Important but usually well-covered
        connectivityMultiplier = 5;
      } else {
        // Token-to-token: low priority unless very high liquidity
        connectivityMultiplier = 1;
      }

      // Calculate betweenness (simplified - how many tokens this pool connects)
      const betweennessScore = node0.connectedTokens.size + node1.connectedTokens.size;

      // Combined score
      const combinedScore = liquidityScore * connectivityMultiplier + betweennessScore * 1000;

      scores.push({
        address: pool.address,
        liquidityScore,
        betweennessScore,
        hubConnectivity: connectivityMultiplier,
        combinedScore,
        connectsIsolatedToken,
      });
    }

    return scores;
  }

  /**
   * Select optimal pool set to maximize coverage
   * 
   * Strategy:
   * 1. Include ALL pools for isolated tokens (connectivity = 1)
   * 2. Include hub-to-token bridge pools
   * 3. Fill remaining with highest-scored pools
   */
  private selectOptimalPools(
    poolScores: PoolScore[],
    hubTokens: Set<string>,
    targetCount: number
  ): string[] {
    // Sort by combined score (descending)
    const sorted = [...poolScores].sort((a, b) => b.combinedScore - a.combinedScore);

    // Phase 1: Force-include isolated token pools (critical for connectivity)
    const isolatedPools = sorted.filter(p => p.connectsIsolatedToken);
    const selected = new Set<string>(isolatedPools.map(p => p.address));

    logger.info('Phase 1: Selected isolated token pools', {
      count: selected.size,
      remaining: targetCount - selected.size,
    });

    // Phase 2: Force-include hub-to-token bridges (next priority)
    const bridgePools = sorted.filter(p => p.hubConnectivity >= 100 && !selected.has(p.address));
    for (const pool of bridgePools) {
      if (selected.size >= targetCount) break;
      selected.add(pool.address);
    }

    logger.info('Phase 2: Selected hub bridge pools', {
      count: selected.size,
      remaining: targetCount - selected.size,
    });

    // Phase 3: Fill remaining with highest-scored pools
    for (const pool of sorted) {
      if (selected.size >= targetCount) break;
      if (!selected.has(pool.address)) {
        selected.add(pool.address);
      }
    }

    logger.info('Phase 3: Filled remaining slots', {
      finalCount: selected.size,
      target: targetCount,
    });

    // Log coverage stats
    this.logCoverageStats(Array.from(selected));

    return Array.from(selected);
  }

  /**
   * Log coverage statistics
   */
  private logCoverageStats(selectedPools: string[]): void {
    const selectedSet = new Set(selectedPools);
    const tokenCoverage = new Map<string, number>();

    // Count how many selected pools each token appears in
    for (const pool of this.pools) {
      if (!selectedSet.has(pool.address)) continue;

      const token0 = pool.token0.toLowerCase();
      const token1 = pool.token1.toLowerCase();

      tokenCoverage.set(token0, (tokenCoverage.get(token0) || 0) + 1);
      tokenCoverage.set(token1, (tokenCoverage.get(token1) || 0) + 1);
    }

    // Analyze coverage
    const tokensWithNoRoutes = Array.from(this.tokenGraph.keys()).filter(
      t => !tokenCoverage.has(t)
    );
    const tokensWithOneRoute = Array.from(tokenCoverage.entries()).filter(
      ([_, count]) => count === 1
    );
    const tokensWithManyRoutes = Array.from(tokenCoverage.entries()).filter(
      ([_, count]) => count >= 10
    );

    logger.info('📊 Graph coverage analysis', {
      totalTokens: this.tokenGraph.size,
      tokensWithNoRoutes: tokensWithNoRoutes.length,
      tokensWithConnectivity1: tokensWithOneRoute.length,
      tokensWithConnectivity10Plus: tokensWithManyRoutes.length,
      avgConnectivity: (
        Array.from(tokenCoverage.values()).reduce((a, b) => a + b, 0) / tokenCoverage.size
      ).toFixed(2),
    });

    if (tokensWithNoRoutes.length > 0) {
      logger.warn(`⚠️ ${tokensWithNoRoutes.length} tokens have NO routes in selected pools`, {
        sample: tokensWithNoRoutes.slice(0, 5),
      });
    }
  }

  /**
   * Get token graph statistics
   */
  getGraphStats(): {
    totalTokens: number;
    hubTokens: number;
    avgPoolsPerToken: number;
    maxPoolsPerToken: number;
    tokensWithOnePool: number;
  } {
    const hubCount = Array.from(this.tokenGraph.values()).filter(n => n.isHub).length;
    const poolCounts = Array.from(this.tokenGraph.values()).map(n => n.poolCount);
    const avgPools = poolCounts.reduce((a, b) => a + b, 0) / poolCounts.length;
    const maxPools = Math.max(...poolCounts);
    const tokensWithOne = poolCounts.filter(c => c === 1).length;

    return {
      totalTokens: this.tokenGraph.size,
      hubTokens: hubCount,
      avgPoolsPerToken: avgPools,
      maxPoolsPerToken: maxPools,
      tokensWithOnePool: tokensWithOne,
    };
  }
}

/**
 * Analyze pool index and generate optimized pool priority list
 * 
 * @param pools All pools from pool index
 * @param targetCount Target number of pools to select
 * @returns Prioritized pool addresses
 */
export function analyzeAndPrioritizePools(pools: Pool[], targetCount: number): string[] {
  const analyzer = new GraphAnalyzer();
  return analyzer.analyzeAndPrioritize(pools, targetCount);
}

/**
 * Quick analysis for logging/debugging
 */
export function analyzeGraphStats(pools: Pool[]): {
  totalTokens: number;
  hubTokens: number;
  avgPoolsPerToken: number;
  tokensWithOnePool: number;
} {
  const analyzer = new GraphAnalyzer();
  analyzer.analyzeAndPrioritize(pools, 100); // Run analysis (small set)
  return analyzer.getGraphStats();
}
