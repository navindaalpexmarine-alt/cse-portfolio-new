/**
 * Portfolio tab, top:
 *  - "Get started" (new users): add a share / ATrad file, check commission, get the evening summary.
 *  - "Today for you": today's change, this week, best/weakest share, XD dates in the next 7 days,
 *    announcements for your shares (Premium: AI summaries), your watchlist, tax-season note.
 * Numbers come from /api/digest?action=today (the same maths as the daily e-mail).
 */
import * as account from './account.js';
import { commit, onChange, state } from './store.js';
import { currentUser } from './sync.js';
import { isPremium, openPremium } from './premium.js';
import { enablePush, pushEnabled, pushSupported } from './push.js';
import { $, esc, fmt } from './utils.js';
import { toast } from './ui.js';

const WA = 'https://whatsapp.com/channel/0029Vb9Fn5V5kg7CmUkexe2t';
let last = null;
let lastAt = 0;
let loading = false;
let pushOn = false;

const sgn = (v) => (v >= 0 ? '+' : '−');
const money = (v) => `${sgn(v)}Rs ${fmt(Math.abs(v))}`;
const pct = (v) => `${sgn(v)}${Math.abs(Number(v) || 0).toFixed(2)}%`;
const tone = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
const flag = (k) => { try { return localStorage.getItem(k) === '1'; } catch { return false; } };
const setFlag = (k) => { try { localStorage.setItem(k, '1'); } catch { /* ignore */ } };

/** Pure: is it tax-report season (Feb–Mar; the Sri Lankan tax year ends 31 March)? */
export const taxSeason = (d = new Date()) => d.getMonth() === 1 || d.getMonth() === 2;

/* ---------- Get started ---------- */
function onboardSteps() {
  const u = currentUser();
  return [
    { id: 'share', done: state.holdings.length > 0, label: 'Add your first share', sub: 'Or upload your ATrad portfolio file: every share at once.', btn: '+ Add share', act: 'add', btn2: '↑ ATrad file', act2: 'import' },
    { id: 'rate', done: flag('cse_ob_rate') || Number(state.commissionRate) !== 1.12, label: 'Check your commission rate', sub: 'Top of the page. Most brokers charge 1.12%. It is used for break-even and profit after fees.', btn: 'Looks right ✓', act: 'rate' },
    { id: 'daily', done: !!u && (pushOn || flag('cse_ob_daily')), label: 'Get your evening summary', sub: u ? 'A short note on your phone after the market closes, plus the daily e-mail.' : 'Create a free account to save your shares on every device and get the daily e-mail.', btn: u ? '🔔 Turn on notifications' : 'Create free account', act: u ? 'push' : 'signin', btn2: 'WhatsApp channel', href2: WA },
  ];
}

function renderOnboard() {
  const el = $('#onboardCard');
  if (!el) return false;
  const steps = onboardSteps();
  const left = steps.filter((s) => !s.done).length;
  const show = !state.settings.onboardHidden && left > 0 && (state.holdings.length === 0 || left < steps.length);
  el.hidden = !show;
  if (!show) return false;
  el.innerHTML = `<div class="ob-head"><div><b>👋 Get started</b> <span class="t-muted">${steps.length - left} of ${steps.length} done</span></div>
      <button class="link-btn" type="button" data-ob="hide">Hide</button></div>
    <div class="ob-bar"><span style="width:${((steps.length - left) / steps.length) * 100}%"></span></div>
    <ol class="ob-steps">${steps.map((s) => `<li class="${s.done ? 'done' : ''}">
      <span class="ob-tick" aria-hidden="true">${s.done ? '✓' : ''}</span>
      <div><b>${esc(s.label)}</b><p class="hint">${esc(s.sub)}</p>
      ${s.done ? '' : `<div class="row-inline wrap-gap"><button class="btn primary sm" type="button" data-ob="${s.act}">${esc(s.btn)}</button>${s.act2 ? `<button class="btn sm" type="button" data-ob="${s.act2}">${esc(s.btn2)}</button>` : ''}${s.href2 ? `<a class="btn sm" href="${s.href2}" target="_blank" rel="noopener" data-ob="wa">${esc(s.btn2)}</a>` : ''}</div>`}</div></li>`).join('')}</ol>`;
  return true;
}

