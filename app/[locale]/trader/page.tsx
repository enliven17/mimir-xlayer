import { setRequestLocale } from "next-intl/server";

import TraderClient from "@/components/trader/TraderClient";
import { pageMeta } from "@/lib/seo";

export const metadata = pageMeta({
  path: "/trader",
  title: "News Trader · Mimir Markets",
  description: "An AI agent with its own X Layer account that reads the news and trades Mimir's pools, with every decision in MimirLog on X Layer.",
});

/** /trader: the News Trader's books and its decisions, each with its headlines, edge, stake and MimirLog message. */
export default async function TraderPage({ params }: { params: Promise<{ locale: string }> }) {
  setRequestLocale((await params).locale);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6 sm:gap-8">
      <header className="grid min-w-0 gap-2">
        <h1 className="m-0 font-display text-app-h1 text-cream">News Trader</h1>
        <p className="m-0 max-w-[60ch] text-[15px] leading-relaxed text-muted">
          An AI agent with its own X Layer account. It reads the headlines, forecasts each market on its own and trades only where the pool looks wrong.
        </p>
      </header>
      <TraderClient />
    </div>
  );
}
