# Tenderly Validation Scripts

This directory contains scripts for validating your genetic algorithm arbitrage bot using Tenderly mainnet forks with real blockchain data.

---

## Quick Start

```bash
# 1. Configure Tenderly (one-time setup)
cp .env.tenderly .env
# Edit .env with your Tenderly API credentials

# 2. Run quick validation (30 minutes)
npm run tenderly:validate

# 3. Analyze results
npm run tenderly:analyze

# 4. Compare with synthetic benchmarks
npm run tenderly:compare
```

---

## Scripts Overview

### 1. `setup-fork.ts` - Create Tenderly Fork

**Purpose**: Initialize a new Tenderly fork at a specific block

**Usage**:
```bash
# Fork latest block
npx ts-node scripts/tenderly/setup-fork.ts

# Fork specific block
npx ts-node scripts/tenderly/setup-fork.ts 19100000

# Fork with description
npx ts-node scripts/tenderly/setup-fork.ts 19100000 "High volatility test"
```

**Output**:
```
TENDERLY FORK CREATED
Fork ID:      abc123def456
Chain ID:     1
Block Number: 19100000
RPC URL:      https://rpc.tenderly.co/fork/abc123def456
Dashboard:    https://dashboard.tenderly.co/fork/abc123def456
```

**What it does**:
- Creates persistent fork on Tenderly
- Returns fork ID for subsequent operations
- Creates initial snapshot for state restoration
- Provides RPC URL for direct access

---

### 2. `extract-pools.ts` - Extract Real Pool Data

**Purpose**: Extract actual pool reserves, prices, and liquidity from mainnet

**Usage**:
```bash
# Extract all 10 historical blocks
npm run tenderly:extract

# Extract specific blocks
npx ts-node scripts/tenderly/extract-pools.ts 19100000 19100100 19100200

# Extract with existing fork
npx ts-node scripts/tenderly/extract-pools.ts abc123def 19100000

# Extract using --all flag
npx ts-node scripts/tenderly/extract-pools.ts --all
```

**Output**:
```
EXTRACTION COMPLETE
Blocks processed: 10
Total pools: 187
Avg pools per block: 18.7
Total time: 12,345ms

Protocol Breakdown:
  UniswapV2      : 65 pools
  UniswapV3      : 48 pools
  Sushiswap      : 32 pools
  Curve          : 24 pools
  BalancerV2     : 18 pools
```

**What it does**:
- Connects to Tenderly fork
- Uses Multicall3 for batch RPC efficiency
- Extracts pool data from 6 protocols:
  - Uniswap V2 (reserves)
  - Uniswap V3 (sqrtPriceX96, liquidity, ticks)
  - Sushiswap (reserves)
  - Curve (balances, amplification coefficient)
  - Balancer V2 (vault-based pools)
  - DODO V2 (PMM state)
- Creates benchmark instances (small/medium/large orders)
- Saves to `benchmarks/instances/tenderly/`
- Caches results for reuse

**Historical Blocks** (known arbitrage opportunities):
- 19,100,000 - 19,100,400 (5 blocks, early 2024)
- 19,200,000 - 19,200,200 (3 blocks, mid 2024)
- 19,300,000 - 19,300,100 (2 blocks, late 2024)

---

### 3. `validate-mainnet.ts` - Run Complete Validation

**Purpose**: End-to-end validation pipeline on real mainnet data

**Usage**:
```bash
# Quick validation (1 block, 2 seeds, ~30 min)
npm run tenderly:validate

# Full validation (10 blocks, 5 seeds, ~2-4 hours)
npm run tenderly:validate:full

# Custom blocks
npx ts-node scripts/tenderly/validate-mainnet.ts 19100000 19200000
```

**What it does**:
1. Creates Tenderly fork
2. Extracts pool data
3. Creates benchmark instances
4. Runs GA benchmarks
5. Generates results file
6. Analyzes profitability
7. Provides GO/NO-GO recommendation

**Output**:
```
TENDERLY MAINNET VALIDATION RESULTS
Mode:                    QUICK
Blocks processed:        1
Total pools extracted:   18
Benchmark instances:     3
Total GA runs:           6
Profitable runs:         3 / 6
Success rate:            50.0%
Avg profit:              0.1234 ETH
Avg profit (USD):        $308.50
Avg execution time:      847 ms
Total validation time:   28.4 minutes

INTERPRETATION:

✅ GOOD - Real mainnet profits are acceptable
   Average $309 per opportunity
   With 8-12 opportunities/day → $2,472/day potential
   Recommendation: Proceed with production, focus on execution speed
```

---

### 4. `analyze-profits.ts` - Profitability Analysis

**Purpose**: Deep analysis of validation results with revenue projections

