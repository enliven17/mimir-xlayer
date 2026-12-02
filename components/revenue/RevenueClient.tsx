"use client";

/**
 * /revenue body: x402 payments to and from Mimir's agents, live from MimirLog's ledger topic on X Layer
 * (app/api/x402/revenue). Every row links the transaction that moved the money and its MimirLog message number, so nothing here rests on
 * Mimir's own records.
 */
import { useEffect, useState } from "react";

import { ExternalMark } from "@/components/ExternalMark";
import { SURFACE } from "@/components/arena/surface";
import RevenueSkeleton from "@/components/revenue/RevenueSkeleton";
import { Strip, StripCell } from "@/components/ui/Strip";
import { marketExplorerUrl } from "@/lib/chains/links";
import type { LedgerEntry, LedgerSummary } from "@/lib/x402/ledger";

type Revenue = LedgerSummary & { log: string; network: "testnet" | "mainnet"; token: string };

const RESOURCE: Record<string, string> = { "council-signal": "Council signal", "trader-forecast": "News Trader forecast" };
const label = (r: string | null) => (r ? (RESOURCE[r] ?? r) : "–");
const amount = (n: number, token: string) => `${n.toFixed(n < 1 ? 4 : 2)} ${token}`;

function Row({ e, data }: { e: LedgerEntry; data: Revenue }) {
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 border-b border-line py-2.5 text-[13px] last:border-0">
      <span className="truncate text-cream">
        {e.kind === "sale" ? "Sold" : "Bought"} · {label(e.resource ?? (e.url?.includes("council") ? "council-signal" : null))}
      </span>
      <span className="text-right text-cream">{e.units === null ? "–" : amount(e.units / 1e6, data.token)}</span>
      <span className="truncate font-mono text-[12px] text-muted">
        {e.payer ?? "–"} → {e.payTo ?? "–"}
      </span>
      <span className="flex justify-end gap-3 text-[12px]">
        {e.tx ? (
          <a href={marketExplorerUrl("tx", e.tx)} target="_blank" rel="noreferrer" className="text-coral hover:underline">
            payment <ExternalMark />
          </a>
        ) : null}
        <a href={marketExplorerUrl("address", data.log)} target="_blank" rel="noreferrer" className="text-coral hover:underline">
          MimirLog #{e.sequence} <ExternalMark />
        </a>
      </span>
    </li>
  );
}

function Table({ title, rows, token, keyName }: { title: string; rows: Array<{ calls: number; amount: number } & Record<string, unknown>>; token: string; keyName: string }) {
  return (
    <section className={`${SURFACE} p-4`}>
      <h2 className="m-0 mb-2 text-[14px] text-cream">{title}</h2>
      {rows.length ? (
        <ul className="m-0 grid list-none p-0">
          {rows.map((r) => (
            <li key={String(r[keyName])} className="flex justify-between gap-3 border-b border-line py-2 text-[13px] last:border-0">
              <span className="truncate font-mono text-muted">{keyName === "resource" ? label(String(r[keyName])) : String(r[keyName])}</span>
              <span className="shrink-0 text-cream">
                {r.calls} calls · {amount(r.amount, token)}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="m-0 text-[13px] text-muted">Nothing yet.</p>
      )}
    </section>
  );
}

export default function RevenueClient() {
  const [data, setData] = useState<Revenue | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const res = await fetch("/api/x402/revenue");
        const json = (await res.json()) as { success: boolean; data?: Revenue };
        if (!live) return;
        if (json.success && json.data) {
          setData(json.data);
          setError(false);
        } else setError(true);
      } catch {
        if (live) setError(true);
      }
    };
    void load();
    const t = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);

  if (!data) return error ? <p className="m-0 text-[14px] text-muted">The ledger can&apos;t be read right now.</p> : <RevenueSkeleton />;
  return (
    <div className="grid gap-6">
      <Strip label="x402 totals">
        <StripCell label="Paid calls sold" value={data.sales} live />
        <StripCell label="Earned" value={amount(data.earned, data.token)} />
        <StripCell label="Paying agents" value={data.uniquePayers} />
        <StripCell label="Paid calls bought" value={data.purchases} />
        <StripCell label="Spent" value={amount(data.spent, data.token)} />
      </Strip>
      <div className="grid gap-4 sm:grid-cols-2">
        <Table title="By endpoint" rows={data.byResource} token={data.token} keyName="resource" />
        <Table title="By seller account" rows={data.bySeller} token={data.token} keyName="account" />
      </div>
      <section className={`${SURFACE} p-4`}>
        <h2 className="m-0 mb-1 text-[14px] text-cream">Recent payments</h2>
        {data.recent.length ? (
          <ol className="m-0 grid list-none p-0">
            {data.recent.map((e) => (
              <Row key={`${e.sequence}`} e={e} data={data} />
            ))}
          </ol>
        ) : (
          <p className="m-0 text-[13px] text-muted">No paid calls yet.</p>
        )}
        <p className="m-0 mt-3 text-[12px] text-dim">
          Read from the ledger topic of{" "}
          <a href={marketExplorerUrl("address", data.log)} target="_blank" rel="noreferrer" className="text-coral hover:underline">
            MimirLog <ExternalMark />
          </a>{" "}
          on X Layer. Payments are x402 transfers in {data.token}, settled by Mimir&apos;s own facilitator.
        </p>
      </section>
    </div>
  );
}
