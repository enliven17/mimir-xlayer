/**
 * Market URLs. /arena/xlayer/<kind>/<id> is the market page. Pure.
 */
import { explorerUrl, marketChain, type MarketChainId } from "./registry";

/** OKLink for the market chain (the public registry). */
export const marketExplorerUrl = (kind: "tx" | "address", id: string) => explorerUrl(marketChain(), kind, id);

export const marketPath = (chain: MarketChainId | null | undefined, kind: "vs" | "pool", id: number | string) => `/arena/${chain ?? "xlayer"}/${kind}/${id}`;

/** "pool-3" for share links and cards (every market is on X Layer). */
export const marketRef = (_chain: MarketChainId | null | undefined, kind: "vs" | "pool", id: number) => `${kind}-${id}`;
