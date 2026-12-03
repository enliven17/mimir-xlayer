/**
 * The x402 ledger as the /revenue page shows it, read back from MimirLog's ledger topic on X Layer (lib/xlayer/log.ts):
 * every paid call Mimir's agents sold (`x402-sale`, written by lib/x402/xlayer-server.ts) and bought (`x402-purchase`,
 * by lib/x402/xlayer-client.ts), in chain order. Nothing here comes from Mimir's own database, so anyone can recompute
 * it from the chain's event logs (each entry carries its X Layer transaction); the indexer caches them in Convex
 * (auditMessages) because public RPCs cap log reads at 100 blocks. Pure (tests/node/x402-ledger.test.ts).
 */
import type { LogMessage } from "../xlayer/log";

export interface LedgerEntry {
  kind: "sale" | "purchase";
  /** MimirLog sequence number of the message. */
  sequence: number;
  /** Unix ms, block time. */
  at: number;
  resource: string | null;
  payTo: string | null;
  payer: string | null;
  /** Token units (6 decimals); null when the message did not carry it. */
  units: number | null;
  asset: string | null;
  /** The X Layer transaction that moved the money. */
  tx: string | null;
  url: string | null;
}

export interface LedgerSummary {
  sales: number;
  /** Tokens earned across sales. */
  earned: number;
  purchases: number;
  /** Tokens spent across purchases whose amount is known (a purchase from our own seller borrows the sale's). */
  spent: number;
  uniquePayers: number;
  bySeller: Array<{ account: string; calls: number; amount: number }>;
  byResource: Array<{ resource: string; calls: number; amount: number }>;
  recent: LedgerEntry[];
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** One MimirLog message as a ledger entry; null for anything that is not an x402 sale or purchase. */
export function parseLedgerMessage(m: Pick<LogMessage, "sequence" | "at" | "body">): LedgerEntry | null {
  const body = m.body;
  if (!body || body.app !== "mimir" || (body.kind !== "x402-sale" && body.kind !== "x402-purchase")) return null;
  const units = Number(body.amount);
  return {
    kind: body.kind === "x402-sale" ? "sale" : "purchase",
    sequence: m.sequence,
    at: m.at,
    resource: str(body.resource),
    payTo: str(body.payTo),
    payer: str(body.payer),
    units: Number.isFinite(units) && body.amount !== undefined && body.amount !== null ? units : null,
    asset: str(body.asset),
    tx: str(body.tx),
    url: str(body.url),
  };
}

function tally(rows: LedgerEntry[], key: (e: LedgerEntry) => string | null) {
  const map = new Map<string, { calls: number; amount: number }>();
  for (const e of rows) {
    const k = key(e);
    if (!k) continue;
    const t = map.get(k) ?? { calls: 0, amount: 0 };
    map.set(k, { calls: t.calls + 1, amount: t.amount + (e.units ?? 0) / 1e6 });
  }
  return [...map].map(([k, t]) => ({ k, ...t })).sort((a, b) => b.amount - a.amount || b.calls - a.calls);
}

export function summarizeLedger(entries: LedgerEntry[], recent = 25): LedgerSummary {
  const sales = entries.filter((e) => e.kind === "sale");
  const purchases = entries.filter((e) => e.kind === "purchase");
  // A purchase from one of our own sellers carries no amount; the sale with the same transaction does,
  // and names who was paid and for what, so the purchase row borrows those too.
  const saleByTx = new Map(sales.filter((s) => s.tx).map((s) => [s.tx!, s]));
  const priced = purchases.map((p) => {
    const sale = p.tx ? saleByTx.get(p.tx) : undefined;
    return sale ? { ...p, units: p.units ?? sale.units, payTo: p.payTo ?? sale.payTo, resource: p.resource ?? sale.resource, asset: p.asset ?? sale.asset } : p;
  });
  const sum = (rows: LedgerEntry[]) => rows.reduce((s, e) => s + (e.units ?? 0), 0) / 1e6;
  return {
    sales: sales.length,
    earned: sum(sales),
    purchases: priced.length,
    spent: sum(priced),
    uniquePayers: new Set(sales.map((s) => s.payer).filter(Boolean)).size,
    bySeller: tally(sales, (e) => e.payTo).map(({ k, calls, amount }) => ({ account: k, calls, amount })),
    byResource: tally(sales, (e) => e.resource).map(({ k, calls, amount }) => ({ resource: k, calls, amount })),
    recent: [...sales, ...priced].sort((a, b) => b.sequence - a.sequence).slice(0, recent),
  };
}

/** Ledger entries from indexed MimirLog rows (convex/audit.ts ledger), newest first. */
export function ledgerFromRows(rows: Array<{ sequence: number; at: number; message: string; tx: string }>): LedgerEntry[] {
  const out: LedgerEntry[] = [];
  for (const r of rows) {
    let body: Record<string, unknown> | null = null;
    try {
      body = JSON.parse(r.message) as Record<string, unknown>;
    } catch {
      body = null;
    }
    const e = parseLedgerMessage({ sequence: r.sequence, at: r.at, body });
    if (e) out.push(e);
  }
  return out;
}
