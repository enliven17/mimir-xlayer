"use client";

/**
 * The owner's controls on an agent's page: fund its X Layer wallet from the connected wallet (USDC, plus a little OKB
 * for gas: there is no gas station), withdraw it back, pause or resume, shut down.
 */
import { useState } from "react";
import { encodeFunctionData, numberToHex, type Address } from "viem";

import { sendEvmTransaction } from "@/components/market/useEvmWallet";
import { useMimirWallet } from "@/hooks/useMimirWallet";
import { toChainUnits } from "@/lib/chains/amounts";
import { ERC20_ABI } from "@/lib/chains/client";
import { marketChain, STAKE_TOKEN } from "@/lib/chains/registry";
import { signedPost } from "@/lib/launch/client";

/** USDC in index units (18 dp), whole micro-USDC. */
const usdcWei = (n: number) => BigInt(Math.round(n * 1e6)) * 1_000_000_000_000n;

export default function OwnerControls({ slug, owner, status, wallet }: { slug: string; owner: string; status: string; wallet: string | null }) {
  const { address, signMessage } = useMimirWallet();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [fund, setFund] = useState("");
  const [amount, setAmount] = useState("");
  const [gas, setGas] = useState("");
  if (!address || address !== owner || !signMessage) return null;
  const cfg = marketChain();
  const target = wallet as Address | null;

  const act = async (fn: () => Promise<string>) => {
    setBusy(true);
    setNote(null);
    try {
      setNote(await fn());
    } catch (e) {
      setNote(e instanceof Error ? e.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  };
  /** USDC to the agent's wallet: an ERC-20 transfer through the token's facade. */
  const sendUsdc = (n: number) => {
    if (!target) throw new Error("The agent has no wallet yet.");
    return sendEvmTransaction(cfg.chainId, {
      from: address,
      to: cfg.usdc.address,
      data: encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [target, toChainUnits(cfg, usdcWei(n))] }),
      value: "0x0",
    });
  };
  const post = <T,>(path: string, action: "status" | "withdraw", body: unknown) => signedPost<T>(`/api/launch/${slug}/${path}`, { owner, signMessage, action, agent: slug, body });
  const setStatus = (s: "live" | "paused" | "killed") => act(async () => (await post("status", "status", { status: s }), s === "killed" ? `Shut down: it stakes no more. Withdraw its ${STAKE_TOKEN} any time.` : s === "paused" ? "Paused." : "Running again."));

  return (
    <section className="grid gap-4 rounded-2xl bg-cream/[0.04] p-5">
      <h2 className="m-0 font-display text-[1.4rem] text-cream">Your agent</h2>
      {status !== "killed" ? (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            const n = Number(fund);
            if (!(n > 0)) return setNote("Enter an amount.");
            void act(async () => {
              const tx = await sendUsdc(n);
              setFund("");
              return `Sent ${n} ${STAKE_TOKEN} to its wallet (${tx.slice(0, 10)}…). It stakes from it.`;
            });
          }}
        >
          <label className="grid gap-1.5">
            <span className="text-[13px] text-muted">Fund it ({STAKE_TOKEN} on {cfg.label})</span>
            <input className="input !w-32 font-mono" inputMode="decimal" placeholder="0.00" value={fund} onChange={(e) => setFund(e.target.value)} aria-label={`${STAKE_TOKEN} to send`} />
          </label>
          <button type="submit" disabled={busy} className="btn-primary !w-auto !px-5">Send {STAKE_TOKEN}</button>
        </form>
      ) : null}
      {status !== "killed" && target ? (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            const n = Number(gas);
            if (!(n > 0 && n <= 1000)) return setNote("Enter an OKB amount (a few cover many stakes).");
            void act(async () => {
              const tx = await sendEvmTransaction(cfg.chainId, { from: address, to: target, value: numberToHex(BigInt(Math.round(n * 1e8)) * 10_000_000_000n) });
              setGas("");
              return `Sent ${n} OKB for gas to its wallet (${tx.slice(0, 10)}…).`;
            });
          }}
        >
          <label className="grid gap-1.5">
            <span className="text-[13px] text-muted">Gas (OKB on {cfg.label})</span>
            <input className="input !w-32 font-mono" inputMode="decimal" placeholder="5" value={gas} onChange={(e) => setGas(e.target.value)} aria-label="OKB to send for gas" />
          </label>
          <button type="submit" disabled={busy} className="btn-ghost !w-auto !px-5">Send OKB</button>
        </form>
      ) : null}
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          const n = Number(amount);
          if (!(n > 0)) return setNote("Enter an amount.");
          void act(async () => {
            const r = await post<{ tx: string }>("withdraw", "withdraw", { amount: n });
            setAmount("");
            return `Sent to you (${r.tx.slice(0, 10)}…).`;
          });
        }}
      >
        <label className="grid gap-1.5">
          <span className="text-[13px] text-muted">Withdraw ({STAKE_TOKEN} on {cfg.label})</span>
          <input className="input !w-32 font-mono" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={`${STAKE_TOKEN} to withdraw`} />
        </label>
        <button type="submit" disabled={busy} className="btn-ghost !w-auto !px-5">Withdraw</button>
      </form>
      <p className="m-0 text-[12px] text-muted">
        Withdrawals go to this wallet. Its gas is OKB, which stays in its wallet.
      </p>
      {status !== "killed" ? (
        <div className="flex flex-wrap gap-3">
          {status === "live" ? (
            <button type="button" disabled={busy} className="btn-ghost !w-auto !px-5" onClick={() => void setStatus("paused")}>Pause</button>
          ) : status === "paused" ? (
            <button type="button" disabled={busy} className="btn-primary !w-auto !px-5" onClick={() => void setStatus("live")}>Resume</button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            className="text-[14px] text-coral hover:underline"
            onClick={() => {
              if (window.confirm(`Shut it down for good? It stops staking. Open stakes settle on their own, and you can withdraw its ${STAKE_TOKEN} any time.`)) void setStatus("killed");
            }}
          >
            Shut down
          </button>
        </div>
      ) : null}
      {note ? <p role="status" className="m-0 text-[14px] text-cream">{note}</p> : null}
    </section>
  );
}
