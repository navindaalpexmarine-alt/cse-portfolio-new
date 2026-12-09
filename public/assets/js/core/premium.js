/**
 * Premium: who has it, and the "Upgrade" dialog (bank transfer + "I've paid").
 * Any [data-premium] element opens the dialog.
 *
 * Premium is a set of tools (more portfolios, Excel export, yearly report,
 * P&L history, price alerts). It never includes advice or target prices.
 */
import { SUPPORT } from './support.js';
import { currentUser } from './sync.js';
import { toast } from './ui.js';
import { $, esc, todayISO } from './utils.js';

const PRICE = { month: 300, year: 3000 };
let info = null; // last server status { premium, ref, requests }
const listeners = new Set();

export function premium() {
  return info?.premium || currentUser()?.premium || { active: false, until: 0 };
}
export const isPremium = () => !!premium().active;
export const onPremiumChange = (fn) => listeners.add(fn);

export const untilText = (ms) => (ms ? new Date(ms).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '');

async function call(method, action, body) {
  const res = await fetch(`api/premium?action=${action}`, {
    method, credentials: 'same-origin', cache: 'no-store',
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json', 'X-Requested-With': 'cse-portfolio' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `Request failed (${res.status})`);
  return data;
}

/** Re-reads the status from the server (e.g. after the owner activated it). */
export async function refreshPremium() {
  if (!currentUser()) return premium();
  const was = isPremium();
  try {
    info = await call('GET', 'status');
    const u = currentUser();
    if (u) u.premium = info.premium;
  } catch { /* offline: keep the last known status */ }
  if (was !== isPremium()) listeners.forEach((fn) => fn(premium()));
  return premium();
}

/**
 * Feature gate. Returns true when Premium is active; otherwise opens the
 * upgrade dialog (mentioning `feature`) and returns false.
 */
export function requirePremium(feature = '') {
  if (isPremium()) return true;
  openPremium(feature);
  return false;
}

function renderState() {
  const p = premium();
  const user = currentUser();
  const box = $('#premiumState');
  const pending = (info?.requests || []).find((r) => r.status === 'pending');
  const lastRejected = (info?.requests || [])[0]?.status === 'rejected';
  if (p.active) {
    box.innerHTML = `<div class="prem-status ok">✓ Premium is active${p.owner ? ' (site owner)' : p.until ? ` until <b>${esc(untilText(p.until))}</b>` : ''}. Thank you for supporting SL Market Watch!</div>`;
  } else if (pending) {
    box.innerHTML = `<div class="prem-status wait">⏳ We received your payment notice (Rs ${esc(Number(pending.amount).toLocaleString('en-LK'))}, ${esc(pending.paidOn)}). Premium switches on as soon as it is checked.</div>`;
  } else if (lastRejected) {
    box.innerHTML = '<div class="prem-status bad">We could not find your last payment in the bank statement. Please check the reference and send the notice again, or contact us.</div>';
  } else box.innerHTML = '';
  // Renewals are allowed while active; the form is hidden only for the owner.
  $('#premiumBuy').hidden = !!p.owner;
  $('#premiumGuest').hidden = !!user;
  $('#premiumPay').hidden = !user;
  $('#premiumRef').textContent = info?.ref || 'SLMW';
  const b = SUPPORT.bank;
  $('#premiumBank').innerHTML = b ? [['Bank', b.bank], ['Account name', b.name], ['Account number', b.number], ['Branch', b.branch]]
    .map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('') : '<div><dt>Bank details coming soon</dt></div>';
  const btn = $('#premiumForm button[type="submit"]');
  if (btn) btn.textContent = p.active ? "I've paid · Extend Premium" : "I've paid · Activate Premium";
}

function syncAmount() {
  const plan = document.querySelector('input[name="premPlan"]:checked')?.value || 'year';
  $('#premiumAmount').value = PRICE[plan];
}

export async function openPremium(feature = '') {
  const dlg = $('#premiumDialog');
  if (!dlg) return;
  $('#premiumLead').innerHTML = feature
    ? `<b>${esc(feature)}</b> is a Premium tool. Live prices, market data and the free tracker stay free for everyone.`
    : 'Extra tools for serious investors. Live prices, market data and the free tracker stay free for everyone.';
  syncAmount();
  $('#premiumDate').value = todayISO();
  renderState();
  if (!dlg.open) dlg.showModal();
  await refreshPremium();
  renderState();
}

let receipt = '';

/** Shrinks a photo/screenshot to a JPEG data URL small enough to upload (< ~450 KB). */
function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    if (!/^image\//.test(file.type)) { reject(new Error('Please choose an image (screenshot or photo).')); return; }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      for (const [max, q] of [[1400, 0.75], [1100, 0.65], [900, 0.55], [700, 0.5]]) {
        const k = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * k);
        c.height = Math.round(img.height * k);
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, c.width, c.height);
        const data = c.toDataURL('image/jpeg', q);
        if (data.length < 620_000) { resolve(data); return; }
      }
      reject(new Error('This image is too large. Please crop it and try again.'));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not open this image.')); };
    img.src = url;
  });
}

