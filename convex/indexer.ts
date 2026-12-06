// The market indexer on X Layer (convex/crons.ts): pulls MimirPool (and, where deployed, MimirV3) logs since the
// cursor, re-reads every market they touch from the chain (so contract logic is never re-implemented here) and hands
// the snapshots to markets.apply in one transaction. X Layer's 6-dp USDC amounts are scaled to the 18-dp index unit on the
// way in (readVs / readPool below, eventRow in lib/chains/indexer.ts).
// Finality: X Layer is aBFT (a block once read through the relay is final), so the indexer follows its head directly.
// Without the pool contract in the Convex env the chain is disabled: the run returns at once.
import { internalSecret } from "../lib/internal-secrets";
import { createPublicClient, parseEventLogs } from "viem";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, type ActionCtx } from "./_generated/server";
import { chainTransport } from "../lib/chains/client";
import { serverMarketChains, type MarketChainId } from "../lib/chains/registry";
import { eventRow, POOL_ABI, V3_ABI, type DecodedLog, type Kind } from "../lib/chains/indexer";
import { LOG_TOPIC_INDEX, MIMIR_LOG_ABI } from "../lib/xlayer/log";
import { jevEnabled } from "../lib/jev";
import { triageMarket } from "../lib/jev-triage";
import { vChain } from "./schema";
import { readPool, readVs } from "../lib/chains/snapshot";

// Every public X Layer RPC caps eth_getLogs at 100 blocks (~100 s at 1 s blocks), so logs are read in 100-block chunks.
// shortcut: fixed chunk and per-run cap (4,000 blocks, ~67 min of catch-up); raise CHUNK with a keyed provider.
const CHUNK = 100n;
const MAX_CHUNKS = 40;
const TOPIC_NAME = Object.fromEntries(Object.entries(LOG_TOPIC_INDEX).map(([k, i]) => [i, k])) as Record<number, string>;
export const sync = internalAction({
  args: { chain: v.optional(vChain) },
  handler: async (ctx, args) => {
    await ctx.runQuery(internal.marketDeployment.check, {});
    if (process.env.MIMIR_BACKEND_OFF === "1") return; // this deployment is switched off (crons.ts)
    const chainId: MarketChainId = args.chain ?? "xlayer";
    const cfg = serverMarketChains().chains[chainId];
    if (!cfg.enabled) return; // the pool contract is not configured on this deployment
    await ctx.runMutation(internal.admin.beat, { name: `${chainId}-sync` });
    const { mimirPool, fromBlock } = cfg.contracts as { mimirPool: `0x${string}`; fromBlock: bigint };
    // VS duels only where MimirV3 is deployed: without it, no VS log is read and no VS market is indexed.
    const mimirV3 = cfg.contracts.mimirV3;
    const mimirLog = cfg.contracts.mimirLog;
    const client = createPublicClient({ transport: chainTransport(cfg) });

    const cursor = await ctx.runQuery(internal.markets.cursor, { name: chainId });
    let from = cursor === null ? fromBlock : BigInt(cursor) + 1n;
    const head = await client.getBlockNumber();
    const [v3Window, poolWindow] = await Promise.all([
      mimirV3 ? client.readContract({ address: mimirV3, abi: V3_ABI, functionName: "disputeWindow" }) : Promise.resolve(0n),
      client.readContract({ address: mimirPool, abi: POOL_ABI, functionName: "disputeWindow" }),
    ]);
    for (let i = 0; i < MAX_CHUNKS && from <= head; i++) {
      const to = from + CHUNK - 1n < head ? from + CHUNK - 1n : head;
      // No topic filter: the RPC's range limit is far lower with one, so take every log and keep the known events.
      // One request per chunk for every contract: public RPCs rate-limit Convex's shared egress, so fewer calls matter.
      const addresses = [mimirPool, ...(mimirV3 ? [mimirV3] : []), ...(mimirLog ? [mimirLog] : [])];
      const raw = await client.getLogs({ address: addresses, fromBlock: from, toBlock: to });
      const of = (a: string | null | undefined) => (a ? raw.filter((l) => l.address.toLowerCase() === a.toLowerCase()) : []);
      const [v3Raw, poolRaw, logRaw] = [of(mimirV3), of(mimirPool), of(mimirLog)];
      const auditLogs = parseEventLogs({ abi: MIMIR_LOG_ABI, logs: logRaw, eventName: "Message", strict: false });
      const v3Logs = parseEventLogs({ abi: V3_ABI, logs: v3Raw, strict: false });
      const poolLogs = parseEventLogs({ abi: POOL_ABI, logs: poolRaw, strict: false });
      const logs = [
        ...v3Logs.map((l) => ({ kind: "vs" as Kind, log: l as unknown as DecodedLog })),
        ...poolLogs.map((l) => ({ kind: "pool" as Kind, log: l as unknown as DecodedLog })),
      ];

      const touched = new Map<string, { kind: Kind; id: bigint; users: Set<string> }>();
      for (const { kind, log } of logs) {
        const id = log.args.id as bigint;
        const key = `${kind}:${id}`;
        const t = touched.get(key) ?? { kind, id, users: new Set<string>() };
        if (log.eventName === "Staked") t.users.add(log.args.user as string);
        touched.set(key, t);
      }

      const markets = [];
      const positions = [];
      for (const t of touched.values()) {
        const snap = t.kind === "vs" && mimirV3
          ? await readVs(cfg, client, mimirV3, t.id, Number(to), v3Window)
          : await readPool(cfg, client, mimirPool, t.id, [...t.users], Number(to), poolWindow);
        markets.push(snap.market);
        positions.push(...snap.positions);
      }

      // An empty chunk costs no Convex call: the cursor moves with the next non-empty chunk or the run's last one.
      const last = i === MAX_CHUNKS - 1 || to >= head;
      if (!logs.length && !auditLogs.length && !last) {
        from = to + 1n;
        continue;
      }

      // Block times for the activity feed: one read per block that has a log.
      const times = new Map<bigint, number>();
      for (const b of new Set([...logs.map(({ log }) => log.blockNumber), ...auditLogs.map((l) => l.blockNumber)])) {
        times.set(b, Number((await client.getBlock({ blockNumber: b })).timestamp));
      }

      const changes = await ctx.runMutation(internal.markets.apply, {
        name: chainId,
        block: Number(to),
        markets,
        positions,
        events: logs.map(({ kind, log }) => ({ ...eventRow(cfg, kind, log), at: times.get(log.blockNumber) })),
        audit: auditLogs.map((l) => ({
          topic: TOPIC_NAME[Number(l.args.topic)] ?? String(l.args.topic),
          sequence: Number(l.args.sequence),
          sender: String(l.args.sender).toLowerCase(),
          tx: l.transactionHash,
          block: Number(l.blockNumber),
          at: (times.get(l.blockNumber) ?? 0) * 1000,
          message: String(l.args.message ?? "").slice(0, 4096),
        })),
      });
      await notifyTelegram(ctx, changes);
      await triageNew(ctx, changes);
      from = to + 1n;
    }
  },
});

