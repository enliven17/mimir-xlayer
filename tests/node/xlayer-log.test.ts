import assert from "node:assert/strict";
import test from "node:test";

import { logAddress, logPayload } from "../../lib/xlayer/log";

const AT = Date.UTC(2026, 11, 3);

test("logPayload tags the message with schema, app, kind and time, and serialises bigints", () => {
  const m = JSON.parse(logPayload("verdict", { marketId: 7, stake: 5n }, AT));
  assert.deepEqual(m, { v: 1, app: "mimir", kind: "verdict", at: "2026-12-03T00:00:00.000Z", marketId: 7, stake: "5" });
});

test("logPayload cuts long strings to fit 4 KB, never the structure", () => {
  const text = logPayload("verdict", { summary: "x".repeat(10_000), side: 1 }, AT);
  assert.ok(Buffer.byteLength(text) <= 4096);
  const m = JSON.parse(text);
  assert.equal(m.side, 1);
  assert.ok(m.summary.length <= 281 && m.summary.endsWith("…"));
});

test("logPayload falls back to a truncated stub when even cut strings do not fit", () => {
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, "y".repeat(500)]));
  const m = JSON.parse(logPayload("agent", many, AT));
  assert.deepEqual(m, { v: 1, app: "mimir", kind: "agent", at: "2026-12-03T00:00:00.000Z", truncated: true });
});

test("logAddress reads MimirLog from the backend env, null when unset", () => {
  assert.equal(logAddress({}), null);
  assert.equal(logAddress({ MIMIR_LOG_ADDRESS: "0x00000000000000000000000000000000000000aa" })?.toLowerCase(), "0x00000000000000000000000000000000000000aa");
});
