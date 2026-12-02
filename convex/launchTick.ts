"use node";

// Mimir Launch, the market side of an agent's tick on X Layer: pick the open pools its rules allow, let its brain
// (Mimir AI or the owner's key) give P(side A), stake the best edge at a fraction of Kelly from its own Circle wallet.
// At most one stake per agent per tick. Circle signs approve + stake and we broadcast them (lib/server/circle-sign.ts);
// gas is OKB, which the owner or Mimir sends it (no gas station). No OKB = no stake.
// The budget (markets.budgetUsdc) counts what is out.
// Env: LAUNCH_AGENTS=1 to run, LAUNCH_DRY_RUN=1 to decide without staking, plus the Circle and LLM keys the council uses.
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { indexToUsd, usdToIndex } from "../lib/chains/amounts";
import { serverMarketChains } from "../lib/chains/registry";
import { LOCK_SECONDS } from "../lib/market/markets";
import { byokRouter, type SealedKey } from "../lib/launch/byok";
import { platformRouter } from "../lib/launch/llm";
import { judgeMarkets, marketCandidates, pickStake, type MarketRules, type MarketView } from "../lib/launch/markets";
import { circleStake, walletGasWei, walletUsdcWei } from "../lib/server/chain-circle";
import { copyArcStake } from "../lib/launch/copy-fanout";
import { launchCopyKey } from "../lib/launch/copy-key";
import { createConsoleLogger } from "../lib/launch/log";

const copyLog = createConsoleLogger({ level: process.env.LOG_LEVEL, base: { svc: "launch-copy" } });

const EVERY_MS = 10 * 60_000;
const AGENTS_PER_TICK = 10;
const usdc = (wei: string | bigint) => Number(BigInt(wei)) / 1e18;

export const tick = internalAction({
  args: {},
  handler: async (ctx) => {
    await ctx.runQuery(internal.marketDeployment.check, {});
    const e = process.env;
    if (e.MIMIR_BACKEND_OFF === "1" || e.LAUNCH_AGENTS !== "1") return;
    const cfg = serverMarketChains(e).chains.xlayer;
    if (!cfg.enabled) return;
    const agents = await ctx.runMutation(internal.launch.claimMarketAgents, { now: Date.now(), everyMs: EVERY_MS, max: AGENTS_PER_TICK });
    if (!agents.length) return;
    const nowS = Math.floor(Date.now() / 1000);
    const markets: MarketView[] = (await ctx.runQuery(internal.markets.openMarkets, { closesAfter: nowS + LOCK_SECONDS, chain: cfg.id })).map((m) => ({
      chain: cfg.id, kind: m.kind, marketId: m.marketId, question: m.question, labelA: m.labelA, labelB: m.labelB, category: m.category,
      deadline: m.deadline, lockAt: m.lockAt ?? 0, usdcA: usdc(m.stakeA), usdcB: usdc(m.stakeB), status: "open",
    }));
    let staked = false;

    for (const a of agents) {
      const say = (kind: string, text: string, pause?: boolean) => ctx.runMutation(internal.launch.note, { agent: a.id, kind, text, pause });
      const rules = a.markets.rules as MarketRules;
      const wallet = a.wallet;
      if (!wallet) continue;
      try {
        const candidates = marketCandidates(markets, rules, new Set(a.held), nowS);
        if (!candidates.length) continue;
        const [usdcWei, gasWei] = await Promise.all([walletUsdcWei(cfg, wallet.address), walletGasWei(cfg, wallet.address)]);
        if (gasWei === 0n) continue; // no OKB for gas yet
        const budget = Math.min(a.markets.budgetUsdc - a.openUsdc, indexToUsd(usdcWei));
        if (budget < 0.1) continue;
        // Mimir's keys never stand in for an owner's key. A key the provider refuses (401/403) pauses the agent; any
        // other failure (rate limit, timeout) is just no stake this tick.
        let keyError: string | null = null;
        const brain = a.brain.kind === "byok" ? byokRouter(a.uid, a.brain as SealedKey) : platformRouter;
        const router: typeof brain = {
          completeJson: (o, parse) => brain.completeJson(o, parse).catch((err: unknown) => {
            keyError = err instanceof Error ? err.message : String(err);
            throw err;
          }),
        };
        const judged = await judgeMarkets(router, a.thesis, candidates, nowS);
        if (!judged.size) {
          const refused = a.brain.kind === "byok" && keyError !== null && / (401|403)/.test(keyError);
          if (refused) await say("error", "your API key was refused: agent paused. Check the key, then resume.", true);
          continue;
        }
        const pick = pickStake(judged, candidates, rules, budget, indexToUsd(cfg.contracts.minStakeWei));
        if (!pick) {
          await say("hold", `read ${judged.size} market${judged.size > 1 ? "s" : ""}, no edge worth a stake`);
          continue;
        }
        const label = pick.side === 1 ? pick.market.labelA : pick.market.labelB;
        const amount = pick.stakeUsdc.toFixed(2);
        const why = `${Math.round(pick.p * 100)}% vs pool ${Math.round((pick.p - pick.edge) * 100)}%: ${pick.why}`.slice(0, 200);
        if (e.LAUNCH_DRY_RUN === "1") {
          await say("hold", `[dry run] would stake ${amount} USDC on "${label}" in #${pick.market.marketId}. ${why}`);
          continue;
        }
        const tx = await circleStake(cfg, wallet, { kind: "pool", marketId: pick.market.marketId, side: pick.side, wei: usdToIndex(Number(amount)) });
        staked = true;
        await ctx.runMutation(internal.launch.recordStake, {
          agent: a.id, chain: cfg.id, kind: pick.market.kind, marketId: pick.market.marketId, side: pick.side, usdc: Number(amount), p: pick.p, edge: pick.edge, why: pick.why, tx,
          text: `staked ${amount} USDC on "${label}" (${pick.market.question.slice(0, 80)}). ${why}`,
        });
        // Counted at once so the next agent sees the moved pool.
        pick.market[pick.side === 1 ? "usdcA" : "usdcB"] += Number(amount);
        // Followers copying its stakes do the same from their own copy wallets.
        await copyArcStake(ctx, copyLog, launchCopyKey(a.slug), pick.market, pick.side, tx);
      } catch (err) {
        const msg = (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 200);
        console.warn(`[launch] ${a.id}: ${msg}`);
        await say("error", `market step failed: ${msg}`).catch(() => undefined);
      }
    }
    if (staked) await ctx.scheduler.runAfter(0, internal.indexer.sync, { chain: cfg.id });
  },
});
