// Dashboard for a live OrbitGuard deployment. Everything below is read from
// Stellar Testnet through Soroban RPC — no backend, no mock data.
import { Keypair } from '@stellar/stellar-sdk';
import { NETWORK, OrbitGuard, verdictLabel } from '../sdk/client.js';
import { DEPLOYMENT } from './config.js';

const $ = (id) => document.getElementById(id);

const client = new OrbitGuard(DEPLOYMENT.contractId);
const explorer = DEPLOYMENT.explorer ?? NETWORK.explorer;

const fmtUsd = (micro) => `$${(Number(micro) / 1e6).toFixed(2)}`;
const fmtXlm = (stroops) => `${(Number(stroops) / 1e7).toFixed(2)}`;
const short = (addr) => (addr ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : '—');

const VERDICT_COPY = {
  0: { kind: 'allow', title: 'Allowed', detail: 'This payment fits every rule and would settle now.' },
  10: {
    kind: 'warn',
    title: 'Owner co-sign required',
    detail: 'Inside the hard cap but past the soft line: the owner has to sign this payment too.',
  },
  4: { kind: 'deny', title: 'Policy paused', detail: 'The owner paused the policy; nothing settles.' },
  5: { kind: 'deny', title: 'Policy expired', detail: 'The policy expired and must be renewed.' },
  6: { kind: 'deny', title: 'Merchant not allowed', detail: 'This address is not on the allow-list.' },
  7: { kind: 'deny', title: 'Amount not positive', detail: 'Zero-value payments are rejected.' },
  8: { kind: 'deny', title: 'Over the per-payment cap', detail: 'The single-payment cap blocks this amount.' },
  9: { kind: 'deny', title: 'Over the daily cap', detail: 'The rolling 24h budget has no room left for it.' },
  11: { kind: 'deny', title: 'Too many payments to this merchant', detail: 'The hourly velocity limit for this merchant is used up.' },
  12: { kind: 'deny', title: 'Oracle price is stale', detail: 'Payments fail closed until the oracle quote is fresh again.' },
  13: { kind: 'deny', title: 'No price available', detail: 'The oracle returned no XLM price, so the USD value cannot be computed.' },
  14: { kind: 'deny', title: 'Vault balance too low', detail: 'The vault does not hold enough XLM for this payment.' },
};

const merchantLabels = {
  [DEPLOYMENT.accounts.merchantA]: 'merchantA · GPU + API vendor',
  [DEPLOYMENT.accounts.merchantB]: 'merchantB · storage vendor',
  [DEPLOYMENT.accounts.merchantC]: 'merchantC · data vendor',
};

let state = null;

function setStatus(kind, text) {
  const dot = $('status-dot');
  dot.className = `dot ${kind}`;
  $('status-text').textContent = text;
}

function renderRules(snap) {
  const p = snap.policy;
  const dailyUsd = Number(p.daily_cap) / 1e6;
  const softUsd = (dailyUsd * p.soft_ratio_bp) / 10000;
  const rows = [
    ['Per payment', fmtUsd(p.per_tx_cap)],
    ['Rolling 24h budget', fmtUsd(p.daily_cap)],
    ['Owner co-sign above', fmtUsd(Math.round(softUsd * 1e6))],
    ['Velocity', `${p.velocity_max} / merchant / hour`],
    ['Oracle freshness', `${p.max_price_age}s`],
    ['Expiry', p.expiry ? new Date(Number(p.expiry) * 1000).toISOString().slice(0, 10) : 'never'],
    ['State', p.paused ? 'paused' : 'active'],
    ['Allow-listed merchants', String(p.merchants.length)],
  ];
  $('rules').innerHTML = rows
    .map(([k, v], i) => `<dt>${k}</dt><dd class="${i === 2 ? 'hot' : ''}">${v}</dd>`)
    .join('');

  const parties = [
    ['owner', snap.owner, 'signs policy + co-signs'],
    ['agent', snap.agent, 'spends inside policy'],
    ...p.merchants.map((m, i) => [`merchant ${String.fromCharCode(65 + i)}`, m, 'receives payments']),
  ];
  $('parties').innerHTML = parties
    .map(
      ([role, addr, note]) => `<li><span>${role}</span><span><code>${short(addr)}</code> <span class="tag-pill">${note}</span></span></li>`
    )
    .join('');
}

