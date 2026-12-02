"use client";

/**
 * Send market actions from the connected wallet on X Layer (lib/chains/send.ts: approve + call when the allowance is
 * short), then nudge the Convex indexer so the
 * page shows the result in seconds instead of on the next cron tick.
 */
import { useCallback, useState } from "react";
import { useMutation } from "@/lib/convex-react";

import { api } from "@/convex/_generated/api";
import type { CallsReceipt } from "@/lib/market/session";
import type { MarketAction } from "@/lib/chains/calls";
import type { MarketChain } from "@/lib/chains/registry";
import { NoGasError } from "@/lib/chains/send";
import type { useMarketAccount } from "./useMarketAccount";
import { STAKE_TOKEN } from "@/lib/chains/registry";

export function describeSendError(err: unknown, chain: Pick<MarketChain, "label" | "gas">): string {
  if (err instanceof NoGasError) return err.message;
  const e = err as { code?: number; message?: string; shortMessage?: string };
  if (e?.code === 4001 || /User rejected|rejected the request|denied/i.test(e?.message ?? "")) return "The transaction was cancelled in your wallet.";
  const msg = e?.shortMessage ?? e?.message ?? "Something went wrong.";
  // The contracts' own words, when the revert reason made it through.
  if (/PoolFull/.test(msg)) return "This market is full: challengers can stake at most 5× the creator's stake.";
  if (/NotInvited/.test(msg)) return "The creator has not approved this wallet to join this private claim.";
  if (/BadInvite/.test(msg)) return "Only the creator can change approvals for valid participant wallets on an open private claim.";
  if (/TransferFailed/.test(msg)) return "Your last transaction is still settling. Wait a few seconds, then try again.";
  if (/BettingClosed|challenge window closed/.test(msg)) return "Staking has closed on this market.";
  if (/already challenged/.test(msg)) return "You already challenged this market.";
  if (/transfer amount exceeds (balance|allowance)|ERC20: insufficient/i.test(msg)) return `Not enough ${STAKE_TOKEN} on ${chain.label} for this.`;
  if (/insufficient funds/i.test(msg))
    return `Not enough ${chain.gas.symbol} on ${chain.label} to pay the gas.`;
  if (/SubUnit|whole number of them/.test(msg)) return `${STAKE_TOKEN} has 6 decimals: use at most 6 digits after the point.`;
  return msg;
}

/** One wallet request at a time across every panel on the page (the stake box is mounted twice: sheet and sidebar). */
let sending = false;

export function useMarketSend(account: ReturnType<typeof useMarketAccount>) {
  const poke = useMutation(api.markets.poke);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [last, setLast] = useState<CallsReceipt | null>(null);
  const { sendAction, chain, chainConfig, session } = account;

  const send = useCallback(
    async (action: MarketAction): Promise<CallsReceipt | null> => {
      if (!session || sending) return null;
      sending = true;
      setBusy(true);
      setError(null);
      try {
        const r = await sendAction(action);
        setLast(r);
        // A short tap on phones that support it: the stake landed.
        navigator.vibrate?.(18);
        void poke({ chain }).catch(() => {});
        return r;
      } catch (err) {
        setError(describeSendError(err, chainConfig));
        return null;
      } finally {
        sending = false;
        setBusy(false);
      }
    },
    [session, sendAction, poke, chain, chainConfig],
  );

  return { send, busy, error, last, clearError: () => setError(null) };
}
