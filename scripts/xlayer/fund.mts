/**
 * Funds Mimir's agents on X Layer from the deployer (the owner of mUSD): OKB for gas to the oracle, the trader, the
 * house creator and every council wallet, and freshly minted mUSD to the trader, the creator and the council.
 * Skips OKB for any address that already holds FUND_OKB. Mints every run (mUSD is play money).
 *
 *   XLAYER_DEPLOYER_KEY_FILE=~/.mimir-keys/xlayer-deployer.key node --import tsx --env-file=.env.local scripts/xlayer/fund.mts
 *
 * Env:
 *   XLAYER_DEPLOYER_KEY / XLAYER_DEPLOYER_KEY_FILE  the deployer (mUSD owner), with OKB
 *   XLAYER_NETWORK      testnet (default here) | mainnet;  XLAYER_RPC  default OKX's public RPCs
 *   MIMIR_USDC_ADDRESS  mUSD (or NEXT_PUBLIC_MIMIR_USDC_ADDRESS)
 *   ORACLE_ADDRESS / NEXT_PUBLIC_ORACLE_ADDRESS (or ORACLE_KEY), TRADER_ADDRESS / NEXT_PUBLIC_TRADER_ADDRESS (or TRADER_KEY)
 *   CREATOR_WALLET, COUNCIL_WALLETS  as scripts/xlayer/council-wallets.mts prints them
 *   FUND_OKB   per address, default 0.02;  FUND_MUSD  per wallet, default 1000
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createWalletClient, formatEther, getAddress, isAddress, parseAbi, parseEther, parseUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { chainPublicClient, chainTransport, viemChainOf } from "../../lib/chains/client";
import { councilWallets, houseCreatorWallet } from "../../lib/chains/house";
import { serverMarketChains } from "../../lib/chains/registry";

const e = process.env;
const chain = serverMarketChains({ ...e, XLAYER_NETWORK: e.XLAYER_NETWORK ?? "testnet" }).chains.xlayer;
if (!/^0x[0-9a-fA-F]{40}$/.test(chain.usdc.address) || /^0x0{40}$/.test(chain.usdc.address)) throw new Error("set MIMIR_USDC_ADDRESS (mUSD)");

const keyFile = e.XLAYER_DEPLOYER_KEY_FILE?.trim().replace(/^~/, homedir());
const key = (keyFile ? readFileSync(keyFile, "utf8") : (e.XLAYER_DEPLOYER_KEY ?? "")).trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("XLAYER_DEPLOYER_KEY (or XLAYER_DEPLOYER_KEY_FILE) must be 0x + 64 hex");
const account = privateKeyToAccount(key as Hex);

const okb = parseEther((e.FUND_OKB ?? "0.02").trim());
const musd = parseUnits((e.FUND_MUSD ?? "1000").trim(), 6);

/** An agent's address from its *_ADDRESS env, else from its key. */
function agent(name: "ORACLE" | "TRADER"): Address | null {
  const a = (e[`${name}_ADDRESS`] ?? e[`NEXT_PUBLIC_${name}_ADDRESS`])?.trim();
  if (a && isAddress(a, { strict: false })) return getAddress(a);
  const k = e[`${name}_KEY`]?.trim();
  return k && /^0x[0-9a-fA-F]{64}$/.test(k) ? privateKeyToAccount(k as Hex).address : null;
}
const oracle = agent("ORACLE");
const trader = agent("TRADER");
const creator = houseCreatorWallet("xlayer", e);
const council = Object.entries(councilWallets(e));

const stakers: [string, Address][] = [
  ...(trader ? [["trader", trader] as [string, Address]] : []),
  ...(creator ? [["creator", getAddress(creator.address)] as [string, Address]] : []),
  ...council.map(([slug, w]) => [slug, getAddress(w.address)] as [string, Address]),
];
const gasTargets: [string, Address][] = [...(oracle ? [["oracle", oracle] as [string, Address]] : []), ...stakers];
if (!gasTargets.length) throw new Error("no agent addresses: set ORACLE_ADDRESS, TRADER_ADDRESS, CREATOR_WALLET or COUNCIL_WALLETS");

const pub = chainPublicClient(chain);
if ((await pub.getChainId()) !== chain.chainId) throw new Error(`RPC is not ${chain.name} (${chain.chainId})`);
const wallet = createWalletClient({ account, chain: viemChainOf(chain), transport: chainTransport(chain) });
console.log(`${chain.name}: deployer ${account.address} (${formatEther(await pub.getBalance({ address: account.address }))} OKB)`);

const MINT_ABI = parseAbi(["function mint(address to, uint256 amount)"]);
// Sequential sends from one key: wait for each so nonces never collide on a flaky RPC.
for (const [name, to] of gasTargets) {
  const bal = await pub.getBalance({ address: to });
  if (bal >= okb) {
    console.log(`${name.padEnd(16)} ${to} has ${formatEther(bal)} OKB, skipped`);
    continue;
  }
  const hash = await wallet.sendTransaction({ to, value: okb });
  await pub.waitForTransactionReceipt({ hash });
  console.log(`${name.padEnd(16)} ${to} +${formatEther(okb)} OKB  ${chain.explorer}/tx/${hash}`);
}
if (musd > 0n) {
  for (const [name, to] of stakers) {
    const hash = await wallet.writeContract({ address: chain.usdc.address, abi: MINT_ABI, functionName: "mint", args: [to, musd] });
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error(`mint to ${name} reverted (${hash}): is the deployer mUSD's owner?`);
    console.log(`${name.padEnd(16)} ${to} +${e.FUND_MUSD ?? "1000"} mUSD  ${chain.explorer}/tx/${hash}`);
  }
}
