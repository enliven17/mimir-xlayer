import assert from "node:assert/strict";
import test from "node:test";

import { usdcRoute } from "../../lib/x402/xlayer-server";

const amountOf = (usdc: string) => {
  const accepts = usdcRoute("0x0000000000000000000000000000000000000001", usdc, "d", "r").accepts;
  const price = (Array.isArray(accepts) ? accepts[0] : accepts).price as { amount: string; asset: string };
  return price.amount;
};

test("decimal prices become the token's 6-decimal units exactly", () => {
  assert.equal(amountOf("0.01"), "10000");
  assert.equal(amountOf("0.05"), "50000");
  assert.equal(amountOf("0.5"), "500000");
  assert.equal(amountOf("1"), "1000000");
  assert.equal(amountOf("2.000001"), "2000001");
});
