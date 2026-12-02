import assert from "node:assert/strict";
import test from "node:test";
import { decodeFunctionData, type Address, type Hex } from "viem";

import { actionCall, actionCalls, DISPUTE_BOND_WEI, ERC20_POOL_ABI, ERC20_V3_ABI, needsApproval, setClaimInviteesCall, transferCall, type MarketAction } from "../../lib/chains/calls";
import { ERC20_ABI } from "../../lib/chains/client";
import { xlayerMarketChain } from "../../lib/chains/registry";
import { NoGasError, sendMarketAction } from "../../lib/chains/send";

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const xlayer = xlayerMarketChain({ mimirV3: A(3), mimirPool: A(4) });
const USDC = 1_000_000_000_000_000_000n; // 1 USDC in index units
const ME = A(99);

const stakePool: MarketAction = { type: "stake", kind: "pool", marketId: 5, stake: 2n * USDC, side: 1 };
const stakeVs: MarketAction = { type: "stake", kind: "vs", marketId: 9, stake: 3n * USDC, side: 2 };

test("X Layer: no value, the amount in 6 dp as an argument; an exact approve unless the allowance covers it", () => {
  const c = actionCall(xlayer, stakePool);
  assert.equal(c.value, undefined);
  assert.deepEqual(decodeFunctionData({ abi: ERC20_POOL_ABI, data: c.data }).args, [5n, 1, "0x0000000000000000000000000000000000000000", 2_000_000n]);
  const d = decodeFunctionData({ abi: ERC20_V3_ABI, data: actionCall(xlayer, stakeVs).data });
  assert.equal(d.functionName, "challengeClaim");
  assert.equal(d.args[1], 3_000_000n);

  const withApprove = actionCalls(xlayer, stakeVs, 0n);
  assert.equal(withApprove.length, 2);
  assert.equal(withApprove[0].to, xlayer.usdc.address);
  assert.deepEqual(decodeFunctionData({ abi: ERC20_ABI, data: withApprove[0].data }).args, [A(3), 3_000_000n]);
  assert.equal(actionCalls(xlayer, stakeVs, 3n * USDC).length, 1);
  assert.equal(actionCalls(xlayer, stakeVs, 100n * USDC).length, 1);
  assert.equal(needsApproval(xlayer, { type: "cancel", marketId: 1 }, 0n), false, "cancel pulls nothing");
  const dispute = actionCalls(xlayer, { type: "dispute", kind: "pool", marketId: 4 }, 0n);
  assert.deepEqual(decodeFunctionData({ abi: ERC20_ABI, data: dispute[0].data }).args, [A(4), 2_000_000n]);
  assert.equal(DISPUTE_BOND_WEI, 2n * USDC);
});

test("X Layer: a create keeps its fields; sub-unit dust never reaches the chain; transfers are ERC-20", () => {
  const create: MarketAction = {
    type: "create",
    market: { kind: "pool", question: "Q?", labelA: "Yes", labelB: "No", resolutionUrl: "https://x", category: "crypto", deadline: 2_000_000_000, stake: USDC / 10n, side: 2 },
  };
  const d = decodeFunctionData({ abi: ERC20_POOL_ABI, data: actionCall(xlayer, create).data });
  assert.equal(d.functionName, "createMarket");
  assert.deepEqual(d.args.slice(5), [2_000_000_000n, 2, "0x0000000000000000000000000000000000000000", 100_000n]);
  assert.throws(() => actionCall(xlayer, { ...stakePool, stake: USDC + 1n }), /decimals/);
  const t = transferCall(xlayer, ME, 3n * USDC);
  assert.equal(t.to, xlayer.usdc.address);
  assert.deepEqual(decodeFunctionData({ abi: ERC20_ABI, data: t.data }).args, [ME, 3_000_000n]);
});

test("X Layer: without MimirV3 a VS call is refused, pools still work", () => {
  const poolsOnly = xlayerMarketChain({ mimirPool: A(4) });
  assert.throws(() => actionCall(poolsOnly, stakeVs), /VS/);
  assert.equal(actionCall(poolsOnly, stakePool).to, A(4));
});

