/**
 * Premium · 🔎 Share check: search a company and see, on one page, the facts people look at
 * before deciding about a share — fundamentals, valuation vs sector peers, sector, news and
 * performance, risk vs your own portfolio, and technical levels.
 *
 * Facts and arithmetic only. It never says buy, sell, cheap, expensive, undervalued or
 * overvalued (SEC rules): the user makes the decision.
 */
import { state } from '../core/store.js';
import { baseSym, computeRow, sectorOf } from '../core/finance.js';
import { ensureMarketSymbols, findSymbol } from '../core/symbols.js';
import { cse, cseRetry } from '../core/api.js';
import { parseDate } from '../core/dates.js';
import { ensureChart } from '../core/loader.js';
import { allPortfolioData } from '../core/portfolios.js';
import { requirePremium } from '../core/premium.js';
import { currentUser } from '../core/sync.js';
import { setBusy } from '../core/ui.js';
import { $, cssVar, esc, fmt, fmtInt } from '../core/utils.js';
import { concentration, fundamentals, median, technicals } from '../core/sharecheck-math.js';
import { perfSince } from './pro-company.js';

const DAY = 86_400_000;
const FIN_SECTORS = /bank|financ|insur|diversified financ/i;
const pc = (n, d = 1) => (n == null || !Number.isFinite(n) ? '—' : `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(d)}%`);
const x2 = (n, d = 2) => (n == null || !Number.isFinite(n) ? '—' : n.toFixed(d));
const tone = (n) => (n == null ? '' : n >= 0 ? 't-pos' : 't-neg');
const big = (v) => (v == null ? '—' : Math.abs(v) >= 1e9 ? `Rs ${(v / 1e9).toFixed(2)} Bn` : Math.abs(v) >= 1e6 ? `Rs ${(v / 1e6).toFixed(1)} Mn` : `Rs ${fmt(v)}`);
const dt = (d) => (d ? d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');

const sums = new Map();         // report url -> summary
let finList = null;             // CSE financial announcements (all companies)
let current = null;             // { sym, base, price, f, sector, ... }
let chart = null;

/* ---------- data ---------- */
async function financialList() {
  if (finList && Date.now() - finList.at < 30 * 60_000) return finList.rows;
  const d = await cse('getFinancialAnnouncement');
  const rows = (d?.reqFinancialAnnouncemnets || []).map((a) => ({
    base: baseSym(a.symbol || ''), title: a.fileText || 'Financial report', date: parseDate(a.uploadedDate || a.manualDate),
    url: a.path ? `https://cdn.cse.lk/${String(a.path).replace(/^\/+/, '')}` : '',
  })).filter((r) => r.url);
  finList = { at: Date.now(), rows };
  return rows;
}

const latestReport = (rows, base) => rows.filter((r) => r.base === base).sort((a, b) => (b.date?.getTime() || 0) - (a.date?.getTime() || 0))[0] || null;

async function summary(url) {
  if (sums.has(url)) return sums.get(url);
  const res = await fetch('api/premium?action=report-summary', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'cse-portfolio', Accept: 'application/json' },
    body: JSON.stringify({ url }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.message || `Failed (${res.status})`);
  sums.set(url, d);
  return d;
}

async function history(sym) {
  const id = state.market.find((x) => x.symbol === sym)?.id;
  if (!id) return [];
  const ch = await cseRetry('companyChartDataByStock', { stockId: id, period: '5' });
  const raw = ch.chartData || ch.reqTradeSummery?.chartData || [];
  return (Array.isArray(raw) ? raw : []).map((p) => ({ t: Number(p.t), p: Number(p.p ?? p.c) })).filter((p) => p.t > 0 && p.p > 0).sort((a, b) => a.t - b.t);
}

/** Share of rolling 1-year periods (last 5 years) that ended below where they started. */
function downYears(pts) {
  if (pts.length < 300) return null;
  let down = 0, all = 0;
  for (let i = 0, j = 0; i < pts.length; i++) {
    while (j < pts.length && pts[j].t < pts[i].t + 365 * DAY) j++;
    if (j >= pts.length) break;
    all++;
    if (pts[j].p < pts[i].p) down++;
  }
  return all > 50 ? (down / all) * 100 : null;
}

/* ---------- layout ---------- */
export function checkCard() {
  return `<section class="card pro-card wide" id="proCheck">
    <div class="pro-head"><span class="pro-ico" aria-hidden="true">🔎</span><div><h3>Share check <span class="pro-lock-slot"></span></h3>
      <p class="hint">Search a company and see the facts in one place: profit and debt, P/E and P/B next to sector peers, the sector, news and 1–5 year performance, how it fits your own portfolio and risk, and chart levels. You decide.</p></div></div>
    <form class="pro-form" id="ckForm" autocomplete="off">
      <label>Company<input id="ckSym" list="fundDatalist" placeholder="Name or symbol, e.g. Hayleys or HAYL" required></label>
      <button class="btn primary" type="submit">Check</button>
    </form>
    <div id="ckOut"></div>
  </section>`;
}

const row = (k, v, sub = '') => `<div class="ck-row"><span>${k}</span><b>${v}</b>${sub ? `<em>${sub}</em>` : ''}</div>`;
const sec = (n, icon, title, body) => `<section class="ck-sec" id="ck${n}"><h4><span class="ck-n">${n}</span> ${icon} ${title}</h4>${body}</section>`;

function glance(c) {
  const f = c.f;
  const items = [
    ['1', 'Profit', f?.profit ? `${f.profit.now >= 0 ? 'Profit' : 'Loss'} of ${big(f.profit.now)} (${esc(f.period || 'latest period')})${f.profit.growth != null ? `, ${pc(f.profit.growth)} vs last year` : ''}` : f ? 'Not found in the report summary' : c.reportState],
    ['1', 'Debt', f ? (c.fin ? 'Bank / finance company: debt ratios work differently, see section 1' : f.debtToEquity != null ? `Debt-to-equity ${x2(f.debtToEquity)}` : f.liabToEquity != null ? `Liabilities-to-equity ${x2(f.liabToEquity)}` : 'Not in the report summary') : '—'],
    ['2', 'Valuation', f?.pe != null || f?.pb != null ? `P/E ${x2(f?.pe, 1)} · P/B ${x2(f?.pb)}${c.peerMed?.pe != null ? ` · peers' median P/E ${x2(c.peerMed.pe, 1)}` : c.groupPE != null ? ` · industry group P/E ${x2(c.groupPE, 1)}` : ''}` : 'Needs the report figures'],
    ['4', 'Performance', `6 months ${pc(c.perf6m)} · 1 year ${pc(c.perf1y)}${c.perf3y != null ? ` · 3 years ${pc(c.perf3y)}` : ''}`],
    ['5', 'Risk', `${c.beta ? `Beta ${c.beta.toFixed(2)} · ` : ''}${c.tech?.maxDrop != null ? `biggest fall in a year ${pc(c.tech.maxDrop)}` : ''}`],
    ['6', 'Chart', c.tech?.ma200 ? `Price is ${c.price >= c.tech.ma200 ? 'above' : 'below'} its 200-day average (${fmt(c.tech.ma200)})` : '—'],
  ];
  return `<div class="ck-glance">${items.map(([n, k, v]) => `<a href="#ck${n}" class="ck-g"><span>${k}</span><b>${v}</b></a>`).join('')}</div>`;
}

function fundSection(c) {
  const f = c.f;
  if (!f) return sec(1, '📊', 'Company fundamentals', `<p class="t-muted">${c.reportState}</p>`);
  return sec(1, '📊', 'Company fundamentals', `
    <p class="hint">From the company's latest report: <b>${esc(f.period || '')}</b>${f.group ? ' (Group)' : ''}. ${c.report ? `<a href="${esc(c.report.url)}" target="_blank" rel="noopener">PDF ↗</a>` : ''} Read by AI; check the PDF for exact figures.</p>
    <div class="ck-grid">
      ${row('Revenue', big(f.revenue?.now), f.revenue?.growth != null ? `<span class="${tone(f.revenue.growth)}">${pc(f.revenue.growth)}</span> vs same period last year` : '')}
      ${row('Profit to shareholders', big(f.profit?.now), f.profit?.growth != null ? `<span class="${tone(f.profit.growth)}">${pc(f.profit.growth)}</span> vs last year` : '')}
      ${row('Profit margin', f.margin != null ? `${x2(f.margin, 1)}%` : '—', 'profit ÷ revenue')}
      ${row('EPS', f.eps?.now != null ? `Rs ${fmt(f.eps.now)}` : '—', f.eps?.annual != null && f.months !== 12 ? `≈ Rs ${fmt(f.eps.annual)} for a full year (×${12 / f.months})` : f.eps?.growth != null ? `${pc(f.eps.growth)} vs last year` : '')}
      ${row('ROE', f.roe != null ? `${x2(f.roe, 1)}%` : '—', 'yearly profit ÷ shareholders’ equity')}
      ${c.fin
        ? row('Debt ratios', 'Not comparable', 'Banks and finance companies borrow (deposits) as their business, so debt-to-equity is not used the same way')
        : row('Debt-to-equity', f.debtToEquity != null ? x2(f.debtToEquity) : f.liabToEquity != null ? `${x2(f.liabToEquity)} <small>(liabilities)</small>` : '—', 'below 1 means more equity than debt')}
      ${!c.fin && f.netCash != null ? row(f.netCash >= 0 ? 'Net cash' : 'Net debt', big(Math.abs(f.netCash)), 'cash minus borrowings') : ''}
      ${f.cashFromOps != null ? row('Cash from operations', big(f.cashFromOps), 'cash the business generated') : ''}
    </div>`);
}

function valSection(c) {
  const f = c.f;
  const peers = c.peers || [];
  const med = c.peerMed || {};
  const cmp = (v, m) => (v == null || m == null ? '' : v > m ? 'higher than the peer median' : v < m ? 'lower than the peer median' : 'same as the peer median');
  return sec(2, '⚖️', 'Valuation', `
    <div class="ck-grid">
      ${row('P/E', x2(f?.pe, 1), f?.pe != null ? `price ÷ yearly EPS${med.pe != null ? ` · ${cmp(f.pe, med.pe)} (${x2(med.pe, 1)})` : ''}` : f?.eps?.annual <= 0 ? 'not meaningful: no profit' : '')}
      ${row('P/B', x2(f?.pb), f?.pb != null ? `price ÷ net assets per share${med.pb != null ? ` · ${cmp(f.pb, med.pb)} (${x2(med.pb)})` : ''}` : '')}
      ${row('PEG', x2(f?.peg), f?.peg != null ? 'P/E ÷ EPS growth %' : 'needs positive EPS growth')}
      ${row('Dividend yield', c.yield != null ? `${x2(c.yield)}%` : '—', 'last 12 months of cash dividends ÷ price')}
      ${c.groupPE != null || c.groupPB != null ? row('CSE industry group', `P/E ${x2(c.groupPE, 1)} · P/B ${x2(c.groupPB)}`, `${esc(c.sector)} (CSE figures)`) : ''}
    </div>
    ${peers.length ? `<div class="table-wrap"><table class="data-table ck-peers"><thead><tr><th class="left">Peers (${esc(c.sector)})</th><th>Price</th><th>P/E</th><th>P/B</th><th>ROE</th><th>Profit growth</th></tr></thead><tbody>
      <tr class="me"><td class="left"><b>${esc(c.base)}</b></td><td>${fmt(c.price)}</td><td>${x2(f?.pe, 1)}</td><td>${x2(f?.pb)}</td><td>${f?.roe != null ? `${x2(f.roe, 1)}%` : '—'}</td><td>${pc(f?.profit?.growth)}</td></tr>
      ${peers.map((p) => `<tr><td class="left">${esc(p.base)}</td><td>${fmt(p.price)}</td><td>${p.f ? x2(p.f.pe, 1) : p.err ? '…' : '—'}</td><td>${p.f ? x2(p.f.pb) : '—'}</td><td>${p.f?.roe != null ? `${x2(p.f.roe, 1)}%` : '—'}</td><td>${p.f ? pc(p.f.profit?.growth) : '—'}</td></tr>`).join('')}
      <tr class="med"><td class="left">Median of peers</td><td></td><td>${x2(med.pe, 1)}</td><td>${x2(med.pb)}</td><td>${med.roe != null ? `${x2(med.roe, 1)}%` : '—'}</td><td></td></tr>
    </tbody></table></div>` : c.noPeers ? '<p class="t-muted">No listed peers found for this group.</p>' : c.peerBases.length ? `<button class="btn" type="button" id="ckPeers">Compare with ${Math.min(5, c.peerBases.length)} peers in ${esc(c.sector)}</button> <span class="hint">reads their latest reports, about a minute the first time</span>` : ''}
    <p class="hint">A higher or lower P/E than peers is a fact, not a verdict: growth, debt, one-off profits and the quality of earnings all explain differences. Look at the reasons before deciding.</p>`);
}

function sectorSection(c) {
  const peerSet = new Set(c.peerBases);
  const same = state.market.filter((m) => peerSet.has(baseSym(m.symbol)));
  const ups = same.filter((m) => (state.priceMap[m.symbol]?.changePct ?? 0) > 0).length;
  const downs = same.filter((m) => (state.priceMap[m.symbol]?.changePct ?? 0) < 0).length;
  const cap = same.reduce((s, m) => s + (state.priceMap[m.symbol]?.cap || 0), 0);
  return sec(3, '🏭', 'Industry & sector', `
    <div class="ck-grid">
      ${row(c.gics ? 'Industry group (GICS)' : 'Sector', esc(c.sector), same.length ? `${same.length + 1} listed companies` : '')}
      ${row('Sector today', `${ups} up · ${downs} down`, 'other companies in the sector')}
      ${row('This company’s size', c.cap && cap ? `${x2((c.cap / (cap + c.cap)) * 100, 1)}% of sector value` : '—', c.cap ? `market value ${big(c.cap)}` : '')}
    </div>
    <p class="hint">Questions to check yourself (in the annual report and the news):</p>
    <ul class="ck-q"><li>Is demand for this industry growing in Sri Lanka and abroad?</li><li>How do government policy, taxes, import rules or interest rates affect it?</li><li>Who are the main competitors, and is the company gaining or losing ground?</li><li>Does it depend on one customer, one product or one market?</li></ul>`);
}

function newsSection(c) {
  const name = String(c.name || '').toUpperCase().replace(/\bPLC\b|\bLIMITED\b/g, '').trim().split(/\s+/).slice(0, 2).join(' ');
  const media = (state.newsCache || []).filter((n) => {
    const t = String(n.title || '').toUpperCase();
    return t.includes(c.base) || (name.length > 3 && t.includes(name));
  }).slice(0, 6);
  return sec(4, '📰', 'Recent news & performance', `
    <div class="co-perf">${[['1 month', c.perf1m], ['3 months', c.perf3m], ['6 months', c.perf6m], ['1 year', c.perf1y], ['3 years', c.perf3y], ['5 years', c.perf5y]].filter(([k, v]) => v != null || !/years/.test(k)).map(([k, v]) => `<div><span>${k}</span><b class="${tone(v)}">${pc(v)}</b></div>`).join('')}</div>
    <div class="pro-chart"><canvas id="ckChart" aria-label="Price with 50 and 200 day averages"></canvas></div>
    <div class="rk-cols">
      <div><h5>📢 CSE announcements</h5>${c.ann.length ? `<ul class="alert-list pro-list">${c.ann.slice(0, 6).map((a) => `<li><span>${esc(a.title)}</span><span class="t-muted">${dt(a.date)}</span></li>`).join('')}</ul>` : '<p class="t-muted">None recently.</p>'}</div>
      <div><h5>🗞️ In the news</h5>${media.length ? `<ul class="alert-list pro-list">${media.map((n) => `<li><a href="${esc(n.link)}" target="_blank" rel="noopener">${esc(n.title)}</a></li>`).join('')}</ul>` : '<p class="t-muted">No recent stories in the News tab. Open News for the latest.</p>'}</div>
      <div><h5>👔 Management</h5><p class="hint">Director dealings in the last weeks: <b>${c.deal}</b>. Read the chairman’s and CEO’s review in the annual report: are past plans delivered?</p></div>
    </div>`);
}

function riskSection(c) {
  return sec(5, '🧭', 'Risk & your situation', `
    <div class="ck-grid">
      ${row('Beta vs ASPI', c.beta ? c.beta.toFixed(2) : '—', c.beta ? (c.beta > 1 ? 'has moved more than the market' : 'has moved less than the market') : '')}
      ${row('Price swings (1 year)', c.tech?.volatility != null ? `${x2(c.tech.volatility, 0)}% a year` : '—', 'annualised volatility')}
      ${row('Biggest fall in the last year', pc(c.tech?.maxDrop), 'from a high to a later low')}
      ${c.down != null ? row('1-year periods that ended lower', `${x2(c.down, 0)}%`, 'of all 1-year periods in the last 5 years') : ''}
    </div>
    <form class="pro-form ck-you" id="ckYou" autocomplete="off">
      <label>If I invest (Rs)<input id="ckAmt" type="number" min="0" step="1000" value="100000"></label>
      <label>I may need this money in<select id="ckHz" class="select"><option value="1">less than 1 year</option><option value="3" selected>1–3 years</option><option value="5">more than 3 years</option></select></label>
      <label>A fall I can live with<select id="ckRisk" class="select"><option value="10">about 10%</option><option value="20" selected>about 20%</option><option value="40">40% or more</option></select></label>
    </form>
    <div id="ckYouOut"></div>`);
}

function youHtml(c) {
  const amt = Math.max(0, Number($('#ckAmt')?.value) || 0);
  const hz = Number($('#ckHz')?.value) || 3;
  const ok = Number($('#ckRisk')?.value) || 20;
  let pv = 0, shareV = 0, sectorV = 0;
  const grp = new Set([...c.peerBases, c.base]);
  for (const p of allPortfolioData()) {
    for (const h of p.holdings) {
      const r = computeRow({ ...h, tradedPrice: state.priceMap[h.name]?.price ?? h.tradedPrice }, state.commissionRate);
      const v = r.marketValue || 0;
      pv += v;
      if (baseSym(h.name) === c.base) shareV += v;
      if (grp.has(baseSym(h.name))) sectorV += v;
    }
  }
  const conc = concentration({ portfolioValue: pv, shareValue: shareV, sectorValue: sectorV, amount: amt });
  const fee = amt * (state.commissionRate / 100);
  const drop = c.tech?.maxDrop;
  const lines = [];
  if (amt) lines.push(`After about Rs ${fmt(fee)} buying fees (${state.commissionRate}%), you would own about <b>${fmtInt(Math.floor((amt - fee) / c.price))}</b> shares.`);
  if (conc && pv <= 0) lines.push('You have no shares tracked in your portfolios yet, so this would be your whole share portfolio.');
  else if (conc) lines.push(`This share would be <b>${x2(conc.share, conc.share < 10 ? 1 : 0)}%</b> of everything in your portfolios${c.peerBases.length && c.sector !== 'Other' ? `, and the ${esc(c.sector)} group <b>${x2(conc.sector, conc.sector < 10 ? 1 : 0)}%</b>` : ''}.${conc.share > 25 ? ' That is a large part of your money in one company.' : ''}`);
  if (drop != null && amt) lines.push(`If the price fell again like its biggest fall of the past year (${pc(drop)}), Rs ${fmt(amt)} would become about <b>Rs ${fmt(amt * (1 + drop / 100))}</b>.${Math.abs(drop) > ok ? ` That is more than the ${ok}% fall you said you can live with.` : ''}`);
  if (hz === 1) lines.push('Money you may need within a year is exposed to short-term price swings; share prices can stay low for long periods.');
  if (c.down != null && hz === 1) lines.push(`In the last 5 years, ${x2(c.down, 0)}% of 1-year periods for this share ended below where they started.`);
  lines.push('Spreading money over several companies and sectors lowers the damage if one of them has a bad year.');
  return `<ul class="ck-q">${lines.map((l) => `<li>${l}</li>`).join('')}</ul>`;
}

function techSection(c) {
  const t = c.tech || {};
  const pos = (v, ref) => (v == null || ref == null ? '' : v >= ref ? 'price is above' : 'price is below');
  return sec(6, '📈', 'Technical view', `
    <div class="ck-grid">
      ${row('50-day average', t.ma50 ? `Rs ${fmt(t.ma50)}` : '—', pos(c.price, t.ma50))}
      ${row('200-day average', t.ma200 ? `Rs ${fmt(t.ma200)}` : '—', pos(c.price, t.ma200))}
      ${row('RSI (14 days)', x2(t.rsi, 0), t.rsi != null ? 'above 70 is often called “overbought”, below 30 “oversold”' : '')}
      ${row('3-month low / high', t.low3m ? `${fmt(t.low3m)} / ${fmt(t.high3m)}` : '—', 'zones many traders watch as support / resistance')}
      ${row('52-week low / high', t.low1y ? `${fmt(t.low1y)} / ${fmt(t.high1y)}` : '—', t.high1y > t.low1y ? `now at ${x2(((c.price - t.low1y) / (t.high1y - t.low1y)) * 100, 0)}% of the range` : '')}
      ${row('Turnover today', c.turnover ? big(c.turnover) : '—', c.volume ? `${fmtInt(c.volume)} shares` : '')}
    </div>
    <p class="hint">Chart patterns describe the past and do not predict prices. For candles and indicators, open the Technical tab.</p>`);
}

function render() {
  const c = current;
  $('#ckOut').innerHTML = `
    <div class="co-head"><div><h4 style="margin:0">${esc(c.name || c.base)} <span class="t-muted">${esc(c.sym)} · ${esc(c.sector)}</span></h4>
      <div class="co-price"><b>Rs ${fmt(c.price)}</b> <span class="${tone(c.chg)}">${pc(c.chg, 2)}</span> today</div></div></div>
    ${glance(c)}
    ${fundSection(c)}${valSection(c)}${sectorSection(c)}${newsSection(c)}${riskSection(c)}${techSection(c)}
    <p class="hint ck-foot"><b>Facts and calculations only, not investment advice.</b> Figures come from CSE data and the company’s own report (read by AI, which can make mistakes) and may be delayed. Nothing here says whether to buy or sell. Check the official documents and, if needed, ask a licensed adviser.</p>`;
  $('#ckYouOut').innerHTML = youHtml(c);
  drawChart(c);
}

async function drawChart(c) {
  const pts = c.pts.slice(-500);
  if (pts.length < 20) { $('#ckChart').parentElement.hidden = true; return; }
  try {
    const Chart = await ensureChart();
    chart?.destroy();
    const closes = c.pts.map((x) => x.p);
    const avg = (n) => pts.map((_, i) => { const end = c.pts.length - pts.length + i + 1; return end >= n ? closes.slice(end - n, end).reduce((a, b) => a + b, 0) / n : null; });
    chart = new Chart($('#ckChart'), {
      type: 'line',
      data: {
        labels: pts.map((x) => new Date(x.t).toLocaleDateString('en-GB', { month: 'short', year: '2-digit' })),
        datasets: [
          { label: 'Price', data: pts.map((x) => x.p), borderColor: cssVar('--gold'), borderWidth: 1.6, pointRadius: 0, tension: 0.15 },
          { label: '50-day', data: avg(50), borderColor: cssVar('--pos'), borderWidth: 1, pointRadius: 0, borderDash: [4, 3] },
          { label: '200-day', data: avg(200), borderColor: cssVar('--neg'), borderWidth: 1, pointRadius: 0, borderDash: [6, 4] },
        ],
      },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, labels: { boxWidth: 12 } } }, scales: { x: { ticks: { maxTicksLimit: 6 }, grid: { display: false } }, y: { ticks: { maxTicksLimit: 5 } } } },
    });
  } catch { $('#ckChart').parentElement.hidden = true; }
}

