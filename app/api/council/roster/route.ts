/**
 * GET /api/council/roster: both council tracks with each persona's X Layer wallet
 * ("" when it has none yet, lib/launch/council.json).
 * Static per deploy: no chain read, so no rate limit, and CDN-cacheable.
 */
import { NextResponse } from "next/server";
import { councilRoster } from "@/lib/server/council-roster";
import { getPersonaBySlug } from "@/agents/council/personas";

export const dynamic = "force-dynamic";

export function GET() {
  const personas = councilRoster().map((p) => {
    const spec = getPersonaBySlug(p.slug);
    return {
      ...p,
      minConfidence: spec?.minConfidence ?? null,
      stakeUsdc: spec?.stakeUsdc ?? null,
      usesLlm: spec?.archetype !== "rule-based",
      // The persona's full character, so a client (the Mimir CLI) can run it on the user's own AI exactly as the
      // council plays it here. Public in the repository anyway.
      prompt: spec?.promptBias ?? null,
    };
  });
  return NextResponse.json(
    { success: true, data: { personas } },
    { headers: { "Cache-Control": "s-maxage=300, stale-while-revalidate=3600" } },
  );
}
