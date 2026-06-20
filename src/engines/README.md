# Arbitrage Optimization Engines

This directory contains multiple complementary optimization engines for finding and executing profitable arbitrage opportunities across DEXes.

## Architecture Overview

```
┌─────────────────────────────────────────────────────────┐
│         EnhancedArbitrageEngine (Orchestrator)          │
│  Coordinates all engines and manages execution flow     │
└────────────┬────────────────────────────────────────────┘
             │
    ┌────────┴────────┬──────────────┬─────────────┐
    │                 │              │             │
┌───▼───────┐  ┌─────▼─────┐  ┌────▼─────┐  ┌───▼──────────┐
│Statistical│  │   Dual    │  │   GA     │  │  Analytical  │
│ Arbitrage │  │Decomp.    │  │ Router   │  │   Engine     │
│  Engine   │  │Optimizer  │  │  Engine  │  │              │
└───────────┘  └───────────┘  └──────────┘  └──────────────┘
     │              │              │              │
     │              │              │              │
     └──────────────┴──────────────┴──────────────┘
                         │
                    ┌────▼─────┐
                    │  Markets │
                    │ By Token │
                    └──────────┘
```

## Available Engines

### 1. **DualDecompositionOptimizer.ts** ⚡ (Deterministic)

**Purpose**: Fast negative-cycle detection for multi-hop arbitrage

**Algorithm**: Bellman-Ford with path reconstruction

**Best For**:
- Quick baseline (50-200ms)
- Multi-hop paths (2-4 hops)
- Negative cycle detection
- Guaranteed deterministic results

**Key Methods**:
```typescript
await optimizer.optimize(marketsByToken)
// Returns: { optimalPaths, totalExpectedProfit, computationTime }
```

**Strengths**:
- ✅ Fast and predictable
- ✅ Finds all negative cycles
- ✅ Good for well-connected graphs

**Limitations**:
- ❌ No split-flow optimization
- ❌ Single-objective (profit only)
- ❌ May miss complex opportunities

---

### 2. **GeneticRouterEngine.ts** 🧬 (Evolutionary)

**Purpose**: Multi-objective optimization with split-flow support

**Algorithm**: NSGA-II style genetic algorithm

**Best For**:
- Large orders (>5 ETH)
- Fragmented liquidity
- Split-flow across multiple paths
- Multi-objective trade-offs (profit vs gas vs risk)
- Complex routing scenarios

**Key Methods**:
```typescript
await gaEngine.optimize(marketsByToken, startToken, orderSize)
// Returns: { bestChromosome, paretoFront, generations, convergenceTime }
```

**Chromosome Encoding**:
```typescript
{
    paths: RouteHop[][];      // Multiple paths for split-flow
    splitRatios: number[];     // Volume allocation across paths
    fitness: {
        surplus: BigNumber,    // Profit (maximize)
        gas: BigNumber,        // Gas cost (minimize)
        slippage: BigNumber,   // Price impact (minimize)
        risk: number          // Executability risk (minimize)
    }
}
```

**Strengths**:
- ✅ Explores non-convex search spaces
- ✅ Multi-objective Pareto optimization
- ✅ Split-flow across paths
- ✅ Heterogeneous AMM support
- ✅ Anytime operation (improving solutions within time budget)

**Limitations**:
- ❌ Slower (1-3 seconds typical)
- ❌ Non-deterministic
- ❌ Overhead not justified for small orders

---

### 3. **HybridGAEngine.ts** 🔀 (Intelligent Hybrid)

**Purpose**: Orchestrates GA + Deterministic with adaptive selection

**Algorithm**: Intelligent routing with fallback strategy

**Best For**:
- Production deployment
- Maximizing opportunities while controlling risk
- Adaptive algorithm selection
- Guaranteed baseline performance

**Key Methods**:
```typescript
await hybridEngine.evaluateMarkets(marketsByToken, orderSize)
// Automatically chooses GA or deterministic based on instance characteristics
```

