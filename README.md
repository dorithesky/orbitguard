# OrbitGuard

**A spending policy for AI agent wallets on Stellar.** Caps, allow-lists, velocity
limits and owner co-signing are enforced by a Soroban contract, so an agent key
that leaks — or an agent that goes off-script — cannot spend past the rules the
treasury owner set.

Entry for **Stellar Hacks: Full Orbit** ([BUIDL](https://dorahacks.io/build/55088), submitted 2026-12-17).

- Live dashboard (reads the contract over Soroban RPC): **https://dorithesky.github.io/orbitguard/**
- Contract on Testnet: [`CC76G3S7BYQJN5A4ZDKMAF52LHNR3WLUVHLNWEAOYMBQ3JLUEJZXT2I5`](https://stellar.expert/explorer/testnet/contract/CC76G3S7BYQJN5A4ZDKMAF52LHNR3WLUVHLNWEAOYMBQ3JLUEJZXT2I5)
- Demo evidence (every hash below, machine-readable): [`deployments/demo-evidence.json`](deployments/demo-evidence.json)
- `npm run verify` re-checks every claimed hash against the network and every
  number against the contract state.

## The problem

Agents now hold wallets. x402 and MPP payments are live on Stellar, and an agent
that buys compute, API calls or data needs a key that can move money while nobody
is watching. Today teams solve that in one of two unsatisfying ways:

1. **A funded hot wallet.** Simple, and the blast radius of a leaked key is
   everything in it.
2. **Counters in the team's own backend.** The agent asks the backend for
   permission, the backend tracks the budget. But the key can still be used
   directly, and the audit trail lives on a server nobody else can verify.

OrbitGuard moves the limit into the account. Funds sit in a contract; the agent
gets a *permission*, not a balance. Every payment is evaluated on-chain against
the policy, settles from the vault, and leaves a receipt that anyone can read.

## What the contract enforces

| Rule | Why it exists |
| --- | --- |
| **Per-payment cap** | One runaway call cannot drain the day's budget. |
| **Rolling 24h budget** | Sum of the last 24 hours of receipts — not a counter that resets at midnight, which would allow 2× spending across the boundary. |
| **Per-merchant velocity** | At most *N* payments to the same merchant per hour, so a loop bug cannot hammer one vendor. |
| **Merchant allow-list** | The agent can only pay addresses the owner approved. |
| **Graduated approval** | Below the soft line the agent pays alone. Past the soft line (80% of the daily budget by default) the owner must co-sign the same call. Above the hard cap: never. |
| **USD-denominated caps** | Budgets are in dollars, settlement stays in XLM (or any SAC token). The contract converts with a SEP-40 oracle at payment time. |
| **Oracle freshness** | If the quote is older than `max_price_age` (15 min default) payments **fail closed** instead of trusting a stale price. |
| **Expiry and pause** | A policy can be time-boxed, and the owner can stop all spending with one transaction. |
| **Owner-only control plane** | Only the owner can rotate the agent key, change the policy, deposit or withdraw. |

Errors are typed and stable, so an agent (or its client) can react to them:

| Code | Error | Meaning |
| --- | --- | --- |
| 3 | `Unauthorized` | Caller is not the owner / not the registered agent |
| 4 | `Paused` | Owner paused the policy |
| 5 | `PolicyExpired` | Policy past its expiry |
| 6 | `MerchantNotAllowed` | Recipient not on the allow-list |
| 8 | `OverPerTxCap` | Above the single-payment cap |
| 9 | `OverDailyCap` | Would exceed the rolling 24h budget |
| 10 | `NeedsOwnerApproval` | Past the soft line — owner co-sign required |
| 11 | `VelocityLimit` | Too many payments to this merchant this hour |
| 12 | `StaleOracle` | Price quote too old — payments fail closed |
| 14 | `InsufficientVaultBalance` | Vault does not hold enough of the token |

## How a payment flows

```
agent ──pay(merchant, amount, memo)──────────► OrbitGuard contract
                                                  │ 1. agent auth (Soroban authorization)
                                                  │ 2. policy: paused / expiry / allow-list
                                                  │ 3. Reflector SEP-40 quote → USD value
                                                  │    (stale quote ⇒ reject)
                                                  │ 4. per-tx cap
                                                  │ 5. rolling 24h sum + per-merchant hour
                                                  │ 6. soft line ⇒ NeedsOwnerApproval
                                                  │ 7. token.transfer(vault → merchant)
                                                  ▼
                                            receipt + PaymentSettled event
owner ──pay_escalated(agent, owner, …)──────► same checks, both signatures required
```

The same evaluation is exposed as a read-only `preview(merchant, amount)`, which
is what the dashboard's dry-run panel calls — an agent can ask "would this be
allowed?" without touching state.

## Verified on Stellar Testnet

Deployment (all transactions are public; `npm run verify` re-checks each one):

| Step | Transaction |
| --- | --- |
| upload wasm (`sha256 786afb78…`, 42.2 KB) | [`924f311096097e95…`](https://stellar.expert/explorer/testnet/tx/924f311096097e95b8f09873f158bad0afbdff34856b3ff81167e950672b6cbc) |
| deploy contract | [`092f8ac1e169ee22…`](https://stellar.expert/explorer/testnet/tx/092f8ac1e169ee22fe5a181646d2a11a288a2b4b18b1f764fd2fd547afd835c3) |
| initialize (owner, XLM SAC, Reflector CEX/DEX feed) | [`88c934fcc38274ad…`](https://stellar.expert/explorer/testnet/tx/88c934fcc38274adea2a335e115bba5e7fd56462f7b1a1dd1480fda29f05a71f) |
| set_agent | [`7bc6f0025d2e9181…`](https://stellar.expert/explorer/testnet/tx/7bc6f0025d2e918179a7232c527c9c608b792cfb5ba0a1eda61c04264de8adac) |
| set_policy | [`e9ad0e678e52c951…`](https://stellar.expert/explorer/testnet/tx/e9ad0e678e52c951266e1711d161bc1d4dd492cfc5c3f175e381fb48e5ad94e6) |
| deposit 200 XLM | [`68c27360705be4e4…`](https://stellar.expert/explorer/testnet/tx/68c27360705be4e403dd34915c81acb618eb43cb47addf838adc347214496d2d) |

Policy used in the demo: **$0.60 per payment, $2.00 rolling 24h, owner co-sign
above $1.60, max 3 payments per merchant per hour, oracle quote younger than
900 s, three allow-listed merchants.**

The demo (`npm run demo`) then settles seven payments and gets rejected six
times. Allowed payments, in order:

| # | Invoice | USD | XLM | Transaction |
| --- | --- | --- | --- | --- |
| 1 | `A-1042` | $0.40 | 3.449064 | [`a48eb8f02496…`](https://stellar.expert/explorer/testnet/tx/a48eb8f0249632aef790502fbe9ff15897005d0d61b8c640938f41361bc0d0e6) |
| 2 | `A-1043` | $0.40 | 3.449064 | [`1be20f672bbb…`](https://stellar.expert/explorer/testnet/tx/1be20f672bbb00e14fb6d62b99bb808d5c645ef9bfcbec5c492340d0df90bf50) |
| 3 | `B-2201` | $0.05 | 0.431133 | [`fa45bdcdb3de…`](https://stellar.expert/explorer/testnet/tx/fa45bdcdb3dec5c20063f3c9c285d17effc0fdd35d3461ea5b8af8d82482a965) |
| 4 | `B-2202` | $0.05 | 0.431133 | [`7639095434f6…`](https://stellar.expert/explorer/testnet/tx/7639095434f6a90be74c0d758a534f97883584edaebf581b486eeebb6763e90a) |
| 5 | `B-2203` | $0.05 | 0.431133 | [`eb3538a66909…`](https://stellar.expert/explorer/testnet/tx/eb3538a66909b248c7c007feb4b67bbf18c520eccdefcc6fee3ecae838ff7803) |
| 6 | `C-3301` | $0.50 | 4.311330 | [`fecc3c9332b3…`](https://stellar.expert/explorer/testnet/tx/fecc3c9332b359811e1168f43a2fe6153e96785b9aaea9ddb988c73faf49ce36) |
| 7 | `C-3302-owner-approved` (owner co-signed) | $0.20 | 1.724532 | [`793ee05c9be3…`](https://stellar.expert/explorer/testnet/tx/793ee05c9be3dc67b456613fb7b55768bfa402e52dafba27f4447b536d8c565d) |

Rejected by the contract (the error is returned by the network's execution of the
same call — `preview` and `stellar contract invoke --send=no` reproduce it, and
each code is covered by a unit test):

| Attempt | Result |
| --- | --- |
| $0.90 to an allow-listed merchant | `OverPerTxCap` (#8) — above the $0.60 cap |
| $0.10 to an address not on the allow-list | `MerchantNotAllowed` (#6) |
| 4th $0.05 payment to merchant B inside one hour | `VelocityLimit` (#11) |
| $0.20 that would cross $1.60 without the owner | `NeedsOwnerApproval` (#10) |
| $0.45 more after $1.65 was spent | `OverDailyCap` (#9) |
| agent calling `withdraw` | `Unauthorized` (#3) |

The owner's 0.5 XLM withdrawal (also in the evidence) is
[`ee1d954cc5a7…`](https://stellar.expert/explorer/testnet/tx/ee1d954cc5a74cc7f045036ed3075d122c94644e6808cb4adace73ef899e2a85).

## How to run

Prerequisites: Rust 1.84+ with the `wasm32v1-none` target, Node 22+.

```bash
# 1. dependencies
npm ci

# 2. build the contract wasm
npm run build:wasm          # → contracts/target/wasm32v1-none/release/orbitguard_policy.wasm

# 3. contract unit tests (17 tests, in-memory Soroban host)
npm run test:contract       # or: cargo test --manifest-path contracts/Cargo.toml

# 4. deploy to Testnet, create the policy, fund the vault
npm run deploy              # generates .keys/testnet.json, writes deployments/testnet.json

# 5. run the demo: 7 settled payments, 6 rejections, receipts
npm run demo                # writes deployments/demo-evidence.json

# 6. check everything you just read against the chain
npm run verify

# 7. rebuild the dashboard (docs/ is what GitHub Pages serves)
npm run build:web
```

One command for the whole story, on a fresh machine: `npm ci && npm run build:wasm && npm run deploy && npm run demo && npm run verify`.

Notes:

- `npm run deploy` needs no faucet dance: it uses Friendbot for the four demo
  accounts and writes their secret keys to `.keys/testnet.json` (git-ignored).
  Re-running it deploys a **new** contract; `npm run deploy && npm run demo` is
  therefore a clean restart.
- To re-run only the demo against the existing deployment it must still have
  budget left; otherwise the roll-up shows `OverDailyCap` first.
- To point the client at out-of-band infrastructure, edit `NETWORK` in
  [`sdk/client.js`](sdk/client.js) (RPC URL, Horizon, explorer, passphrase).

## Layout

```
contracts/            Soroban contract (Rust)
  src/lib.rs          policy vault: caps, rolling window, velocity, escalation, receipts
  src/oracle.rs       SEP-40 / Reflector interface (generated client)
  src/test.rs         17 unit tests on the in-memory host
sdk/
  client.js           OrbitGuard client: reads, simulations, multi-party payments
  scval.js            ScVal encoders (policy struct, addresses, i128…)
scripts/
  deploy.js           upload wasm → deploy → initialize → policy → deposit
  demo.js             the end-to-end story above, writes demo-evidence.json
  verify.js           re-checks every hash and number in this README
  check-oracle.js     prints the live Reflector XLM/USD quote
  build-web.js        bundles the dashboard into docs/
web/                  dashboard source (vanilla JS + one CSS file)
deployments/          testnet.json (ids, hashes) and demo-evidence.json
docs/                 built dashboard served by GitHub Pages
```

## Tests

`contracts/src/test.rs` runs against the Soroban host with a mock SEP-40 oracle
and a real Stellar asset contract, and covers: initialization and double-init,
auth separation (agent pays, agent cannot withdraw or rotate), caps, rolling
window reset at 24 h, per-merchant velocity, stale oracle, pause, expiry,
`pay_escalated` vs `pay` in the escalation band, daily-cap enforcement that
escalation cannot bypass, vault balance, and `preview` agreeing with `pay`.

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the tests, the
wasm build and the dashboard bundle on every push.

## Honest status

Working today, verified on Testnet: the contract, the client SDK, the CLI demo,
the dashboard and the evidence above.

Not done yet — worth knowing before anyone builds on it:

- **Testnet only.** No mainnet deployment; the wasm hash is reproducible from
  this commit, but no audit.
- **One owner key.** A production treasury would put the owner behind a
  multisig or a smart account (Stellar's smart-account delegation would fit
  well); the contract only requires *an* address to authorize.
- **One oracle feed.** Reflector's CEX/DEX pulse is used directly. A payment
  guard probably wants a median across Reflector, RedStone, Pyth and Chainlink,
  and a band check that rejects absurd jumps.
- **Receipts are capped on chain.** The last 32 receipts are stored (enough for
  a 24 h window at sane velocities); older ones live only in events.
- **No x402/MPP wire integration yet.** OrbitGuard is the authorization and
  settlement layer; wrapping it in an x402 facilitator endpoint is the obvious
  next step.
- **No upgrade path.** There is no `upgrade` entrypoint; a new policy version
  means a new contract and a migration of the vault balance.
- **Dashboard is read-only.** It cannot sign; the demo CLI holds the keys.

## License

MIT — see [LICENSE](LICENSE).
