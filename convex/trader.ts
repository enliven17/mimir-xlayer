"use node";

// The News Trader: an AI agent with its own X Layer wallet that trades Mimir's pools on breaking news.
// Each tick it takes a few open pools it has not looked at lately, reads the last 72 hours of headlines for each
// (lib/trader/news.ts), forecasts the outcome without seeing the pool's odds (lib/trader/estimate.ts), and stakes only
// where its forecast beats the pool by a clear edge, sized by parimutuel Kelly inside hard guardrails
// (lib/trader/decide.ts). Stakes go out from its own key (approve exact + stake). Trades above the approval threshold
// wait for a human (`npx convex run trader:approve '{"id":"…"}'`). Every decision, skips included, is recorded and
// posted to MimirLog's agent topic on X Layer.
// Env: TRADER_KEY (its wallet key), the LLM keys, MIMIR_LOG_ADDRESS + ORACLE_KEY (the log writer), X402_COUNCIL_URL, guardrails
// TRADER_MAX_STAKE_USDC, TRADER_DAILY_USDC, TRADER_APPROVAL_USDC, TRADER_MIN_EDGE, TRADER_MAX_PER_TICK;
// MIMIR_PAUSE_TRADER=1 to stop, TRADER_DRY_RUN=1 to decide without sending.
import { v } from "convex/values";
import { createPublicClient, createWalletClient, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, type ActionCtx } from "./_generated/server";
import { indexToUsd, usdToIndex } from "../lib/chains/amounts";
import { agentActionCalls } from "../lib/chains/calls";
import { chainTransport, usdcAllowanceWei, usdcBalanceWei, viemChainOf } from "../lib/chains/client";
import { serverMarketChains, type MarketChain } from "../lib/chains/registry";
import { postLog } from "../lib/xlayer/log";
import type { CouncilSignal } from "../lib/x402/council-signal";
import { xlayerPaidFetch } from "../lib/x402/xlayer-client";
import { DEFAULT_GUARDRAILS, decideTrade, type TraderGuardrails } from "../lib/trader/decide";
import { estimateMarket } from "../lib/trader/estimate";
import { fetchHeadlines } from "../lib/trader/news";

const REEVAL_MS = 2 * 3_600_000;
/** Leave a stake time to land well before betting closes. */
const LEAD_SECONDS = 15 * 60;

type Market = Doc<"markets">;

const num = (v: string | undefined, fallback: number) => (v && Number.isFinite(Number(v)) ? Number(v) : fallback);

function guardrails(e = process.env): TraderGuardrails {
  return {
    ...DEFAULT_GUARDRAILS,
    maxStakeUsd: num(e.TRADER_MAX_STAKE_USDC, DEFAULT_GUARDRAILS.maxStakeUsd),
    dailyLimitUsd: num(e.TRADER_DAILY_USDC, DEFAULT_GUARDRAILS.dailyLimitUsd),
    approvalUsd: num(e.TRADER_APPROVAL_USDC, DEFAULT_GUARDRAILS.approvalUsd),
    minEdge: num(e.TRADER_MIN_EDGE, DEFAULT_GUARDRAILS.minEdge),
  };
}

function trader(chain: MarketChain) {
  const key = process.env.TRADER_KEY?.trim();
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) return null;
  const account = privateKeyToAccount(key as Hex);
  const vchain = viemChainOf(chain);
  const pub = createPublicClient({ chain: vchain, transport: chainTransport(chain) });
  const wallet = createWalletClient({ account, chain: vchain, transport: chainTransport(chain) });
  return { account, pub, wallet };
}
type Trader = NonNullable<ReturnType<typeof trader>>;

/** A standing approve when the allowance is short (lib/chains/calls.ts agentActionCalls), then stake. Returns the stake's tx hash. */
async function sendStake(chain: MarketChain, t: Trader, marketId: number, side: 1 | 2, stakeUsd: number): Promise<Hex> {
  const action = { type: "stake" as const, kind: "pool" as const, marketId, side, stake: usdToIndex(stakeUsd) };
  const allowance = await usdcAllowanceWei(chain, t.account.address, chain.contracts.mimirPool!);
  let hash: Hex | null = null;
  for (const call of agentActionCalls(chain, action, allowance)) {
    hash = await t.wallet.sendTransaction({ to: call.to, data: call.data, value: call.value ?? 0n });
    const rc = await t.pub.waitForTransactionReceipt({ hash, timeout: 90_000 });
    if (rc.status !== "success") throw new Error(`reverted ${hash}`);
  }
  if (!hash) throw new Error("nothing to send");
  return hash;
}

