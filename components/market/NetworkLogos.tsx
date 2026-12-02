import type { MarketChainId } from "@/lib/chains/registry";

/** X Layer's mark, white for the dark theme: the one market network. */
export function NetworkLogos({ className = "h-6" }: { className?: string }) {
  return (
    <span className={`inline-flex items-center ${className}`}>
      {/* eslint-disable-next-line @next/next/no-img-element -- tiny static SVG, no optimisation to gain */}
      <img src="/networks/xlayer.svg" alt="X Layer" className="h-full w-auto" />
    </span>
  );
}

const CHAIN_ICON: Record<MarketChainId, string> = { xlayer: "/networks/xlayer-icon.svg" };
const CHAIN_LABEL: Record<MarketChainId, string> = { xlayer: "X Layer" };

/** A market's network: the chain's icon and name, small, for cards, feeds, the market page and positions. */
export function ChainBadge({ chain, className = "", withLabel = true }: { chain: MarketChainId; className?: string; withLabel?: boolean }) {
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full bg-panel-raised px-2 py-0.5 text-[11px] text-muted ${className}`} title={`On ${CHAIN_LABEL[chain]}`}>
      {/* eslint-disable-next-line @next/next/no-img-element -- tiny static SVG */}
      <img src={CHAIN_ICON[chain]} alt={withLabel ? "" : CHAIN_LABEL[chain]} className="h-3 w-3" />
      {withLabel ? CHAIN_LABEL[chain] : null}
    </span>
  );
}