type Change = { type: "new" | "proposed" | "resolved" | "cancelled"; chain: MarketChainId; kind: Kind; marketId: number };

/** Jev's triage of each new market (lib/jev-triage.ts). Off without TYPESAFE_API_KEY: no call, no row. */
async function triageNew(ctx: ActionCtx, changes: Change[]): Promise<void> {
  if (!jevEnabled()) return;
  for (const c of changes) {
    if (c.type !== "new") continue;
    const m = await ctx.runQuery(internal.markets.marketWithPositions, { chain: c.chain, kind: c.kind, marketId: c.marketId });
    if (!m) continue;
    const t = await triageMarket(m);
    if (t) await ctx.runMutation(internal.triage.save, { chain: c.chain, kind: c.kind, marketId: c.marketId, ...t });
  }
}

/**
 * Post what changed to the site's Telegram route (app/api/telegram/market-events), which messages the chats. Off unless
 * TELEGRAM_EVENTS_URL and the events secret (MIMIR_EVENTS_SECRET) are set; a failed post is logged, never retried (alerts are best effort).
 * "New" only for markets opened in the last hour, so a re-index does not announce old markets again.
 * No message on a proposal: people hear once, when the result is final (resolved), not while it can still change.
 */
async function notifyTelegram(ctx: ActionCtx, allChanges: Change[]): Promise<void> {
  const url = process.env.TELEGRAM_EVENTS_URL?.trim();
  const secret = internalSecret("events");
  const changes = allChanges.filter((c) => c.type !== "proposed");
  if (!url || !secret || !changes.length) return;
  const recent = Math.floor(Date.now() / 1000) - 3600;
  const events = [];
  for (const c of changes) {
    const m = await ctx.runQuery(internal.markets.marketWithPositions, { chain: c.chain, kind: c.kind, marketId: c.marketId });
    if (!m || m.isPrivate || (c.type === "new" && m.createdAt < recent)) continue;
    const holders = c.type === "cancelled" ? [{ user: m.creator, side: 1 }] : m.positions.map((p) => ({ user: p.user, side: p.side }));
    events.push({
      type: c.type,
      chain: c.chain,
      kind: m.kind,
      marketId: m.marketId,
      question: m.question,
      labelA: m.labelA,
      labelB: m.labelB,
      stakeA: m.stakeA,
      stakeB: m.stakeB,
      settlementCutoff: m.settlementCutoff,
      eligibleA: m.eligibleA,
      eligibleB: m.eligibleB,
      deadline: m.deadline,
      winner: m.winner,
      summary: m.summary,
      disputableUntil: m.disputableUntil,
      holders,
    });
  }
  if (!events.length) return;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(50_000),
    });
    if (!res.ok) console.warn(`[telegram] market-events ${res.status}`);
  } catch (err) {
    console.warn("[telegram] market-events post failed:", err instanceof Error ? err.message : err);
  }
}
