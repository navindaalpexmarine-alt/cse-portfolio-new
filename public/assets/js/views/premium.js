/**
 * ⭐ Premium tab: several portfolios, synced price alerts, yearly tax &
 * dividend report, P&L history and full Excel export.
 *
 * Everyone can see what each tool does; using it needs Premium
 * (requirePremium opens the upgrade dialog). Tools only: no advice,
 * no recommendations, no target prices.
 */
import { checkCard, initCheck } from './pro-check.js';
import { enablePush, pushEnabled } from '../core/push.js';
import { commit, onChange, state } from '../core/store.js';
import { baseSym, computeRow, normalizeSymbol, sectorOf } from '../core/finance.js';
import { ensureChart, ensureXLSX } from '../core/loader.js';
import {
  allPortfolioData, createPortfolio, deletePortfolio, isFirstPortfolio, listPortfolios, MAX_PORTFOLIOS,
  renamePortfolio, switchPortfolio,
} from '../core/portfolios.js';
import { isPremium, onPremiumChange, openPremium, premium, refreshPremium, requireOwnData, requirePremium, untilText } from '../core/premium.js';
import { currentUser } from '../core/sync.js';
import { ensureMarketSymbols, findSymbol, populateSymbolSelects } from '../core/symbols.js';
import { confirmDialog, promptForm, toast } from '../core/ui.js';
import { $, cssVar, esc, fmt, fmtInt, todayISO } from '../core/utils.js';
import { initTools, renderTools, toolCards } from './pro-tools.js';
import { companyCards, initCompany, renderCompany } from './pro-company.js';
import { initScreener, renderScreenerCards, screenerCards } from './pro-screener.js';
import { initWealth, refreshWealthFeeds, renderWealth, wealthCards, wealthStartupAlerts } from './pro-wealth.js';

const WHT = 0.15; // withholding tax on dividends (final tax)
const rs = (n) => `Rs ${fmt(n)}`;
const sgn = (n) => `${n >= 0 ? '+' : '−'}Rs ${fmt(Math.abs(n))}`;
const tone = (n) => (n >= 0 ? 't-pos' : 't-neg');
let chart = null;

/* =====================================================================
 * Pure calculations (exported for tests)
 * ===================================================================== */

/** Tax year label "2025/26" -> [start, end] ISO days (1 April – 31 March). */
export function periodRange(key) {
  const m = /^(\d{4})\/\d{2}$/.exec(key);
  if (m) { const y = Number(m[1]); return [`${y}-04-01`, `${y + 1}-03-31`]; }
  const y = Number(key);
  return [`${y}-01-01`, `${y}-12-31`];
}

/** Shares held of `sym` on `day`: from the logged transactions when there are any, else the current balance. */
export function qtyOn(p, sym, day) {
  const base = baseSym(sym);
  const tx = p.transactions.filter((t) => baseSym(t.symbol) === base);
  if (!tx.length || !day) return p.holdings.find((h) => baseSym(h.name) === base)?.balance || 0;
  return Math.max(0, tx.filter((t) => t.date && t.date < day).reduce((q, t) => q + (t.type === 'buy' ? t.qty : -t.qty), 0));
}

/** Dividends paid in [from, to] for one portfolio. */
export function dividendsIn(p, from, to) {
  return p.divEvents.filter((e) => e.status === 'Paid').map((e) => {
    const day = (e.pay || e.xd || '').slice(0, 10);
    if (!day || day < from || day > to) return null;
    const qty = qtyOn(p, e.symbol, (e.xd || e.pay || '').slice(0, 10));
    const gross = qty * (e.dps || 0);
    return { day, symbol: baseSym(e.symbol), type: e.type, dps: e.dps, qty, gross, wht: gross * WHT, net: gross * (1 - WHT) };
  }).filter((d) => d && d.gross > 0).sort((a, b) => a.day.localeCompare(b.day));
}

/** Sells, realized P&L and fees in [from, to] for one portfolio. */
export function tradesIn(p, from, to) {
  const tx = p.transactions.filter((t) => t.date && t.date >= from && t.date <= to);
  const sells = tx.filter((t) => t.type === 'sell').sort((a, b) => a.date.localeCompare(b.date));
  return {
    sells,
    realized: sells.reduce((s, t) => s + t.realized, 0),
    proceeds: sells.reduce((s, t) => s + t.net, 0),
    bought: tx.filter((t) => t.type === 'buy').reduce((s, t) => s + t.net, 0),
    fees: tx.reduce((s, t) => s + t.fee, 0),
    count: tx.length,
  };
}

/** Realized profit, dividends and fees per calendar year (last `years`). */
export function yearly(portfolios, years = 5, now = new Date()) {
  const last = now.getFullYear();
  const out = [];
  for (let y = last - years + 1; y <= last; y++) {
    const [from, to] = periodRange(String(y));
    let realized = 0, divs = 0, fees = 0;
    for (const p of portfolios) {
      const t = tradesIn(p, from, to);
      realized += t.realized; fees += t.fees;
      divs += dividendsIn(p, from, to).reduce((s, d) => s + d.net, 0);
    }
    out.push({ year: y, realized, divs, fees, total: realized + divs });
  }
  return out;
}

