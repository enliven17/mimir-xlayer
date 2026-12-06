// x402 sales queued by the site (lib/x402/xlayer-server.ts) and posted to MimirLog's ledger topic from here: a serverless
// web call cannot wait on an X Layer transaction, a scheduled action can (convex/ledgerNode.ts).
import { v } from "convex/values";

import { internal } from "./_generated/api";
import { mutation } from "./_generated/server";
import { secretMatches } from "../lib/internal-secrets";

export const enqueue = mutation({
  args: { secret: v.string(), kind: v.string(), body: v.string() },
  handler: async (ctx, { secret, kind, body }) => {
    if (!secretMatches("ledger", secret)) throw new Error("not allowed");
    if (kind.length > 40 || body.length > 3000) throw new Error("too large");
    await ctx.scheduler.runAfter(0, internal.ledgerNode.post, { kind, body });
  },
});
