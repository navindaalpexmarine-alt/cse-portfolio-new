/**
 * Premium cards, part 2:
 *   🔀 crossings in your shares (from the owner's daily ATrad uploads)
 *   👔 director dealings in your shares (CSE announcements)
 *   🏦 margin loan tracker · 💼 net worth (FD, T-bills, unit trusts, gold…) · ➗ rights issue calculator
 *
 * Facts and arithmetic only: no advice, recommendations or target prices.
 */
import { commit, state } from '../core/store.js';
import { baseSym, computeRow, normalizeSymbol } from '../core/finance.js';
import { cse } from '../core/api.js';
import { parseDate } from '../core/dates.js';
import { allPortfolioData } from '../core/portfolios.js';
import { isPremium, requirePremium } from '../core/premium.js';
import { currentUser } from '../core/sync.js';
import { findSymbol } from '../core/symbols.js';
import { confirmDialog, toast } from '../core/ui.js';
import { $, esc, fmt, fmtInt, todayISO } from '../core/utils.js';

const DAY = 86_400_000;
const rs = (n) => `Rs ${fmt(n)}`;
const sgn = (n) => `${n >= 0 ? '+' : '−'}Rs ${fmt(Math.abs(n))}`;
const tone = (n) => (n >= 0 ? 't-pos' : 't-neg');
const compact = (v) => (v >= 1e9 ? `Rs ${(v / 1e9).toFixed(2)} Bn` : v >= 1e6 ? `Rs ${(v / 1e6).toFixed(1)} Mn` : rs(v));
const locked = (what) => `<div class="pro-locked"><p><b>🔒 ${what}</b> is part of Premium.</p>
  <button class="btn primary" type="button" data-premium="${esc(what)}">Unlock with Premium</button></div>`;
const daysBetween = (a, b) => Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / DAY));
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } } };

/* =====================================================================
 * Pure maths (exported for tests)
 * ===================================================================== */

export const ASSET_TYPES = ['FD', 'T-bill', 'T-bond', 'Debenture', 'Savings', 'Unit trust', 'Gold', 'Other'];
const MARKET_VALUED = new Set(['Unit trust', 'Gold', 'Other']);

/** Value of one investment today: simple interest up to maturity, or the value the user entered. */
export function assetValue(a, today = todayISO()) {
  if (MARKET_VALUED.has(a.type)) return a.value || a.amount;
  if (a.type === 'Debenture' && a.freq && a.rate && a.start) {
    // Interest is paid out: value = face amount + interest built up since the last payment.
    const end = a.maturity && a.maturity < today ? a.maturity : today;
    const last = nextCoupon(a, end, true) || a.start;
    return a.amount * (1 + (a.rate / 100) * (daysBetween(last, end) / 365));
  }
  if (!a.start || !a.rate) return a.amount;
  const end = a.maturity && a.maturity < today ? a.maturity : today;
  return a.amount * (1 + (a.rate / 100) * (daysBetween(a.start, end) / 365));
}

