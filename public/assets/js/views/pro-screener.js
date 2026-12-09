/**
 * Premium: 🔎 stock screener (all CSE shares) with smart sorts, up to 8 saved
 * screens, a ✨ plain-language filter builder, turnover surge, and
 * 📈 the server-kept portfolio value history.
 *
 * Filters on facts only (price, change, turnover, volume, trades, dividend
 * yield, turnover surge, sector). It never ranks shares as good or bad.
 */
import { commit, state } from '../core/store.js';
import { baseSym, sectorOf } from '../core/finance.js';
import { cse } from '../core/api.js';
import { parseDate } from '../core/dates.js';
import { ensureChart } from '../core/loader.js';
import { ensureMarketSymbols } from '../core/symbols.js';
import { isPremium, requirePremium } from '../core/premium.js';
import { currentUser } from '../core/sync.js';
import { promptForm, setBusy, toast } from '../core/ui.js';
import { $, cssVar, esc, fmt, fmtInt } from '../core/utils.js';
import { analyseSymbol } from './pro-company.js';
import { mySymbols } from './pro-wealth.js';

const DAY = 86_400_000;
const MAX_SCREENS = 8;
const COLS = [
  ['sym', 'Share', 'left'], ['sector', 'Sector', 'left'], ['price', 'Price'], ['pct', 'Change'], ['turnover', 'Turnover'],
  ['volume', 'Volume'], ['trades', 'Trades'], ['yield', 'Div. yield'], ['surge', 'Surge'],
];
const NUM = ['price', 'pct', 'turnover', 'volume', 'trades', 'yield', 'surge'];
const PRESETS = [
  ['🚀 Top gainers', { sort: 'pct', dir: 'desc', min: { turnover: 100000 } }],
  ['📉 Top losers', { sort: 'pct', dir: 'asc', min: { turnover: 100000 } }],
  ['💸 Most turnover', { sort: 'turnover', dir: 'desc' }],
  ['🔥 Turnover surge', { sort: 'surge', dir: 'desc', min: { surge: 2, turnover: 500000 } }],
  ['💰 Highest yield', { sort: 'yield', dir: 'desc', min: { turnover: 1 } }],
  ['🔢 Most trades', { sort: 'trades', dir: 'desc' }],
  ['⭐ My shares', { sort: 'turnover', dir: 'desc', mine: true }],
];
const blank = () => ({ sector: null, min: {}, max: {}, sort: 'turnover', dir: 'desc', mine: false, text: '' });
let f = blank();
let rows = [];
let shown = 50;
let surgeInfo = { day: null, surge: {} };
let loadedAt = 0;
let valChart = null;
const compact = (v) => (v >= 1e9 ? `${(v / 1e9).toFixed(2)} Bn` : v >= 1e6 ? `${(v / 1e6).toFixed(1)} Mn` : v >= 1e3 ? `${(v / 1e3).toFixed(0)} K` : fmtInt(v));
const locked = (what) => `<div class="pro-locked"><p><b>🔒 ${what}</b> is part of Premium.</p>
  <button class="btn primary" type="button" data-premium="${esc(what)}">Unlock with Premium</button></div>`;

/* =====================================================================
 * Pure (exported for tests)
 * ===================================================================== */

/** Rows that pass the filter, sorted. Missing values never pass a min/max. */
export function applyScreen(list, flt, mine = new Set()) {
  const text = String(flt.text || '').trim().toUpperCase();
  const out = list.filter((r) => {
    if (flt.sector && r.sector !== flt.sector) return false;
    if (flt.mine && !mine.has(r.base)) return false;
    if (text && !r.sym.includes(text) && !String(r.name || '').toUpperCase().includes(text)) return false;
    for (const [k, v] of Object.entries(flt.min || {})) if (!(r[k] != null && r[k] >= v)) return false;
    for (const [k, v] of Object.entries(flt.max || {})) if (!(r[k] != null && r[k] <= v)) return false;
    return true;
  });
  const k = flt.sort || 'turnover';
  const s = flt.dir === 'asc' ? 1 : -1;
  return out.sort((a, b) => {
    const x = a[k], y = b[k];
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return typeof x === 'string' ? s * x.localeCompare(y) : s * (x - y);
  });
}

