import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// The markets on X Layer (lib/chains/registry.ts) as indexed from MimirPool (kind "pool") and, where deployed, MimirV3
// (kind "vs") by convex/indexer.ts. Every market row carries its `chain`
// ("xlayer"), and (chain, kind, marketId) is the key; reads treat a missing chain as "xlayer".
// Amounts are 18-dp index-unit strings (lib/chains/amounts.ts: X Layer's 6-dp USDC is scaled by 1e12 on the way in;
// 18 dp overflows int64 past ~9.2 USDC); the *Usd floats are for sorting and display.
const kind = v.union(v.literal("vs"), v.literal("pool"));
export const vChain = v.literal("xlayer");
/** Optional in the validator; every row the indexer writes sets it. */
const chain = v.optional(vChain);
export const status = v.union(
  v.literal("open"),
  v.literal("active"),
  v.literal("proposed"),
  v.literal("disputed"),
  v.literal("resolved"),
  v.literal("cancelled"),
);

export default defineSchema({
  marketDeployments: defineTable({
    chain: vChain, chainId: v.number(), network: v.string(), v3: v.string(), pool: v.string(),
    fees: v.string(), usdc: v.string(), fromBlock: v.string(), boundAt: v.number(),
  }).index("by_chain", ["chain"]),
  markets: defineTable({
    chain,
    kind,
    marketId: v.number(),
    creator: v.string(),
    question: v.string(),
    /** VS: the creator's position / the counter position. Pool: side A / side B. */
    labelA: v.string(),
    labelB: v.string(),
    resolutionUrl: v.string(),
    category: v.string(),
    deadline: v.number(),
    createdAt: v.number(),
    status,
    /** VS: 1 creator, 2 challengers. Pool: 1 A, 2 B. Both: 3 draw, 4 unresolvable, 0 none yet. */
    winner: v.number(),
    summary: v.string(),
    stakeA: v.string(),
    stakeB: v.string(),
    volumeUsd: v.number(),
    participants: v.number(),
    isPrivate: v.boolean(),
    /** Unix seconds the proposed result can be disputed until; 0 = no proposal yet. */
    disputableUntil: v.number(),
    /** Unix seconds refundExpired opens (7 days after the latest deadline, proposal or dispute). */
    refundAt: v.number(),
    /** Early close (setLockAt, LockSet): no new stakes from this unix second; 0 or absent = the usual lock. */
    lockAt: v.optional(v.number()),
    /** Strict settlement eligibility boundary (0 includes all deposits). Historical totals stay unchanged. */
    settlementCutoff: v.optional(v.number()),
    eligibleA: v.optional(v.string()),
    eligibleB: v.optional(v.string()),
    /** Disputed by the owner's veto (ResolutionDisputed with a zero disputer), not a participant's bond. */
    vetoed: v.optional(v.boolean()),
    updatedBlock: v.number(),
  })
    .index("by_market", ["chain", "kind", "marketId"])
    .index("by_deadline", ["deadline"])
    .index("by_creator", ["creator"])
    // The oracle and the views read by state, oldest deadline first, instead of scanning every market.
    .index("by_status_deadline", ["status", "deadline"]),

  positions: defineTable({
    chain,
    kind,
    marketId: v.number(),
    /** Lowercase EVM address (the user's wallet). */
    user: v.string(),
    side: v.number(),
    amount: v.string(),
    amountUsd: v.number(),
    /** Pool: the payout was collected (a Claimed event). VS pays at settlement, so it stays unset. */
    claimed: v.optional(v.boolean()),
    /** Worker observed zero claimable on a resolved pool at this chain block; newer snapshots recheck it. */
    zeroPayoutBlock: v.optional(v.number()),
    payoutRetryAfter: v.optional(v.number()),
  })
    .index("by_market", ["chain", "kind", "marketId"])
    .index("by_user", ["user"])
    .index("by_position", ["chain", "kind", "marketId", "user", "side"]),

  marketEvents: defineTable({
    chain,
    kind,
    marketId: v.number(),
    name: v.string(),
    user: v.optional(v.string()),
    amount: v.optional(v.string()),
    txHash: v.string(),
    logIndex: v.number(),
    block: v.number(),
    /** Block time, unix seconds. */
    at: v.optional(v.number()),
    /** The side the event names: a stake's side, a proposed or final outcome. */
    side: v.optional(v.number()),
  })
    .index("by_log", ["txHash", "logIndex"])
    .index("by_market", ["chain", "kind", "marketId"])
    .index("by_market_name_at", ["chain", "kind", "marketId", "name", "at"])
    .index("by_user", ["user"])
    .index("by_name", ["name"]),

  /** The oracle's verdicts: the audit bundle whose sha256 went on chain as evidenceHash. */
  verdicts: defineTable({
    chain,
    kind,
    marketId: v.number(),
    side: v.number(),
    /** The decided outcome before a per-market override (late stakes); absent on an uncontested refund. */
    decided: v.optional(v.number()),
    /** The decision's own summary when `summary` is an override's. */
    decidedSummary: v.optional(v.string()),
    confidence: v.number(),
    summary: v.string(),
    evidenceHash: v.string(),
    bundle: v.string(),
    txHash: v.string(),
    /** Where the verdict was also posted to MimirLog on X Layer (lib/xlayer/log.ts); absent when the log is off. */
    audit: v.optional(v.object({ log: v.string(), topic: v.string(), sequence: v.number(), tx: v.string() })),
  }).index("by_market", ["chain", "kind", "marketId"]),

  /**
   * The News Trader's decisions (convex/trader.ts): what it read, what it estimated, what it did. Skips are kept too:
   * a considered no is part of the record. Each decision is also on MimirLog's agent topic.
   */
  traderDecisions: defineTable({
    chain,
    kind,
    marketId: v.number(),
    question: v.string(),
    at: v.number(),
    /** skip | stake (sent) | propose (waiting for approval) | approved (sent after approval) | rejected | failed */
    action: v.string(),
    probabilityA: v.optional(v.number()),
    confidence: v.optional(v.number()),
    impliedA: v.optional(v.number()),
    edge: v.optional(v.number()),
    side: v.optional(v.number()),
    stakeUsd: v.optional(v.number()),
    expectedProfitUsd: v.optional(v.number()),
    reason: v.string(),
    rationale: v.optional(v.string()),
    headlines: v.array(v.object({ title: v.string(), source: v.string(), url: v.string(), publishedAt: v.number(), driver: v.boolean() })),
    model: v.optional(v.string()),
    /** The council signal it bought over x402 before deciding, and that payment's X Layer transaction. */
    council: v.optional(v.object({ probabilityA: v.number(), voices: v.number(), paymentTx: v.optional(v.string()) })),
    txHash: v.optional(v.string()),
    audit: v.optional(v.object({ log: v.string(), topic: v.string(), sequence: v.number(), tx: v.string() })),
  })
    .index("by_market", ["chain", "kind", "marketId", "at"])
    .index("by_at", ["at"])
    .index("by_action", ["action", "at"]),

  /**
   * The house creator's daily spend (convex/houseBudget.ts): each market the house opens reserves its seed here before
   * it is sent; a failed send releases it.
   */
  houseSpend: defineTable({ day: v.string(), chain: vChain, wei: v.string(), ref: v.string(), at: v.number() }).index("by_day", ["day"]),

  /** Oracle backoff: a market whose decision was deferred (or failed) is not retried before `notBefore` (ms). */
  oracleTries: defineTable({
    chain,
    kind,
    marketId: v.number(),
    notBefore: v.number(),
    attempts: v.number(),
    lastError: v.optional(v.string()),
  }).index("by_market", ["chain", "kind", "marketId"]),

  /** Council persona decisions on markets (convex/council.ts); `until` (ms) is when the persona may look again. */
  councilDecisions: defineTable({
    slug: v.string(),
    chain,
    kind,
    marketId: v.number(),
    outcome: v.union(v.literal("staked"), v.literal("abstained"), v.literal("retry"), v.literal("failed")),
    rationale: v.string(),
    confidence: v.optional(v.number()),
    lean: v.optional(v.number()),
    amount: v.optional(v.string()),
    txHash: v.optional(v.string()),
    until: v.number(),
    at: v.number(),
  })
    .index("by_persona_market", ["slug", "chain", "kind", "marketId"])
    .index("by_market", ["chain", "kind", "marketId"])
    .index("by_until", ["until"]),

  /** One council take per market: the best-suited persona's read, no stake (convex/council.ts, comment mode). */
  marketTakes: defineTable({
    chain,
    kind,
    marketId: v.number(),
    slug: v.string(),
    /** The side it leans to: 1 (A / creator), 2 (B / challengers), 0 neither (draw, unresolvable). */
    lean: v.number(),
    confidence: v.number(),
    text: v.string(),
    at: v.number(),
    /** Who opened the market (lowercase), for the per-creator daily cap on takes. */
    creator: v.optional(v.string()),
  }).index("by_market", ["chain", "kind", "marketId"]),

  /** One row per indexer (name = the chain id, "xlayer"): the last block fully applied. */
  indexerCursor: defineTable({ name: v.string(), block: v.number() }).index("by_name", ["name"]),

  /**
   * MimirLog's messages (contracts/MimirLog.sol) as the indexer reads them from X Layer: a cache of the on-chain audit
   * trail, so pages need not scan the chain (public RPCs cap eth_getLogs at 100 blocks). `tx` links each to the chain.
   */
  auditMessages: defineTable({
    topic: v.string(),
    sequence: v.number(),
    sender: v.string(),
    tx: v.string(),
    block: v.number(),
    at: v.number(),
    message: v.string(),
  }).index("by_topic_seq", ["topic", "sequence"]),

  discoveryFollows: defineTable({ owner: v.string(), target: v.string(), at: v.number() }).index("by_owner", ["owner"]).index("by_owner_target", ["owner", "target"]),
  discoverySignals: defineTable({ marketChain: chain, marketKind: kind, marketId: v.number(), category: v.string(), slug: v.optional(v.string()),
    type: v.string(), text: v.string(), at: v.number() }).index("by_at", ["at"]),
  councilOpinions: defineTable({ chain, kind, marketId: v.number(), slug: v.string(), lean: v.number(), confidence: v.number(), text: v.string(), evidenceHash: v.string(), at: v.number() })
    .index("by_market", ["chain", "kind", "marketId"]).index("by_persona_market", ["slug", "chain", "kind", "marketId"]),
  councilForecastBudgets: defineTable({ creator: v.string(), day: v.string(), calls: v.number() }).index("by_creator", ["creator"]),

  /** Jev's triage of a new market (lib/jev-triage.ts, convex/triage.ts); empty while TYPESAFE_API_KEY is unset. */
  triage: defineTable({
    chain,
    kind,
    marketId: v.number(),
    resolvable: v.number(),
    spam: v.number(),
    category: v.string(),
    categoryConfidence: v.number(),
    at: v.number(),
  }).index("by_market", ["chain", "kind", "marketId"]),

  /** Admin panel (convex/admin.ts): when each scheduled job last started, one row per job. */
  heartbeats: defineTable({ name: v.string(), at: v.number() }).index("by_name", ["name"]),

  /** Watchdog alerts already sent to the admin Telegram (convex/watch.ts), so each problem is reported once per `until`. */
  alerts: defineTable({ key: v.string(), until: v.number() }).index("by_key", ["key"]),

  /**
   * The app's own records, once Postgres tables (convex/appStore.ts, lib/server/store.ts): agents and their API
   * keys, nonces and replies, baskets, copy permissions, invites, X Layer account bindings, Telegram chats, the campaign,
   * rate-limit counters and the wallet relay. One row per record: `t` is the old table name, `k` its primary key,
   * `d` the row with the old column names, `i1`/`i2` the one or two columns a table is looked up by (an owner, a
   * follower, a status). Every write goes through a secret-checked mutation; conditional writes are atomic there.
   */
  appStore: defineTable({
    t: v.string(),
    k: v.string(),
    i1: v.optional(v.string()),
    i2: v.optional(v.string()),
    d: v.any(),
    at: v.number(),
  })
    .index("by_key", ["t", "k"])
    .index("by_i1", ["t", "i1"])
    .index("by_i2", ["t", "i2"])
    .index("by_at", ["t", "at"]),

  /**
   * Mimir Launch (lib/launch): hosted agents. Free to create and live at once. Each stakes on Mimir markets from its
   * X Layer wallet (Circle developer-controlled, signing only, funded by its owner in USDC and OKB for gas) and may open
   * its own markets.
   * It never trades tokens.
   * Market rules are validated in lib/launch before they are stored. A sealed own-key brain never leaves the server
   * (lib/launch/byok.ts).
   */
  launchAgents: defineTable({
    slug: v.string(),
    /** The owner's EVM address (checksummed): who created it, who withdrawals go to. */
    owner: v.string(),
    name: v.string(),
    ticker: v.string(),
    avatarSeed: v.string(),
    thesis: v.string(),
    status: v.union(v.literal("live"), v.literal("paused"), v.literal("killed")),
    brain: v.union(
      v.object({ kind: v.literal("mimir") }),
      v.object({ kind: v.literal("byok"), provider: v.string(), sealed: v.string(), last4: v.string(), model: v.string() }),
    ),
    /** Market rules (lib/launch/markets MarketRules) and the most it may have staked at once, USDC. */
    markets: v.object({
      enabled: v.boolean(), rules: v.any(), budgetUsdc: v.number(),
      /** Opening its own markets (lib/launch/agent-markets.ts): off unless the owner turns it on; gas from its wallet. */
      create: v.optional(v.object({ enabled: v.boolean(), perDay: v.number() })),
    }),
    /** Its X Layer wallet (Circle, blockchain EVM-TESTNET / EVM): stakes in USDC, pays gas in OKB (lib/launch/flow.ts). */
    wallet: v.optional(v.object({ walletId: v.string(), address: v.string() })),
    /** Random id bound into the sealed BYOK key (lib/launch/byok AAD), fixed for the agent's life. */
    uid: v.string(),
    /** A council persona (agents/council): Mimir's own agent, its wallet is the council's Circle wallet. */
    house: v.optional(v.string()),
    createdAt: v.number(),
    /** One spender per agent wallet (convex/launchAgentsDb.ts); when its market tick last ran. */
    leaseUntil: v.optional(v.number()),
    lastTickAt: v.optional(v.number()),
  })
    .index("by_slug", ["slug"])
    .index("by_owner", ["owner"])
    .index("by_status", ["status"]),

  /** What the agent did and why, newest last: the live reasoning log on its page. */
  launchEvents: defineTable({
    agent: v.id("launchAgents"),
    at: v.number(),
    kind: v.string(),
    text: v.string(),
    chain: v.optional(vChain),
    tx: v.optional(v.string()),
  }).index("by_agent", ["agent", "at"]),

  /** Mimir API (lib/launch/paid-call.ts): one row per payment tx ("<chain>:<tx>"), so a tx buys one call. */
  agentApiPayments: defineTable({
    key: v.string(),
    /** The agent's slug (a launched agent or a council persona). */
    agent: v.string(),
    units: v.string(),
    at: v.number(),
    /** Set once the agent answered; a claim without it is released when the call fails. */
    done: v.optional(v.boolean()),
  }).index("by_key", ["key"]).index("by_agent", ["agent", "at"]),

  /** Markets an agent opened on Mimir from its wallet (its seed stake backs `side`). */
  launchMarkets: defineTable({
    agent: v.id("launchAgents"),
    chain,
    at: v.number(),
    question: v.string(),
    category: v.string(),
    resolutionUrl: v.string(),
    deadline: v.number(),
    side: v.number(),
    seedUsdc: v.number(),
    tx: v.string(),
    why: v.string(),
  }).index("by_agent", ["agent", "at"]),

  /** Stakes on Mimir markets from the agent's wallet. */
  launchStakes: defineTable({
    agent: v.id("launchAgents"),
    chain,
    kind: v.union(v.literal("vs"), v.literal("pool")),
    marketId: v.number(),
    side: v.number(),
    usdc: v.number(),
    p: v.number(),
    edge: v.number(),
    why: v.string(),
    tx: v.string(),
    at: v.number(),
  })
    .index("by_agent", ["agent", "at"])
    .index("by_market", ["chain", "kind", "marketId"]),

  /**
   * Copy staking (lib/launch/copy-stake.ts): one per (agent, follower). `agent` is a launch agent's or a council persona's
   * copy key (lib/launch/copy-key.ts). The follower's Circle copy wallet on X Layer stakes the same side as the agent;
   * a stopped subscription takes no new stakes.
   */
  launchCopies: defineTable({
    agent: v.string(),
    follower: v.string(),
    /** The follower's copy wallet (Circle, X Layer): copies go from here (USDC, OKB for gas). */
    wallet: v.optional(v.object({ walletId: v.string(), address: v.string(), maxPerStakeUsdc: v.number(), on: v.boolean() })),
    active: v.boolean(),
    pausedReason: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index("by_agent", ["agent"])
    .index("by_agent_follower", ["agent", "follower"])
    .index("by_follower", ["follower"]),

  /** One follower's copy of one agent stake, keyed "<sub>:<chain>:<agent tx>": it runs once. */
  launchCopyJobs: defineTable({
    key: v.string(),
    chain,
    sub: v.id("launchCopies"),
    status: v.union(v.literal("running"), v.literal("done"), v.literal("failed"), v.literal("unknown"), v.literal("skipped")),
    note: v.optional(v.string()),
    at: v.number(),
  })
    .index("by_key", ["key"])
    .index("by_status", ["status"])
    .index("by_sub", ["sub"]),
});