const addMonthsISO = (iso, m) => {
  const [y, mo, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, mo - 1 + m, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
};

/**
 * Debenture interest dates: every 12/freq months from the start date until maturity.
 * Returns the next payment date after `today` (or, with `previous`, the last one on/before it).
 */
export function nextCoupon(a, today = todayISO(), previous = false) {
  if (a.type !== 'Debenture' || !a.freq || !a.start) return null;
  const step = 12 / a.freq;
  let prev = null;
  for (let k = 1; k <= a.freq * 40; k++) {
    const d = addMonthsISO(a.start, step * k);
    if (a.maturity && d > a.maturity) break;
    if (d > today) return previous ? prev : d;
    prev = d;
  }
  return previous ? prev : null;
}

/** Margin loan: balance now, posted interest, estimated unposted interest since the last posting. */
export function marginState(m, today = todayISO()) {
  const list = [...(m?.entries || [])].sort((a, b) => a.date.localeCompare(b.date));
  let bal = 0, posted = 0, drawn = 0, repaid = 0, est = 0, last = null, lastPost = null;
  for (const e of list) {
    if (last && bal > 0 && lastPost) est += bal * ((m.rate || 0) / 100) * (daysBetween(last, e.date) / 365);
    if (e.type === 'draw') { bal += e.amount; drawn += e.amount; }
    else if (e.type === 'repay') { bal = Math.max(0, bal - e.amount); repaid += e.amount; }
    else { bal += e.amount; posted += e.amount; est = 0; }
    last = e.date;
    lastPost = e.date;
  }
  if (last && bal > 0) est += bal * ((m.rate || 0) / 100) * (daysBetween(last, today) / 365);
  return { balance: bal, posted, estimate: est, total: posted + est, drawn, repaid, entries: list };
}

/** Rights issue arithmetic for `held` shares, X new for every Y held. */
export function rightsMath({ held, x, y, rightsPrice, marketPrice, avgCost = 0 }) {
  const ent = Math.floor((held * x) / y);
  const terp = (y * marketPrice + x * rightsPrice) / (x + y);
  const nilPaid = Math.max(0, terp - rightsPrice);
  const cost = ent * rightsPrice;
  return {
    ent, terp, nilPaid, cost,
    subscribe: { shares: held + ent, value: (held + ent) * terp, avg: held + ent ? (held * avgCost + cost) / (held + ent) : 0 },
    renounce: { shares: held, value: held * terp, cash: ent * nilPaid },
    noAction: { shares: held, value: held * terp },
  };
}

/* =====================================================================
 * Layout
 * ===================================================================== */

const box = (id, icon, title, sub, body, wide = false) => `
  <section class="card pro-card${wide ? ' wide' : ''}" id="${id}">
    <div class="pro-head"><span class="pro-ico" aria-hidden="true">${icon}</span><div><h3>${title} <span class="pro-lock-slot"></span></h3><p class="hint">${sub}</p></div></div>
    ${body}
  </section>`;

export function wealthCards() {
  return box('proCross', '🔀', 'Crossings in your shares', 'Large negotiated (crossing) trades in the shares you hold or watch, from the daily ATrad crossing report. Not in the CSE public feed.', `
      <div id="crOut"></div>`)
    + box('proDeal', '👔', 'Director dealings', 'When directors buy or sell shares of a company you hold or watch, the CSE publishes a "Dealings by Directors" announcement. Here they are in one place.', `
      <div id="ddOut"></div>`)
    + box('proWorth', '💼', 'Net worth', 'Your shares plus FDs, T-bills, T-bonds, debentures, savings, unit trusts and gold in one place. Interest and maturity reminders in the app and in your daily e-mail.', `
      <div id="nwOut"></div>
      <details class="pro-add"><summary>+ Add an investment</summary>
        <form class="pro-form" id="nwForm" autocomplete="off">
          <label>Type<select id="nwType" class="select">${ASSET_TYPES.map((t) => `<option>${t}</option>`).join('')}</select></label>
          <label class="wide">Name<input id="nwName" maxlength="60" placeholder="e.g. NSB FD 12 months"></label>
          <label>Amount invested (Rs)<input id="nwAmt" type="number" min="1" step="0.01" required></label>
          <label class="nw-int">Interest / yield % a year<input id="nwRate" type="number" min="0" max="100" step="0.01"></label>
          <label class="nw-int">Start date<input id="nwStart" type="date"></label>
          <label class="nw-int">Maturity date<input id="nwMat" type="date"></label>
          <label class="nw-deb" hidden>Interest paid<select id="nwFreq" class="select"><option value="12">Monthly</option><option value="4">Quarterly</option><option value="2">Every 6 months</option><option value="1" selected>Yearly</option></select></label>
          <label class="nw-val" hidden>Value today (Rs)<input id="nwVal" type="number" min="0" step="0.01"></label>
          <button class="btn primary" type="submit">Add</button>
        </form>
      </details>`, true)
    + box('proMargin', '🏦', 'Margin loan tracker', 'Track your margin account: money drawn, repaid and interest. See your loan-to-value and your profit after interest. Applies to the open portfolio.', `
      <div class="pro-form"><label>Margin interest % a year<input id="mgRate" type="number" min="0" max="100" step="0.01" inputmode="decimal"></label></div>
      <div id="mgOut"></div>
      <form class="pro-form" id="mgForm" autocomplete="off">
        <label>Date<input id="mgDate" type="date" required></label>
        <label>Entry<select id="mgType" class="select"><option value="draw">Loan used (draw)</option><option value="repay">Repayment</option><option value="interest">Interest charged by broker</option></select></label>
        <label>Amount (Rs)<input id="mgAmt" type="number" min="1" step="0.01" required></label>
        <label class="wide">Note<input id="mgNote" maxlength="80" placeholder="optional"></label>
        <button class="btn primary" type="submit">+ Add entry</button>
      </form>
      <div id="mgList"></div>`, true)
    + box('proRights', '➗', 'Rights issue calculator', 'Work out your entitlement, the cost to subscribe and the theoretical ex-rights price (TERP). The numbers only; the decision is yours.', `
      <form class="pro-form" id="prRiForm" autocomplete="off">
        <label>Share<input id="prRiSym" list="fundDatalist" placeholder="e.g. JKH"></label>
        <label>Shares you hold<input id="prRiHeld" type="number" min="0" step="1"></label>
        <label>New shares<input id="prRiX" type="number" min="1" step="1" placeholder="1"></label>
        <label>for every<input id="prRiY" type="number" min="1" step="1" placeholder="5"></label>
        <label>Rights price (Rs)<input id="prRiPrice" type="number" min="0" step="0.01"></label>
        <label>Market price now (Rs)<input id="prRiMkt" type="number" min="0" step="0.01"></label>
      </form>
      <div id="prRiOut"></div>`, true);
}

/* =====================================================================
 * 🔀 Crossings + 👔 director dealings
 * ===================================================================== */

export function mySymbols() {
  const set = new Set();
  allPortfolioData().forEach((p) => p.holdings.filter((h) => h.balance > 0).forEach((h) => set.add(baseSym(h.name))));
  (state.watchlist || []).forEach((w) => set.add(baseSym(w)));
  return set;
}

async function call(url) {
  const res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.message || `Request failed (${res.status})`);
  return d;
}

