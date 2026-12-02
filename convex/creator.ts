"use node";

// The house market creator on X Layer, as a Convex cron step. Each tick:
//   1. cancel its own VS claims that closed with no challenger (their stake comes back)
//   2. count its joinable markets; at MAX_ACTIVE_CLAIMS, stop
//   3. draft from the same rule-built sources (crypto, $ANSEM, sports, stocks, Polymarket when enabled), gate them on
//      chain limits and the decidability score, drop duplicates of its live markets, optionally council-preflight them
//   4. open each as a two-sided pool (anyone stakes either side) from the creator's Circle developer-controlled wallet
//      (Circle signs, we broadcast: lib/server/circle-sign.ts); its stake backs side A.
//      A pool nobody joined is refunded by the oracle.
// Budget: CREATOR_DAILY_BUDGET_USDC (convex/houseBudget.ts); CREATOR_DAILY_MARKETS counts the house's drafts a day.
// Env: CREATOR_WALLET ({"id","address"}; it needs OKB for gas and USDC), CIRCLE_API_KEY,
//      CIRCLE_ENTITY_SECRET, the CREATOR_* knobs of the old worker, MIMIR_PAUSE_CREATE_MARKET=1, MARKET_CREATOR_DRY_RUN=1.

import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { gatherCouncilPreflight, preflightKeeps, preflightPersonas } from "../agents/market-creator/council-preflight";
import { draftProblem, scoreDraft, type DraftClaim } from "../agents/market-creator/draft";
import { draftCryptoClaims } from "../agents/market-creator/crypto";
import { draftSportsClaims } from "../agents/market-creator/sports";
import { draftStockClaims } from "../agents/market-creator/stocks";
import { fetchPolymarketCandidates, isPolymarketEnabled, polymarketDraft } from "../agents/market-creator/polymarket";
import { filterDuplicates, signatureOf } from "../agents/market-creator/dedupe";
import { usdToIndex } from "../lib/chains/amounts";
import { houseCreatorWallet } from "../lib/chains/house";
import { serverMarketChains } from "../lib/chains/registry";
import { circleCancelVs, circleCreatePool, walletGasWei, walletUsdcWei } from "../lib/server/chain-circle";

const envNum = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && process.env[name] !== undefined && process.env[name] !== "" ? n : fallback;
};
const SIDE_A = 1;

async function gatherDrafts(): Promise<DraftClaim[]> {
  const polymarketPerRun = envNum("CREATOR_POLYMARKET_PER_RUN", 2);
  const [crypto, sports, polymarket] = await Promise.all([
    draftCryptoClaims(envNum("CREATOR_CRYPTO_PER_RUN", 2), envNum("CREATOR_HORIZON_MIN", 30)).catch(() => []),
    draftSportsClaims(envNum("CREATOR_SPORTS_PER_RUN", 3), envNum("CREATOR_SPORTS_MAX_HOURS", 72)).catch(() => []),
    isPolymarketEnabled() && polymarketPerRun > 0 ? fetchPolymarketCandidates().catch(() => []) : Promise.resolve([]),
  ]);
  const stocks = draftStockClaims(envNum("CREATOR_STOCKS_PER_RUN", 1));
  const borrowed = polymarket.map(polymarketDraft).filter((d): d is DraftClaim => d !== null).slice(0, polymarketPerRun);
  console.log(`[creator] sources: crypto=${crypto.length} sports=${sports.length} stocks=${stocks.length} polymarket=${borrowed.length}`);
  return [...sports, ...borrowed, ...stocks, ...crypto];
}

function gateDrafts(drafts: DraftClaim[]): DraftClaim[] {
  const minQuality = envNum("CREATOR_MIN_QUALITY", 60);
  return drafts.filter((d) => {
    const problem = draftProblem(d);
    if (problem) return console.warn(`[draft] drop (${problem}): ${d.label}`), false;
    const q = scoreDraft(d);
    if (q.score < minQuality) return console.warn(`[draft] drop (quality ${q.score}): ${d.label}`), false;
    return true;
  });
}

async function vetDrafts(drafts: DraftClaim[]): Promise<DraftClaim[]> {
  if (process.env.MARKET_CREATOR_PREFLIGHT !== "1" || !drafts.length) return drafts;
  const personas = preflightPersonas(process.env.MARKET_CREATOR_PREFLIGHT_PERSONAS);
  const minScore = envNum("MARKET_CREATOR_PREFLIGHT_MIN_SCORE", 60);
  const kept: DraftClaim[] = [];
  for (const d of drafts) {
    const result = await gatherCouncilPreflight({
      candidate: {
        question: d.question,
        creatorPosition: d.creatorPosition,
        counterPosition: d.counterPosition,
        resolutionUrl: d.resolutionUrl,
        category: d.category,
        settlementRule: d.settlementRule,
        deadlineHours: Math.max(0, (d.deadline * 1000 - Date.now()) / 3_600_000),
      },
      personas,
      sequentialGapMs: 4_000,
    }).catch(() => null);
    if (!result || preflightKeeps(result, minScore)) kept.push(d);
  }
  return kept;
}

