"use client";

/**
 * The connected wallet as a market account on X Layer: the session that sends market calls from it, its USDC there in
 * index units (18 dp, lib/chains/amounts.ts; null = not known yet), its OKB for gas, and its entry fee as MimirFees has
 * it (0.5% by default). `sendAction` runs lib/chains/send.ts: the exact approve before a pull, the no-OKB check.
 */
import { useCallback, useEffect, useMemo, useState } from "react";

import { useMimirWallet } from "@/hooks/useMimirWallet";
import { ENTRY_FEE_BPS } from "@/lib/market/fees";
import { MIMIR_FEES_ABI } from "@/lib/market/markets";
import type { MarketAction } from "@/lib/chains/calls";
import { chainPublicClient, gasBalanceWei, usdcAllowanceWei, usdcBalanceWei } from "@/lib/chains/client";
import { MARKET_CHAINS, marketChain, type MarketChainId } from "@/lib/chains/registry";
import { sendMarketAction } from "@/lib/chains/send";
import { marketSessionFor } from "../useEvmWallet";

export function useMarketAccount(chain: MarketChainId = MARKET_CHAINS.defaultChain) {
  const wallet = useMimirWallet();
  const address = wallet.address;
  const cfg = marketChain(chain);
  const session = useMemo(() => (address && cfg.enabled ? marketSessionFor(chain, address) : null), [address, chain, cfg]);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [gas, setGas] = useState<bigint | null>(null);
  const [onchainBps, setOnchainBps] = useState<number | null>(null);

  const reload = useCallback(async () => {
    if (!address || !cfg.enabled) {
      setBalance(null);
      setGas(null);
      setOnchainBps(null);
      return;
    }
    const fees = cfg.contracts.mimirFees;
    const client = chainPublicClient(cfg);
    const [wei, gasWei, bps] = await Promise.all([
      usdcBalanceWei(cfg, address, client).catch(() => null),
      gasBalanceWei(cfg, address, client).catch(() => null),
      fees
        ? client
            .readContract({ address: fees, abi: MIMIR_FEES_ABI, functionName: "entryBps", args: [address] })
            .then(Number)
            .catch(() => null)
        : Promise.resolve(null),
    ]);
    // A failed read stays unknown rather than zero.
    setBalance(wei);
    setGas(gasWei);
    setOnchainBps(bps);
  }, [address, cfg]);

  useEffect(() => {
    void reload();
    const t = setInterval(() => void reload(), 20_000);
    return () => clearInterval(t);
  }, [reload]);

  const entryBps = onchainBps ?? ENTRY_FEE_BPS;

  /** One market action from the wallet (an exact approve first when the allowance is short). */
  const sendAction = useCallback(
    async (action: MarketAction) => {
      if (!session || !address) throw new Error("Connect your wallet first.");
      return sendMarketAction(cfg, session, action, {
        allowance: (owner, spender) => usdcAllowanceWei(cfg, owner, spender),
        gasBalance: (owner) => gasBalanceWei(cfg, owner),
      });
    },
    [session, address, cfg],
  );

  return { wallet, chain, chainConfig: cfg, session, address, balance, gas, reload, entryBps, sendAction };
}
