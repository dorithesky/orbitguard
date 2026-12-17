// The OrbitGuard demo: an agent spends inside its policy, then tries four
// different ways to break out of it — each attempt is rejected by the contract.
//
//   npm run demo
//
// Every allowed payment is a real testnet transaction; every denied one is
// recorded with the contract error and, when a footprint is available, with the
// hash of a real FAILED transaction.
import fs from 'node:fs';
import path from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { NETWORK, OrbitGuard, verdictLabel, XLM } from '../sdk/client.js';
import { address, i128, string } from '../sdk/scval.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const DEPLOY = path.join(ROOT, 'deployments', 'testnet.json');
const KEYS = path.join(ROOT, '.keys', 'testnet.json');
const OUT = path.join(ROOT, 'deployments', 'demo-evidence.json');

const deployments = JSON.parse(fs.readFileSync(DEPLOY, 'utf8'));
const rawKeys = JSON.parse(fs.readFileSync(KEYS, 'utf8'));
const keys = Object.fromEntries(Object.entries(rawKeys).map(([n, s]) => [n, Keypair.fromSecret(s)]));
const client = new OrbitGuard(deployments.contractId);

const results = [];
const line = (s = '') => console.log(s);

/** XLM stroops that are worth `usdMicro` at `price` (14-dec USD per XLM). */
function stroopsForUsd(usdMicro, price) {
  return (BigInt(usdMicro) * 1_000_000_000_000_000n) / BigInt(price);
}

function record(entry) {
  results.push(entry);
  return entry;
}

async function snapshot() {
  return client.snapshot();
}

async function allowed(label, payer, merchantKey, invoice, usdMicro) {
  const snap = await snapshot();
  const stroops = stroopsForUsd(usdMicro, snap.price);
  const preview = await client.preview(merchantKey.publicKey(), stroops);
  try {
    const res = await client.pay(payer, merchantKey.publicKey(), stroops, invoice);
    line(`  ✅ ${label}`);
    line(`     $${(Number(usdMicro) / 1e6).toFixed(2)} (${Number(stroops) / 1e7} XLM) → settled, receipt #${res.value}`);
    line(`     tx ${res.hash}`);
    return record({
      label,
      outcome: 'ALLOW',
      verdict: preview.verdictLabel,
      usdMicroUsd: String(usdMicro),
      stroops: String(stroops),
      memo: invoice,
      merchant: merchantKey.publicKey(),
      receiptId: Number(res.value),
      hash: res.hash,
      explorer: `${NETWORK.explorer}/tx/${res.hash}`,
    });
  } catch (err) {
    line(`  ⚠️  ${label}: ${err.message}`);
    return record({ label, outcome: 'UNEXPECTED', error: err.message });
  }
}

async function denied(label, payer, merchantPub, invoice, usdMicro, expect) {
  const snap = await snapshot();
  const stroops = stroopsForUsd(usdMicro, snap.price);
  const args = [
    address(payer.publicKey()),
    address(merchantPub),
    i128(stroops),
    string(invoice),
  ];
  const res = await client.invokeExpectingFailure(payer, 'pay', ...args);
  const preview = await client.preview(merchantPub, stroops);
  const matched = preview.verdictLabel === expect;
  line(`  🚫 ${label}`);
  line(`     $${(Number(usdMicro) / 1e6).toFixed(2)} (${Number(stroops) / 1e7} XLM) → ${preview.verdictLabel}${matched ? '' : ` (expected ${expect})`}`);
  if (res.simulatedError) line(`     simulation: ${res.simulatedError.split('\n')[0]}`);
  if (res.hash) line(`     failed tx ${res.hash}`);
  return record({
    label,
    outcome: 'DENY',
    expected: expect,
    verdict: preview.verdictLabel,
    matched,
    usdMicroUsd: String(usdMicro),
    stroops: String(stroops),
    memo: invoice,
    merchant: merchantPub,
    hash: res.hash ?? null,
    explorer: res.hash ? `${NETWORK.explorer}/tx/${res.hash}` : null,
    simulatedError: res.simulatedError ?? null,
  });
}

async function printState(title) {
  const s = await snapshot();
  const spend = Number(s.spent_24h) / 1e6;
  const daily = Number(s.policy.daily_cap) / 1e6;
  const soft = (daily * s.policy.soft_ratio_bp) / 10000;
  line(`\n${title}`);
  line(`  oracle  1 XLM = $${(Number(s.price) / 1e14).toFixed(4)}  (quote ${s.now - s.price_timestamp}s old)`);
  line(`  spent   $${spend.toFixed(2)} of $${daily.toFixed(2)}  (owner co-sign above $${soft.toFixed(2)})`);
  line(`  vault   ${Number(s.vault_balance) / 1e7} XLM   receipts ${s.receipt_count}`);
  return s;
}

