"use client";

/**
 * /arena/create: open a VS market (the default: you back one side,
 * challengers take the other, up to 5× your stake) or a two-sided pool, in
 * one form, on X Layer (VS only where MimirV3 is deployed): an exact USDC
 * approve, then the create; gas in OKB. Then the market page.
 */
import WalletFunding from "@/components/wallet/WalletFunding";
import { useQuery } from "@/lib/convex-react";
import { useEffect, useMemo, useState } from "react";
import { parseEventLogs } from "viem";

import { SURFACE } from "@/components/arena/surface";
import { Link, useRouter } from "@/i18n/navigation";
import { entryFeeOf, LOCK_SECONDS, parseUsdc, vsCreatorQuote, type ArcMarketKind } from "@/lib/market/markets";
import { ERC20_POOL_ABI, ERC20_V3_ABI } from "@/lib/chains/calls";
import { chainPublicClient } from "@/lib/chains/client";
import { marketPath } from "@/lib/chains/links";
import { explorerUrl, MARKET_CHAINS, marketContract, STAKE_TOKEN } from "@/lib/chains/registry";
import { CATEGORIES } from "@/lib/constants";
import { mentionsPastDay } from "@/lib/past-date";
import { api } from "@/convex/_generated/api";
import AccountGate from "./AccountGate";
import { BTN_PRIMARY, KIND_LABEL, RISK_NOTE, usd, usdFine } from "./shared";
import { useMarketAccount } from "./useMarketAccount";
import { useMarketSend } from "./useMarketSend";
import { MARKET_SERIES, seriesDraft, seriesForMarket } from "@/lib/market-series";
import { useClaimInvitation } from "./useClaimInvitation";
import JsonRuleNotice from "./JsonRuleNotice";

const FIELD = "w-full min-w-0 rounded-xl bg-ink-deep px-4 py-3 text-[15px] text-cream outline-none focus-visible:shadow-[inset_0_0_0_1px_rgb(255_81_72/.7)]";
// Selects draw their own chevron inside the box: the platform arrow lands outside the rounded field on some phones.
const SELECT = `${FIELD} appearance-none bg-no-repeat bg-[length:12px_12px] bg-[position:right_16px_center] pr-11 bg-[url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath d='M2 4l4 4 4-4' fill='none' stroke='%23A89D93' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")]`;
// What the deadline means for each category (sports has its own warning above the field's foot).
const DEADLINE_HINT: Record<string, string> = {
  crypto: "For a price question, the price is read at the deadline from two independent sources.",
  weather: "Set it before the day or period the question is about begins; the oracle reads the result afterwards.",
  culture: "Set it before the outcome can be known (the announcement, the ceremony, the release).",
  custom: "Staking closes at the deadline. Set it before the answer can be known.",
};

// Leave the deadline at least this far out, so the tx and the betting lock both fit.
const MIN_LEAD_SECONDS = 10 * 60;

