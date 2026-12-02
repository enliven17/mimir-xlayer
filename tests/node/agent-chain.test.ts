import assert from "node:assert/strict";
import test, { before } from "node:test";
import { decodeFunctionData } from "viem";

// Read when lib/chains/registry loads, so it is imported after.
process.env.NEXT_PUBLIC_MIMIR_V3_ADDRESS = "0x00000000000000000000000000000000000000b3";
process.env.NEXT_PUBLIC_MIMIR_POOL_ADDRESS = "0x00000000000000000000000000000000000000b4";
process.env.NEXT_PUBLIC_MIMIR_USDC_ADDRESS = "0x0000000000000000000000000000000000068cda";
process.env.NEXT_PUBLIC_XLAYER_NETWORK = "testnet";
let prepareArcWrite: typeof import("../../lib/agents/market-chain").prepareArcWrite;
let arcOperatorOf: typeof import("../../lib/agents/market-chain").arcOperatorOf;
let ERC20_POOL_ABI: typeof import("../../lib/chains/calls").ERC20_POOL_ABI;
let ERC20_V3_ABI: typeof import("../../lib/chains/calls").ERC20_V3_ABI;
let ERC20_ABI: typeof import("../../lib/chains/client").ERC20_ABI;
before(async () => {
  ({ prepareArcWrite, arcOperatorOf } = await import("../../lib/agents/market-chain"));
  ({ ERC20_POOL_ABI, ERC20_V3_ABI } = await import("../../lib/chains/calls"));
  ({ ERC20_ABI } = await import("../../lib/chains/client"));
});

test("agent API on X Layer: approve then stake, value 0, 6-dp amounts, chain id 1952", () => {
  const r = prepareArcWrite({ action: "challenge", params: { claimId: 3n, stakeUnits: 2_000_000n } }, { kind: "pool", side: 1 });
  assert.equal(r.chain, "xlayer");
  assert.equal(r.transactions.length, 2);
  const [approve, stake] = r.transactions;
  assert.equal(approve.chainId, 1952);
  assert.equal(approve.to.toLowerCase(), "0x0000000000000000000000000000000000068cda");
  assert.deepEqual(decodeFunctionData({ abi: ERC20_ABI, data: approve.data }).args, ["0x00000000000000000000000000000000000000B4", 2_000_000n]);
  assert.equal(stake.value, "0");
  assert.deepEqual(decodeFunctionData({ abi: ERC20_POOL_ABI, data: stake.data }).args, [3n, 1, "0x0000000000000000000000000000000000000000", 2_000_000n]);
  // The allowance covers it: no approve.
  assert.equal(prepareArcWrite({ action: "challenge", params: { claimId: 3n, stakeUnits: 2_000_000n } }, { kind: "pool", side: 1 }, 2_000_000_000_000_000_000n).transactions.length, 1);
});

test("a VS challenge and a dispute pull USDC after an exact approve; deposit is not a thing", () => {
  const [, vs] = prepareArcWrite({ action: "challenge", params: { claimId: 7n, stakeUnits: 2_500_000n } }, {}).transactions;
  const d = decodeFunctionData({ abi: ERC20_V3_ABI, data: vs.data });
  assert.equal(d.functionName, "challengeClaim");
  assert.equal(d.args[1], 2_500_000n);
  const [bond] = prepareArcWrite({ action: "dispute", params: { claimId: 3n } }, {}).transactions;
  const [spender, units] = decodeFunctionData({ abi: ERC20_ABI, data: bond.data }).args as [string, bigint];
  assert.deepEqual([spender.toLowerCase(), units], ["0x00000000000000000000000000000000000000b3", 2_000_000n]);
  assert.throws(() => prepareArcWrite({ action: "deposit", params: {} }, {}), /not needed/);
  assert.throws(() => prepareArcWrite({ action: "challenge", params: { claimId: 1n, stakeUnits: 2_000_000n } }, { kind: "pool", side: 3 }), /side/);
});

test("operators must be EVM addresses; only the xlayer chain is accepted", () => {
  assert.equal(arcOperatorOf("0x0c6eea6557fe5c36e34ff8c4dfc0b6035b356fa7"), "0x0c6eea6557fe5c36E34ff8C4dfC0b6035b356FA7");
  assert.equal(arcOperatorOf("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"), null);
  assert.throws(() => prepareArcWrite({ action: "challenge", params: { claimId: 1n, stakeUnits: 2_000_000n } }, { chain: "sol" }), /chain must be/);
});
