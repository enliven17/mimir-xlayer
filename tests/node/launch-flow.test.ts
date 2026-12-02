import assert from "node:assert/strict";
import { test } from "node:test";
import { getFunctionName } from "convex/server";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { create, CreateBody } from "../../lib/launch/flow";
import { openKey } from "../../lib/launch/byok";
import { isFreshLaunchSig, launchMessage } from "../../lib/launch/auth";
import { verifyWalletSignature } from "../../lib/agents/signature";

process.env.LAUNCH_BYOK_SECRET = "x".repeat(40);
const OWNER = "0x00000000000000000000000000000000000a11ce";
const STRANGER = "0x00000000000000000000000000000000000bad00";

/** A Convex client that answers the launch functions from one in-memory agent. */
function fakeCx() {
  const calls: Array<[string, Record<string, unknown>]> = [];
  let agent: Record<string, any> | null = null;
  const handlers: Record<string, (a: any) => unknown> = {
    "launch:create": (a) => {
      const { secret: _s, ...rest } = a;
      agent = { ...rest, status: "live" };
      return { ok: true, slug: a.slug };
    },
    "launch:forOwner": () => agent && { owner: agent.owner, name: agent.name, ticker: agent.ticker, avatarSeed: agent.avatarSeed, status: agent.status, uid: agent.uid, wallet: agent.wallet },
  };
  const run = async (f: any, a: any) => {
    const name = getFunctionName(f);
    calls.push([name, a]);
    return handlers[name](a);
  };
  return { cx: { client: { mutation: run, query: run } as any, secret: "s".repeat(20) }, calls, agent: () => agent };
}

const body = (over: Record<string, unknown> = {}) => CreateBody.parse({
  name: "Njord", ticker: "NJORD", thesis: "Back the favourite.",
  brain: { kind: "mimir" }, markets: { enabled: true }, ...over,
});
const wallets = { xlayer: async () => ({ id: "c1", address: "0x00000000000000000000000000000000000000ab" }) };

test("create: a wallet that cannot be made never stores an unusable agent", async () => {
  const f = fakeCx();
  const r = await create(f.cx, { wallets: { xlayer: async () => { throw new Error("Circle unavailable"); } }, checkKey: async () => "ok" }, OWNER, body());
  assert.equal(r.ok, false);
  assert.deepEqual(f.calls, []);
});

test("create: free and live at once, with its X Layer wallet; no funding step", async () => {
  const f = fakeCx();
  const r = await create(f.cx, { wallets, checkKey: async () => "ok" as const }, OWNER, body());
  assert.ok(r.ok);
  assert.deepEqual(r, { ok: true, id: "njord", wallet: "0x00000000000000000000000000000000000000ab" });
  const a = f.agent()!;
  assert.equal(a.status, "live");
  assert.deepEqual([a.wallet.address, a.brain.kind, a.markets.enabled], ["0x00000000000000000000000000000000000000ab", "mimir", true]);
  assert.equal(a.markets.rules.minEdge, 0.08);
  assert.deepEqual(f.calls.map(([n]) => n), ["launch:create"], "one write, nothing to fund or verify");
  for (const k of ["fundLamports", "trading", "solana", "launch", "allocation", "venue"]) assert.ok(!(k in a), k);
});

test("create: a BYOK key is checked, then sealed to the agent's uid; a dead key makes no wallet", async () => {
  let made = 0;
  const w = { xlayer: async () => (made++, { id: "w", address: "0xa" }) };
  const byok = { brain: { kind: "byok", provider: "openai", apiKey: "sk-test-1234567890abcdef" } }; // gitleaks:allow -- deterministic test fixture
  const bad = await create(fakeCx().cx, { wallets: w, checkKey: async () => "bad-key" as const }, OWNER, body(byok));
  assert.equal(bad.ok, false);
  assert.equal(made, 0);
  const f = fakeCx();
  assert.ok((await create(f.cx, { wallets: w, checkKey: async () => "ok" as const }, OWNER, body(byok))).ok);
  const a = f.agent()!;
  assert.equal(a.brain.last4, "cdef");
  assert.ok(!JSON.stringify(a).includes("sk-test"));
  assert.equal(openKey(a.uid, a.brain), "sk-test-1234567890abcdef");
});

test("body: nothing turned on is refused; old token and funding fields are ignored", () => {
  assert.equal(CreateBody.safeParse({ ...body(), markets: { enabled: false } }).success, false);
  const parsed = CreateBody.parse({ ...body(), seedSol: 1, chain: "solana", trading: { enabled: true } });
  assert.ok(!("seedSol" in parsed) && !("chain" in parsed) && !("trading" in parsed));
});

test("create: a council persona's ticker is refused before anything is made", async () => {
  let made = 0;
  const r = await create(fakeCx().cx, { wallets: { xlayer: async () => (made++, { id: "w", address: "0xa" }) }, checkKey: async () => "ok" as const }, OWNER, body({ ticker: "SOCRATES" }));
  assert.equal(r.ok, false);
  assert.equal(made, 0);
});

test("auth: the signed message binds action, agent and body; stale signatures are refused", async () => {
  const acct = privateKeyToAccount(generatePrivateKey());
  const m = { action: "status" as const, owner: acct.address, agent: "njord", bodySha256: "ab", signedAt: Date.now() };
  const signature = await acct.signMessage({ message: launchMessage(m) });
  assert.ok(await verifyWalletSignature({ address: acct.address, message: launchMessage(m), signature }));
  assert.ok(!(await verifyWalletSignature({ address: acct.address, message: launchMessage({ ...m, agent: "odin" }), signature })));
  assert.ok(!(await verifyWalletSignature({ address: acct.address, message: launchMessage({ ...m, action: "withdraw" }), signature })));
  assert.ok(!isFreshLaunchSig(Date.now() - 6 * 60_000));
});
