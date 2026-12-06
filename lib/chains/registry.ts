/**
 * The market chain: X Layer, OKX's OP Stack L2 (mainnet 196 by default, testnet 1952), with Mimir's own contracts.
 *
 *   id        "xlayer": the key stored with every indexed row (convex/schema.ts) and used in URLs
 *             (/arena/xlayer/<kind>/<id>)
 *   usdc      the stake token, a 6-dp ERC-20 pulled with transferFrom after an approve: mUSD (MimirUSD.sol, Mimir's
 *             play-money token with a faucet and EIP-3009, so x402 can be paid in it) unless another token is set.
 *             Gas is OKB.
 *   contracts MimirPoolErc20 (two-sided pools) and MimirFees, plus MimirV3Erc20 (VS duels) when set, MimirLog (the
 *             public audit trail) and MimirTapeGate (the TapeOut settlement circuit); null until deployed. Without the
 *             pool contract the chain is disabled: no index, no oracle, no UI, never a crash.
 *
 * Amounts, everywhere off chain (Convex rows, quotes, the UI, agent sizing), are in one unit: USDC with 18 decimals
 * ("index units"). The indexer scales 6-dp amounts up by 1e12 on the way in; transaction builders scale back down
 * (lib/chains/amounts.ts), refusing sub-unit dust.
 *
 * Env: NEXT_PUBLIC_XLAYER_* / NEXT_PUBLIC_MIMIR_* in the browser, XLAYER_* / MIMIR_* on the backend (serverMarketChains).
 *
 * Pure and isomorphic (strings only), so the browser, the routes and the Convex jobs share it.
 */
import { getAddress } from "viem";

export type MarketChainId = "xlayer";
export const MARKET_CHAIN_IDS: readonly MarketChainId[] = ["xlayer"];
export type ChainNetwork = "testnet" | "mainnet";

export interface MarketChain {
  id: MarketChainId;
  /** Short name for badges and copy. */
  label: string;
  /** The network's full name: "X Layer", "X Layer Testnet". */
  name: string;
  network: ChainNetwork;
  chainId: number;
  /** Tried in order (a public RPC can rate-limit); rpcUrl is the first. */
  rpcUrls: string[];
  rpcUrl: string;
  /** OKLink for the network, e.g. https://www.oklink.com/x-layer. */
  explorer: string;
  explorerName: string;
  gas: { symbol: "OKB"; decimals: 18 };
  usdc: {
    kind: "erc20";
    /** On-chain decimals of the amounts the contracts take and emit. */
    decimals: 6;
    address: `0x${string}`;
    /** What the UI calls it: "mUSD" (Mimir's play-money token) or the configured token's symbol. */
    symbol: string;
    /** EIP-712 domain of the token, for EIP-3009 (x402) signatures. */
    domain: { name: string; version: string };
    /** Whether the token is Mimir's mUSD, with its public faucet (drip()). */
    faucet: boolean;
  };
  contracts: {
    mimirV3: `0x${string}` | null;
    mimirPool: `0x${string}` | null;
    mimirFees: `0x${string}` | null;
    /** MimirLog: oracle verdicts, agent decisions and the x402 ledger as on-chain messages. */
    mimirLog: `0x${string}` | null;
    /** MimirTapeGate: the oracle proposes through it; a TapeOut circuit decides what reaches the pool. */
    tapeGate: `0x${string}` | null;
    /** The first block worth indexing (the deploy block). */
    fromBlock: bigint;
    /** The contracts' minimum stake, in index units (18 dp). */
    minStakeWei: bigint;
  };
  enabled: boolean;
}

