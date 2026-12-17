# AGENTS.md

Working notes for anyone (human or agent) picking this repository up.

## What this is

`contracts/` is a Soroban spend-policy vault deployed to Stellar Testnet.
`sdk/` is the JS client that both the CLI scripts and the dashboard use, so a
policy question is answered by the same code in every surface. `web/` is the
dashboard source; `docs/` is its build output and is what GitHub Pages serves.

## Commands

```bash
npm ci                      # node deps (stellar-sdk, esbuild)
npm run build:wasm          # cargo build --target wasm32v1-none --release
npm run test:contract       # 17 unit tests (in-memory Soroban host)
npm run deploy              # new testnet contract + policy + deposit
npm run demo                # payments, rejections, receipts → deployments/demo-evidence.json
npm run verify              # re-check every hash/number in README against chain
npm run build:web           # bundle web/ → docs/
```

Rust needs the `wasm32v1-none` target (`rustup target add wasm32v1-none`).
soroban-sdk 30 checks for a Stellar CLI version at build time; `cargo` builds
work when `STELLAR_CLI_VERSION=30.0.0` is set (CI does this). `stellar contract
build` also works if you have the CLI.

## Conventions

- Money in the contract is **micro-USD** for caps (`1_000_000 = $1`) and
  **stroops** for token amounts (`10_000_000 = 1 XLM`). Conversion is
  `stroops * price / 1e15` where `price` is the SEP-40 quote with 14 decimals.
- Every state-changing entrypoint takes the acting address as an argument and
  calls `require_auth` on it; the client must attach the right authorization
  entries (see `OrbitGuard.invoke` and `pay_escalated`).
- Errors come from `Error` in `contracts/src/lib.rs`; the error codes are part of
  the interface (the dashboard and demo map them to copy). Don't renumber them.
- `.keys/` is git-ignored and contains throwaway testnet keys. Never commit it,
  never put a real key in this repository.
- `deployments/` is generated evidence. If you redeploy, re-run `demo` and
  `build:web` so README, dashboard and contract agree — then `npm run verify`.

## Where to extend

- x402/MPP facilitator wrapper around `pay`/`pay_escalated`.
- Median oracle across several SEP-40 providers, plus a jump guard.
- Owner as a smart account (passkey) instead of a single Ed25519 key.
- Receipt archival: events → indexer, so the on-chain ring buffer can shrink.
