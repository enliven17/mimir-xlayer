/**
 * GET /api/x402/revenue — what Mimir's agents earned and spent over x402, read from MimirLog's ledger topic on X Layer
 * (lib/x402/ledger.ts). Powers /revenue. Edge-cached for 10 s: the page polls, and the chain is the record.
 */
import { NextResponse } from "next/server";

import { marketChain } from "@/lib/chains/registry";
import { ConvexHttpClient } from "convex/browser";

import { api } from "@/convex/_generated/api";
import { ledgerFromRows, summarizeLedger } from "@/lib/x402/ledger";

export const dynamic = "force-dynamic";

export async function GET() {
  const chain = marketChain();
  const log = chain.contracts.mimirLog;
  if (!log) return NextResponse.json({ success: false, error: "no MimirLog on this deployment" }, { status: 503 });
  try {
    const url = process.env.NEXT_PUBLIC_CONVEX_URL?.trim();
    if (!url) throw new Error("no Convex URL");
    const rows = await new ConvexHttpClient(url).query(api.audit.recent, { topic: "ledger" });
    const summary = summarizeLedger(ledgerFromRows(rows));
    return NextResponse.json(
      { success: true, data: { ...summary, log, network: chain.network, token: chain.usdc.symbol } },
      { headers: { "cache-control": "s-maxage=10, stale-while-revalidate=30" } },
    );
  } catch (err) {
    console.error("[x402 revenue]", err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: "the audit index did not answer" }, { status: 502 });
  }
}