**Decision Flow**:
```
Is order large enough? (>5 ETH)
    ↓ Yes
Is liquidity fragmented? (>2.5 markets/token avg)
    ↓ Yes
Are there enough markets? (>10 total)
    ↓ Yes
Is circuit breaker healthy?
    ↓ Yes
    → Use GA ✓
    
Any "No"?
    → Use Deterministic ✓
```

**Strengths**:
- ✅ Best of both worlds
- ✅ Intelligent adaptive selection
- ✅ Built-in fallback strategy
- ✅ Circuit breaker integration
- ✅ Post-processing validation
- ✅ Production-ready

**Configuration**:
```typescript
{
    useGA: true,                        // Enable GA layer
    gaTimeBudgetMs: 2000,              // Anytime operation budget
    minOrderSizeForGA: parseEther("5"), // Skip GA for small orders
    adaptiveSelection: true,            // Smart routing
    deterministicFallback: true         // Safety net
}
```

---

### 4. **AnalyticalArbitrageEngine.ts** 📐 (Mathematical)

**Purpose**: Analytical closed-form solutions for simple arbitrage

**Algorithm**: Direct formula-based computation

**Best For**:
- Pairwise arbitrage (2 markets)
- Quick profitability checks
- Simple scenarios with analytical solutions
- Validation and baseline

**Key Methods**:
```typescript
await engine.convertToCrossedMarketDetails(opportunities)
```

**Strengths**:
- ✅ Instant computation (<1ms)
- ✅ Mathematically optimal for pairwise
- ✅ No iteration needed

**Limitations**:
- ❌ Pairwise only
- ❌ No multi-hop
- ❌ No split-flow

---

### 5. **StatisticalArbitrageEngine.ts** 📊 (Predictive)

**Purpose**: Predict future arbitrage opportunities using statistical models

**Algorithm**: Mean reversion, correlation analysis, volatility modeling

**Best For**:
- Pre-positioning capital
- Anticipating opportunities
- Risk assessment
- Market microstructure analysis

**Key Methods**:
```typescript
await engine.predictOpportunities(marketsByToken)
await engine.updateMarketStatistics(marketsByToken)
```

**Strengths**:
- ✅ Forward-looking
- ✅ Pre-position capital
- ✅ Risk-aware

**Limitations**:
- ❌ Requires historical data
- ❌ Prediction uncertainty
- ❌ Not for immediate execution

---

### 6. **CapitalPositioning.ts** 💰 (Strategic)

**Purpose**: Optimize capital allocation across markets

**Algorithm**: Portfolio optimization with rebalancing

**Best For**:
- Capital efficiency
- Risk management
- Multi-strategy execution
- Long-term positioning

**Key Methods**:
```typescript
await engine.evaluatePositioningOpportunities(opportunities)
await engine.rebalancePositions()
```

**Strengths**:
- ✅ Holistic capital management
- ✅ Risk-adjusted returns
- ✅ Dynamic rebalancing

---

## Usage Recommendations

### Scenario-Based Selection

| Scenario | Recommended Engine(s) | Rationale |
|----------|----------------------|-----------|
| Small order (<1 ETH) | Analytical + Dual | Fast deterministic is sufficient |
| Medium order (1-10 ETH) | Hybrid (auto-selects) | Balance speed vs quality |
| Large order (>10 ETH) | GA + Dual | GA for exploration, Dual for baseline |
| Fragmented liquidity | GA + Hybrid | Split-flow optimization shines |
| Time-critical (<500ms) | Analytical + Dual | Skip GA overhead |
| Multi-hop complex | GA + Dual | GA handles complexity better |
| Production | **HybridGAEngine** | Adaptive + safe |

### Integration Patterns

#### Pattern 1: Single Engine (Simplest)
```typescript
const dualEngine = new DualDecompositionOptimizer();
const result = await dualEngine.optimize(marketsByToken);
const opportunities = dualEngine.convertPathsToCrossedMarkets(result.optimalPaths);
```

