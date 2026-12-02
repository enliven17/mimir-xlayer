import assert from "node:assert/strict";
import test from "node:test";
import { assertSameDeployment, marketDeployment } from "../../lib/chains/deployment";
import { marketChains } from "../../lib/chains/registry";

const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const config = { network: "testnet", mimirV3: address(1), mimirPool: address(2), mimirFees: address(3), fromBlock: "123", usdc: address(4) };
const testnet = marketDeployment(marketChains({ xlayer: config }).chains.xlayer);

test("deployment binding refuses unbound reads and writes", () => {
  assert.throws(() => assertSameDeployment(null, testnet), /not bound/);
});

test("testnet and mainnet cannot share a market index, even at identical addresses", () => {
  const mainnet = marketDeployment(marketChains({ xlayer: { ...config, network: "mainnet" } }).chains.xlayer);
  assert.throws(() => assertSameDeployment(testnet, mainnet), /deployment mismatch/);
  assert.throws(() => assertSameDeployment(mainnet, testnet), /deployment mismatch/);
});

test("changing contracts, token or deployment block cannot silently reuse market IDs/cursors", () => {
  for (const field of ["v3", "pool", "fees", "usdc", "fromBlock", "chainId", "network"] as const) {
    const next = { ...testnet, [field]: field === "chainId" ? 8453 : "changed" };
    assert.throws(() => assertSameDeployment(testnet, next), /deployment mismatch/);
  }
  assert.doesNotThrow(() => assertSameDeployment({ ...testnet }, testnet));
});

test("an incomplete contract set cannot be bound", () => {
  const chain = marketChains({ xlayer: { ...config, mimirFees: undefined } }).chains.xlayer;
  assert.throws(() => marketDeployment(chain), /pool and fees/);
});

test("pools without VS duels bind with an empty v3", () => {
  const chain = marketChains({ xlayer: { ...config, mimirV3: undefined } }).chains.xlayer;
  assert.equal(marketDeployment(chain).v3, "");
});
