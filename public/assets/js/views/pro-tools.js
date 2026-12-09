/**
 * More Premium tools (cards inside the ⭐ Premium tab):
 *   🗓️ dividend income calendar · 💹 true return (XIRR) vs FD / ASPI ·
 *   🛡️ risk & concentration · ⚖️ company compare · 🔁 bonus / split / rights ·
 *   🔗 read-only share links · ✉️ monthly report e-mail
 *
 * Facts and arithmetic on the user's own records and CSE data only:
 * no advice, no recommendations, no target prices.
 */
import { commit, state } from '../core/store.js';
import { baseSym, calcBes, computeRow, normalizeSymbol, sectorOf } from '../core/finance.js';
import { cse, cseRetry } from '../core/api.js';
import { ensureMarketSymbols, findSymbol } from '../core/symbols.js';
import { parseDate } from '../core/dates.js';
import { ensureChart } from '../core/loader.js';
import { listPortfolios } from '../core/portfolios.js';
import { isPremium, requirePremium } from '../core/premium.js';
import { currentUser } from '../core/sync.js';
import { confirmDialog, setBusy, toast } from '../core/ui.js';
import { $, cssVar, esc, fmt, fmtInt, todayISO } from '../core/utils.js';
import { buildForecast } from './dividends.js';

const WHT = 0.15;
const DAY = 86_400_000;
const rs = (n) => `Rs ${fmt(n)}`;
const sgn = (n) => `${n >= 0 ? '+' : '−'}Rs ${fmt(Math.abs(n))}`;
const pc = (n, d = 1) => (n == null || !Number.isFinite(n) ? '—' : `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(d)}%`);
const tone = (n) => (n >= 0 ? 't-pos' : 't-neg');
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const locked = (what) => `<div class="pro-locked"><p><b>🔒 ${what}</b> is part of Premium.</p>
  <button class="btn primary" type="button" data-premium="${esc(what)}">Unlock with Premium</button></div>`;
const priceOf = (sym) => state.priceMap[normalizeSymbol(sym)]?.price || state.priceMap[sym]?.price || 0;
let calChart = null;

/* =====================================================================
 * Pure maths (exported for tests)
 * ===================================================================== */

/** Annualised internal rate of return for dated cash flows [{ t (ms), v }]; null if undefined. */
export function xirr(flows) {
  const f = flows.filter((x) => Number.isFinite(x.v) && x.v !== 0).sort((a, b) => a.t - b.t);
  if (f.length < 2 || !f.some((x) => x.v < 0) || !f.some((x) => x.v > 0)) return null;
  const t0 = f[0].t;
  const npv = (r) => f.reduce((s, x) => s + x.v / (1 + r) ** ((x.t - t0) / (365 * DAY)), 0);
  let lo = -0.9999, hi = 100;
  let flo = npv(lo), fhi = npv(hi);
  if (flo * fhi > 0) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const fm = npv(mid);
    if (Math.abs(fm) < 1e-7) return mid;
    if (flo * fm < 0) { hi = mid; fhi = fm; } else { lo = mid; flo = fm; }
  }
  return (lo + hi) / 2;
}

/** What the same money would be worth today in a fixed deposit at `rate` (yearly, compounded). */
export function fdValue(flows, rate, now = Date.now()) {
  return flows.reduce((s, x) => s - x.v * (1 + rate) ** ((now - x.t) / (365 * DAY)), 0);
}

/** Same money in the ASPI: units bought/sold at the index level of each date. Null if a level is missing. */
export function indexValue(flows, levelAt, levelNow) {
  let units = 0;
  for (const x of flows) {
    const lv = levelAt(x.t);
    if (!lv) return null;
    units += -x.v / lv;
  }
  return units * levelNow;
}

/** Cash flows for the open portfolio: buys (−), sells (+), paid dividends after WHT (+), per share. */
export function flowsByShare(p, rate, price) {
  const out = new Map();
  const get = (s) => out.get(s) || out.set(s, { symbol: s, flows: [], hasBuy: false, now: 0 }).get(s);
  for (const t of p.transactions) {
    const s = baseSym(t.symbol);
    const at = Date.parse(t.date);
    if (!Number.isFinite(at)) continue;
    const r = get(s);
    if (t.type === 'buy') { r.hasBuy = true; r.flows.push({ t: at, v: -t.net }); } else r.flows.push({ t: at, v: t.net });
  }
  for (const e of p.divEvents.filter((x) => x.status === 'Paid')) {
    const s = baseSym(e.symbol);
    const r = out.get(s);
    const at = Date.parse(e.pay || e.xd);
    if (!r || !Number.isFinite(at)) continue;
    const xd = String(e.xd || e.pay).slice(0, 10);
    const qty = p.transactions.filter((t) => baseSym(t.symbol) === s && t.date < xd).reduce((q, t) => q + (t.type === 'buy' ? t.qty : -t.qty), 0);
    if (qty > 0) r.flows.push({ t: at, v: qty * e.dps * (1 - WHT) });
  }
  for (const h of p.holdings.filter((x) => x.balance > 0)) {
    const s = baseSym(h.name);
    const r = get(s);
    r.now = h.balance * (price(h.name) || h.tradedPrice) * (1 - rate / 100);
  }
  return [...out.values()];
}

/** Daily returns -> { vol (annualised %), mdd (max drawdown %), ret (period %) }. */
export function seriesStats(prices) {
  const p = prices.filter((x) => x > 0);
  if (p.length < 20) return null;
  const r = p.slice(1).map((x, i) => x / p[i] - 1);
  const mean = r.reduce((s, x) => s + x, 0) / r.length;
  const sd = Math.sqrt(r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1));
  let peak = p[0], mdd = 0;
  for (const x of p) { peak = Math.max(peak, x); mdd = Math.min(mdd, x / peak - 1); }
  return { vol: sd * Math.sqrt(242) * 100, mdd: mdd * 100, ret: (p.at(-1) / p[0] - 1) * 100 };
}

