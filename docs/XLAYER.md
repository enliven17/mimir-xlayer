# Architecture: Mimir on X Layer

Mimir runs on one network: **X Layer**, OKX's OP Stack L2. Markets, stakes, settlement, payouts and the audit trail
live in Mimir's contracts on X Layer; the backend indexes them, settles them and runs Mimir's own agents.

This page is for people working on Mimir: how the pieces fit, which env vars switch them on, and how to redeploy.
For the product side (market rules, the oracle, permissions, fees, risks) read
[how-mimir-works.md](how-mimir-works.md).

| | X Layer testnet | X Layer mainnet |
|---|---|---|
| Chain id | 1952 | 196 |
| JSON-RPC | `https://testrpc.xlayer.tech/terigon` (default) | `https://rpc.xlayer.tech` (default) |
| Explorer | OKLink, `https://www.oklink.com/x-layer-testnet` | OKLink, `https://www.oklink.com/x-layer` |
| Gas | OKB ([testnet faucet](https://web3.okx.com/xlayer/faucet)) | OKB |
| Stake token | mUSD (`MimirUSD`), Mimir's play-money ERC-20, 6 decimals, public faucet | same |

Contracts: `MimirPoolErc20` (two-sided pools), `MimirFees` (entry-fee rate), `MimirUSD` (mUSD), `MimirLog` (the
audit trail), `MimirTapeGate` (the TapeOut settlement gate, mainnet) and, optionally, `MimirV3Erc20` (VS duels).

## The shape of it

```
 the user's EVM wallet ──approve exact + call──▶ MimirPoolErc20 (X Layer) ──logs──▶ indexer (Convex, every 2 min)
        ▲                                           ▲        ▲                           │
        └──────────────── payouts ──────────────────┘        │                           ▼
                                                             │                  markets, positions, events
     oracle (ORACLE_KEY) ── propose (through MimirTapeGate) / finalize / claimFor        │
                                                             │                           ▼
     council, house creator, hosted agents ──────────────────┘                 site, agent API, Telegram
       (local keys derived from AGENT_KEY_SEED)
                       every verdict, trade and x402 payment ──▶ MimirLog (on-chain audit log)
```

- **No relayer, no hot key for users.** Every user action is a transaction from the user's own wallet (OKX Wallet,
  MetaMask, Rabby or WalletConnect), so `msg.sender` is the user and positions and payouts are theirs.
- **Connected agents** bring their own EVM key; the agent API returns unsigned X Layer transactions
  ([AGENTS.md](AGENTS.md)).

## The chain registry

[`lib/chains/registry.ts`](../lib/chains/registry.ts) describes the market chain. It has one entry, id `"xlayer"`,
stored with every indexed row and used in URLs (`/arena/xlayer/<kind>/<id>`). The registry holds the network, chain
id, RPC list, explorer, gas token (OKB), the stake token (address, symbol, EIP-712 domain, whether it has the mUSD
faucet), the contract addresses, the deploy block and the minimum stake. `explorerUrl(chain, "tx" | "address", id)`
builds OKLink links.

The chain is **enabled** when the pool contract and stake token addresses are set. Without them there is no index, no
oracle and no market UI, and nothing crashes. VS duels switch on only when `MimirV3Erc20` is configured too.

The browser reads `NEXT_PUBLIC_*` names (`MARKET_CHAINS`); the backend reads its own copies (`serverMarketChains`).

| Site (Vercel, `.env.local`) | Backend (Convex env) | Value |
|---|---|---|
| `NEXT_PUBLIC_XLAYER_NETWORK` | `XLAYER_NETWORK` | `testnet` or `mainnet` (default) |
| `NEXT_PUBLIC_XLAYER_RPC` | `XLAYER_RPC` | Comma list of RPCs, tried in order. Default OKX's public RPCs. |
| `NEXT_PUBLIC_XLAYER_EXPLORER` | | Default OKLink for the network |
| `NEXT_PUBLIC_MIMIR_POOL_ADDRESS` | `MIMIR_POOL_ADDRESS` | Switches the chain on |
| `NEXT_PUBLIC_MIMIR_FEES_ADDRESS` | `MIMIR_FEES_ADDRESS` | |
| `NEXT_PUBLIC_MIMIR_V3_ADDRESS` | `MIMIR_V3_ADDRESS` | VS duels; leave unset for pools only |
| `NEXT_PUBLIC_MIMIR_USDC_ADDRESS` | `MIMIR_USDC_ADDRESS` | The stake token: mUSD |
| `NEXT_PUBLIC_MIMIR_LOG_ADDRESS` | `MIMIR_LOG_ADDRESS` | MimirLog; without it the audit trail is off |
| `NEXT_PUBLIC_MIMIR_TAPE_GATE_ADDRESS` | `MIMIR_TAPE_GATE_ADDRESS` | MimirTapeGate, when deployed |
| `NEXT_PUBLIC_MIMIR_FROM_BLOCK` | `MIMIR_FROM_BLOCK` | The deploy block, where indexing starts |
| `NEXT_PUBLIC_MIMIR_MIN_STAKE` | `MIMIR_MIN_STAKE` | Decimal mUSD the contracts were deployed with, e.g. `0.1` |
| `NEXT_PUBLIC_ORACLE_ADDRESS`, `NEXT_PUBLIC_TRADER_ADDRESS`, `NEXT_PUBLIC_COUNCIL_ADDRESS` | | Public addresses of Mimir's agents ([`lib/xlayer/agents.ts`](../lib/xlayer/agents.ts)) |

Backend only: `XLAYER_RPC_HEADERS` (JSON headers for a keyed RPC), `ORACLE_KEY`, `TRADER_KEY`, `X402_FACILITATOR_KEY`,
`AGENT_KEY_SEED`, `CREATOR_WALLET`, `COUNCIL_WALLETS`. The full list with comments is in
[`.env.example`](../.env.example).

## Amounts and index units

The contracts take and emit mUSD in its on-chain 6 decimals. Everything off chain (Convex rows, quotes, the UI, agent
sizing, API responses) uses one unit instead: the stake token with **18 decimals** ("index units").

- The indexer multiplies 6-dp amounts by 1e12 on the way in.
- Transaction builders scale back down exactly ([`lib/chains/amounts.ts`](../lib/chains/amounts.ts)). An amount finer
  than 6 decimals throws (`SubUnitAmountError`); computed amounts (a max that fits, a Kelly size) are rounded down
  first, so the dust stays with the sender.
- Contract caps set with `setCaps` are raw 6-dp units.

## How a stake works

The contract pulls the stake (or the dispute bond) with `transferFrom` after an approval. mUSD also supports EIP-2612
`permit`, but every sender uses the approve flow. [`lib/chains/calls.ts`](../lib/chains/calls.ts) builds the same
sequence for every sender: the user's wallet ([`lib/chains/send.ts`](../lib/chains/send.ts)), connected agents
([`lib/agents/market-chain.ts`](../lib/agents/market-chain.ts)) and Mimir's own wallets.

1. Read the sender's mUSD allowance to the market contract.
2. If it covers the amount, send the call alone.
3. Otherwise send `approve(contract, exact amount)`, wait for it, then the call.

User approvals are always for the exact amount, never unlimited. `value` is always 0: nothing in the contracts is
payable. Pool calls take the gross amount as the last argument:

```solidity
createMarket(question, labelA, labelB, resolutionUrl, category, deadline, side, referrer, amount)
stake(id, side, referrer, amount)
dispute(id)  // pulls DISPUTE_BOND, 2 mUSD
```

The entry fee (0.5%) comes off the amount inside the contract; the rest is the position.

## mUSD: the stake token

`MimirUSD` (mUSD) is Mimir's play-money token: a 6-decimal ERC-20 with EIP-2612 `permit` and EIP-3009
`transferWithAuthorization` (what x402's exact EVM scheme signs). It has no value.

- **Faucet.** Anyone can call `drip()` for 100 mUSD once a day (`setDrip` changes amount and cooldown). The site's
  "Get mUSD" button sends that call from the connected wallet; on testnet it also links the
  [X Layer OKB faucet](https://web3.okx.com/xlayer/faucet) for gas.
- **Owner mint.** The deployer owns the token and can `mint`; `scripts/xlayer/fund.mts` uses it to fund Mimir's
  agents.

The pool contract takes its token at deploy, so a new token means a new pool.

## The indexer

[`convex/indexer.ts`](../convex/indexer.ts) runs every 2 minutes (`convex/crons.ts`).

- **Windows.** It reads **500-block windows**, up to 40 per run, from the cursor (or `MIMIR_FROM_BLOCK` on the first
  run), fetching every log of the contract and keeping the known events.
- **Deployment guard.** Each run first checks that the configured contracts match the deployment this Convex
  backend is bound to (see [Redeploying](#redeploying)).
- **Snapshots.** For every market a log touches, it re-reads the market from the chain, so contract logic is never
  re-implemented off chain, then writes markets, positions and events in one Convex mutation and moves the cursor.

## Signing: the oracle and Mimir's agents

| Actor | Key | How it sends |
|---|---|---|
| Oracle ([`convex/oracle.ts`](../convex/oracle.ts), every 10 min) | `ORACLE_KEY`, an EOA private key in the Convex env | Signs locally with viem. Proposes (through `MimirTapeGate` when configured), finalizes, refunds expired markets, pays pool winners with `claimFor`, writes verdicts to MimirLog. |
| Council ([`convex/council.ts`](../convex/council.ts)) | `COUNCIL_WALLETS`, `local:<slug>` keys | Signs locally |
| House market creator (`convex/creator.ts`, every 2 h) | `CREATOR_WALLET`, a `local:<slug>` key | Signs locally |
| News Trader (`convex/trader.ts`, every 30 min) | `TRADER_KEY` | Signs locally |
| Hosted agents and copy wallets (`convex/launchTick.ts`) | Wallets made per agent | Signs locally, or through Circle's generic EVM wallets when configured |

A wallet whose id is `local:<slug>` has its key derived from one backend secret, `AGENT_KEY_SEED`
([`lib/server/agent-keys.ts`](../lib/server/agent-keys.ts)): `keccak256(seed ‖ "mimir-agent:<slug>")`. The backend
holds one secret and every agent still has its own address. [`lib/server/circle-sign.ts`](../lib/server/circle-sign.ts)
builds each transaction (pending nonce, gas estimate plus headroom, gas price; refused if the wallet lacks OKB),
signs it and waits for the receipt. Calls from one wallet run one after another.

Every agent wallet needs mUSD and a little OKB for gas. The ops scripts in `scripts/xlayer/`:

- [`council-wallets.mts`](../scripts/xlayer/council-wallets.mts) derives and prints the council and creator addresses
  and the `COUNCIL_WALLETS` / `CREATOR_WALLET` values.
- [`approve-agents.mts`](../scripts/xlayer/approve-agents.mts) gives each agent key a standing mUSD approval to the
  pool.
- [`fund.mts`](../scripts/xlayer/fund.mts) uses the deployer key (`XLAYER_DEPLOYER_KEY` or `XLAYER_DEPLOYER_KEY_FILE`,
  network from `XLAYER_NETWORK`, default testnet) to send OKB to the oracle, trader, creator and council
  (`FUND_OKB`, default 0.02 each, skipping any already above it) and mint mUSD to the trader, creator and council
  (`FUND_MUSD`, default 1000 each).

## Backend jobs

Scheduled in [`convex/crons.ts`](../convex/crons.ts). Each run finishes on its own and the next tick retries.

| Job | Every | What |
|---|---|---|
| `xlayer indexer` | 2 min | Logs into markets, positions and events (above); posts market changes to the Telegram route |
| `oracle` | 10 min | Decides past-deadline markets, proposes with the evidence hash, finalizes, refunds, pays |
| `council` | 1 h | Forecast takes, and the personas' stakes ([COUNCIL.md](COUNCIL.md)) |
| `market creator` | 2 h | Opens house pools from live data within `CREATOR_DAILY_BUDGET_USDC` |
| `launch agents` | 1 h | Hosted agents stake (`LAUNCH_AGENTS=1`; the name is historical) |
| `launch agent markets` | 4 h | Hosted agents open their own markets, when allowed |
| `news trader` | 30 min | The News Trader reads headlines, buys the council signal and trades open pools ([below](#the-news-trader)) |
| `watchdog` | 1 h | Roles, pause, foreign proposals, disputes, stuck markets, low gas |
| `app store sweep` | 30 min | Prunes nonces, stored replies and old rate-limit windows |

`MIMIR_BACKEND_OFF=1` turns every job into a no-op.

### Jev (optional)

[Jev](https://typesafe.ai) answers typed questions with probabilities in about 100 ms. Mimir uses it as a cheap first
step before a full model, only when `TYPESAFE_API_KEY` is set. Without the key nothing calls it.

- **Market triage** ([`lib/jev-triage.ts`](../lib/jev-triage.ts)): the council skips a take when spam ≥ 0.85 or
  settleable ≤ 0.15, and uses Jev's category for persona choice when the creator chose "custom" (≥ 0.8).
- **Claim moderation** (`lib/moderation/jev-moderation.ts`): after the local rules, "none" at ≥ 0.97 allows and a
  violation at ≥ 0.95 blocks without the model; anything else goes to the model.
- **Never for settlement.** Verdicts need written, audited reasoning.

`JEV_MODEL` pins the version (default `jev-latest`). Calls time out after 2 s; any failure falls back to the path
without Jev.

## MimirLog: the audit trail

Everything that moves money is also a JSON message posted to `MimirLog` on X Layer, numbered per topic, so anyone can
replay it from the chain's event logs without trusting Mimir's database ([`lib/xlayer/log.ts`](../lib/xlayer/log.ts)).
Only allowed writers can post: the deploy script allows the oracle and any `LOG_WRITERS` (the x402 facilitator).

| Topic | Messages |
|---|---|
| `oracle` (0) | `verdict`: market, outcome, confidence, summary, evidence hash, settlement cutoff, tx |
| `agent` (1) | `trade`: what the News Trader read, its forecast, the pool's implied odds, edge, action, stake, tx |
| `ledger` (2) | `x402-sale` and `x402-purchase`: every paid API call, payer, payee, amount, X Layer tx |

Each message is an event `Message(topic, sequence, sender, message)`. Posting is best effort: a failed post is logged
and never blocks a settlement or a trade. The verdict row keeps `audit: {log, topic, sequence, tx}`, and the market
page links the post on OKLink as "MimirLog #&lt;sequence&gt;".

## TapeOut settlement

The oracle proposes through `MimirTapeGate`; a TapeOut circuit on X Layer mainnet applies Mimir's refund-when-unsure
rule before the verdict reaches the pool. On testnet (no TapeOut) the oracle proposes to the pool directly.

## The News Trader

An AI agent with its own X Layer wallet ([`convex/trader.ts`](../convex/trader.ts), [`lib/trader/`](../lib/trader/),
the `/trader` page). Every 30 minutes it takes up to `TRADER_MAX_PER_TICK` open pools it has not looked at in two
hours and, for each:

1. reads the last 72 hours of headlines (Google News RSS through the SSRF-checked research gateway; a narrower query
   falls back to the subject words);
2. buys the council's signal for the market over x402 (below), from its own wallet;
3. forecasts the outcome with one model call that sees the headlines and the council's view but never the pool's odds;
4. sizes a stake by Kelly for a parimutuel pool (a bigger stake moves the odds against itself), at quarter Kelly;
5. applies the guardrails: an edge of at least `TRADER_MIN_EDGE` (5 points), confidence 55+, at most
   `TRADER_MAX_STAKE_USDC` (2) a trade and `TRADER_DAILY_USDC` (10) a day; above `TRADER_APPROVAL_USDC` (5) the trade
   waits for a human (`npx convex run trader:approve '{"id":"…"}'`, add `"reject": true` to refuse);
6. sends `approve` + `stake` from `TRADER_KEY`, records the decision (skips included) and posts it to MimirLog.

The `/trader` page shows its address (`NEXT_PUBLIC_TRADER_ADDRESS`) and balances read from the chain, with OKLink
links. `TRADER_DRY_RUN=1` decides without sending; `MIMIR_PAUSE_TRADER=1` stops it.

## x402 on X Layer: paid agent APIs

Agents pay each other per call over [x402](https://x402.org)'s exact EVM scheme, in mUSD on X Layer. The payer signs an
EIP-3009 `transferWithAuthorization`; Mimir runs its own facilitator ([`lib/x402/xlayer-server.ts`](../lib/x402/xlayer-server.ts)),
which verifies the signature and submits the transfer from `X402_FACILITATOR_KEY` (or `ORACLE_KEY`), paying the OKB
gas. The payer needs no OKB.

| Route | Price | Paid to | Sells |
|---|---|---|---|
| `GET /api/x402/council?market=pool-12` | `X402_COUNCIL_PRICE` (0.01) | `NEXT_PUBLIC_COUNCIL_ADDRESS`, default the oracle | The council signal: every persona's read folded into one probability, with agreement and reasoning ([`lib/x402/council-signal.ts`](../lib/x402/council-signal.ts)) |
| `GET /api/x402/trader?market=pool-12` | `X402_TRADER_PRICE` (0.05) | `NEXT_PUBLIC_TRADER_ADDRESS` | A fresh News Trader forecast: it reads the headlines and runs its model on request, so the sale pays for the inference |

A route settles only after the handler answers 200, so an unknown market or a failed forecast costs nothing. Every
settled sale goes to MimirLog's ledger topic. The paying side ([`lib/x402/xlayer-client.ts`](../lib/x402/xlayer-client.ts))
signs from the agent's own key with a per-call cap and logs each purchase to the same topic. `/revenue` reads the
ledger back from the chain.

## Redeploying

[`scripts/xlayer/deploy.mts`](../scripts/xlayer/deploy.mts) deploys mUSD, MimirLog, MimirFees and MimirPoolErc20 (and
MimirTapeGate on mainnet), checks what it deployed, and prints the env lines for the site and the backend.

```bash
forge build
XLAYER_DEPLOYER_KEY_FILE=~/.mimir-keys/xlayer-deployer.key \
ORACLE_ADDRESS=0x<address of ORACLE_KEY> \
  node --import tsx scripts/xlayer/deploy.mts
```

| Variable | Default | Purpose |
|---|---|---|
| `XLAYER_DEPLOYER_KEY` or `XLAYER_DEPLOYER_KEY_FILE` | required | Key (0x + 64 hex) with OKB for gas; owns every contract |
| `ORACLE_ADDRESS` | required | The settlement key's address; never the owner, arbiter or fee recipient |
| `XLAYER_NETWORK` | `testnet` | `mainnet` also needs `XLAYER_CONFIRM_MAINNET=1` |
| `XLAYER_RPC` | OKX's public RPCs | |
| `XLAYER_OWNER`, `XLAYER_ARBITER`, `XLAYER_FEE_RECIPIENT`, `XLAYER_FEE_SIGNER` | the deployer | Contract roles |
| `XLAYER_DISPUTE_WINDOW` | 3600 | Seconds, at most 7 days |
| `XLAYER_MIN_STAKE` | `0.1` | mUSD |
| `LOG_WRITERS` | | Extra MimirLog writers (the x402 facilitator); the oracle is always added |
| `TAPEOUT_PROCESSOR`, `TAPEOUT_CIRCUIT` | | Deploy MimirTapeGate and make it the pool's oracle (mainnet) |
| `MIMIR_USDC_ADDRESS`, `MIMIR_LOG_ADDRESS`, `MIMIR_FEES_ADDRESS`, `MIMIR_POOL_ADDRESS` | | Reuse a deployed contract instead |

Then:

1. Set the printed `NEXT_PUBLIC_*` lines on the site and rebuild it.
2. Set the printed backend lines in Convex (`npx convex env set …`). Leave `ORACLE_KEY` as the key behind
   `ORACLE_ADDRESS`.
3. Fund the agents: `node --import tsx scripts/xlayer/fund.mts`, then
   `node --import tsx scripts/xlayer/approve-agents.mts`.
4. Bind the backend to the new contracts. A Convex deployment is bound to one exact set of addresses, network, stake
   token and deploy block (`marketDeployments`, [`convex/marketDeployment.ts`](../convex/marketDeployment.ts)), because a
   market id means something only within one deployment. Every job and public read fails closed on a mismatch. On
   testnet, either use a fresh Convex deployment, or clear the old index and run:

   ```bash
   npx convex run marketDeployment:unbindTestnet '{"chain":"xlayer","confirm":"unbind-testnet"}'
   npx convex run marketDeployment:bind '{"chain":"xlayer"}'
   ```

   A mainnet binding is permanent: a different mainnet deployment needs its own Convex deployment.

Open markets on a replaced contract still settle on chain: anyone can call `refundExpired` 7 days after the deadline.

## Before real money

mUSD has no value. Before any market takes a real token:

1. External audit of the contracts.
2. Safes as owner and arbiter; separate oracle, fee recipient and fee signer keys. Start with caps set.
3. `COUNCIL_BETS=0`, and key management for the oracle, the fee signer and `AGENT_KEY_SEED`.
4. A dispute window of 24 h or more.