/* ---------- Today for you ---------- */
function payload() {
  return {
    holdings: state.holdings.map((h) => ({ name: h.name, balance: h.balance, totalCost: h.totalCost, avgPrice: h.avgPrice, tradedPrice: h.tradedPrice, besPrice: h.besPrice })),
    watchlist: state.watchlist || [],
    valueSnaps: (state.valueSnaps || []).slice(-12),
    commissionRate: state.commissionRate,
  };
}

async function load(force = false) {
  if (loading || (!force && last && Date.now() - lastAt < 90_000)) return;
  if (!state.holdings.length && !(state.watchlist || []).length) { last = null; paint(); return; }
  loading = true;
  try {
    last = await account.todayCard(payload());
    lastAt = Date.now();
  } catch { /* keep the last card; the card hides when there is nothing */ }
  loading = false;
  paint();
}

function newsHtml(a, pro) {
  const ai = a.ai ? `<div class="td-ai"><b>AI summary</b> ${esc(a.ai)}</div>` : '';
  const btn = !a.ai && a.pdf
    ? (pro ? `<button class="link-btn" type="button" data-sum="${esc(a.link)}">✨ AI summary</button>` : '<button class="link-btn" type="button" data-pro="AI report summaries">✨ AI summary <span class="pro-tag">PRO</span></button>')
    : '';
  return `<li><b>${esc(a.symbol)}</b> · <a href="${esc(a.link)}" target="_blank" rel="noopener">${esc(a.title)}</a> ${btn}${ai}</li>`;
}

function paint() {
  const onboard = renderOnboard();
  const el = $('#todayCard');
  if (!el) return;
  const d = last;
  const pro = isPremium();
  const tax = taxSeason();
  if (!d || (!d.count && !d.watch?.length)) {
    el.hidden = !(tax && pro && !onboard);
    if (!el.hidden) el.innerHTML = taxHtml(pro);
    return;
  }
  const parts = [];
  if (d.count) {
    parts.push(`<div class="td-big">
      <div><span class="t-muted">Today</span><b class="${tone(d.total.day)}">${money(d.total.day)}</b><span class="${tone(d.total.day)}">${pct(d.total.dayPct)}</span></div>
      ${d.week ? `<div><span class="t-muted">This week</span><b class="${tone(d.week.change)}">${money(d.week.change)}</b><span class="${tone(d.week.change)}">${pct(d.week.pct)}</span></div>` : ''}
      ${d.best ? `<div><span class="t-muted">Best today</span><b>${esc(d.best.symbol)}</b><span class="${tone(d.best.pct)}">${pct(d.best.pct)}</span></div>` : ''}
      ${d.worst ? `<div><span class="t-muted">Weakest</span><b>${esc(d.worst.symbol)}</b><span class="${tone(d.worst.pct)}">${pct(d.worst.pct)}</span></div>` : ''}
    </div>`);
  }
  if (d.xd?.length) {
    parts.push(`<div class="td-sec"><h4>📅 XD dates, next 7 days</h4><ul class="td-list">${d.xd.map((x) => `<li><b>${esc(x.symbol)}</b> ${x.days === 0 ? 'today' : x.days === 1 ? 'tomorrow' : `in ${x.days} days`}${x.dps ? ` · Rs ${fmt(x.dps)}/share` : ''}${x.expected ? ` · ≈ Rs ${fmt(x.expected)} for you` : ''}</li>`).join('')}</ul></div>`);
  }
  if (d.news?.length) {
    parts.push(`<div class="td-sec"><h4>📰 Announcements for your shares</h4><ul class="td-list">${d.news.map((a) => newsHtml(a, pro)).join('')}</ul></div>`);
  }
  if (d.watch?.length) {
    parts.push(`<div class="td-sec"><h4>👀 Your watchlist</h4><div class="td-chips">${d.watch.map((w) => `<span class="td-chip"><b>${esc(String(w.symbol).split('.')[0])}</b> ${fmt(w.price)} <span class="${tone(w.pct)}">${pct(w.pct)}</span></span>`).join('')}
      <a class="link-btn" href="#fund">Manage</a></div></div>`);
  } else if (d.count) {
    parts.push('<p class="hint td-tip">Tip: add shares you are watching to your <a href="#fund">watchlist</a> (Fundamentals tab) to see them here and in the evening summary.</p>');
  }
  if (tax) parts.push(taxHtml(pro));
  const pushBtn = currentUser() && pushSupported() && !pushOn && !state.settings.pushOff
    ? '<button class="btn sm" type="button" data-ob="push">🔔 Evening notification</button>' : '';
  el.innerHTML = `<div class="td-head"><div><b>Today for you</b> <span class="t-muted">${esc(new Date(d.day).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }))}${d.aspi ? ` · ASPI <span class="${tone(d.aspi.pct)}">${pct(d.aspi.pct)}</span>` : ''}</span></div>${pushBtn}</div>${parts.join('')}`;
  el.hidden = false;
}

