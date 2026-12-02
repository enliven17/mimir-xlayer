/**
 * Market calls from Circle developer-controlled wallets (Mimir's agents: council, house creator, launch agents, copy
 * wallets) on X Layer. Amounts in index units (18 dp, lib/chains/amounts.ts).
 *
 * Circle has no contractExecution or transfer API on X Layer (its generic EVM chain): every call, USDC transfers
 * included, is built here, signed by Circle and broadcast by us (lib/server/circle-sign.ts). An approve(exact) goes
 * first when the wallet's allowance falls short; the approve and the call are two transactions. Gas is OKB from the
 * same wallet, which Mimir (or the owner) funds; there is no gas station.
 *
 * Node only (Circle's entity-secret encryption). Imported with relative paths by the Convex actions.
 */
import { parseEventLogs, type Address, type Hex } from "viem";

import { toChainUnits } from "../chains/amounts";
import { actionCalls, actionContract, agentActionCalls, ERC20_POOL_ABI, ERC20_V3_ABI, transferCall, type MarketAction } from "../chains/calls";
import { chainPublicClient, usdcAllowanceWei, usdcBalanceWei } from "../chains/client";
import type { MarketChain } from "../chains/registry";
import { isLocalWallet } from "./agent-keys";
import { circleSignAndSend } from "./circle-sign";

type Wallet = { walletId: string; address: string };
/** Circle and the token both count USDC in 6 decimals: an amount finer than that cannot be sent exactly. */
const MICRO = { usdc: { decimals: 6 as const } };

/** One market action from a Circle wallet: approve(exact) when the allowance is short, then the call. Returns the call's hash. */
async function circleAction(chain: MarketChain, w: Wallet, action: MarketAction, pull: bigint): Promise<Hex> {
  toChainUnits(MICRO, pull); // whole micro-USDC or throws: never a silent rounding
  const allowance = pull > 0n ? await usdcAllowanceWei(chain, w.address as Address, actionContract(chain, action)) : 0n;
  let hash: Hex | null = null;
  // Local agent wallets keep a standing allowance; Circle wallets keep exact approvals.
  const calls = isLocalWallet(w.walletId) ? agentActionCalls(chain, action, allowance) : actionCalls(chain, action, allowance);
  for (const call of calls) hash = await circleSignAndSend(chain, w, call);
  if (!hash) throw new Error("no call to send");
  return hash;
}

/** Stake `wei` (gross, index units) on a market: VS challenge (side B) or a pool side. Returns the stake's tx hash. */
export function circleStake(
  chain: MarketChain,
  w: Wallet,
  a: { kind: "vs" | "pool"; marketId: number; side: 1 | 2 | number; wei: bigint; referrer?: Address },
): Promise<Hex> {
  const side = (a.kind === "vs" ? 2 : a.side) as 1 | 2;
  return circleAction(chain, w, { type: "stake", kind: a.kind, marketId: a.marketId, stake: a.wei, side, referrer: a.referrer }, a.wei);
}

export interface PoolDraft {
  question: string;
  labelA: string;
  labelB: string;
  resolutionUrl: string;
  category: string;
  deadline: number;
  side: 1 | 2 | number;
}

/** Open a two-sided pool with a seed stake of `wei` (index units) on `side`. Returns the tx hash. */
export function circleCreatePool(chain: MarketChain, w: Wallet, d: PoolDraft, wei: bigint): Promise<Hex> {
  const market = { kind: "pool" as const, question: d.question, labelA: d.labelA, labelB: d.labelB, resolutionUrl: d.resolutionUrl, category: d.category, deadline: d.deadline, stake: wei, side: d.side as 1 | 2 };
  return circleAction(chain, w, { type: "create", market }, wei);
}

/** Cancel an unchallenged VS claim (the stake comes back). */
export const circleCancelVs = (chain: MarketChain, w: Wallet, marketId: number) => circleAction(chain, w, { type: "cancel", marketId }, 0n);

/** The market id a create transaction opened (its ClaimCreated / MarketCreated log), or null. */
export async function createdMarketId(chain: MarketChain, kind: "vs" | "pool", tx: Hex): Promise<number | null> {
  const rc = await chainPublicClient(chain).waitForTransactionReceipt({ hash: tx, timeout: 60_000 });
  const to = (kind === "vs" ? chain.contracts.mimirV3 : chain.contracts.mimirPool)?.toLowerCase();
  if (!to) return null;
  const logs = rc.logs.filter((l) => l.address.toLowerCase() === to);
  const parsed = kind === "vs" ? parseEventLogs({ abi: ERC20_V3_ABI, logs, eventName: "ClaimCreated" }) : parseEventLogs({ abi: ERC20_POOL_ABI, logs, eventName: "MarketCreated" });
  const id = parsed[0]?.args.id;
  return id === undefined ? null : Number(id);
}

/** USDC a wallet holds, index units. */
export const walletUsdcWei = (chain: MarketChain, address: string) => usdcBalanceWei(chain, address as Address);

/** The wallet's OKB for gas, wei. */
export const walletGasWei = (chain: MarketChain, address: string) => chainPublicClient(chain).getBalance({ address: address as Address });

/** Send USDC (index units, floored to 6 dp) from a Circle wallet to `to`: a signed ERC-20 transfer. */
export function circleSendUsdc(chain: MarketChain, w: Wallet, to: Address, wei: bigint): Promise<Hex> {
  const micro = (wei / 1_000_000_000_000n) * 1_000_000_000_000n;
  return circleSignAndSend(chain, w, transferCall(chain, to, micro));
}

/** Send OKB (wei) from a Circle wallet to `to`: a signed plain value transfer. */
export function circleSendGas(chain: MarketChain, w: Wallet, to: Address, wei: bigint): Promise<Hex> {
  // The relay takes value in 18-dp weibars but only whole tinybars (1e10 weibars): anything finer is refused.
  const tinybars = (wei / 10_000_000_000n) * 10_000_000_000n;
  return circleSignAndSend(chain, w, { to, data: "0x", value: tinybars });
}
