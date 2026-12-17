// Deploy OrbitGuard to Stellar Testnet and seed it with a real policy.
//
//   npm run build:wasm && npm run deploy
//
// Writes deployments/testnet.json with every id and hash the README quotes.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { Deployer, NATIVE_SAC, NETWORK, REFLECTOR_CEX, OrbitGuard, XLM } from '../sdk/client.js';
import { address, i128, policy } from '../sdk/scval.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const KEYS = path.join(ROOT, '.keys', 'testnet.json');
const OUT = path.join(ROOT, 'deployments', 'testnet.json');
const WASM = path.join(ROOT, 'contracts', 'target', 'wasm32v1-none', 'release', 'orbitguard_policy.wasm');

const POLICY_USD = {
  perTxCapUsd: 600000n, // $0.60 per payment
  dailyCapUsd: 2000000n, // $2.00 rolling 24h
  softRatioBp: 8000, // owner co-sign above 80% ($1.60)
  velocityMax: 3, // max 3 payments per merchant per hour
  maxPriceAge: 900, // oracle quote must be < 15 min old
  expiry: 0,
  paused: false,
};

const ROLES = ['owner', 'agent', 'merchantA', 'merchantB', 'merchantC'];

function loadOrCreateKeys() {
  const raw = fs.existsSync(KEYS) ? JSON.parse(fs.readFileSync(KEYS, 'utf8')) : {};
  let changed = false;
  for (const role of ROLES) {
    if (!raw[role]) {
      raw[role] = Keypair.random().secret();
      changed = true;
    }
  }
  if (changed) {
    fs.mkdirSync(path.dirname(KEYS), { recursive: true });
    fs.writeFileSync(KEYS, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
  }
  return raw;
}

async function fund(publicKey) {
  const res = await fetch(`${NETWORK.friendbot}/?addr=${encodeURIComponent(publicKey)}`);
  const body = await res.json().catch(() => ({}));
  const already = JSON.stringify(body).includes('already funded');
  if (!res.ok && !already) throw new Error(`friendbot ${res.status}: ${JSON.stringify(body)}`);
  return already ? 'already funded' : 'funded';
}

async function main() {
  if (!fs.existsSync(WASM)) {
    throw new Error(`missing wasm at ${WASM} — run: npm run build:wasm`);
  }
  const raw = loadOrCreateKeys();
  const keys = Object.fromEntries(Object.entries(raw).map(([n, s]) => [n, Keypair.fromSecret(s)]));

  for (const [name, kp] of Object.entries(keys)) {
    const state = await fund(kp.publicKey());
    console.log(`friendbot ${name.padEnd(9)} ${kp.publicKey().slice(0, 8)}… ${state}`);
  }

  const wasm = fs.readFileSync(WASM);
  const wasmHashHex = crypto.createHash('sha256').update(wasm).digest('hex');
  console.log(`wasm ${(wasm.length / 1024).toFixed(1)} KB  sha256 ${wasmHashHex}`);

  const owner = keys.owner;
  const deployer = new Deployer(owner);
  console.log('uploading wasm…');
  const upload = await deployer.uploadWasm(wasm);
  console.log(`  upload tx ${upload.txHash ?? upload.hash}`);

  const salt = crypto.randomBytes(32);
  console.log('deploying contract…');
  const { contractId, hash: deployHash } = await deployer.createContract(Buffer.from(wasmHashHex, 'hex'), salt);
  console.log(`  contract ${contractId}`);
  console.log(`  deploy tx ${deployHash}`);

  const client = new OrbitGuard(contractId);
  const txs = { upload: upload.txHash ?? upload.hash, deploy: deployHash };

  const init = await client.invoke(owner, 'initialize', ...addressArgs(owner.publicKey(), NATIVE_SAC, REFLECTOR_CEX));
  txs.initialize = init.hash;
  console.log(`  initialize tx ${init.hash}`);

  const setAgent = await client.invoke(owner, 'set_agent', ...addressArgs(owner.publicKey(), keys.agent.publicKey()));
  txs.set_agent = setAgent.hash;
  console.log(`  set_agent tx ${setAgent.hash}`);

  const policyVal = policy({
    ...POLICY_USD,
    merchants: [keys.merchantA.publicKey(), keys.merchantB.publicKey(), keys.merchantC.publicKey()],
  });
  const setPolicy = await client.invoke(owner, 'set_policy', ...addressArgs(owner.publicKey()).concat(policyVal));
  txs.set_policy = setPolicy.hash;
  console.log(`  set_policy tx ${setPolicy.hash}`);

  const deposit = await client.invoke(owner, 'deposit', ...addressArgs(owner.publicKey()).concat(enc_i128(XLM(200))));
  txs.deposit = deposit.hash;
  console.log(`  deposit tx ${deposit.hash}`);

  const snapshot = await client.snapshot();
  const deployments = {
    network: 'testnet',
    rpcUrl: NETWORK.rpcUrl,
    horizonUrl: NETWORK.horizonUrl,
    explorer: NETWORK.explorer,
    contractId,
    wasmHash: wasmHashHex,
    wasmBytes: wasm.length,
    deploySalt: salt.toString('hex'),
    token: NATIVE_SAC,
    oracle: { provider: 'Reflector (SEP-40 CEX/DEX pulse)', contractId: REFLECTOR_CEX, asset: 'XLM' },
    accounts: {
      owner: owner.publicKey(),
      agent: keys.agent.publicKey(),
      merchantA: keys.merchantA.publicKey(),
      merchantB: keys.merchantB.publicKey(),
      merchantC: keys.merchantC.publicKey(),
    },
    policy: {
      perTxCapMicroUsd: Number(POLICY_USD.perTxCapUsd),
      dailyCapMicroUsd: Number(POLICY_USD.dailyCapUsd),
      softRatioBp: POLICY_USD.softRatioBp,
      velocityMax: POLICY_USD.velocityMax,
      maxPriceAgeSecs: POLICY_USD.maxPriceAge,
    },
    depositXlm: 200,
    txs,
    deployedAt: new Date().toISOString(),
    snapshot: serialise(snapshot),
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(deployments, null, 2) + '\n');
  console.log(`\nwrote ${path.relative(ROOT, OUT)}`);
  console.log(`vault balance: ${Number(snapshot.vault_balance) / 1e7} XLM`);
}

const addressArgs = (...xs) => xs.map((x) => address(x));
const enc_i128 = (v) => i128(v);

function serialise(v) {
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) return v.map(serialise);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, serialise(x)]));
  }
  return v;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