function taxHtml(pro) {
  return `<div class="td-tax"><b>🧾 Tax year ends 31 March.</b> ${pro
    ? 'Your tax &amp; dividend report (dividends, WHT and realized profit for the year) is ready. <a href="#pro">Open Premium → Reports</a>'
    : 'Premium makes a full tax &amp; dividend report for the year in one click. <button class="link-btn" type="button" data-pro="Tax &amp; dividend report">See Premium</button>'}</div>`;
}

async function onClick(e) {
  const pro = e.target.closest('[data-pro]');
  if (pro) { openPremium(pro.dataset.pro); return; }
  const sum = e.target.closest('[data-sum]');
  if (sum) {
    sum.disabled = true;
    sum.textContent = 'Reading the report…';
    try {
      const r = await account.summariseReport(sum.dataset.sum);
      const item = last?.news?.find((a) => a.link === sum.dataset.sum);
      if (item) item.ai = r.summary?.en || (r.highlights || []).join(' ') || 'No summary.';
      paint();
    } catch (err) {
      toast(err.message || 'Could not read the report.', { error: true });
      sum.disabled = false;
      sum.textContent = '✨ AI summary';
    }
    return;
  }
  const b = e.target.closest('[data-ob]');
  if (!b) return;
  const act = b.dataset.ob;
  if (act === 'hide') { state.settings.onboardHidden = true; commit('settings'); paint(); }
  else if (act === 'add') $('#addBtn')?.click();
  else if (act === 'import') $('#importBtn')?.click();
  else if (act === 'rate') { setFlag('cse_ob_rate'); $('#commissionRate')?.focus(); paint(); }
  else if (act === 'signin') window.__csePromptSignIn?.();
  else if (act === 'wa') { setFlag('cse_ob_daily'); setTimeout(paint, 300); }
  else if (act === 'push') { if (await enablePush()) { pushOn = true; setFlag('cse_ob_daily'); paint(); } }
}

export function initToday() {
  const view = $('#view-portfolio');
  if (!view || $('#todayCard')) return;
  const ob = document.createElement('section');
  ob.className = 'card onboard';
  ob.id = 'onboardCard';
  ob.hidden = true;
  const td = document.createElement('section');
  td.className = 'card today';
  td.id = 'todayCard';
  td.hidden = true;
  td.setAttribute('aria-label', 'Today for you');
  const anchor = $('#summaryCards');
  view.insertBefore(ob, anchor);
  view.insertBefore(td, anchor);
  [ob, td].forEach((x) => x.addEventListener('click', onClick));
  $('#commissionRate')?.addEventListener('change', () => { setFlag('cse_ob_rate'); paint(); });
  onChange((topic) => {
    if (['prices', 'holdings', 'all', 'watchlist', 'data'].includes(topic)) load(topic !== 'prices');
    else if (topic === 'settings') paint();
  });
  pushEnabled().then((on) => { pushOn = on; paint(); });
  paint();
  load(true);
}
