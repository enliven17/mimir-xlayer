/**
 * Who Mimir's own agents are on X Layer: public addresses only, from public env, so the browser, the web routes and
 * the Convex jobs agree without any key.
 *
 *   NEXT_PUBLIC_ORACLE_ADDRESS    the oracle (proposes verdicts through MimirTapeGate, writes MimirLog)
 *   NEXT_PUBLIC_TRADER_ADDRESS    the News Trader's wallet; its x402 forecasts are paid here
 *   NEXT_PUBLIC_COUNCIL_ADDRESS   where the council's x402 signal is paid; the oracle when unset
 *
 * Pure.
 */
import { getAddress, type Address } from "viem";

export type MimirAgent = "oracle" | "trader" | "council";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const addr = (v: string | undefined): Address | null => (v && ADDRESS.test(v.trim()) ? getAddress(v.trim().toLowerCase()) : null);

// Literal reads: Next inlines only these into the browser bundle.
const PUBLIC = {
  oracle: process.env.NEXT_PUBLIC_ORACLE_ADDRESS,
  trader: process.env.NEXT_PUBLIC_TRADER_ADDRESS,
  council: process.env.NEXT_PUBLIC_COUNCIL_ADDRESS,
};

/** An agent's public address, or null when this deployment does not name it. */
export function agentAddress(agent: MimirAgent, env: Partial<Record<MimirAgent, string | undefined>> = PUBLIC): Address | null {
  if (agent === "council") return addr(env.council) ?? addr(env.oracle);
  return addr(env[agent]);
}