/** Bonus / split / consolidation / rights -> new quantity, cost and the transaction to log. */
export function corporateAction(h, { type, x, y, qty, price, date }) {
  const bal = h.balance;
  if (type === 'rights') {
    const n = Math.floor(qty);
    if (!(n > 0) || !(price > 0)) throw new Error('Enter the shares you subscribed and the rights price.');
    return { balance: bal + n, totalCost: h.totalCost + n * price, tx: { type: 'buy', qty: n, price, gross: n * price, fee: 0, net: n * price, realized: 0, note: `Rights issue @ ${price}` } };
  }
  if (!(x > 0) || !(y > 0)) throw new Error('Enter the ratio, e.g. 1 for 10.');
  const next = type === 'bonus' ? bal + Math.floor((bal * x) / y) : Math.floor((bal * x) / y);
  const diff = next - bal;
  if (!diff) throw new Error('This ratio does not change your number of shares.');
  const label = { bonus: 'Bonus issue', split: 'Share split', consolidation: 'Consolidation' }[type];
  return {
    balance: next, totalCost: h.totalCost,
    tx: diff > 0
      ? { type: 'buy', qty: diff, price: 0, gross: 0, fee: 0, net: 0, realized: 0, note: `${label} ${x} for ${y}` }
      : { type: 'sell', qty: -diff, price: 0, gross: 0, fee: 0, net: 0, realized: 0, note: `${label} ${x} for ${y}` },
    date,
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

export function toolCards() {
  return {
    early: box('proCal', '🗓️', 'Dividend income calendar', 'Your expected dividends for the next 12 months, month by month, with 15% WHT. Confirmed CSE announcements plus your own estimates (Dividends tab).', `
        <div class="pro-chart sm"><canvas id="calChart" aria-label="Dividends by month"></canvas></div>
        <div id="calOut"></div>`, true)
      + box('proXirr', '💹', 'True return (XIRR) vs FD & ASPI', 'Your real yearly return, counting when you put money in and took it out (buys, sells, dividends after WHT). Compared with the same money in a fixed deposit and in the ASPI.', `
        <div class="pro-form"><label>FD rate (% a year)<input id="xiFd" type="number" min="0" max="40" step="0.25" inputmode="decimal"></label></div>
        <div id="xiOut"></div>`, true)
      + box('proRisk', '🛡️', 'Risk & concentration', 'How spread out your money is, and how much each share has moved over the last year. Numbers only, no advice.', `
        <div id="rkOut"></div>
        <div class="row-inline wrap-gap" style="margin:10px 0 0"><button class="btn" type="button" id="rkLoad">Load 1-year price history &amp; beta</button></div>
        <div id="rkHist"></div>`, true),
    late: box('proNote', '📥', 'Contract note upload', 'Upload your broker\u2019s BOUGHT / SOLD contract note PDFs. Every trade is added to History with the exact fees, and your holdings are updated. Tested with Bartleet Religare notes.', `
        <div class="row-inline wrap-gap" style="margin:0">
          <label class="btn primary" for="cnFile" style="cursor:pointer">↑ Choose contract note PDFs</label>
          <input type="file" id="cnFile" accept="application/pdf,.pdf" multiple hidden>
          <span class="hint" id="cnStatus">You can pick several files at once.</span>
        </div>
        <div id="cnOut"></div>`, true)
      + box('proCmp', '⚖️', 'Company compare', 'Up to 5 companies side by side: price, market cap, beta, 52-week range, 1-year move, dividends and yield.', `
        <form class="pro-form" id="cmpForm" autocomplete="off">
          ${[1, 2, 3, 4, 5].map((i) => `<label>Share ${i}<input id="cmp${i}" list="fundDatalist" placeholder="${['COMB', 'HNB', 'SAMP', 'JKH', 'DIAL'][i - 1]}"></label>`).join('')}
          <button class="btn primary" type="submit">Compare</button>
        </form>
        <div id="cmpOut"></div>`, true)
      + box('proCa', '🔁', 'Bonus, split & rights', 'Update a holding after a bonus issue, share split, consolidation or rights subscription. Shares, average cost and B.E.S are recalculated and the change is logged in History.', `
        <form class="pro-form" id="caForm" autocomplete="off">
          <label>Share<select id="caSym" class="select"></select></label>
          <label>Action<select id="caType" class="select">
            <option value="bonus">Bonus issue</option><option value="split">Share split</option>
            <option value="consolidation">Consolidation</option><option value="rights">Rights (subscribed)</option></select></label>
          <label class="ca-ratio">New shares<input id="caX" type="number" min="1" step="1" placeholder="1"></label>
          <label class="ca-ratio">for every<input id="caY" type="number" min="1" step="1" placeholder="10"></label>
          <label class="ca-rights" hidden>Shares subscribed<input id="caQty" type="number" min="1" step="1"></label>
          <label class="ca-rights" hidden>Rights price (Rs)<input id="caPrice" type="number" min="0.01" step="0.01"></label>
          <label>Date<input id="caDate" type="date"></label>
          <button class="btn primary" type="submit">Apply</button>
        </form>
        <p class="hint" id="caPreview"></p>
        <button class="btn ghost sm" type="button" id="caUndo" hidden>Undo last change</button>`)
      + box('proShare', '🔗', 'Share with family or your accountant', 'A private read-only link to one portfolio. They see holdings and live values, never your e-mail or transactions. Turn a link off any time.', `
        <form class="pro-form" id="shForm">
          <label>Portfolio<select id="shPf" class="select"></select></label>
          <label class="wide">Label (only you see it)<input id="shLabel" maxlength="40" placeholder="e.g. Accountant"></label>
          <label class="pro-check"><input type="checkbox" id="shHide"> Hide amounts (show % only)</label>
          <button class="btn primary" type="submit">Create link</button>
        </form>
        <div id="shList"></div>`)
      + box('proMail', '✉️', 'Monthly report e-mail', 'Each month after the close of the first trading day, Premium members get last month’s report by e-mail: realized profit, dividends, fees, value change and holdings.', `
        <div class="row-inline wrap-gap" style="margin:0">
          <button class="btn primary" type="button" id="mrPrev">E-mail me last month's report</button>
          <button class="btn" type="button" id="mrNow">This month so far</button>
        </div>
        <p class="hint" style="margin:8px 0 0">Sent to ${esc(currentUser()?.email || 'your account e-mail')}. Turn all e-mails off in Settings.</p>`),
  };
}

/* =====================================================================
 * 🗓️ Dividend calendar
 * ===================================================================== */

let cseDivs = null;
async function cashDividends() {
  if (cseDivs && Date.now() - cseDivs.at < 600000) return cseDivs.rows;
  const d = await cse('cashDividends');
  const rows = (Array.isArray(d?.cashDividends) ? d.cashDividends : []).map((r) => ({
    symbol: baseSym(r.symbol || ''), dps: Number(r.votingDivPerShare) || 0, xd: parseDate(r.xd), pay: parseDate(r.payment),
  }));
  cseDivs = { at: Date.now(), rows };
  return rows;
}

async function renderCalendar() {
  const out = $('#calOut');
  const wrap = $('#calChart')?.parentElement;
  if (!isPremium()) { out.innerHTML = locked('Your dividend income calendar'); if (wrap) wrap.hidden = true; return; }
  const items = buildForecast().map((x) => ({ ...x }));
  const holds = new Map(state.holdings.filter((h) => h.balance > 0).map((h) => [baseSym(h.name), h]));
  try {
    const now = new Date(); now.setHours(0, 0, 0, 0);
    const horizon = new Date(now); horizon.setMonth(horizon.getMonth() + 12);
    for (const d of await cashDividends()) {
      const h = holds.get(d.symbol);
      const when = d.pay || d.xd;
      if (!h || !when || when < now || when > horizon || !d.dps) continue;
      const y = when.getFullYear(), m = when.getMonth() + 1;
      // CSE announcement replaces an estimate / logged event for the same share in the same month.
      for (let i = items.length - 1; i >= 0; i--) if (items[i].sym === d.symbol && items[i].y === y && Math.abs(items[i].m - m) <= 1) items.splice(i, 1);
      items.push({ sym: d.symbol, y, m, amt: h.balance * d.dps, kind: 'cse', label: `XD ${d.xd ? d.xd.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : '—'}` });
    }
  } catch { /* CSE list unavailable: estimates still show */ }
  const start = new Date(); start.setDate(1);
  const months = Array.from({ length: 12 }, (_, i) => { const d = new Date(start); d.setMonth(start.getMonth() + i); return { y: d.getFullYear(), m: d.getMonth() + 1, items: [] }; });
  items.forEach((it) => months.find((x) => x.y === it.y && x.m === it.m)?.items.push(it));
  const total = items.reduce((s, x) => s + x.amt, 0);
  const sure = items.filter((x) => x.kind !== 'est').reduce((s, x) => s + x.amt, 0);
  out.innerHTML = `
    <div class="pro-sum">
      <div><span>Next 12 months (gross)</span><b>${rs(total)}</b></div>
      <div><span>After 15% WHT</span><b class="t-pos">${rs(total * (1 - WHT))}</b></div>
      <div><span>Announced / confirmed</span><b>${rs(sure)}</b></div>
    </div>
    <div class="cal-grid">${months.map((mo) => {
      const sum = mo.items.reduce((s, x) => s + x.amt, 0);
      return `<div class="cal-m ${sum ? '' : 'empty'}"><div class="cal-h"><b>${MON[mo.m - 1]}</b> <span class="hint">${mo.y}</span></div>
        <div class="cal-v">${sum ? rs(sum * (1 - WHT)) : '—'}</div>
        ${mo.items.sort((a, b) => b.amt - a.amt).map((x) => `<div class="cal-i"><span><b>${esc(x.sym)}</b> <span class="pill ${x.kind === 'est' ? 'neutral' : 'sell'}">${x.kind === 'est' ? 'est.' : x.kind === 'cse' ? 'CSE' : 'logged'}</span></span><span>${fmt(x.amt * (1 - WHT))}</span></div>`).join('')}
      </div>`;
    }).join('')}</div>
    <p class="hint">Net of 15% WHT, on your current balances. "CSE" = announced on the CSE, "logged" = in your Dividends event log, "est." = from the Avg DPS and month you set.</p>`;
  try {
    const Chart = await ensureChart();
    const cv = $('#calChart');
    if (!cv?.isConnected) return;
    calChart?.destroy();
    calChart = new Chart(cv, {
      type: 'bar',
      data: {
        labels: months.map((x) => `${MON[x.m - 1]} ${String(x.y).slice(2)}`),
        datasets: [
          { label: 'Announced', data: months.map((x) => Math.round(x.items.filter((i) => i.kind !== 'est').reduce((s, i) => s + i.amt, 0) * (1 - WHT))), backgroundColor: cssVar('--pos'), borderRadius: 4 },
          { label: 'Estimated', data: months.map((x) => Math.round(x.items.filter((i) => i.kind === 'est').reduce((s, i) => s + i.amt, 0) * (1 - WHT))), backgroundColor: cssVar('--gold'), borderRadius: 4 },
        ],
      },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } },
        scales: { x: { stacked: true, grid: { display: false } }, y: { stacked: true, ticks: { maxTicksLimit: 4, callback: (v) => fmtInt(v) } } } },
    });
    if (wrap) wrap.hidden = false;
  } catch { if (wrap) wrap.hidden = true; }
}