/* =====================================================================
 * Layout
 * ===================================================================== */

const box = (id, icon, title, sub, body) => `
  <section class="card pro-card wide" id="${id}">
    <div class="pro-head"><span class="pro-ico" aria-hidden="true">${icon}</span><div><h3>${title} <span class="pro-lock-slot"></span></h3><p class="hint">${sub}</p></div></div>
    ${body}
  </section>`;

const range = (k, label, unit = '') => `<label class="scr-range">${label}${unit ? ` <span class="t-muted">${unit}</span>` : ''}
  <span><input type="number" step="any" data-min="${k}" placeholder="min" inputmode="decimal"><input type="number" step="any" data-max="${k}" placeholder="max" inputmode="decimal"></span></label>`;

export function screenerCards() {
  return box('proScr', '🔎', 'Stock screener', 'Filter every share on the CSE by price, change, turnover, volume, trades, dividend yield and turnover surge. Save up to 8 screens, or describe what you want and let ✨ AI build the filter.', `
      <form class="scr-ai" id="scrAi" autocomplete="off">
        <input id="scrAiText" maxlength="300" placeholder="✨ e.g. banks with dividend yield over 5% and turnover above 10 million">
        <button class="btn primary" type="submit">✨ Build filter</button>
      </form>
      <p class="hint" id="scrAiNote"></p>
      <div class="scr-chips" id="scrPresets">${PRESETS.map(([l], i) => `<button type="button" class="chip" data-preset="${i}">${l}</button>`).join('')}</div>
      <div class="scr-chips" id="scrSaved"></div>
      <details class="pro-add" id="scrFilters"><summary>Filters</summary>
        <div class="scr-grid">
          <label>Sector<select id="scrSector" class="select"><option value="">All sectors</option></select></label>
          <label>Search<input id="scrText" placeholder="name or symbol"></label>
          ${range('price', 'Price', 'Rs')}${range('pct', 'Change', '%')}${range('turnover', 'Turnover', 'Rs')}
          ${range('volume', 'Volume', 'shares')}${range('trades', 'Trades')}${range('yield', 'Dividend yield', '%')}${range('surge', 'Turnover surge', '× avg')}
          <label class="pro-check"><input type="checkbox" id="scrMine"> Only my shares &amp; watchlist</label>
        </div>
        <div class="row-inline wrap-gap" style="margin:10px 0 0">
          <button class="btn" type="button" id="scrSave">💾 Save this screen</button>
          <button class="btn ghost" type="button" id="scrReset">Reset</button>
        </div>
      </details>
      <div id="scrOut"></div>`)
    + box('proVal', '📈', 'Portfolio value history', 'The value of all your portfolios after selling fees, saved by our server every trading day at the close, even on days you do not open the app. Keeps the last 400 trading days.', `
      <div class="pro-chart"><canvas id="valChart" aria-label="Portfolio value history"></canvas></div>
      <div id="valOut"></div>`);
}

/* =====================================================================
 * Data
 * ===================================================================== */

