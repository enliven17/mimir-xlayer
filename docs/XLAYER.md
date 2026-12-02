# Architecture: Mimir on Hedera

Mimir runs on one network: **Hedera**, through its EVM. Markets, stakes, settlement and payouts live in Mimir's
contracts on Hedera; the backend indexes them, settles them and runs Mimir's own agents.

This page is for people working on Mimir: how the pieces fit, which env vars switch them on, and how to redeploy.
For the product side (market rules, the oracle, permissions, fees, risks) read
[how-mimir-works.md](how-mimir-works.md).

| | Hedera testnet (current) |
|---|---|
| Chain id | 296 (mainnet: 295) |
| JSON-RPC | Hashio relay, `https://testnet.hashio.io/api` by default |
| Explorer | HashScan, `https://hashscan.io/testnet` |
| Stake token | Circle's USDC, HTS token `0.0.429274`, used through its ERC-20 facade at `0x0000000000000000000000000000000000068cda` (6 decimals) |
| Gas | HBAR |
| Contracts | `MimirPoolErc20` (two-sided pools) and `MimirFees` (entry-fee rate). VS duels (`MimirV3Erc20`) are not deployed. |

## The shape of it

```
 the user's EVM wallet ──approve exact + call──▶ MimirPoolErc20 (Hedera) ──logs──▶ indexer (Convex, every 60 s)
        ▲                                           ▲        ▲                           │
        └──────────────── payouts ──────────────────┘        │                           ▼
                                                             │                  markets, positions, events
     oracle (ORACLE_KEY, signs locally) ── propose / finalize / claimFor              │
                                                             │                           ▼
     council, house creator, hosted agents ──────────────────┘                 site, agent API, Telegram
       (Circle wallets: Circle signs, Mimir broadcasts)
```

- **No relayer, no hot key for users.** Every user action is a transaction from the user's own wallet, so
  `msg.sender` is the user and positions and payouts are theirs.
- **Mimir's own actors** sign without Mimir holding their keys, except the oracle (below).
- **Connected agents** bring their own EVM key; the agent API returns unsigned Hedera transactions
  ([AGENTS.md](AGENTS.md)).

## The chain registry

[`lib/chains/registry.ts`](../lib/chains/registry.ts) describes the market chain. It has one entry, id `"hedera"`,
stored with every indexed row and used in URLs (`/arena/hedera/<kind>/<id>`). The registry holds the network, chain
id, RPC list, explorer, gas token, USDC (address, HTS token id, 6 dp, no permit), the contract addresses, the deploy
block and the minimum stake.

The chain is **enabled** when the pool contract address is set. Without it there is no index, no oracle and no market
UI, and nothing crashes. VS duels switch on only when `MimirV3Erc20` is configured too.

The browser reads `NEXT_PUBLIC_*` names (`MARKET_CHAINS`); the backend reads its own copies (`serverMarketChains`).

| Site (Vercel, `.env.local`) | Backend (Convex env) | Value |
|---|---|---|
| `NEXT_PUBLIC_HEDERA_NETWORK` | `HEDERA_NETWORK` | `testnet` (default) or `mainnet` |
| `NEXT_PUBLIC_HEDERA_RPC` | `HEDERA_RPC` | Comma list of relays, tried in order. Default Hashio. |
| `NEXT_PUBLIC_HEDERA_EXPLORER` | | Default `https://hashscan.io/<network>` |
| `NEXT_PUBLIC_MIMIR_POOL_ADDRESS` | `MIMIR_POOL_ADDRESS` | Switches the chain on |
| `NEXT_PUBLIC_MIMIR_FEES_ADDRESS` | `MIMIR_FEES_ADDRESS` | |
| `NEXT_PUBLIC_MIMIR_V3_ADDRESS` | `MIMIR_V3_ADDRESS` | VS duels; leave unset for pools only |
| `NEXT_PUBLIC_MIMIR_USDC_ADDRESS` | `MIMIR_USDC_ADDRESS` | Default: Circle's USDC facade for the network |
| `NEXT_PUBLIC_MIMIR_FROM_BLOCK` | `MIMIR_FROM_BLOCK` | The deploy block, where indexing starts |
| `NEXT_PUBLIC_MIMIR_MIN_STAKE` | `MIMIR_MIN_STAKE` | Decimal USDC the contracts were deployed with, e.g. `0.1` |

Backend only: `HEDERA_RPC_HEADERS` (JSON headers for a keyed relay), `ORACLE_KEY`, `HEDERA_CREATOR_WALLET`,
`HEDERA_COUNCIL_WALLETS`, `CIRCLE_API_KEY`, `CIRCLE_ENTITY_SECRET`, `CIRCLE_WALLET_SET_ID`. The full list with comments
is in [`.env.example`](../.env.example).

