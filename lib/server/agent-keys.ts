/**
 * Keys for Mimir's own agents that sign locally instead of through Circle (no Circle wallets on this deployment): the
 * council personas and the house market creator. Each agent's key is derived from one secret seed and its slug, so the
 * backend holds a single secret and every agent still has its own X Layer account (the EVM alias of that key).
 *
 *   AGENT_KEY_SEED   0x + 64 hex, backend only; scripts/xlayer/agent-wallets.mts creates it and lists the addresses
 *
 * A wallet whose id is `local:<slug>` (COUNCIL_WALLETS, CREATOR_WALLET) signs here
 * (lib/server/circle-sign.ts). Node only.
 */
import { concat, keccak256, toBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const LOCAL_WALLET_PREFIX = "local:";

export const isLocalWallet = (walletId: string) => walletId.startsWith(LOCAL_WALLET_PREFIX);

/** The agent's private key: keccak256(seed ‖ "mimir-agent:<slug>"). Throws without a well-formed seed. */
export function agentPrivateKey(slug: string, seed: string | undefined = process.env.AGENT_KEY_SEED): Hex {
  const s = seed?.trim();
  if (!s || !/^0x[0-9a-fA-F]{64}$/.test(s)) throw new Error("AGENT_KEY_SEED must be 0x + 64 hex");
  if (!/^[a-z0-9-]{1,64}$/.test(slug)) throw new Error(`bad agent slug "${slug}"`);
  return keccak256(concat([toBytes(s as Hex), toBytes(`mimir-agent:${slug}`)]));
}

export const agentAccount = (slug: string, seed?: string) => privateKeyToAccount(agentPrivateKey(slug, seed));

/** `local:optimist` → its account; the slug is what follows the prefix. */
export function localWalletAccount(walletId: string, seed?: string) {
  if (!isLocalWallet(walletId)) throw new Error(`${walletId} is not a local wallet`);
  return agentAccount(walletId.slice(LOCAL_WALLET_PREFIX.length), seed);
}
