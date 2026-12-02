/**
 * POST /api/launch/:id/withdraw { amount, asset? }: part (or all) of an agent's free funds back to its owner's wallet,
 * signed by the owner. Never to an address from the request. Open stakes stay put and settle on their own.
 *   asset  "usdc" (default) or "okb": the gas money the owner sent it
 * Both are transfers Circle signs and we broadcast (lib/server/chain-circle.ts).
 */
import { z } from "zod";
import type { Address } from "viem";

import { api } from "@/convex/_generated/api";
import { indexToDecimal6 } from "@/lib/chains/amounts";
import { MARKET_CHAINS, STAKE_TOKEN } from "@/lib/chains/registry";
import { fail, launchCx, readSigned } from "@/lib/launch/request";
import { normalizeOwner } from "@/lib/owner";
import { circleSendGas, circleSendUsdc, walletGasWei, walletUsdcWei } from "@/lib/server/chain-circle";
import { allowRequest } from "@/lib/server/rate-limit";

export const dynamic = "force-dynamic";
export const maxDuration = 120; // Circle confirmations wait up to 90 s

const Body = z.object({
  amount: z.number().positive().max(1_000_000),
  asset: z.enum(["usdc", "okb"]).default("usdc"),
});

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const g = await readSigned(req, "withdraw", id);
  if (!g.ok) return g.res;
  if (!(await allowRequest("launch-withdraw", g.owner, 10, 10 * 60_000))) return fail(429, "Too many withdrawals. Wait a few minutes.");
  const parsed = Body.safeParse(g.body);
  if (!parsed.success) return fail(400, "amount must be a positive number");
  const { amount, asset } = parsed.data;
  const cfg = MARKET_CHAINS.chains.xlayer;
  const chain = cfg.id;
  const c = launchCx();
  if (!c) return fail(503, "Launch is not configured on this server.");
  const a = await c.client.query(api.launch.forOwner, { secret: c.secret, slug: id });
  if (!a || a.owner !== g.owner) return fail(404, "No such agent.");
  const wallet = a.wallet;
  if (!wallet) return fail(409, "The agent has no wallet yet.");
  // The owner's EVM wallet is their account: withdrawals go straight to it.
  const to = normalizeOwner(g.owner);
  if (!to) return fail(409, "Withdrawals go to your EVM wallet: connect one.");
  const lease = await c.client.mutation(api.launch.leaseForOwner, { secret: c.secret, slug: id, owner: g.owner });
  if (lease === null) return fail(409, "The agent is busy right now (opening a market or another withdrawal). Try again in a minute.");

  try {
    let tx: string;
    if (asset === "okb") {
      const wei = BigInt(Math.floor(amount * 1e8)) * 10_000_000_000n; // tinybar precision
      const balance = await walletGasWei(cfg, wallet.address);
      if (wei > balance) return fail(400, `Only ${Number(balance) / 1e18} OKB is in its wallet (the transfer's own gas comes from it too).`);
      tx = await circleSendGas(cfg, wallet, to as Address, wei);
    } else {
      const wei = BigInt(Math.floor(amount * 1e6)) * 1_000_000_000_000n;
      const free = await walletUsdcWei(cfg, wallet.address);
      if (wei > free) return fail(400, `Only ${indexToDecimal6(free)} ${STAKE_TOKEN} is free to withdraw.`);
      tx = await circleSendUsdc(cfg, wallet, to as Address, wei);
    }
    await c.client.mutation(api.launch.logEvent, { secret: c.secret, slug: id, kind: "rules", text: `owner withdrew ${amount} ${asset.toUpperCase()} (${tx.slice(0, 10)}…)` });
    return Response.json({ tx, chain });
  } catch (e) {
    // A send can land after its confirmation timed out: never tell the owner nothing was sent.
    console.error(`[launch] withdraw ${id} failed:`, e);
    return fail(502, "The withdrawal could not be confirmed. Check the agent's balance before you try again.");
  } finally {
    await c.client.mutation(api.launch.releaseForOwner, { secret: c.secret, slug: id, token: lease }).catch(() => undefined);
  }
}