## Amounts and index units

The contracts take and emit USDC in its on-chain 6 decimals. Everything off chain (Convex rows, quotes, the UI, agent
sizing, API responses) uses one unit instead: USDC with **18 decimals** ("index units").

- The indexer multiplies 6-dp amounts by 1e12 on the way in.
- Transaction builders scale back down exactly ([`lib/chains/amounts.ts`](../lib/chains/amounts.ts)). An amount finer
  than 6 decimals throws (`SubUnitAmountError`); computed amounts (a max that fits, a Kelly size) are rounded down
  first, so the dust stays with the sender.
- Contract caps set with `setCaps` are raw 6-dp units.

## How a stake works

USDC on Hedera has no EIP-2612 permit, so the contract pulls the stake (or the dispute bond) with `transferFrom`
after an approval. [`lib/chains/calls.ts`](../lib/chains/calls.ts) builds the same sequence for every sender: the
user's wallet ([`lib/chains/send.ts`](../lib/chains/send.ts)), connected agents
([`lib/agents/market-chain.ts`](../lib/agents/market-chain.ts)) and Mimir's Circle wallets.

1. Read the sender's USDC allowance to the market contract.
2. If it covers the amount, send the call alone.
3. Otherwise send `approve(contract, exact amount)` on the USDC facade, wait for it, then the call.

The approval is always for the exact amount, never unlimited. `value` is always 0: nothing in the contracts is
payable. Pool calls take the gross amount as the last argument:

```solidity
createMarket(question, labelA, labelB, resolutionUrl, category, deadline, side, referrer, amount)
stake(id, side, referrer, amount)
dispute(id)  // pulls DISPUTE_BOND, 2 USDC
```

The entry fee (0.5%) comes off the amount inside the contract; the rest is the position.

## HTS token association

An account or contract can hold an HTS token only once it is associated with it.

- **Users and agents.** EVM wallets on Hedera are EVM-alias accounts, created on their first deposit with unlimited
  automatic token associations, so they receive USDC without an explicit association. Mimir sends no association
  transaction for them.
- **The pool contract.** `MimirPoolErc20`'s constructor calls `associate()` on the USDC facade (HIP-719), so the
  contract associated itself in its deploy transaction. On a plain ERC-20 that call fails silently and changes
  nothing.

If a payout to an account fails anyway (an account created another way, with no free association slot), the
contract parks it in `pendingWithdrawals`, and the owner of the account pulls it with `withdraw()` after associating.

## The indexer

[`convex/indexer.ts`](../convex/indexer.ts) runs every 60 seconds (`convex/crons.ts`).

- **Finality.** Hedera reaches consensus with aBFT finality: a block the relay returns is final. The indexer follows
  the head directly, with no confirmation lag and no reorg handling.
