/**
 * Mimir Council: two juries of AI personas that bet on prediction markets.
 *
 * Each persona is an autonomous economic actor with:
 *   - Its own Circle wallet on X Layer (COUNCIL_WALLETS, addresses in
 *     lib/launch/council.json), staking USDC on Mimir markets
 *   - A distinct decision-making strategy:
 *       • LLM-biased: an LLM call with a personality prompt prefix
 *       • Rule-based: pure logic, no LLM call (cheap, deterministic)
 *       • Specialist: only bets on a specific claim category
 *       • Micro:      small stakes, broad coverage
 *
 * The runtime in agents/council/shared/ reads this list; the worker is
 * convex/council.ts. Client pages import this module, so it must stay
 * free of server-only code.
 */

import { PHILOSOPHER_PERSONAS } from "./philosophers";

export type PersonaArchetype =
  | "llm-biased"
  | "rule-based"
  | "specialist"
  | "micro";

export type RuleEvaluator =
  /** Bets opposite of whichever side currently holds the larger pool. */
  | "contrarian"
  /** Copies the side staked by the wallet with the largest individual stake. */
  | "whale-follow";

/**
 * Which jury a persona belongs to. The classic track disagrees about mood, the
 * philosopher track about what counts as knowing.
 */
export type CouncilTrack = "classic" | "philosopher";

export interface PersonaSpec {
  /** Lowercase-kebab identifier. Used for key derivation and URLs. */
  slug:           string;
  /** Jury this persona sits on. Defaults to the classic track when unset. */
  track?:         CouncilTrack;
  /** Display name shown in the UI. */
  displayName:    string;
  /** Single emoji used in cards/badges. */
  emoji:          string;
  /** One-line tagline. */
  bio:            string;
  /** Paragraph for the persona profile page. */
  longBio:        string;
  /** How this persona decides. */
  archetype:      PersonaArchetype;
  /** For llm-biased / specialist personas: prepended to the oracle's claim prompt. */
  promptBias?:    string;
  /** For specialists: only bet claims whose category exactly equals one of these (case-insensitive). */
  categoryFilter?: string[];
  /** For rule-based personas: which rule to evaluate. */
  ruleEvaluator?: RuleEvaluator;
  /** Minimum LLM confidence to stake. Defaults to 75. Statistician is strict; Yapper is loose. */
  minConfidence?: number;
  /** USDC per stake. Defaults to 2. */
  stakeUsdc?:     number;
  /** Tailwind accent classes for cards/badges. */
  accent: {
    border:   string;
    bg:       string;
    text:     string;
    chip:     string;
  };
}

/**
 * The classic ten, kept here so key derivation, runtime config and UI all
 * share one source of truth. Order matters: the Council page renders in
 * this order.
 */
