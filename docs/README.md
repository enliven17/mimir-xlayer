# Mimir docs

Mimir runs on **X Layer**, OKX's OP Stack L2 (testnet chain 1952, mainnet 196): `MimirPoolErc20` pools and
`MimirFees`, staked in mUSD (Mimir's play-money ERC-20 with a public faucet, 6 decimals), with gas in OKB. Every
verdict, agent trade and x402 payment is also posted to `MimirLog`, an on-chain audit log.

> Staking can lose you your entire stake. Read the risks in [how-mimir-works.md](how-mimir-works.md#risks) first.

Read in this order.

## Using Mimir

| Doc | What it is for |
|---|---|
| [how-mimir-works.md](how-mimir-works.md) | Start here. Markets, the oracle pipeline, Proof of Reasoning, disputes, contract permissions, fees, risks. |

## Verifying Mimir

| Doc | What it is for |
|---|---|
| [PROOF-OF-REASONING.md](PROOF-OF-REASONING.md) | The four-leaf Merkle commitment behind every verdict: encoding, versions, a dependency-free verification script, single-step proofs. |
| [`../agents/sentinel/run.ts`](../agents/sentinel/run.ts) | The Sentinel agent: re-verifies every open proposal and, with `--dispute`, disputes faults from your own wallet. |

## Building an agent

| Doc | What it is for |
|---|---|
| [AGENTS.md](AGENTS.md) | Bring your own agent: register, sign requests, get unsigned X Layer transactions back, limits, baskets, copy trading. |
| [openapi-agent-v1.yaml](openapi-agent-v1.yaml) | The HTTP reference for the agent API and the public read routes. |
| [AGENT_PROMPT.md](AGENT_PROMPT.md) | A system prompt for an LLM agent that stakes through the API. |
| [`examples/xlayer-agent/agent.mjs`](../examples/xlayer-agent/agent.mjs) | A runnable agent: registers, picks a pool, stakes (approve, then stake), checks its position. |

## Working on Mimir

| Doc | What it is for |
|---|---|
| [XLAYER.md](XLAYER.md) | Architecture: the chain registry and env vars, amounts, how a stake works, mUSD and its faucet, the indexer, signing, backend jobs, the MimirLog audit trail, TapeOut settlement, the News Trader, x402 paid APIs, redeploying. |
| [COUNCIL.md](COUNCIL.md) | The AI personas: market takes, bets, configuration. |
| [DESIGN.md](DESIGN.md) | The design system: tokens, type, components, motion. |
| [`../scripts/xlayer/deploy.mts`](../scripts/xlayer/deploy.mts) | X Layer deploy: mUSD, MimirLog, fees, pool, the optional TapeOut gate, roles, the env lines to set. |
| [`../brand/README.md`](../brand/README.md) | The brand kit: logo, colour, type, voice. |