/* =====================================================================
 * 💹 XIRR
 * ===================================================================== */

function aspiLevelAt() {
  const snaps = state.valueSnaps.filter((s) => s.aspi > 0).map((s) => ({ t: Date.parse(s.day), v: s.aspi }));
  return (t) => {
    let best = null;
    for (const s of snaps) if (Math.abs(s.t - t) <= 5 * DAY && (!best || Math.abs(s.t - t) < Math.abs(best.t - t))) best = s;
    return best?.v || 0;
  };
}

function renderXirr() {
  const out = $('#xiOut');
  if (!isPremium()) { out.innerHTML = locked('Your true return (XIRR)'); return; }
  const fdIn = $('#xiFd');
  if (!fdIn.value) fdIn.value = state.settings.fdRate || 10;
  const fd = Number(fdIn.value) / 100;
  const now = Date.now();
  const shares = flowsByShare(state, state.commissionRate, priceOf);
  const ok = shares.filter((s) => s.hasBuy);
  const missing = state.holdings.filter((h) => h.balance > 0 && !ok.some((s) => s.symbol === baseSym(h.name))).map((h) => baseSym(h.name));
  if (!ok.length) {
    out.innerHTML = '<p class="t-muted">Log your buys (with dates) in the History tab to see your true return. Holdings imported without dates cannot be timed.</p>';
    return;
  }
  const all = ok.flatMap((s) => s.flows);
  const terminal = ok.reduce((s, x) => s + x.now, 0);
  const flowsNow = [...all, { t: now, v: terminal }];
  const r = xirr(flowsNow);
  const put = -all.filter((x) => x.v < 0).reduce((s, x) => s + x.v, 0);
  const got = all.filter((x) => x.v > 0).reduce((s, x) => s + x.v, 0);
  const profit = got + terminal - put;
  const fdV = fdValue(all, fd, now);
  const aspiNow = state.aspi?.value || state.valueSnaps.filter((s) => s.aspi).at(-1)?.aspi || 0;
  const ixV = aspiNow ? indexValue(all, aspiLevelAt(), aspiNow) : null;
  const first = new Date(Math.min(...all.map((x) => x.t)));
  const rows = ok.map((s) => ({ ...s, r: xirr([...s.flows, { t: now, v: s.now }]),
    put: -s.flows.filter((x) => x.v < 0).reduce((a, x) => a + x.v, 0),
    got: s.flows.filter((x) => x.v > 0).reduce((a, x) => a + x.v, 0) + s.now })).sort((a, b) => (b.r ?? -9) - (a.r ?? -9));
  out.innerHTML = `
    <div class="pro-sum">
      <div><span>Your XIRR (per year)</span><b class="${tone(r ?? 0)}">${r == null ? '—' : pc(r * 100, 2)}</b></div>
      <div><span>Money in</span><b>${rs(put)}</b></div>
      <div><span>Money out + value now</span><b>${rs(got + terminal)}</b></div>
      <div><span>Profit (all in)</span><b class="${tone(profit)}">${sgn(profit)}</b></div>
      <div><span>Same money in FD @ ${fmt(fd * 100)}%</span><b>${rs(got + fdV)}</b><em class="${tone(terminal - fdV)}">you ${terminal >= fdV ? 'are ahead by' : 'are behind by'} ${rs(Math.abs(terminal - fdV))}</em></div>
      <div><span>Same money in the ASPI</span>${ixV == null
        ? `<b>—</b><em>needs daily ASPI snapshots since ${first.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })}</em>`
        : `<b>${rs(got + ixV)}</b><em class="${tone(terminal - ixV)}">you ${terminal >= ixV ? 'are ahead by' : 'are behind by'} ${rs(Math.abs(terminal - ixV))}</em>`}</div>
    </div>
    <div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Share</th><th>Money in</th><th>Out + now</th><th>Profit</th><th>XIRR / yr</th></tr></thead><tbody>
      ${rows.map((s) => `<tr><td class="left"><b>${esc(s.symbol)}</b>${s.now ? '' : ' <span class="t-muted">closed</span>'}</td><td>${fmt(s.put)}</td><td>${fmt(s.got)}</td>
        <td class="${tone(s.got - s.put)}">${sgn(s.got - s.put)}</td><td class="${tone(s.r ?? 0)}"><b>${s.r == null ? '—' : pc(s.r * 100)}</b></td></tr>`).join('')}
    </tbody></table></div>
    ${missing.length ? `<p class="hint">Not included (no dated buys logged): ${missing.map(esc).join(', ')}.</p>` : ''}
    <p class="hint">XIRR is the yearly rate that makes your dated cash flows add up to today's value (after selling fees). Very short holding periods give large yearly figures. Past returns say nothing about future ones.</p>`;
}

