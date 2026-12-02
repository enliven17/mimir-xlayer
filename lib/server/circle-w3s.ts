/**
 * Circle developer-controlled wallets (W3S) for Mimir's agents on X Layer:
 * the council personas, the house creator, launch agents and copy wallets sign
 * through Circle's API, so no agent key lives on our servers. Market calls and
 * USDC transfers are lib/server/chain-circle.ts.
 *
 *   CIRCLE_API_KEY        bearer
 *   CIRCLE_ENTITY_SECRET  hex; encrypted per request with Circle's RSA key
 *   CIRCLE_WALLET_SET_ID  where new wallets go
 *
 * Circle only signs on X Layer (POST /developer/sign/transaction); the caller
 * broadcasts and reads the receipt over the X Layer relay.
 */
import { constants, createPublicKey, publicEncrypt, randomUUID } from "node:crypto";

const CIRCLE_BASE = "https://api.circle.com/v1/w3s";
const TIMEOUT_MS = 20_000;

function env(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

let publicKey: { pem: string; at: number } | null = null;

async function circleFetch<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${CIRCLE_BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${env("CIRCLE_API_KEY")}`, "Content-Type": "application/json", Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Circle ${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

async function entitySecretCiphertext(): Promise<string> {
  if (!publicKey || Date.now() - publicKey.at > 5 * 60_000) {
    const r = await circleFetch<{ data: { publicKey: string } }>("GET", "/config/entity/publicKey");
    publicKey = { pem: r.data.publicKey, at: Date.now() };
  }
  const cipher = publicEncrypt(
    { key: createPublicKey({ key: publicKey.pem, format: "pem" }), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(env("CIRCLE_ENTITY_SECRET"), "hex"),
  );
  return cipher.toString("base64");
}

/**
 * Signs (does not send) a transaction from a signing-only wallet (blockchain EVM / EVM-TESTNET: X Layer):
 * POST /developer/sign/transaction with the Ethereum JSON-RPC shaped tx as a JSON string. The caller broadcasts the
 * returned signedTransaction itself (lib/server/circle-sign.ts).
 */
export async function signTransaction(walletId: string, transaction: Record<string, unknown>): Promise<string> {
  const r = await circleFetch<{ data: { signature: string; signedTransaction: string; txHash?: string } }>("POST", "/developer/sign/transaction", {
    entitySecretCiphertext: await entitySecretCiphertext(),
    walletId,
    transaction: JSON.stringify(transaction),
  });
  return r.data.signedTransaction;
}

/** New EOA wallets in the wallet set, one per name. */
export async function createWallets(names: string[], blockchain: string, prefix = "mimir-council"): Promise<Array<{ id: string; address: `0x${string}`; refId: string }>> {
  const r = await circleFetch<{ data: { wallets: Array<{ id: string; address: string; refId?: string }> } }>("POST", "/developer/wallets", {
    idempotencyKey: randomUUID(),
    entitySecretCiphertext: await entitySecretCiphertext(),
    walletSetId: env("CIRCLE_WALLET_SET_ID"),
    blockchains: [blockchain],
    accountType: "EOA",
    count: names.length,
    metadata: names.map((n) => ({ name: `${prefix}-${n}`, refId: n })),
  });
  return r.data.wallets.map((w) => ({ id: w.id, address: w.address as `0x${string}`, refId: w.refId ?? "" }));
}

/** Persona slug → its X Layer wallet, from COUNCIL_WALLETS (JSON; lib/chains/house.ts). */
export type CouncilWallets = Record<string, { id: string; address: `0x${string}` }>;
