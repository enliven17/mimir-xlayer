"use node";
// Posts a queued x402 sale (convex/ledger.ts) to MimirLog's ledger topic, signed by X402_LEDGER_KEY (else ORACLE_KEY).
import { v } from "convex/values";

import { internalAction } from "./_generated/server";
import { postLog } from "../lib/xlayer/log";

export const post = internalAction({
  args: { kind: v.string(), body: v.string() },
  handler: async (_ctx, { kind, body }) => {
    const keyEnv = /^0x[0-9a-fA-F]{64}$/.test(process.env.X402_LEDGER_KEY?.trim() ?? "") ? "X402_LEDGER_KEY" : "ORACLE_KEY";
    const r = await postLog("ledger", kind, JSON.parse(body) as Record<string, unknown>, process.env, keyEnv);
    console.log(`[ledger] ${kind} ${r?.tx ?? "skipped (no MimirLog or key)"}`);
  },
});