/* =====================================================================
 * 🛡️ Risk & concentration
 * ===================================================================== */

function positions() {
  const rows = state.holdings.filter((h) => h.balance > 0).map((h) => ({ sym: h.name, base: baseSym(h.name), mv: computeRow(h, state.commissionRate).marketValue, sector: sectorOf(h.name) }))
    .filter((r) => r.mv > 0).sort((a, b) => b.mv - a.mv);
  const total = rows.reduce((s, r) => s + r.mv, 0);
  return { rows: rows.map((r) => ({ ...r, w: total ? r.mv / total : 0 })), total };
}

function renderRisk() {
  const out = $('#rkOut');
  $('#rkLoad').hidden = !isPremium();
  if (!isPremium()) { out.innerHTML = locked('Your risk & concentration check'); $('#rkHist').innerHTML = ''; return; }
  const { rows, total } = positions();
  if (!rows.length) { out.innerHTML = '<p class="t-muted">Add holdings with prices to see this.</p>'; return; }
  const hhi = rows.reduce((s, r) => s + r.w ** 2, 0);
  const sectors = new Map();
  rows.forEach((r) => sectors.set(r.sector, (sectors.get(r.sector) || 0) + r.w));
  const sec = [...sectors.entries()].sort((a, b) => b[1] - a[1]);
  const bar = (label, w) => `<div class="rk-bar"><span>${esc(label)}</span><div><i style="width:${(w * 100).toFixed(1)}%"></i></div><b>${(w * 100).toFixed(1)}%</b></div>`;
  out.innerHTML = `
    <div class="pro-sum">
      <div><span>Largest holding</span><b>${(rows[0].w * 100).toFixed(1)}%</b><em>${esc(rows[0].base)}</em></div>
      <div><span>Top 3 holdings</span><b>${(rows.slice(0, 3).reduce((s, r) => s + r.w, 0) * 100).toFixed(1)}%</b></div>
      <div><span>Largest sector</span><b>${(sec[0][1] * 100).toFixed(1)}%</b><em>${esc(sec[0][0])}</em></div>
      <div><span>Shares held</span><b>${rows.length}</b></div>
      <div><span>Effective no. of shares</span><b>${(1 / hhi).toFixed(1)}</b><em>if all were equal size</em></div>
      <div><span>Total value</span><b>${rs(total)}</b></div>
    </div>
    <div class="rk-cols"><div><h4>By share</h4>${rows.slice(0, 10).map((r) => bar(r.base, r.w)).join('')}</div>
      <div><h4>By sector</h4>${sec.map(([s, w]) => bar(s, w)).join('')}</div></div>`;
}