#### Pattern 2: Hybrid (Recommended)
```typescript
const hybridEngine = new HybridGAEngine(/* ... */);
const opportunities = await hybridEngine.evaluateMarkets(marketsByToken, orderSize);
// Automatically uses GA or deterministic
```

#### Pattern 3: Parallel Multi-Engine
```typescript
const [gaOpps, dualOpps, analyticalOpps] = await Promise.all([
    gaEngine.optimize(marketsByToken, WETH_ADDRESS, orderSize),
    dualEngine.optimize(marketsByToken),
    analyticalEngine.convertToCrossedMarketDetails(/* ... */)
]);

const allOpportunities = [
    ...convertGAResult(gaOpps),
    ...dualEngine.convertPathsToCrossedMarkets(dualOpps.optimalPaths),
    ...analyticalOpps
];

const deduplicated = deduplicateAndRank(allOpportunities);
```

#### Pattern 4: Orchestrated (EnhancedArbitrageEngine)
```typescript
const enhancedEngine = new EnhancedArbitrageEngine(/* includes all engines */);
const opportunities = await enhancedEngine.evaluateMarkets(marketsByToken);
// Orchestrates: Statistical → GA → Dual → Analytical → CapitalPositioning
```

---

## Performance Comparison

| Engine | Avg Time | Profit Quality | Gas Efficiency | Complexity |
|--------|----------|----------------|----------------|------------|
| Analytical | <1ms | Basic | High | Low |
| Dual | 50-200ms | Good | Medium | Low |
| **Hybrid** | **200-2000ms** | **Best** | **Medium** | **Medium** |
| GA | 1-3s | Excellent | Low-Medium | High |
| Statistical | 100-500ms | Predictive | N/A | High |

---

## Configuration Examples

### Conservative (Low Risk)
```typescript
const hybridEngine = new HybridGAEngine(/* ... */, {
    useGA: true,
    gaTimeBudgetMs: 1000,              // Fast
    minOrderSizeForGA: parseEther("10"), // Large orders only
    adaptiveSelection: true,
    deterministicFallback: true         // Always have backup
});
```

### Aggressive (Max Performance)
```typescript
const hybridEngine = new HybridGAEngine(/* ... */, {
    useGA: true,
    gaTimeBudgetMs: 3000,              // More time for optimization
    minOrderSizeForGA: parseEther("2"), // Use GA more often
    adaptiveSelection: true,
    deterministicFallback: false        // Trust GA
});
```

### Development/Testing
```typescript
const gaEngine = new GeneticRouterEngine(dualOptimizer, {
    populationSize: 128,                // Larger for better results
    maxGenerations: 200,
    timeBudgetMs: 5000,                 // No rush
    maxSplitPaths: 4                    // More split-flow options
});
```

---

## Key Concepts

### Multi-Objective Optimization (GA Only)

Trade off multiple objectives simultaneously:

```typescript
// Pareto front: no solution dominates all others
for (const solution of gaResult.paretoFront) {
    console.log({
        profit: solution.fitness.surplus,
        gas: solution.fitness.gas,
        slippage: solution.fitness.slippage,
        risk: solution.fitness.risk
    });
}

// Select based on current conditions
if (gasPrice < 50_gwei) {
    // Low gas: maximize profit
    selected = paretoFront.maxBy(s => s.fitness.surplus);
} else {
    // High gas: maximize profit/gas ratio
    selected = paretoFront.maxBy(s => s.fitness.surplus / s.fitness.gas);
}
```

### Split-Flow (GA Only)

Divide order volume across multiple paths:

```typescript
// GA finds optimal allocation
{
    paths: [
        [USDC → WETH via Uniswap V3 0.05%],  // 40% of volume
        [USDC → WETH via Balancer],           // 35% of volume
        [USDC → WETH via Sushiswap]           // 25% of volume
    ],
    splitRatios: [0.4, 0.35, 0.25]
}
```

**Benefits**:
- Reduced price impact (spread across pools)
- Access to more liquidity
- Improved overall execution price

### Anytime Operation (GA Only)

GA produces improving solutions over time:

```typescript
const gaEngine = new GeneticRouterEngine(dualOptimizer, {
    timeBudgetMs: 2000  // Must complete within 2s
});

// GA will:
// - Start with seeded population from dual optimizer
// - Evolve for up to 2 seconds
// - Return best solution found within budget
// - Emit improving solutions every 100-200ms
```

---

## Monitoring & Metrics

### Essential Tracking

```typescript
// HybridGAEngine stats
const stats = hybridEngine.getStats();
console.log({
    gaWinRate: stats.gaWins / (stats.gaWins + stats.dualWins),
    avgGATime: stats.avgGATime,
    avgDualTime: stats.avgDualTime,
    totalRuns: stats.totalRuns
});

// Per-engine metrics
console.log({
    dualPaths: dualResult.optimalPaths.length,
    dualTime: dualResult.computationTime,
    gaGenerations: gaResult.generations,
    gaEvaluations: gaResult.totalEvaluations,
    gaParetoSize: gaResult.paretoFront.length
});
```

---

## When to Use What

### Use **HybridGAEngine** (Recommended for Production)
- ✓ You want best results with safe fallback
- ✓ You want adaptive algorithm selection
- ✓ You want hands-off optimization
- ✓ You're not sure which engine to use

### Use **GeneticRouterEngine** Directly
- ✓ You have large orders (>10 ETH)
- ✓ You need multi-objective optimization
- ✓ You want to analyze Pareto front
- ✓ You're willing to manage fallback yourself

### Use **DualDecompositionOptimizer** Directly
- ✓ You need fast results (<200ms)
- ✓ You have small orders (<5 ETH)
- ✓ Single-objective (profit) is sufficient
- ✓ You want deterministic results

### Use **AnalyticalArbitrageEngine**
- ✓ Pairwise arbitrage only
- ✓ Need instant results (<1ms)
- ✓ Simple validation/baseline

---

## Migration Guide

### From Existing Arbitrage.ts

**Before**:
```typescript
const opportunities = await this.findArbitrageTrades(marketsByToken);
```

**After (Drop-in)**:
```typescript
const hybridEngine = new HybridGAEngine(/* ... */);
const opportunities = await hybridEngine.evaluateMarkets(marketsByToken);
```

### From EnhancedArbitrageEngine

**Before**:
```typescript
// Only had: Statistical + Capital Positioning + Dual + Analytical
```

**After**:
```typescript
// Add GA layer
const gaOpportunities = await this.hybridEngine.evaluateMarkets(marketsByToken);
opportunities.push(...gaOpportunities);
```

---

## Further Reading

- **Quickstart**: `/docs/GA_QUICKSTART.md`
- **Full Documentation**: `/docs/GENETIC_ALGORITHM_INTEGRATION.md`
- **Examples**: `/examples/hybrid-ga-integration.ts`
- **Research**: See CoW Protocol GA paper in project docs

---

## Summary Matrix

| Engine | Speed | Quality | Complexity | Production Ready | Multi-Objective | Split-Flow |
|--------|-------|---------|------------|------------------|-----------------|------------|
| Analytical | ⚡⚡⚡ | ⭐⭐ | 🔧 | ✅ | ❌ | ❌ |
| Dual | ⚡⚡ | ⭐⭐⭐ | 🔧 | ✅ | ❌ | ❌ |
| **Hybrid** | **⚡** | **⭐⭐⭐⭐** | **🔧🔧** | **✅✅** | **✅** | **✅** |
| GA | ⚡ | ⭐⭐⭐⭐⭐ | 🔧🔧🔧 | ⚠️ | ✅ | ✅ |
| Statistical | ⚡⚡ | ⭐⭐⭐ (predictive) | 🔧🔧 | ⚠️ | ❌ | ❌ |
| Capital | ⚡⚡ | ⭐⭐⭐ (strategic) | 🔧🔧 | ⚠️ | ❌ | ❌ |

**Recommendation**: Start with **HybridGAEngine** for production. It gives you the benefits of GA when it matters while maintaining fast deterministic performance for common cases.

