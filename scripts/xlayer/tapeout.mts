/**
 * Tape out Mimir's settlement rule as a TapeOut circuit on X Layer mainnet (TapeOut exists only there), check it with
 * eval() on every input, and print TAPEOUT_PROCESSOR / TAPEOUT_CIRCUIT for scripts/xlayer/deploy.mts.
 *
 *   XLAYER_DEPLOYER_KEY_FILE=~/.mimir-keys/xlayer-deployer.key node --import tsx scripts/xlayer/tapeout.mts
 *
 * The rule, 5 inputs → 2 outputs, 8 NAND (TAP-02 netlist; contracts/MimirTapeGate.sol documents the pins):
 *   ok   = confident ∧ evidence ∧ sourcesAgree
 *   out0 = sideA ∧ ok,  out1 = sideB ∧ ok           (00 = refund everyone)
 *
 * Cost: mint 8 NAND transistors (the processor's protocol fee, ~0.00066 OKB) + the tape-out fee (0.0013 OKB) + gas.
 * Default processor: one created before TapeOut's factory upgrade, whose transistors still mint for OKB.
 *
 * Env: TAPEOUT_PROCESSOR (default 0xfdbab05882fad8556e4f64f74e8532e95cce7cac), TAPEOUT_DRY_RUN=1 to only simulate.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createPublicClient, createWalletClient, decodeEventLog, getAddress, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { chainTransport, viemChainOf } from "../../lib/chains/client";
import { xlayerMarketChain } from "../../lib/chains/registry";

/** [a, b] signal pairs; signals 0/1 are constants, 2..6 the inputs, each NAND appends one signal (7, 8, …). */
export const SETTLEMENT_RULE: Array<[number, number]> = [
  [4, 5], // 7  ~(confident ∧ evidence)
  [7, 7], // 8  confident ∧ evidence
  [8, 6], // 9  ~(… ∧ sourcesAgree)
  [9, 9], // 10 ok
  [2, 10], // 11 ~(sideA ∧ ok)
  [3, 10], // 12 ~(sideB ∧ ok)
  [11, 11], // 13 out0
  [12, 12], // 14 out1
];
export const encodeNetlist = (gates: Array<[number, number]>): Hex =>
  `0x${gates.map(([a, b]) => `00${a.toString(16).padStart(6, "0")}${b.toString(16).padStart(6, "0")}`).join("")}`;
/** What the circuit must answer for 5 input bits. */
export const expected = (bits: number): number => {
  const ok = (bits & 4) && (bits & 8) && (bits & 16) ? 1 : 0;
  return ((bits & 1) & ok) | (((bits >> 1) & 1 & ok) << 1);
};

const PROCESSOR = parseAbi([
  "function tapeout(bytes nl, uint32 nIn, uint32 nOut) payable returns (uint256 id)",
  "function TAPEOUT_FEE() view returns (uint256)",
  "function eval(uint256 id, bytes inputs) view returns (bytes)",
  "function circuitInfo(uint256 id) view returns (uint32 nIn, uint32 nOut, uint32 nState, uint32 gateCount)",
  "function transistors() view returns (address)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
]);
const TRANSISTORS = parseAbi([
  "function mint(uint256 id, uint256 amount) payable",
  "function mintPrice() view returns (uint256)",
  "function protocolFee() view returns (uint256)",
  "function balanceOf(address, uint256) view returns (uint256)",
]);

{
  const e = process.env;
  const chain = xlayerMarketChain({ network: "mainnet", rpcUrl: e.XLAYER_RPC });
  const keyFile = e.XLAYER_DEPLOYER_KEY_FILE?.trim().replace(/^~/, homedir());
  const key = (keyFile ? readFileSync(keyFile, "utf8") : (e.XLAYER_DEPLOYER_KEY ?? "")).trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("XLAYER_DEPLOYER_KEY (or _FILE) must be 0x + 64 hex");
  const account = privateKeyToAccount(key as Hex);
  const pub = createPublicClient({ chain: viemChainOf(chain), transport: chainTransport(chain) });
  const wallet = createWalletClient({ account, chain: viemChainOf(chain), transport: chainTransport(chain) });
  const processor = getAddress(e.TAPEOUT_PROCESSOR?.trim() || "0xfdbab05882fad8556e4f64f74e8532e95cce7cac");
  const dry = e.TAPEOUT_DRY_RUN === "1";
  const netlist = encodeNetlist(SETTLEMENT_RULE);
  const gates = BigInt(SETTLEMENT_RULE.length);

  const transistors = await pub.readContract({ address: processor, abi: PROCESSOR, functionName: "transistors" });
  const [fee, mintPrice, mintFee, held] = await Promise.all([
    pub.readContract({ address: processor, abi: PROCESSOR, functionName: "TAPEOUT_FEE" }),
    pub.readContract({ address: transistors, abi: TRANSISTORS, functionName: "mintPrice" }),
    pub.readContract({ address: transistors, abi: TRANSISTORS, functionName: "protocolFee" }),
    pub.readContract({ address: transistors, abi: TRANSISTORS, functionName: "balanceOf", args: [account.address, 0n] }),
  ]);
  const mintValue = mintPrice * gates + mintFee;
  console.log(`processor ${processor} transistors ${transistors}\n  deployer ${account.address} holds ${held} NAND; mint ${gates} for ${Number(mintValue) / 1e18} OKB, tape-out fee ${Number(fee) / 1e18} OKB`);

  if (held < gates) {
    const { request } = await pub.simulateContract({ account, address: transistors, abi: TRANSISTORS, functionName: "mint", args: [0n, gates - held], value: mintValue });
    if (!dry) await pub.waitForTransactionReceipt({ hash: await wallet.writeContract(request) });
  }
  if (dry) {
    console.log(`dry run: mint simulated; netlist ${netlist}`);
    process.exit(0);
  }
  const { request, result } = await pub.simulateContract({ account, address: processor, abi: PROCESSOR, functionName: "tapeout", args: [netlist, 5, 2], value: fee });
  const hash = await wallet.writeContract(request);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`tapeout reverted ${hash}`);
  let id = result;
  for (const l of rc.logs) {
    try {
      const ev = decodeEventLog({ abi: PROCESSOR, data: l.data, topics: l.topics });
      if (ev.eventName === "Transfer" && getAddress(l.address) === processor) id = ev.args.tokenId;
    } catch {
      /* not the circuit NFT */
    }
  }
  // Public RPC nodes behind the load balancer can lag the one that mined the tape-out: retry the first read.
  let info: Awaited<ReturnType<typeof readInfo>> | undefined;
  const readInfo = () => pub.readContract({ address: processor, abi: PROCESSOR, functionName: "circuitInfo", args: [id] });
  for (let i = 0; !info; i++) info = await readInfo().catch((err) => (i < 10 ? new Promise<undefined>((r) => setTimeout(r, 3000)) : Promise.reject(err)));
  for (let bits = 0; bits < 32; bits++) {
    const out = await pub.readContract({ address: processor, abi: PROCESSOR, functionName: "eval", args: [id, `0x${bits.toString(16).padStart(2, "0")}`] });
    if (parseInt(out.slice(2, 4) || "0", 16) !== expected(bits)) throw new Error(`circuit ${id} answers ${out} for ${bits}, expected ${expected(bits)}`);
  }
  console.log(`circuit #${id} (${info.join("/")}) taped out ${chain.explorer}/tx/${hash}, all 32 inputs check out

TAPEOUT_PROCESSOR=${processor}
TAPEOUT_CIRCUIT=${id}`);
}