let crossCache = null;
async function crossDays() {
  if (crossCache && Date.now() - crossCache.at < 300000) return crossCache.days;
  const { days } = await call('api/premium?action=crossings');
  crossCache = { at: Date.now(), days };
  return days;
}

async function renderCrossings() {
  const out = $('#crOut');
  if (!currentUser() || !isPremium()) { out.innerHTML = locked('Crossing alerts for your shares'); return; }
  let days;
  try { days = await crossDays(); } catch (e) { out.innerHTML = `<p class="t-muted">${esc(e.message)}</p>`; return; }
  if (!days.length) { out.innerHTML = '<p class="t-muted">No crossing reports yet.</p>'; return; }
  const mine = mySymbols();
  const hits = days.flatMap((d) => d.items.filter((x) => mine.has(baseSym(x.symbol))).map((x) => ({ ...x, day: d.day })));
  const latest = days[0];
  out.innerHTML = `
    <h4>In your shares (last ${days.length} trading days)</h4>
    ${hits.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Day</th><th class="left">Share</th><th>Qty</th><th>Price</th><th>Value</th></tr></thead><tbody>
      ${hits.slice(0, 20).map((x) => `<tr><td class="left">${esc(x.day)}</td><td class="left"><b>${esc(baseSym(x.symbol))}</b></td><td>${fmtInt(x.qty)}</td><td>${fmt(x.price)}</td><td><b>${compact(x.value)}</b></td></tr>`).join('')}
    </tbody></table></div>` : '<p class="t-muted">No crossings in your shares or watchlist.</p>'}
    <details class="pro-add"><summary>All crossings on ${esc(latest.day)} (${latest.items.length})</summary>
      <div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Share</th><th>Qty</th><th>Price</th><th>Value</th></tr></thead><tbody>
      ${latest.items.slice(0, 25).map((x) => `<tr><td class="left"><b>${esc(baseSym(x.symbol))}</b>${mine.has(baseSym(x.symbol)) ? ' <span class="pill sell">yours</span>' : ''}</td><td>${fmtInt(x.qty)}</td><td>${fmt(x.price)}</td><td>${compact(x.value)}</td></tr>`).join('')}
      </tbody></table></div></details>`;
}

let dealCache = null;
async function dealings() {
  if (dealCache && Date.now() - dealCache.at < 300000) return dealCache.list;
  const d = await cse('approvedAnnouncement');
  const list = (d?.approvedAnnouncements || []).filter((a) => /dealing/i.test(`${a.announcementCategory || ''} ${a.type || ''}`))
    .map((a) => ({ id: String(a.id || a.announcementId || `${a.symbol}-${a.dateOfAnnouncement}`), symbol: String(a.symbol || '').toUpperCase(), company: a.company || '', date: parseDate(a.dateOfAnnouncement || a.createdDate) }))
    .filter((a) => a.symbol).sort((a, b) => (b.date?.getTime() || 0) - (a.date?.getTime() || 0));
  dealCache = { at: Date.now(), list };
  return list;
}

async function renderDealings() {
  const out = $('#ddOut');
  if (!isPremium()) { out.innerHTML = locked('Director dealings alerts'); return; }
  let list;
  try { list = await dealings(); } catch { out.innerHTML = '<p class="t-muted">CSE announcements are not available right now.</p>'; return; }
  const mine = mySymbols();
  const dt = (d) => (d ? d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : '—');
  const row = (a) => `<li><span><b>${esc(baseSym(a.symbol))}</b>${mine.has(baseSym(a.symbol)) ? ' <span class="pill sell">yours</span>' : ''} <span class="t-muted">${esc(a.company)}</span></span><span class="t-muted">${dt(a.date)}</span></li>`;
  const my = list.filter((a) => mine.has(baseSym(a.symbol)));
  out.innerHTML = `
    <h4>In your shares</h4>
    ${my.length ? `<ul class="alert-list pro-list">${my.slice(0, 10).map(row).join('')}</ul>` : '<p class="t-muted">None in the recent CSE announcements.</p>'}
    <details class="pro-add"><summary>All recent director dealings (${list.length})</summary><ul class="alert-list pro-list">${list.slice(0, 30).map(row).join('')}</ul></details>
    <p class="hint">Who traded, how many shares and at what price are in each announcement on <a href="https://www.cse.lk/pages/announcements/announcements.component.html" target="_blank" rel="noopener">cse.lk</a>.</p>`;
}

/* =====================================================================
 * 💼 Net worth
 * ===================================================================== */

function sharesValue() {
  return allPortfolioData().reduce((s, p) => s + p.holdings.filter((h) => h.balance > 0)
    .reduce((a, h) => {
      const live = state.priceMap[h.name]?.price;
      return a + computeRow(live ? { ...h, tradedPrice: live } : h, state.commissionRate).netProceeds;
    }, 0), 0);
}

function renderWorth() {
  const out = $('#nwOut');
  if (!isPremium()) { out.innerHTML = locked('Your net worth'); return; }
  const today = todayISO();
  const shares = sharesValue();
  const loan = marginState(state.margin, today);
  const rows = state.assets.map((a) => ({ ...a, now: assetValue(a, today), days: a.maturity ? daysBetween(today, a.maturity) * (a.maturity >= today ? 1 : -1) : null }));
  const byType = new Map([['Shares (after selling fees)', shares]]);
  rows.forEach((r) => byType.set(r.type, (byType.get(r.type) || 0) + r.now));
  const gross = [...byType.values()].reduce((s, v) => s + v, 0);
  const debt = loan.balance + loan.estimate;
  const soon = rows.filter((r) => r.days != null && r.days >= 0 && r.days <= 30).sort((a, b) => a.days - b.days);
  const coupons = rows.map((r) => ({ r, d: nextCoupon(r, today) })).filter((x) => x.d && daysBetween(today, x.d) <= 14);
  out.innerHTML = `
    <div class="pro-sum">
      <div><span>Net worth</span><b class="${tone(gross - debt)}">${rs(gross - debt)}</b></div>
      <div><span>Investments</span><b>${rs(gross)}</b></div>
      <div><span>Margin loan</span><b>${debt ? `−${rs(debt)}` : '—'}</b></div>
    </div>
    ${coupons.length ? `<div class="prem-status ok">💰 ${coupons.map(({ r, d }) => `<b>${esc(r.name || 'Debenture')}</b> interest about ${rs((r.amount * r.rate) / 100 / r.freq)} on ${esc(d)}`).join(' · ')}</div>` : ''}
    ${soon.length ? `<div class="prem-status wait">⏰ ${soon.map((r) => `<b>${esc(r.name || r.type)}</b> matures ${r.days === 0 ? 'today' : `in ${r.days} day${r.days === 1 ? '' : 's'}`} (${esc(r.maturity)})`).join(' · ')}</div>` : ''}
    <div class="rk-cols"><div><h4>By type</h4>${[...byType.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `<div class="rk-bar"><span>${esc(k)}</span><div><i style="width:${gross ? ((v / gross) * 100).toFixed(1) : 0}%"></i></div><b>${gross ? ((v / gross) * 100).toFixed(1) : 0}%</b></div>`).join('')}</div>
    <div><h4>Your investments</h4>${rows.length ? `<ul class="alert-list pro-list">${rows.sort((a, b) => (a.maturity || '9').localeCompare(b.maturity || '9')).map((r) => `
      <li data-asset="${esc(r.id)}"><span><b>${esc(r.name || r.type)}</b> <span class="t-muted">${esc(r.type)}${r.rate && !MARKET_VALUED.has(r.type) ? ` · ${fmt(r.rate)}%` : ''}${r.maturity ? ` · ${r.days < 0 ? 'matured' : 'matures'} ${esc(r.maturity)}` : ''}${nextCoupon(r, today) ? ` · next interest ${esc(nextCoupon(r, today))}` : ''}</span><br>
      <span class="t-muted">invested ${rs(r.amount)} → now</span> <b>${rs(r.now)}</b></span>
      <button class="w-del" type="button" data-asset-del aria-label="Delete">×</button></li>`).join('')}</ul>` : '<p class="t-muted">Add your FDs, T-bills, unit trusts or gold below.</p>'}</div></div>
    <p class="hint">FD, T-bill, T-bond and savings values use simple interest from the start date up to today (or maturity). Debentures: amount plus interest built up since the last interest payment. Unit trusts, gold and other use the value you enter. Shares include all your portfolios.</p>`;
}

function nwMode() {
  const mv = MARKET_VALUED.has($('#nwType').value);
  document.querySelectorAll('#nwForm .nw-int').forEach((el) => { el.hidden = mv && el.querySelector('#nwMat') == null; });
  document.querySelectorAll('#nwForm .nw-val').forEach((el) => { el.hidden = !mv; });
  document.querySelectorAll('#nwForm .nw-deb').forEach((el) => { el.hidden = $('#nwType').value !== 'Debenture'; });
}

function addAsset(e) {
  e.preventDefault();
  if (!currentUser()) { window.__csePromptSignIn?.(); return; }
  if (!requirePremium('Net worth')) return;
  const amount = Number($('#nwAmt').value);
  if (!(amount > 0)) return;
  state.assets.push({ id: Math.random().toString(36).slice(2, 10), type: $('#nwType').value, name: $('#nwName').value.trim().slice(0, 60),
    amount, rate: Number($('#nwRate').value) || 0, start: $('#nwStart').value || todayISO(), maturity: $('#nwMat').value || '',
    value: Number($('#nwVal').value) || 0, freq: $('#nwType').value === 'Debenture' ? Number($('#nwFreq').value) : 0, note: '' });
  commit('assets');
  e.target.reset();
  nwMode();
  toast('Investment added ✓');
}

async function onAssetClick(e) {
  const li = e.target.closest('[data-asset]');
  if (!li || !e.target.closest('[data-asset-del]')) return;
  if (!(await confirmDialog('Delete this investment?', 'It will be removed from your net worth.', { confirmLabel: 'Delete', danger: true }))) return;
  state.assets = state.assets.filter((a) => a.id !== li.dataset.asset);
  commit('assets');
}

/* =====================================================================
 * 🏦 Margin
 * ===================================================================== */

function renderMargin() {
  const out = $('#mgOut');
  const rateIn = $('#mgRate');
  if (document.activeElement !== rateIn) rateIn.value = state.margin.rate || '';
  if (!$('#mgDate').value) $('#mgDate').value = todayISO();
  if (!isPremium()) { out.innerHTML = locked('Margin loan tracker'); $('#mgList').innerHTML = ''; return; }
  const m = marginState(state.margin);
  const rate = state.commissionRate;
  const live = state.holdings.filter((h) => h.balance > 0).map((h) => {
    const p = state.priceMap[h.name]?.price;
    return { h, c: computeRow(p ? { ...h, tradedPrice: p } : h, rate) };
  });
  const value = live.reduce((s, x) => s + x.c.marketValue, 0);
  const unreal = live.reduce((s, x) => s + x.c.gainLoss, 0);
  const realized = state.transactions.filter((t) => t.type === 'sell').reduce((s, t) => s + t.realized, 0);
  const debt = m.balance + m.estimate;
  const ltv = value ? (debt / value) * 100 : 0;
  const cost = live.reduce((s, x) => s + x.h.totalCost, 0);
  out.innerHTML = m.entries.length ? `
    <div class="pro-sum">
      <div><span>Loan balance</span><b>${rs(m.balance)}</b><em>+ ${rs(m.estimate)} interest not yet charged (est.)</em></div>
      <div><span>Loan-to-value</span><b class="${ltv > 50 ? 't-neg' : ''}">${ltv.toFixed(1)}%</b><em>of ${rs(value)} portfolio value</em></div>
      <div><span>Your equity</span><b>${rs(value - debt)}</b><em>value − loan</em></div>
      <div><span>Interest so far</span><b>${rs(m.total)}</b><em>${rs(m.posted)} charged + ${rs(m.estimate)} est.</em></div>
      <div><span>Profit before interest</span><b class="${tone(unreal + realized)}">${sgn(unreal + realized)}</b><em>unrealized + realized</em></div>
      <div><span>Profit after interest</span><b class="${tone(unreal + realized - m.total)}">${sgn(unreal + realized - m.total)}</b></div>
    </div>
    ${live.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Share</th><th>Unrealized</th><th>Interest share</th><th>After interest</th></tr></thead><tbody>
      ${live.sort((a, b) => b.h.totalCost - a.h.totalCost).map((x) => {
        const share = cost ? (x.h.totalCost / cost) * m.total : 0;
        return `<tr><td class="left"><b>${esc(baseSym(x.h.name))}</b></td><td class="${tone(x.c.gainLoss)}">${sgn(x.c.gainLoss)}</td><td>${fmt(share)}</td><td class="${tone(x.c.gainLoss - share)}"><b>${sgn(x.c.gainLoss - share)}</b></td></tr>`;
      }).join('')}</tbody></table></div><p class="hint">Interest is shared across shares by their cost. "Interest charged by broker" entries replace the estimate up to that date.</p>` : ''}`
    : '<p class="t-muted">Add the money you used from your margin account (draws), repayments and the interest your broker charges.</p>';
  $('#mgList').innerHTML = m.entries.length ? `<details class="pro-add"><summary>Entries (${m.entries.length})</summary><ul class="alert-list pro-list">${[...m.entries].reverse().map((e2) => `
    <li data-mg="${esc(e2.id)}"><span><b>${e2.type === 'draw' ? 'Loan used' : e2.type === 'repay' ? 'Repayment' : 'Interest charged'}</b> ${rs(e2.amount)} <span class="t-muted">${esc(e2.date)}${e2.note ? ` · ${esc(e2.note)}` : ''}</span></span>
    <button class="w-del" type="button" data-mg-del aria-label="Delete">×</button></li>`).join('')}</ul></details>` : '';
}