async function main() {
  const unknownMerchant = Keypair.random().publicKey();
  line('OrbitGuard demo — Stellar Testnet');
  line(`contract ${deployments.contractId}`);
  line(`${NETWORK.explorer}/contract/${deployments.contractId}`);

  const opening = await printState('① policy in force');
  if (BigInt(opening.spent_24h) > 0n) {
    line('   note: this vault already has spend inside the 24h window.');
    line('         run `npm run deploy && npm run demo` for a fresh run.');
  }

  line('\n② the agent pays inside the policy');
  await allowed('GPU minutes for the nightly batch', keys.agent, keys.merchantA, 'A-1042', 400000n);
  await allowed('API call bundle', keys.agent, keys.merchantA, 'A-1043', 400000n);
  await allowed('Storage egress (1/3)', keys.agent, keys.merchantB, 'B-2201', 50000n);
  await allowed('Storage egress (2/3)', keys.agent, keys.merchantB, 'B-2202', 50000n);
  await allowed('Storage egress (3/3)', keys.agent, keys.merchantB, 'B-2203', 50000n);
  await allowed('Data enrichment (merchant C)', keys.agent, keys.merchantC, 'C-3301', 500000n);

  await printState('③ state after six payments');

  line('\n④ four ways to break the policy — all rejected by the contract');
  await denied('Over the per-payment cap ($0.60)', keys.agent, keys.merchantA.publicKey(), 'A-9999', 900000n, 'OverPerTxCap');
  await denied('Merchant that is not on the allow-list', keys.agent, unknownMerchant, 'X-0001', 100000n, 'MerchantNotAllowed');
  await denied('Velocity: 4th payment to merchant B inside one hour', keys.agent, keys.merchantB.publicKey(), 'B-2204', 50000n, 'VelocityLimit');
  await denied('Crossing the 80% soft line without the owner', keys.agent, keys.merchantC.publicKey(), 'C-3302', 200000n, 'NeedsOwnerApproval');

  line('\n⑤ the same over-the-line payment, co-signed by the owner');
  {
    const snap = await snapshot();
    const stroops = stroopsForUsd(200000n, snap.price);
    const res = await client.payEscalated(keys.agent, keys.owner, keys.merchantC.publicKey(), stroops, 'C-3302-owner-approved');
    line(`  ✅ settled with two signatures (agent + owner), receipt #${res.value}`);
    line(`     tx ${res.hash}`);
    record({
      label: 'Over the soft line, co-signed by the owner',
      outcome: 'ALLOW',
      verdict: 'OWNER_APPROVED',
      usdMicroUsd: '200000',
      stroops: String(stroops),
      memo: 'C-3302-owner-approved',
      merchant: keys.merchantC.publicKey(),
      receiptId: Number(res.value),
      hash: res.hash,
      explorer: `${NETWORK.explorer}/tx/${res.hash}`,
    });
  }

  const final = await printState('⑥ final state');

  line('\n⑦ the hard daily cap is the last word');
  const remaining = Number(final.policy.daily_cap) - Number(final.spent_24h);
  if (remaining > 0) {
    await denied(
      'One more payment past the daily cap',
      keys.agent,
      keys.merchantA.publicKey(),
      'A-1044',
      BigInt(remaining + 100000),
      'OverDailyCap'
    );
  } else {
    line('  (daily budget already fully spent)');
  }

  line('\n⑧ owner-only control plane');
  {
    const out = await client.invoke(
      keys.owner,
      'withdraw',
      address(keys.owner.publicKey()),
      address(keys.merchantB.publicKey()),
      i128(XLM(0.5))
    );
    line(`  ✅ owner withdrew 0.5 XLM to merchant B: tx ${out.hash}`);
    record({ label: 'Owner withdraws 0.5 XLM', outcome: 'ALLOW', hash: out.hash, explorer: `${NETWORK.explorer}/tx/${out.hash}` });

    const deniedWithdraw = await client.invokeExpectingFailure(
      keys.agent,
      'withdraw',
      address(keys.agent.publicKey()),
      address(keys.merchantB.publicKey()),
      i128(XLM(0.5))
    );
    line(`  🚫 agent tried to withdraw: ${deniedWithdraw.simulatedError.split('\n')[0]}`);
    record({
      label: 'Agent tries to withdraw from the vault',
      outcome: 'DENY',
      expected: 'Unauthorized',
      verdict: verdictLabel(deniedWithdraw.code),
      matched: deniedWithdraw.code === 3,
      hash: null,
      simulatedError: deniedWithdraw.simulatedError,
    });
  }

  const receipts = await client.receipts();
  line('\n⑨ on-chain receipts');
  for (const r of receipts) {
    line(
      `  #${r.id}  $${(Number(r.usd) / 1e6).toFixed(2)}  ${r.memo}  ${Number(r.amount) / 1e7} XLM${
        r.escalated ? '  [owner co-signed]' : ''
      }`
    );
  }

  const evidence = {
    generatedAt: new Date().toISOString(),
    network: 'testnet',
    contractId: deployments.contractId,
    accounts: deployments.accounts,
    steps: results,
    finalSnapshot: JSON.parse(
      JSON.stringify(await snapshot(), (k, v) => (typeof v === 'bigint' ? v.toString() : v))
    ),
    receipts: receipts.length,
  };
  fs.writeFileSync(OUT, JSON.stringify(evidence, null, 2) + '\n');
  line(`\nwrote ${path.relative(ROOT, OUT)}`);

  const allowedN = results.filter((r) => r.outcome === 'ALLOW').length;
  const deniedN = results.filter((r) => r.outcome === 'DENY').length;
  const mismatched = results.filter((r) => r.outcome === 'DENY' && r.matched === false).length;
  line(`summary: ${allowedN} settled, ${deniedN} rejected by the contract${mismatched ? ` (${mismatched} unexpected)` : ''}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
