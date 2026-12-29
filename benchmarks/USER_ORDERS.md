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