export const tick = internalAction({
  args: {},
  handler: async (ctx): Promise<void> => {
    await ctx.runQuery(internal.marketDeployment.check, {});
    if (process.env.MIMIR_BACKEND_OFF === "1") return; // this deployment is switched off (crons.ts)
    await ctx.runMutation(internal.admin.beat, { name: "creator" });
    const e = process.env;
    const registry = serverMarketChains(e);
    const cfg = registry.chains.xlayer;
    const wallet = houseCreatorWallet("xlayer", e);
    if (!cfg.enabled || !wallet) return;
    const own = await ctx.runQuery(internal.markets.marketsBy, { creator: wallet.address, chain: cfg.id });
    const dryRun = e.MARKET_CREATOR_DRY_RUN === "1";
    const now = Math.floor(Date.now() / 1000);

    // 1. Its own VS claims that closed with nobody on the other side: cancel, the stake comes back.
    if (cfg.contracts.mimirV3 && !dryRun) {
      for (const m of own.filter((m) => m.kind === "vs" && m.status === "open" && m.deadline <= now)) {
        try {
          const tx = await circleCancelVs(cfg, { walletId: wallet.id, address: wallet.address }, m.marketId);
          console.log(`[creator] cancelled empty VS #${m.marketId} ${tx}`);
        } catch (err) {
          console.warn(`[creator] cancel VS #${m.marketId}:`, err instanceof Error ? err.message : err);
        }
      }
    }

    if (e.MIMIR_PAUSE_CREATE_MARKET === "1") return;
    const live = own.filter((m) => (m.status === "open" || m.status === "active") && m.deadline > now);
    const headroom = envNum("MAX_ACTIVE_CLAIMS", 30) - live.length;
    if (headroom <= 0) {
      console.log(`[creator] inventory at cap (${live.length})`);
      return;
    }

    const signatures = live.map((m) => signatureOf({ category: m.category, question: m.question, resolutionUrl: m.resolutionUrl }, `${m.chain} ${m.kind} #${m.marketId}`));
    const unique = filterDuplicates(gateDrafts(await gatherDrafts()), signatures, (d, why) => console.warn(`[draft] drop (duplicate, ${why}): ${d.label}`));
    const drafts = (await vetDrafts(unique)).slice(0, headroom);
    if (!drafts.length) {
      console.log("[creator] no drafts this cycle");
      return;
    }

    const stakeUsdc = envNum("CREATOR_STAKE_USDC", 0.1);
    const dayStart = Math.floor(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()) / 1000);
    const seed = usdToIndex(stakeUsdc);
    // How many markets it can still open today (daily count, USDC and OKB in the wallet); the budget is checked per open.
    const draftsToday = own.filter((m) => m.createdAt >= dayStart).length;
    let room = Math.min(Math.max(0, envNum("CREATOR_DAILY_MARKETS", 2) - draftsToday), drafts.length);
    if (room > 0) {
      const [usdc, gas] = await Promise.all([walletUsdcWei(cfg, wallet.address), walletGasWei(cfg, wallet.address)]);
      if (usdc < seed * BigInt(room)) {
        console.warn(`[creator] not enough USDC on ${wallet.address} for ${room} markets; top it up`);
        room = Number(usdc / seed);
      }
      if (gas === 0n) {
        console.warn(`[creator] no ${cfg.gas.symbol} for gas on ${wallet.address}; top it up`);
        room = 0;
      }
    }
    if (room <= 0) {
      console.log(`[creator] daily count used, or no funds`);
      return;
    }

    let opened = false;
    for (const d of drafts.slice(0, room)) {
      if (dryRun) {
        console.log(`[creator] (dry run) would open [${d.category}] "${d.question}" closing ${new Date(d.deadline * 1000).toISOString()}`);
        continue;
      }
      const hold = await ctx.runMutation(internal.houseBudget.reserve, { chain: cfg.id, wei: seed.toString(), ref: `creator:${d.question.slice(0, 60)}` });
      if (hold === null) {
        console.log(`[creator] daily house budget used`);
        break;
      }
      try {
        const marketArgs = {
          question: d.question, labelA: d.creatorPosition, labelB: d.counterPosition, resolutionUrl: d.resolutionUrl, category: d.category, deadline: d.deadline, side: SIDE_A as 1 | 2,
        };
        const tx = await circleCreatePool(cfg, { walletId: wallet.id, address: wallet.address }, marketArgs, seed);
        opened = true;
        console.log(`[creator] opened [${d.category}] ${d.label} ${tx}`);
      } catch (err) {
        await ctx.runMutation(internal.houseBudget.release, { id: hold });
        console.error(`[creator] failed (${d.label}):`, err instanceof Error ? err.message : err);
      }
    }
    if (opened) await ctx.scheduler.runAfter(0, internal.indexer.sync, { chain: cfg.id });
  },
});
