/**
 * Transactions from Circle wallets on X Layer, where Circle only signs (its generic EVM / EVM-TESTNET chain). Circle
 * has no contractExecution or transfer there, so each call is: build the tx here (nonce, gas, fee from the X Layer
 * relay) → Circle signs it (POST /developer/sign/transaction, lib/server/circle-w3s.ts) → we broadcast it
 * (eth_sendRawTransaction) and wait for the receipt. The key stays with Circle. Gas is OKB from the same wallet.
 *
 * Calls are sequential per wallet (approve is mined before the stake is built), so the "pending" nonce is enough; two
 * callers signing for the same wallet at once would collide on the nonce and one would fail.
 * Node only. Imported with relative paths by the Convex actions.
 */
import { formatEther, type Address, type Hex } from "viem";

import type { ArcCall } from "../market/session";
import { chainPublicClient } from "../chains/client";
import type { MarketChain } from "../chains/registry";
import { isLocalWallet, localWalletAccount } from "./agent-keys";
import { signTransaction } from "./circle-w3s";

/** Head room over the node's gas estimate, in percent. */
const GAS_HEADROOM_PCT = 120n;
const RECEIPT_TIMEOUT_MS = 90_000;

export interface UnsignedTx {
  chainId: number;
  nonce: number;
  to: Address;
  data: Hex;
  value: bigint;
  gas: bigint;
  /** Legacy-style price used for both EIP-1559 caps: the effective price is exactly this. */
  gasPrice: bigint;
}

/** The Ethereum JSON-RPC shaped object Circle signs, quantities as decimal strings (as Circle's docs show). */
export function circleTxObject(t: UnsignedTx): Record<string, string | number> {
  return {
    chainId: t.chainId,
    nonce: String(t.nonce),
    to: t.to,
    data: t.data,
    value: t.value.toString(),
    gas: t.gas.toString(),
    maxFeePerGas: t.gasPrice.toString(),
    maxPriorityFeePerGas: t.gasPrice.toString(),
  };
}

/** Circle's signedTransaction as 0x hex for eth_sendRawTransaction; throws on anything that is not hex. */
export function signedTxHex(raw: string): Hex {
  const s = raw.trim();
  const hex = /^0x/i.test(s) ? s.slice(2) : s;
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) throw new Error("Circle returned a signed transaction that is not hex");
  return `0x${hex}`;
}

/** Gas limit with head room, and the most the tx can cost the wallet in the gas token (wei). */
export function gasBudget(estimate: bigint, gasPrice: bigint, value = 0n): { gas: bigint; maxCostWei: bigint } {
  const gas = (estimate * GAS_HEADROOM_PCT) / 100n;
  return { gas, maxCostWei: gas * gasPrice + value };
}

/** One call from a signing-only wallet (Circle, or a local agent key): build, sign, broadcast, wait. Returns the mined tx hash. */
export async function circleSignAndSend(chain: MarketChain, w: { walletId: string; address: string }, call: ArcCall): Promise<Hex> {
  const pub = chainPublicClient(chain);
  const from = w.address as Address;
  const value = call.value ?? 0n;
  const [nonce, gasPrice, estimate, balance] = await Promise.all([
    pub.getTransactionCount({ address: from, blockTag: "pending" }),
    pub.getGasPrice(),
    pub.estimateGas({ account: from, to: call.to, data: call.data, value }),
    pub.getBalance({ address: from }),
  ]);
  const { gas, maxCostWei } = gasBudget(estimate, gasPrice, value);
  if (balance < maxCostWei) {
    throw new Error(`${from} has ${formatEther(balance)} ${chain.gas.symbol} on ${chain.label}, needs ~${formatEther(maxCostWei)} for gas`);
  }
  const tx = { chainId: chain.chainId, nonce, to: call.to, data: call.data, value, gas, gasPrice };
  // A local wallet (lib/server/agent-keys.ts) signs here with the same transaction Circle would have signed.
  const signed = isLocalWallet(w.walletId)
    ? await localWalletAccount(w.walletId).signTransaction({ type: "eip1559", chainId: tx.chainId, nonce, to: call.to, data: call.data, value, gas, maxFeePerGas: gasPrice, maxPriorityFeePerGas: gasPrice })
    : signedTxHex(await signTransaction(w.walletId, circleTxObject(tx)));
  const hash = await pub.sendRawTransaction({ serializedTransaction: signed });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
  if (rc.status !== "success") throw new Error(`tx reverted on ${chain.label}: ${hash}`);
  return hash;
}