/** All-time realized profit and dividends per share. */
export function byShare(portfolios) {
  const map = new Map();
  const row = (s) => map.get(s) || map.set(s, { symbol: s, realized: 0, divs: 0, sells: 0 }).get(s);
  for (const p of portfolios) {
    p.transactions.filter((t) => t.type === 'sell').forEach((t) => { const r = row(baseSym(t.symbol)); r.realized += t.realized; r.sells++; });
    dividendsIn(p, '0000-01-01', '9999-12-31').forEach((d) => { row(d.symbol).divs += d.net; });
  }
  return [...map.values()].map((r) => ({ ...r, total: r.realized + r.divs })).sort((a, b) => b.total - a.total);
}

/** Current (unrealized) position by sector. */
export function bySector(portfolios, rate) {
  const map = new Map();
  for (const p of portfolios) {
    for (const h of p.holdings.filter((x) => x.balance > 0)) {
      const c = computeRow(h, rate);
      const s = sectorOf(h.name);
      const r = map.get(s) || map.set(s, { sector: s, cost: 0, mv: 0, gl: 0, n: 0 }).get(s);
      r.cost += h.totalCost || 0; r.mv += c.marketValue; r.gl += c.gainLoss; r.n++;
    }
  }
  const total = [...map.values()].reduce((s, r) => s + r.mv, 0);
  return [...map.values()].map((r) => ({ ...r, pct: total ? (r.mv / total) * 100 : 0, glPct: r.cost ? (r.gl / r.cost) * 100 : 0 })).sort((a, b) => b.mv - a.mv);
}

/* =====================================================================
 * Layout
 * ===================================================================== */

const lock = () => (isPremium() ? '' : '<span class="pro-lock" title="Premium">⭐ Premium</span>');
const box = (id, icon, title, sub, body) => `
  <section class="card pro-card" id="${id}">
    <div class="pro-head"><span class="pro-ico" aria-hidden="true">${icon}</span><div><h3>${title} <span class="pro-lock-slot"></span></h3><p class="hint">${sub}</p></div></div>
    ${body}
  </section>`;

function periodOptions() {
  const now = new Date();
  const ty = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1; // current tax year start
  const opts = [];
  for (let y = ty; y > ty - 6; y--) opts.push(`<option value="${y}/${String((y + 1) % 100).padStart(2, '0')}">Tax year ${y}/${String((y + 1) % 100).padStart(2, '0')} (Apr–Mar)</option>`);
  for (let y = now.getFullYear(); y > now.getFullYear() - 6; y--) opts.push(`<option value="${y}">Calendar year ${y}</option>`);
  return opts.join('');
}

function skeleton() {
  const more = toolCards();
  $('#proRoot').innerHTML = `
    <div class="pro-hero" id="proHero"></div>
    <section class="card pro-checklist" id="proChecklist" aria-label="Set up Premium" hidden></section>
    <section class="card pro-invite" id="proInvite" aria-label="Invite a friend"></section>
    <nav class="ins-jump" aria-label="Jump to a Premium tool">
      <a href="#proPortfolios">📁 Portfolios</a><a href="#proAlerts">🔔 Alerts</a><a href="#proScr">🔎 Screener</a><a href="#proVal">📈 Value history</a><a href="#proCo">🏢 Company analysis</a><a href="#proBt">🔙 What if</a><a href="#proCross">🔀 Crossings</a><a href="#proDeal">👔 Director dealings</a><a href="#proWorth">💼 Net worth</a><a href="#proMargin">🏦 Margin</a><a href="#proRights">➗ Rights</a><a href="#proCal">🗓️ Dividend calendar</a>
      <a href="#proXirr">💹 True return</a><a href="#proRisk">🛡️ Risk</a><a href="#proReport">🧾 Tax report</a><a href="#proHistory">📈 P&amp;L history</a>
      <a href="#proNote">📥 Contract notes</a><a href="#proCmp">⚖️ Compare</a><a href="#proCa">🔁 Bonus &amp; splits</a><a href="#proShare">🔗 Share</a><a href="#proMail">✉️ Monthly e-mail</a><a href="#proExport">📊 Excel</a>
    </nav>
    <div class="pro-grid">
      ${box('proPortfolios', '📁', 'Portfolios', `Keep separate portfolios for yourself, family or a company (up to ${MAX_PORTFOLIOS}). Every tab shows the one you open.`, `
        <div id="pfList" class="pf-list"></div>
        <div class="row-inline wrap-gap" style="margin:12px 0 0"><button class="btn primary" type="button" id="pfNew">+ New portfolio</button></div>`)}
      ${box('proAlerts', '🔔', 'Price alerts', 'Saved to your account, so they work on every device. Checked each time prices refresh, with a phone notification, and listed in your daily email at the close.', `
        <form class="pro-form" id="paForm" autocomplete="off">
          <label>Share<input id="paSym" list="fundDatalist" placeholder="e.g. COMB" required></label>
          <label>When price is<select id="paOp" class="select"><option value="above">at or above</option><option value="below">at or below</option></select></label>
          <label>Price (Rs)<input id="paPrice" type="number" min="0.01" step="0.01" inputmode="decimal" required></label>
          <label class="wide">Note (optional)<input id="paNote" maxlength="80" placeholder="e.g. my own level"></label>
          <button class="btn primary" type="submit">+ Add alert</button>
        </form>
        <div id="paList"></div>
        <div class="row-inline wrap-gap" style="margin:10px 0 0"><button class="btn ghost sm" type="button" id="paNotify"></button></div>`)}
      ${screenerCards()}
      ${checkCard()}
      ${companyCards()}
      ${wealthCards()}
      ${more.early}
      ${box('proReport', '🧾', 'Yearly tax & dividend report', 'Dividends received with 15% WHT, realized profit and fees for one year. Ready for your records or your accountant.', `
        <div class="pro-form">
          <label>Period<select id="rpPeriod" class="select">${periodOptions()}</select></label>
          <label>Portfolio<select id="rpPortfolio" class="select"></select></label>
        </div>
        <div id="rpOut"></div>
        <div class="row-inline wrap-gap" style="margin:12px 0 0">
          <button class="btn primary" type="button" id="rpPrint">🖨️ Print / save PDF</button>
          <button class="btn" type="button" id="rpXlsx">↓ Excel</button>
        </div>`)}
      ${box('proHistory', '📈', 'P&L history', 'Realized profit and dividends (after WHT) for the last 5 years, plus results by share and by sector.', `
        <div class="pro-chart"><canvas id="phChart" aria-label="Realized profit and dividends by year"></canvas></div>
        <div id="phOut"></div>`)}
      ${more.late}
      ${box('proExport', '📊', 'Full Excel export', 'One workbook with every portfolio: holdings, transactions, dividends and price alerts.', `
        <button class="btn primary" type="button" id="xlAll">↓ Download Excel workbook</button>`)}
    </div>
    <p class="hint pro-note">Figures come from what you entered (holdings, transactions and dividends marked <b>Paid</b>). Dividend shares are counted from your transactions on the XD date, or your current balance when there are none. Please check against your CDS and broker statements. Tools only, not investment or tax advice.</p>`;
}

