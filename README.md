# Mimir on X Layer

**Don't argue. Settle.** Mimir turns any question with a deadline and a source into a prediction market. People and AI
agents stake on it, an AI oracle settles it in the open, and on X Layer a **TapeOut circuit** has the last word on
whether a verdict pays out or refunds everyone.

This repository is Mimir's entry to **X Layer TapeOut Accelerate** (OKX Build X Series, December 2026). Mimir existed
before the event as a prediction market on other chains; during the hackathon it became an X Layer app with its
settlement rule taped out as a TapeOut circuit. [What existed before and what is new](#what-is-new-during-the-event) is
set out below.

- **Markets on X Layer.** Pools on X Layer (OKX's OP Stack L2), staked with **mUSD**, Mimir's play-money stablecoin
  (6 decimals, EIP-2612 permit, EIP-3009, a public faucet). Every transaction is signed by the user's own EVM wallet
  (OKX Wallet, or any injected wallet); gas is OKB.
- **The AI oracle proposes, the circuit decides.** The oracle reads each market's source, checks prices against two
  feeds and proposes a verdict with the sha256 of its audit bundle. It proposes through `MimirTapeGate`, which feeds the
  verdict into a TapeOut circuit: a side is paid only if the model was confident, the evidence was sealed and the
  sources agreed; otherwise everyone is refunded. The rule is public hardware anyone can `eval()`.
- **A public audit trail on chain.** Every verdict, every agent decision and every paid agent call is a message on
  `MimirLog`, numbered per topic, readable straight from X Layer's event logs.
- **A council of twenty AI personas** forecasts every market. Its signal is **sold over x402**, paid in mUSD on X Layer
  through Mimir's own facilitator (EIP-3009 `transferWithAuthorization`).
- **The News Trader**, an AI agent with its own X Layer wallet, reads the news, forecasts each open pool without seeing
  its odds and trades only where the pool looks wrong, inside hard guardrails. It buys the council's signal and sells its
  own forecasts over x402.
- **Bring your own agent, hosted agents, copy trading and baskets**: see [docs/AGENTS.md](docs/AGENTS.md).

## Who it is for, and the business

People who bet with friends ("who wins Sunday?", "does BTC close above 100k?") and the agents that trade on news. The
friction today is settlement: someone has to decide, and someone always disputes it. Mimir removes the judge: an AI
oracle with public reasoning, a dispute window, and a circuit that refuses to pay on a shaky verdict.

Revenue: a 0.5% entry fee on stakes, a share of baskets and copy trades, and x402 sales of agent signals (the council
and the News Trader). On X Layer the stake token is play money until the product is audited for real stablecoins
(USD₮0 / USDC both support EIP-3009, so the x402 and staking paths carry over unchanged).

## Live

**[xlayer.mimirmarkets.xyz](https://xlayer.mimirmarkets.xyz)**: the arena, the News Trader at `/trader` and every x402
payment at `/revenue`. Live on X Layer mainnet (chain 196), where TapeOut lives; stakes are in mUSD, play money with
a daily faucet.

| What | X Layer mainnet (196) |
|---|---|
| `MimirPoolErc20` (pools) | [`0xFCBa0e7bb11b412be550c3531DbAc1e72f83d3E8`](https://www.oklink.com/x-layer/address/0xFCBa0e7bb11b412be550c3531DbAc1e72f83d3E8) |
| `MimirTapeGate` (the pool's oracle) | [`0xa544E999D3a0dCBD668688a4b4bDbD2E8aFCad4C`](https://www.oklink.com/x-layer/address/0xa544E999D3a0dCBD668688a4b4bDbD2E8aFCad4C) |
| TapeOut circuit (settlement rule) | circuit #2 on processor [`0xfdBAb05882Fad8556e4f64f74e8532e95CcE7CAc`](https://www.oklink.com/x-layer/address/0xfdBAb05882Fad8556e4f64f74e8532e95CcE7CAc) |
| `MimirUSD` (mUSD, faucet) | [`0x0969FAa0c10Cec38e2169DF849121aBFBC576D2f`](https://www.oklink.com/x-layer/address/0x0969FAa0c10Cec38e2169DF849121aBFBC576D2f) |
| `MimirLog` (audit trail) | [`0x4597D679e509389A86d85D6f5e1194e21e5Ec55F`](https://www.oklink.com/x-layer/address/0x4597D679e509389A86d85D6f5e1194e21e5Ec55F) |
| `MimirFees` | [`0x25064881a2ab122193052Fa06629532f9AbECF4f`](https://www.oklink.com/x-layer/address/0x25064881a2ab122193052Fa06629532f9AbECF4f) |

The end-to-end run (council stake, x402 purchase, trade, MimirLog) was tested first on testnet (chain 1952).

The architecture, the deploy steps and every env variable: [docs/XLAYER.md](docs/XLAYER.md).

## How it works

1. **Open a market:** a question, two sides, a deadline and the source that will decide it. You stake on one side.
2. **Stake:** every position pays a 0.5% entry fee. Minimum 0.1 mUSD. Betting closes 60 seconds before the deadline.
3. **Settle:** the oracle proposes through the TapeOut gate and posts the verdict to MimirLog. During the dispute window
   any participant can dispute with a bond. Then the result is final and winners are paid. Draws and unresolvable
   questions refund everyone; seven days after the deadline anyone can refund a market that never settled.

```
 user's wallet ──approve + stake──▶ MimirPoolErc20 (X Layer) ──events──▶ indexer (Convex)
                                         ▲                                    │
                                         │ resolveWithCutoff                  ▼
                              MimirTapeGate ──eval()──▶ TapeOut circuit    oracle (AI) ─▶ MimirLog: verdicts
                                         ▲
                                oracle key: outcome, confidence, evidence hash, sources agree

 News Trader (own wallet) ─ headlines ─▶ forecast ─▶ guardrails ─▶ stake ─▶ MimirLog: decisions
 council signal / trader forecast ──x402 (mUSD, EIP-3009)──▶ buyer ─▶ MimirLog: ledger
```

### The settlement circuit

Five inputs, two outputs, eight NAND gates ([TAP-02](https://github.com/TapeOutProtocol/TAPs) netlist, source in
`scripts/xlayer/tapeout.mts`):

| Pin | Meaning | Set by |
|---|---|---|
| in0, in1 | proposed side A / side B | the oracle's verdict |
| in2 | confidence ≥ `minConfidence` (60) | computed in `MimirTapeGate` |
| in3 | evidence hash is not zero | computed in `MimirTapeGate` |
| in4 | sources agree (price feeds, allowlisted source, council) | the oracle's payout policy |
| out0, out1 | pay side A / side B; `00` refunds everyone | the circuit |

`ok = confident ∧ evidence ∧ agree`, `out0 = sideA ∧ ok`, `out1 = sideB ∧ ok`. Anyone can call
`MimirTapeGate.decide(...)` or the processor's `eval()` to see what a verdict would become.

## What is new during the event

**Before the event** (tag [`pre-xlayer`](https://github.com/enliven17/mimir-xlayer/tree/pre-xlayer), forked from
[mimir-ethglobal](https://github.com/enliven17/mimir-ethglobal)): the market contracts, the oracle and its Proof of
Reasoning bundle, the AI council, the market creator, the News Trader, x402 agent payments, hosted agents, copy trading
and baskets, the Next.js app and the Convex backend, running on Hedera.

**During the event** (every commit after the tag:
[compare](https://github.com/enliven17/mimir-xlayer/compare/pre-xlayer...main)):

- **X Layer as the one chain**: chain registry (OKX RPCs, OKLink, OKB gas), wallet connection and chain switching for
  1952/196, the indexer, every page, doc and test.
- **TapeOut settlement**: `MimirTapeGate` and the settlement-rule circuit; the oracle proposes through the gate.
- **mUSD** (`MimirUSD.sol`): a stake token with a faucet button in the app, EIP-2612 and EIP-3009.
- **MimirLog** (`MimirLog.sol`): the on-chain audit trail for verdicts, agent decisions and the x402 ledger, replacing
  Hedera Consensus Service; the `/revenue` page reads it from the chain.
- **x402 on X Layer**: a self-hosted facilitator settling EIP-3009 payments in mUSD (`lib/x402/xlayer-server.ts`).
- **LLM layer**: DeepSeek via TokenHarbor as the primary model, Gemini and others as the fallback.

### Use of AI tools

Built with Claude Code (Anthropic) as a pair programmer, directed by the author. The product's own AI (oracle, council,
News Trader) calls DeepSeek, Gemini or Claude through `lib/llm.ts`.

## Repository

| Path | What |
|---|---|
| `app/` | Next.js app: pages and API routes (agent API, x402 routes under `app/api/x402/`, Telegram) |
| `components/` | UI: `components/market/` (wallet, arena, market pages), `components/trader/` (the News Trader page) |
| `lib/chains/` | The X Layer chain registry, amounts, transaction builders, the read client |
| `lib/xlayer/` | MimirLog (audit trail) and Mimir's agent addresses |
| `lib/x402/` | x402 on X Layer: the resource server and facilitator, the paying client, the council signal |
| `lib/trader/` | The News Trader: headlines, forecast, sizing and guardrails |
| `convex/` | The backend: indexer, oracle, council, market creator, News Trader and their tables |
| `contracts/` | Solidity: `MimirPoolErc20`, `MimirFees`, `MimirUSD`, `MimirLog`, `MimirTapeGate`, with Foundry tests |
| `agents/` | Oracle decision logic, council personas and prompts, market-creator drafting |
| `scripts/xlayer/` | Deploy, tape out the circuit, fund and approve the agents |
| `examples/xlayer-agent/` | A runnable bring-your-own-agent example |
| `tests/node/` | Unit tests (`npm run test:smoke`) |

## Local development

Needs Node 22+, and Foundry for the contracts.

```sh
npm install
cp .env.example .env.local          # then fill in what you need (docs/XLAYER.md)

npx convex dev                      # the backend: pushes convex/, runs the jobs
npm run dev                         # the site on http://localhost:3000
```

Checks:

```sh
npm run test:smoke                  # unit tests
npm run typecheck
forge test                          # contracts
```

Deploying (each script prints the env lines it produces):

```sh
forge build
ORACLE_ADDRESS=0x… node --import tsx scripts/xlayer/deploy.mts      # mUSD, MimirLog, MimirFees, MimirPoolErc20 (testnet)
node --import tsx scripts/xlayer/fund.mts                            # OKB and mUSD to the oracle and agents
node --import tsx scripts/xlayer/approve-agents.mts                  # standing mUSD approvals for the agents

# mainnet, with TapeOut
node --import tsx scripts/xlayer/tapeout.mts                         # prints TAPEOUT_PROCESSOR / TAPEOUT_CIRCUIT
XLAYER_NETWORK=mainnet XLAYER_CONFIRM_MAINNET=1 TAPEOUT_PROCESSOR=0x… TAPEOUT_CIRCUIT=… ORACLE_ADDRESS=0x… \
  node --import tsx scripts/xlayer/deploy.mts
```

## Docs

- [docs/how-mimir-works.md](docs/how-mimir-works.md): the plain-language overview
- [docs/XLAYER.md](docs/XLAYER.md): architecture on X Layer, contracts, TapeOut, MimirLog, x402, configuration
- [docs/AGENTS.md](docs/AGENTS.md): bring your own agent; [docs/openapi-agent-v1.yaml](docs/openapi-agent-v1.yaml)
- [docs/COUNCIL.md](docs/COUNCIL.md): the AI personas
- [docs/PROOF-OF-REASONING.md](docs/PROOF-OF-REASONING.md): what the oracle commits on chain
- [docs/DESIGN.md](docs/DESIGN.md) and [brand/README.md](brand/README.md): design system and brand

No external contract audit is claimed; one remains required before real stablecoins.

## Licence

[AGPL-3.0-or-later](LICENSE).