test("private VS starts closed and wallet grants need no shared key or USDC approval", () => {
  const create: MarketAction = {
    type: "create",
    market: { kind: "vs", question: "Q?", labelA: "Yes", labelB: "No", resolutionUrl: "https://x", category: "custom", deadline: 2_000_000_000, stake: USDC, isPrivate: true },
  };
  const d = decodeFunctionData({ abi: ERC20_V3_ABI, data: actionCall(xlayer, create).data });
  assert.equal(d.functionName, "createClaim");
  assert.equal(d.args[14], true);
  assert.equal(d.args[15], "", "no invite secret goes on chain");
  for (const allowed of [true, false]) {
    const grant = setClaimInviteesCall(xlayer, 9, [ME, A(7)], allowed);
    assert.equal(grant.to, xlayer.contracts.mimirV3);
    assert.equal(grant.value, undefined);
    assert.deepEqual(decodeFunctionData({ abi: ERC20_V3_ABI, data: grant.data }).args, [9n, [ME, A(7)], allowed]);
  }
  assert.throws(() => actionCall(xlayer, { type: "create", market: { ...create.market, kind: "pool" } }), /VS claim/);
  assert.throws(() => setClaimInviteesCall(xlayer, 0, [ME], true), /claim id/);
  assert.throws(() => setClaimInviteesCall(xlayer, 1, [], true), /1 to 100/);
  assert.throws(() => setClaimInviteesCall(xlayer, 1, Array(101).fill(ME), true), /1 to 100/);
  assert.throws(() => setClaimInviteesCall(xlayer, 1, [A(0)], true), /wallet/);
});

/** A fake wallet: records what it sends. */
function fakeWallet() {
  const sent: Array<Array<{ to: Address; data: Hex; value?: bigint }>> = [];
  return {
    sent,
    session: {
      address: ME,
      sendCalls: async (calls: Array<{ to: Address; data: Hex; value?: bigint }>) => {
        sent.push(calls);
        return { txHash: "0x01" as Hex, txHashes: calls.map(() => "0x01" as Hex) };
      },
    },
  };
}

test("send: allowance covers it → one call; short → approve + call; no OKB stops before the wallet opens", async () => {
  const w = fakeWallet();
  assert.equal((await sendMarketAction(xlayer, w.session, stakePool, { allowance: async () => 5n * USDC })).path, "allowance");
  assert.equal(w.sent[0].length, 1);

  const short = fakeWallet();
  assert.equal((await sendMarketAction(xlayer, short.session, stakePool, { allowance: async () => 0n })).path, "approve");
  assert.equal(short.sent[0].length, 2);
  assert.equal(decodeFunctionData({ abi: ERC20_ABI, data: short.sent[0][0].data }).functionName, "approve");

  const broke = fakeWallet();
  await assert.rejects(sendMarketAction(xlayer, broke.session, stakePool, { allowance: async () => 0n, gasBalance: async () => 0n }), NoGasError);
  assert.equal(broke.sent.length, 0);
});

test("Mimir's agents approve a standing allowance once; users approve the exact pull", async () => {
  const { actionCalls, agentActionCalls, STANDING_ALLOWANCE_WEI } = await import("../../lib/chains/calls");
  const { xlayerMarketChain } = await import("../../lib/chains/registry");
  const { decodeFunctionData, parseAbi } = await import("viem");
  const chain = xlayerMarketChain({ mimirPool: "0x2222222222222222222222222222222222222222", mimirFees: "0x3333333333333333333333333333333333333333" });
  const action = { type: "stake" as const, kind: "pool" as const, marketId: 1, side: 1 as const, stake: 2n * 10n ** 18n };
  const abi = parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]);
  const approved = (calls: { data: `0x${string}` }[]) => decodeFunctionData({ abi, data: calls[0].data }).args[1];
  assert.equal(approved(actionCalls(chain, action, 0n)), 2_000_000n);
  assert.equal(approved(agentActionCalls(chain, action, 0n)), STANDING_ALLOWANCE_WEI / 10n ** 12n);
  assert.equal(agentActionCalls(chain, action, STANDING_ALLOWANCE_WEI).length, 1);
});
