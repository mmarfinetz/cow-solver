# Hybrid Arbitrage Router

TypeScript research and engineering project for real-time DEX arbitrage search,
CoW Protocol batch-auction routing, and split-flow optimization across
heterogeneous AMMs.

The core idea is to combine deterministic graph methods with a multi-objective
genetic router. The deterministic path gives fast fallback behavior; the GA
search explores fragmented liquidity, split routes, gas cost, slippage, and
risk trade-offs under tight solver deadlines.

## Highlights

- Multi-objective NSGA-II routing over surplus, gas, slippage, and risk.
- Split-flow optimization across parallel paths and multiple AMM types.
- Deterministic baselines using Bellman-Ford style negative-cycle detection.
- Safety-oriented runtime components: circuit breakers, gas limits, RPC
  throttling, reserve caching, and validation hooks.
- Benchmark harnesses and fixtures for synthetic and forked-mainnet scenarios.
- Solidity execution contracts and TypeScript scanner/solver implementations.

## Repository Map

- `src/engines/` - optimization engines and routing baselines.
- `src/cow/` - CoW Protocol solver, liquidity indexing, and settlement logic.
- `src/scanners/` and `src/scanner/` - DEX market discovery and arbitrage scans.
- `src/services/` - RPC, batching, multicall, caching, and provider utilities.
- `contracts/` - Solidity execution and test contracts.
- `benchmarks/` - benchmark instances and generated result snapshots.
- `scripts/` - benchmark, fork, deployment, and validation utilities.
- `test/` - Mocha/ts-node unit, integration, fork, and strategy tests.

## Quick Start

```bash
npm install
cp .env.example .env
npm run build
npm run test:quick
```

For the full Mocha suite:

```bash
npm test
```

For benchmark figures and aggregate results:

```bash
npm run figures:quick
```

## Configuration

Runtime configuration is environment-driven. Copy `.env.example` to `.env` and
fill in local values. Never commit real private keys, RPC URLs with embedded
credentials, Tenderly tokens, or API keys.

Minimum variables for live execution are typically:

- `ETHEREUM_RPC_URL`
- `PRIVATE_KEY`
- `BUNDLE_EXECUTOR_ADDRESS`
- `FLASHBOTS_RELAY_SIGNING_KEY`

Use local Hardhat forks for tests that need chain state. Avoid public RPC calls
in automated tests unless the script is explicitly meant for manual validation.

## Development

```bash
npm run build          # Compile TypeScript
npm run test:unit      # Fast unit tests
npm run test:quick     # Focused smoke suite
npm run lint           # ESLint over src/
```

The main package uses CommonJS TypeScript, Mocha, Hardhat, and ethers v5.

## Security Notes

This repository is a research and portfolio project. It is not financial advice
or a turnkey production trading system. Treat any live-key execution path as
high risk, run with dedicated wallets only, and keep funded keys outside the
repository.

## License

MIT License. See [LICENSE](LICENSE).