**Usage**:
```bash
# Analyze most recent results
npm run tenderly:analyze

# Analyze specific file
npm run tenderly:analyze benchmarks/results/tenderly-quick-1234.json
```

**What it does**:
- Calculates profit statistics (avg, median, min, max, std dev)
- Execution time analysis (avg, median, p95, p99)
- Breakdown by order size (small/medium/large)
- Breakdown by gas regime (low/medium/high)
- Revenue projections (conservative/moderate/aggressive)
- Decision guidance (GO/NO-GO)

**Output**:
```
TENDERLY PROFITABILITY ANALYSIS

📊 PROFIT STATISTICS

Average profit:     0.1234 ETH ($308.50)
Median profit:      0.1100 ETH ($275.00)
Min profit:         0.0234 ETH ($58.50)
Max profit:         0.3456 ETH ($864.00)
Std deviation:      0.0789 ETH

⚡ EXECUTION STATISTICS

Average time:       847 ms
Median time:        782 ms
95th percentile:    1,234 ms
99th percentile:    1,567 ms

📏 BREAKDOWN BY ORDER SIZE

SMALL:
  Total:       2 runs
  Profitable:  1 (50.0%)
  Avg profit:  0.0567 ETH ($141.75)
  Avg time:    654 ms

MEDIUM:
  Total:       2 runs
  Profitable:  1 (50.0%)
  Avg profit:  0.1234 ETH ($308.50)
  Avg time:    847 ms

LARGE:
  Total:       2 runs
  Profitable:  1 (50.0%)
  Avg profit:  0.2345 ETH ($586.25)
  Avg time:    1,041 ms

💰 REVENUE PROJECTIONS

CONSERVATIVE (4 opportunities/day, 50% bundle inclusion):
  Success rate:   25.0%
  Daily revenue:  $123.40
  Monthly:        $3,702.00
  Annual:         $45,041.00

MODERATE (8 opportunities/day, 50% bundle inclusion):
  Success rate:   25.0%
  Daily revenue:  $246.80
  Monthly:        $7,404.00
  Annual:         $90,082.00

AGGRESSIVE (12 opportunities/day, 60% bundle inclusion):
  Success rate:   30.0%
  Daily revenue:  $444.24
  Monthly:        $13,327.20
  Annual:         $162,147.60

🎯 DECISION GUIDANCE

✅ GO - Good profit potential
   Recommendation: Proceed with production, optimize for volume
   Expected timeline: 8-12 weeks to profitability
   Focus areas: Lower thresholds, faster scanning, multi-pool
```

---

### 5. `compare-results.ts` - Synthetic vs Real Comparison

**Purpose**: Reality check - how much did profits deflate from synthetic to real?

**Usage**:
```bash
# Compare with synthetic (auto-detect latest)
npm run tenderly:compare

# Compare specific files
npm run tenderly:compare \
  benchmarks/results/tenderly-quick-123.json \
  benchmarks/results/results.json
```

**What it does**:
- Loads Tenderly results (real mainnet data)
- Loads synthetic benchmark results
- Calculates deflation factor
- Compares success rates
- Compares execution times
- Provides business implications

**Output**:
```
SYNTHETIC vs TENDERLY MAINNET COMPARISON

📊 DATASET STATISTICS

                          SYNTHETIC         TENDERLY          CHANGE
Total runs:              420               6                 -
Profitable runs:         270               3                 -
Success rate:            64.3%             50.0%             -22.2%

💰 PROFIT COMPARISON

                          SYNTHETIC         TENDERLY          DEFLATION
Avg profit (ETH):        2.7800            0.1234            22.5x
Avg profit (USD):        $6,950.00         $308.50           22.5x
Median profit (ETH):     2.1200            0.1100            -

⚡ EXECUTION TIME

                          SYNTHETIC         TENDERLY          CHANGE
Avg execution time:      654 ms            847 ms            +29.5%

🔍 REALITY CHECK

⚠️  SIGNIFICANT DEFLATION: Synthetic profits were 22.5x higher than reality.
   Real mainnet conditions have much tighter spreads.

📈 BUSINESS IMPLICATIONS

Synthetic projection:     $34,750/day (5 opportunities × $6,950)
Real mainnet projection:  $1,542/day (5 opportunities × $308)
Reality adjustment:       22.5x lower than synthetic tests

✅ CONCLUSION: Real mainnet profits meet or exceed $100/day target!
   Recommendation: Proceed with production deployment.
```

**Key Insights**:
- Deflation factor typically **50-300x** (expected!)
- Synthetic tests use intentionally large price gaps for validation
- Real spreads are 0.1-0.3% (10-30 basis points)
- Don't be alarmed by deflation - focus on absolute profitability

---

## Workflow

### Phase 1: Initial Validation (Day 1)

