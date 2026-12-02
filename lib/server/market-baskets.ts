import "server-only";

/**
 * Baskets and copy trading on X Layer: the pure functions of
 * lib/baskets.ts and lib/copy-signals.ts, fed from the Convex index. Each claim keeps its chain; a copy follows it. Members resolve to the addresses that stake on X Layer: a
 * persona's Circle wallet, an agent's X Layer operator. Addresses are lowercase.
 */
import type { IndexedClaim } from "@/lib/baskets";
import { store } from "./store";
import { arcChallengedBy, arcCouncilWallets, arcMarketList } from "./market-index";

// MimirV3 numbering: 0 open, 1 active, 2 resolved, 3 cancelled, 4 proposed, 5 disputed.
const STATUS_OF: Record<number, string> = { 0: "open", 1: "active", 2: "resolved", 3: "cancelled", 4: "proposed", 5: "disputed" };
const STATE_OF: Record<string, number> = { open: 0, active: 1, resolved: 2, cancelled: 3, proposed: 4, disputed: 5 };
const units = (wei: string) => (BigInt(wei) / 1_000_000_000_000n).toString();

export async function resolveArcAgentWallets(agentIds: string[]): Promise<Map<string, string>> {
  const wanted = new Set(agentIds);
  const map = new Map<string, string>();
  for (const [slug, address] of await arcCouncilWallets().catch(() => new Map<string, string>())) {
    if (wanted.has(slug)) map.set(slug, address);
  }
  const missing = agentIds.filter((id) => !map.has(id));
  if (missing.length) {
    const rows = await store().getMany<{ agent_id: string; arc_operator: string | null; status: string }>("agent_registry", missing).catch(() => []);
    for (const r of rows) if (r.status !== "revoked" && r.arc_operator) map.set(r.agent_id, r.arc_operator.toLowerCase());
  }
  return map;
}

export async function arcClaimsChallengedBy(wallets: string[], states: number[], limit: number): Promise<IndexedClaim[]> {
  if (!wallets.length) return [];
  const markets = await arcChallengedBy(wallets, states.map((s) => STATUS_OF[s]).filter(Boolean), limit);
  return markets.map((m) => ({
    id: m.marketId,
    chain: m.chain,
    creator: m.creator,
    state: STATE_OF[m.status] ?? 0,
    winner_side: m.winner,
    creator_stake: units(m.stakeA),
    total_challenger_stake: units(m.stakeB),
    deadline: m.deadline,
    resolved_at: m.status === "resolved" ? m.deadline : 0,
    max_challengers: 100,
    delegated: false,
    // No fee on winnings on X Layer (entry fees are already out of the stakes); copies add theirs at payout.
    platform_fee_bps: 0,
    agent_fee_bps: 0,
    challengers: m.positions.filter((p) => p.side === 2).map((p) => ({ addr: p.user, stake: units(p.amount) })),
    question: m.question,
    category: m.category,
    creator_position: m.labelA,
    counter_position: m.labelB,
    resolution_url: m.resolutionUrl,
    created_at: m.createdAt,
  }));
}

/** State and winner of VS markets by id, from the index (copy trading's realized loss and open exposure). */
export async function arcClaimStates(ids: number[]): Promise<Map<number, { state: number; winnerSide: number }>> {
  if (!ids.length) return new Map();
  const wanted = new Set(ids);
  const markets = await arcMarketList("vs", "xlayer");
  return new Map(
    markets.filter((m) => wanted.has(m.marketId)).map((m) => [m.marketId, { state: STATE_OF[m.status] ?? 0, winnerSide: m.winner }] as const),
  );
}