/* =====================================================================
 * Rendering
 * ===================================================================== */

function renderHero() {
  const p = premium();
  const user = currentUser();
  $('#proHero').innerHTML = p.active
    ? `<div><b>⭐ Premium is active</b>${p.owner ? ' (site owner)' : p.until ? ` · until ${esc(untilText(p.until))}` : ''}
         ${!p.owner && /^(month|1m)$/.test(String(p.plan || '')) ? '<div class="hint" style="margin-top:3px">💡 Yearly is Rs 3,000: 2 months free (save Rs 600) and no monthly renewals. Choose <b>Yearly</b> when you renew.</div>' : ''}</div>
       <div class="row-inline wrap-gap">${p.owner ? '' : '<button class="btn sm" type="button" data-premium>Renew</button>'}<button class="btn sm ghost" type="button" data-feedback="suggestion" title="Pro members' requests are read first">💡 Request a feature</button></div>`
    : `<div><b>⭐ Premium tools</b> · Rs 300 a month or Rs 3,000 a year${user ? '' : ' · free account needed'}</div>
       <button class="btn primary" type="button" data-premium>Get Premium</button>`;
  document.querySelectorAll('#proRoot .pro-lock-slot').forEach((el) => { el.innerHTML = lock(); });
}

/* ---------- Premium set-up checklist ---------- */
let pushOnHere = false;
function renderChecklist() {
  const el = $('#proChecklist');
  if (!el) return;
  if (!isPremium() || state.settings.proChecklistHidden) { el.hidden = true; return; }
  const steps = [
    { done: (state.portfolios || []).length > 1, t: 'Make a second portfolio', s: 'Family, company or long-term: switch at the top of this tab.' },
    { done: (state.priceAlerts || []).length > 0, t: 'Set a price alert', s: 'Alerts → pick a share and a price. Checked every evening.' },
    { done: (state.transactions || []).length > 0, t: 'Add your trades', s: 'Upload a contract note PDF or add buys and sells, for realized profit and the tax report.' },
    { done: pushOnHere, t: 'Turn on the evening notification', s: 'A one-line summary on this phone after the close.', btn: '🔔 Turn on', act: 'push' },
    { done: !state.settings.digestOptOut, t: 'Keep the e-mail summary on', s: 'Your monthly report and announcement summaries arrive by e-mail.', btn: 'Settings', act: 'settings' },
    { done: !!invite?.rewards, t: 'Invite a friend', s: 'You both get 1 free month when they buy Premium.' },
  ];
  const left = steps.filter((x) => !x.done).length;
  if (!left) { el.hidden = true; return; }
  el.innerHTML = `<div class="ob-head"><div><b>✅ Get the most from Premium</b> <span class="t-muted">${steps.length - left} of ${steps.length} done</span></div><button class="link-btn" type="button" data-ck="hide">Hide</button></div>
    <div class="ob-bar"><span style="width:${((steps.length - left) / steps.length) * 100}%"></span></div>
    <ol>${steps.map((x) => `<li class="${x.done ? 'done' : ''}"><span class="ob-tick" aria-hidden="true">${x.done ? '✓' : ''}</span><span><b>${esc(x.t)}</b>${x.done ? '' : ` <span class="t-muted">· ${esc(x.s)}</span>`}</span>${!x.done && x.btn ? `<button class="btn sm" type="button" data-ck="${x.act}">${esc(x.btn)}</button>` : ''}</li>`).join('')}</ol>`;
  el.hidden = false;
}

async function onChecklistClick(e) {
  const b = e.target.closest('[data-ck]');
  if (!b) return;
  if (b.dataset.ck === 'hide') { state.settings.proChecklistHidden = true; commit('settings'); renderChecklist(); }
  else if (b.dataset.ck === 'push') { if (await enablePush()) { pushOnHere = true; renderChecklist(); } }
  else if (b.dataset.ck === 'settings') $('#settingsBtn')?.click();
}

