/**
 * Premium cards, part 3:
 *   🏢 company analysis — price performance, 52-week range, beta, dividends, financial
 *      reports (with ✨ AI summary), announcements, director dealings, crossings, your position
 *   🔙 "what if" backtest — lump sum or monthly, with CSE dividends, vs a fixed deposit
 *
 * Facts and arithmetic only: no advice, recommendations, targets or forecasts.
 */
import { state } from '../core/store.js';
import { baseSym } from '../core/finance.js';
import { ensureMarketSymbols, findSymbol } from '../core/symbols.js';
import { cse, cseRetry } from '../core/api.js';
import { parseDate } from '../core/dates.js';
import { ensureChart } from '../core/loader.js';
import { allPortfolioData } from '../core/portfolios.js';
import { isPremium, requirePremium } from '../core/premium.js';
import { currentUser } from '../core/sync.js';
import { setBusy, toast } from '../core/ui.js';
import { $, cssVar, esc, fmt, fmtInt, todayISO } from '../core/utils.js';
import { fdValue, xirr } from './pro-tools.js';

const DAY = 86_400_000;
const WHT = 0.15;
const rs = (n) => `Rs ${fmt(n)}`;
const sgn = (n) => `${n >= 0 ? '+' : '−'}Rs ${fmt(Math.abs(n))}`;
const pc = (n, d = 1) => (n == null || !Number.isFinite(n) ? '—' : `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(d)}%`);
const tone = (n) => (n >= 0 ? 't-pos' : 't-neg');
const dt = (d) => (d ? d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
const compact = (v) => (v >= 1e9 ? `Rs ${(v / 1e9).toFixed(2)} Bn` : v >= 1e6 ? `Rs ${(v / 1e6).toFixed(1)} Mn` : rs(v));
const locked = (what) => `<div class="pro-locked"><p><b>🔒 ${what}</b> is part of Premium.</p>
  <button class="btn primary" type="button" data-premium="${esc(what)}">Unlock with Premium</button></div>`;
let coChart = null, btChart = null;
const summaries = new Map(); // url -> summary
let sumLang = 'en';

/* =====================================================================
 * Pure (exported for tests)
 * ===================================================================== */

/** % change from the last point on/before `daysBack` ago to the last point. */
export function perfSince(pts, daysBack) {
  if (!pts.length) return null;
  const last = pts.at(-1);
  const target = last.t - daysBack * DAY;
  if (pts[0].t > target + 3 * DAY) return null;
  let base = pts[0];
  for (const p of pts) { if (p.t <= target) base = p; else break; }
  return base.p ? (last.p / base.p - 1) * 100 : null;
}

/**
 * Backtest on daily points [{t, p}] from `start`: lump sum or monthly buys of whole
 * shares (fee `rate`%), dividends [{xd: Date, dps}] paid in cash after WHT.
 */
export function backtest(pts, { start, amount, monthly, rate, divs = [] }) {
  const p = pts.filter((x) => x.t >= start && x.p > 0);
  if (p.length < 2 || !(amount > 0)) return null;
  const fee = rate / 100;
  let qty = 0, invested = 0, cash = 0, dividends = 0, nextBuy = p[0].t;
  const flows = [];
  const series = [];
  const buy = (x) => {
    const n = Math.floor((amount + (monthly ? cash : 0)) / (x.p * (1 + fee)));
    if (n <= 0) { if (monthly) cash += amount; invested += monthly ? amount : 0; return; }
    const cost = n * x.p * (1 + fee);
    qty += n;
    if (monthly) { cash = cash + amount - cost; invested += amount; } else invested = cost;
    flows.push({ t: x.t, v: -(monthly ? amount : cost) });
  };
  const divList = divs.filter((d) => d.xd && d.dps > 0).map((d) => ({ t: d.xd.getTime(), dps: d.dps })).sort((a, b) => a.t - b.t);
  let di = 0;
  for (const x of p) {
    while (di < divList.length && divList[di].t <= x.t) {
      if (divList[di].t >= start && qty > 0) { const v = qty * divList[di].dps * (1 - WHT); dividends += v; flows.push({ t: divList[di].t, v }); }
      di++;
    }
    if (x.t >= nextBuy && (monthly || qty === 0)) {
      buy(x);
      const d = new Date(x.t); d.setMonth(d.getMonth() + 1); d.setDate(1);
      nextBuy = monthly ? d.getTime() : Infinity;
    }
    series.push({ t: x.t, value: qty * x.p * (1 - fee) + dividends + (monthly ? Math.max(0, cash) : 0), invested });
  }
  const last = p.at(-1);
  const value = qty * last.p * (1 - fee);
  const end = value + (monthly ? Math.max(0, cash) : 0);
  const r = xirr([...flows, { t: last.t, v: end }]);
  return { from: p[0].t, to: last.t, qty, invested, value, cash: monthly ? Math.max(0, cash) : 0, dividends, total: end + dividends, gain: end + dividends - invested, xirr: r, flows, series };
}

/* =====================================================================
 * Layout
 * ===================================================================== */

const box = (id, icon, title, sub, body) => `
  <section class="card pro-card wide" id="${id}">
    <div class="pro-head"><span class="pro-ico" aria-hidden="true">${icon}</span><div><h3>${title} <span class="pro-lock-slot"></span></h3><p class="hint">${sub}</p></div></div>
    ${body}
  </section>`;

export function companyCards() {
  return box('proCo', '🏢', 'Company analysis', 'Everything about one company in one place: price performance, 52-week range, beta, dividends, financial reports with a ✨ plain-language AI summary, announcements, director dealings, crossings and your own position.', `
      <form class="pro-form" id="coForm" autocomplete="off">
        <label>Share<input id="coSym" list="fundDatalist" placeholder="e.g. JKH" required></label>
        <button class="btn primary" type="submit">Analyse</button>
      </form>
      <div id="coOut"></div>`)
    + box('proBt', '🔙', '"What if" backtest', 'What would an investment in one share have become? Lump sum or every month, with CSE cash dividends (after 15% WHT) and buying fees, compared with an FD.', `
      <form class="pro-form" id="btForm" autocomplete="off">
        <label>Share<input id="btSym" list="fundDatalist" placeholder="e.g. COMB" required></label>
        <label>How<select id="btMode" class="select"><option value="monthly">Every month</option><option value="lump">One time (lump sum)</option></select></label>
        <label>Amount (Rs)<input id="btAmt" type="number" min="100" step="100" value="10000" required></label>
        <label>From<input id="btStart" type="date" required></label>
        <label>FD rate %<input id="btFd" type="number" min="0" max="40" step="0.25"></label>
        <button class="btn primary" type="submit">Calculate</button>
      </form>
      <div class="pro-chart" id="btChartWrap" hidden><canvas id="btChart" aria-label="Backtest value over time"></canvas></div>
      <div id="btOut"></div>`);
}

/* =====================================================================
 * Data helpers
 * ===================================================================== */

const resolve = (s) => findSymbol(s);

async function history(sym) {
  const id = state.market.find((x) => x.symbol === sym)?.id;
  if (!id) return [];
  const ch = await cseRetry('companyChartDataByStock', { stockId: id, period: '5' });
  const raw = ch.chartData || ch.reqTradeSummery?.chartData || [];
  return (Array.isArray(raw) ? raw : []).map((p) => ({ t: Number(p.t), p: Number(p.p ?? p.c) })).filter((p) => p.t > 0 && p.p > 0).sort((a, b) => a.t - b.t);
}

let divCache = null;
async function cseDividends() {
  if (divCache && Date.now() - divCache.at < 600000) return divCache.rows;
  const d = await cse('cashDividends');
  const rows = (Array.isArray(d?.cashDividends) ? d.cashDividends : []).map((r) => ({
    symbol: baseSym(r.symbol || ''), dps: Number(r.votingDivPerShare) || 0, xd: parseDate(r.xd), pay: parseDate(r.payment),
  }));
  divCache = { at: Date.now(), rows };
  return rows;
}

async function announcements(base) {
  const [fin, appr] = await Promise.allSettled([cse('getFinancialAnnouncement'), cse('approvedAnnouncement')]);
  const reports = fin.status === 'fulfilled' ? (fin.value?.reqFinancialAnnouncemnets || []).filter((a) => baseSym(a.symbol) === base).map((a) => ({
    title: a.fileText || 'Financial report', date: parseDate(a.uploadedDate || a.manualDate),
    url: a.path ? `https://cdn.cse.lk/${String(a.path).replace(/^\/+/, '')}` : '',
  })) : [];
  const other = appr.status === 'fulfilled' ? (appr.value?.approvedAnnouncements || []).filter((a) => baseSym(a.symbol) === base).map((a) => ({
    title: [a.type, a.announcementCategory].filter(Boolean).join(' · ') || 'Announcement', date: parseDate(a.dateOfAnnouncement || a.createdDate),
    dealing: /dealing/i.test(`${a.announcementCategory} ${a.type}`),
  })) : [];
  return { reports, other };
}

async function crossingsFor(base) {
  try {
    const r = await fetch('api/premium?action=crossings', { credentials: 'same-origin', cache: 'no-store' });
    if (!r.ok) return [];
    const { days } = await r.json();
    return days.flatMap((d) => d.items.filter((x) => baseSym(x.symbol) === base).map((x) => ({ ...x, day: d.day })));
  } catch { return []; }
}

/* =====================================================================
 * 🏢 Company analysis
 * ===================================================================== */

async function analyse(e) {
  e?.preventDefault();
  if (!currentUser()) { window.__csePromptSignIn?.(); return; }
  if (!requirePremium('Company analysis')) return;
  await ensureMarketSymbols();
  const sym = resolve($('#coSym').value);
  const base = baseSym(sym);
  if (!base) return;
  const btn = $('#coForm button[type="submit"]');
  setBusy(btn, true);
  $('#coOut').innerHTML = '<p class="t-muted">Loading…</p>';
  const [info, pts, divs, ann, cross] = await Promise.all([
    cseRetry('companyInfoSummery', { symbol: sym }).catch(() => ({ failed: true })),
    history(sym).catch(() => []),
    cseDividends().catch(() => []),
    announcements(base).catch(() => ({ reports: [], other: [] })),
    crossingsFor(base),
  ]);
  setBusy(btn, false);
  const i = info.reqSymbolInfo || {};
  const live = state.priceMap[sym] || {};
  if (!i.name && live.name) i.name = live.name;
  if (i.changePercentage == null && live.changePct != null) i.changePercentage = live.changePct;
  const price = Number(i.lastTradedPrice ?? i.price ?? i.closingPrice) || live.price || pts.at(-1)?.p || 0;
  if (!price && !pts.length) {
    $('#coOut').innerHTML = `<p class="t-muted">${state.market.some((x) => x.symbol === sym) ? `The CSE did not answer for ${esc(base)} right now. Please try again in a minute.` : `“${esc($('#coSym').value)}” was not found. Type the symbol (e.g. HAYL) or pick from the list.`}</p>`;
    return;
  }
  const lo = Number(i.p12LowPrice) || 0, hi = Number(i.p12HiPrice) || 0;
  const beta = Number(info.reqSymbolBetaInfo?.triASIBetaValue) || null;
  const myDivs = divs.filter((d) => d.symbol === base).sort((a, b) => (b.xd?.getTime() || 0) - (a.xd?.getTime() || 0));
  const yearAgo = Date.now() - 365 * DAY;
  const dps12 = myDivs.filter((d) => d.xd && d.xd.getTime() >= yearAgo).reduce((s, d) => s + d.dps, 0);
  // Your position across portfolios
  const pos = allPortfolioData().map((p) => {
    const h = p.holdings.find((x) => baseSym(x.name) === base && x.balance > 0);
    const sells = p.transactions.filter((t) => baseSym(t.symbol) === base && t.type === 'sell');
    return { name: p.name, h, realized: sells.reduce((s, t) => s + t.realized, 0), trades: p.transactions.filter((t) => baseSym(t.symbol) === base).length };
  }).filter((x) => x.h || x.trades);
  const perf = [['1 week', 7], ['1 month', 30], ['3 months', 91], ['6 months', 182], ['1 year', 365]].map(([k, d]) => [k, perfSince(pts, d)]);
  const deal = ann.other.filter((a) => a.dealing);
  const other = ann.other.filter((a) => !a.dealing);

  $('#coOut').innerHTML = `
    ${info.failed ? '<p class="hint t-neg">Some live company details from the CSE did not load; showing what is available. Try again in a minute for the rest.</p>' : ''}
    <div class="co-head"><div><h4 style="margin:0">${esc(i.name || base)} <span class="t-muted">${esc(sym)}</span></h4>
      <div class="co-price"><b>Rs ${fmt(price)}</b> <span class="${tone(Number(i.changePercentage ?? 0))}">${pc(Number(i.changePercentage ?? i.percentageChange) || 0, 2)}</span> today</div></div></div>
    <div class="pro-sum">
      <div><span>Market cap</span><b>${i.marketCap ? compact(Number(i.marketCap)) : '—'}</b></div>
      <div><span>52-week low / high</span><b>${hi ? `${fmt(lo)} / ${fmt(hi)}` : '—'}</b><em>${hi > lo ? `now at ${(((price - lo) / (hi - lo)) * 100).toFixed(0)}% of the range` : ''}</em></div>
      <div><span>Beta (vs ASPI)</span><b>${beta ? beta.toFixed(2) : '—'}</b></div>
      <div><span>Dividends, last 12 months</span><b>${dps12 ? rs(dps12) : '—'}</b><em>${dps12 && price ? `yield ${((dps12 / price) * 100).toFixed(2)}%` : 'from CSE announcements'}</em></div>
      <div><span>Turnover this year</span><b>${i.ytdTurnover ? compact(Number(i.ytdTurnover)) : '—'}</b></div>
      <div><span>Crossings (last 15 days)</span><b>${cross.length ? compact(cross.reduce((s, x) => s + x.value, 0)) : '—'}</b><em>${cross.length ? `${cross.length} day${cross.length === 1 ? '' : 's'}` : ''}</em></div>
    </div>
    <div class="co-perf">${perf.map(([k, v]) => `<div><span>${k}</span><b class="${v == null ? '' : tone(v)}">${pc(v)}</b></div>`).join('')}</div>
    <div class="pro-chart" ${pts.length > 5 ? '' : 'hidden'}><canvas id="coChart" aria-label="Price history"></canvas></div>

    <h4>📄 Financial reports</h4>
    ${ann.reports.length ? `<ul class="alert-list pro-list co-reports">${ann.reports.slice(0, 8).map((r) => `
      <li data-url="${esc(r.url)}"><span><b>${esc(r.title)}</b> <span class="t-muted">${dt(r.date)}</span></span>
      <span class="pf-actions">${r.url ? `<a class="btn sm ghost" href="${esc(r.url)}" target="_blank" rel="noopener">PDF</a><button class="btn sm primary" type="button" data-sum>✨ AI summary</button>` : ''}</span>
      <div class="co-sum" hidden></div></li>`).join('')}</ul>`
      : '<p class="t-muted">No financial reports in the CSE’s current list for this company. Older reports are on cse.lk.</p>'}

    <div class="rk-cols">
      <div><h4>💰 Cash dividends (CSE)</h4>${myDivs.length ? `<ul class="alert-list pro-list">${myDivs.slice(0, 8).map((d) => `<li><span><b>Rs ${fmt(d.dps)}</b> per share</span><span class="t-muted">XD ${dt(d.xd)}${d.pay ? ` · paid ${dt(d.pay)}` : ''}</span></li>`).join('')}</ul>` : '<p class="t-muted">None in the CSE’s current list.</p>'}</div>
      <div><h4>👔 Director dealings</h4>${deal.length ? `<ul class="alert-list pro-list">${deal.slice(0, 6).map((a) => `<li><span>${esc(a.title)}</span><span class="t-muted">${dt(a.date)}</span></li>`).join('')}</ul>` : '<p class="t-muted">None recently.</p>'}</div>
      <div><h4>🔀 Crossings</h4>${cross.length ? `<ul class="alert-list pro-list">${cross.slice(0, 6).map((x) => `<li><span><b>${fmtInt(x.qty)}</b> sh @ ${fmt(x.price)}</span><span>${compact(x.value)} <span class="t-muted">${esc(x.day)}</span></span></li>`).join('')}</ul>` : '<p class="t-muted">None in the last 15 trading days.</p>'}</div>
      <div><h4>📢 Other announcements</h4>${other.length ? `<ul class="alert-list pro-list">${other.slice(0, 6).map((a) => `<li><span>${esc(a.title)}</span><span class="t-muted">${dt(a.date)}</span></li>`).join('')}</ul>` : '<p class="t-muted">None recently.</p>'}</div>
    </div>

    <h4>👤 Your position</h4>
    ${pos.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Portfolio</th><th>Shares</th><th>Avg cost</th><th>Value now</th><th>Unrealized</th><th>Realized</th></tr></thead><tbody>
      ${pos.map((x) => { const v = x.h ? x.h.balance * price * (1 - state.commissionRate / 100) : 0; const u = x.h ? v - x.h.totalCost : 0;
        return `<tr><td class="left">${esc(x.name)}</td><td>${x.h ? fmtInt(x.h.balance) : '—'}</td><td>${x.h ? fmt(x.h.avgPrice) : '—'}</td><td>${x.h ? fmt(v) : '—'}</td><td class="${tone(u)}">${x.h ? sgn(u) : '—'}</td><td class="${tone(x.realized)}">${x.realized ? sgn(x.realized) : '—'}</td></tr>`; }).join('')}
    </tbody></table></div>` : '<p class="t-muted">You do not hold this share.</p>'}
    <p class="hint">CSE data, may be delayed. AI summaries are generated from the company’s own report and can contain mistakes; check the PDF for exact figures. Facts only, not investment advice.</p>`;

  if (pts.length > 5) {
    try {
      const Chart = await ensureChart();
      coChart?.destroy();
      coChart = new Chart($('#coChart'), {
        type: 'line',
        data: { labels: pts.map((x) => new Date(x.t).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })), datasets: [{ data: pts.map((x) => x.p), borderColor: cssVar('--gold'), borderWidth: 1.6, pointRadius: 0, tension: 0.2, fill: false }] },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { maxTicksLimit: 6 }, grid: { display: false } }, y: { ticks: { maxTicksLimit: 5 } } } },
      });
    } catch { $('#coChart').parentElement.hidden = true; }
  }
}

function summaryHtml(s) {
  const chg = (f) => (f.prior ? ((f.current - f.prior) / Math.abs(f.prior)) * 100 : null);
  return `
    <div class="co-sum-head"><b>${esc(s.period || 'Report')}</b> <span class="t-muted">${s.group ? 'Group' : 'Company'}${s.currency ? ` · ${esc(s.currency)}` : ''}</span>
      <span class="co-lang">${[['en', 'EN'], ['si', 'සිං'], ['ta', 'த']].map(([k, l]) => `<button type="button" class="btn sm ${k === sumLang ? 'primary' : 'ghost'}" data-lang="${k}">${l}</button>`).join('')}</span></div>
    ${s.figures.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Figure</th><th>This period</th><th>Same period last year</th><th>Change</th></tr></thead><tbody>
      ${s.figures.map((f) => { const c = chg(f); return `<tr><td class="left">${esc(f.name)}</td><td>${fmt(f.current)}</td><td>${f.prior == null ? '—' : fmt(f.prior)}</td><td class="${c == null ? '' : tone(c)}">${pc(c)}</td></tr>`; }).join('')}
    </tbody></table></div>` : ''}
    ${s.highlights.length ? `<ul class="co-hl">${s.highlights.map((h) => `<li>${esc(h)}</li>`).join('')}</ul>` : ''}
    <p class="co-text">${esc(s.summary[sumLang] || s.summary.en || '')}</p>
    <p class="hint">✨ AI-generated from the PDF${s.cached ? ' (saved copy)' : ''}. Check the report for exact figures.</p>`;
}

async function onReportClick(e) {
  const li = e.target.closest('[data-url]');
  if (!li) return;
  const box = li.querySelector('.co-sum');
  const langBtn = e.target.closest('[data-lang]');
  if (langBtn) {
    sumLang = langBtn.dataset.lang;
    const s = summaries.get(li.dataset.url);
    if (s) box.innerHTML = summaryHtml(s);
    return;
  }
  const btn = e.target.closest('[data-sum]');
  if (!btn) return;
  if (!requirePremium('AI report summary')) return;
  if (summaries.has(li.dataset.url)) { box.hidden = !box.hidden; return; }
  setBusy(btn, true);
  box.hidden = false;
  box.innerHTML = '<p class="t-muted">✨ Reading the report… this can take up to a minute the first time.</p>';
  try {
    const res = await fetch('api/premium?action=report-summary', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'cse-portfolio', Accept: 'application/json' },
      body: JSON.stringify({ url: li.dataset.url }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.message || `Failed (${res.status})`);
    summaries.set(li.dataset.url, d);
    box.innerHTML = summaryHtml(d);
  } catch (err) {
    box.innerHTML = `<p class="t-neg">${esc(err.message)}</p>`;
  }
  setBusy(btn, false);
}

/* =====================================================================
 * 🔙 Backtest
 * ===================================================================== */

async function runBacktest(e) {
  e.preventDefault();
  if (!currentUser()) { window.__csePromptSignIn?.(); return; }
  if (!requirePremium('"What if" backtest')) return;
  await ensureMarketSymbols();
  const sym = resolve($('#btSym').value);
  const monthly = $('#btMode').value === 'monthly';
  const amount = Number($('#btAmt').value);
  const start = Date.parse($('#btStart').value);
  const fdRate = (Number($('#btFd').value) || 0) / 100;
  const btn = e.submitter;
  setBusy(btn, true);
  $('#btOut').innerHTML = '<p class="t-muted">Loading price history…</p>';
  const [pts, divs] = await Promise.all([history(sym).catch(() => []), cseDividends().catch(() => [])]);
  setBusy(btn, false);
  if (!pts.length) { $('#btOut').innerHTML = `<p class="t-muted">No price history from the CSE for ${esc(baseSym(sym))}.</p>`; $('#btChartWrap').hidden = true; return; }
  const from = Math.max(start, pts[0].t);
  const r = backtest(pts, { start: from, amount, monthly, rate: state.commissionRate, divs: divs.filter((d) => d.symbol === baseSym(sym)) });
  if (!r) { $('#btOut').innerHTML = '<p class="t-muted">Not enough prices after that date.</p>'; return; }
  const fd = fdValue(r.flows.filter((f) => f.v < 0), fdRate, r.to);
  const clipped = start < pts[0].t - 3 * DAY;
  $('#btOut').innerHTML = `
    ${clipped ? `<p class="hint t-neg">The CSE price history for this share starts on ${dt(new Date(pts[0].t))}, so the test starts there.</p>` : ''}
    <div class="pro-sum">
      <div><span>You would have put in</span><b>${rs(r.invested)}</b><em>${monthly ? `${rs(amount)} a month` : 'one time'} · ${dt(new Date(r.from))} → ${dt(new Date(r.to))}</em></div>
      <div><span>Shares bought</span><b>${fmtInt(r.qty)}</b></div>
      <div><span>Value now (after selling fees)</span><b>${rs(r.value + r.cash)}</b>${r.cash ? `<em>incl. ${rs(r.cash)} not yet invested</em>` : ''}</div>
      <div><span>Dividends received (net)</span><b>${rs(r.dividends)}</b><em>CSE cash dividends after 15% WHT</em></div>
      <div><span>Total gain</span><b class="${tone(r.gain)}">${sgn(r.gain)}</b><em>${r.invested ? pc((r.gain / r.invested) * 100) : ''}${r.xirr != null ? ` · XIRR ${pc(r.xirr * 100)} a year` : ''}</em></div>
      <div><span>Same money in FD @ ${fmt(fdRate * 100)}%</span><b>${rs(fd)}</b><em class="${tone(r.total - fd)}">share ${r.total >= fd ? 'ahead by' : 'behind by'} ${rs(Math.abs(r.total - fd))}</em></div>
    </div>
    <p class="hint">Uses CSE daily closing prices, whole shares and your ${fmt(state.commissionRate)}% fee. Dividends only where the CSE list has them. Past results say nothing about the future; this is arithmetic, not advice.</p>`;
  try {
    const Chart = await ensureChart();
    $('#btChartWrap').hidden = false;
    btChart?.destroy();
    btChart = new Chart($('#btChart'), {
      type: 'line',
      data: {
        labels: r.series.map((x) => new Date(x.t).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })),
        datasets: [
          { label: 'Value', data: r.series.map((x) => Math.round(x.value)), borderColor: cssVar('--gold'), borderWidth: 1.8, pointRadius: 0, tension: 0.15 },
          { label: 'Money put in', data: r.series.map((x) => Math.round(x.invested)), borderColor: cssVar('--muted'), borderDash: [5, 4], borderWidth: 1.2, pointRadius: 0, stepped: true },
        ],
      },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } }, scales: { x: { ticks: { maxTicksLimit: 6 }, grid: { display: false } }, y: { ticks: { maxTicksLimit: 5, callback: (v) => fmtInt(v) } } } },
    });
  } catch { $('#btChartWrap').hidden = true; }
}

/* =====================================================================
 * Wiring
 * ===================================================================== */

export function initCompany() {
  $('#coForm').addEventListener('submit', analyse);
  $('#coOut').addEventListener('click', onReportClick);
  $('#btForm').addEventListener('submit', runBacktest);
  const d = new Date(); d.setFullYear(d.getFullYear() - 1);
  $('#btStart').value = d.toISOString().slice(0, 10);
  $('#btStart').max = todayISO();
  $('#btFd').value = state.settings.fdRate || 10;
}

export function renderCompany() {
  if (!isPremium()) {
    if (!$('#coOut').innerHTML) $('#coOut').innerHTML = locked('Company analysis');
    if (!$('#btOut').innerHTML) $('#btOut').innerHTML = locked('"What if" backtest');
  } else {
    $('#coOut').querySelector('.pro-locked')?.remove();
    $('#btOut').querySelector('.pro-locked')?.remove();
  }
}

/** Opens the analysis for a symbol (e.g. from another tab). */
export function analyseSymbol(sym) {
  $('#coSym').value = baseSym(sym);
  document.querySelector('#proCo')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  analyse();
}

export { toast };
