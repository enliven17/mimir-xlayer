/**
 * Gives Mimir's council personas and the house market creator their own X Layer wallets, signing locally
 * (lib/server/agent-keys.ts): derives each address from AGENT_KEY_SEED, writes the persona addresses into
 * lib/launch/council.json (public: the UI shows them) and prints the backend env. Creates the seed file when missing.
 *
 *   AGENT_KEY_SEED_FILE=~/.mimir-keys/agent-seed.key node --import tsx scripts/xlayer/council-wallets.mts
 *
 * Then fund them (scripts/xlayer/fund.mts: OKB for gas, mUSD to stake) and approve the pool
 * (scripts/xlayer/approve-agents.mts).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { toHex } from "viem";

import { COUNCIL_PERSONAS } from "../../agents/council/personas";
import { agentAccount, LOCAL_WALLET_PREFIX } from "../../lib/server/agent-keys";

const seedFile = (process.env.AGENT_KEY_SEED_FILE?.trim() || "~/.mimir-keys/agent-seed.key").replace(/^~/, homedir());
if (!existsSync(seedFile)) {
  writeFileSync(seedFile, `${toHex(crypto.getRandomValues(new Uint8Array(32)))}\n`, { mode: 0o600 });
  console.log(`new seed written to ${seedFile}`);
}
const seed = readFileSync(seedFile, "utf8").trim();

const wallet = (slug: string) => ({ id: `${LOCAL_WALLET_PREFIX}${slug}`, address: agentAccount(slug, seed).address.toLowerCase() });
const council = Object.fromEntries(COUNCIL_PERSONAS.map((p) => [p.slug, wallet(p.slug)]));
const creator = wallet("creator");

const jsonPath = fileURLToPath(new URL("../../lib/launch/council.json", import.meta.url));
const roster = JSON.parse(readFileSync(jsonPath, "utf8")) as Record<string, { name: string; ticker: string; xlayer?: string }>;
for (const [slug, w] of Object.entries(council)) if (roster[slug]) roster[slug] = { ...roster[slug], xlayer: w.address };
writeFileSync(jsonPath, `${JSON.stringify(roster, null, 2)}\n`);

console.log(`# ${Object.keys(council).length} personas + the creator; council.json updated
# Backend (npx convex env set …): AGENT_KEY_SEED is the seed file's content
COUNCIL_WALLETS=${JSON.stringify(council)}
CREATOR_WALLET=${JSON.stringify(creator)}

# Addresses to fund (scripts/xlayer/fund.mts)
${[...Object.entries(council), ["creator", creator] as const].map(([slug, w]) => `${slug.padEnd(16)} ${w.address}`).join("\n")}`);
