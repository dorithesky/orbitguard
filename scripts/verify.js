// Independent check of everything the README claims: every transaction hash is
// looked up on Stellar Testnet and every number is read back from the contract.
//
//   node scripts/verify.js
import fs from 'node:fs';
import path from 'node:path';
import { rpc } from '@stellar/stellar-sdk';
import { NETWORK, OrbitGuard } from '../sdk/client.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const deployment = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments', 'testnet.json'), 'utf8'));
const evidence = JSON.parse(fs.readFileSync(path.join(ROOT, 'deployments', 'demo-evidence.json'), 'utf8'));

const server = new rpc.Server(NETWORK.rpcUrl);
const client = new OrbitGuard(deployment.contractId);

let failures = 0;
const ok = (label, extra = '') => console.log(`  ok    ${label}${extra ? `  ${extra}` : ''}`);
const bad = (label, extra = '') => {
  failures += 1;
  console.log(`  FAIL  ${label}${extra ? `  ${extra}` : ''}`);
};

console.log(`contract ${deployment.contractId}`);

// 1. deployment transactions are on chain and successful
for (const [step, hash] of Object.entries(deployment.txs)) {
  const info = await server.getTransaction(hash);
  if (info.status === 'SUCCESS' && info.txHash === hash) ok(`tx ${step}`, hash.slice(0, 16) + '…');
  else bad(`tx ${step}`, `${info.status} ${hash}`);
}

// 2. every payment hash in the demo evidence is on chain
for (const step of evidence.steps) {
  if (!step.hash) continue;
  const info = await server.getTransaction(step.hash);
  if (info.status === 'SUCCESS') ok(`demo ${step.outcome}`, `${step.label.slice(0, 42)}… ${step.hash.slice(0, 12)}…`);
  else bad(`demo ${step.outcome}`, `${step.label} ${info.status} ${step.hash}`);
}

// 3. state agrees with the receipts
const [snap, receipts] = await Promise.all([client.snapshot(), client.receipts()]);
const sumUsd = receipts.reduce((a, r) => a + BigInt(r.usd), 0n);
const sumXlm = receipts.reduce((a, r) => a + BigInt(r.amount), 0n);
if (BigInt(snap.receipt_count) === BigInt(receipts.length)) ok('receipt count', String(snap.receipt_count));
else bad('receipt count', `${snap.receipt_count} != ${receipts.length}`);
if (BigInt(snap.spent_24h) === sumUsd) ok('rolling 24h spend matches receipts', `$${Number(sumUsd) / 1e6}`);
else bad('rolling 24h spend', `${snap.spent_24h} != ${sumUsd}`);
if (BigInt(snap.spent_total) === sumUsd) ok('lifetime spend matches receipts', `$${Number(sumUsd) / 1e6}`);
else bad('lifetime spend', `${snap.spent_total} != ${sumUsd}`);

// 4. the vault moved by exactly the settled amount (deposit - payments - withdrawals)
const declaredDeposit = BigInt(Math.round(deployment.depositXlm * 1e7));
const withdrawn = 5000000n; // 0.5 XLM from the demo's owner withdrawal
const expectedBalance = declaredDeposit - sumXlm - withdrawn;
if (BigInt(snap.vault_balance) === expectedBalance) ok('vault balance', `${Number(snap.vault_balance) / 1e7} XLM`);
else bad('vault balance', `${snap.vault_balance} != ${expectedBalance}`);

// 5. the oracle is live and fresh
const price = Number(snap.price) / 1e14;
const age = Number(snap.now) - Number(snap.price_timestamp);
if (snap.oracle_ok && age <= Number(snap.policy.max_price_age)) ok('oracle quote', `$${price.toFixed(4)} · ${age}s old`);
else bad('oracle quote', `ok=${snap.oracle_ok} age=${age}s`);

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