async function pool(items, n, fn) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); } }));
  return out;
}

async function chartPoints(sym) {
  const id = state.market.find((x) => x.symbol === sym)?.id;
  if (!id) return [];
  const ch = await cseRetry('companyChartDataByStock', { stockId: id, period: '5' });
  const raw = ch.chartData || ch.reqTradeSummery?.chartData || [];
  const yearAgo = Date.now() - 365 * DAY;
  return (Array.isArray(raw) ? raw : []).map((p) => ({ t: Number(p.t), p: Number(p.p ?? p.c) })).filter((p) => p.t >= yearAgo && p.p > 0).sort((a, b) => a.t - b.t);
}
async function betaOf(sym) {
  const raw = await cseRetry('companyInfoSummery', { symbol: sym });
  const b = Number(raw?.reqSymbolBetaInfo?.triASIBetaValue);
  return Number.isFinite(b) && b ? b : null;
}

async function loadRiskHistory(btn) {
  if (!requirePremium('Your risk & concentration check')) return;
  const { rows } = positions();
  if (!rows.length) return;
  setBusy(btn, true);
  $('#rkHist').innerHTML = '<p class="t-muted">Loading price history…</p>';
  const data = await pool(rows.slice(0, 30), 3, async (r) => ({ ...r, pts: await chartPoints(r.sym), beta: await betaOf(r.sym).catch(() => null) }));
  setBusy(btn, false);
  const list = data.filter(Boolean).map((r) => ({ ...r, st: seriesStats((r.pts || []).map((p) => p.p)) }));
  // Portfolio series with today's weights, on days every share traded.
  const days = new Map();
  for (const r of list.filter((x) => x.st)) for (const p of r.pts) { const d = new Date(p.t).toISOString().slice(0, 10); (days.get(d) || days.set(d, {}).get(d))[r.base] = p.p; }
  const withData = list.filter((x) => x.st);
  const wSum = withData.reduce((s, r) => s + r.w, 0);
  const first = {};
  const series = [...days.keys()].sort().map((d) => days.get(d)).filter((o) => withData.every((r) => o[r.base]))
    .map((o) => withData.reduce((s, r) => { first[r.base] ||= o[r.base]; return s + (r.w / wSum) * (o[r.base] / first[r.base]); }, 0));
  const ps = seriesStats(series);
  const betas = list.filter((r) => r.beta != null);
  const pBeta = betas.length ? betas.reduce((s, r) => s + r.w * r.beta, 0) / betas.reduce((s, r) => s + r.w, 0) : null;
  $('#rkHist').innerHTML = `
    <div class="pro-sum">
      <div><span>Portfolio beta (vs ASPI)</span><b>${pBeta == null ? '—' : pBeta.toFixed(2)}</b><em>weighted, CSE beta values</em></div>
      <div><span>Portfolio volatility</span><b>${ps ? `${ps.vol.toFixed(1)}%` : '—'}</b><em>a year, today's weights</em></div>
      <div><span>Largest fall in 1 year</span><b class="t-neg">${ps ? pc(ps.mdd) : '—'}</b><em>peak to low</em></div>
    </div>
    <div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Share</th><th>Weight</th><th>1-year move</th><th>Volatility</th><th>Largest fall</th><th>Beta</th></tr></thead><tbody>
      ${list.map((r) => `<tr><td class="left"><b>${esc(r.base)}</b></td><td>${(r.w * 100).toFixed(1)}%</td>
        <td class="${r.st ? tone(r.st.ret) : ''}">${r.st ? pc(r.st.ret) : '—'}</td><td>${r.st ? `${r.st.vol.toFixed(1)}%` : '—'}</td>
        <td class="t-neg">${r.st ? pc(r.st.mdd) : '—'}</td><td>${r.beta == null ? '—' : r.beta.toFixed(2)}</td></tr>`).join('')}
    </tbody></table></div>
    <p class="hint">Volatility = how much daily prices swing, as a yearly %. Beta 1 = moves like the ASPI; above 1 moves more, below 1 moves less. Calculated from past CSE prices; not a forecast.</p>`;
}

/* =====================================================================
 * ⚖️ Company compare
 * ===================================================================== */

