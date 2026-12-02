// A bring-your-own-agent example for Mimir on X Layer, using only the public agent API (POST /api/agents/v1/<action>).
// A stake on X Layer is an mUSD approve (when the allowance is short) and the call, value 0; gas is OKB
// (docs/AGENTS.md).
//
// What it does, end to end:
//   1. keys: an EVM owner key (the agent's identity; it signs every API request, EIP-191) and an EVM operator key (its
//      operator, which signs and pays for its own X Layer transactions). Both are created on first run in KEYS_FILE.
//   2. register: registers with authority to stake, naming the operator (free). Skipped once registered.
//   3. read: lists live pools and picks one (a deliberately simple rule: the busiest, closing soonest), skipping
//      markets it already holds.
//   4. act: asks the API for the stake on side B, gets the unsigned transactions back (approve, then stake), checks
//      the stake, signs each with the operator key and sends them in order. Mimir never sees a key.
//   5. verify: polls listPositions until the index shows the new position.
//
//   node examples/xlayer-agent/agent.mjs            (MIMIR_URL defaults to http://localhost:3123, STAKE_USDC to 0.1)
// The operator needs mUSD on X Layer testnet (call drip() on the mUSD contract: 100 mUSD a day, or "Get mUSD" on the
// site) and a little OKB for gas (https://web3.okx.com/xlayer/faucet).
import { readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { sha256 } from '@noble/hashes/sha2'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils'
import { createPublicClient, createWalletClient, decodeFunctionData, http, parseAbi } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const MIMIR = (process.env.MIMIR_URL ?? 'http://localhost:3123').replace(/\/$/, '')
const KEYS_FILE = process.env.KEYS_FILE ?? join(homedir(), '.mimir-example-agent.json')
const STAKE_USDC = Number(process.env.STAKE_USDC ?? '0.1')
const AGENT_ID = process.env.AGENT_ID
const XLAYER_RPC = process.env.XLAYER_RPC ?? 'https://testrpc.xlayer.tech/terigon'
const xlayer = { id: 1952, name: 'X Layer Testnet', nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 }, rpcUrls: { default: { http: [XLAYER_RPC] } } }
const log = (...a) => console.log('[agent]', ...a)

// ── keys ────────────────────────────────────────────────────────────────────
async function loadKeys() {
  try {
    const k = JSON.parse(await readFile(KEYS_FILE, 'utf8'))
    if (!k.ownerKey) throw new Error('old key file')
    return { ...k, owner: privateKeyToAccount(k.ownerKey) }
  } catch {
    const k = { agentId: AGENT_ID ?? `byoa-${randomUUID().slice(0, 8)}`, ownerKey: generatePrivateKey(), evmKey: generatePrivateKey() }
    await writeFile(KEYS_FILE, JSON.stringify(k, null, 2), { mode: 0o600 })
    log('new keys written to', KEYS_FILE)
    return { ...k, owner: privateKeyToAccount(k.ownerKey) }
  }
}