async function copy(text, msg) {
  try { await navigator.clipboard.writeText(text); toast(msg); } catch { toast(text, { ms: 5000 }); }
}

/** One line under Settings → App & support. */
function paintHeader() {
  const b = $('#premiumBtn');
  if (!b) return;
  const on = isPremium();
  b.classList.toggle('on', on);
  $('#premiumBtnLabel').textContent = on ? 'Pro ✓' : 'Premium';
  b.title = on ? 'Premium is active · your Premium tools' : 'Premium tools: more portfolios, alerts, tax report';
}

function paintSettings() {
  paintHeader();
  const el = $('#setPremiumState');
  if (!el) return;
  const p = premium();
  el.textContent = p.active ? `⭐ Premium is active${p.owner ? ' (site owner)' : p.until ? ` until ${untilText(p.until)}` : ''}.`
    : 'Premium adds more portfolios, synced price alerts, a yearly tax & dividend report, P&L history and Excel export.';
}

export function initPremium() {
  const dlg = $('#premiumDialog');
  if (!dlg) return;
  paintSettings();
  onPremiumChange(paintSettings);
  $('#premiumBtn')?.addEventListener('click', () => window.scrollTo({ top: 0 }));
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-premium]');
    if (!el) return;
    e.preventDefault();
    e.target.closest('dialog:not(#premiumDialog)')?.close();
    openPremium(el.dataset.premium || '');
  });
  dlg.querySelector('[data-close]').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener('change', (e) => { if (e.target.name === 'premPlan') syncAmount(); });
  $('#premiumSignIn').addEventListener('click', () => { dlg.close(); window.__csePromptSignIn?.(); });
  $('#premiumCopyRef').addEventListener('click', () => copy($('#premiumRef').textContent, 'Reference copied'));
  $('#premiumCopyAcc').addEventListener('click', () => copy(SUPPORT.bank?.number || '', 'Account number copied'));
  $('#premiumReceipt').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      receipt = await shrinkImage(file);
      $('#premiumReceiptPreview').src = receipt;
      $('#premiumReceiptPreview').hidden = false;
      $('#premiumReceiptName').textContent = `✓ ${file.name.slice(0, 60)}`;
    } catch (err) {
      receipt = '';
      $('#premiumReceiptPreview').hidden = true;
      toast(err.message, { error: true, ms: 5000 });
    }
  });
  $('#premiumForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!receipt) { toast('Please attach a screenshot or photo of the transfer receipt.', { error: true, ms: 5000 }); return; }
    const btn = e.submitter || $('#premiumForm button[type="submit"]');
    btn.disabled = true;
    try {
      await call('POST', 'request', {
        plan: document.querySelector('input[name="premPlan"]:checked')?.value || 'year',
        amount: Number($('#premiumAmount').value),
        paidOn: $('#premiumDate').value,
        ref: info?.ref,
        note: $('#premiumNote').value,
        receipt,
      });
      $('#premiumNote').value = '';
      receipt = '';
      $('#premiumReceiptPreview').hidden = true;
      $('#premiumReceiptName').textContent = 'Receipt sent ✓';
      toast('Thank you! We will switch Premium on after checking the payment.', { ms: 5000 });
      await refreshPremium();
      renderState();
    } catch (err) {
      toast(err.message, { error: true, ms: 5000 });
    } finally {
      btn.disabled = false;
    }
  });
  // Pick up an activation made by the owner while the app was closed.
  if (currentUser()) refreshPremium();
  if (location.hash === '#premium') {
    history.replaceState(null, '', location.pathname + location.search);
    setTimeout(() => openPremium(), 400);
  }
}
