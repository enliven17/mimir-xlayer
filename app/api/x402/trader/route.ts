/**
 * GET /api/x402/trader?market=pool-12 — a fresh forecast from the News Trader, sold over x402 and paid in mUSD on
 * X Layer to the trader's own wallet. Each call reads the latest headlines and runs the trader's model on the market
 * (lib/trader/news.ts, lib/trader/estimate.ts), so the sale pays for the inference it triggers.
 *
 * The money goes to the trader's public address (NEXT_PUBLIC_TRADER_ADDRESS, lib/xlayer/agents.ts).
 *
 *   X402_TRADER_PRICE   USDC per forecast, default 0.05
 */
import { NextResponse, type NextRequest } from "next/server";
import { withX402 } from "@x402/next";

import { arcMarketDetail } from "@/lib/server/market-index";
import { estimateMarket } from "@/lib/trader/estimate";
import { fetchHeadlines } from "@/lib/trader/news";
import { parseMarketRef } from "@/lib/x402/council-signal";
import { usdcRoute, x402Server } from "@/lib/x402/xlayer-server";
import { agentAddress } from "@/lib/xlayer/agents";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const price = /^\d+(\.\d{1,6})?$/.test(process.env.X402_TRADER_PRICE ?? "") ? process.env.X402_TRADER_PRICE! : "0.05";

async function payTo(): Promise<string> {
  const account = agentAddress("trader");
  if (!account) throw new Error("the trader's address is not configured (NEXT_PUBLIC_TRADER_ADDRESS)");
  return account;
}

async function handler(req: NextRequest): Promise<NextResponse> {
  const ref = parseMarketRef(req.nextUrl.searchParams.get("market"));
  if (!ref) return NextResponse.json({ success: false, error: "market must be like pool-12" }, { status: 400 });
  // From the index, or straight from the chain when the backend is off.
  const market = await arcMarketDetail(ref.kind, ref.marketId, "xlayer").catch(() => null);
  if (!market) return NextResponse.json({ success: false, error: "no such market" }, { status: 404 });
  const headlines = await fetchHeadlines(market.question).catch(() => []);
  const estimate = await estimateMarket(market, headlines).catch(() => null);
  // A failed forecast answers 503: withX402 settles only on success, so the caller is not charged.
  if (!estimate) return NextResponse.json({ success: false, error: "no forecast right now, try again" }, { status: 503 });
  return NextResponse.json({
    success: true,
    data: {
      market: { ref: `${ref.kind}-${ref.marketId}`, question: market.question, sideA: market.labelA, sideB: market.labelB, deadline: market.deadline },
      forecast: { probabilityA: estimate.probabilityA, confidence: estimate.confidence, rationale: estimate.rationale, model: estimate.model },
      drivers: estimate.drivers.map((i) => headlines[i]).filter(Boolean),
      headlinesRead: headlines.length,
      at: Date.now(),
    },
  });
}

export const GET = withX402(handler, usdcRoute(payTo, price, "Mimir News Trader forecast: a fresh, news-driven probability for one market", "trader-forecast"), x402Server());
