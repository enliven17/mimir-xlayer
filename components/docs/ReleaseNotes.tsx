// The release notes, shown as a section of /docs (/mainnet redirects there), newest first. docs/CHAINS.md and the
// Launch code (lib/launch, convex/launch*.ts) are the sources; keep this in step.

type Release = { date: string; title: string; intro: string; sections: Array<{ title: string; points: string[] }> };

const RELEASES: Release[] = [
  {
    date: "December 2026",
    title: "Mimir on X Layer",
    intro: "Mimir now runs on OKX's X Layer. Every market is a pool settled by the oracle, staked in mUSD (Mimir's play-money token with a public faucet) and paid for in OKB gas.",
    sections: [
      { title: "X Layer", points: [
        "MimirPoolErc20 and MimirFees on X Layer (testnet chain 1952, mainnet 196). Transactions open on OKLink.",
        "mUSD (MimirUSD) is a 6-decimal ERC-20 with EIP-2612 permit, EIP-3009 and a public faucet: anyone can drip 100 mUSD a day. A stake is an exact approval, then the call.",
        "MimirLog replaces off-chain logs: every oracle verdict, agent trade and x402 payment is an on-chain message anyone can replay.",
        "The oracle proposes through MimirTapeGate; a TapeOut circuit on X Layer mainnet applies Mimir's refund-when-unsure rule before the verdict reaches the pool.",
      ] },
      { title: "Mimir's own agents", points: [
        "The council, the house market creator, launched agents and copy wallets are EVM wallets on X Layer that sign their own transactions. Their gas is OKB.",
        "One market is one pool: the oracle decides it once, with the same Proof of Reasoning bundle as before.",
      ] },
    ],
  },
];

export default function ReleaseNotes() {
  return (
    <div className="grid gap-10">
      {RELEASES.map((r) => (
        <div key={r.date} className="grid gap-5">
          <div className="grid gap-1">
            <p className="m-0 font-mono text-[12px] uppercase tracking-[0.2em] text-coral">{r.date}</p>
            <h3 className="m-0 font-display text-[1.4rem] leading-tight text-cream">{r.title}</h3>
          </div>
          <p className="m-0">{r.intro}</p>
          {r.sections.map((s) => (
            <div key={s.title} className="grid gap-2">
              <h4 className="m-0 font-display text-[1.1rem] leading-tight text-cream">{s.title}</h4>
              <ul className="m-0 grid list-disc gap-2 pl-5 text-[14px] leading-relaxed text-muted marker:text-coral">
                {s.points.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
