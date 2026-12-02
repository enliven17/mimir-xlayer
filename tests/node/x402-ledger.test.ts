import assert from "node:assert/strict";
import test from "node:test";

import { hashscanTx, parseLedgerMessage, summarizeLedger } from "../../lib/x402/ledger";

const msg = (sequence: number, body: Record<string, unknown>) => ({
  sequence_number: sequence,
  consensus_timestamp: `${1_796_000_000 + sequence}.000000000`,
  message: Buffer.from(JSON.stringify({ v: 1, app: "mimir", ...body })).toString("base64"),
});

const sale = (seq: number, payTo: string, payer: string, amount: string, resource: string, tx: string) =>
  parseLedgerMessage(msg(seq, { kind: "x402-sale", payTo, payer, amount, asset: "0.0.429274", resource, tx }))!;

test("only Mimir's x402 sales and purchases are ledger entries", () => {
  assert.equal(parseLedgerMessage(msg(1, { kind: "verdict" })), null);
  assert.equal(parseLedgerMessage({ sequence_number: 2, consensus_timestamp: "1.0", message: Buffer.from("not json").toString("base64") }), null);
  const e = sale(3, "0.0.22", "0.0.9", "10000", "council-signal", "0.0.7@1.2");
  assert.equal(e.kind, "sale");
  assert.equal(e.units, 10000);
  assert.equal(e.at, 1_796_000_003_000);
});

test("the summary totals sales by seller and resource, and prices our own purchases from the matching sale", () => {
  const entries = [
    sale(1, "0.0.16", "0.0.22", "10000", "council-signal", "0.0.7@1.1"),
    sale(2, "0.0.22", "0.0.99", "50000", "trader-forecast", "0.0.7@1.2"),
    sale(3, "0.0.22", "0.0.98", "50000", "trader-forecast", "0.0.7@1.3"),
    parseLedgerMessage(msg(4, { kind: "x402-purchase", buyer: "trader", payer: "0.0.22", url: "https://x/council", tx: "0.0.7@1.1" }))!,
  ];
  const s = summarizeLedger(entries);
  assert.equal(s.sales, 3);
  assert.equal(s.earned, 0.11);
  assert.equal(s.purchases, 1);
  assert.equal(s.spent, 0.01);
  assert.equal(s.uniquePayers, 3);
  assert.deepEqual(s.bySeller[0], { account: "0.0.22", calls: 2, amount: 0.1 });
  assert.deepEqual(s.byResource.map((r) => r.resource), ["trader-forecast", "council-signal"]);
  assert.deepEqual(s.recent.map((e) => e.sequence), [4, 3, 2, 1]);
  assert.equal(s.recent[0].payTo, "0.0.16");
  assert.equal(s.recent[0].resource, "council-signal");
});

test("X Layer transaction ids become OKLink paths", () => {
  assert.equal(hashscanTx("0.0.7162784@1796134239.806000000", "testnet"), "https://hashscan.io/testnet/transaction/0.0.7162784-1796134239-806000000");
});
