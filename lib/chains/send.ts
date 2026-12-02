/**
 * Sending one market action from a wallet the user holds (lib/market/session.ts eoaSession) on X Layer:
 *
 *   the allowance already covers the pull → the call alone;
 *   else approve(exact) + the call (USDC on X Layer has no EIP-2612 permit).
 *   Gas is OKB: with none, it stops before the wallet opens, with a plain message.
 *
 * Pure: the wallet and the chain reads come in as functions (tests/node/chain-calls.test.ts).
 */
import type { Address } from "viem";

import type { ArcSession, CallsReceipt } from "../market/session";
import { actionCall, actionCalls, actionContract, needsApproval, pullOf, type MarketAction } from "./calls";
import type { MarketChain } from "./registry";

export interface MarketSendDeps {
  /** USDC allowance owner → spender, index units. */
  allowance(owner: Address, spender: Address): Promise<bigint>;
  /** The gas token balance (OKB), wei; null when unknown (no check then). */
  gasBalance?(owner: Address): Promise<bigint | null>;
}

export type SendPath = "allowance" | "approve";

export class NoGasError extends Error {
  constructor(chain: MarketChain) {
    super(`Your wallet has no ${chain.gas.symbol} on ${chain.name} for gas. Add a little ${chain.gas.symbol} on ${chain.label}, then try again.`);
  }
}

/** A wallet refusal (the user said no). */
export const isUserRejection = (err: unknown) => {
  const e = err as { code?: number; message?: string };
  return e?.code === 4001 || /User rejected|rejected the request|denied/i.test(e?.message ?? "");
};

export async function sendMarketAction(
  chain: MarketChain,
  session: Pick<ArcSession, "address" | "sendCalls">,
  action: MarketAction,
  deps: MarketSendDeps,
): Promise<CallsReceipt & { path: SendPath }> {
  const owner = session.address;
  if (deps.gasBalance) {
    const gas = await deps.gasBalance(owner).catch(() => null);
    if (gas === 0n) throw new NoGasError(chain);
  }
  const spender = actionContract(chain, action);
  const allowance = pullOf(action) > 0n ? await deps.allowance(owner, spender) : 0n;
  if (!needsApproval(chain, action, allowance)) return { ...(await session.sendCalls([actionCall(chain, action)])), path: "allowance" };
  return { ...(await session.sendCalls(actionCalls(chain, action, allowance))), path: "approve" };
}
