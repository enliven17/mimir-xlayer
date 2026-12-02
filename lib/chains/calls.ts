/**
 * Market transactions on X Layer: what a wallet (the user's, an agent operator's, a Circle wallet) sends to create,
 * stake, dispute, cancel, claim or withdraw. Pure and isomorphic. Amounts come in index units (18 dp,
 * lib/chains/amounts.ts) and go out in USDC's 6 dp, exactly (a sub-unit amount throws).
 *
 * The stake token (mUSD) is a plain 6-dp ERC-20: the contract pulls the stake or bond with transferFrom, so an exact
 * approve comes first whenever the allowance falls short (mUSD also has EIP-2612 permit; the approve flow is kept).
 */
import { encodeFunctionData, parseAbi, zeroAddress, type Address, type Hex } from "viem";

import { ERC20_ABI } from "./client";
import { toChainUnits } from "./amounts";
import type { MarketChain } from "./registry";
import type { ArcCall } from "../market/session";

export type MarketKind = "vs" | "pool";

/** The dispute bond, 2 USDC, here in index units. */
export const DISPUTE_BOND_WEI = 2_000_000_000_000_000_000n;

// contracts/MimirV3Erc20.sol and MimirPoolErc20.sol: nothing payable; V3 keeps its signatures, the pool takes `amount`.
export const ERC20_V3_ABI = parseAbi([
  "function createClaim(string question, string creatorPosition, string counterPosition, string resolutionUrl, uint256 deadline, uint256 stakeAmount, string category, uint256 parentId, string marketType, string oddsMode, uint256 challengerPayoutBps, string handicapLine, string settlementRule, uint256 maxChallengers, bool isPrivate, string inviteKey, address referrer) returns (uint256)",
  "function challengeClaim(uint256 claimId, uint256 stakeAmount, string inviteKey, address referrer)",
  "function setInvited(uint256 claimId, address[] accounts, bool allowed)",
  "function invited(uint256 claimId, address account) view returns (bool)",
  "error NotInvited()",
  "error BadInvite()",
  "error NotParticipant()",
  "error ClaimNotFound()",
  "function cancelClaim(uint256 claimId)",
  "function disputeResolution(uint256 claimId)",
  "function withdraw()",
  "event ClaimCreated(uint256 indexed id, address indexed creator, string category)",
]);
export const ERC20_POOL_ABI = parseAbi([
  "function createMarket(string question, string labelA, string labelB, string resolutionUrl, string category, uint256 deadline, uint8 side, address referrer, uint256 amount) returns (uint256)",
  "function stake(uint256 id, uint8 side, address referrer, uint256 amount)",
  "function dispute(uint256 id)",
  "function claim(uint256 id)",
  "function withdraw()",
  "event MarketCreated(uint256 indexed id, address indexed creator, uint256 deadline, string category)",
]);

export interface NewMarketInput {
  kind: MarketKind;
  question: string;
  labelA: string;
  labelB: string;
  resolutionUrl: string;
  category: string;
  /** Unix seconds. */
  deadline: number;
  /** Gross, index units: what leaves the account; the entry fee comes off it. */
  stake: bigint;
  /** Pool only: the side the opening stake backs (1 = A, 2 = B). */
  side?: 1 | 2;
  referrer?: Address;
  /** VS only: starts closed until the creator grants wallets with setInvited. */
  isPrivate?: boolean;
}

export type MarketAction =
  | { type: "create"; market: NewMarketInput }
  /** VS: challenge (side B). Pool: stake on `side`. `stake` gross, index units. */
  | { type: "stake"; kind: MarketKind; marketId: number; stake: bigint; side: 1 | 2; referrer?: Address }
  | { type: "dispute"; kind: MarketKind; marketId: number }
  | { type: "cancel"; marketId: number }
  | { type: "invite"; marketId: number; accounts: readonly Address[]; allowed: boolean }
  | { type: "claim"; marketId: number }
  | { type: "withdraw"; kind: MarketKind };

export const kindOfAction = (a: MarketAction): MarketKind =>
  a.type === "create" ? a.market.kind : a.type === "cancel" || a.type === "invite" ? "vs" : a.type === "claim" ? "pool" : a.kind;

/** The contract an action goes to; throws when the chain lacks it. */
export function actionContract(chain: MarketChain, a: MarketAction): Address {
  const kind = kindOfAction(a);
  const c = kind === "vs" ? chain.contracts.mimirV3 : chain.contracts.mimirPool;
  if (!c) throw new Error(`Mimir's ${kind === "vs" ? "VS" : "pool"} contract is not configured on ${chain.label}`);
  return c;
}

/** What the action pulls from the sender (stake or bond), index units; 0 when nothing. */
export function pullOf(a: MarketAction): bigint {
  if (a.type === "create") return a.market.stake;
  if (a.type === "stake") return a.stake;
  if (a.type === "dispute") return DISPUTE_BOND_WEI;
  return 0n;
}

