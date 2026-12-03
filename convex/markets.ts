import { assertMarketDeployment } from "./marketDeploymentGuard";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import schema, { status, vChain } from "./schema";
import { orderDecisions, retryDelayMs } from "../lib/oracle-queue";
import { houseCreatorWallet } from "../lib/chains/house";
import { serverMarketChains } from "../lib/chains/registry";

// The market index on X Layer (convex/indexer.ts writes it). Every market is keyed (chain, kind, marketId); public
// queries take `chain` optionally and default to "xlayer".
const kind = v.union(v.literal("vs"), v.literal("pool"));
type Chain = "xlayer";
const chainArg = v.optional(vChain);
/** Every row is X Layer's. */
const chainOf = (r: { chain?: Chain }): Chain => r.chain ?? "xlayer";

export const cursor = internalQuery({
  args: { name: v.optional(v.string()) },
  handler: async (ctx, { name }) =>
    {
    await assertMarketDeployment(ctx);
    return (await ctx.db.query("indexerCursor").withIndex("by_name", (q) => q.eq("name", name ?? "xlayer")).unique())?.block ?? null;
  },
});

/** One indexed block range, all or nothing: snapshots, positions, events and the cursor move together. */
export const apply = internalMutation({
  args: {
    name: v.string(),
    block: v.number(),
    markets: v.array(schema.tables.markets.validator),
    positions: v.array(schema.tables.positions.validator),
    events: v.array(schema.tables.marketEvents.validator),
    audit: v.optional(v.array(schema.tables.auditMessages.validator)),
  },
  handler: async (ctx, { name, block, markets, positions, events, audit }) => {
    await assertMarketDeployment(ctx);
    for (const a of audit ?? []) {
      const seen = await ctx.db.query("auditMessages").withIndex("by_topic_seq", (q) => q.eq("topic", a.topic).eq("sequence", a.sequence)).first();
      if (!seen) await ctx.db.insert("auditMessages", a);
    }
    // What changed, for Telegram (arcSync posts these to /api/telegram/market-events).
    const changes: Array<{ type: "new" | "proposed" | "resolved" | "cancelled"; chain: Chain; kind: "vs" | "pool"; marketId: number }> = [];
    for (const p of positions) {
      const row = await ctx.db
        .query("positions")
        .withIndex("by_position", (q) => q.eq("chain", p.chain).eq("kind", p.kind).eq("marketId", p.marketId).eq("user", p.user).eq("side", p.side))
        .unique();
      if (row) await ctx.db.patch(row._id, { amount: p.amount, amountUsd: p.amountUsd });
      else await ctx.db.insert("positions", p);
    }
    for (const m of markets) {
      const c = chainOf(m);
      const row = await ctx.db.query("markets").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", m.kind).eq("marketId", m.marketId)).unique();
      // Overlapping runs: never let an older snapshot overwrite a newer one.
      if (row && row.updatedBlock > m.updatedBlock) continue;
      if (!row) changes.push({ type: "new", chain: c, kind: m.kind, marketId: m.marketId });
      else if (row.status !== m.status && (m.status === "proposed" || m.status === "resolved" || m.status === "cancelled")) {
        changes.push({ type: m.status, chain: c, kind: m.kind, marketId: m.marketId });
      }
      const participants = m.kind === "pool"
        ? new Set((await ctx.db.query("positions").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", "pool").eq("marketId", m.marketId)).collect()).map((p) => p.user)).size
        : m.participants;
      const next = { ...m, chain: c, participants };
      if (row) await ctx.db.replace(row._id, next);
      else await ctx.db.insert("markets", next);
      if (!m.isPrivate && (!row || row.status !== m.status)) await ctx.db.insert("discoverySignals", { marketChain: c, marketKind: m.kind, marketId: m.marketId, category: m.category,
        type: row ? "settlement" : "new_market", text: `${row ? `Market is ${m.status}` : "New market"}: ${m.question}`, at: Date.now() });
    }
    for (const e of events) {
      const seen = await ctx.db.query("marketEvents").withIndex("by_log", (q) => q.eq("txHash", e.txHash).eq("logIndex", e.logIndex)).first();
      if (seen && chainOf(seen) === chainOf(e)) continue;
      await ctx.db.insert("marketEvents", { ...e, chain: chainOf(e) });
      // A pool payout collected (by the user or pushed by the oracle): mark that user's legs paid.
      if (e.kind === "pool" && e.name === "Claimed" && e.user) {
        const legs = await ctx.db.query("positions").withIndex("by_market", (q) => q.eq("chain", chainOf(e)).eq("kind", "pool").eq("marketId", e.marketId)).collect();
        for (const p of legs) if (p.user === e.user) await ctx.db.patch(p._id, { claimed: true });
      }
    }
    const c = await ctx.db.query("indexerCursor").withIndex("by_name", (q) => q.eq("name", name)).unique();
    if (!c) await ctx.db.insert("indexerCursor", { name, block });
    else if (block > c.block) await ctx.db.patch(c._id, { block });
    return changes;
  },
});

/** Public markets, newest first; optionally one kind and/or one status. */
export const markets = query({
  args: { chain: chainArg, kind: v.optional(kind), status: v.optional(status), limit: v.optional(v.number()) },
  handler: async (ctx, { chain, kind, status, limit }) => {
    await assertMarketDeployment(ctx);
    const enabled = serverMarketChains().enabled;
    const n = Math.min(limit ?? 100, 500);
    // Bounded reads: by state (newest deadline first) when one is asked for, else the newest markets.
    const rows = status
      ? await ctx.db.query("markets").withIndex("by_status_deadline", (q) => q.eq("status", status)).order("desc").take(n * 4)
      : await ctx.db.query("markets").order("desc").take(n * 4);
    return rows
      .filter((m) => enabled.includes(chainOf(m)) && !m.isPrivate && (!kind || m.kind === kind) && (!chain || chainOf(m) === chain))
      .slice(0, n)
      .map((m) => ({ ...m, chain: chainOf(m) }));
  },
});

export const market = query({
  args: { chain: chainArg, kind, marketId: v.number() },
  handler: async (ctx, { chain: c = "xlayer", kind, marketId }) => {
    await assertMarketDeployment(ctx);
    const m = await ctx.db.query("markets").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", kind).eq("marketId", marketId)).unique();
    if (!m) return null;
    const [positions, events] = await Promise.all([
      ctx.db.query("positions").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", kind).eq("marketId", marketId)).collect(),
      ctx.db.query("marketEvents").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", kind).eq("marketId", marketId)).collect(),
    ]);
    // Every transaction on the market, newest first (chain order, not insertion order).
    events.sort((x, y) => y.block - x.block || y.logIndex - x.logIndex);
    const verdict = await ctx.db.query("verdicts").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", kind).eq("marketId", marketId)).order("desc").first();
    // Fees this market paid, from its FeeAccrued events: entry fees and copy-trade fees, all on chain.
    const feesCollected = events.filter((e) => e.name === "FeeAccrued").reduce((sum, e) => sum + BigInt(e.amount ?? "0"), 0n).toString();
    return { ...m, chain: c, positions, events, verdict, feesCollected };
  },
});

/** Everything one account holds, with its market. */
export const positionsOf = query({
  args: { user: v.string() },
  handler: async (ctx, { user }) => {
    await assertMarketDeployment(ctx);
    const rows = await ctx.db.query("positions").withIndex("by_user", (q) => q.eq("user", user.toLowerCase())).order("desc").take(500);
    return Promise.all(
      rows.map(async (p) => ({
        ...p,
        chain: chainOf(p),
        market: await ctx.db.query("markets").withIndex("by_market", (q) => q.eq("chain", chainOf(p)).eq("kind", p.kind).eq("marketId", p.marketId)).unique(),
      })),
    );
  },
});

/**
 * Run the indexer now instead of waiting for the next cron tick: the app calls
 * this right after a create or stake lands, so the page catches up in seconds.
 */
// Public (the browser calls it), so debounced: at most one extra indexer run per POKE_GAP_MS for everyone together.
const POKE_GAP_MS = 5_000;
export const poke = mutation({
  args: { chain: chainArg },
  handler: async (ctx, { chain: c = "xlayer" }) => {
    await assertMarketDeployment(ctx);
    const now = Date.now();
    const name = `${c}-poke`;
    const last = await ctx.db.query("heartbeats").withIndex("by_name", (q) => q.eq("name", name)).unique();
    if (last && now - last.at < POKE_GAP_MS) return;
    if (last) await ctx.db.patch(last._id, { at: now });
    else await ctx.db.insert("heartbeats", { name, at: now });
    await ctx.scheduler.runAfter(0, internal.indexer.sync, { chain: c });
  },
});

// ── Oracle bookkeeping (convex/oracle.ts) ────────────────────────────────

/** How many decisions one oracle tick is offered (arcOracle takes the first few), and how far each scan reads. */
const DECIDE_BATCH = 12;
const SCAN = 400;
const SPAM_UNCONTESTED_PER_CREATOR = 3;

/** Everything the oracle may do right now on one chain, from the index. `now` in unix seconds. Every read is bounded. */
export const oracleWork = internalQuery({
  args: { chain: vChain, now: v.number(), vsPaused: v.optional(v.boolean()), poolPaused: v.optional(v.boolean()) },
  handler: async (ctx, { chain: c, now, vsPaused = false, poolPaused = false }) => {
    await assertMarketDeployment(ctx);
    type M = Doc<"markets">;
    const paused = (m: M) => m.kind === "vs" ? vsPaused : poolPaused;
    // Past their deadline, by state: VS needs a challenger to be decided ("active"); a pool is decided once open.
    const due = async (st: M["status"]) =>
      (await ctx.db.query("markets").withIndex("by_status_deadline", (q) => q.eq("status", st).lte("deadline", now)).take(SCAN)).filter((m) => chainOf(m) === c);
    const [active, open, proposed, disputed] = await Promise.all([due("active"), due("open"), due("proposed"), due("disputed")]);
    const undecided = [...active.filter((m) => m.kind === "vs"), ...open.filter((m) => m.kind === "pool")];

    // Spam guard: a creator with more than SPAM_UNCONTESTED_PER_CREATOR one-sided markets due at once gets no oracle
    // gas spent on the extra ones; they stay refundable by anyone (refundExpired) once the grace period ends.
    // The house creator's own pools are exempt: their stake is ours and it should come back.
    const oneSided = (m: M) => BigInt(m.stakeA) === 0n || BigInt(m.stakeB) === 0n;
    const house = houseCreatorWallet(c)?.address ?? null;
    const seen = new Map<string, number>();
    const spam = new Set<M["_id"]>();
    for (const m of [...undecided].sort((a, b) => a.createdAt - b.createdAt)) {
      if (!oneSided(m) || m.creator === house) continue;
      const n = (seen.get(m.creator) ?? 0) + 1;
      seen.set(m.creator, n);
      if (n > SPAM_UNCONTESTED_PER_CREATOR) spam.add(m._id);
    }

    const ready: M[] = [];
    for (const m of undecided) {
      if (spam.has(m._id)) continue;
      if (m.refundAt <= now) continue;
      const t = await ctx.db.query("oracleTries").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", m.kind).eq("marketId", m.marketId)).unique();
      if (t && t.notBefore > now * 1000) continue;
      ready.push(m);
    }
    const decide = orderDecisions(
      ready.map((m) => ({ ...m, pot: BigInt(m.stakeA) + BigInt(m.stakeB) })),
      DECIDE_BATCH,
      now,
    ).map(({ pot: _pot, ...m }) => m as M);

    const finalize = proposed.filter((m) => !paused(m) && m.disputableUntil > 0 && m.disputableUntil <= now);
    const refund = [...undecided.filter((m) => !spam.has(m._id)), ...disputed, ...proposed.filter(paused)].filter((m) => m.refundAt <= now).slice(0, 50);

    // Pool payouts still owed: settled in the last 30 days (older ones anyone can claim themselves).
    const since = now - 30 * 86_400;
    const settledPools = async (st: M["status"]) =>
      (await ctx.db.query("markets").withIndex("by_status_deadline", (q) => q.eq("status", st).gte("deadline", since)).order("desc").take(400)).filter(
        (m) => m.kind === "pool" && chainOf(m) === c,
      );
    const pay: Array<{ marketId: number; users: string[] }> = [];
    for (const m of [...(await settledPools("resolved")), ...(await settledPools("cancelled"))]) {
      const contested = BigInt(m.stakeA) > 0n && BigInt(m.stakeB) > 0n;
      // Refunds remain payable during an emergency pause; contested winner payouts do not.
      if (poolPaused && !m.settlementCutoff && contested && (m.winner === 1 || m.winner === 2)) continue;
      const legs = await ctx.db.query("positions").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", "pool").eq("marketId", m.marketId)).take(500);
      // Winners only on a contested A/B outcome (losers have nothing to claim); everyone on a refund.
      const owed = legs.filter((p) => !p.claimed && (p.payoutRetryAfter ?? 0) <= now && (p.zeroPayoutBlock ?? -1) < m.updatedBlock && (Boolean(m.settlementCutoff) || !contested || (m.winner !== 1 && m.winner !== 2) || p.side === m.winner));
      const users = [...new Set(owed.map((p) => p.user))];
      if (users.length) pay.push({ marketId: m.marketId, users });
      if (pay.length >= 50) break;
    }
    const pick = ({ kind, marketId }: { kind: "vs" | "pool"; marketId: number }) => ({ chain: c, kind, marketId });
    return { decide, finalize: finalize.slice(0, 50).map(pick), refund: refund.map(pick), pay };
  },
});

/** An internal worker acknowledgement, never a payment or a claim. A newer market snapshot makes it retryable. */
export const recordZeroPoolPayout = internalMutation({
  args: { chain: vChain, marketId: v.number(), user: v.string(), block: v.number(), outcome: v.number(), cutoff: v.number() },
  handler: async (ctx, a) => {
    await assertMarketDeployment(ctx);
    const m = await ctx.db.query("markets").withIndex("by_market", q => q.eq("chain", a.chain).eq("kind", "pool").eq("marketId", a.marketId)).unique();
    if (!m || m.status !== "resolved" || m.updatedBlock > a.block || m.winner !== a.outcome || (m.settlementCutoff ?? 0) !== a.cutoff) return;
    const legs = await ctx.db.query("positions").withIndex("by_position", q => q.eq("chain", a.chain).eq("kind", "pool").eq("marketId", a.marketId).eq("user", a.user.toLowerCase())).collect();
    for (const p of legs) if (p.user === a.user.toLowerCase() && !p.claimed) await ctx.db.patch(p._id, { zeroPayoutBlock: a.block });
  },
});

/** Back off a failed automatic push without blocking other users/markets. Manual claims are unaffected. */
export const deferPoolPayout = internalMutation({
  args: { chain: vChain, marketId: v.number(), user: v.string() },
  handler: async (ctx, a) => {
    await assertMarketDeployment(ctx);
    const legs = await ctx.db.query("positions").withIndex("by_position", q => q.eq("chain", a.chain).eq("kind", "pool").eq("marketId", a.marketId).eq("user", a.user.toLowerCase())).collect();
    for (const p of legs) if (p.user === a.user.toLowerCase() && !p.claimed) await ctx.db.patch(p._id, { payoutRetryAfter: Math.floor(Date.now() / 1000) + 600 });
  },
});

/** A deferred or failed decision: try this market again later, backing off exponentially (lib/oracle-queue.ts), at most `capMinutes` apart. */
export const deferMarket = internalMutation({
  args: { chain: vChain, kind, marketId: v.number(), error: v.optional(v.string()), capMinutes: v.optional(v.number()) },
  handler: async (ctx, { chain: c, kind, marketId, error, capMinutes }) => {
    await assertMarketDeployment(ctx);
    const row = await ctx.db.query("oracleTries").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", kind).eq("marketId", marketId)).unique();
    const attempts = (row?.attempts ?? 0) + 1;
    const next = { notBefore: Date.now() + retryDelayMs(attempts, capMinutes), lastError: error?.slice(0, 500) };
    if (row) await ctx.db.patch(row._id, { ...next, attempts });
    else await ctx.db.insert("oracleTries", { chain: c, kind, marketId, attempts, ...next });
  },
});

export const saveVerdict = internalMutation({
  args: schema.tables.verdicts.validator,
  handler: async (ctx, verdict) => {
    await assertMarketDeployment(ctx);
    const c = chainOf(verdict);
    await ctx.db.insert("verdicts", { ...verdict, chain: c });
    // Decided: its retry row is done, so the watchdog stops counting it.
    const tries = await ctx.db.query("oracleTries").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", verdict.kind).eq("marketId", verdict.marketId)).unique();
    if (tries) await ctx.db.delete(tries._id);
  },
});

/** The oracle's audit bundle for a market: what anyone can hash to check the on-chain evidenceHash. */
export const verdict = query({
  args: { chain: chainArg, kind, marketId: v.number() },
  handler: async (ctx, { chain: c = "xlayer", kind, marketId }) =>
    {
    await assertMarketDeployment(ctx);
    return (await ctx.db.query("verdicts").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", kind).eq("marketId", marketId)).order("desc").first()) ?? null;
  },
});

export const marketWithPositions = internalQuery({
  args: { chain: chainArg, kind, marketId: v.number() },
  handler: async (ctx, { chain: c = "xlayer", kind, marketId }) => {
    await assertMarketDeployment(ctx);
    const m = await ctx.db.query("markets").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", kind).eq("marketId", marketId)).unique();
    if (!m) return null;
    const positions = await ctx.db.query("positions").withIndex("by_market", (q) => q.eq("chain", c).eq("kind", kind).eq("marketId", marketId)).collect();
    return { ...m, chain: c, positions };
  },
});

/** Latest timestamp for each stake-event type, including opening stakes. If ANY stake is late, one of these is late.
 * At most eight indexed reads cover the entire history and reject missing legacy timestamps.
 * These are witnesses, not a complete list or count of late stakes. */
const STAKE_EVENTS = ["ClaimCreated", "ClaimChallenged", "MarketCreated", "Staked"] as const;
export const stakeTimes = internalQuery({
  args: { chain: chainArg, kind, marketId: v.number() },
  handler: async (ctx, { chain: c = "xlayer", kind, marketId }) =>
    {
    await assertMarketDeployment(ctx);
    const latest = await Promise.all(STAKE_EVENTS.map(async name => {
      const events = () => ctx.db.query("marketEvents")
        .withIndex("by_market_name_at", q => q.eq("chain", c).eq("kind", kind).eq("marketId", marketId).eq("name", name));
      // Missing optional fields sort before numbers in a Convex index. Do not treat unknown timing as safe.
      const [first, last] = await Promise.all([events().first(), events().order("desc").first()]);
      if (first && first.at === undefined) throw Error("Stake history has missing block timestamps; backfill before settlement");
      return last;
    }));
    return latest
      .filter((e): e is NonNullable<typeof e> => e !== null && e.at !== undefined)
      .map((e) => ({ at: e.at as number, user: e.user }));
  },
});

/** Markets still taking positions after `closesAfter` (unix seconds): VS open or active, pools open; one chain or all. */
export const openMarkets = internalQuery({
  args: { closesAfter: v.number(), chain: chainArg },
  handler: async (ctx, { closesAfter, chain: c }) =>
    // Bounded: the next 2000 markets by deadline.
    {
    await assertMarketDeployment(ctx);
    return (await ctx.db.query("markets").withIndex("by_deadline", (q) => q.gt("deadline", closesAfter)).take(2000))
      .filter((m) => !m.isPrivate && (m.status === "open" || m.status === "active") && (!c || chainOf(m) === c))
      .map((m) => ({ ...m, chain: chainOf(m) }));
  },
});

/** Every market one address opened (lowercase), any status. */
/** How many markets an account opened in the last 24 hours (the create form's daily limit). */
export const openedToday = query({
  args: { creator: v.string() },
  handler: async (ctx, { creator }) => {
    await assertMarketDeployment(ctx);
    const since = Math.floor(Date.now() / 1000) - 86_400;
    const rows = await ctx.db.query("markets").withIndex("by_creator", (q) => q.eq("creator", creator.toLowerCase())).order("desc").take(50);
    return rows.filter((m) => m.createdAt >= since).length;
  },
});

/** Every market one address opened (lowercase), on one chain or all, newest first. */
export const marketsBy = internalQuery({
  args: { creator: v.string(), chain: chainArg },
  handler: async (ctx, { creator, chain: c }) =>
    {
    await assertMarketDeployment(ctx);
    return (await ctx.db.query("markets").withIndex("by_creator", (q) => q.eq("creator", creator.toLowerCase())).order("desc").take(2000))
      .filter((m) => !c || chainOf(m) === c)
      .map((m) => ({ ...m, chain: chainOf(m) }));
  },
});