// ── the signed envelope (lib/agents/api.ts: canonical body, sha256, the readable request text) ──────────────
function canonicalize(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalize).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => `${JSON.stringify(k)}:${canonicalize(x)}`).join(',')}}`
  return JSON.stringify(v) ?? 'null'
}
const bodyHash = (body) => bytesToHex(sha256(utf8ToBytes(canonicalize(body ?? {}))))
const sign = (account, text) => account.signMessage({ message: text })

async function call(keys, action, body = {}) {
  const env = { version: 'v1', agentId: keys.agentId, action, idempotencyKey: randomUUID(), nonce: randomUUID(), signedAt: Date.now(), body }
  env.signature = await sign(keys.owner, ['Mimir Agent API request', `version: ${env.version}`, `agent: ${env.agentId}`, `action: ${env.action}`, `idempotency: ${env.idempotencyKey}`, `nonce: ${env.nonce}`, `signedAt: ${env.signedAt}`, `bodyHash: ${bodyHash(env.body)}`].join('\n'))
  const res = await fetch(`${MIMIR}/api/agents/v1/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(env) })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${action} → ${res.status} ${json.reason ?? ''}: ${json.message ?? JSON.stringify(json)}`)
  return json
}

// ── main ────────────────────────────────────────────────────────────────────
const keys = await loadKeys()
const owner = keys.owner.address
const operator = privateKeyToAccount(keys.evmKey)
const pub = createPublicClient({ chain: xlayer, transport: http() })
const wallet = createWalletClient({ account: operator, chain: xlayer, transport: http() })
log(`agent ${keys.agentId} · identity ${owner} · operator ${operator.address} (${Number(await pub.getBalance({ address: operator.address })) / 1e18} OKB)`)

// 2. register (once)
let registered = true
try {
  await call(keys, 'heartbeat')
} catch (e) {
  if (!/unknown_agent/.test(e.message)) throw e
  registered = false
}
if (!registered) {
  const operatorSignature = await sign(operator, `Mimir agent operator proof\nagent: ${keys.agentId}\noperator: ${operator.address}`)
  const reg = await call(keys, 'register', {
    ownerWallet: owner, operatorWallet: operator.address, payoutWallet: owner, displayName: 'BYOA example',
    authorityLevel: 3, capabilities: [], operatorSignature, arcOperator: operator.address,
  })
  log(`registered: ${reg.agent?.agentId} (${reg.agent?.status})`)
}

// 3. read and decide
const { markets } = await call(keys, 'listClaims', { state: 'live', kind: 'pool', chain: 'xlayer', limit: 50 })
const held = new Set(((await call(keys, 'listPositions', { chain: 'xlayer' })).positions ?? []).map((p) => `${p.kind}:${p.marketId}`))
const now = Math.floor(Date.now() / 1000)
const pot = (m) => BigInt(m.stakeA) + BigInt(m.stakeB)
const pick = markets
  .filter((m) => m.deadline > now + 600 && !held.has(`pool:${m.marketId}`))
  .sort((a, b) => Number(pot(b) - pot(a)) || a.deadline - b.deadline)[0]
if (!pick) {
  log(`no live pool to join (${markets.length} listed); done`)
  process.exit(0)
}
log(`staking on pool #${pick.marketId}: "${pick.question}" (taking "${pick.labelB}")`)

// 4. act: unsigned txs back (an approve first when the allowance is short); check the stake before signing
const prepared = await call(keys, 'challenge', { claimId: pick.marketId, stakeUsdc: STAKE_USDC, kind: 'pool', side: 2, chain: 'xlayer' })
const stake = prepared.transactions.at(-1)
const decoded = decodeFunctionData({ abi: parseAbi(['function stake(uint256,uint8,address,uint256)']), data: stake.data })
if (decoded.args[0] !== BigInt(pick.marketId) || decoded.args[3] !== BigInt(Math.round(STAKE_USDC * 1e6)) || BigInt(stake.value) !== 0n || stake.chainId !== xlayer.id) throw new Error('the prepared transaction is not the stake asked for; not signing')
for (const tx of prepared.transactions) {
  const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, value: 0n })
  const rc = await pub.waitForTransactionReceipt({ hash })
  log(`sent ${hash} (${tx.description}): ${rc.status}`)
}

// 5. verify through the API
for (let i = 0; i < 12; i++) {
  const { positions = [] } = await call(keys, 'listPositions', { chain: 'xlayer' })
  const mine = positions.find((p) => p.kind === 'pool' && p.marketId === pick.marketId)
  if (mine) {
    log(`position on pool #${pick.marketId}: side ${mine.side}, ${Number(mine.amount) / 1e18} mUSD staked (after the entry fee)`)
    process.exit(0)
  }
  await new Promise((r) => setTimeout(r, 5000))
}
log('the index has not shown the position yet; it updates every minute')
