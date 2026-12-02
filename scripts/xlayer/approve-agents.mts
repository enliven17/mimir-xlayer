/**
 * Gives Mimir's agents a standing mUSD allowance to the market contracts (MimirPoolErc20, and MimirV3Erc20 when set),
 * so every later stake is a single contract call. Each agent signs its own approve with its local key
 * (lib/server/agent-keys.ts) and pays the gas in OKB, so fund them first (scripts/xlayer/fund.mts).
 * Skips an agent whose allowance already covers half the standing amount.
 *
 *   AGENT_KEY_SEED_FILE=~/.mimir-keys/agent-seed.key MIMIR_USDC_ADDRESS=0x… MIMIR_POOL_ADDRESS=0x… \
 *   [MIMIR_V3_ADDRESS=0x…] [XLAYER_NETWORK=testnet] node --import tsx scripts/xlayer/approve-agents.mts [slug …]
 *
 * Without slugs: every council persona and the creator.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createWalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { COUNCIL_PERSONAS } from "../../agents/council/personas";
import { STANDING_ALLOWANCE_WEI } from "../../lib/chains/calls";
import { chainPublicClient, chainTransport, ERC20_ABI, usdcAllowanceWei, viemChainOf } from "../../lib/chains/client";
import { serverMarketChains } from "../../lib/chains/registry";
import { agentPrivateKey } from "../../lib/server/agent-keys";

const e = process.env;
const seed = readFileSync((e.AGENT_KEY_SEED_FILE?.trim() || "~/.mimir-keys/agent-seed.key").replace(/^~/, homedir()), "utf8").trim();
const chain = serverMarketChains({ ...e, XLAYER_NETWORK: e.XLAYER_NETWORK ?? "testnet" }).chains.xlayer;
const spenders = [chain.contracts.mimirPool, chain.contracts.mimirV3].filter((a): a is `0x${string}` => Boolean(a));
if (!chain.enabled || !spenders.length) throw new Error("set MIMIR_USDC_ADDRESS and MIMIR_POOL_ADDRESS (and MIMIR_V3_ADDRESS)");
const slugs = process.argv.slice(2).length ? process.argv.slice(2) : [...COUNCIL_PERSONAS.map((p) => p.slug), "creator"];
/** The same standing amount lib/chains/calls.ts approves, in the token's 6 dp. */
const AMOUNT = STANDING_ALLOWANCE_WEI / 10n ** 12n;
const pub = chainPublicClient(chain);
if ((await pub.getChainId()) !== chain.chainId) throw new Error(`RPC is not ${chain.name} (${chain.chainId})`);

for (const slug of slugs) {
  const account = privateKeyToAccount(agentPrivateKey(slug, seed));
  const wallet = createWalletClient({ account, chain: viemChainOf(chain), transport: chainTransport(chain) });
  for (const spender of spenders) {
    if ((await usdcAllowanceWei(chain, account.address, spender)) >= STANDING_ALLOWANCE_WEI / 2n) {
      console.log(`${slug.padEnd(14)} ${account.address} → ${spender} already approved`);
      continue;
    }
    if ((await pub.getBalance({ address: account.address })) === 0n) {
      console.log(`${slug.padEnd(14)} ${account.address} has no OKB for gas (scripts/xlayer/fund.mts first)`);
      break;
    }
    const hash = await wallet.writeContract({ address: chain.usdc.address, abi: ERC20_ABI, functionName: "approve", args: [spender, AMOUNT] });
    const rc = await pub.waitForTransactionReceipt({ hash });
    console.log(`${slug.padEnd(14)} ${account.address} → ${spender} ${rc.status} ${chain.explorer}/tx/${hash}`);
  }
}