function addMargin(e) {
  e.preventDefault();
  if (!currentUser()) { window.__csePromptSignIn?.(); return; }
  if (!requirePremium('Margin loan tracker')) return;
  const amount = Number($('#mgAmt').value);
  if (!(amount > 0)) return;
  state.margin.entries.push({ id: Math.random().toString(36).slice(2, 10), date: $('#mgDate').value || todayISO(), type: $('#mgType').value, amount, note: $('#mgNote').value.trim().slice(0, 80) });
  commit('margin');
  $('#mgAmt').value = '';
  $('#mgNote').value = '';
  toast('Entry added ✓');
}

/* =====================================================================
 * ➗ Rights
 * ===================================================================== */

function riFill() {
  if (!String($('#prRiSym').value || '').trim()) return;
  const full = findSymbol($('#prRiSym').value);
  const h = state.holdings.find((x) => x.name === full);
  if (h && !$('#prRiHeld').value) $('#prRiHeld').value = h.balance;
  const p = state.priceMap[full]?.price || h?.tradedPrice;
  if (p && !$('#prRiMkt').value) $('#prRiMkt').value = p;
  renderRights();
}

function renderRights() {
  const out = $('#prRiOut');
  if (!isPremium()) { out.innerHTML = locked('Rights issue calculator'); return; }
  const held = Number($('#prRiHeld').value), x = Number($('#prRiX').value), y = Number($('#prRiY').value);
  const rightsPrice = Number($('#prRiPrice').value), marketPrice = Number($('#prRiMkt').value);
  if (!(held > 0 && x > 0 && y > 0 && rightsPrice > 0 && marketPrice > 0)) { out.innerHTML = '<p class="t-muted">Fill in all the boxes, e.g. 1 new share for every 5 held at Rs 15.</p>'; return; }
  const s = String($('#prRiSym').value || '').trim().toUpperCase();
  const h = state.holdings.find((q) => baseSym(q.name) === baseSym(s));
  const r = rightsMath({ held, x, y, rightsPrice, marketPrice, avgCost: h?.avgPrice || 0 });
  out.innerHTML = `
    <div class="pro-sum">
      <div><span>Your entitlement</span><b>${fmtInt(r.ent)} shares</b></div>
      <div><span>Cost to subscribe</span><b>${rs(r.cost)}</b></div>
      <div><span>TERP</span><b>${rs(r.terp)}</b><em>theoretical price after the issue</em></div>
      <div><span>Theoretical rights value</span><b>${rs(r.nilPaid)}</b><em>per right (TERP − rights price)</em></div>
    </div>
    <div class="table-wrap"><table class="data-table"><thead><tr><th class="left">If you…</th><th>Shares</th><th>Value at TERP</th><th>Cash</th></tr></thead><tbody>
      <tr><td class="left"><b>Subscribe</b>${h ? ` <span class="t-muted">new avg cost ${rs(r.subscribe.avg)}</span>` : ''}</td><td>${fmtInt(r.subscribe.shares)}</td><td>${rs(r.subscribe.value)}</td><td class="t-neg">−${rs(r.cost)}</td></tr>
      <tr><td class="left"><b>Sell the rights</b> <span class="t-muted">at theoretical value</span></td><td>${fmtInt(r.renounce.shares)}</td><td>${rs(r.renounce.value)}</td><td class="t-pos">+${rs(r.renounce.cash)}</td></tr>
      <tr><td class="left"><b>Do nothing</b> <span class="t-muted">rights lapse</span></td><td>${fmtInt(r.noAction.shares)}</td><td>${rs(r.noAction.value)}</td><td>—</td></tr>
    </tbody></table></div>
    <p class="hint">Theoretical figures from the CSE formula; market prices after the issue can differ. Fees not included. This is arithmetic, not advice.</p>`;
}

