/**
 * Mimir's paid agent APIs over x402, settled on X Layer. A caller gets a 402 with the price (the stake token, mUSD),
 * signs an EIP-3009 transferWithAuthorization, and retries; Mimir's own facilitator verifies the signature and submits
 * the transfer (paying the OKB gas), and only then does the route run. Every settled sale is also posted to MimirLog's
 * ledger topic, so an agent's revenue can be audited from the chain.
 *
 *   X402_FACILITATOR_KEY   the key that submits settlements (OKB for gas); ORACLE_KEY when unset
 *   X402_LEDGER_KEY        a MimirLog writer for the sale ledger (OKB for gas); the facilitator's key when unset
 *
 * Self-facilitated: the upstream @x402/evm "exact" scheme is chain-agnostic, and OKX's hosted facilitator needs an
 * OKX API key and covers only its own tokens. Server only.
 */
import { x402Facilitator } from "@x402/core/facilitator";
import { x402ResourceServer, type FacilitatorClient, type RouteConfig } from "@x402/core/server";
import { toFacilitatorEvmSigner } from "@x402/evm";
import { ExactEvmScheme as ExactEvmFacilitator } from "@x402/evm/exact/facilitator";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { after } from "next/server";
import { createWalletClient, publicActions, type Hex } from "viem";
import { nonceManager, privateKeyToAccount } from "viem/accounts";

import { chainTransport, viemChainOf } from "../chains/client";
import { serverMarketChains } from "../chains/registry";
import { postLog } from "../xlayer/log";

const chain = serverMarketChains().chains.xlayer;
/** CAIP-2: eip155:196 on mainnet, eip155:1952 on testnet. */
export const X402_NETWORK = `eip155:${chain.chainId}` as const;

function facilitatorKeyEnv(): string | null {
  for (const name of ["X402_FACILITATOR_KEY", "ORACLE_KEY"]) {
    if (/^0x[0-9a-fA-F]{64}$/.test(process.env[name]?.trim() ?? "")) return name;
  }
  return null;
}

/** X402_LEDGER_KEY: a MimirLog writer that only posts the ledger, so it never races the facilitator's settlements. */
const ledgerKeyEnv = () => (/^0x[0-9a-fA-F]{64}$/.test(process.env.X402_LEDGER_KEY?.trim() ?? "") ? "X402_LEDGER_KEY" : null);

/** A FacilitatorClient that runs the facilitator in-process instead of over HTTP. */
function localFacilitator(): FacilitatorClient {
  const keyEnv = facilitatorKeyEnv();
  if (!keyEnv) throw new Error("x402: set X402_FACILITATOR_KEY (or ORACLE_KEY) to settle payments");
  // The facilitator sends one settlement per paid call: track its nonce locally, a lagging RPC node can return a stale one.
  const account = privateKeyToAccount(process.env[keyEnv]!.trim() as Hex, { nonceManager });
  const client = createWalletClient({ account, chain: viemChainOf(chain), transport: chainTransport(chain) }).extend(publicActions);
  const signer = toFacilitatorEvmSigner({
    address: account.address,
    readContract: (a) => client.readContract(a as Parameters<typeof client.readContract>[0]),
    verifyTypedData: (a) => client.verifyTypedData(a as Parameters<typeof client.verifyTypedData>[0]),
    writeContract: (a) => client.writeContract({ ...(a as Parameters<typeof client.writeContract>[0]), account, chain: viemChainOf(chain) }),
    sendTransaction: (a) => client.sendTransaction({ ...(a as Parameters<typeof client.sendTransaction>[0]), account, chain: viemChainOf(chain) }),
    waitForTransactionReceipt: (a) => client.waitForTransactionReceipt(a),
    getCode: (a) => client.getCode(a),
  } as Parameters<typeof toFacilitatorEvmSigner>[0]);
  return new x402Facilitator().register(X402_NETWORK, new ExactEvmFacilitator(signer)) as unknown as FacilitatorClient;
}

/** Built on first use, so a build or a deployment without the key still loads the routes (they answer 5xx when paid). */
function lazyFacilitator(): FacilitatorClient {
  let inner: x402Facilitator | null = null;
  const get = () => (inner ??= localFacilitator() as unknown as x402Facilitator);
  return {
    verify: (payload, requirements) => get().verify(payload, requirements),
    settle: (payload, requirements) => get().settle(payload, requirements),
    getSupported: async () => get().getSupported(),
  } as FacilitatorClient;
}

let server: x402ResourceServer | null = null;

/** One resource server per process; settled sales land on MimirLog's ledger topic (best effort). */
export function x402Server(): x402ResourceServer {
  if (server) return server;
  server = new x402ResourceServer(lazyFacilitator()).register(X402_NETWORK, new ExactEvmScheme());
  // Timing breadcrumbs in the function log (a paid call must finish inside the platform's time limit).
  const t0 = () => `${new Date().toISOString().slice(11, 23)}`;
  server.onBeforeVerify(async () => console.info(`[x402] ${t0()} verify start`));
  server.onAfterVerify(async () => console.info(`[x402] ${t0()} verify done`));
  server.onBeforeSettle(async () => console.info(`[x402] ${t0()} settle start`));
  server.onAfterSettle(async ({ requirements, result }) => {
    console.info(`[x402] ${t0()} settle done ok=${result.success} tx=${result.transaction}`);
    if (!result.success) return;
    // After the response: the buyer never waits on the ledger post (a serverless call has a hard time limit).
    after(() => postLog(
      "ledger",
      "x402-sale",
      {
        resource: (requirements.extra as Record<string, unknown> | undefined)?.resource ?? null,
        payTo: requirements.payTo,
        payer: result.payer ?? null,
        amount: requirements.amount,
        asset: requirements.asset,
        tx: result.transaction,
        network: result.network,
      },
      process.env,
      // Not the facilitator's key: two back-to-back sends from one key are what stalled paid calls.
      ledgerKeyEnv() ?? facilitatorKeyEnv() ?? "ORACLE_KEY",
      ledgerKeyEnv() ? undefined : (result.transaction as Hex),
    ).catch((err) => console.warn(`[x402] MimirLog ledger: ${(err as Error).message}`)));
  });
  return server;
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** An EVM address to be paid, or null. */
export const payToAddress = (v: string | null | undefined) => (v && EVM_ADDRESS.test(v.trim()) ? v.trim() : null);

/** A route paid in the stake token on X Layer: `usdc` is a decimal amount ("0.01"), paid to `payTo` (an address, or a resolver of one). */
export function usdcRoute(payTo: string | (() => Promise<string>), usdc: string, description: string, resource: string): RouteConfig {
  const [whole, frac = ""] = usdc.split(".");
  const amount = (BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0").slice(0, 6))).toString();
  return {
    accepts: {
      scheme: "exact",
      network: X402_NETWORK,
      payTo,
      // The token's EIP-712 domain rides in `extra`: @x402/evm has no default asset for X Layer.
      price: { amount, asset: chain.usdc.address, extra: { ...chain.usdc.domain, resource } },
      maxTimeoutSeconds: 120,
    },
    description,
    mimeType: "application/json",
    serviceName: "Mimir Markets",
  };
}
