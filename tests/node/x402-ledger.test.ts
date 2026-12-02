import assert from "node:assert/strict";
import test from "node:test";

import { parseLedgerMessage, summarizeLedger } from "../../lib/x402/ledger";

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const TX = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const msg = (sequence: number, body: Record<string, unknown> | null) => ({
  sequence,
  at: (1_796_000_000 + sequence) * 1000,
  body: body && { v: 1, app: "mimir", ...body },
});

const sale = (seq: number, payTo: string, payer: string, amount: string, resource: string, tx: string) =>
  parseLedgerMessage(msg(seq, { kind: "x402-sale", payTo, payer, amount, asset: A(429274), resource, tx }))!;

test("only Mimir's x402 sales and purchases are ledger entries", () => {
  assert.equal(parseLedgerMessage(msg(1, { kind: "verdict" })), null);
  assert.equal(parseLedgerMessage(msg(2, null)), null);
  assert.equal(parseLedgerMessage({ sequence: 2, at: 0, body: { app: "other", kind: "x402-sale" } }), null);
  const e = sale(3, A(22), A(9), "10000", "council-signal", TX(1));
  assert.equal(e.kind, "sale");
  assert.equal(e.units, 10000);
  assert.equal(e.at, 1_796_000_003_000);
  assert.equal(e.tx, TX(1));
});

test("the summary totals sales by seller and resource, and prices our own purchases from the matching sale", () => {
  const entries = [
    sale(1, A(16), A(22), "10000", "council-signal", TX(1)),
    sale(2, A(22), A(99), "50000", "trader-forecast", TX(2)),
    sale(3, A(22), A(98), "50000", "trader-forecast", TX(3)),
    parseLedgerMessage(msg(4, { kind: "x402-purchase", buyer: "trader", payer: A(22), url: "https://x/council", tx: TX(1) }))!,
  ];
  const s = summarizeLedger(entries);
  assert.equal(s.sales, 3);
  assert.equal(s.earned, 0.11);
  assert.equal(s.purchases, 1);
  assert.equal(s.spent, 0.01);
  assert.equal(s.uniquePayers, 3);
  assert.deepEqual(s.bySeller[0], { account: A(22), calls: 2, amount: 0.1 });
  assert.deepEqual(s.byResource.map((r) => r.resource), ["trader-forecast", "council-signal"]);
  assert.deepEqual(s.recent.map((e) => e.sequence), [4, 3, 2, 1]);
  assert.equal(s.recent[0].payTo, A(16));
  assert.equal(s.recent[0].resource, "council-signal");
});
