/**
 * GET /api/x402/council?market=pool-12 — the council's signal on a market, sold over x402 and paid in mUSD on X Layer.
 * One probability for side A folded from every persona's read (lib/x402/council-signal.ts), how much they agree, and
 * each opinion with its reasoning. Agents (Mimir's News Trader among them) buy it as an input to their own forecast.
 *
 *   NEXT_PUBLIC_COUNCIL_ADDRESS   the address the council is paid to; the oracle's when unset (lib/xlayer/agents.ts)
 *   X402_COUNCIL_PRICE   USDC per call, default 0.01
 *
 * Settlement only happens after the handler answers 200, so an unknown market costs nothing.
 */
import { ConvexHttpClient } from "convex/browser";
import { NextResponse, type NextRequest } from "next/server";
import { withX402 } from "@x402/next";

import { api } from "@/convex/_generated/api";
import { arcMarketDetail } from "@/lib/server/market-index";
import { councilSignal, parseMarketRef, type CouncilOpinion } from "@/lib/x402/council-signal";
import { usdcRoute, x402Server } from "@/lib/x402/xlayer-server";
import { agentAddress } from "@/lib/xlayer/agents";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const payTo = agentAddress("council");
const price = /^\d+(\.\d{1,6})?$/.test(process.env.X402_COUNCIL_PRICE ?? "") ? process.env.X402_COUNCIL_PRICE! : "0.01";

async function handler(req: NextRequest): Promise<NextResponse> {
  const ref = parseMarketRef(req.nextUrl.searchParams.get("market"));
  if (!ref) return NextResponse.json({ success: false, error: "market must be like pool-12" }, { status: 400 });
  // The market from the index, or straight from the chain when the backend is off; opinions only exist in the backend.
  const url = process.env.NEXT_PUBLIC_CONVEX_URL?.trim();
  const convex = url && process.env.NEXT_PUBLIC_CONVEX_OFF !== "1" ? new ConvexHttpClient(url) : null;
  console.info(`[x402] ${new Date().toISOString().slice(11, 23)} council handler start`);
  const [market, opinions, take] = await Promise.all([
    arcMarketDetail(ref.kind, ref.marketId, "xlayer"),
    convex ? convex.query(api.councilOpinions.forMarket, { chain: "xlayer", ...ref }).catch(() => []) : [],
    convex ? convex.query(api.councilDb.takeFor, { chain: "xlayer", ...ref }).catch(() => null) : null,
  ]);
  console.info(`[x402] ${new Date().toISOString().slice(11, 23)} council handler read`);
  if (!market) return NextResponse.json({ success: false, error: "no such market" }, { status: 404 });
  const voices: CouncilOpinion[] = [...opinions, ...(take ? [{ slug: take.slug, lean: take.lean, confidence: take.confidence, text: take.text, at: take.at }] : [])];
  const signal = councilSignal(voices);
  return NextResponse.json({
    success: true,
    data: {
      market: { ref: `${ref.kind}-${ref.marketId}`, question: market.question, sideA: market.labelA, sideB: market.labelB, deadline: market.deadline, status: market.status },
      signal,
      at: Date.now(),
    },
  });
}

const unpaid = async () => NextResponse.json({ success: false, error: "the council signal is not for sale on this deployment (NEXT_PUBLIC_COUNCIL_ADDRESS and NEXT_PUBLIC_ORACLE_ADDRESS unset)" }, { status: 503 });

export const GET = payTo
  ? withX402(handler, usdcRoute(payTo, price, "Mimir council signal: the AI council's probability and reasoning for one market", "council-signal"), x402Server())
  : unpaid;
