import assert from "node:assert/strict";
import test from "node:test";

import { indexToDecimal6, floorToChain, SubUnitAmountError, toChainUnits, toIndexUnits, unitScale, usdToIndex } from "../../lib/chains/amounts";
import { explorerUrl, HEDERA_USDC, xlayerMarketChain, marketChains, serverMarketChains } from "../../lib/chains/registry";
import { circleBlockchain, councilWallets, houseAddresses, houseCreatorWallet } from "../../lib/chains/house";
import { marketPath, marketRef } from "../../lib/chains/links";

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

test("registry: without the pool contract X Layer is disabled, nothing throws; testnet 296 over Hashio by default", () => {
  const r = marketChains({ xlayer: {} });
  assert.deepEqual(r.enabled, []);
  assert.equal(r.defaultChain, "xlayer");
  const h = r.chains.xlayer;
  assert.equal(h.chainId, 296);
  assert.equal(h.rpcUrl, "https://testnet.hashio.io/api");
  assert.equal(h.usdc.address.toLowerCase(), HEDERA_USDC.testnet.address);
  assert.equal(h.usdc.kind, "erc20");
  assert.equal(h.usdc.decimals, 6);
  assert.equal(h.usdc.permit, false);
  assert.equal(h.gas.symbol, "OKB");
  assert.equal(h.explorer, "https://hashscan.io/testnet");
});

test("registry: the pool contract enables it, MimirV3 is optional; mainnet is 295", () => {
  const r = marketChains({ xlayer: { mimirPool: A(4), minStake: "0.25" } });
  assert.deepEqual(r.enabled, ["xlayer"]);
  assert.equal(r.chains.xlayer.contracts.mimirV3, null);
  assert.equal(r.chains.xlayer.contracts.minStakeWei, 250_000_000_000_000_000n);
  const m = xlayerMarketChain({ network: "mainnet", mimirPool: A(4), rpcUrl: "https://a.example, https://b.example" });
  assert.equal(m.chainId, 295);
  assert.deepEqual(m.rpcUrls, ["https://a.example", "https://b.example"]);
  assert.equal(m.usdc.address.toLowerCase(), HEDERA_USDC.mainnet.address);
});

test("registry: the backend reads its own env names", () => {
  const r = serverMarketChains({ MIMIR_POOL_ADDRESS: A(6), MIMIR_V3_ADDRESS: A(5), XLAYER_RPC: "https://r.example" });
  assert.deepEqual(r.enabled, ["xlayer"]);
  assert.equal(r.chains.xlayer.contracts.mimirV3?.toLowerCase(), A(5));
  assert.deepEqual(r.chains.xlayer.rpcUrls, ["https://r.example"]);
});

test("explorer: OKLink paths", () => {
  const h = xlayerMarketChain({});
  assert.equal(explorerUrl(h, "tx", "0xab"), "https://hashscan.io/testnet/transaction/0xab");
  assert.equal(explorerUrl(h, "address", A(1)), `https://hashscan.io/testnet/account/${A(1)}`);
});

test("amounts: 6-dp USDC scales by 1e12 both ways, exactly; dust is refused or floored on purpose", () => {
  const h = { usdc: { decimals: 6 as const } };
  assert.equal(unitScale(h), 1_000_000_000_000n);
  assert.equal(toIndexUnits(h, 2_500_000n), 2_500_000_000_000_000_000n);
  assert.equal(toChainUnits(h, 2_500_000_000_000_000_000n), 2_500_000n);
  assert.throws(() => toChainUnits(h, 2_500_000_000_000_000_001n), SubUnitAmountError);
  assert.equal(floorToChain(h, 2_500_000_999_999_999_999n), 2_500_000_000_000_000_000n);
  assert.equal(usdToIndex(0.1), 100_000_000_000_000_000n);
  assert.equal(usdToIndex(-1), 0n);
  assert.equal(indexToDecimal6(2_500_000_000_000_000_000n), "2.5");
  assert.equal(indexToDecimal6(3_000_000_000_000_000_000n), "3");
});

test("house wallets and the Circle blockchain on X Layer", () => {
  const env = {
    CREATOR_WALLET: JSON.stringify({ id: "c", address: A(10).toUpperCase().replace("0X", "0x") }),
    COUNCIL_WALLETS: JSON.stringify({ socrates: { id: "s", address: A(12) } }),
  };
  assert.equal(houseCreatorWallet("xlayer", env)?.address, A(10));
  assert.deepEqual(Object.keys(councilWallets(env)), ["socrates"]);
  assert.deepEqual(councilWallets({}), {});
  assert.deepEqual(houseAddresses(env).sort(), [A(10), A(12)].sort());
  assert.equal(circleBlockchain("testnet"), "EVM-TESTNET");
  assert.equal(circleBlockchain("mainnet"), "EVM");
});

test("links: /arena/xlayer/<kind>/<id> and <kind>-<id> refs", () => {
  assert.equal(marketPath("xlayer", "pool", 3), "/arena/xlayer/pool/3");
  assert.equal(marketPath(undefined, "vs", 7), "/arena/xlayer/vs/7");
  assert.equal(marketRef("xlayer", "pool", 3), "pool-3");
});

test("a custom HTS stake token replaces USDC: id, long-zero address and symbol", () => {
  const h = xlayerMarketChain({ usdcTokenId: "0.0.429274", usdcSymbol: "mUSD" });
  assert.equal(h.usdc.tokenId, "0.0.429274");
  assert.equal(h.usdc.address.toLowerCase(), "0x0000000000000000000000000000000000068cda");
  assert.equal(h.usdc.symbol, "mUSD");
  assert.equal(xlayerMarketChain({}).usdc.symbol, "USDC");
  assert.equal(xlayerMarketChain({ usdcTokenId: "nope" }).usdc.tokenId, HEDERA_USDC.testnet.tokenId);
});