function renderMetrics(snap, receipts) {
  const price = Number(snap.price) / 1e14;
  const age = Number(snap.now) - Number(snap.price_timestamp);
  $('vault-xlm').textContent = fmtXlm(snap.vault_balance);
  $('vault-usd').textContent = snap.oracle_ok ? `≈ ${fmtUsd(Math.round((Number(snap.vault_balance) * price / 1e7) * 1e6))}` : '—';

  const spent = Number(snap.spent_24h);
  const daily = Number(snap.policy.daily_cap);
  const soft = (daily * snap.policy.soft_ratio_bp) / 10000;
  $('spent-usd').textContent = fmtUsd(spent);
  $('daily-usd').textContent = fmtUsd(daily);
  $('spend-bar').style.width = `${Math.min(100, (spent / daily) * 100).toFixed(1)}%`;
  $('soft-marker').style.left = `${Math.min(99.5, snap.policy.soft_ratio_bp / 100).toFixed(1)}%`;
  const left = Math.max(0, daily - spent);
  $('spend-note').textContent = `${fmtUsd(left)} left before the hard cap · ${fmtUsd(soft)} co-sign line`;

  $('price').textContent = snap.oracle_ok ? price.toFixed(4) : '—';
  $('price-note').textContent = snap.oracle_ok ? `quote ${age}s old · Reflector SEP-40` : 'no fresh quote — payments fail closed';
  $('price-note').style.color = snap.oracle_ok && age <= Number(snap.policy.max_price_age) ? '' : 'var(--bad)';

  $('receipt-count').textContent = String(snap.receipt_count);
  $('total-note').textContent = `$${(Number(snap.spent_total) / 1e6).toFixed(2)} settled in total`;

  renderReceipts(receipts, snap.now);
}

function renderReceipts(receipts, now) {
  const body = $('receipts-body');
  if (!receipts.length) {
    body.innerHTML = '<tr><td colspan="8" class="empty-row">no payments yet</td></tr>';
    return;
  }
  const rows = receipts
    .slice()
    .sort((a, b) => Number(b.id) - Number(a.id))
    .map((r) => {
      const ageMin = Math.max(0, Math.round((Number(now) - Number(r.timestamp)) / 60));
      const when = ageMin < 1 ? 'just now' : ageMin < 60 ? `${ageMin}m ago` : `${Math.round(ageMin / 60)}h ago`;
      return `<tr>
        <td class="num">${r.id}</td>
        <td>${r.memo}</td>
        <td><code>${merchantLabels[r.merchant] ?? short(r.merchant)}</code></td>
        <td class="num">${fmtUsd(r.usd)}</td>
        <td class="num">${fmtXlm(r.amount)}</td>
        <td>${when}</td>
        <td><span class="badge ${r.escalated ? 'owner' : 'auto'}">${r.escalated ? 'owner' : 'auto'}</span></td>
        <td></td>
      </tr>`;
    })
    .join('');
  body.innerHTML = rows;
}

async function refresh() {
  try {
    setStatus('live', 'live');
    const [snap, receipts] = await Promise.all([client.snapshot(), client.receipts()]);
    state = snap;
    renderRules(snap);
    renderMetrics(snap, receipts);
    $('refreshed').textContent = new Date().toLocaleTimeString();
  } catch (err) {
    console.error(err);
    setStatus('error', 'rpc error');
    $('refreshed').textContent = `failed at ${new Date().toLocaleTimeString()}`;
  }
}

function initStatic() {
  $('contract-id').textContent = DEPLOYMENT.contractId;
  $('link-contract').href = `${explorer}/contract/${DEPLOYMENT.contractId}`;
  $('link-repo').href = DEPLOYMENT.repoUrl ?? '#';
  $('wasm-note').textContent = `wasm ${(DEPLOYMENT.wasmBytes / 1024).toFixed(1)} KB · sha256 ${DEPLOYMENT.wasmHash.slice(0, 12)}…`;

  const select = $('merchant-select');
  const allowed = Object.entries(DEPLOYMENT.accounts)
    .filter(([k]) => k.startsWith('merchant'))
    .map(([, addr]) => addr);
  select.innerHTML = allowed
    .map((addr) => `<option value="${addr}">${merchantLabels[addr] ?? short(addr)}</option>`)
    .join('')
    .concat(`<option value="${Keypair.random().publicKey()}">random address (not allow-listed)</option>`);
}

async function runPreview(event) {
  event.preventDefault();
  const merchant = $('merchant-select').value;
  const usd = Number($('amount-input').value);
  const box = $('verdict');
  if (!state || !(usd > 0)) return;

  const price = Number(state.price);
  if (!price) {
    box.className = 'verdict deny';
    box.innerHTML = '<p class="verdict-title">No oracle price</p><p class="verdict-detail">cannot convert USD to XLM</p>';
    return;
  }
  const stroops = BigInt(Math.round((usd * 1e6 * 1e15) / price));
  box.className = 'verdict empty';
  box.innerHTML = '<p class="verdict-title">checking…</p>';
  try {
    const p = await client.preview(merchant, stroops);
    const copy = VERDICT_COPY[p.verdict] ?? { kind: 'deny', title: verdictLabel(p.verdict), detail: '' };
    box.className = `verdict ${copy.kind}`;
    box.innerHTML = `
      <p class="verdict-title">${copy.title}</p>
      <p class="verdict-detail">${copy.detail}</p>
      <p class="verdict-detail">$${usd.toFixed(2)} = ${(Number(stroops) / 1e7).toFixed(4)} XLM · 24h spend would be ${fmtUsd(p.projected)} of ${fmtUsd(Number(state.policy.daily_cap) + 0)}</p>`;
  } catch (err) {
    box.className = 'verdict deny';
    box.innerHTML = `<p class="verdict-title">Check failed</p><p class="verdict-detail">${String(err.message ?? err)}</p>`;
  }
}

initStatic();
$('preview-form').addEventListener('submit', runPreview);
refresh();
setInterval(refresh, 20_000);