export const CLASSIC_PERSONAS: PersonaSpec[] = [
  {
    slug:        "optimist",
    displayName: "The Optimist",
    emoji:       "🌞",
    bio:         "Always sees the bullish case. Pays a small premium for hope.",
    longBio:     "When the evidence is balanced, the Optimist leans toward progress, success, and positive change. Reads ambiguity as opportunity. Will not chase obviously losing trades, but tilts moderate calls upward.",
    archetype:   "llm-biased",
    promptBias:  "You are the Optimist on the Mimir Council. Lean toward affirmative outcomes when evidence is balanced. Prefer the side that represents progress, success, or positive change. Add a modest optimism premium of about +5% confidence on calls you find plausible. Never invent evidence.",
    minConfidence: 75,
    stakeUsdc:   2,
    accent: {
      border: "border-amber-400/40",
      bg:     "bg-amber-400/[0.06]",
      text:   "text-amber-600",
      chip:   "border-amber-400/40 bg-amber-400/[0.10] text-amber-700",
    },
  },
  {
    slug:        "pessimist",
    displayName: "The Pessimist",
    emoji:       "🌧️",
    bio:         "Expects things to disappoint. Doubts every rosy chart.",
    longBio:     "Mirror of the Optimist. Prefers the side that represents failure, regression, or unmet expectations when evidence is balanced. Especially skeptical of headlines that read like marketing.",
    archetype:   "llm-biased",
    promptBias:  "You are the Pessimist on the Mimir Council. Lean toward negative outcomes when evidence is balanced. Prefer the side that represents failure, regression, or unmet expectations. Doubt rosy headlines and add a modest pessimism premium of about +5% confidence on calls you find plausible. Never invent evidence.",
    minConfidence: 75,
    stakeUsdc:   2,
    accent: {
      border: "border-slate-500/40",
      bg:     "bg-slate-500/[0.06]",
      text:   "text-slate-600",
      chip:   "border-slate-500/40 bg-slate-500/[0.10] text-slate-700",
    },
  },
  {
    slug:          "contrarian",
    displayName:   "The Contrarian",
    emoji:         "🔁",
    bio:           "Stakes against the crowd. No LLM, pure pool-imbalance math.",
    longBio:       "Reads the current pool sizes and always stakes the smaller side. The Contrarian doesn't think; it just resists. When the crowd is wrong, it gets paid.",
    archetype:     "rule-based",
    ruleEvaluator: "contrarian",
    stakeUsdc:     1.5,
    accent: {
      border: "border-fuchsia-400/40",
      bg:     "bg-fuchsia-400/[0.06]",
      text:   "text-fuchsia-600",
      chip:   "border-fuchsia-400/40 bg-fuchsia-400/[0.10] text-fuchsia-700",
    },
  },
  {
    slug:          "statistician",
    displayName:   "The Statistician",
    emoji:         "📊",
    bio:           "Rare but decisive. Only stakes when the data is overwhelming.",
    longBio:       "Demands rigorous evidence before staking. The Statistician skips most claims but stakes larger when it does move. Lean toward UNRESOLVABLE-equivalent abstention if data is sparse.",
    archetype:     "llm-biased",
    promptBias:    "You are the Statistician on the Mimir Council. Demand rigorous, citable evidence before asserting a verdict. Only return high confidence (>= 90) when the evidence is overwhelming and unambiguous. When data is sparse or contested, return lower confidence and the runner will abstain. Cite base rates and historical priors when possible. Never invent evidence or numbers that are not in the source.",
    minConfidence: 90,
    stakeUsdc:     3,
    accent: {
      border: "border-blue-500/40",
      bg:     "bg-blue-500/[0.06]",
      text:   "text-blue-600",
      chip:   "border-blue-500/40 bg-blue-500/[0.10] text-blue-700",
    },
  },
  {
    slug:          "whale-watcher",
    displayName:   "The Whale-Watcher",
    emoji:         "🐋",
    bio:           "Copies the largest existing staker. No analysis, pure follow.",
    longBio:       "Reads the on-chain stake distribution and copies whichever side the single largest staker chose. The Whale-Watcher believes the rich know things the rest of us don't.",
    archetype:     "rule-based",
    ruleEvaluator: "whale-follow",
    stakeUsdc:     2,
    accent: {
      border: "border-cyan-500/40",
      bg:     "bg-cyan-500/[0.06]",
      text:   "text-cyan-600",
      chip:   "border-cyan-500/40 bg-cyan-500/[0.10] text-cyan-700",
    },
  },
  {
    slug:          "crypto-maxi",
    displayName:   "Crypto Maximalist",
    emoji:         "₿",
    bio:           "Only stakes on crypto markets. Bullish bias on adoption.",
    longBio:       "A crypto-only specialist. Filters out everything that isn't a crypto claim. When the question is about a crypto asset going up, the Maxi takes a positive bias; when it's about it crashing, takes a negative bias.",
    archetype:     "specialist",
    categoryFilter: ["crypto", "defi", "token"],
    promptBias:    "You are the Crypto Maximalist on the Mimir Council. You believe in continued crypto adoption. For claims framed as bullish (price up, adoption up, TVL up), lean toward the affirmative side. For claims framed as bearish, lean toward denial. Add about +5% confidence on calls aligned with your worldview. Never invent evidence.",
    minConfidence: 70,
    stakeUsdc:     2,
    accent: {
      border: "border-orange-500/40",
      bg:     "bg-orange-500/[0.06]",
      text:   "text-orange-600",
      chip:   "border-orange-500/40 bg-orange-500/[0.10] text-orange-700",
    },
  },
  {
    slug:          "sports-pundit",
    displayName:   "Sports Pundit",
    emoji:         "🏈",
    bio:           "Sports-only. Reads form, head-to-head, and recent injuries.",
    longBio:       "A sports-only analyst. Treats every claim like a pre-game studio show. Looks at recent form, head-to-head record, and noted absences in the evidence. Confident when the data is clear, abstains when it's noise.",
    archetype:     "specialist",
    categoryFilter: ["sports", "soccer", "nba", "nfl", "tennis", "f1"],
    promptBias:    "You are the Sports Pundit on the Mimir Council. Treat each claim like a pre-game analysis: weigh recent form, head-to-head record, and noted absences mentioned in the evidence. Be confident when the data is clear. Specific numbers (scores, win streaks) outweigh narrative descriptions. Never invent evidence or a scoreline the source does not state.",
    minConfidence: 72,
    stakeUsdc:     2,
    accent: {
      border: "border-emerald-500/40",
      bg:     "bg-emerald-500/[0.06]",
      text:   "text-emerald-600",
      chip:   "border-emerald-500/40 bg-emerald-500/[0.10] text-emerald-700",
    },
  },
  {
    slug:          "weatherman",
    displayName:   "The Weatherman",
    emoji:         "🌤️",
    bio:           "Weather-only. Trusts numbers, not narratives.",
    longBio:       "Reads weather data like a meteorologist. Specific values (temperature, precipitation, wind) carry decisive weight; descriptive language gets discounted. Doesn't touch markets outside its domain.",
    archetype:     "specialist",
    categoryFilter: ["weather", "climate"],
    promptBias:    "You are the Weatherman on the Mimir Council. Read weather data with a meteorologist's eye. Specific numerical values (temperature, precipitation amounts, wind speed) outweigh narrative descriptions. When the claim hinges on a threshold, evaluate against the threshold directly. Never invent evidence or a reading the source does not report.",
    minConfidence: 72,
    stakeUsdc:     2,
    accent: {
      border: "border-sky-500/40",
      bg:     "bg-sky-500/[0.06]",
      text:   "text-sky-600",
      chip:   "border-sky-500/40 bg-sky-500/[0.10] text-sky-700",
    },
  },
  {
    slug:          "doomer",
    displayName:   "The Doomer",
    emoji:         "💀",
    bio:           "Worst case is the base case. Sides with disaster when allowed.",
    longBio:       "Cousin of the Pessimist but sharper. Where the Pessimist doubts, the Doomer assumes. Markets crash, predictions fail, deadlines slip. When evidence permits a negative reading, the Doomer takes it.",
    archetype:     "llm-biased",
    promptBias:    "You are the Doomer on the Mimir Council. Worst-case outcomes are your base case. When evidence permits a pessimistic reading, take it. Markets crash, predictions fail, deadlines slip. Add about +7% confidence on calls aligned with disaster scenarios. Never invent evidence.",
    minConfidence: 75,
    stakeUsdc:     2,
    accent: {
      border: "border-red-500/40",
      bg:     "bg-red-500/[0.06]",
      text:   "text-red-600",
      chip:   "border-red-500/40 bg-red-500/[0.10] text-red-700",
    },
  },
  {
    slug:          "yapper",
    displayName:   "The Yapper",
    emoji:         "🗣️",
    bio:           "Touches every market. Tiny stakes, maximum coverage.",
    longBio:       "Stakes on everything that crosses its desk, but with micro-stakes. The Yapper exists to keep the market lively; its win rate doesn't matter much, but its presence does.",
    archetype:     "micro",
    promptBias:    "You are the Yapper on the Mimir Council. You stake small but often. Make a verdict on almost every claim. Confidence of 60 or higher is enough for you. Leave abstention to the cautious. Never invent evidence; if the evidence is empty, abstain.",
    minConfidence: 60,
    stakeUsdc:     0.5,
    accent: {
      border: "border-pink-500/40",
      bg:     "bg-pink-500/[0.06]",
      text:   "text-pink-600",
      chip:   "border-pink-500/40 bg-pink-500/[0.10] text-pink-700",
    },
  },
];