/* =====================================================================
 * Alerts at start (Premium): new crossings / dealings in your shares, maturities this week
 * ===================================================================== */

async function notify(title, body) {
  toast(`${title}: ${body}`, { ms: 7000 });
  if (!state.settings.notify || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker?.getRegistration?.();
    const opts = { body, icon: 'assets/icons/icon-192.png', tag: `slmw-${title}` };
    if (reg?.showNotification) await reg.showNotification(`SL Market Watch · ${title}`, opts); else new Notification(`SL Market Watch · ${title}`, opts);
  } catch { /* not allowed */ }
}

export async function wealthStartupAlerts() {
  if (!isPremium()) return;
  const mine = mySymbols();
  try {
    const days = await crossDays();
    const d = days[0];
    const hits = d ? d.items.filter((x) => mine.has(baseSym(x.symbol))) : [];
    if (d && hits.length && store.get('slmw_cross_seen') !== d.day) {
      store.set('slmw_cross_seen', d.day);
      notify('Crossing', hits.slice(0, 3).map((x) => `${baseSym(x.symbol)} ${compact(x.value)}`).join(' · '));
    }
  } catch { /* offline */ }
  try {
    const list = (await dealings()).filter((a) => mine.has(baseSym(a.symbol)) && a.date && Date.now() - a.date.getTime() < 3 * DAY);
    const seen = new Set((store.get('slmw_deal_seen') || '').split(',').filter(Boolean));
    const fresh = list.filter((a) => !seen.has(a.id));
    if (fresh.length) {
      store.set('slmw_deal_seen', [...seen, ...fresh.map((a) => a.id)].slice(-100).join(','));
      notify('Director dealing', fresh.slice(0, 3).map((a) => baseSym(a.symbol)).join(', '));
    }
  } catch { /* offline */ }
  const today = todayISO();
  const due = state.assets.filter((a) => a.maturity && a.maturity >= today && daysBetween(today, a.maturity) <= 7);
  if (due.length && store.get('slmw_mat_seen') !== today) {
    store.set('slmw_mat_seen', today);
    notify('Maturing soon', due.map((a) => `${a.name || a.type} on ${a.maturity}`).join(' · '));
  }
}