async function runCompare(e) {
  e.preventDefault();
  if (!requirePremium('Company compare')) return;
  await ensureMarketSymbols();
  const syms = [1, 2, 3, 4, 5].map((i) => String($(`#cmp${i}`).value || '').trim()).filter(Boolean).map(findSymbol);
  if (syms.length < 2) { toast('Enter at least 2 shares', { error: true }); return; }
  const btn = e.submitter;
  setBusy(btn, true);
  $('#cmpOut').innerHTML = '<p class="t-muted">Loading…</p>';
  let divs = [];
  try { divs = await cashDividends(); } catch { /* yield shows — */ }
  const yearAgo = new Date(Date.now() - 365 * DAY);
  const failed = [];
  const data = await pool([...new Set(syms)], 2, async (sym) => {
    let raw = {};
    try { raw = await cseRetry('companyInfoSummery', { symbol: sym }); } catch { failed.push(baseSym(sym)); }
    const i = raw.reqSymbolInfo || {};
    const live = state.priceMap[sym] || {};
    const pts = await chartPoints(sym).catch(() => []);
    const price = Number(i.lastTradedPrice ?? i.price ?? i.closingPrice) || Number(live.price) || 0;
    if (!i.name && live.name) i.name = live.name;
    if (i.changePercentage == null && live.changePct != null) i.changePercentage = live.changePct;
    const lo = Number(i.p12LowPrice) || 0, hi = Number(i.p12HiPrice) || 0;
    const dps = divs.filter((d) => d.symbol === baseSym(sym) && d.xd && d.xd >= yearAgo).reduce((s, d) => s + d.dps, 0);
    const beta = Number(raw.reqSymbolBetaInfo?.triASIBetaValue) || null;
    return { sym, name: i.name || sym, price, chg: Number(i.changePercentage ?? i.percentageChange) || 0, cap: Number(i.marketCap) || 0, beta, lo, hi,
      pos: hi > lo ? ((price - lo) / (hi - lo)) * 100 : null, y1: pts.length > 20 ? (price / pts[0].p - 1) * 100 : null,
      dps, yld: price && dps ? (dps / price) * 100 : null, ytdTo: Number(i.ytdTurnover) || 0, sector: sectorOf(sym), mine: state.holdings.some((h) => h.name === sym) };
  });
  setBusy(btn, false);
  const list = data.filter((x) => x && x.price);
  const missing = syms.filter((s) => !list.some((x) => x.sym === s)).map(baseSym);
  if (!list.length) { $('#cmpOut').innerHTML = `<p class="t-muted">Could not load ${esc(missing.join(', '))} from the CSE. Check the symbols or try again in a minute.</p>`; return; }
  const row = (label, f) => `<tr><th class="left">${label}</th>${list.map((c) => `<td>${f(c)}</td>`).join('')}</tr>`;
  $('#cmpOut').innerHTML = `<div class="table-wrap"><table class="data-table cmp-table"><thead><tr><th></th>${list.map((c) => `<th><b>${esc(baseSym(c.sym))}</b>${c.mine ? ' <span class="pill sell">yours</span>' : ''}<br><span class="t-muted" style="font-weight:400">${esc(c.name).slice(0, 28)}</span></th>`).join('')}</tr></thead><tbody>
    ${row('Price', (c) => `Rs ${fmt(c.price)} <span class="${tone(c.chg)}">${pc(c.chg, 2)}</span>`)}
    ${row('Sector', (c) => esc(c.sector))}
    ${row('Market cap', (c) => (c.cap ? `Rs ${fmtInt(c.cap / 1e6)} Mn` : '—'))}
    ${row('1-year price move', (c) => `<span class="${tone(c.y1 ?? 0)}">${pc(c.y1)}</span>`)}
    ${row('52-week low / high', (c) => (c.hi ? `${fmt(c.lo)} / ${fmt(c.hi)}` : '—'))}
    ${row('Position in 52-week range', (c) => (c.pos == null ? '—' : `${c.pos.toFixed(0)}%`))}
    ${row('Beta (ASPI)', (c) => (c.beta ? c.beta.toFixed(2) : '—'))}
    ${row('Dividends, last 12 months', (c) => (c.dps ? `Rs ${fmt(c.dps)}` : '—'))}
    ${row('Dividend yield', (c) => (c.yld == null ? '—' : `${c.yld.toFixed(2)}%`))}
    ${row('Turnover this year', (c) => (c.ytdTo ? `Rs ${fmtInt(c.ytdTo / 1e6)} Mn` : '—'))}
  </tbody></table></div>
  ${missing.length ? `<p class="hint t-neg">Not found: ${esc(missing.join(', '))}. Type the symbol (e.g. HAYL) or pick from the list.</p>` : ''}
  ${failed.filter((x) => !missing.includes(x)).length ? `<p class="hint t-neg">The CSE did not send full details for ${esc(failed.filter((x) => !missing.includes(x)).join(', '))}; some rows show —. Try again in a minute.</p>` : ''}
  <p class="hint">CSE data, may be delayed. Dividends = CSE cash-dividend announcements with XD in the last 12 months. P/E and EPS are not in the CSE live feed; see each company's quarterly report. Facts only, not a recommendation.</p>`;
}

/* =====================================================================
 * 🔁 Corporate actions
 * ===================================================================== */

let undo = null;
function caFill() {
  const sel = $('#caSym');
  const cur = sel.value;
  sel.innerHTML = state.holdings.filter((h) => h.balance > 0).map((h) => `<option value="${esc(h.name)}">${esc(baseSym(h.name))} (${fmtInt(h.balance)})</option>`).join('') || '<option value="">No holdings</option>';
  if (cur) sel.value = cur;
  if (!$('#caDate').value) $('#caDate').value = todayISO();
  caMode();
}
function caInput() {
  return { type: $('#caType').value, x: Number($('#caX').value), y: Number($('#caY').value), qty: Number($('#caQty').value), price: Number($('#caPrice').value), date: $('#caDate').value || todayISO() };
}
function caMode() {
  const rights = $('#caType').value === 'rights';
  document.querySelectorAll('#caForm .ca-ratio').forEach((el) => { el.hidden = rights; });
  document.querySelectorAll('#caForm .ca-rights').forEach((el) => { el.hidden = !rights; });
  const t = $('#caType').value;
  $('#caX').placeholder = t === 'split' ? '2' : '1';
  $('#caY').placeholder = t === 'bonus' ? '10' : t === 'split' ? '1' : '5';
  caPreview();
}
function caPreview() {
  const h = state.holdings.find((x) => x.name === $('#caSym').value);
  const p = $('#caPreview');
  if (!h) { p.textContent = ''; return; }
  try {
    const r = corporateAction(h, caInput());
    p.innerHTML = `${esc(baseSym(h.name))}: <b>${fmtInt(h.balance)}</b> → <b>${fmtInt(r.balance)}</b> shares · avg cost Rs ${fmt(h.totalCost / h.balance)} → <b>Rs ${fmt(r.totalCost / r.balance)}</b>`;
  } catch { p.textContent = 'Example: bonus "1 for 10" = 1 new share for every 10 you hold; split "2 for 1"; consolidation "1 for 5".'; }
}
async function caApply(e) {
  e.preventDefault();
  if (!requirePremium('Bonus, split & rights update')) return;
  const h = state.holdings.find((x) => x.name === $('#caSym').value);
  if (!h) return;
  let r;
  try { r = corporateAction(h, caInput()); } catch (err) { toast(err.message, { error: true }); return; }
  if (!(await confirmDialog(`Update ${baseSym(h.name)}?`, `${fmtInt(h.balance)} → ${fmtInt(r.balance)} shares. Average cost becomes Rs ${fmt(r.totalCost / r.balance)}. The change is logged in History.`, { confirmLabel: 'Apply' }))) return;
  undo = { name: h.name, h: { ...h }, txLen: state.transactions.length };
  h.balance = r.balance;
  h.totalCost = r.totalCost;
  h.avgPrice = r.totalCost / r.balance;
  h.besPrice = calcBes(h.avgPrice, state.commissionRate);
  state.transactions.push({ ...r.tx, symbol: h.name, date: caInput().date, ts: Date.now() });
  commit('all');
  $('#caUndo').hidden = false;
  toast(`${baseSym(h.name)} updated ✓`);
}
function caUndo() {
  if (!undo) return;
  const h = state.holdings.find((x) => x.name === undo.name);
  if (h) Object.assign(h, undo.h);
  state.transactions.length = undo.txLen;
  undo = null;
  $('#caUndo').hidden = true;
  commit('all');
  toast('Change undone');
}