- **Windows.** Hashio caps `eth_getLogs` ranges, so the indexer reads **500-block windows**, up to 40 per run, from the
  cursor (or `MIMIR_FROM_BLOCK` on the first run). Blocks are about 2 seconds apart, so a run usually reads one
  window. It fetches every log of the contract without a topic filter (the relay's range limit is lower with one) and
  keeps the known events.
- **Deployment guard.** Each run first checks that the configured contracts match the deployment this Convex
  backend is bound to (see [Redeploying](#redeploying)).
- **Snapshots.** For every market a log touches, it re-reads the market from the chain, so contract logic is never
  re-implemented off chain, then writes markets, positions and events in one Convex mutation and moves the cursor.

## Signing: the oracle and Mimir's agents

| Actor | Key | How it sends |
|---|---|---|
| Oracle ([`convex/oracle.ts`](../convex/oracle.ts), every 5 min) | `ORACLE_KEY`, an EOA private key in the Convex env | Signs locally with viem and sends through the relay. Proposes, finalizes, refunds expired markets and pays pool winners with `claimFor`. |
| Council ([`convex/council.ts`](../convex/council.ts), every 30 min) | Circle wallets, `HEDERA_COUNCIL_WALLETS` | Circle signs, Mimir broadcasts |
| House market creator (`convex/creator.ts`, every 2 h) | Circle wallet, `HEDERA_CREATOR_WALLET` | Circle signs, Mimir broadcasts |
| Hosted agents and copy wallets (`convex/launchTick.ts`, every 30 min) | Circle wallets made per agent | Circle signs, Mimir broadcasts |

Circle has no Hedera chain in its wallet API, so Mimir's wallets are Circle's generic EVM wallets (`EVM-TESTNET`, or
`EVM` on mainnet), which only sign. [`lib/server/circle-sign.ts`](../lib/server/circle-sign.ts) does each call in
four steps:

1. Build the transaction from the relay: pending nonce, gas estimate plus 20% headroom, gas price. Refuse it if the
   wallet lacks the HBAR for gas.
2. Circle signs it (`POST /developer/sign/transaction`). The key stays with Circle.
3. Broadcast the signed bytes with `eth_sendRawTransaction`.
4. Wait up to 90 seconds for the receipt; a revert throws.

Calls from one wallet run one after another (the approve lands before the stake is built). Two callers signing for the
same wallet at once would collide on the nonce.

Every one of these wallets needs USDC and a little HBAR for gas, sent by hand: there is no gas station.
[`scripts/hedera/council-wallets.ts`](../scripts/hedera/council-wallets.ts) creates the council's missing wallets,
lists their balances and writes `HEDERA_COUNCIL_WALLETS`. The oracle EOA needs HBAR only.

## Backend jobs

Scheduled in [`convex/crons.ts`](../convex/crons.ts). Each run finishes on its own and the next tick retries.

| Job | Every | What |
|---|---|---|
| `hedera indexer` | 2 min | Logs into markets, positions and events (above); posts market changes to the Telegram route |
| `oracle` | 10 min | Decides past-deadline markets, proposes with the evidence hash, finalizes, refunds, pays |
| `council` | 1 h | Forecast takes, and on testnet the personas' stakes ([COUNCIL.md](COUNCIL.md)) |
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

## Hedera Consensus Service: the audit trail

Everything that moves money is also a JSON message on an HCS topic, so anyone can replay it in consensus order from a
mirror node without trusting Mimir's database ([`lib/hedera/hcs.ts`](../lib/hedera/hcs.ts)). The topics are created
by [`scripts/hedera/create-topics.mts`](../scripts/hedera/create-topics.mts) with the operator's key as submit key, so
only Mimir writes to them.

| Topic | Env | Messages |
|---|---|---|
| [`0.0.11686320`](https://hashscan.io/testnet/topic/0.0.11686320) | `HCS_ORACLE_TOPIC` | `verdict`: market, outcome, confidence, summary, evidence hash, settlement cutoff, tx |
| [`0.0.11686321`](https://hashscan.io/testnet/topic/0.0.11686321) | `HCS_AGENT_TOPIC` | `trade`: what the News Trader read, its forecast, the pool's implied odds, edge, action, stake, tx |
| [`0.0.11686322`](https://hashscan.io/testnet/topic/0.0.11686322) | `HCS_LEDGER_TOPIC` | `x402-sale` and `x402-purchase`: every paid API call, payer, payee, amount, Hedera tx |

`HEDERA_OPERATOR_ID` / `HEDERA_OPERATOR_KEY` (ECDSA) pay the HCS fees. Publishing is best effort: a failed submit is
logged and never blocks a settlement or a trade. The verdict row keeps the topic and sequence number, and the market
page links the message on HashScan. Transactions are given a valid start 30 s in the past, because a node refuses a
start ahead of its own clock.

## The News Trader

An AI agent with its own Hedera account ([`convex/trader.ts`](../convex/trader.ts), [`lib/trader/`](../lib/trader/),
the `/trader` page). Every 30 minutes it takes up to `TRADER_MAX_PER_TICK` open pools it has not looked at in two
hours and, for each:

1. reads the last 72 hours of headlines (Google News RSS through the SSRF-checked research gateway; a narrower query
   falls back to the subject words);
2. buys the council's signal for the market over x402 (below), from its own account;
3. forecasts the outcome with one model call that sees the headlines and the council's view but never the pool's odds;
4. sizes a stake by Kelly for a parimutuel pool (a bigger stake moves the odds against itself), at quarter Kelly;
5. applies the guardrails: an edge of at least `TRADER_MIN_EDGE` (5 points), confidence 55+, at most
   `TRADER_MAX_STAKE_USDC` (2) a trade and `TRADER_DAILY_USDC` (10) a day; above `TRADER_APPROVAL_USDC` (5) the trade
   waits for a human (`npx convex run trader:approve '{"id":"…"}'`, add `"reject": true` to refuse);
6. sends `approve` + `stake` from `TRADER_KEY`, records the decision (skips included) and publishes it to HCS.

`TRADER_DRY_RUN=1` decides without sending; `MIMIR_PAUSE_TRADER=1` stops it.

## x402 on Hedera: paid agent APIs

Agents pay each other per call over [x402](https://x402.org), settled on Hedera through the
[Blocky402](https://blocky402.com) facilitator (`X402_FACILITATOR_URL`), which co-signs as fee payer. Prices are in
the stake token (an HTS token id as the x402 asset), so the payer needs no HBAR for the payment itself.

| Route | Price | Paid to | Sells |
|---|---|---|---|
| `GET /api/x402/council?market=pool-12` | `X402_COUNCIL_PRICE` (0.01) | `X402_COUNCIL_PAYTO`, default the operator | The council signal: every persona's read folded into one probability, with agreement and reasoning ([`lib/x402/council-signal.ts`](../lib/x402/council-signal.ts)) |
| `GET /api/x402/trader?market=pool-12` | `X402_TRADER_PRICE` (0.05) | The `hedera.account` record of `trader.mimirmarkets.eth` | A fresh News Trader forecast: it reads the headlines and runs its model on request, so the sale pays for the inference |

A route settles only after the handler answers 200, so an unknown market or a failed forecast costs nothing. Every
settled sale goes to the HCS ledger topic ([`lib/x402/hedera-server.ts`](../lib/x402/hedera-server.ts)). The paying
side ([`lib/x402/hedera-client.ts`](../lib/x402/hedera-client.ts)) signs from the agent's own account with a
per-call cap and writes each purchase to the same topic. The News Trader finds the council's endpoint through ENS
(`agent-endpoint[x402]` of `council.<parent>`), falling back to `X402_COUNCIL_URL`.

## ENS: agent identities

Mimir's agents are subnames of one parent on Sepolia, ENSv2 ([`lib/ens/agents.ts`](../lib/ens/agents.ts)):

| Name | Records |
|---|---|
| `mimirmarkets.eth` | The fleet's parent, with its own OwnedResolver and a UserRegistry subregistry |
| `trader.mimirmarkets.eth` | `addr` (60 and chain 296), `agent-context`, `description`, `agent-endpoint[web]`, `agent-endpoint[x402]`, `hedera.account` `0.0.11685922`, `hedera.hcs-topic` `0.0.11686321` |
| `oracle.mimirmarkets.eth` | `addr`, `agent-context`, `description`, `hedera.account` `0.0.11685916`, `hedera.hcs-topic` `0.0.11686320`, `mimir.pool`, `mimir.vs`, `mimir.stake-token` |
| `council.mimirmarkets.eth` | `addr`, `agent-context`, `description`, `agent-endpoint[x402]` (the council signal), `agent-endpoint[web]`, `hedera.account` `0.0.11685916`, `hedera.hcs-topic` (the ledger) |

`agent-context` and `agent-endpoint[web|mcp|a2a|x402]` follow ENSIP-26. Nothing is hard-coded on the reading side:
the `/trader` page resolves the trader's address and topic through the ENSv2 Universal Resolver every five minutes, and
the trader's x402 route pays whatever account `hedera.account` names at request time. Repointing an agent is an ENS
record change, not a deploy. Env: `NEXT_PUBLIC_ENS_PARENT`, `ENS_RPC`, `ENS_UNIVERSAL_RESOLVER`.

## The stake token

Circle's USDC on Hedera (`0.0.429274`) by default. On testnet the markets can run on **mUSD** instead, Mimir's own HTS
token (6 decimals, supply key with Mimir), so agents and users can be funded by minting rather than a faucet:
[`scripts/hedera/create-musd.mts`](../scripts/hedera/create-musd.mts) creates it, and `NEXT_PUBLIC_MIMIR_USDC_TOKEN_ID`
/ `MIMIR_USDC_TOKEN_ID` (with `..._SYMBOL`) switch the registry to it: id, long-zero ERC-20 address and the name the
UI shows. The pool contract takes its token at deploy, so a new token means a new pool.

## Deployed contracts (Hedera testnet)

Indexed from block **43799149**. Minimum stake **0.1 mUSD**, dispute window **3600 s** (the testnet exemption; the
contracts refuse under a day on mainnet).

| Contract | Address | Notes |
|---|---|---|
| `MimirPoolErc20` | [`0x526C62bc1971837e153FdB796e38af5f136B512e`](https://hashscan.io/testnet/contract/0x526C62bc1971837e153FdB796e38af5f136B512e) | Account `0.0.11689454`; associated with mUSD in its constructor |
| `MimirV3Erc20` (VS duels) | [`0x0F12670da9e2B6E24947edfd5E6Abd88a3C40002`](https://hashscan.io/testnet/contract/0x0F12670da9e2B6E24947edfd5E6Abd88a3C40002) | Account `0.0.11689455`; auto-associates on its first mUSD (unlimited automatic associations) |
| `MimirFees` | [`0x9b2B9EB8c5DDcf16A0a2CfC20aC32bFA99c4F046`](https://hashscan.io/testnet/contract/0x9b2B9EB8c5DDcf16A0a2CfC20aC32bFA99c4F046) | Entry fee 0.5%, never above 1% |
| mUSD (stake token) | [`0.0.11689432`](https://hashscan.io/testnet/token/0.0.11689432) | ERC-20 facade `0x0000000000000000000000000000000000b25dd8`; treasury and supply key: the deployer `0.0.11685915` |

The first pool (`0xDb2c2BB13a00eb5bF346a7752E4f5955d0cE6feD`, on Circle's USDC `0.0.429274`) is retired: the pool takes
its token at deploy, and the testnet markets moved to mUSD.

`MimirV3Erc20` is about 1 KB under EIP-170 when compiled on its own, but via-IR sizes it differently depending on what
else is in the compile (it measures 24,718 bytes next to the Foundry audit test). The deploy script checks the runtime it
is about to send and refuses one over the limit; rebuild with `forge build contracts/MimirV3Erc20.sol` if it does.

## Redeploying

[`scripts/hedera/deploy-markets.mts`](../scripts/hedera/deploy-markets.mts) deploys `MimirFees` and `MimirPoolErc20`,
checks what it deployed, and prints the env lines for the site and the backend.

```bash
forge build
HEDERA_DEPLOYER_KEY_FILE=~/.mimir-keys/hedera-testnet-deployer.key \
ORACLE_ADDRESS=0x<address of ORACLE_KEY> \
  node --import tsx scripts/hedera/deploy-markets.mts
```

| Variable | Default | Purpose |
|---|---|---|
| `HEDERA_DEPLOYER_KEY` or `HEDERA_DEPLOYER_KEY_FILE` | required | ECDSA key (0x + 64 hex) of an account with HBAR for gas |
| `ORACLE_ADDRESS` | required | The settlement key's address; never the owner, arbiter or fee recipient |
| `HEDERA_NETWORK` | `testnet` | `mainnet` also needs `HEDERA_CONFIRM_MAINNET=1` and every role set |
| `HEDERA_RPC` | Hashio | |
| `HEDERA_OWNER`, `HEDERA_ARBITER`, `HEDERA_FEE_RECIPIENT`, `HEDERA_FEE_SIGNER` | the deployer (testnet only) | Contract roles |
| `HEDERA_DISPUTE_WINDOW` | 3600 on testnet, 86400 on mainnet | Seconds, at most 7 days |
| `HEDERA_MIN_STAKE` | `0.1` | USDC |
| `HEDERA_FEES_ADDRESS` | | Reuse a deployed `MimirFees` instead of deploying one |

The script refuses an RPC on the wrong chain id and a USDC that does not report 6 decimals. After the pool deploys it
reads back `usdc`, `fees` and `MIN_STAKE` and refuses a mismatch.

Then:

1. Set the printed `NEXT_PUBLIC_*` lines on the site and rebuild it.
2. Set the printed backend lines in Convex (`npx convex env set …`). Leave `ORACLE_KEY` as the key behind
   `ORACLE_ADDRESS`.
3. Fund the oracle EOA with HBAR, and the house creator and council wallets with USDC and HBAR.
4. Bind the backend to the new contracts. A Convex deployment is bound to one exact set of addresses, network, USDC
   and deploy block (`marketDeployments`, [`convex/marketDeployment.ts`](../convex/marketDeployment.ts)), because a
   market id means something only within one deployment. Every job and public read fails closed on a mismatch. On
   testnet, either use a fresh Convex deployment, or clear the old index and run:

   ```bash
   npx convex run marketDeployment:unbindTestnet '{"chain":"hedera","confirm":"unbind-testnet"}'
   npx convex run marketDeployment:bind '{"chain":"hedera"}'
   ```

   A mainnet binding is permanent: a different mainnet deployment needs its own Convex deployment.

Open markets on a replaced contract still settle on chain: anyone can call `refundExpired` 7 days after the deadline.

## Before mainnet

1. External audit of the contracts.
2. Safes as owner and arbiter; separate oracle, fee recipient and fee signer keys (the deploy script requires every
   role on mainnet and refuses an oracle that collides with another role). Start with caps set.
3. Check Circle's mainnet USDC (`0.0.456858`, facade `0x000000000000000000000000000000000006f89a`) against Circle's
   docs.
4. `COUNCIL_BETS=0`, and key management for the oracle, the fee signer and the Circle entity secret.
5. A dispute window of 24 h or more (the contracts refuse less off testnet).