async function loadData() {
  await ensureMarketSymbols();
  const tasks = [];
  if (Date.now() - loadedAt > 300000) {
    tasks.push(fetch('api/premium?action=surge', { credentials: 'same-origin', cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null)).then((d) => { if (d) surgeInfo = d; }).catch(() => {}));
    tasks.push(cse('cashDividends').then((d) => {
      const yearAgo = Date.now() - 365 * DAY;
      const dps = new Map();
      for (const r of (Array.isArray(d?.cashDividends) ? d.cashDividends : [])) {
        const xd = parseDate(r.xd);
        if (!xd || xd.getTime() < yearAgo) continue;
        const b = baseSym(r.symbol || '');
        dps.set(b, (dps.get(b) || 0) + (Number(r.votingDivPerShare) || 0));
      }
      loadData.dps = dps;
    }).catch(() => {}));
    await Promise.all(tasks);
    loadedAt = Date.now();
  }
  const dps = loadData.dps || new Map();
  rows = state.market.map((m) => {
    const p = state.priceMap[m.symbol] || {};
    const price = Number(p.price ?? m.price) || 0;
    const base = baseSym(m.symbol);
    const d = dps.get(base);
    const s = surgeInfo.surge?.[m.symbol];
    return {
      sym: m.symbol, base, name: m.name, sector: sectorOf(m.symbol), price,
      pct: Number.isFinite(Number(p.changePct)) ? Number(p.changePct) : null,
      turnover: p.turnover ?? null, volume: p.volume || null, trades: p.trades || null,
      yield: d && price ? (d / price) * 100 : null,
      surge: s?.ratio ?? null,
    };
  }).filter((r) => r.price > 0);
}

/* =====================================================================
 * Render
 * ===================================================================== */

function syncInputs() {
  $('#scrSector').value = f.sector || '';
  $('#scrText').value = f.text || '';
  $('#scrMine').checked = !!f.mine;
  document.querySelectorAll('#scrFilters [data-min]').forEach((el) => { el.value = f.min?.[el.dataset.min] ?? ''; });
  document.querySelectorAll('#scrFilters [data-max]').forEach((el) => { el.value = f.max?.[el.dataset.max] ?? ''; });
}

function readInputs() {
  const num = (v) => (v === '' || v == null ? undefined : Number(v));
  const min = {}, max = {};
  document.querySelectorAll('#scrFilters [data-min]').forEach((el) => { const v = num(el.value); if (Number.isFinite(v)) min[el.dataset.min] = v; });
  document.querySelectorAll('#scrFilters [data-max]').forEach((el) => { const v = num(el.value); if (Number.isFinite(v)) max[el.dataset.max] = v; });
  f = { ...f, sector: $('#scrSector').value || null, text: $('#scrText').value.trim(), mine: $('#scrMine').checked, min, max };
}

function renderSaved() {
  $('#scrSaved').innerHTML = state.screens.length
    ? state.screens.map((s) => `<span class="chip saved" data-screen="${esc(s.id)}">💾 ${esc(s.name)}<button type="button" data-screen-del aria-label="Delete ${esc(s.name)}">×</button></span>`).join('')
    : '<span class="hint">Saved screens appear here (up to 8).</span>';
}

function cell(r, k) {
  const v = r[k];
  if (k === 'sym') return `<b>${esc(r.base)}</b><br><span class="t-muted scr-name">${esc(String(r.name || '').slice(0, 28))}</span>`;
  if (k === 'sector') return `<span class="t-muted">${esc(r.sector)}</span>`;
  if (v == null) return '<span class="t-muted">—</span>';
  if (k === 'price') return fmt(v);
  if (k === 'pct') return `<span class="${v >= 0 ? 't-pos' : 't-neg'}">${v >= 0 ? '+' : ''}${v.toFixed(2)}%</span>`;
  if (k === 'turnover') return compact(v);
  if (k === 'volume' || k === 'trades') return fmtInt(v);
  if (k === 'yield') return `${v.toFixed(2)}%`;
  if (k === 'surge') return `<span class="${v >= 2 ? 'scr-hot' : ''}">${v.toFixed(1)}×</span>`;
  return esc(v);
}

