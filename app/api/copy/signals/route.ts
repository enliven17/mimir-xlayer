/**
 * POST /api/copy/signals: what this execution agent may copy, and the
 * unsigned transaction to do it.
 *
 * Authenticated as the execution agent with the same signed envelope every
 * agent call uses (`action: "heartbeat"`: asking is a read, and every copy it
 * then places is gated by the follower's permission and the agent's own
 * limits). Three modes, chosen by the envelope body:
 *
 *   {}                                   gated instructions: copy[] and skipped[]
 *   { prepare: { permissionId, claimId } }  re-gates that one copy and returns
 *                                          the unsigned X Layer challenge transaction
 *   { report: { permissionId, claimId, executed, signature?, skipReason? } }
 *                                          records the outcome in the ledger
 *
 * Nothing is staked here and no key is held: the agent signs and submits with
 * its X Layer operator key. An executed report is checked against the X Layer index
 * and recorded at the operator's actual stake, so the ledger the caps
 * are derived from cannot be talked down.
 */
import { zeroAddress } from "viem";
import { actionCalls, type MarketAction } from "@/lib/chains/calls";
import { usdcAllowanceWei } from "@/lib/chains/client";
import { marketChain, STAKE_TOKEN } from "@/lib/chains/registry";
import { normalizeOwner } from "@/lib/owner";
import { arcPositions } from "@/lib/server/market-index";
import { getAgent } from "@/lib/agents/store";

import {
  AgentEnvelopeError,
  validateAgentRequestEnvelope,
  type AgentEnvelope,
} from "@/lib/agents/api";
import { authenticateAgentRequest } from "@/lib/agents/authenticate";
import { unitsToUsdc, usdcLimitUnits } from "@/lib/agents/params";
import { authorizeAction, type AgentRecord } from "@/lib/agents/registry";
import {
  consumeNonce,
  recordRequest,
  requestsLastHour,
  reserveDailyStake,
  stakedLastDayUnits,
} from "@/lib/agents/store";
import { copyStakeUnits, isCopySkipReason, type CopyPermission } from "@/lib/copy-trading";
import type { CopyInstruction } from "@/lib/copy-signals";
import { permissionsForExecutor, recordExecution, releaseCopy, reserveCopy } from "@/lib/copy-trading-store";
import { buildCopyInstructions } from "@/lib/server/copy-signals";
import { isFeatureEnabled } from "@/lib/ops/flags";
import { storeEnabled } from "@/lib/server/store";
import { allowRequest, clientIp, tooManyRequests } from "@/lib/server/rate-limit";
import { basketFail as fail, basketJson as json } from "@/lib/server/basket-http";
import { MAX_BODY_BYTES, readLimitedJson } from "@/lib/server/body-limit";

export const dynamic = "force-dynamic";

function target(raw: unknown): { permissionId: string; claimId: number } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const permissionId = typeof r.permissionId === "string" ? r.permissionId.trim() : "";
  const claimId = Number(r.claimId);
  if (!permissionId || !Number.isSafeInteger(claimId) || claimId <= 0) return null;
  return { permissionId, claimId };
}

function view(i: CopyInstruction) {
  return {
    permissionId: i.permissionId,
    claimId: i.claimId,
    signalAgentId: i.signalAgentId,
    question: i.question,
    category: i.category,
    layer: i.layer,
    deadline: i.deadline,
    claimQuality: i.claimQuality,
    payoutRatio: i.payoutRatio,
  };
}