/** The action itself as one call (no approve). */
export function actionCall(chain: MarketChain, a: MarketAction): ArcCall {
  const to = actionContract(chain, a);
  const amount = toChainUnits(chain, pullOf(a));
  const id = (n: number) => BigInt(n);
  let data: Hex;
  switch (a.type) {
    case "create": {
      const m = a.market;
      const referrer = m.referrer ?? zeroAddress;
      if (m.kind === "vs") {
        const args = [m.question, m.labelA, m.labelB, m.resolutionUrl, BigInt(m.deadline), amount, m.category, 0n, "binary", "pool", 0n, "", "", 0n, m.isPrivate ?? false, "", referrer] as const;
        data = encodeFunctionData({ abi: ERC20_V3_ABI, functionName: "createClaim", args });
      } else {
        if (m.isPrivate) throw new Error("Private markets require a VS claim");
        const head = [m.question, m.labelA, m.labelB, m.resolutionUrl, m.category, BigInt(m.deadline), m.side ?? 1, referrer] as const;
        data = encodeFunctionData({ abi: ERC20_POOL_ABI, functionName: "createMarket", args: [...head, amount] });
      }
      break;
    }
    case "stake": {
      const referrer = a.referrer ?? zeroAddress;
      data =
        a.kind === "vs"
          ? encodeFunctionData({ abi: ERC20_V3_ABI, functionName: "challengeClaim", args: [id(a.marketId), amount, "", referrer] })
          : encodeFunctionData({ abi: ERC20_POOL_ABI, functionName: "stake", args: [id(a.marketId), a.side, referrer, amount] });
      break;
    }
    case "dispute":
      data =
        a.kind === "vs"
          ? encodeFunctionData({ abi: ERC20_V3_ABI, functionName: "disputeResolution", args: [id(a.marketId)] })
          : encodeFunctionData({ abi: ERC20_POOL_ABI, functionName: "dispute", args: [id(a.marketId)] });
      break;
    case "cancel":
      data = encodeFunctionData({ abi: ERC20_V3_ABI, functionName: "cancelClaim", args: [id(a.marketId)] });
      break;
    case "invite":
      return setClaimInviteesCall(chain, a.marketId, a.accounts, a.allowed);
    case "claim":
      data = encodeFunctionData({ abi: ERC20_POOL_ABI, functionName: "claim", args: [id(a.marketId)] });
      break;
    case "withdraw":
      data = a.kind === "vs" ? encodeFunctionData({ abi: ERC20_V3_ABI, functionName: "withdraw" }) : encodeFunctionData({ abi: ERC20_POOL_ABI, functionName: "withdraw" });
      break;
  }
  return { to, data };
}

/** Creator-only wallet grants on patched VS contracts; no value, USDC approval or invite secret. */
export function setClaimInviteesCall(chain: MarketChain, marketId: number, accounts: readonly Address[], allowed: boolean): ArcCall {
  if (!Number.isSafeInteger(marketId) || marketId <= 0) throw new Error("Invalid VS claim id");
  if (accounts.length === 0 || accounts.length > 100) throw new Error("Invite 1 to 100 wallets per transaction");
  if (accounts.some((account) => !/^0x[0-9a-fA-F]{40}$/.test(account) || account.toLowerCase() === zeroAddress)) throw new Error("Invalid invited wallet");
  const to = chain.contracts.mimirV3;
  if (!to) throw new Error(`Mimir's VS contract is not configured on ${chain.label}`);
  return { to, data: encodeFunctionData({ abi: ERC20_V3_ABI, functionName: "setInvited", args: [BigInt(marketId), accounts, allowed] }) };
}

/** An ERC-20 approve of exactly `wei` (index units) of the chain's USDC to `spender`. */
export function approveCall(chain: MarketChain, spender: Address, wei: bigint): ArcCall {
  return { to: chain.usdc.address, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [spender, toChainUnits(chain, wei)] }) };
}

/** An ERC-20 transfer of exactly `wei` (index units) of the chain's USDC to `to` (withdrawals from Mimir's wallets). */
export function transferCall(chain: MarketChain, to: Address, wei: bigint): ArcCall {
  return { to: chain.usdc.address, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [to, toChainUnits(chain, wei)] }) };
}

/** mUSD's public faucet: drip() mints the daily allowance to the caller (reverts DripTooSoon inside the cooldown). */
export function faucetCall(chain: MarketChain): ArcCall {
  if (!chain.usdc.faucet) throw new Error(`${chain.usdc.symbol} has no faucet`);
  return { to: chain.usdc.address, data: encodeFunctionData({ abi: parseAbi(["function drip()"]), functionName: "drip" }) };
}

/** True when the action pulls more USDC than the allowance covers. */
export const needsApproval = (_chain: MarketChain, a: MarketAction, allowanceWei: bigint): boolean => pullOf(a) > 0n && allowanceWei < pullOf(a);

/**
 * [approve exact pull, action] when the allowance falls short, else [action]. What every sender sends: the user's
 * wallet (lib/chains/send.ts), agents (lib/agents/market-chain.ts) and Mimir's Circle wallets (lib/server/circle-sign.ts).
 */
export function actionCalls(chain: MarketChain, a: MarketAction, allowanceWei: bigint): ArcCall[] {
  const call = actionCall(chain, a);
  return needsApproval(chain, a, allowanceWei) ? [approveCall(chain, call.to, pullOf(a)), call] : [call];
}

/**
 * Mimir's own agents (house creator, council, News Trader) approve a standing allowance once instead of the exact pull
 * every time: one transaction per stake instead of two. The
 * spender is only ever Mimir's own market contract. Users keep exact approvals (actionCalls).
 */
export const STANDING_ALLOWANCE_WEI = 1_000_000n * 10n ** 18n;

export function agentActionCalls(chain: MarketChain, a: MarketAction, allowanceWei: bigint): ArcCall[] {
  const call = actionCall(chain, a);
  return needsApproval(chain, a, allowanceWei) ? [approveCall(chain, call.to, STANDING_ALLOWANCE_WEI > pullOf(a) ? STANDING_ALLOWANCE_WEI : pullOf(a)), call] : [call];
}
