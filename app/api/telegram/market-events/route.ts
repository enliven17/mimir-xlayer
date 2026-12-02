/**
 * POST /api/telegram/market-events: the Convex indexer (convex/indexer.ts) posts
 * what changed on any market chain (X Layer); this route turns it into Telegram messages:
 *   new        a market opened → every chat that wants new markets
 *   proposed   the oracle proposed a result → each participant's linked chats
 *   resolved   settled (won / lost / refunded) → each participant's linked chats
 *   cancelled  the creator cancelled → the creator's linked chats
 * Participants are the wallets themselves: a chat follows the EVM wallet it linked. Auth: the events secret (MIMIR_EVENTS_SECRET) as a bearer token.
 */
import { settlementFunding } from "@/lib/late-stakes";
import { secretMatches } from "@/lib/internal-secrets";
import { NextResponse } from "next/server";

import { broadcastArcMarket, deliverArc } from "@/lib/server/telegram";
import { arcMarketUrl, esc, type AlertPref } from "@/lib/telegram";
import { cardTypeFor, cardUrl } from "@/lib/telegram-card";
import { getAddress } from "viem";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

interface ArcEvent {
  type: "new" | "proposed" | "resolved" | "cancelled";
  /** Always "xlayer". */
  chain?: "xlayer";
  kind: "vs" | "pool";
  marketId: number;
  question: string;
  labelA: string;
  labelB: string;
  stakeA: string;
  stakeB?: string;
  settlementCutoff?: number;
  eligibleA?: string;
  eligibleB?: string;
  deadline: number;
  winner: number;
  summary: string;
  disputableUntil: number;
  /** X Layer account → the side it holds (1 or 2). */
  holders: Array<{ user: string; side: number }>;
}

function authorized(req: Request): boolean {
  return secretMatches("events", (req.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
}

const sideName = (e: ArcEvent, s: number) => (s === 1 ? e.labelA : s === 2 ? e.labelB : "");

function personalText(e: ArcEvent, side: number): { text: string; pref: AlertPref } | null {
  const q = esc(e.question.slice(0, 140));
  if (e.type === "resolved") {
    const funding = settlementFunding({ ...e, stakeB: e.stakeB ?? "0" });
    const head = e.winner !== 1 && e.winner !== 2 ? "↩️ <b>Refunded</b>: no winner, every net stake is returned."
      : funding === "refund" ? "↩️ <b>Refunded</b>: no eligible opposition, all net stakes return."
      : funding === "partial" ? "<b>Market settled</b>: late deposits return without profit; earlier deposits settle on the result. View the market for eligibility."
      : e.winner === side ? "🏆 <b>You won</b>" : "❌ <b>You lost</b>";
    return { text: [head, q, e.summary ? `\n<i>${esc(e.summary.slice(0, 300))}</i>` : ""].join("\n").trim(), pref: "alert_results" };
  }
  if (e.type === "proposed") {
    const outlook = e.winner !== 1 && e.winner !== 2 ? "with no winner" : e.winner === side ? "in your favour" : "against you";
    const until = e.disputableUntil ? `\nDisputable until ${new Date(e.disputableUntil * 1000).toUTCString()}` : "";
    return { text: [`⚖️ <b>Result proposed</b> ${outlook}: ${esc(sideName(e, e.winner) || "refund")}`, q, until].join("\n").trim(), pref: "alert_verdicts" };
  }
  if (e.type === "cancelled") return { text: ["🚫 <b>Market cancelled</b>, stake returned", q].join("\n"), pref: "alert_results" };
  return null;
}

export async function POST(req: Request) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { events } = (await req.json().catch(() => ({ events: [] }))) as { events?: ArcEvent[] };
  let sent = 0;
  for (const e of (events ?? []).slice(0, 50)) {
    const chain = "xlayer" as const;
    const url = arcMarketUrl(e.kind, e.marketId, chain);
    if (e.type === "new") {
      await broadcastArcMarket({ question: e.question, stakeA: e.stakeA, deadline: e.deadline, url, card: cardUrl("new", e.kind, e.marketId, undefined, undefined, chain) });
      sent++;
      continue;
    }
    for (const h of e.holders.slice(0, 200)) {
      const msg = personalText(e, h.side);
      if (!msg) continue;
      await deliverArc(getAddress(h.user), msg.text, msg.pref, url, cardUrl(cardTypeFor(e, h.side), e.kind, e.marketId, h.side, undefined, chain));
      sent++;
    }
  }
  return NextResponse.json({ ok: true, sent });
}