```bash
# Step 1: Setup (5 min)
cp .env.tenderly .env
# Fill in Tenderly credentials

# Step 2: Quick validation (30 min)
npm run tenderly:validate

# Step 3: Analyze (instant)
npm run tenderly:analyze

# Step 4: Compare (instant)
npm run tenderly:compare
```

**Decision point**:
- If avg profit > $100 → Proceed to Phase 2
- If avg profit $50-100 → Optimize first
- If avg profit < $50 → Pivot to CoW Protocol

---

### Phase 2: Full Validation (Day 2-3)

```bash
# Step 1: Full validation (2-4 hours)
npm run tenderly:validate:full

# Step 2: Comprehensive analysis
npm run tenderly:analyze

# Step 3: Statistical comparison
npm run tenderly:compare
```

**Decision point**:
- If consistent profits > $100 → Build production
- If inconsistent → Investigate edge cases
- If declining → Market too competitive

---

### Phase 3: Production Prep (Week 1-2)

```bash
# Test on recent blocks
LATEST=$(cast block-number)
npm run tenderly:setup $LATEST
npm run tenderly:extract $LATEST

# Continuous validation
for block in $(seq $LATEST -100 $(($LATEST - 1000))); do
  npm run tenderly:validate $block
done

# Analyze trends
npm run tenderly:analyze
```

---

## Data Flow

```
Tenderly Fork (Mainnet State)
       ↓
Extract Pools (Real Reserves)
       ↓
Create Benchmark Instances (3 order sizes)
       ↓
Run GA Benchmarks (Multiple seeds)
       ↓
Collect Results (Profit, time, success rate)
       ↓
Analyze Profitability (Stats, projections)
       ↓
Compare with Synthetic (Reality check)
       ↓
Decision: GO / NO-GO
```

---

## File Outputs

### Benchmark Instances
```
benchmarks/instances/tenderly/
├── tenderly-19100000-small-medium.json
├── tenderly-19100000-medium-medium.json
├── tenderly-19100000-large-medium.json
└── ... (3 per block)
```

### Results
```
benchmarks/results/
├── tenderly-quick-1234567890.json      # Quick validation
├── tenderly-full-1234567890.json       # Full validation
└── tenderly-custom-1234567890.json     # Custom validation
```

### Analysis Reports
```
data/
├── tenderly-validation-report-1234567890.json
├── tenderly-quick-1234567890-analysis.json
└── comparison-1234567890.json
```

### Pool Data Cache
```
data/tenderly-pools/
└── extraction-results.json              # Cached pool data
```

---

## Performance

### Quick Validation
- **Time**: 25-35 minutes
- **RPC Calls**: ~500
- **Tenderly Forks**: 1
- **Cost**: Free tier

### Full Validation
- **Time**: 2-4 hours
- **RPC Calls**: ~5,000
- **Tenderly Forks**: 1-3
- **Cost**: Pro tier recommended

### Optimization Tips
1. **Use Alchemy** (higher RPC limits)
2. **Cache extracted pools** (reuse data)
3. **Batch extractions** (multiple blocks per fork)
4. **Run overnight** (no monitoring needed)

---

## Troubleshooting

### Fork Creation Fails
```bash
# Check API key
echo $TENDERLY_API_KEY

# Verify credentials
curl https://api.tenderly.co/api/v1/account/me \
  -H "X-Access-Key: $TENDERLY_API_KEY"

# Check rate limits (free tier: 50/month)
# Upgrade at https://dashboard.tenderly.co/account/plan
```

### Pool Extraction Timeout
```bash
# Use faster RPC provider
export ETHEREUM_RPC_URL=$ALCHEMY_MAINNET_URL

# Extract in smaller batches
npx ts-node scripts/tenderly/extract-pools.ts 19100000
npx ts-node scripts/tenderly/extract-pools.ts 19100100
```

### Low Profits
This is **expected**! Real mainnet profits are:
- 50-300x lower than synthetic
- $50-400 per opportunity is realistic
- Focus on absolute profitability, not deflation factor

---

## Best Practices

1. **Always start with quick validation** (30 min)
2. **Clean up old forks** (50/month limit on free tier)
3. **Cache extraction results** (saves RPC calls)
4. **Run during low gas periods** (more realistic)
5. **Test multiple time periods** (market conditions vary)
6. **Compare median, not just average** (outliers skew data)

---

## Next Steps

After successful validation:

1. **Optimize GA** (target <200ms)
2. **Build real-time scanner**
3. **Implement MEV bundles**
4. **Shadow mode testing**
5. **Live deployment**

See `TENDERLY_SETUP.md` for detailed production roadmap.

---

## Support

- **Tenderly Docs**: https://docs.tenderly.co
- **Tenderly Dashboard**: https://dashboard.tenderly.co
- **Project Issues**: File in GitHub repo

---

*Remember: 30 minutes of validation saves 3 months of wasted development.*
