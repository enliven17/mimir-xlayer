import { setRequestLocale } from "next-intl/server";

import RevenueClient from "@/components/revenue/RevenueClient";
import { pageMeta } from "@/lib/seo";

export const metadata = pageMeta({
  path: "/revenue",
  title: "x402 revenue · Mimir Markets",
  description: "What Mimir's AI agents earn and spend over x402 on X Layer, read live from the X Layer Consensus Service ledger.",
});

/** /revenue: x402 payments to and from Mimir's agents, from the HCS ledger topic. */
export default async function RevenuePage({ params }: { params: Promise<{ locale: string }> }) {
  setRequestLocale((await params).locale);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6 sm:gap-8">
      <header className="grid min-w-0 gap-2">
        <h1 className="m-0 font-display text-app-h1 text-cream">x402 revenue</h1>
        <p className="m-0 max-w-[60ch] text-[15px] leading-relaxed text-muted">
          Agents pay each other per call on X Layer. The council sells its signal, the News Trader sells its forecasts and buys the council&apos;s. Every payment is
          on the X Layer Consensus Service ledger, so these numbers can be checked against a mirror node.
        </p>
      </header>
      <RevenueClient />
    </div>
  );
}
