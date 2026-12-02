import assert from "node:assert/strict";
import { test } from "node:test";

import { agentPay, callIdFor, minUnits, newAgentCall, PAID_TOPIC, parsePayment, priceUnits, quote, verifyAgentPayment } from "../../lib/launch/paid-call";
const NOW = 1_800_000_000_000;
const AGENT = "0x1111111111111111111111111111111111111111";
const HASH = `0x${"ab".repeat(32)}`;
const SECRET = `0x${"5e".repeat(32)}`;
const CALL_ID = callIdFor(SECRET);
const PAY = "0x3333333333333333333333333333333333333333";

test("a call is priced in USDC and offered only with a wallet and a payment contract", () => {
  assert.equal(priceUnits(0.05), 50_000n);
  assert.deepEqual(quote(0.05, AGENT), [], "no commitment contract, no offer");
  assert.deepEqual(quote(0.05, null, { contract: PAY, callId: CALL_ID, secret: SECRET }), []);
  assert.equal(minUnits(0.05), 47_500n);
});

test("the payment header is xlayer:<tx>:<secret>", () => {
  assert.equal(parsePayment(`xlayer:${HASH}`), null, "a public hash alone buys nothing");
  assert.equal(parsePayment("xlayer:0x12"), null);
  assert.deepEqual(parsePayment(`xlayer:${HASH.toUpperCase().replace("0X", "0x")}:${SECRET.toUpperCase().replace("0X", "0x")}`), { chain: "xlayer", tx: HASH, secret: SECRET });
  assert.equal(parsePayment(`xlayer:${HASH}:0x12`), null);
  assert.equal(parsePayment(`ethereum:${HASH}:${SECRET}`), null);
  assert.equal(parsePayment(null), null);
});

test("offers carry a fresh private commitment through MimirAgentPay only when configured", () => {
  assert.equal(PAID_TOPIC, "0x37db9851b6c9a32f8ddcf4734e6526de7c85268ef735f7883ea70dc8a39c9c85"); // cast keccak "Paid(bytes32,address,address,uint256)"
  const commitment = { contract: PAY, ...newAgentCall() };
  const [o] = quote(0.05, AGENT, commitment);
  assert.deepEqual(o, { chain: "xlayer", asset: "USDC", amount: "0.05", units: "50000", decimals: 6, payTo: PAY, agent: AGENT, callId: commitment.callId, secret: commitment.secret });
  assert.equal(callIdFor(o.secret), o.callId);
  assert.notEqual(newAgentCall().secret, commitment.secret);
  assert.equal(agentPay(""), null);
  assert.equal(agentPay(undefined), null);
  assert.equal(agentPay("nope"), null);
  assert.equal(agentPay(`0x${"0".repeat(40)}`), null);
  assert.equal(agentPay(PAY), PAY);
});

const paidLog = (o: { address?: string; agent?: string; amount?: bigint; topic?: string; callId?: string } = {}) => ({
  address: o.address ?? PAY,
  topics: [o.topic ?? PAID_TOPIC, o.callId ?? CALL_ID, `0x${"0".repeat(24)}${(o.agent ?? AGENT).slice(2)}`, `0x${"0".repeat(24)}${"44".repeat(20)}`],
  data: `0x${(o.amount ?? 50_000n).toString(16).padStart(64, "0")}`,
});
const rpc = (o: { status?: string; logs?: unknown[]; ts?: number; missing?: boolean }) => ({
  getTransactionReceipt: async () => {
    if (o.missing) throw new Error("not found");
    return { status: o.status ?? "success", blockNumber: 1n, logs: o.logs ?? [] };
  },
  getBlock: async () => ({ timestamp: BigInt(Math.floor((o.ts ?? NOW) / 1000)) }),
}) as never;

test("a Paid event from MimirAgentPay to the agent counts; anything else does not", async () => {
  const a = { hash: HASH, contract: PAY, agent: AGENT.toUpperCase().replace("0X", "0x"), callId: CALL_ID, min: 47_500n, now: NOW };
  assert.deepEqual(await verifyAgentPayment(rpc({ logs: [paidLog()] }), a), { ok: true, units: 50_000n });
  assert.deepEqual(await verifyAgentPayment(rpc({ logs: [paidLog({ amount: 30_000n }), paidLog({ amount: 20_000n })] }), a), { ok: true, units: 50_000n });
  // short, from a look-alike contract, to another agent, a different event (a plain transfer), reverted, stale, not mined yet
  assert.match(String((await verifyAgentPayment(rpc({ logs: [paidLog({ amount: 40_000n })] }), a) as { error: string }).error), /0.04 USDC/);
  assert.equal((await verifyAgentPayment(rpc({ logs: [paidLog({ address: "0x5555555555555555555555555555555555555555" })] }), a)).ok, false);
  assert.equal((await verifyAgentPayment(rpc({ logs: [paidLog({ agent: "0x2222222222222222222222222222222222222222" })] }), a)).ok, false);
  assert.equal((await verifyAgentPayment(rpc({ logs: [paidLog({ topic: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" })] }), a)).ok, false);
  assert.equal((await verifyAgentPayment(rpc({ status: "reverted", logs: [paidLog()] }), a)).ok, false);
  assert.equal((await verifyAgentPayment(rpc({ ts: NOW - 2 * 3600_000, logs: [paidLog()] }), a)).ok, false);
  assert.equal((await verifyAgentPayment(rpc({ missing: true }), a)).ok, false);
  // someone else's payment (another callId) in the tx does not count: the tx hash alone buys nothing
  assert.equal((await verifyAgentPayment(rpc({ logs: [paidLog({ callId: callIdFor(`0x${"77".repeat(32)}`) })] }), a)).ok, false);
  assert.deepEqual(await verifyAgentPayment(rpc({ logs: [paidLog({ callId: `0x${"99".repeat(32)}` }), paidLog()] }), a), { ok: true, units: 50_000n });
});