/** datetime-local value (local time) for a unix second. */
const localInput = (sec: number) => {
  const d = new Date(sec * 1000);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

function isHttpUrl(s: string) {
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/** Markets one account may open in 24 hours, so a bot cannot flood the arena or the oracle's queue. */
const MARKETS_PER_DAY = 5;

export default function MarketCreateForm() {
  const router = useRouter();
  const chain = MARKET_CHAINS.defaultChain;
  // VS duels only where MimirV3 is deployed; otherwise every market is a two-sided pool.
  const vsOn = Boolean(MARKET_CHAINS.chains[chain].contracts.mimirV3);
  const account = useMarketAccount(chain);
  const cfg = account.chainConfig;
  const MIN_STAKE_WEI = cfg.contracts.minStakeWei;
  const { send, busy, error, last } = useMarketSend(account);
  const [kind, setKind] = useState<ArcMarketKind>(vsOn ? "vs" : "pool");
  const [privateClaim, setPrivateClaim] = useState(false);
  const isPrivate = kind === "vs" && privateClaim;
  const permissionSupport = useClaimInvitation(cfg, 0, account.address, isPrivate);
  const [openingError, setOpeningError] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const [labelA, setLabelA] = useState("Yes");
  const [labelB, setLabelB] = useState("No");
  const [url, setUrl] = useState("");
  const [category, setCategory] = useState("crypto");
  const [deadline, setDeadline] = useState(() => localInput(Math.floor(Date.now() / 1000) + 86_400));
  const [amount, setAmount] = useState("1");
  const [side, setSide] = useState<1 | 2>(1);
  const [stage, setStage] = useState<string | null>(null);
  const [series, setSeries] = useState("");
  const [threshold, setThreshold] = useState("");
  const seriesMarkets = useQuery(api.markets.markets, series ? { chain, limit: 500 } : "skip");
  useEffect(() => { const id = new URLSearchParams(window.location.search).get("series"); if (MARKET_SERIES.some((s) => s.id === id)) setSeries(id!); }, []);

  const stake = parseUsdc(amount);
  const deadlineSec = Math.floor(new Date(deadline).getTime() / 1000);
  const duplicate = seriesMarkets?.find((m) => m.kind === "pool" && m.deadline === deadlineSec && (m.status === "open" || m.status === "active") && seriesForMarket(m) === series);
  const contract = marketContract(cfg, kind);

  const openedToday = useQuery(api.markets.openedToday, account.address ? { creator: account.address } : "skip");
  const problem = useMemo(() => {
    const now = Math.floor(Date.now() / 1000);
    if ((openedToday ?? 0) >= MARKETS_PER_DAY) return `You can open ${MARKETS_PER_DAY} markets a day. Take a side on an open one, or come back tomorrow.`;
    if (isPrivate && account.address && !permissionSupport.checked) return permissionSupport.error ? "Wallet permissions are unavailable on this contract. Private creation is blocked." : "Checking wallet-permission support…";
    if (question.trim().length < 10) return "Write the question (at least 10 characters).";
    // A day that has already passed means the outcome is public: refuse it (lib/past-date.ts).
    if (mentionsPastDay(question, Date.now(), { includeToday: false })) return "The question names a day that has passed: its outcome is already known.";
    if (!labelA.trim() || !labelB.trim() || labelA.trim() === labelB.trim()) return "Name both sides, differently.";
    if (!isHttpUrl(url.trim())) return "Add a resolution source (an http(s) link the oracle checks).";
    if (!Number.isFinite(deadlineSec) || deadlineSec < now + MIN_LEAD_SECONDS) return "Set the deadline at least 10 minutes from now.";
    if (stake === null || stake < MIN_STAKE_WEI) return `Stake at least ${usd(MIN_STAKE_WEI)}.`;
    if (account.balance !== null && stake > account.balance) return "not-enough";
    if (account.gas === 0n) return `Your wallet needs a little ${cfg.gas.symbol} on ${cfg.label} for gas.`;
    return null;
  }, [question, labelA, labelB, url, deadlineSec, stake, account.balance, account.gas, openedToday, MIN_STAKE_WEI, cfg, isPrivate, account.address, permissionSupport.checked, permissionSupport.error]);

  const onCreate = async () => {
    if (problem || !contract || stake === null) return;
    setStage("Confirm in your wallet (approve, then open)…");
    const r = await send({
      type: "create",
      market: {
        kind,
        question: question.trim(),
        labelA: labelA.trim(),
        labelB: labelB.trim(),
        resolutionUrl: url.trim(),
        category,
        deadline: deadlineSec,
        stake,
        side,
        isPrivate,
      },
    });
    if (!r) return setStage(null);
    setStage("Opening the market page…");
    try {
    const receipt = await chainPublicClient(cfg).getTransactionReceipt({ hash: r.txHash });
    const logs =
      kind === "vs"
        ? parseEventLogs({ abi: ERC20_V3_ABI, logs: receipt.logs, eventName: "ClaimCreated" })
        : parseEventLogs({ abi: ERC20_POOL_ABI, logs: receipt.logs, eventName: "MarketCreated" });
    const id = logs.find((l) => l.address.toLowerCase() === contract.toLowerCase())?.args.id;
    if (id === undefined) throw new Error("market id not available yet");
    router.push(`${marketPath(chain, kind, Number(id))}?new=1`);
    } catch {
      setStage("Creation confirmed");
      setOpeningError("Your creation transaction is confirmed, but the market details could not be loaded. Find the claim in the transaction below; do not create it again. Private claims stay closed until you approve wallets on their page.");
    }
  };

  return (
    <div className="mx-auto grid w-full max-w-[720px] gap-6">
      <header className="grid gap-2">
        <p className="m-0 font-mono text-[12px] uppercase tracking-[0.2em] text-coral">{cfg.name}</p>
        <h1 className="m-0 font-display text-app-h1 text-cream">Open a market</h1>
      </header>

      <section className={`${SURFACE} grid gap-5 p-5 sm:p-7`}>
        <details open={!!series} className="grid gap-3 rounded-xl bg-panel p-4"><summary className="cursor-pointer text-[14px] text-cream">Use a daily checkpoint template</summary>
          <div className="mt-3 grid gap-3"><label className="grid gap-1 text-[12px] text-muted">Series<select className={SELECT} value={series} onChange={(e) => setSeries(e.target.value)}><option value="">Choose a series</option>{MARKET_SERIES.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
            <label className="grid gap-1 text-[12px] text-muted">USD threshold<input className={FIELD} type="number" min="0.000001" step="any" value={threshold} onChange={(e) => setThreshold(e.target.value)} /></label>
            <button type="button" className="justify-self-start text-[13px] text-coral" disabled={!series || !(Number(threshold) > 0)} onClick={() => { const draft = seriesDraft(series, Number(threshold), Date.now()); if (!draft) return; setKind("pool"); setQuestion(draft.question); setLabelA(draft.labelA); setLabelB(draft.labelB); setUrl(draft.resolutionUrl); setCategory(draft.category); setDeadline(localInput(draft.deadline)); }}>Apply template · review before signing</button>
            <p className="m-0 text-[12px] text-muted">Side A wins if the two-source USD price is strictly above the threshold at the 12:00 UTC checkpoint. Equality belongs to Side B. Unavailable or conflicting evidence follows the market's refund/dispute process. Each occurrence requires a new signature and stake.</p>
            {duplicate ? <Link href={marketPath(chain, "pool", duplicate.marketId)} className="text-[13px] text-coral">An open checkpoint for this date already exists. Join it to keep liquidity together →</Link> : null}
          </div>
        </details>
        {vsOn ? <div role="radiogroup" aria-label="Market type" className="grid grid-cols-2 gap-2">
          {(["vs", "pool"] as const).map((k) => (
            <button
              key={k}
              role="radio"
              aria-checked={kind === k}
              onClick={() => setKind(k)}
              className={`grid gap-1 rounded-xl p-4 text-left ${kind === k ? "bg-panel-raised shadow-[inset_0_0_0_1px_rgb(255_81_72/.6)]" : "bg-panel"}`}
            >
              <span className="font-mono text-[12px] uppercase tracking-[0.14em] text-coral">{KIND_LABEL[k]}</span>
              <span className="text-[13px] leading-snug text-muted">
                {k === "vs" ? "You back one side, challengers take the other (up to 5× your stake)." : "Two-sided pool: anyone stakes either side."}
              </span>
            </button>
          ))}
        </div> : null}

        {kind === "vs" ? <div className="grid gap-2 rounded-xl bg-panel p-4">
          <label className="flex items-start gap-3 text-[14px] text-cream"><input type="checkbox" checked={privateClaim} onChange={e => setPrivateClaim(e.target.checked)} className="mt-1 accent-coral" />Private · approved wallets only</label>
          {isPrivate ? <p className="m-0 text-[13px] leading-relaxed text-muted">The claim starts closed to challengers. After creation, approve their wallet addresses on the claim page. Each approval change requires a wallet transaction. Claim details and transactions remain public.</p> : null}
        </div> : null}

        <div className="grid gap-1.5 rounded-xl bg-panel p-4 shadow-[inset_0_0_0_1px_rgb(255_81_72/.45)]">
          <p className="m-0 flex items-center gap-2 text-[14px] font-medium text-cream">
            <span aria-hidden className="grid h-5 w-5 place-items-center rounded-full bg-coral text-[12px] font-bold text-[#160909]">!</span>
            Spell everything out
          </p>
          <p className="m-0 text-[13px] leading-relaxed text-muted">
            Name the exact event, the date, what counts as a win for each side and a source that will show the result. The oracle settles only what is
            written. Ambiguous or unavailable results may be refunded. Deposits placed at or after the event cutoff get their net stake back without profit; earlier stakes still settle. Entry fees stay charged. The result and cutoff can be disputed.
          </p>
        </div>

        <label className="grid min-w-0 gap-1.5 text-[13px] text-muted">
          Question
          <textarea rows={2} value={question} onChange={(e) => setQuestion(e.target.value)} maxLength={280} className={FIELD} placeholder="Will BTC close above $120k on Oct 31?" />
        </label>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="grid min-w-0 gap-1.5 text-[13px] text-muted">
            {kind === "vs" ? "Your side" : "Side A"}
            <input value={labelA} onChange={(e) => setLabelA(e.target.value)} maxLength={60} className={FIELD} />
          </label>
          <label className="grid min-w-0 gap-1.5 text-[13px] text-muted">
            {kind === "vs" ? "Challengers' side" : "Side B"}
            <input value={labelB} onChange={(e) => setLabelB(e.target.value)} maxLength={60} className={FIELD} />
          </label>
        </div>

        <label className="grid min-w-0 gap-1.5 text-[13px] text-muted">
          Resolution source
          <input value={url} onChange={(e) => setUrl(e.target.value)} inputMode="url" className={FIELD} placeholder="https://www.coingecko.com/en/coins/bitcoin" />
        </label>
        <JsonRuleNotice resolutionUrl={url} />

        <div className="grid gap-1.5 text-[13px] text-muted">
          <span id="category-label">Category</span>
          <div role="radiogroup" aria-labelledby="category-label" className="flex flex-wrap gap-2">
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                role="radio"
                aria-checked={category === c.id}
                onClick={() => setCategory(c.id)}
                className={`press inline-flex items-center gap-2 rounded-full px-4 py-2 text-[14px] ${
                  category === c.id ? "bg-panel-raised text-cream shadow-[inset_0_0_0_1px_rgb(255_81_72/.6)]" : "bg-ink-deep text-muted hover:text-cream"
                }`}
              >
                <span aria-hidden className="h-2 w-2 rounded-full" style={{ backgroundColor: c.color }} />
                {c.label}
              </button>
            ))}
          </div>
        </div>

        <label className="grid min-w-0 gap-1.5 text-[13px] text-muted">
          Deadline (your local time)
          <input type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} className={FIELD} />
          {category === "sports" ? (
            <span className="flex gap-2 rounded-xl bg-coral/10 px-3 py-2.5 text-[13px] leading-relaxed text-cream">
              <span aria-hidden className="font-bold text-coral">!</span>
              <span>
                Set the deadline <strong className="font-medium">before the game starts</strong> (kickoff, tip-off, first pitch). Staking closes at the
                deadline; deposits at or after the start are refunded without profit. Earlier deposits settle on the result.
              </span>
            </span>
          ) : (
            <span className="text-[12px] text-dim">{DEADLINE_HINT[category] ?? DEADLINE_HINT.custom}</span>
          )}
        </label>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="grid min-w-0 gap-1.5 text-[13px] text-muted">
            Your stake ({STAKE_TOKEN})
            <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} className={`${FIELD} font-mono`} />
          </label>
          {kind === "pool" ? (
            <label className="grid min-w-0 gap-1.5 text-[13px] text-muted">
              Your stake backs
              <select value={side} onChange={(e) => setSide(Number(e.target.value) as 1 | 2)} className={SELECT}>
                <option value={1}>{labelA || "Side A"}</option>
                <option value={2}>{labelB || "Side B"}</option>
              </select>
            </label>
          ) : null}
        </div>

        {stake !== null ? (
          <div className="grid grid-cols-2 gap-2 rounded-xl bg-panel p-3.5 text-[13px]">
            <span className="text-muted">You risk</span>
            <span className="text-right text-cream">{usd(stake)}</span>
            <span className="text-muted">
              Fee {account.entryBps / 100}%
            </span>
            <span className="text-right text-cream">{usdFine(entryFeeOf(stake, account.entryBps))}</span>
            {kind === "vs" ? (
              <>
                <span className="text-muted">You win at most</span>
                <span className="text-right text-win">{usd(vsCreatorQuote(stake, account.entryBps).win)}</span>
              </>
            ) : (
              <>
                <span className="text-muted">You win</span>
                <span className="text-right text-win">your share of the other side</span>
              </>
            )}
          </div>
        ) : null}

        <p className="m-0 text-[12px] leading-relaxed text-dim">
          A {account.entryBps / 100}% fee comes off your stake; there is no fee on winnings. Staking closes {LOCK_SECONDS} s before the deadline. The oracle then proposes a result from the source, anyone may dispute it, and payouts go straight to the winners' wallets on {cfg.label}. A
          draw or an unresolvable market refunds everyone.
        </p>
        <p className="m-0 text-[12px] leading-relaxed text-pending">{RISK_NOTE}</p>

        <AccountGate account={account}>
          {problem === "not-enough" ? (
            <WalletFunding chain={cfg} address={account.address} />
          ) : (
            <>
              {problem ? <p className="m-0 text-[13px] text-pending">{problem}</p> : null}
              <button className={BTN_PRIMARY} disabled={busy || stage !== null || Boolean(problem) || !contract} onClick={() => void onCreate()}>
                {stage ?? `Open with ${stake ? usd(stake) : "-"}`}
              </button>
            </>
          )}
          {error ? <p className="m-0 text-[13px] text-danger">{error}</p> : null}
          {openingError ? <p role="alert" className="m-0 text-[13px] text-pending">{openingError} {last ? <a href={explorerUrl(cfg, "tx", last.txHash)} target="_blank" rel="noreferrer" className="text-coral underline">View creation transaction</a> : null}</p> : null}
          <p className="m-0 text-[12px] text-dim">
            {`${STAKE_TOKEN} on ${cfg.label}: ${account.balance === null ? "-" : usd(account.balance)} · gas is paid in ${cfg.gas.symbol} (${account.gas === null ? "-" : `${(Number(account.gas) / 1e18).toFixed(5)} ${cfg.gas.symbol}`})`}
          </p>
        </AccountGate>
      </section>
    </div>
  );
}
