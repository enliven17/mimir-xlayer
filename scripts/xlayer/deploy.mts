/**
 * Deploy Mimir on X Layer (testnet 1952 by default): mUSD (MimirUSD, the play-money stake token with a faucet),
 * MimirLog (the audit trail), MimirFees and MimirPoolErc20, and on mainnet MimirTapeGate (the TapeOut settlement
 * circuit the oracle proposes through). Prints the env lines for the site and the backend.
 *
 *   forge build
 *   XLAYER_DEPLOYER_KEY_FILE=~/.mimir-keys/xlayer-deployer.key ORACLE_ADDRESS=0x… node --import tsx scripts/xlayer/deploy.mts
 *
 * Env:
 *   XLAYER_DEPLOYER_KEY / XLAYER_DEPLOYER_KEY_FILE  key (0x + 64 hex) with OKB for gas; owns every contract
 *   ORACLE_ADDRESS        the settlement key's address (never the owner, arbiter or fee recipient)
 *   XLAYER_NETWORK        testnet (default here) | mainnet (also needs XLAYER_CONFIRM_MAINNET=1)
 *   XLAYER_RPC            default OKX's public RPCs
 *   XLAYER_OWNER / XLAYER_ARBITER / XLAYER_FEE_RECIPIENT / XLAYER_FEE_SIGNER   default the deployer
 *   XLAYER_DISPUTE_WINDOW seconds, default 3600 (the contracts allow short windows on X Layer: mUSD has no value)
 *   XLAYER_MIN_STAKE      mUSD, default 0.1
 *   LOG_WRITERS           extra MimirLog writers, comma separated (the x402 facilitator); the oracle is always added
 *   TAPEOUT_PROCESSOR + TAPEOUT_CIRCUIT   deploy MimirTapeGate and make it the pool's oracle (mainnet: TapeOut exists
 *                         only there); the oracle key then proposes through the gate
 *   Reuse instead of deploying: MIMIR_USDC_ADDRESS, MIMIR_LOG_ADDRESS, MIMIR_FEES_ADDRESS, MIMIR_POOL_ADDRESS
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, encodeDeployData, getAddress, isAddress, parseUnits, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { chainTransport, viemChainOf } from "../../lib/chains/client";
import { xlayerMarketChain } from "../../lib/chains/registry";

const e = process.env;
const root = fileURLToPath(new URL("../../", import.meta.url));
const chain = xlayerMarketChain({ network: e.XLAYER_NETWORK ?? "testnet", rpcUrl: e.XLAYER_RPC });
const mainnet = chain.network === "mainnet";
if (mainnet && e.XLAYER_CONFIRM_MAINNET !== "1") throw new Error("mainnet deploy: set XLAYER_CONFIRM_MAINNET=1");

const keyFile = e.XLAYER_DEPLOYER_KEY_FILE?.trim().replace(/^~/, homedir());
const key = (keyFile ? readFileSync(keyFile, "utf8") : (e.XLAYER_DEPLOYER_KEY ?? "")).trim();
if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("XLAYER_DEPLOYER_KEY (or XLAYER_DEPLOYER_KEY_FILE) must be 0x + 64 hex");
const account = privateKeyToAccount(key as Hex);

const role = (name: string, fallback: Address): Address => {
  const v = e[name]?.trim();
  if (!v) return fallback;
  if (!isAddress(v, { strict: false })) throw new Error(`${name} is not an address`);
  return getAddress(v);
};
const oracleRaw = e.ORACLE_ADDRESS?.trim();
if (!oracleRaw || !isAddress(oracleRaw, { strict: false })) throw new Error("ORACLE_ADDRESS must be set");
const oracle = getAddress(oracleRaw);
const owner = role("XLAYER_OWNER", account.address);
const arbiter = role("XLAYER_ARBITER", owner);
const feeTo = role("XLAYER_FEE_RECIPIENT", account.address);
const feeSigner = role("XLAYER_FEE_SIGNER", account.address);
if ([owner, arbiter, feeTo].includes(oracle)) throw new Error("the oracle may not also be the owner, arbiter or fee recipient");

const window = BigInt(e.XLAYER_DISPUTE_WINDOW ?? 3600);
if (window < 0n || window > 7n * 86400n) throw new Error("XLAYER_DISPUTE_WINDOW must be 0..604800 seconds");
const minStakeText = (e.XLAYER_MIN_STAKE ?? "0.1").trim();
if (!/^\d+(\.\d{1,6})?$/.test(minStakeText)) throw new Error("XLAYER_MIN_STAKE must be like 0.1");
const minStake = parseUnits(minStakeText, 6);

const viemChain = viemChainOf(chain);
const transport = chainTransport(chain);
const pub = createPublicClient({ chain: viemChain, transport });
const wallet = createWalletClient({ account, chain: viemChain, transport });
if ((await pub.getChainId()) !== chain.chainId) throw new Error(`RPC is not ${chain.name} (${chain.chainId})`);

const bal = await pub.getBalance({ address: account.address });
console.log(`${chain.name}: deployer ${account.address} (${Number(bal) / 1e18} OKB)
  owner ${owner}  arbiter ${arbiter}  oracle ${oracle}  fees to ${feeTo}  fee signer ${feeSigner}
  window ${window}s  min stake ${minStakeText} mUSD`);
if (bal === 0n) throw new Error(`the deployer has no OKB on ${chain.name}`);

type Artifact = { abi: Abi; bytecode: { object: Hex }; deployedBytecode?: { object: string } };
const art = (n: string): Artifact => JSON.parse(readFileSync(join(root, `forge-out/${n}.sol/${n}.json`), "utf8"));
const EIP170 = 24_576;

const deploy = async (name: string, args: unknown[]) => {
  const a = art(name);
  const runtime = ((a.deployedBytecode?.object.length ?? 2) - 2) / 2;
  if (runtime > EIP170) throw new Error(`${name} runtime is ${runtime} bytes, over EIP-170 (${EIP170})`);
  const hash = await wallet.sendTransaction({ data: encodeDeployData({ abi: a.abi, bytecode: a.bytecode.object, args }) });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (rc.status !== "success" || !rc.contractAddress) throw new Error(`${name} deploy failed ${hash}`);
  console.log(`  ${name} ${rc.contractAddress} block ${rc.blockNumber}  ${chain.explorer}/tx/${hash}`);
  return { address: getAddress(rc.contractAddress), block: rc.blockNumber, abi: a.abi };
};
const reuse = (envName: string, name: string) => {
  const v = e[envName]?.trim();
  return v ? { address: getAddress(v), block: 0n, abi: art(name).abi } : null;
};
const send = async (to: Address, abi: Abi, functionName: string, args: unknown[]) => {
  const hash = await wallet.writeContract({ address: to, abi, functionName, args });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (rc.status !== "success") throw new Error(`${functionName} on ${to} reverted ${hash}`);
};

const musd = reuse("MIMIR_USDC_ADDRESS", "MimirUSD") ?? (await deploy("MimirUSD", []));
const log = reuse("MIMIR_LOG_ADDRESS", "MimirLog") ?? (await deploy("MimirLog", []));
const fees = reuse("MIMIR_FEES_ADDRESS", "MimirFees") ?? (await deploy("MimirFees", [owner, feeSigner]));

// With TapeOut configured the pool's oracle is the gate, and the oracle key proposes through it.
const processor = e.TAPEOUT_PROCESSOR?.trim();
const circuit = e.TAPEOUT_CIRCUIT?.trim();
const gate = processor && circuit ? await deploy("MimirTapeGate", [owner, oracle, getAddress(processor), BigInt(circuit)]) : null;
const poolOracle = gate?.address ?? oracle;
const pool = reuse("MIMIR_POOL_ADDRESS", "MimirPoolErc20") ?? (await deploy("MimirPoolErc20", [owner, arbiter, poolOracle, feeTo, fees.address, window, minStake, musd.address]));
if (gate) await send(gate.address, gate.abi, "setPool", [pool.address]);

// The oracle (and any extra writers) may post to the audit trail.
const writers = [oracle, ...(e.LOG_WRITERS ?? "").split(",").map((w) => w.trim()).filter(Boolean).map((w) => getAddress(w))];
for (const w of writers) {
  const allowed = await pub.readContract({ address: log.address, abi: log.abi, functionName: "writer", args: [w] });
  if (!allowed) await send(log.address, log.abi, "setWriter", [w, true]);
}

const [u, f, m] = await Promise.all((["usdc", "fees", "MIN_STAKE"] as const).map((fn) => pub.readContract({ address: pool.address, abi: pool.abi, functionName: fn })));
if (getAddress(u as string) !== musd.address || getAddress(f as string) !== fees.address || m !== minStake) {
  throw new Error(`${pool.address} reads usdc ${u}, fees ${f}, min stake ${m}: not what was deployed`);
}
const blocks = [musd.block, log.block, fees.block, pool.block].filter((b) => b > 0n);
const fromBlock = blocks.length ? blocks.reduce((a, b) => (b < a ? b : a)) : 0n;

const lines = (p: string) => `${p}MIMIR_USDC_ADDRESS=${musd.address}
${p}MIMIR_USDC_SYMBOL=mUSD
${p}MIMIR_LOG_ADDRESS=${log.address}
${p}MIMIR_FEES_ADDRESS=${fees.address}
${p}MIMIR_POOL_ADDRESS=${pool.address}${gate ? `\n${p}MIMIR_TAPE_GATE_ADDRESS=${gate.address}` : ""}
${p}MIMIR_FROM_BLOCK=${fromBlock}
${p}MIMIR_MIN_STAKE=${minStakeText}`;
console.log(`
# Site (.env.local / Vercel): lib/chains/registry.ts
NEXT_PUBLIC_XLAYER_NETWORK=${chain.network}
NEXT_PUBLIC_ORACLE_ADDRESS=${oracle}
${lines("NEXT_PUBLIC_")}

# Backend (npx convex env set …)
XLAYER_NETWORK=${chain.network}
${lines("")}`);
