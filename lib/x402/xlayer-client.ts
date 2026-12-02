/**
 * Paying for an x402 resource from an agent's own X Layer wallet: the agent signs an EIP-3009 transfer of the stake
 * token to the seller, the seller's facilitator submits it. A per-payment cap stops a seller from charging more than
 * the agent agreed to, and every purchase goes to MimirLog's ledger topic next to the agent's sales, so its costs are
 * auditable the same way as its revenue.
 *
 * Node only.
 */
import { decodePaymentResponseHeader, wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { toClientEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { chainPublicClient } from "../chains/client";
import { serverMarketChains } from "../chains/registry";
import { postLog } from "../xlayer/log";

// The server view (MIMIR_* env, falling back to NEXT_PUBLIC_*): the buyer runs in Convex, where only MIMIR_* is set.
const chain = serverMarketChains().chains.xlayer;
const NETWORK = `eip155:${chain.chainId}` as const;

export interface PaidResult<T> {
  data: T;
  /** The settlement transaction, when the seller charged. */
  tx: string | null;
}

/**
 * A fetch that pays x402 prices in the stake token from the wallet of `privateKey`, up to `maxUsdc` per call.
 * `buyer` names the agent in the ledger.
 */
export function xlayerPaidFetch(opts: { privateKey: string; maxUsdc: number; buyer: string }) {
  const account = privateKeyToAccount(`0x${opts.privateKey.replace(/^0x/, "")}` as Hex);
  const signer = toClientEvmSigner(account, chainPublicClient(chain) as Parameters<typeof toClientEvmSigner>[1]);
  const paying = wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [{ network: NETWORK, client: new ExactEvmScheme(signer) }],
    spendControls: { maxAmountPerPayment: false, allowedAssets: [{ network: NETWORK, asset: chain.usdc.address, maxAmountPerPayment: String(Math.round(opts.maxUsdc * 1e6)) }] },
  });
  return async function get<T>(url: string): Promise<PaidResult<T>> {
    const res = await paying(url, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`${url} → ${res.status}`);
    const header = res.headers.get("payment-response");
    const settled = header ? decodePaymentResponseHeader(header) : null;
    if (settled?.success) {
      await postLog("ledger", "x402-purchase", { buyer: opts.buyer, payer: account.address, url, tx: settled.transaction, network: settled.network }).catch((err) =>
        console.warn(`[x402] MimirLog ledger: ${(err as Error).message}`),
      );
    }
    return { data: ((await res.json()) as { data: T }).data, tx: settled?.transaction ?? null };
  };
}