function renderTable() {
  const mine = mySymbols();
  const list = applyScreen(rows, f, mine);
  const cols = COLS.filter(([k]) => !['volume', 'trades'].includes(k) || rows.some((r) => r[k]));
  $('#scrOut').innerHTML = `
    <div class="scr-count"><b>${list.length}</b> of ${rows.length} shares${surgeInfo.day ? ` · surge vs 20-day average (${surgeInfo.days || 0} days of history)` : ''}</div>
    <div class="table-wrap"><table class="data-table scr-table"><thead><tr>${cols.map(([k, l, cls]) => `<th class="${cls || ''}" data-sort="${k}" role="button" tabindex="0">${l}${f.sort === k ? (f.dir === 'asc' ? ' ▲' : ' ▼') : ''}</th>`).join('')}</tr></thead>
    <tbody>${list.slice(0, shown).map((r) => `<tr data-sym="${esc(r.sym)}" class="${mine.has(r.base) ? 'scr-mine' : ''}">${cols.map(([k, , cls]) => `<td class="${cls || ''}">${cell(r, k)}</td>`).join('')}</tr>`).join('')
      || `<tr><td colspan="${cols.length}" class="t-muted">No shares match. Loosen a filter.</td></tr>`}</tbody></table></div>
    ${list.length > shown ? `<button class="btn ghost" type="button" id="scrMore">Show more (${list.length - shown})</button>` : ''}
    <p class="hint">Tap a share for its full company analysis. Dividend yield uses CSE cash dividends with XD in the last 12 months. Surge needs at least 5 days of saved history. Facts only, not a recommendation.</p>`;
}

async function renderScreener() {
  const out = $('#scrOut');
  if (!isPremium()) { out.innerHTML = locked('The stock screener'); return; }
  if (!rows.length) out.innerHTML = '<p class="t-muted">Loading every CSE share…</p>';
  await loadData();
  const sel = $('#scrSector');
  if (sel.options.length < 2) {
    [...new Set(rows.map((r) => r.sector))].sort().forEach((s) => sel.add(new Option(s, s)));
  }
  syncInputs();
  renderSaved();
  renderTable();
}

async function renderValues() {
  const out = $('#valOut');
  const wrap = $('#valChart').parentElement;
  if (!isPremium()) { out.innerHTML = locked('Portfolio value history'); wrap.hidden = true; return; }
  let days = [];
  try {
    const r = await fetch('api/premium?action=value-history', { credentials: 'same-origin', cache: 'no-store' });
    if (r.ok) days = (await r.json()).days || [];
  } catch { /* offline */ }
  if (days.length < 2) {
    wrap.hidden = true;
    out.innerHTML = `<p class="t-muted">${days.length ? `Started on ${esc(days[0][0])}.` : 'Starts at today’s close.'} A new point is added every trading day at 3:30 pm, so the chart fills in over the coming days.</p>`;
    return;
  }
  const first = days[0], last = days.at(-1);
  const hi = days.reduce((m, d) => (d[1] > m[1] ? d : m));
  const lo = days.reduce((m, d) => (d[1] < m[1] ? d : m));
  out.innerHTML = `<div class="pro-sum">
      <div><span>Value now</span><b>Rs ${fmt(last[1])}</b><em>${esc(last[0])}</em></div>
      <div><span>Change since ${esc(first[0])}</span><b class="${last[1] >= first[1] ? 't-pos' : 't-neg'}">${last[1] >= first[1] ? '+' : '−'}Rs ${fmt(Math.abs(last[1] - first[1]))}</b><em>includes money added or taken out</em></div>
      <div><span>Highest / lowest</span><b>Rs ${fmt(hi[1])}</b><em>low Rs ${fmt(lo[1])} (${esc(lo[0])})</em></div>
    </div>`;
  try {
    const Chart = await ensureChart();
    wrap.hidden = false;
    valChart?.destroy();
    valChart = new Chart($('#valChart'), {
      type: 'line',
      data: {
        labels: days.map((d) => d[0].slice(5)),
        datasets: [
          { label: 'Value (after fees)', data: days.map((d) => d[1]), borderColor: cssVar('--gold'), borderWidth: 1.8, pointRadius: 0, tension: 0.2, fill: false },
          { label: 'Cost', data: days.map((d) => d[2]), borderColor: cssVar('--muted'), borderDash: [5, 4], borderWidth: 1.2, pointRadius: 0, stepped: true },
        ],
      },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom' } }, scales: { x: { ticks: { maxTicksLimit: 8 }, grid: { display: false } }, y: { ticks: { maxTicksLimit: 5, callback: (v) => compact(v) } } } },
    });
  } catch { wrap.hidden = true; }
}

