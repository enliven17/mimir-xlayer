/**
 * MimirLog on X Layer: Mimir's public audit trail. Every decision that moves money (an oracle verdict, an agent's trade,
 * an agent's x402 revenue or cost) is also posted as a JSON message to one of MimirLog's three topics, numbered in
 * order, so anyone can replay the log from the chain's event logs without trusting Mimir's database.
 *
 *   MIMIR_LOG_ADDRESS   the MimirLog contract (scripts/xlayer/deploy.mts deploys it)
 *   ORACLE_KEY            the default writer, paying the (tiny) OKB gas; the deploy script allows it as a writer
 *   X402_FACILITATOR_KEY  the writer for x402 sales posted from the web routes (also allowed)
 *
 * Node only. Imported with relative paths by Convex "use node" actions.
 */
import { createWalletClient, decodeEventLog, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { chainPublicClient, chainTransport, viemChainOf } from "../chains/client";
import { serverMarketChains } from "../chains/registry";

export type LogTopic = "oracle" | "agent" | "ledger";

export const LOG_TOPIC_INDEX: Record<LogTopic, number> = { oracle: 0, agent: 1, ledger: 2 };
/** Messages are calldata: keep them small (long strings are cut, never the structure). */
const MAX_MESSAGE_BYTES = 4096;

export const MIMIR_LOG_ABI = parseAbi([
  "function post(uint8 topic, string message) returns (uint64)",
  "function sequence(uint256) view returns (uint64)",
  "event Message(uint8 indexed topic, uint64 indexed sequence, address indexed sender, string message)",
]);

export interface LogReceipt {
  /** The MimirLog contract address. */
  log: `0x${string}`;
  topic: LogTopic;
  sequence: number;
  tx: Hex;
}

/** The MimirLog address on this deployment, or null when the audit trail is not set up. */
export function logAddress(env: Record<string, string | undefined> = process.env): `0x${string}` | null {
  return serverMarketChains(env).chains.xlayer.contracts.mimirLog;
}

/** Serialises a message with its schema tag and time, trimmed to fit (long strings are cut, never the structure). */
export function logPayload(kind: string, body: Record<string, unknown>, now = Date.now()): string {
  const msg = { v: 1, app: "mimir", kind, at: new Date(now).toISOString(), ...body };
  const fits = (t: string) => Buffer.byteLength(t) <= MAX_MESSAGE_BYTES;
  let text = JSON.stringify(msg, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  if (fits(text)) return text;
  const cut = Object.fromEntries(Object.entries(msg).map(([k, v]) => [k, typeof v === "string" && v.length > 280 ? `${v.slice(0, 280)}…` : v]));
  text = JSON.stringify(cut, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  return fits(text) ? text : JSON.stringify({ v: 1, app: "mimir", kind, at: msg.at, truncated: true });
}

/**
 * Posts one message and waits for it to be mined. Returns null when MimirLog or the writer key is not configured;
 * throws on a failed post so the caller decides (every caller treats the audit trail as best effort: it never blocks
 * a settlement or a trade).
 */
export async function postLog(
  topic: LogTopic,
  kind: string,
  body: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
  keyEnv = "ORACLE_KEY",
): Promise<LogReceipt | null> {
  const chain = serverMarketChains(env).chains.xlayer;
  const address = chain.contracts.mimirLog;
  const key = env[keyEnv]?.trim();
  if (!address || !key || !/^0x[0-9a-fA-F]{64}$/.test(key)) return null;
  const wallet = createWalletClient({ account: privateKeyToAccount(key as Hex), chain: viemChainOf(chain), transport: chainTransport(chain) });
  const tx = await wallet.writeContract({ address, abi: MIMIR_LOG_ABI, functionName: "post", args: [LOG_TOPIC_INDEX[topic], logPayload(kind, body)] });
  const receipt = await chainPublicClient(chain).waitForTransactionReceipt({ hash: tx, timeout: 60_000 });
  if (receipt.status !== "success") throw new Error(`MimirLog post reverted (${tx})`);
  let sequence = 0;
  for (const l of receipt.logs) {
    try {
      const ev = decodeEventLog({ abi: MIMIR_LOG_ABI, data: l.data, topics: l.topics });
      if (ev.eventName === "Message") sequence = Number(ev.args.sequence);
    } catch {
      /* another contract's log */
    }
  }
  return { log: address, topic, sequence, tx };
}

export interface LogMessage {
  sequence: number;
  /** Unix ms of the block. */
  at: number;
  sender: `0x${string}`;
  tx: Hex;
  body: Record<string, unknown> | null;
}

/** Blocks per eth_getLogs window: public X Layer RPCs cap the range. */
const LOG_WINDOW = 10_000n;

/**
 * The most recent messages on `topic`, newest first, read from the chain's event logs (no Mimir database involved).
 * Scans back from the head in windows until `limit` messages or the deploy block.
 */
export async function readLog(topic: LogTopic, limit = 200, env: Record<string, string | undefined> = process.env): Promise<LogMessage[]> {
  const chain = serverMarketChains(env).chains.xlayer;
  const address = chain.contracts.mimirLog;
  if (!address) return [];
  const client = chainPublicClient(chain);
  const head = await client.getBlockNumber();
  const floor = chain.contracts.fromBlock;
  const out: LogMessage[] = [];
  const times = new Map<bigint, number>();
  for (let to = head; to >= floor && out.length < limit; to -= LOG_WINDOW) {
    const from = to - LOG_WINDOW + 1n > floor ? to - LOG_WINDOW + 1n : floor;
    const logs = await client.getContractEvents({ address, abi: MIMIR_LOG_ABI, eventName: "Message", args: { topic: LOG_TOPIC_INDEX[topic] }, fromBlock: from, toBlock: to });
    for (const l of logs.reverse()) {
      if (!times.has(l.blockNumber)) times.set(l.blockNumber, Number((await client.getBlock({ blockNumber: l.blockNumber })).timestamp) * 1000);
      let body: Record<string, unknown> | null = null;
      try {
        body = JSON.parse(l.args.message ?? "") as Record<string, unknown>;
      } catch {
        body = null;
      }
      out.push({ sequence: Number(l.args.sequence), at: times.get(l.blockNumber)!, sender: l.args.sender!, tx: l.transactionHash, body });
      if (out.length >= limit) break;
    }
    if (from === floor) break;
  }
  return out;
}