export interface XLayerEnv {
  /** "testnet", or "mainnet" (default). */
  network?: string;
  rpcUrl?: string;
  explorer?: string;
  mimirV3?: string;
  mimirPool?: string;
  mimirFees?: string;
  mimirLog?: string;
  tapeGate?: string;
  /** The stake token's address (mUSD when it is Mimir's own). */
  usdc?: string;
  usdcSymbol?: string;
  /** EIP-712 name/version of the stake token ("Mimir USD"/"1" for mUSD). */
  usdcName?: string;
  usdcVersion?: string;
  fromBlock?: string;
  /** Decimal USDC, e.g. "0.1": what the contracts were deployed with. */
  minStake?: string;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
// Lowercased then checksummed: a hand-typed address with the wrong mixed case would otherwise make viem refuse every call.
const addressOrNull = (v: string | undefined) => (v && ADDRESS.test(v.trim()) ? getAddress(v.trim().toLowerCase()) : null);
const blockOf = (v: string | undefined) => (v && /^\d+$/.test(v.trim()) ? BigInt(v.trim()) : 0n);
const ZERO = "0x0000000000000000000000000000000000000000" as const;

/** A comma list of RPC URLs, tried in order. */
export function parseRpcUrls(value: string | undefined): string[] {
  return (value ?? "").split(",").map((u) => u.trim()).filter(Boolean);
}

/** "0.1" → 18-dp index units; `fallback` when unset or malformed. */
export function minStakeIndexUnits(value: string | undefined, fallback: bigint): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value?.trim() ?? "");
  if (!m) return fallback;
  return BigInt(m[1]) * 10n ** 18n + BigInt((m[2] ?? "").padEnd(18, "0"));
}

/** Mainnet unless "testnet" is asked for: Mimir on X Layer runs on mainnet with play-money mUSD. */
export function parseNetwork(value: string | undefined): ChainNetwork {
  return value?.trim() === "testnet" ? "testnet" : "mainnet";
}

/** X Layer (mainnet 196 by default, testnet 1952) as the market chain. Never throws: OKX's public RPCs are the fallback. */
export function xlayerMarketChain(env: XLayerEnv = {}): MarketChain {
  const network = parseNetwork(env.network);
  const mainnet = network === "mainnet";
  const rpcUrls = parseRpcUrls(env.rpcUrl);
  if (!rpcUrls.length) {
    rpcUrls.push(...(mainnet ? ["https://rpc.xlayer.tech", "https://xlayerrpc.okx.com", "https://xlayer.drpc.org", "https://196.rpc.thirdweb.com"] : ["https://testrpc.xlayer.tech/terigon", "https://xlayertestrpc.okx.com/terigon"]));
  }
  const usdc = addressOrNull(env.usdc);
  const contracts = {
    mimirV3: addressOrNull(env.mimirV3),
    mimirPool: addressOrNull(env.mimirPool),
    mimirFees: addressOrNull(env.mimirFees),
    mimirLog: addressOrNull(env.mimirLog),
    tapeGate: addressOrNull(env.tapeGate),
    fromBlock: blockOf(env.fromBlock),
    minStakeWei: minStakeIndexUnits(env.minStake, 100_000_000_000_000_000n),
  };
  const symbol = env.usdcSymbol?.trim() || "mUSD";
  const musd = symbol === "mUSD";
  return {
    id: "xlayer",
    label: "X Layer",
    name: mainnet ? "X Layer" : "X Layer Testnet",
    network,
    chainId: mainnet ? 196 : 1952,
    rpcUrls,
    rpcUrl: rpcUrls[0],
    explorer: env.explorer?.trim() || `https://www.oklink.com/${mainnet ? "x-layer" : "x-layer-testnet"}`,
    explorerName: "OKLink",
    gas: { symbol: "OKB", decimals: 18 },
    usdc: {
      kind: "erc20",
      decimals: 6,
      address: usdc ?? ZERO,
      symbol,
      domain: { name: env.usdcName?.trim() || (musd ? "Mimir USD" : symbol), version: env.usdcVersion?.trim() || (musd ? "1" : "2") },
      faucet: musd,
    },
    contracts,
    // Pools are the market; VS duels switch on when MimirV3 is configured too.
    enabled: Boolean(contracts.mimirPool && usdc),
  };
}

export interface MarketChains {
  chains: Record<MarketChainId, MarketChain>;
  /** Enabled chains (configured). */
  enabled: MarketChainId[];
  /** Where a new market goes. */
  defaultChain: MarketChainId;
}

export function marketChains(env: { xlayer: XLayerEnv }): MarketChains {
  const xlayer = xlayerMarketChain(env.xlayer);
  return { chains: { xlayer }, enabled: xlayer.enabled ? ["xlayer"] : [], defaultChain: "xlayer" };
}

