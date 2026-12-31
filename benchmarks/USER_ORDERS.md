# User-order benchmark

Replaces the arbitrage-mode comparison behind the 0.40 to 9.82 ETH figures in arXiv:2510.21647.

**Setup.** Sell 1, 10, 50, 200 or 500 WETH for USDC at 1, 10 and 30 gwei, on real pool snapshots from mainnet blocks 19100000 and 23635162. 10 seeds, 300 runs per method. Every plan is settled by one stateful simulator and scored in USDC after gas.

**Mean USDC received after gas, 10 gwei**

| Block | WETH | Best single route | Greedy split | GA, full 1s | GA seeded with split |
|---|---|---|---|---|---|
| 19100000 | 50 | 113,549.97 | 113,549.97 | 113,549.97 | 113,549.97 |
| 19100000 | 200 | 453,904.63 | 453,908.33 | 453,904.63 | 453,909.07 |
| 19100000 | 500 | 1,133,227.17 | 1,133,295.51 | 1,133,227.17 | 1,133,300.13 |
| 23635162 | 50 | 190,203.34 | 190,308.33 | 190,300.85 | 190,308.36 |
| 23635162 | 200 | 759,459.62 | 760,413.11 | 759,792.42 | 760,414.37 |
| 23635162 | 500 | 1,893,923.79 | 1,898,452.17 | 1,893,812.57 | 1,898,460.16 |

**Against the greedy split (win / tie / loss, 1 cent tolerance)**

- GA with default early stopping: 0 / 160 / 140
- GA with the full 1s budget: 18 / 160 / 122
- GA seeded with the split: 147 / 153 / 0, by at most about 0.05 bps on average in any setting

The split takes about 13 ms. The full-budget GA takes 1 s.

**Limits.** One pair, two blocks. Only pools made of WETH, USDC, DAI and USDT. V3 liquidity is held constant with no tick crossings, so results for 200 and 500 WETH are approximate. Balancer weights are missing from the snapshots; WETH/DAI is taken as 60/40 because only that matches the market price. Gas is a fixed amount per swap.

Run: `npx ts-node --transpile-only scripts/bench/user_order_benchmark.ts 10 benchmarks/results/user_orders.json`

## Other methods, measured against an upper limit

The limit comes from Lagrangian duality with a fixed gas cost per pool. Every feasible plan is worth no more than this. Gap to the limit, WETH to USDC, 50 to 500 WETH, 18 settings:

| Method | Mean gap (bps) | Worst gap (bps) |
|---|---|---|
| Best single route | 7.188 | 24.475 |
| Greedy split | 0.130 | 0.461 |
| Greedy split, pool visits merged | 0.112 | 0.457 |
| Local search from greedy | 0.037 | 0.143 |

Local search took under 0.6 s in every run. For 1 WETH orders the limit is loose (up to 16 bps) because of how gas enters it, so it does not settle those cases.

**Batches of 2 to 3 orders, 10 gwei.** Gain from matching orders against each other before trading the remainder, compared with routing each order in turn:

| Batch | Block 19100000 | Block 23635162 |
|---|---|---|
| All the same direction | +$3 (0.03 bps) | +$11 (0.07 bps) |
| Half opposing | +$245 (3.59 bps) | +$1,758 (15.39 bps) |
| Three-token ring | +$434 (3.83 bps) | +$2,997 (15.73 bps) |

These batches are constructed, not real auctions. Matching is assumed at the mid price, with no limit prices and no gas for token transfers.

Run: `npx tsx scripts/bench/method_comparison.ts`

## In the solver: local search and batch matching

`src/cow/routing/LocalSearchRouter.ts` now routes orders first. The GA only gets orders local search could not route. `COW_ROUTER=ga` restores the old order. `src/cow/BatchMatcher.ts` settles opposing orders and rings of up to four tokens, and trades the remainder in the same solution.

Shortfall from the upper limit, before gas, WETH to USDC. The GA is the solver's production configuration, averaged over 10 runs.

| Block | WETH | Local search (bps) | GA (bps) | Local search gains |
|---|---|---|---|---|
| 19100000 | 50 | 0.006 | 0.089 | $1 |
| 19100000 | 200 | 0.000 | 0.298 | $14 |
| 19100000 | 500 | 0.003 | 0.746 | $84 |
| 23635162 | 50 | 0.191 | 6.339 | $117 |
| 23635162 | 200 | 0.253 | about 18 | about $1,350 |
| 23635162 | 500 | 0.432 | 42.187 | $7,928 |

At 10 WETH both pick the same single route. Local search took 13 to 71 ms per order.

A match is kept only if exact integer balances cover every payout, every limit holds, and no order does worse than when routed alone. The last rule rejects the constructed ring at block 19100000, where one order would lose about 14 bps.

## What real auctions look like

`benchmarks/real/real-competitions-2026-12-29.json` holds eight recent mainnet results from CoW's public API (auctions 14563000 to 14571199). It has bids, scores and winners, but no order limits and no pools.

- 15 winning solutions. None matched opposing orders or a ring. Two filled several orders at once.
- Each auction filled 1 to 4 orders out of about 6,600 open.
- Of the 9 winning orders with rival bids, the largest (111 ETH) was won by 0.003 bps of its size. The others ranged from 0.02 bps upward.

Eight auctions is a small sample. Testing the solver itself needs full auctions with pools. Setting `ORDERFLOW_RESEARCH_ENABLED=true` on the deployed solver now saves each one as `auction.raw.json.gz` under `data/research`, which needs persistent storage to survive a redeploy. Set `ORDERFLOW_RAW_ONLY=true` to skip the larger derived files. Recording stops at `ORDERFLOW_MAX_MB` of raw auctions (default 400).

Run: `npx tsx scripts/bench/production_routers.ts`