async function check(e) {
  e?.preventDefault();
  if (!currentUser()) { window.__csePromptSignIn?.(); return; }
  if (!requirePremium('Share check')) return;
  await ensureMarketSymbols();
  const sym = findSymbol($('#ckSym').value);
  const base = baseSym(sym);
  if (!base || !state.market.some((m) => m.symbol === sym)) {
    $('#ckOut').innerHTML = `<p class="t-muted">“${esc($('#ckSym').value)}” was not found. Type the name or symbol (e.g. Hayleys or HAYL) or pick from the list.</p>`;
    return;
  }
  const btn = $('#ckForm button[type="submit"]');
  setBusy(btn, true);
  $('#ckOut').innerHTML = '<p class="t-muted">Collecting prices, reports and announcements…</p>';
  const [info, pts, fin, appr, divs, ex] = await Promise.all([
    cseRetry('companyInfoSummery', { symbol: sym }).catch(() => ({})),
    history(sym).catch(() => []),
    financialList().catch(() => []),
    cse('approvedAnnouncement').catch(() => ({})),
    cse('cashDividends').catch(() => ({})),
    cse('companyExtras', { symbol: sym }).catch(() => ({})),
  ]);
  const i = info.reqSymbolInfo || {};
  const live = state.priceMap[sym] || {};
  const price = Number(i.lastTradedPrice ?? i.price ?? i.closingPrice) || live.price || pts.at(-1)?.p || 0;
  const mapSector = sectorOf(sym);
  const ownKnown = mapSector !== 'Other';
  const sector = ownKnown ? mapSector : (ex?.group || ex?.sector || mapSector);
  const inMarket = new Set(state.market.map((m) => baseSym(m.symbol)));
  const peerBases = (!ownKnown && ex?.peers?.length ? ex.peers : state.market.filter((m) => mapSector !== 'Other' && sectorOf(m.symbol) === mapSector).map((m) => baseSym(m.symbol)))
    .filter((b) => b !== base && inMarket.has(b));
  const ann = (appr?.approvedAnnouncements || []).filter((a) => baseSym(a.symbol) === base)
    .map((a) => ({ title: [a.announcementCategory, a.type].filter(Boolean).join(' · ') || 'Announcement', date: parseDate(a.dateOfAnnouncement || a.createdDate), dealing: /dealing/i.test(`${a.announcementCategory} ${a.type}`) }));
  const yearAgo = Date.now() - 365 * DAY;
  const dps12 = (divs?.cashDividends || []).filter((d) => baseSym(d.symbol || '') === base && (parseDate(d.xd)?.getTime() || 0) >= yearAgo).reduce((s, d) => s + (Number(d.votingDivPerShare) || 0), 0);
  const exReps = (ex?.reports || []).map((r) => ({ ...r, date: parseDate(r.date) }));
  const report = latestReport([...exReps, ...fin], base);
  current = {
    sym, base, name: i.name || live.name || base, price, chg: Number(i.changePercentage ?? live.changePct) || 0, sector, fin: FIN_SECTORS.test(sector),
    cap: Number(i.marketCap) || live.cap || 0, turnover: live.turnover, volume: live.volume,
    peerBases, groupPE: ownKnown ? null : ex?.groupPE ?? null, groupPB: ownKnown ? null : ex?.groupPB ?? null, gics: !ownKnown && !!ex?.group, exReps,
    beta: Number(info.reqSymbolBetaInfo?.triASIBetaValue) || null,
    pts, tech: technicals(pts), down: downYears(pts),
    perf1m: perfSince(pts, 30), perf3m: perfSince(pts, 91), perf6m: perfSince(pts, 182), perf1y: perfSince(pts, 365), perf3y: perfSince(pts, 1095), perf5y: perfSince(pts, 1820),
    ann: ann.filter((a) => !a.dealing), deal: ann.filter((a) => a.dealing).length,
    yield: dps12 && price ? (dps12 / price) * 100 : null,
    report, f: null, reportState: report ? '✨ Reading the latest report… (up to a minute the first time)' : 'No financial report for this company was found on the CSE for the last two years.',
    peers: null, peerMed: null,
  };
  render();
  setBusy(btn, false);
  if (report) {
    try {
      const s = await summary(report.url);
      if (current?.sym !== sym) return;
      current.f = fundamentals(s, price);
      current.reportState = current.f ? '' : 'The report figures could not be read.';
    } catch (err) {
      if (current?.sym !== sym) return;
      current.reportState = `Could not read the report: ${err.message}`;
    }
    render();
  }
}

