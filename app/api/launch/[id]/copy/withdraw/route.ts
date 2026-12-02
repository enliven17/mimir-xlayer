/**
 * POST /api/launch/:id/copy/withdraw { amount }: part (or all) of a copy wallet's free USDC back to the follower's own
 * wallet, signed by the follower: a USDC transfer Circle signs and we broadcast (lib/server/chain-circle.ts). Copied
 * stakes stay put and settle on their own; the OKB stays for its copies' gas.
 */
import { z } from "zod";

import { api } from "@/convex/_generated/api";
import { indexToDecimal6 } from "@/lib/chains/amounts";
import { MARKET_CHAINS, STAKE_TOKEN } from "@/lib/chains/registry";
import { copyKeyFor } from "@/lib/launch/copy-key";
import { fail, launchCx, readSigned } from "@/lib/launch/request";
import { normalizeOwner } from "@/lib/owner";
import { circleSendUsdc, walletUsdcWei } from "@/lib/server/chain-circle";
import { allowRequest } from "@/lib/server/rate-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 120; // receipts wait up to 90 s

const Body = z.object({ amount: z.number().positive().max(1_000_000) });

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const g = await readSigned(req, "copy-withdraw", id);
  if (!g.ok) return g.res;
  if (!(await allowRequest("launch-copy-withdraw", g.owner, 10, 10 * 60_000))) return fail(429, "Too many withdrawals. Wait a few minutes.");
  const parsed = Body.safeParse(g.body);
  if (!parsed.success) return fail(400, `amount must be a positive number of ${STAKE_TOKEN}`);
  const c = launchCx();
  if (!c) return fail(503, "Launch is not configured on this server.");
  const s = await c.client.query(api.launchCopy.forFollower, { secret: c.secret, agent: copyKeyFor(id), follower: g.owner });
  if (!s?.wallet) return fail(404, "You have no copy wallet for this agent.");
  // The follower's EVM wallet is their account: withdrawals go straight to it.
  const to = normalizeOwner(g.owner);
  if (!to) return fail(409, "Withdrawals go to your EVM wallet: connect one.");
  const cfg = MARKET_CHAINS.chains.xlayer;
  try {
    const wei = BigInt(Math.floor(parsed.data.amount * 1e6)) * 1_000_000_000_000n;
    const free = await walletUsdcWei(cfg, s.wallet.address);
    if (wei > free) return fail(400, `Only ${indexToDecimal6(free)} ${STAKE_TOKEN} is free to withdraw.`);
    return Response.json({ tx: await circleSendUsdc(cfg, s.wallet, to as `0x${string}`, wei), chain: cfg.id });
  } catch (e) {
    // A send can land after its confirmation timed out: never tell the follower nothing was sent.
    console.error(`[launch] copy withdraw ${id} failed:`, e);
    return fail(502, "The withdrawal could not be confirmed. Check the copy wallet's balance before you try again.");
  }
}