/* =====================================================================
 * 📥 Contract note upload
 * ===================================================================== */

let cnPending = [];

/** Pure: parsed notes -> one row per day / side / share (contracts merged). */
export function mergeNotes(notes) {
  const map = new Map();
  for (const n of notes) {
    for (const t of n.trades) {
      const k = `${n.date}|${n.type}|${t.symbol}`;
      const r = map.get(k) || map.set(k, { date: n.date, type: n.type, symbol: t.symbol, qty: 0, gross: 0, fee: 0, net: 0, contracts: [] }).get(k);
      r.qty += t.qty; r.gross += t.gross; r.fee += t.fee; r.net += t.net; r.contracts.push(t.contract);
    }
  }
  return [...map.values()].map((r) => ({ ...r, price: r.gross / r.qty, gross: round2(r.gross), fee: round2(r.fee), net: round2(r.net) }))
    .sort((a, b) => a.date.localeCompare(b.date) || (a.type === 'buy' ? -1 : 1));
}
const round2 = (n) => Math.round(n * 100) / 100;
const held = (r) => state.holdings.some((h) => baseSym(h.name) === baseSym(r.symbol) && h.balance > 0);
const canAdd = (r) => !r.dup && (r.type === 'buy' || held(r));
const already = (r) => state.transactions.some((t) => t.date === r.date && t.type === r.type && baseSym(t.symbol) === baseSym(r.symbol) && t.qty === r.qty && /^Contract note/.test(t.note));

function readB64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(new Error('Could not read the file.'));
    fr.readAsDataURL(file);
  });
}

async function onNoteFiles(e) {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  if (!currentUser()) { window.__csePromptSignIn?.(); return; }
  if (!requirePremium('Contract note upload')) return;
  const st = $('#cnStatus');
  const notes = [], errors = [];
  for (const [i, f] of files.entries()) {
    st.textContent = `Reading ${i + 1} of ${files.length}…`;
    try {
      if (f.size > 650_000) throw new Error('file is too large');
      notes.push(await call('POST', 'api/premium?action=parse-note', { pdf: await readB64(f) }));
    } catch (err) { errors.push(`${f.name}: ${err.message}`); }
  }
  cnPending = mergeNotes(notes).map((r) => ({ ...r, dup: already(r) }));
  st.textContent = `${notes.length} note${notes.length === 1 ? '' : 's'} read${errors.length ? ` · ${errors.length} could not be read` : ''}.`;
  renderNotes(errors);
}

function renderNotes(errors = []) {
  const out = $('#cnOut');
  if (!cnPending.length) { out.innerHTML = errors.map((x) => `<p class="t-neg">${esc(x)}</p>`).join(''); return; }
  const fresh = cnPending.filter(canAdd);
  out.innerHTML = `
    <div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Date</th><th class="left">Side</th><th class="left">Share</th><th>Qty</th><th>Avg price</th><th>Gross</th><th>Fees</th><th>Net</th><th class="left">Status</th></tr></thead><tbody>
      ${cnPending.map((r) => `<tr><td class="left">${esc(r.date)}</td><td class="left"><span class="pill ${r.type === 'buy' ? 'near' : 'sell'}">${r.type.toUpperCase()}</span></td>
        <td class="left"><b>${esc(baseSym(r.symbol))}</b> <span class="t-muted">${r.contracts.length} contract${r.contracts.length === 1 ? '' : 's'}</span></td>
        <td>${fmtInt(r.qty)}</td><td>${fmt(r.price)}</td><td>${fmt(r.gross)}</td><td>${fmt(r.fee)}</td><td><b>${fmt(r.net)}</b></td>
        <td class="left">${r.dup ? '<span class="t-muted">already added</span>' : !canAdd(r) ? '<span class="t-neg">skipped: share not in this portfolio</span>' : 'new'}</td></tr>`).join('')}
    </tbody></table></div>
    ${errors.map((x) => `<p class="t-neg">${esc(x)}</p>`).join('')}
    <div class="row-inline wrap-gap" style="margin:10px 0 0">
      <button class="btn primary" type="button" id="cnApply" ${fresh.length ? '' : 'disabled'}>Add ${fresh.length} trade${fresh.length === 1 ? '' : 's'} to “${esc(listPortfolios().find((p) => p.active)?.name || 'My portfolio')}”</button>
      <button class="btn ghost" type="button" id="cnClear">Clear</button>
    </div>
    ${cnPending.some((r) => !r.dup && !canAdd(r)) ? '<p class="hint t-neg">Sells of shares that are not in this portfolio are skipped, so your profit is not wrong. Add the holding (or upload its BOUGHT note) first, or open the right portfolio.</p>' : ''}
    <p class="hint">Trades of the same share on the same day are combined. Buys add to the holding at the exact cost including fees; sells use your average cost for the realized profit.</p>`;
}

function applyNotes() {
  const rate = state.commissionRate;
  let n = 0;
  for (const r of cnPending.filter(canAdd)) {
    const sym = r.symbol;
    const h = state.holdings.find((x) => x.name === sym) || state.holdings.find((x) => baseSym(x.name) === baseSym(sym));
    let realized = 0;
    if (r.type === 'buy') {
      if (!h) state.holdings.push({ name: sym, balance: r.qty, avgPrice: r.net / r.qty, besPrice: calcBes(r.net / r.qty, rate), totalCost: r.net, tradedPrice: r.price, avgDps: 0, divMonth: 0 });
      else {
        const bal = h.balance + r.qty, cost = h.totalCost + r.net;
        Object.assign(h, { balance: bal, totalCost: round2(cost), avgPrice: cost / bal });
        h.besPrice = calcBes(h.avgPrice, rate);
      }
    } else if (h && h.balance > 0) {
      const avg = h.totalCost / h.balance;
      const q = Math.min(r.qty, h.balance);
      realized = round2(r.net - avg * q);
      const bal = h.balance - q;
      if (bal <= 0) state.holdings = state.holdings.filter((x) => x !== h);
      else { h.totalCost = round2(h.totalCost - avg * q); h.balance = bal; }
    }
    const note = `Contract note · CN ${r.contracts.slice(0, 3).join(', ')}${r.contracts.length > 3 ? ` +${r.contracts.length - 3} more` : ''}`;
    state.transactions.push({ type: r.type, symbol: sym, qty: r.qty, price: round2(r.price), gross: r.gross, fee: r.fee, net: r.net, realized, date: r.date, note: note.slice(0, 200), ts: Date.now() });
    r.dup = true;
    n++;
  }
  commit('all');
  toast(`${n} trade${n === 1 ? '' : 's'} added ✓`);
  renderNotes();
}