const errText = (e: unknown) => ((e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message ?? String(e)).slice(0, 300);

async function publish(kind: string, body: Record<string, unknown>) {
  try {
    const r = await postLog("agent", kind, body);
    return r ? { log: r.log, topic: r.topic, sequence: r.sequence, tx: r.tx } : undefined;
  } catch (err) {
    console.warn(`[trader] MimirLog post: ${errText(err)}`);
    return undefined;
  }
}

type Buyer = ReturnType<typeof xlayerPaidFetch> | null;

/**
 * The council's x402 endpoint (X402_COUNCIL_URL, e.g. https://xlayer.mimirmarkets.xyz/api/x402/council) and a fetch
 * that pays it in mUSD from the trader's own wallet.
 */
async function councilBuyer(): Promise<{ url: string; get: NonNullable<Buyer> } | null> {
  const key = process.env.TRADER_KEY?.trim();
  if (!key || process.env.TRADER_BUY_COUNCIL === "0") return null;
  const url = process.env.X402_COUNCIL_URL?.trim();
  if (!url) return null;
  return { url, get: xlayerPaidFetch({ privateKey: key, maxUsdc: Number(process.env.TRADER_MAX_SIGNAL_USDC ?? 0.05), buyer: "trader" }) };
}

/** Buys the council signal for a market; null when it is not for sale, has no voices yet, or the payment fails. */
async function buyCouncil(buyer: Awaited<ReturnType<typeof councilBuyer>>, m: Market) {
  if (!buyer) return null;
  try {
    const u = new URL(buyer.url);
    u.searchParams.set("market", `${m.kind}-${m.marketId}`);
    const { data, tx } = await buyer.get<{ signal: CouncilSignal }>(u.toString());
    const s = data.signal;
    return s.probabilityA === null ? null : { probabilityA: s.probabilityA, voices: s.voices, agreement: s.agreement, paymentTx: tx ?? undefined };
  } catch (err) {
    console.warn(`[trader] council signal #${m.marketId}: ${errText(err)}`);
    return null;
  }
}

async function considerMarket(ctx: ActionCtx, chain: MarketChain, t: Trader, m: Market, g: TraderGuardrails, dryRun: boolean, buyer: Awaited<ReturnType<typeof councilBuyer>>) {
  const now = Date.now();
  const base = { chain: "xlayer" as const, kind: m.kind, marketId: m.marketId, question: m.question, at: now };
  const [headlines, council] = await Promise.all([fetchHeadlines(m.question).catch(() => []), buyCouncil(buyer, m)]);
  const estimate = await estimateMarket(m, headlines, council).catch((err) => (console.warn(`[trader] estimate #${m.marketId}: ${errText(err)}`), null));
  if (!estimate) {
    await ctx.runMutation(internal.traderDb.record, { ...base, action: "skip", reason: "no usable forecast", headlines: headlines.map((h) => ({ ...h, driver: false })) });
    return;
  }
  const [bankrollWei, spentTodayUsd] = await Promise.all([usdcBalanceWei(chain, t.account.address), ctx.runQuery(internal.traderDb.spentToday, { now })]);
  const decision = decideTrade(
    { probabilityA: estimate.probabilityA, confidence: estimate.confidence, pool: { a: indexToUsd(m.stakeA), b: indexToUsd(m.stakeB) }, bankrollUsd: indexToUsd(bankrollWei), spentTodayUsd },
    g,
  );
  let action: string = decision.action;
  let reason = decision.reason;
  let txHash: string | undefined;
  if (decision.action === "stake" && !dryRun) {
    try {
      txHash = await sendStake(chain, t, m.marketId, decision.side, decision.stakeUsd);
    } catch (err) {
      action = "failed";
      reason = `${reason} · ${errText(err)}`;
    }
  }
  const row = {
    ...base,
    action,
    reason,
    probabilityA: estimate.probabilityA,
    confidence: estimate.confidence,
    impliedA: decision.impliedA,
    edge: decision.edge,
    rationale: estimate.rationale,
    model: estimate.model,
    headlines: headlines.map((h, i) => ({ ...h, driver: estimate.drivers.includes(i) })),
    ...(council ? { council: { probabilityA: council.probabilityA, voices: council.voices, ...(council.paymentTx ? { paymentTx: council.paymentTx } : {}) } } : {}),
    ...(decision.action !== "skip" ? { side: decision.side, stakeUsd: decision.stakeUsd, expectedProfitUsd: decision.expectedProfitUsd } : {}),
    ...(txHash ? { txHash } : {}),
  };
  const audit = await publish("trade", {
    agent: t.account.address,
    market: `pool-${m.marketId}`,
    question: m.question,
    action,
    pA: estimate.probabilityA,
    confidence: estimate.confidence,
    impliedA: decision.impliedA,
    edge: decision.edge,
    side: row.side,
    stakeUsd: row.stakeUsd,
    drivers: estimate.drivers.map((i) => headlines[i]?.title).filter(Boolean),
    council: council ? { pA: council.probabilityA, voices: council.voices, paymentTx: council.paymentTx } : undefined,
    rationale: estimate.rationale,
    tx: txHash,
  });
  await ctx.runMutation(internal.traderDb.record, { ...row, ...(audit ? { audit } : {}) });
  console.log(`[trader] pool #${m.marketId}: ${action} ${row.stakeUsd ?? ""} ${reason}`);
}

export const tick = internalAction({
  // reconsider: look again at markets decided in the last two hours (a manual run; held markets stay held).
  args: { reconsider: v.optional(v.boolean()) },
  handler: async (ctx, { reconsider }): Promise<void> => {
    const e = process.env;
    if (e.MIMIR_BACKEND_OFF === "1" || e.MIMIR_PAUSE_TRADER === "1") return;
    const chain = serverMarketChains().chains.xlayer;
    const t = trader(chain);
    if (!chain.enabled || !t) return;
    const now = Date.now();
    const [open, recent, held] = await Promise.all([
      ctx.runQuery(internal.markets.openMarkets, { closesAfter: Math.floor(now / 1000) + LEAD_SECONDS, chain: "xlayer" }),
      ctx.runQuery(internal.traderDb.recentlyDecided, { since: now - REEVAL_MS }),
      ctx.runQuery(internal.traderDb.heldMarkets, {}),
    ]);
    const skip = new Set([...(reconsider ? [] : recent), ...held]);
    const mine = t.account.address.toLowerCase();
    const todo = open
      .filter((m) => m.kind === "pool" && m.creator.toLowerCase() !== mine && !skip.has(`${m.kind}:${m.marketId}`))
      .sort((a, b) => a.deadline - b.deadline)
      .slice(0, num(e.TRADER_MAX_PER_TICK, 4));
    const g = guardrails(e);
    const buyer = todo.length ? await councilBuyer().catch(() => null) : null;
    for (const m of todo) {
      try {
        await considerMarket(ctx, chain, t, m, g, e.TRADER_DRY_RUN === "1", buyer);
      } catch (err) {
        console.warn(`[trader] pool #${m.marketId}: ${errText(err)}`);
      }
    }
  },
});

/** A human approves a proposal (a trade above TRADER_APPROVAL_USDC): it is sent now, if the market still takes stakes. */
export const approve = internalAction({
  args: { id: v.id("traderDecisions"), reject: v.optional(v.boolean()) },
  handler: async (ctx, { id, reject }): Promise<void> => {
    if (reject) {
      await ctx.runMutation(internal.traderDb.settleProposal, { id, action: "rejected", reason: "rejected by a human" });
      return;
    }
    const chain = serverMarketChains().chains.xlayer;
    const t = trader(chain);
    if (!t) throw new Error("TRADER_KEY is not set");
    // Claimed before anything is sent; if this action dies mid-send the row stays "approving": held, and counted as spent.
    const row = await ctx.runMutation(internal.traderDb.claimProposal, { id: id as Id<"traderDecisions">, now: Date.now() });
    try {
      const txHash = await sendStake(chain, t, row.marketId, row.side as 1 | 2, row.stakeUsd);
      await publish("trade-approved", { agent: t.account.address, market: `pool-${row.marketId}`, stakeUsd: row.stakeUsd, side: row.side, tx: txHash });
      await ctx.runMutation(internal.traderDb.settleProposal, { id, action: "approved", txHash, reason: "approved by a human" });
    } catch (err) {
      await ctx.runMutation(internal.traderDb.settleProposal, { id, action: "failed", reason: errText(err) });
    }
  },
});
