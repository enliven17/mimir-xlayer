import { MARKET_CHAINS } from "@/lib/chains/registry";

/**
 * The Arena runs when X Layer's pool contract is configured (lib/chains/registry.ts) and markets can be read: from Convex,
 * or straight from the chain when the backend is off (NEXT_PUBLIC_CONVEX_OFF=1, lib/convex-react.ts).
 */
export const arenaEnabled = Boolean(MARKET_CHAINS.enabled.length && (process.env.NEXT_PUBLIC_CONVEX_URL || process.env.NEXT_PUBLIC_CONVEX_OFF === "1"));