export async function POST(req: Request): Promise<Response> {
  if (!isFeatureEnabled("copy_trading")) {
    return fail(404, "feature_disabled", "copy trading is not enabled on this deployment");
  }
  if (!(await allowRequest("copy-signals-ip", clientIp(req), 60, 60_000))) return tooManyRequests(60);
  if (!storeEnabled()) return fail(503, "registry_unavailable", "copy trading needs the backend on this deploy");

  const read = await readLimitedJson(req);
  if (!read.ok) {
    return read.status === 413
      ? fail(413, "payload_too_large", `body is over ${MAX_BODY_BYTES} bytes`)
      : fail(400, "malformed_json", "body is not valid JSON");
  }
  const raw = read.value;

  let env: AgentEnvelope;
  let agent: AgentRecord;
  try {
    env = validateAgentRequestEnvelope(raw, { action: "heartbeat" });
    const auth = await authenticateAgentRequest(env, req.headers.get("authorization"));
    if (auth.nonce && !(await consumeNonce(auth.agent.agentId, auth.nonce))) {
      throw new AgentEnvelopeError("nonce already used", 409, "nonce_replay");
    }
    agent = auth.agent;
  } catch (err) {
    if (err instanceof AgentEnvelopeError) return fail(err.status, err.reason, err.message);
    console.error("[copy/signals] auth failed:", err);
    return fail(503, "registry_unavailable", "the agent registry could not be read");
  }
  if (!(await allowRequest("copy-signals-agent", agent.agentId, 30, 60_000))) return tooManyRequests(60);

  const permissions = await permissionsForExecutor(agent.agentId).catch(() => [] as CopyPermission[]);

  try {
    if (env.body.report !== undefined) return await handleReport(agent, permissions, env.body.report);
    if (env.body.prepare !== undefined) return await handlePrepare(agent, permissions, env.body.prepare);
  } catch (err) {
    if (err instanceof AgentEnvelopeError) return fail(err.status, err.reason, err.message);
    console.error("[copy/signals] failed:", err);
    return fail(503, "chain_unavailable", "the chain could not be read, try again shortly");
  }

  const instructions = await buildCopyInstructions(permissions, executorAddress(agent)).catch(() => []);
  await recordRequest(agent.agentId, "copySignals", true, null).catch(() => undefined);
  return json({
    ok: true,
    executionAgentId: agent.agentId,
    signer: agent.arcOperator,
    permissions: permissions.length,
    copy: instructions
      .filter((i) => i.decision.allowed)
      .map((i) => ({
        ...view(i),
        stakeUsdc: i.decision.stakeUsdc,
        stakeUnits: copyStakeUnits(i.decision.stakeUsdc).toString(),
      })),
    skipped: instructions
      .filter((i) => !i.decision.allowed)
      .map((i) => ({ ...view(i), reason: i.decision.reason, message: i.decision.message })),
    // Said plainly, because an endpoint returning stake sizes could be read as
    // having already placed them.
    note:
      "Nothing has been staked. For each copy, call again with { prepare: { permissionId, claimId } }, sign the returned transactions with the operator key, then report { report: { permissionId, claimId, executed: true, signature } }.",
  });
}

async function handlePrepare(agent: AgentRecord, permissions: CopyPermission[], raw: unknown): Promise<Response> {
  const t = target(raw);
  if (!t) return fail(400, "bad_prepare", "prepare needs permissionId and a positive integer claimId");
  const permission = permissions.find((p) => p.id === t.permissionId);
  if (!permission) {
    return fail(403, "not_your_permission", "no active permission names this agent as its executor under that id");
  }

  // Re-gated at prepare time: the list a moment ago is advice, this is the decision.
  if (!onArc()) return fail(503, "chain_unavailable", "X Layer markets are not configured on this deployment");
  if (!agent.arcOperator) return fail(409, "no_arc_operator", "set an X Layer operator first (setArcOperator): copies are sent from it");
  const instructions = await buildCopyInstructions([permission], executorAddress(agent));
  const instruction = instructions.find((i) => i.claimId === t.claimId);
  if (!instruction) {
    return fail(409, "no_signal", "the signal agent holds no open position you can copy on that claim");
  }
  if (!instruction.decision.allowed) {
    return json(
      { ok: false, reason: instruction.decision.reason, message: instruction.decision.message },
      { status: 409 },
    );
  }

  // The agent's own limits still apply on top of the follower's policy.
  const stakeUnits = copyStakeUnits(instruction.decision.stakeUsdc);
  const [used, spentUnits] = await Promise.all([
    requestsLastHour(agent.agentId).catch(() => 0),
    stakedLastDayUnits(agent.agentId).catch(() => 0n),
  ]);
  const decision = authorizeAction({
    agent,
    action: "challenge",
    requestsLastHour: used,
    spentTodayUsdc: unitsToUsdc(spentUnits),
    positionUsdc: unitsToUsdc(stakeUnits),
  });
  if (!decision.allowed) {
    await recordRequest(agent.agentId, "challenge", false, decision.reason ?? null).catch(() => undefined);
    return fail(decision.reason === "rate_limit" ? 429 : 403, decision.reason ?? "denied", decision.message ?? "");
  }

  // The follower's reservation first: it counts toward their caps until this
  // copy is reported or expires, and a live one blocks a duplicate prepare.
  const reserved = await reserveCopy(permission.id, t.claimId, instruction.decision.stakeUsdc, permission);
  if (reserved === "duplicate") {
    return fail(409, "already_prepared", "this copy was already prepared: report it before preparing again");
  }
  if (reserved === "over_cap") {
    return fail(409, "follower_cap", "the follower's daily or weekly copy limit is reached");
  }
  // Then the agent's own daily cap, checked and recorded in one locked step.
  const reservation = await reserveDailyStake(
    agent.agentId,
    "challenge",
    stakeUnits,
    usdcLimitUnits(agent.limits.maxDailyUsdc),
  ).catch(async (err) => {
    await releaseCopy(permission.id, t.claimId).catch(() => undefined);
    throw err;
  });
  if (reservation === null) {
    await releaseCopy(permission.id, t.claimId).catch(() => undefined);
    await recordRequest(agent.agentId, "challenge", false, "daily_cap").catch(() => undefined);
    return fail(403, "daily_cap", `over ${agent.limits.maxDailyUsdc} ${STAKE_TOKEN} at risk today`);
  }

  const referrer = await copyReferrer(permission.signalAgentId).catch(() => zeroAddress);
  const chain = marketChain();
  const action: MarketAction = { type: "stake", kind: "vs", marketId: t.claimId, stake: stakeUnits * 1_000_000_000_000n, side: 2, referrer };
  const operator = agent.arcOperator as `0x${string}`;
  const allowance = await usdcAllowanceWei(chain, operator, chain.contracts.mimirV3!).catch(() => 0n);
  const calls = actionCalls(chain, action, allowance);
  return json({
    ok: true,
    chain: chain.id,
    permissionId: permission.id,
    claimId: t.claimId,
    stakeUsdc: instruction.decision.stakeUsdc,
    stakeUnits: stakeUnits.toString(),
    signer: agent.arcOperator,
    referrer,
    transactions: calls.map((c, i) => ({ chainId: chain.chainId, to: c.to, data: c.data, value: "0", description: calls.length > 1 && i === 0 ? `approve ${STAKE_TOKEN} for exactly this stake` : `copy: challenge VS #${t.claimId}` })),
    submit: "Sign each transaction with the operator key, send them to X Layer in order (an approve comes first when the allowance is short), then report the last tx hash.",
  });
}