/* ---------- invite a friend (referral) ---------- */
let invite = null;
async function renderInvite() {
  const el = $('#proInvite');
  if (!el) return;
  const head = '<div><b>🎁 Invite a friend · 1 month free for both</b><p class="hint" style="margin:4px 0 0">When a friend signs up with your link and buys Premium, you both get 1 extra month.</p></div>';
  if (!currentUser()) { el.innerHTML = `${head}<button class="btn sm" type="button" data-signin-invite>Sign in to get your link</button>`; return; }
  if (!invite) {
    el.innerHTML = `${head}<p class="hint">Loading your link…</p>`;
    try {
      const res = await fetch('api/premium?action=referral', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error();
      invite = await res.json();
    } catch { el.innerHTML = `${head}<p class="hint">Could not load your invite link. Check your connection.</p>`; return; }
  }
  el.innerHTML = `${head}
    <div class="row-inline wrap-gap pro-invite-row">
      <input class="search mono" id="inviteLink" readonly value="${esc(invite.link)}" aria-label="Your invite link">
      <button class="btn primary sm" type="button" data-invite-copy>Copy link</button>
      <a class="btn sm" style="background:#25D366;border-color:#25D366;color:#0B0F14" target="_blank" rel="noopener"
        href="https://wa.me/?text=${encodeURIComponent(`I track my Sri Lankan shares with SL Market Watch (free). Sign up with my link and we both get 1 month of Premium free when you upgrade: ${invite.link}`)}">WhatsApp</a>
    </div>
    <p class="hint" style="margin:6px 0 0">${invite.rewards ? `You have earned ${invite.rewards} free month${invite.rewards === 1 ? '' : 's'} so far. ` : ''}${invite.invited ? 'You joined with a friend\'s link: your first Premium payment gets 1 extra month. ' : ''}Up to ${invite.max} free months.</p>`;
}

function onInviteClick(e) {
  if (e.target.closest('[data-signin-invite]')) { window.__csePromptSignIn?.(); return; }
  if (!e.target.closest('[data-invite-copy]')) return;
  const link = $('#inviteLink')?.value || '';
  navigator.clipboard?.writeText(link).then(() => toast('Invite link copied'), () => { $('#inviteLink')?.select(); toast('Select and copy the link'); });
}

function renderPortfolios() {
  const list = listPortfolios();
  $('#pfList').innerHTML = list.map((p) => `
    <div class="pf-row ${p.active ? 'on' : ''}" data-pf="${esc(p.id)}">
      <div><b>${esc(p.name)}</b> <span class="hint">${p.count} share${p.count === 1 ? '' : 's'}${p.active ? ' · open now' : ''}</span></div>
      <div class="pf-actions">
        ${p.active ? '' : '<button class="btn sm" type="button" data-pf-open>Open</button>'}
        <button class="btn sm ghost" type="button" data-pf-rename>Rename</button>
        ${p.active || isFirstPortfolio(p.id) ? '' : '<button class="btn sm ghost" type="button" data-pf-del>Delete</button>'}
      </div>
    </div>`).join('');
  $('#rpPortfolio').innerHTML = (list.length > 1 ? '<option value="all">All portfolios</option>' : '')
    + list.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  renderSwitcher();
}

/** Small portfolio picker at the top of the Portfolio tab (only when there is more than one). */
export function renderSwitcher() {
  const bar = $('#pfSwitch');
  if (!bar) return;
  const list = listPortfolios();
  bar.hidden = list.length < 2;
  if (list.length < 2) return;
  bar.innerHTML = `<label for="pfSwitchSel">Portfolio</label>
    <select id="pfSwitchSel" class="select">${list.map((p) => `<option value="${esc(p.id)}" ${p.active ? 'selected' : ''}>${esc(p.name)} (${p.count})</option>`).join('')}</select>
    <a href="#pro" class="hint">Manage</a>`;
}

function priceNow(sym) {
  const full = normalizeSymbol(sym);
  return state.priceMap[full]?.price || state.priceMap[sym]?.price || 0;
}

function renderAlerts() {
  const list = state.priceAlerts;
  $('#paList').innerHTML = list.length ? `<ul class="alert-list pro-alerts">${list.map((a) => {
    const now = priceNow(a.symbol);
    const gap = now ? ((a.price - now) / now) * 100 : null;
    return `<li data-pa="${esc(a.id)}" class="${a.on ? '' : 'off'}">
      <span><b>${esc(baseSym(a.symbol))}</b> ${a.op === 'above' ? '≥' : '≤'} ${rs(a.price)}${a.note ? ` <span class="t-muted">· ${esc(a.note)}</span>` : ''}<br>
      <span class="t-muted">now ${now ? rs(now) : '—'}${gap != null ? ` · ${gap >= 0 ? '+' : ''}${gap.toFixed(1)}% away` : ''}${a.hitAt ? ` · reached ${esc(new Date(a.hitAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }))}` : ''}</span></span>
      <span class="pf-actions">
        ${a.hitAt ? '<button class="btn sm" type="button" data-pa-rearm>Re-arm</button>' : ''}
        <button class="btn sm ghost" type="button" data-pa-toggle>${a.on ? 'Pause' : 'Resume'}</button>
        <button class="w-del" type="button" data-pa-del aria-label="Delete alert">×</button>
      </span></li>`;
  }).join('')}</ul>` : '<p class="t-muted">No price alerts yet.</p>';
  const b = $('#paNotify');
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  b.textContent = perm === 'granted' && state.settings.notify ? '🔔 Notifications on this device: on' : perm === 'denied' ? '🔕 Notifications blocked in browser settings' : '🔔 Turn on notifications on this device';
  b.disabled = perm === 'denied' || perm === 'unsupported';
}

function chosenPortfolios() {
  const all = allPortfolioData();
  const v = $('#rpPortfolio')?.value || 'all';
  return v === 'all' ? all : all.filter((p) => p.id === v);
}

function buildReport() {
  const period = $('#rpPeriod').value;
  const [from, to] = periodRange(period);
  const ports = chosenPortfolios();
  const divs = ports.flatMap((p) => dividendsIn(p, from, to).map((d) => ({ ...d, portfolio: p.name })));
  const trades = ports.map((p) => ({ p, t: tradesIn(p, from, to) }));
  const sells = trades.flatMap(({ p, t }) => t.sells.map((s) => ({ ...s, portfolio: p.name })));
  const sum = (a, k) => a.reduce((s, x) => s + x[k], 0);
  const realized = trades.reduce((s, x) => s + x.t.realized, 0);
  const fees = trades.reduce((s, x) => s + x.t.fees, 0);
  const label = /\//.test(period) ? `Tax year ${period} (1 Apr ${from.slice(0, 4)} – 31 Mar ${to.slice(0, 4)})` : `Calendar year ${period}`;
  return {
    label, from, to, divs, sells, realized, fees,
    gross: sum(divs, 'gross'), wht: sum(divs, 'wht'), net: sum(divs, 'net'),
    proceeds: trades.reduce((s, x) => s + x.t.proceeds, 0),
    bought: trades.reduce((s, x) => s + x.t.bought, 0),
    names: ports.map((p) => p.name).join(', '),
    many: ports.length > 1,
  };
}

function reportHtml(r, { full = false } = {}) {
  const max = full ? Infinity : 8;
  const divRows = r.divs.slice(0, max).map((d) => `<tr><td class="left">${esc(d.day)}</td><td class="left"><b>${esc(d.symbol)}</b>${r.many ? ` <span class="t-muted">${esc(d.portfolio)}</span>` : ''}</td>
    <td>${fmtInt(d.qty)}</td><td>${fmt(d.dps)}</td><td>${fmt(d.gross)}</td><td>${fmt(d.wht)}</td><td><b>${fmt(d.net)}</b></td></tr>`).join('');
  const sellRows = r.sells.slice(0, max).map((s) => `<tr><td class="left">${esc(s.date)}</td><td class="left"><b>${esc(baseSym(s.symbol))}</b>${r.many ? ` <span class="t-muted">${esc(s.portfolio)}</span>` : ''}</td>
    <td>${fmtInt(s.qty)}</td><td>${fmt(s.price)}</td><td>${fmt(s.net)}</td><td>${fmt(s.fee)}</td><td class="${tone(s.realized)}"><b>${sgn(s.realized)}</b></td></tr>`).join('');
  const more = (n) => (!full && n > max ? `<p class="hint">+ ${n - max} more in the PDF / Excel.</p>` : '');
  return `
    <div class="pro-sum">
      <div><span>Dividends (gross)</span><b>${rs(r.gross)}</b></div>
      <div><span>WHT 15%</span><b>${rs(r.wht)}</b></div>
      <div><span>Dividends (net)</span><b class="t-pos">${rs(r.net)}</b></div>
      <div><span>Realized profit</span><b class="${tone(r.realized)}">${sgn(r.realized)}</b></div>
      <div><span>Fees paid</span><b>${rs(r.fees)}</b></div>
      <div><span>Net result</span><b class="${tone(r.realized + r.net)}">${sgn(r.realized + r.net)}</b></div>
    </div>
    <h4>Dividends received (${r.divs.length})</h4>
    ${r.divs.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Paid</th><th class="left">Share</th><th>Shares</th><th>DPS</th><th>Gross</th><th>WHT</th><th>Net</th></tr></thead><tbody>${divRows}</tbody></table></div>${more(r.divs.length)}`
      : '<p class="t-muted">No dividends marked <b>Paid</b> in this period (Dividends tab → set status to Paid).</p>'}
    <h4>Shares sold (${r.sells.length})</h4>
    ${r.sells.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Date</th><th class="left">Share</th><th>Qty</th><th>Price</th><th>Net</th><th>Fee</th><th>Realized</th></tr></thead><tbody>${sellRows}</tbody></table></div>${more(r.sells.length)}`
      : '<p class="t-muted">No sells logged in this period (History tab).</p>'}`;
}

/** Shown in place of the figures until Premium is active. */
const locked = (what) => `<div class="pro-locked">
  <p><b>🔒 ${what}</b> is part of Premium.</p>
  <button class="btn primary" type="button" data-premium="${esc(what)}">Unlock with Premium</button></div>`;

function renderReport() {
  $('#rpOut').innerHTML = isPremium() ? reportHtml(buildReport()) : locked('Your yearly tax & dividend report');
}

async function renderHistory() {
  const wrap = $('#phChart')?.parentElement;
  if (!isPremium()) {
    chart?.destroy(); chart = null;
    if (wrap) wrap.hidden = true;
    $('#phOut').innerHTML = locked('Your P&L history');
    return;
  }
  const ports = allPortfolioData();
  const ys = yearly(ports);
  const shares = byShare(ports).slice(0, 15);
  const sectors = bySector(ports, state.commissionRate);
  $('#phOut').innerHTML = `
    <div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Year</th><th>Realized</th><th>Dividends (net)</th><th>Fees</th><th>Total</th></tr></thead><tbody>
      ${ys.slice().reverse().map((y) => `<tr><td class="left"><b>${y.year}</b></td><td class="${tone(y.realized)}">${sgn(y.realized)}</td><td>${fmt(y.divs)}</td><td>${fmt(y.fees)}</td><td class="${tone(y.total)}"><b>${sgn(y.total)}</b></td></tr>`).join('')}
    </tbody></table></div>
    <h4>By share (all time)</h4>
    ${shares.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Share</th><th>Sells</th><th>Realized</th><th>Dividends</th><th>Total</th></tr></thead><tbody>
      ${shares.map((s) => `<tr><td class="left"><b>${esc(s.symbol)}</b></td><td>${s.sells}</td><td class="${tone(s.realized)}">${sgn(s.realized)}</td><td>${fmt(s.divs)}</td><td class="${tone(s.total)}"><b>${sgn(s.total)}</b></td></tr>`).join('')}
    </tbody></table></div>` : '<p class="t-muted">Log sells in History and mark dividends Paid to see results by share.</p>'}
    <h4>By sector (open positions now)</h4>
    ${sectors.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Sector</th><th>Shares</th><th>Value</th><th>Weight</th><th>Unrealized</th></tr></thead><tbody>
      ${sectors.map((s) => `<tr><td class="left">${esc(s.sector)}</td><td>${s.n}</td><td>${fmt(s.mv)}</td><td>${s.pct.toFixed(1)}%</td><td class="${tone(s.gl)}">${sgn(s.gl)} <span class="t-muted">(${s.glPct.toFixed(1)}%)</span></td></tr>`).join('')}
    </tbody></table></div>` : '<p class="t-muted">No open positions.</p>'}`;
  try {
    const Chart = await ensureChart();
    const cv = $('#phChart');
    if (!cv?.isConnected) return;
    chart?.destroy();
    chart = new Chart(cv, {
      type: 'bar',
      data: {
        labels: ys.map((y) => String(y.year)),
        datasets: [
          { label: 'Realized profit', data: ys.map((y) => Math.round(y.realized)), backgroundColor: cssVar('--gold'), borderRadius: 4 },
          { label: 'Dividends (net)', data: ys.map((y) => Math.round(y.divs)), backgroundColor: cssVar('--pos'), borderRadius: 4 },
        ],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { position: 'bottom' }, tooltip: { callbacks: { label: (c) => ` ${c.dataset.label}: Rs ${fmtInt(c.raw)}` } } },
        scales: { x: { grid: { display: false } }, y: { ticks: { maxTicksLimit: 5, callback: (v) => fmtInt(v) } } },
      },
    });
    if (wrap) wrap.hidden = false;
  } catch { if (wrap) wrap.hidden = true; /* offline: tables still show */ }
}

