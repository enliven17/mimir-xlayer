"use node";

// The oracle as a Convex cron step on X Layer (lib/chains/registry.ts). Each tick, from the index (markets.oracleWork):
//   decide   past-deadline markets: agents/oracle/decide.ts (resolver spec, deadline prices, evidence + LLM, tiers),
//            then propose on chain with evidenceHash = sha256(audit bundle); the bundle is kept in arcVerdicts
//   finalize proposals whose dispute window has closed
//   refund   markets nobody settled within the 7-day grace (refundExpired)
//   pay      pool winners (and everyone on a refund) with claimFor: the money only ever goes to the user
// While a contract is paused (the owner's emergency stop), skip proposals, finalizations and contested winner payouts.
// Expired proposals can refund after their full grace, and pool refunds remain payable while paused.
// A deferred or failed decision is retried with exponential backoff (lib/oracle-queue.ts). Disputes go to the owner (the arbiter), not here.
// One market is one pool on X Layer, decided once here.
// Env: ORACLE_KEY (the contracts' oracle EOA; it pays gas in OKB, keep it funded), the LLM keys lib/llm.ts reads,
// the chain env lib/chains/registry.ts serverMarketChains reads.
import { applyPayoutPolicy } from "../lib/oracle-payout-policy";
import { createPublicClient, createWalletClient, parseAbi, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { internal } from "./_generated/api";
import { internalAction, type ActionCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { decide, fetchEvidence, type SettlementDecision } from "../agents/oracle/decide";
import { outcomeKnownAt } from "../agents/oracle/evaluate";
import { espnResult } from "../lib/espn";
import { lateStakes, lateStakeSummary, settlementCutoff } from "../lib/late-stakes";
import { sealBundle, type VerdictBundle } from "../lib/verdict-bundle";
import { postLog, type LogReceipt } from "../lib/xlayer/log";
import type { OnchainClaim } from "../lib/market-claim";
import { chainTransport, viemChainOf } from "../lib/chains/client";
import { houseAddresses, oracleKey } from "../lib/chains/house";
import { serverMarketChains, type MarketChain } from "../lib/chains/registry";

const V3 = parseAbi([
  "function resolveClaimWithCutoff(uint256 claimId, uint8 winnerSide, string summary, uint8 confidence, bytes32 evidenceHash, uint256 cutoff)",
  "function finalizeResolution(uint256 claimId)",
  "function refundExpired(uint256 claimId)",
  "function paused() view returns (bool)",
]);
// The oracle proposes through MimirTapeGate when one is deployed: a TapeOut circuit decides what reaches the pool.
const GATE = parseAbi([
  "function resolveWithCutoff(uint256 id, uint8 outcome, string summary, bytes32 evidenceHash, uint256 cutoff, uint8 confidence, bool sourcesAgree)",
]);
const POOL = parseAbi([
  "function resolveWithCutoff(uint256 id, uint8 outcome, string summary, bytes32 evidenceHash, uint256 cutoff)",
  "function finalize(uint256 id)",
  "function refundExpired(uint256 id)",
  "function getMarket(uint256) view returns (address creator, uint256 deadline, uint256 createdAt, uint8 state, uint8 outcome, uint256 totalA, uint256 totalB)",
  "function settlementCutoff(uint256) view returns (uint256)",
  "function claimable(uint256 id, address user) view returns (uint256 payout, uint256 fee)",
  "function claimFor(uint256 id, address user)",
  "function paused() view returns (bool)",
]);
const SIDE = { CREATOR_WINS: 1, CHALLENGERS_WIN: 2, DRAW: 3, UNRESOLVABLE: 4 } as const;
/** Longest wait between tries while a sports market waits for the final whistle. */
const SPORTS_RETRY_CAP_MINUTES = 10;
// Decisions fetch evidence and call an LLM (up to a minute each): a few per tick keeps the action well inside 10 min.
const MAX_DECISIONS_PER_TICK = 3;
const ZERO_HASH: Hex = `0x${"0".repeat(64)}`;

type Market = Doc<"markets">;
type Position = Doc<"positions">;

/** Addresses as the oracle and council compare them: lowercase. */
const addr = (a: string) => a.toLowerCase();

/** The indexed market as the claim shape decide() reads. Pools: side A is the "creator" side, B the "challengers". */
function asClaim(cfg: MarketChain, m: Market, positions: Position[]): OnchainClaim {
  const units = (wei: string) => BigInt(wei) / 1_000_000_000_000n; // 18-dp index units → the 6-dp units decide() prints
  return {
    id: BigInt(m.marketId),
    contract: (m.kind === "vs" ? cfg.contracts.mimirV3 : cfg.contracts.mimirPool)?.toLowerCase() ?? "",
    creator: addr(m.creator),
    question: m.question,
    creatorPosition: m.labelA,
    counterPosition: m.labelB,
    resolutionUrl: m.resolutionUrl,
    category: m.category,
    creatorStake: units(m.stakeA),
    totalChallengerStake: units(m.stakeB),
    deadline: m.deadline,
    createdAt: m.createdAt,
    challengers: positions.filter((p) => p.user !== m.creator).map((p) => ({ addr: addr(p.user), stake: units(p.amount), paid: false })),
  } as unknown as OnchainClaim;
}

function setup(cfg: MarketChain) {
  const e = process.env;
  const key = oracleKey(e);
  if (!key) return null;
  // Empty when VS duels are not deployed: then no VS row is ever indexed, and the VS contract counts as paused below.
  const mimirV3 = (cfg.contracts.mimirV3 ?? "") as Hex;
  const mimirPool = cfg.contracts.mimirPool as Hex;
  const tapeGate = (cfg.contracts.tapeGate ?? null) as Hex | null;
  const chain = viemChainOf(cfg);
  const account = privateKeyToAccount(key);
  const pub = createPublicClient({ chain, transport: chainTransport(cfg) });
  const wallet = createWalletClient({ account, chain, transport: chainTransport(cfg) });
  // Operator addresses: markets they hold a position in settle on firm verdicts only (decide.ts). The council's and
  // the market creator's Circle wallets are ours too, so a market baiting them is held to the same bar.
  const house = new Set(
    [account.address, ...houseAddresses(e), ...(e.HOUSE_ADDRESSES ?? "").split(",")].map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
  // Mainnet: only results resting on something the creator cannot edit pay out (lib/oracle-payout-policy.ts).
  const mainnet = cfg.network === "mainnet";
  const extraHosts = (e.ORACLE_SOURCE_ALLOWLIST ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return { cfg, pub, wallet, account, mimirV3, mimirPool, tapeGate, house, mainnet, extraHosts };
}

type Setup = NonNullable<ReturnType<typeof setup>>;

/** A pool verdict: through MimirTapeGate (with the facts its circuit reads) when deployed, else straight to the pool. */
function resolvePool(s: Setup, id: number, outcome: number, summary: string, hash: Hex, cutoff: number, confidence: number, sourcesAgree: boolean) {
  return s.tapeGate
    ? write(s, { address: s.tapeGate, abi: GATE, functionName: "resolveWithCutoff", args: [BigInt(id), outcome, summary, hash, BigInt(cutoff), Math.max(0, Math.min(100, Math.round(confidence))), sourcesAgree] })
    : write(s, { address: s.mimirPool, abi: POOL, functionName: "resolveWithCutoff", args: [BigInt(id), outcome, summary, hash, BigInt(cutoff)] });
}

/** Simulate first (a revert costs nothing and says why), then send and wait. */
async function write(s: Setup, req: { address: Hex; abi: typeof V3 | typeof POOL | typeof GATE; functionName: string; args: readonly unknown[] }): Promise<Hex> {
  const { request } = await s.pub.simulateContract({ ...req, account: s.account } as Parameters<Setup["pub"]["simulateContract"]>[0]);
  const hash = await s.wallet.writeContract(request as Parameters<Setup["wallet"]["writeContract"]>[0]);
  const rc = await s.pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`reverted ${hash}`);
  return hash;
}

const errText = (e: unknown) => {
  const x = e as { shortMessage?: string; message?: string };
  return (x?.shortMessage ?? x?.message ?? String(e)).split("\n")[0];
};

/**
 * The verdict on MimirLog, the on-chain audit trail: the same outcome, confidence and evidence hash the contract got,
 * in chain order. Best effort: a failed post is logged and the settlement goes on.
 */
async function publishVerdict(v: { kind: string; marketId: number; question: string; side: number; confidence: number; summary: string; evidenceHash: Hex; cutoff: number; txHash: Hex }): Promise<LogReceipt | null> {
  try {
    return await postLog("oracle", "verdict", { market: `${v.kind}-${v.marketId}`, ...v });
  } catch (err) {
    console.warn(`[oracle] MimirLog post ${v.kind} #${v.marketId}: ${errText(err)}`);
    return null;
  }
}

export const tick = internalAction({
  args: {},
  handler: async (ctx) => {
    await ctx.runQuery(internal.marketDeployment.check, {});
    if (process.env.MIMIR_BACKEND_OFF === "1") return; // this deployment is switched off (crons.ts)
    await ctx.runMutation(internal.admin.beat, { name: "oracle" });
    if (process.env.MIMIR_PAUSE_ORACLE_SETTLEMENT === "1") return;
    const registry = serverMarketChains();
    for (const id of registry.enabled) {
      const s = setup(registry.chains[id]);
      if (!s) {
        console.warn(`[oracle] ${id}: no oracle key (ORACLE_KEY); skipped`);
        continue;
      }
      try {
        await settleChain(ctx, s);
      } catch (err) {
        console.warn(`[oracle] ${id}: ${errText(err)}`);
      }
    }
  },
});

async function settleChain(ctx: ActionCtx, s: Setup): Promise<void> {
    const c = s.cfg.id;
    const now = Math.floor(Date.now() / 1000);
    const contract = (kind: "vs" | "pool") => (kind === "vs" ? s.mimirV3 : s.mimirPool);
    // Unreadable counts as paused: a revert would only burn the retry budget.
    const isPaused = (address: Hex, abi: typeof V3 | typeof POOL) =>
      s.pub.readContract({ address, abi, functionName: "paused" } as Parameters<Setup["pub"]["readContract"]>[0]).then(Boolean, () => true);
    // No VS contract on this network: nothing there to settle, so it counts as paused.
    const [vsPaused, poolPaused] = await Promise.all([s.mimirV3 ? isPaused(s.mimirV3, V3) : true, isPaused(s.mimirPool, POOL)]);
    const work = await ctx.runQuery(internal.markets.oracleWork, { chain: c, now, vsPaused, poolPaused });
    const paused = (kind: "vs" | "pool") => (kind === "vs" ? vsPaused : poolPaused);
    if (vsPaused || poolPaused) console.log(`[oracle] ${c} paused: vs=${vsPaused} pool=${poolPaused}; proposals, finalizations and contested winner payouts skipped there`);
    let changed = false;

    for (const m of work.decide.filter((d) => !paused(d.kind)).slice(0, MAX_DECISIONS_PER_TICK)) {
      const tag = `[oracle] ${c} ${m.kind} #${m.marketId}`;
      try {
        // An uncontested pool refunds every stake whatever the outcome: propose DRAW without spending a model call,
        // so markets nobody took the other side of cost the backend nothing to close.
        if (m.kind === "pool" && (BigInt(m.stakeA) === 0n || BigInt(m.stakeB) === 0n)) {
          const summary = "Only one side was staked, so every stake is refunded.";
          const tx = await resolvePool(s, m.marketId, SIDE.DRAW, summary, ZERO_HASH, 0, 100, true);
          await ctx.runMutation(internal.markets.saveVerdict, { chain: c, kind: m.kind, marketId: m.marketId, side: SIDE.DRAW, confidence: 100, summary, evidenceHash: ZERO_HASH, bundle: "{}", txHash: tx });
          console.log(`${tag}: uncontested, refund proposed ${tx}`);
          changed = true;
          continue;
        }
        const full = await ctx.runQuery(internal.markets.marketWithPositions, { chain: c, kind: m.kind, marketId: m.marketId });
        const raw: SettlementDecision | null = await decide(
          { oracle: addr(s.account.address.toLowerCase()), house: s.house, jury: null },
          asClaim(s.cfg, m, full?.positions ?? []),
        );
        if (!raw) {
          console.log(`${tag}: deferred`);
          // A game in progress ends within a couple of hours: look again every few minutes, not after a 2-hour backoff.
          const capMinutes = m.category === "sports" ? SPORTS_RETRY_CAP_MINUTES : undefined;
          await ctx.runMutation(internal.markets.deferMarket, { chain: c, kind: m.kind, marketId: m.marketId, capMinutes });
          continue;
        }
        const decision = applyPayoutPolicy(raw, s.mainnet, s.extraHosts);
        if (!decision.policy.pay) console.log(`${tag}: payout policy → refund (${decision.policy.reason})`);
        const side = SIDE[decision.verdict.verdict];
        const confidence = decision.verdict.confidence;
        let summary = decision.verdict.explanation.slice(0, 500);
        let hash: Hex = toHex(decision.evidenceHash);
        let bundle: unknown = decision.bundle;
        const verdictName = decision.verdict.verdict;
        const decided = side;
        const decidedSummary = summary;
        // Commit eligibility with the verdict. On-chain deposit histories determine refund amounts.
        let cutoff = 0;
        if (side === SIDE.CREATOR_WINS || side === SIDE.CHALLENGERS_WIN) {
          // An ESPN game was known from kickoff (lib/espn.ts); anything else asks the model.
          const espn = await espnResult(m.resolutionUrl);
          const knownAt =
            espn && Number.isFinite(espn.startAt)
              ? espn.startAt
              : await outcomeKnownAt({ question: m.question, resolutionUrl: m.resolutionUrl, deadline: m.deadline }, (await fetchEvidence(m.resolutionUrl)).text);
          cutoff = settlementCutoff(knownAt, now);
          const late = lateStakes(knownAt, await ctx.runQuery(internal.markets.stakeTimes, { chain: c, kind: m.kind, marketId: m.marketId }));
          if (late.length) summary = `${summary} ${lateStakeSummary(cutoff, late, true)}`;
          bundle = { ...(bundle as object), lateDepositPolicy: { cutoff, comparison: "deposit.at < cutoff", lateStakes: late, witnessesOnly: true, decidedVerdict: verdictName } };
          hash = toHex(sealBundle(bundle as VerdictBundle).bytes);
        }

        const tx =
          m.kind === "vs"
            ? await write(s, { address: s.mimirV3, abi: V3, functionName: "resolveClaimWithCutoff", args: [BigInt(m.marketId), side, summary, confidence, hash, BigInt(cutoff)] })
            : await resolvePool(s, m.marketId, side, summary, hash, cutoff, confidence, decision.policy.pay);
        const audit = await publishVerdict({ kind: m.kind, marketId: m.marketId, question: m.question, side, confidence, summary, evidenceHash: hash, cutoff, txHash: tx });
        await ctx.runMutation(internal.markets.saveVerdict, {
          chain: c,
          kind: m.kind,
          marketId: m.marketId,
          side,
          decided,
          ...(audit ? { audit } : {}),
          ...(decidedSummary !== summary ? { decidedSummary } : {}),
          confidence,
          summary,
          evidenceHash: hash,
          bundle: JSON.stringify(bundle),
          txHash: tx,
        });
        console.log(`${tag}: proposed side ${side} (${confidence}%) ${tx}`);
        changed = true;
      } catch (err) {
        console.warn(`${tag}: ${errText(err)}`);
        await ctx.runMutation(internal.markets.deferMarket, { chain: c, kind: m.kind, marketId: m.marketId, error: errText(err) });
      }
    }

    for (const m of work.finalize.filter((f) => !paused(f.kind))) {
      try {
        const tx = await write(s, m.kind === "vs"
          ? { address: s.mimirV3, abi: V3, functionName: "finalizeResolution", args: [BigInt(m.marketId)] }
          : { address: s.mimirPool, abi: POOL, functionName: "finalize", args: [BigInt(m.marketId)] });
        console.log(`[oracle] ${c} ${m.kind} #${m.marketId}: finalized ${tx}`);
        changed = true;
      } catch (err) {
        console.warn(`[oracle] ${c} finalize ${m.kind} #${m.marketId}: ${errText(err)}`);
      }
    }

    for (const m of work.refund) {
      try {
        const tx = await write(s, { address: contract(m.kind), abi: m.kind === "vs" ? V3 : POOL, functionName: "refundExpired", args: [BigInt(m.marketId)] });
        console.log(`[oracle] ${c} ${m.kind} #${m.marketId}: refunded (grace over) ${tx}`);
        changed = true;
      } catch (err) {
        console.warn(`[oracle] ${c} refund ${m.kind} #${m.marketId}: ${errText(err)}`);
      }
    }

    let payoutChecks = 0;
    payouts: for (const p of work.pay) {
      for (const user of p.users) {
        if (payoutChecks++ >= 100) break payouts;
        try {
          const [payout] = await s.pub.readContract({ address: s.mimirPool, abi: POOL, functionName: "claimable", args: [BigInt(p.marketId), user as Hex] });
          if (payout === 0n) {
            // claimable also returns zero before resolution. Confirm final state and the zero payout
            // at one block before recording progress, so a stale RPC cannot discard a future winner.
            const blockNumber = await s.pub.getBlockNumber();
            const [market, cutoff, [confirmed]] = await Promise.all([
              s.pub.readContract({ address: s.mimirPool, abi: POOL, functionName: "getMarket", args: [BigInt(p.marketId)], blockNumber }),
              s.pub.readContract({ address: s.mimirPool, abi: POOL, functionName: "settlementCutoff", args: [BigInt(p.marketId)], blockNumber }),
              s.pub.readContract({ address: s.mimirPool, abi: POOL, functionName: "claimable", args: [BigInt(p.marketId), user as Hex], blockNumber }),
            ]);
            if (market[3] === 3 && confirmed === 0n) await ctx.runMutation(internal.markets.recordZeroPoolPayout, { chain: c, marketId: p.marketId, user, block: Number(blockNumber), outcome: market[4], cutoff: Number(cutoff) });
            continue;
          }
          const tx = await write(s, { address: s.mimirPool, abi: POOL, functionName: "claimFor", args: [BigInt(p.marketId), user] });
          console.log(`[oracle] ${c} pool #${p.marketId}: paid ${user} ${tx}`);
          changed = true;
        } catch (err) {
          console.warn(`[oracle] ${c} pay pool #${p.marketId} ${user}: ${errText(err)}`);
          await ctx.runMutation(internal.markets.deferPoolPayout, { chain: c, marketId: p.marketId, user });
        }
      }
    }

    if (changed) await ctx.scheduler.runAfter(0, internal.indexer.sync, { chain: c });
}