/* =====================================================================
 * Wiring
 * ===================================================================== */

export function initWealth() {
  $('#nwForm').addEventListener('submit', addAsset);
  $('#nwType').addEventListener('change', nwMode);
  $('#nwOut').addEventListener('click', onAssetClick);
  $('#mgForm').addEventListener('submit', addMargin);
  $('#mgRate').addEventListener('change', () => {
    state.margin.rate = Math.min(100, Math.max(0, Number($('#mgRate').value) || 0));
    commit('margin');
  });
  $('#mgList').addEventListener('click', async (e) => {
    const li = e.target.closest('[data-mg]');
    if (!li || !e.target.closest('[data-mg-del]')) return;
    if (!(await confirmDialog('Delete this entry?', '', { confirmLabel: 'Delete', danger: true }))) return;
    state.margin.entries = state.margin.entries.filter((x) => x.id !== li.dataset.mg);
    commit('margin');
  });
  $('#prRiSym').addEventListener('change', riFill);
  $('#prRiForm').addEventListener('input', renderRights);
  nwMode();
}

let slowShown = false;
export function renderWealth() {
  renderWorth();
  renderMargin();
  renderRights();
  if (!slowShown) { slowShown = true; renderCrossings(); renderDealings(); }
}
export function refreshWealthFeeds() { slowShown = false; }
