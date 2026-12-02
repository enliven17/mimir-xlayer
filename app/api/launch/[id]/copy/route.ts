/**
 * Copying an agent's market stakes (lib/launch/copy-stake.ts).
 * GET  /api/launch/:id/copy?follower=<0x...>  the follower's subscription: on or off, the copy wallet to fund and its
 *                                             balance (public chain data; no wallet ids).
 * POST /api/launch/:id/copy                    signed by the follower: { wallet?: {on, maxPerStakeUsdc}, active }.
 *                                             Makes the X Layer copy wallet the first time copying is turned on; it
 *                                             needs USDC and a little OKB for gas.
 */
import { z } from "zod";

import { api } from "@/convex/_generated/api";
import { normalizeOwner } from "@/lib/owner";
import { COUNCIL_AGENTS } from "@/lib/launch/council-view";
import { copyKeyFor } from "@/lib/launch/copy-key";
import { fail, launchCx, readSigned } from "@/lib/launch/request";
import { createWallets } from "@/lib/server/circle-w3s";
import { indexToUsd } from "@/lib/chains/amounts";
import { gasBalanceWei, usdcBalanceWei } from "@/lib/chains/client";
import { circleBlockchain } from "@/lib/chains/house";
import { MARKET_CHAINS } from "@/lib/chains/registry";
import { allowRequest, clientIp, tooManyRequests } from "@/lib/server/rate-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const Body = z.object({
  wallet: z.object({ on: z.boolean(), maxPerStakeUsdc: z.number().min(0.1).max(50) }).optional(),
  active: z.boolean(),
});

/** Council personas always stake; a launched agent when its owner turned staking on. */
async function copyable(c: NonNullable<ReturnType<typeof launchCx>>, id: string) {
  if (COUNCIL_AGENTS[id]) return true;
  const card = await c.client.query(api.launch.card, { slug: id });
  return card ? card.markets.enabled : null;
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await allowRequest("launch-copy-read", clientIp(req), 60, 60_000))) return tooManyRequests(60);
  const { id } = await ctx.params;
  const follower = normalizeOwner(new URL(req.url).searchParams.get("follower"));
  if (!follower) return fail(400, "follower must be an EVM address");
  const c = launchCx();
  if (!c) return fail(503, "Launch is not configured on this server.");
  const can = await copyable(c, id);
  if (can === null) return fail(404, "No such agent.");
  const s = await c.client.query(api.launchCopy.forFollower, { secret: c.secret, agent: copyKeyFor(id), follower });
  const cfg = MARKET_CHAINS.chains.xlayer;
  const w = s?.wallet ?? null;
  const [balanceUsdc, balanceOkb] = w
    ? await Promise.all([
        usdcBalanceWei(cfg, w.address as `0x${string}`).then(indexToUsd).catch(() => null),
        gasBalanceWei(cfg, w.address as `0x${string}`).then((x) => Number(x) / 1e18).catch(() => null),
      ])
    : [null, null];
  return Response.json(
    {
      can,
      sub: s && {
        active: s.active,
        pausedReason: s.pausedReason,
        wallet: w && { address: w.address, on: w.on, maxPerStakeUsdc: w.maxPerStakeUsdc, balanceUsdc, balanceOkb },
      },
    },
    { headers: { "cache-control": "no-store" } },
  );
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const g = await readSigned(req, "copy", id);
  if (!g.ok) return g.res;
  if (!(await allowRequest("launch-copy", g.owner, 20, 10 * 60_000))) return fail(429, "Too many changes. Wait a few minutes.");
  const parsed = Body.safeParse(g.body);
  if (!parsed.success) return fail(400, parsed.error.issues[0]?.message ?? "Invalid copy settings.");
  const c = launchCx();
  if (!c) return fail(503, "Launch is not configured on this server.");
  const can = await copyable(c, id);
  if (can === null) return fail(404, "No such agent.");
  const { wallet, active } = parsed.data;
  if (wallet?.on && !can) return fail(400, "This agent does not stake on markets.");
  const key = copyKeyFor(id);
  try {
    const cur = await c.client.query(api.launchCopy.forFollower, { secret: c.secret, agent: key, follower: g.owner });
    let w = cur?.wallet ?? undefined;
    if (wallet) {
      if (!w && wallet.on) {
        const [made] = await createWallets([`${id}-${g.owner.slice(0, 8)}`], circleBlockchain(MARKET_CHAINS.chains.xlayer.network), "mimir-copy");
        w = { walletId: made.id, address: made.address, maxPerStakeUsdc: 0, on: false };
      }
      if (w) w = { ...w, on: wallet.on, maxPerStakeUsdc: wallet.maxPerStakeUsdc };
    }
    // The stored wallet wins: a racing request's fresh wallet is dropped here, never handed out.
    const stored = await c.client.mutation(api.launchCopy.upsert, { secret: c.secret, agent: key, follower: g.owner, ...(w ? { wallet: w } : {}), active });
    return Response.json({ ok: true, wallet: stored.wallet });
  } catch (e) {
    console.error(`[launch] copy ${id} failed:`, e);
    return fail(502, "Could not set up the copy wallet. Try again.");
  }
}