/* =====================================================================
 * 🔗 Share links + ✉️ monthly report
 * ===================================================================== */

async function call(method, url, body) {
  const res = await fetch(url, {
    method, credentials: 'same-origin', cache: 'no-store',
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json', 'X-Requested-With': 'cse-portfolio' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `Request failed (${res.status})`);
  return data;
}
const shareUrl = (t) => `${location.origin}/share?t=${encodeURIComponent(t)}`;

async function renderShares() {
  const list = $('#shList');
  const pfs = listPortfolios();
  $('#shPf').innerHTML = pfs.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  if (!currentUser()) { list.innerHTML = '<p class="t-muted">Sign in to create share links.</p>'; return; }
  if (!isPremium()) { list.innerHTML = locked('Share links'); return; }
  try {
    const { links } = await call('GET', 'api/premium?action=share-list');
    list.innerHTML = links.length ? `<ul class="alert-list pro-alerts">${links.map((l) => `<li data-tok="${esc(l.token)}"><span><b>${esc(l.label || pfs.find((p) => p.id === l.portfolioId)?.name || 'Portfolio')}</b>
      <span class="t-muted">· ${l.hide ? '% only' : 'with amounts'} · ${new Date(l.at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}</span></span>
      <span class="pf-actions"><button class="btn sm" type="button" data-sh-copy>Copy link</button><button class="btn sm ghost" type="button" data-sh-wa>WhatsApp</button>
      <button class="btn sm ghost" type="button" data-sh-off>Turn off</button></span></li>`).join('')}</ul>` : '<p class="t-muted">No links yet.</p>';
  } catch (err) { list.innerHTML = `<p class="t-muted">${esc(err.message)}</p>`; }
}

async function createShare(e) {
  e.preventDefault();
  if (!currentUser()) { window.__csePromptSignIn?.(); return; }
  if (!requirePremium('Share links')) return;
  try {
    const r = await call('POST', 'api/premium?action=share-create', { portfolioId: $('#shPf').value, hide: $('#shHide').checked, label: $('#shLabel').value });
    try { await navigator.clipboard.writeText(shareUrl(r.token)); toast('Link created and copied ✓'); } catch { toast('Link created ✓'); }
    $('#shLabel').value = '';
    renderShares();
  } catch (err) { toast(err.message, { error: true }); }
}

async function onShareClick(e) {
  const li = e.target.closest('[data-tok]');
  if (!li) return;
  const url = shareUrl(li.dataset.tok);
  if (e.target.closest('[data-sh-copy]')) { try { await navigator.clipboard.writeText(url); toast('Link copied'); } catch { toast(url, { ms: 6000 }); } }
  else if (e.target.closest('[data-sh-wa]')) window.open(`https://wa.me/?text=${encodeURIComponent(`My share portfolio (read-only): ${url}`)}`, '_blank', 'noopener');
  else if (e.target.closest('[data-sh-off]')) {
    if (!(await confirmDialog('Turn this link off?', 'Anyone with the link will no longer see your portfolio.', { confirmLabel: 'Turn off', danger: true }))) return;
    try { await call('POST', 'api/premium?action=share-revoke', { token: li.dataset.tok }); renderShares(); } catch (err) { toast(err.message, { error: true }); }
  }
}

async function mailReport(btn, month) {
  if (!currentUser()) { window.__csePromptSignIn?.(); return; }
  if (!requirePremium('Monthly report e-mail')) return;
  setBusy(btn, true);
  try { const r = await call('POST', 'api/digest?action=monthly', { month }); toast(`Report sent to ${r.to} ✓`, { ms: 4000 }); } catch (err) { toast(err.message, { error: true, ms: 5000 }); }
  setBusy(btn, false);
}

/* =====================================================================
 * Wiring
 * ===================================================================== */

export function initTools() {
  $('#xiFd').addEventListener('change', () => {
    const v = Math.min(40, Math.max(0, Number($('#xiFd').value) || 0));
    state.settings.fdRate = v;
    commit('settings');
  });
  $('#rkLoad').addEventListener('click', (e) => loadRiskHistory(e.currentTarget));
  $('#cmpForm').addEventListener('submit', runCompare);
  $('#caForm').addEventListener('submit', caApply);
  $('#caForm').addEventListener('input', caPreview);
  $('#caType').addEventListener('change', caMode);
  $('#caSym').addEventListener('change', caPreview);
  $('#caUndo').addEventListener('click', caUndo);
  $('#shForm').addEventListener('submit', createShare);
  $('#shList').addEventListener('click', onShareClick);
  $('#cnFile').addEventListener('change', onNoteFiles);
  $('#cnOut').addEventListener('click', (e) => {
    if (e.target.closest('#cnApply')) applyNotes();
    else if (e.target.closest('#cnClear')) { cnPending = []; renderNotes(); }
  });
  $('#mrPrev').addEventListener('click', (e) => mailReport(e.currentTarget, 'previous'));
  $('#mrNow').addEventListener('click', (e) => mailReport(e.currentTarget, 'current'));
  // Prefill compare with the largest holdings.
  positions().rows.slice(0, 3).forEach((r, i) => { $(`#cmp${i + 1}`).value = r.base; });
}

let sharesShown = false;
export function renderTools({ shares = false } = {}) {
  renderCalendar();
  renderXirr();
  renderRisk();
  caFill();
  if (shares || !sharesShown) { sharesShown = true; renderShares(); }
}
