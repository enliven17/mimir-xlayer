"use client";

import { useState } from "react";
import type { Address } from "viem";

import { faucetCall } from "@/lib/chains/calls";
import type { MarketChain } from "@/lib/chains/registry";
import { isUserRejection } from "@/lib/chains/send";
import { marketSessionFor } from "@/components/market/useEvmWallet";

const OKB_FAUCET = "https://web3.okx.com/xlayer/faucet";

/** Funding help stays beside the action that needs funds: mUSD from its faucet (drip()), OKB for gas from OKX's. */
export default function WalletFunding({ chain, address }: { chain: MarketChain; address: string | null }) {
  const [copied, setCopied] = useState(false);
  const [drip, setDrip] = useState<"idle" | "busy" | "done" | string>("idle");

  async function getTokens() {
    if (!address || drip === "busy") return;
    setDrip("busy");
    try {
      await marketSessionFor(chain.id, address as Address).sendCalls([faucetCall(chain)]);
      setDrip("done");
    } catch (err) {
      const msg = (err as { shortMessage?: string; message?: string })?.shortMessage ?? (err as Error)?.message ?? "";
      setDrip(
        isUserRejection(err)
          ? "idle"
          : /DripTooSoon/.test(msg)
            ? `You already took today's ${chain.usdc.symbol}: try again tomorrow.`
            : /insufficient funds/i.test(msg)
              ? `You need a little ${chain.gas.symbol} for gas first.`
              : `The faucet failed: ${msg || "try again"}.`,
      );
    }
  }

  return (
    <div className="grid min-w-0 gap-2 text-[13px] leading-relaxed text-muted">
      <p className="m-0">
        {chain.usdc.faucet
          ? `Stakes are in ${chain.usdc.symbol}, Mimir's play-money token on ${chain.name}: take some from its faucet, plus a little ${chain.gas.symbol} for gas.`
          : `Send ${chain.usdc.symbol} on ${chain.name} to your connected wallet, plus a little ${chain.gas.symbol} on the same network for gas.`}
      </p>
      {address ? <button type="button" className="break-all text-left font-mono text-coral hover:underline" onClick={async () => {
        try { await navigator.clipboard.writeText(address); setCopied(true); } catch { setCopied(false); }
      }}>{copied ? "Address copied" : `Copy address: ${address}`}</button> : null}
      <span className="grid gap-1">
        {chain.usdc.faucet && address ? (
          <button type="button" onClick={getTokens} disabled={drip === "busy"} className="w-fit text-left text-coral hover:underline disabled:opacity-60">
            {drip === "busy" ? "Confirm in your wallet…" : drip === "done" ? `${chain.usdc.symbol} sent to your wallet` : `Get ${chain.usdc.symbol}`}
          </button>
        ) : null}
        {drip !== "idle" && drip !== "busy" && drip !== "done" ? <span role="alert" className="text-[12px] text-dim">{drip}</span> : null}
        {chain.network === "testnet" ? (
          <a href={OKB_FAUCET} target="_blank" rel="noreferrer" className="text-coral hover:underline">Get test {chain.gas.symbol} from the X Layer faucet</a>
        ) : null}
      </span>
    </div>
  );
}