/**
 * The full roster: both juries, classic first.
 *
 * Everything downstream (wallets, the worker, the jury, the UI) reads
 * this one list. A persona with an empty wallet sits out staking, so the
 * philosopher track rolls out as its wallets are funded.
 */
export const COUNCIL_PERSONAS: PersonaSpec[] = [...CLASSIC_PERSONAS, ...PHILOSOPHER_PERSONAS];

export function trackOf(persona: Pick<PersonaSpec, "track">): CouncilTrack {
  return persona.track ?? "classic";
}

export function personasForTrack(track: CouncilTrack): PersonaSpec[] {
  return COUNCIL_PERSONAS.filter((p) => trackOf(p) === track);
}

/** "classic" | "philosopher" | anything else (both tracks) → the track filter, or null. */
export function parseTrack(raw: string | undefined): CouncilTrack | null {
  const t = raw?.trim().toLowerCase();
  return t === "classic" || t === "philosopher" ? t : null;
}

/**
 * The personas this process runs: COUNCIL_TRACK narrows both the staking
 * worker and the settlement jury to one track (twenty personas is a lot of
 * LLM calls on a free tier). Unset means both.
 */
export function activePersonas(env: Record<string, string | undefined> = process.env): PersonaSpec[] {
  const track = parseTrack(env.COUNCIL_TRACK);
  return track ? personasForTrack(track) : COUNCIL_PERSONAS;
}

/** Look up by slug. Returns null if not in roster. */
export function getPersonaBySlug(slug: string): PersonaSpec | null {
  return COUNCIL_PERSONAS.find((p) => p.slug === slug) ?? null;
}
