# Working in this repository

- Demo: `npm ci && npm run demo` (testnet, about a minute, no keys needed).
- Fast checks: `npm test`, `npm run test:testnet`, then `npm run test:contracts` (run it from this folder, so the pinned Rust version applies).
- `docs/SPEC.md` is the source of truth. Change it first, then the tests, then the contract.
- After a change to the guard run `npm run build:contracts` and `node cli/deploy-guard.mjs`, then commit `artifacts/`. The tools refuse a guard whose code differs from `artifacts/guard.wasm`.
- Amounts are integers in a token's smallest unit: `BigInt` in JavaScript, `i128` in Rust. Do not use floating point for money.
- `cli/src/tools.mjs` is the only list of commands. The command line and the MCP server both read it.
- No command takes a secret key. Keep it that way.
