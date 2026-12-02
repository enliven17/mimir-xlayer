/**
 * GET /api/x402/revenue — what Mimir's agents earned and spent over x402, read from MimirLog's ledger topic on X Layer
 * (lib/x402/ledger.ts). Powers /revenue. Edge-cached for 10 s: the page polls, and the chain is the record.
 */
import { NextResponse } from "next/server";

import { marketChain } from "@/lib/chains/registry";
import { readLedger, summarizeLedger } from "@/lib/x402/ledger";

export const dynamic = "force-dynamic";

export async function GET() {
  const chain = marketChain();
  const log = chain.contracts.mimirLog;
  if (!log) return NextResponse.json({ success: false, error: "no MimirLog on this deployment" }, { status: 503 });
  try {
    const summary = summarizeLedger(await readLedger());
    return NextResponse.json(
      { success: true, data: { ...summary, log, network: chain.network, token: chain.usdc.symbol } },
      { headers: { "cache-control": "s-maxage=10, stale-while-revalidate=30" } },
    );
  } catch (err) {
    console.error("[x402 revenue]", err instanceof Error ? err.message : err);
    return NextResponse.json({ success: false, error: "the X Layer RPC did not answer" }, { status: 502 });
  }
}