async function comparePeers(btn) {
  const c = current;
  if (!c) return;
  setBusy(btn, true);
  const fin = await financialList().catch(() => []);
  const bySym = new Map(state.market.map((m) => [baseSym(m.symbol), m]));
  const cands = c.peerBases.map((b) => bySym.get(b)).filter(Boolean)
    .sort((a, b) => (state.priceMap[b.symbol]?.cap || 0) - (state.priceMap[a.symbol]?.cap || 0)).slice(0, 8);
  // Each peer's latest report (from the extras list for that peer, else the CSE's recent list).
  const reportFor = async (b) => latestReport(fin, b) || latestReport(((await cse('companyExtras', { symbol: bySym.get(b).symbol }).catch(() => ({})))?.reports || []).map((r) => ({ ...r, base: b, date: parseDate(r.date) })), b);
  c.peers = cands.slice(0, 5).map((m) => ({ base: baseSym(m.symbol), price: state.priceMap[m.symbol]?.price || m.price, f: null, err: true }));
  if (!c.peers.length) { setBusy(btn, false); c.peers = []; c.noPeers = true; render(); return; }
  render();
  for (const p of c.peers) {
    try { const r = await reportFor(p.base); p.f = r ? fundamentals(await summary(r.url), p.price) : null; } catch { p.f = null; }
    p.err = false;
    c.peerMed = { pe: median(c.peers.map((x) => x.f?.pe)), pb: median(c.peers.map((x) => x.f?.pb)), roe: median(c.peers.map((x) => x.f?.roe)) };
    if (current === c) render();
  }
}

export function initCheck() {
  const card = $('#proCheck');
  if (!card) return;
  $('#ckForm').addEventListener('submit', check);
  card.addEventListener('click', (e) => { const b = e.target.closest('#ckPeers'); if (b) comparePeers(b); });
  card.addEventListener('input', (e) => { if (current && e.target.closest('#ckYou')) $('#ckYouOut').innerHTML = youHtml(current); });
  card.addEventListener('change', (e) => { if (current && e.target.closest('#ckYou')) $('#ckYouOut').innerHTML = youHtml(current); });
}

/** Open the check for a symbol (from other tabs). */
export function checkSymbol(sym) {
  location.hash = '#pro';
  setTimeout(() => { const inp = $('#ckSym'); if (inp) { inp.value = sym; $('#proCheck')?.scrollIntoView({ behavior: 'smooth' }); check(); } }, 400);
}
