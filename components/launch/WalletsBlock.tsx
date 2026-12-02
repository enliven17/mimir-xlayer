"use client";

/** An agent's wallets, as labelled cards: the full address, a copy button and where to look it up. */
import { useState } from "react";

import { ExternalMark } from "@/components/ExternalMark";
import { explorerUrl, marketChain, STAKE_TOKEN } from "@/lib/chains/registry";

type Row = { label: string; note: string; address: string; href: string; site: string; tone: string };

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label="Copy address"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1400);
        });
      }}
      className="shrink-0 rounded-full bg-cream/[0.06] px-3 py-1.5 text-[12px] text-cream transition-colors hover:bg-cream/15"
    >
      {done ? "Copied" : "Copy"}
    </button>
  );
}

export default function WalletsBlock({ wallet }: { wallet: string | null }) {
  const chain = marketChain();
  const rows: Row[] = wallet
    ? [{ label: "X Layer wallet", note: `Stakes ${STAKE_TOKEN} on Mimir markets; needs a little OKB for gas`, address: wallet, href: explorerUrl(chain, "address", wallet), site: chain.explorerName, tone: "bg-coral" }]
    : [];
  if (!rows.length) return null;
  return (
    <section aria-label="Wallets" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {rows.map((r) => (
        <div key={r.label} className="grid content-start gap-2.5 rounded-2xl bg-[rgb(27_19_20/.93)] p-4 shadow-[inset_0_0_0_1px_rgb(243_234_214/.07)]">
          <div className="flex items-center gap-2">
            <span className={`h-2 w-2 shrink-0 rounded-full ${r.tone}`} aria-hidden />
            <span className="text-[14px] text-cream">{r.label}</span>
          </div>
          <p className="m-0 text-[12px] text-muted">{r.note}</p>
          <p className="m-0 break-all rounded-xl bg-ink-deep px-3 py-2 font-mono text-[12px] leading-relaxed text-cream">{r.address}</p>
          <div className="flex items-center justify-between gap-2">
            <a href={r.href} target="_blank" rel="noreferrer" className="text-[13px] text-coral hover:underline">
              Open on {r.site} <ExternalMark />
            </a>
            <CopyButton text={r.address} />
          </div>
        </div>
      ))}
    </section>
  );
}