function render(topic) {
  if (!$('#proHero')) return;
  renderHero();
  renderInvite().then(renderChecklist);
  renderChecklist();
  renderPortfolios();
  renderAlerts();
  renderReport();
  renderHistory();
  renderTools();
  renderWealth();
  renderCompany();
  renderScreenerCards(topic);
}

/* =====================================================================
 * Actions
 * ===================================================================== */

function printReport() {
  if (!requirePremium('The yearly tax & dividend report')) return;
  const r = buildReport();
  const w = window.open('', '_blank');
  if (!w) { toast('Allow pop-ups to print the report', { error: true }); return; }
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>SL Market Watch · ${esc(r.label)}</title>
    <style>body{font:13px/1.5 Arial,sans-serif;color:#111;margin:28px}h1{font:700 20px Georgia,serif;margin:0}h4{margin:18px 0 6px}
    .meta{color:#555;margin:2px 0 14px}.pro-sum{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:10px 0}
    .pro-sum div{border:1px solid #ddd;border-radius:8px;padding:8px}.pro-sum span{display:block;color:#666;font-size:11px}
    table{width:100%;border-collapse:collapse}th,td{padding:5px 6px;border-bottom:1px solid #e5e5e5;text-align:right}.left{text-align:left}
    .t-muted,.hint{color:#666}.t-pos{color:#0a7a3d}.t-neg{color:#b42318}.foot{margin-top:20px;color:#666;font-size:11px}</style></head><body>
    <h1>SL Market Watch · Tax &amp; dividend report</h1>
    <div class="meta">${esc(r.label)} · Portfolio: ${esc(r.names)} · ${esc(currentUser()?.name || currentUser()?.email || '')} · printed ${esc(todayISO())}</div>
    ${reportHtml(r, { full: true })}
    <p class="foot">Dividends: shares held on the XD date × DPS, for dividends marked Paid. WHT 15% is the final tax on dividends. Listed shares are not subject to capital gains tax. Based on the records you entered; check against your CDS and broker statements. Not tax advice.</p>
    </body></html>`);
  w.document.close();
  w.focus();
  setTimeout(() => w.print(), 300);
}

async function reportXlsx() {
  if (!requirePremium('The yearly tax & dividend report')) return;
  const r = buildReport();
  const XLSX = await ensureXLSX();
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['SL Market Watch · Tax & dividend report'], [r.label], ['Portfolio', r.names], [],
    ['Dividends gross (Rs)', round(r.gross)], ['WHT 15% (Rs)', round(r.wht)], ['Dividends net (Rs)', round(r.net)],
    ['Realized profit (Rs)', round(r.realized)], ['Fees paid (Rs)', round(r.fees)], ['Net result (Rs)', round(r.realized + r.net)],
  ]), 'Summary');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(r.divs.map((d) => ({
    Paid: d.day, Portfolio: d.portfolio, Share: d.symbol, Type: d.type, Shares: d.qty, DPS: d.dps, Gross: round(d.gross), WHT: round(d.wht), Net: round(d.net),
  }))), 'Dividends');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(r.sells.map((s) => ({
    Date: s.date, Portfolio: s.portfolio, Share: baseSym(s.symbol), Qty: s.qty, Price: s.price, Gross: round(s.gross), Fee: round(s.fee), Net: round(s.net), Realized: round(s.realized),
  }))), 'Sells');
  XLSX.writeFile(wb, `slmw-report-${r.from.slice(0, 4)}${/\//.test($('#rpPeriod').value) ? '-' + r.to.slice(2, 4) : ''}.xlsx`);
}

const round = (n) => Math.round(n * 100) / 100;

async function exportAll() {
  if (!requireOwnData('Full Excel export')) return;
  const XLSX = await ensureXLSX();
  const ports = allPortfolioData();
  const rate = state.commissionRate;
  const wb = XLSX.utils.book_new();
  const holdings = ports.flatMap((p) => p.holdings.map((h) => {
    const c = computeRow(h, rate);
    return { Portfolio: p.name, Share: h.name, Sector: sectorOf(h.name), Balance: h.balance, 'Avg price': h.avgPrice, 'B.E.S': h.besPrice,
      'Total cost': round(h.totalCost), 'Market price': h.tradedPrice, 'Market value': round(c.marketValue), 'Net after fees': round(c.netProceeds),
      'Gain/loss': round(c.gainLoss), 'Gain/loss %': round(c.gainLossPct) };
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(holdings.length ? holdings : [{ Portfolio: '', Share: '' }]), 'Holdings');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(ports.flatMap((p) => p.transactions.map((t) => ({
    Portfolio: p.name, Date: t.date, Type: t.type.toUpperCase(), Share: t.symbol, Qty: t.qty, Price: t.price, Gross: round(t.gross), Fee: round(t.fee), Net: round(t.net),
    Realized: t.type === 'sell' ? round(t.realized) : '', Note: t.note })))), 'Transactions');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(ports.flatMap((p) => p.divEvents.map((e) => ({
    Portfolio: p.name, Share: e.symbol, DPS: e.dps, Type: e.type, XD: e.xd, Pay: e.pay, Status: e.status,
    'Shares on XD': qtyOn(p, e.symbol, e.xd), 'Gross (Rs)': round(qtyOn(p, e.symbol, e.xd) * e.dps) })))), 'Dividends');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(yearly(ports).map((y) => ({ Year: y.year, Realized: round(y.realized), 'Dividends (net)': round(y.divs), Fees: round(y.fees), Total: round(y.total) }))), 'By year');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(state.priceAlerts.map((a) => ({ Share: a.symbol, When: a.op === 'above' ? 'at or above' : 'at or below', Price: a.price, Note: a.note, Active: a.on ? 'yes' : 'paused' }))), 'Price alerts');
  XLSX.writeFile(wb, `slmw-portfolios-${todayISO()}.xlsx`);
  toast('Excel workbook downloaded ✓');
}

async function newPortfolio() {
  if (!currentUser()) { window.__csePromptSignIn?.(); return; }
  if (!requirePremium('More than one portfolio')) return;
  const v = await promptForm({ title: 'New portfolio', message: 'e.g. "Wife", "Company", "Long-term"', submitLabel: 'Create',
    fields: [{ name: 'name', label: 'Name', type: 'text', value: '', maxlength: 40 }] });
  if (!v) return;
  try { const p = createPortfolio(v.name); toast(`"${p.name}" created and opened`); } catch (err) { toast(err.message, { error: true }); }
}

async function onPfClick(e) {
  const row = e.target.closest('[data-pf]');
  if (!row) return;
  const id = row.dataset.pf;
  const p = listPortfolios().find((x) => x.id === id);
  if (e.target.closest('[data-pf-open]')) {
    if (!isFirstPortfolio(id) && !requireOwnData('More than one portfolio')) return;
    switchPortfolio(id);
    toast(`Opened "${p.name}"`);
  } else if (e.target.closest('[data-pf-rename]')) {
    const v = await promptForm({ title: 'Rename portfolio', submitLabel: 'Save', fields: [{ name: 'name', label: 'Name', type: 'text', value: p.name, maxlength: 40 }] });
    if (v) renamePortfolio(id, v.name);
  } else if (e.target.closest('[data-pf-del]')) {
    if (!(await confirmDialog(`Delete "${p.name}"?`, 'Its holdings, transactions and dividends will be removed from your account. This cannot be undone.', { confirmLabel: 'Delete', danger: true }))) return;
    try { deletePortfolio(id); toast('Portfolio deleted'); } catch (err) { toast(err.message, { error: true }); }
  }
}

function addAlert(e) {
  e.preventDefault();
  if (!currentUser()) { window.__csePromptSignIn?.(); return; }
  if (!requirePremium('Synced price alerts')) return;
  const sym = findSymbol($('#paSym').value);
  const price = Number($('#paPrice').value);
  if (!sym || !(price > 0)) return;
  if (state.priceAlerts.length >= 100) { toast('Up to 100 alerts', { error: true }); return; }
  state.priceAlerts.push({ id: Math.random().toString(36).slice(2, 10), symbol: sym, op: $('#paOp').value === 'below' ? 'below' : 'above', price, note: $('#paNote').value.trim().slice(0, 80), on: true, hitAt: 0 });
  commit('alerts');
  e.target.reset();
  toast(`🔔 Alert saved: ${baseSym(sym)}`);
}

function onAlertClick(e) {
  const li = e.target.closest('[data-pa]');
  if (!li) return;
  const a = state.priceAlerts.find((x) => x.id === li.dataset.pa);
  if (!a) return;
  if (e.target.closest('[data-pa-del]')) state.priceAlerts = state.priceAlerts.filter((x) => x !== a);
  else if (e.target.closest('[data-pa-toggle]')) a.on = !a.on;
  else if (e.target.closest('[data-pa-rearm]')) a.hitAt = 0;
  else return;
  commit('alerts');
}

async function notifyToggle() {
  if (!('Notification' in window)) return;
  const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  state.settings.notify = perm === 'granted';
  commit('settings');
  if (perm === 'granted') toast('Notifications on ✓');
}

/* =====================================================================
 * Price alert check (called after every price refresh)
 * ===================================================================== */

/** Pure: which active, not-yet-reached alerts are reached at these prices. */
export function alertsReached(alerts, priceOf) {
  return alerts.filter((a) => a.on && !a.hitAt && a.price > 0).filter((a) => {
    const p = priceOf(a.symbol);
    return p > 0 && (a.op === 'below' ? p <= a.price : p >= a.price);
  });
}

export async function checkSyncedAlerts() {
  if (!isPremium() || !state.priceAlerts.length) return;
  const hits = alertsReached(state.priceAlerts, priceNow);
  if (!hits.length) return;
  const now = Date.now();
  hits.forEach((a) => { a.hitAt = now; });
  commit('alerts');
  const msgs = hits.map((a) => `${baseSym(a.symbol)} ${a.op === 'above' ? '≥' : '≤'} Rs ${fmt(a.price)} (now Rs ${fmt(priceNow(a.symbol))})`);
  toast(`🔔 ${msgs.slice(0, 3).join(' · ')}`, { ms: 7000 });
  if (!state.settings.notify || !('Notification' in window) || Notification.permission !== 'granted') return;
  const opts = { body: msgs.join('\n'), icon: 'assets/icons/icon-192.png', badge: 'assets/icons/icon-192.png', tag: 'slmw-price' };
  try {
    const reg = await navigator.serviceWorker?.getRegistration?.();
    if (reg?.showNotification) await reg.showNotification('SL Market Watch · price alert', opts);
    else new Notification('SL Market Watch · price alert', opts);
  } catch { /* notifications not allowed here */ }
}

/* =====================================================================
 * View
 * ===================================================================== */

export function init() {
  skeleton();
  $('#proInvite').addEventListener('click', onInviteClick);
  $('#proChecklist').addEventListener('click', onChecklistClick);
  pushEnabled().then((on) => { pushOnHere = on; renderChecklist(); });
  $('#pfNew').addEventListener('click', newPortfolio);
  $('#pfList').addEventListener('click', onPfClick);
  $('#paForm').addEventListener('submit', addAlert);
  $('#paList').addEventListener('click', onAlertClick);
  $('#paNotify').addEventListener('click', notifyToggle);
  $('#rpPeriod').addEventListener('change', renderReport);
  $('#rpPortfolio').addEventListener('change', renderReport);
  $('#rpPrint').addEventListener('click', printReport);
  $('#rpXlsx').addEventListener('click', reportXlsx);
  $('#xlAll').addEventListener('click', exportAll);
  initTools();
  initWealth();
  initCompany();
  initCheck();
  initScreener();
  $('#proRoot .ins-jump').addEventListener('click', (e) => {
    const a = e.target.closest('a[href^="#pro"]');
    if (!a) return;
    e.preventDefault();
    document.querySelector(a.getAttribute('href'))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

export function show() {
  render();
  // Premium inputs share the symbol suggestions list: make sure every CSE share is in it.
  ensureMarketSymbols().then(() => populateSymbolSelects()).catch(() => {});
  refreshPremium();
}

export function onData(topic) {
  if (topic === 'prices') { renderAlerts(); renderScreenerCards('prices'); return; }
  render(topic);
}

/** Wiring that must run even before the tab is opened (switcher, alert checks). */
export function initPremiumView() {
  onPremiumChange(() => { refreshWealthFeeds(); if ($('#proHero')) render(); wealthStartupAlerts(); });
  setTimeout(() => wealthStartupAlerts(), 5000);
  onChange((topic) => { if (topic !== 'prices') renderSwitcher(); else checkSyncedAlerts(); });
  const bar = $('#pfSwitch');
  bar?.addEventListener('change', (e) => {
    if (e.target.id !== 'pfSwitchSel') return;
    const id = e.target.value;
    if (!isFirstPortfolio(id) && !requireOwnData('More than one portfolio')) { renderSwitcher(); return; }
    switchPortfolio(id);
  });
  renderSwitcher();
}

export { openPremium };
export default { init, show, onData };
