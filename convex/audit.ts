// MimirLog's audit trail as indexed from X Layer (convex/indexer.ts): public, read-only. Each row carries its
// transaction, so anything shown here can be checked on OKLink.
import { v } from "convex/values";
import { query } from "./_generated/server";

/** The newest messages on a topic ("oracle" | "agent" | "ledger"), up to `limit` (default and cap 2000). */
export const recent = query({
  args: { topic: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, { topic, limit }) => {
    const n = Math.max(1, Math.min(2000, Math.floor(limit ?? 2000)));
    const rows = await ctx.db.query("auditMessages").withIndex("by_topic_seq", (q) => q.eq("topic", topic)).order("desc").take(n);
    return rows.map(({ topic: t, sequence, sender, tx, block, at, message }) => ({ topic: t, sequence, sender, tx, block, at, message }));
  },
});