// Literal `process.env.NEXT_PUBLIC_*` reads: Next inlines only those into the browser bundle.
export const MARKET_CHAINS: MarketChains = marketChains({
  xlayer: {
    network: process.env.NEXT_PUBLIC_XLAYER_NETWORK,
    rpcUrl: process.env.NEXT_PUBLIC_XLAYER_RPC,
    explorer: process.env.NEXT_PUBLIC_XLAYER_EXPLORER,
    mimirV3: process.env.NEXT_PUBLIC_MIMIR_V3_ADDRESS,
    mimirPool: process.env.NEXT_PUBLIC_MIMIR_POOL_ADDRESS,
    mimirFees: process.env.NEXT_PUBLIC_MIMIR_FEES_ADDRESS,
    mimirLog: process.env.NEXT_PUBLIC_MIMIR_LOG_ADDRESS,
    tapeGate: process.env.NEXT_PUBLIC_MIMIR_TAPE_GATE_ADDRESS,
    usdc: process.env.NEXT_PUBLIC_MIMIR_USDC_ADDRESS,
    usdcSymbol: process.env.NEXT_PUBLIC_MIMIR_USDC_SYMBOL,
    usdcName: process.env.NEXT_PUBLIC_MIMIR_USDC_NAME,
    usdcVersion: process.env.NEXT_PUBLIC_MIMIR_USDC_VERSION,
    fromBlock: process.env.NEXT_PUBLIC_MIMIR_FROM_BLOCK,
    minStake: process.env.NEXT_PUBLIC_MIMIR_MIN_STAKE,
  },
});

/** The stake token's symbol for UI copy: "mUSD" (Mimir's play-money token) unless another token is configured. */
export const STAKE_TOKEN = MARKET_CHAINS.chains.xlayer.usdc.symbol;

/** The backend's view (Convex jobs, server routes that run there): the same chain from the non-public env names. */
export function serverMarketChains(e: Record<string, string | undefined> = process.env): MarketChains {
  return marketChains({
    xlayer: {
      network: e.XLAYER_NETWORK ?? e.NEXT_PUBLIC_XLAYER_NETWORK,
      rpcUrl: e.XLAYER_RPC,
      mimirV3: e.MIMIR_V3_ADDRESS ?? e.NEXT_PUBLIC_MIMIR_V3_ADDRESS,
      mimirPool: e.MIMIR_POOL_ADDRESS ?? e.NEXT_PUBLIC_MIMIR_POOL_ADDRESS,
      mimirFees: e.MIMIR_FEES_ADDRESS ?? e.NEXT_PUBLIC_MIMIR_FEES_ADDRESS,
      mimirLog: e.MIMIR_LOG_ADDRESS ?? e.NEXT_PUBLIC_MIMIR_LOG_ADDRESS,
      tapeGate: e.MIMIR_TAPE_GATE_ADDRESS ?? e.NEXT_PUBLIC_MIMIR_TAPE_GATE_ADDRESS,
      usdc: e.MIMIR_USDC_ADDRESS ?? e.NEXT_PUBLIC_MIMIR_USDC_ADDRESS,
      usdcSymbol: e.MIMIR_USDC_SYMBOL ?? e.NEXT_PUBLIC_MIMIR_USDC_SYMBOL,
      usdcName: e.MIMIR_USDC_NAME ?? e.NEXT_PUBLIC_MIMIR_USDC_NAME,
      usdcVersion: e.MIMIR_USDC_VERSION ?? e.NEXT_PUBLIC_MIMIR_USDC_VERSION,
      fromBlock: e.MIMIR_FROM_BLOCK ?? e.NEXT_PUBLIC_MIMIR_FROM_BLOCK,
      minStake: e.MIMIR_MIN_STAKE ?? e.NEXT_PUBLIC_MIMIR_MIN_STAKE,
    },
  });
}

export const isMarketChainId = (v: unknown): v is MarketChainId => v === "xlayer";

/** The chain's config from the public registry (browser and routes). */
export const marketChain = (id: MarketChainId = "xlayer"): MarketChain => MARKET_CHAINS.chains[id];

/** OKLink paths: /tx/<hash>, /address/<0x address>. */
export function explorerUrl(chain: MarketChain, kind: "tx" | "address", id: string): string {
  return `${chain.explorer}/${kind}/${id}`;
}

/** The market contract for a kind, or null when not configured. */
export const marketContract = (chain: MarketChain, kind: "vs" | "pool"): `0x${string}` | null =>
  kind === "vs" ? chain.contracts.mimirV3 : chain.contracts.mimirPool;
