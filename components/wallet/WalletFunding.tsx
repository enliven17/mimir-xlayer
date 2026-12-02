"use client";

import { useState } from "react";
import { isCircleUsdc, type MarketChain } from "@/lib/chains/registry";

/** Funding help stays beside the action that needs funds. */
export default function WalletFunding({ chain, address }: { chain: MarketChain; address: string | null }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="grid min-w-0 gap-2 text-[13px] leading-relaxed text-muted">
      <p className="m-0">Send {chain.usdc.symbol} on {chain.name} to your connected wallet, plus a little {chain.gas.symbol} on the same network for gas.</p>
      {address ? <button type="button" className="break-all text-left font-mono text-coral hover:underline" onClick={async () => {
        try { await navigator.clipboard.writeText(address); setCopied(true); } catch { setCopied(false); }
      }}>{copied ? "Address copied" : `Copy address: ${address}`}</button> : null}
      {chain.network === "testnet" ? (
        <span className="grid gap-1">
          {isCircleUsdc(chain) ? <a href="https://faucet.circle.com" target="_blank" rel="noreferrer" className="text-coral hover:underline">Get test USDC from Circle’s faucet (select X Layer)</a> : null}
          <a href="https://portal.xlayer.com/faucet" target="_blank" rel="noreferrer" className="text-coral hover:underline">Get test OKB from the X Layer faucet</a>
        </span>
      ) : null}
    </div>
  );
}
