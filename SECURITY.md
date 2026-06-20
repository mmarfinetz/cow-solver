# Security Policy

Do not commit real secrets to this repository. Keep the following values in a
local `.env`, shell profile, or deployment secret store only:

- private keys and mnemonics
- RPC URLs with embedded credentials
- Tenderly, aggregator, and infrastructure API keys
- webhook URLs and deployment tokens

If a real secret was ever committed, rotate it first. Removing it from the
current tree is not enough; Git history and remote forks may still contain it.

For local testing, use dedicated development wallets and local Hardhat forks.