/* =====================================================================
 * Actions
 * ===================================================================== */

function gate() {
  if (!currentUser()) { window.__csePromptSignIn?.(); return false; }
  return requirePremium('The stock screener');
}

async function aiBuild(e) {
  e.preventDefault();
  if (!gate()) return;
  const text = $('#scrAiText').value.trim();
  if (!text) return;
  const btn = e.submitter;
  setBusy(btn, true);
  try {
    const res = await fetch('api/premium?action=screen-ai', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'cse-portfolio', Accept: 'application/json' },
      body: JSON.stringify({ text, sectors: [...new Set(rows.map((r) => r.sector))] }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.message || `Failed (${res.status})`);
    f = { ...blank(), ...d };
    $('#scrAiNote').textContent = d.note ? `✨ ${d.note}` : '';
    $('#scrFilters').open = true;
    shown = 50;
    syncInputs();
    renderTable();
  } catch (err) { toast(err.message, { error: true }); }
  setBusy(btn, false);
}

async function saveScreen() {
  if (!gate()) return;
  if (state.screens.length >= MAX_SCREENS) { toast(`Up to ${MAX_SCREENS} screens. Delete one first.`, { error: true }); return; }
  readInputs();
  const v = await promptForm({ title: 'Save this screen', submitLabel: 'Save', fields: [{ name: 'name', label: 'Name', type: 'text', value: '', maxlength: 30 }] });
  if (!v?.name) return;
  state.screens.push({ id: Math.random().toString(36).slice(2, 10), name: v.name.slice(0, 30), f: JSON.parse(JSON.stringify(f)) });
  commit('screens');
  renderSaved();
  toast('Screen saved ✓');
}

function onChip(e) {
  const del = e.target.closest('[data-screen-del]');
  const saved = e.target.closest('[data-screen]');
  const preset = e.target.closest('[data-preset]');
  if (!saved && !preset) return;
  if (!gate()) return;
  if (del && saved) {
    state.screens = state.screens.filter((s) => s.id !== saved.dataset.screen);
    commit('screens');
    renderSaved();
    return;
  }
  f = saved ? { ...blank(), ...state.screens.find((s) => s.id === saved.dataset.screen)?.f } : { ...blank(), ...PRESETS[Number(preset.dataset.preset)][1] };
  $('#scrAiNote').textContent = '';
  shown = 50;
  syncInputs();
  renderTable();
}

export function initScreener() {
  $('#scrAi').addEventListener('submit', aiBuild);
  $('#scrPresets').addEventListener('click', onChip);
  $('#scrSaved').addEventListener('click', onChip);
  $('#scrSave').addEventListener('click', saveScreen);
  $('#scrReset').addEventListener('click', () => { f = blank(); shown = 50; syncInputs(); renderTable(); $('#scrAiNote').textContent = ''; });
  $('#scrFilters').addEventListener('input', () => { if (!isPremium()) return; readInputs(); shown = 50; renderTable(); });
  $('#scrOut').addEventListener('click', (e) => {
    if (e.target.closest('#scrMore')) { shown += 100; renderTable(); return; }
    const th = e.target.closest('[data-sort]');
    if (th) {
      const k = th.dataset.sort;
      f = { ...f, sort: k, dir: f.sort === k && f.dir === 'desc' ? 'asc' : NUM.includes(k) ? 'desc' : 'asc' };
      renderTable();
      return;
    }
    const tr = e.target.closest('tr[data-sym]');
    if (tr) analyseSymbol(tr.dataset.sym);
  });
}

let first = true;
export function renderScreenerCards(topic) {
  if (topic === 'prices' && rows.length && isPremium()) { loadData().then(renderTable); return; }
  if (topic && topic !== 'all' && !first) return;
  first = false;
  renderScreener();
  renderValues();
}