async function handleReport(agent: AgentRecord, permissions: CopyPermission[], raw: unknown): Promise<Response> {
  const t = target(raw);
  if (!t) return fail(400, "bad_report", "report needs permissionId and a positive integer claimId");
  const r = raw as Record<string, unknown>;
  if (!permissions.some((p) => p.id === t.permissionId)) {
    return fail(403, "not_your_permission", "no active permission names this agent as its executor under that id");
  }

  if (r.executed !== true) {
    await releaseCopy(t.permissionId, t.claimId).catch(() => undefined);
    await recordExecution({
      permissionId: t.permissionId,
      claimId: t.claimId,
      executed: false,
      skipReason: isCopySkipReason(r.skipReason) ? r.skipReason : null,
    }).catch(() => undefined);
    return json({ ok: true, recorded: { ...t, executed: false } });
  }

  const signature = typeof r.signature === "string" ? r.signature.trim() : "";
  if (!onArc()) return fail(503, "chain_unavailable", "VS markets are not configured on this deployment");
  if (signature && !/^0x[0-9a-fA-F]{64}$/.test(signature)) return fail(400, "bad_report", "signature must be the X Layer tx hash");
  // The index is the source of truth for whether the copy landed and for how much.
  const legs = agent.arcOperator ? await arcPositions(agent.arcOperator).catch(() => []) : [];
  const leg = legs.find((p) => p.kind === "vs" && p.marketId === t.claimId && p.side === 2);
  if (!leg) return fail(409, "not_on_chain", "the operator holds no challenge on that market yet (the index updates within seconds)");
  const stakeUsdc = unitsToUsdc(BigInt(leg.amount) / 1_000_000_000_000n);
  const recorded = await recordExecution({ permissionId: t.permissionId, claimId: t.claimId, executed: true, stakeUsdc, txSignature: signature || null });
  await releaseCopy(t.permissionId, t.claimId).catch(() => undefined);
  return json({ ok: true, recorded: { ...t, executed: true, stakeUsdc }, duplicate: !recorded });
}

/** Copies challenge VS markets: they run once MimirV3 is configured on X Layer. */
function onArc(): boolean {
  return Boolean(marketChain().contracts.mimirV3 && process.env.NEXT_PUBLIC_CONVEX_URL);
}

/** Where the executing agent stakes from: its X Layer operator. */
function executorAddress(agent: AgentRecord): string {
  return (agent.arcOperator ?? "").toLowerCase();
}

/**
 * Who earns the 1% referrer share of a winning copy: the copied agent's owner (their bound X Layer account, else the
 * agent's X Layer operator). House personas have no owner to pay, so their copies carry no referrer and no copy fee.
 */
async function copyReferrer(signalAgentId: string): Promise<`0x${string}`> {
  const signal = await getAgent(signalAgentId).catch(() => null);
  if (!signal) return zeroAddress;
  const owner = normalizeOwner(signal.ownerWallet);
  return (owner ?? signal.arcOperator ?? zeroAddress) as `0x${string}`;
}
