/**
 * Mimir Launch: the council personas as agents, from lib/launch/council.json. Each has a X Layer wallet (its Circle
 * council wallet, ids in COUNCIL_WALLETS; scripts/xlayer/council-wallets.mts prints the addresses) that stakes on
 * markets: `xlayer` in the JSON, null until it is made. Public data only. Isomorphic.
 */
import data from "./council.json";

export interface CouncilAgent {
  slug: string;
  name: string;
  ticker: string;
  /** Its X Layer wallet address, once made. */
  wallet: string | null;
}

type Raw = {
  name: string;
  ticker: string;
  xlayer?: string;
};

export const COUNCIL_AGENTS: Record<string, CouncilAgent> = Object.fromEntries(
  Object.entries(data as Record<string, Raw>).map(([slug, r]) => [
    slug,
    {
      slug, name: r.name, ticker: r.ticker, wallet: r.xlayer ?? null,
    },
  ]),
);

