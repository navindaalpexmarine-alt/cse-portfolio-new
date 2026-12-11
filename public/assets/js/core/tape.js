/**
 * Live trade tape under the header (free and Pro): the latest trade of each share,
 * e.g. "JKH 169K@18.60 ▼1.6%". Newest trades first, your holdings marked in gold.
 * Fed by every price refresh, plus its own light refresh each minute while the market is open.
 */
import { cse } from './api.js';
import { state } from './store.js';
import { $, esc, isMarketHours } from './utils.js';

const MAX = 40;
let timer = null;
let lastKey = '';

/** Pure: 169432 -> "169K", 1250000 -> "1.25M", 342 -> "342". */
export function compactQty(q) {
  const n = Math.round(Number(q) || 0);
  if (n >= 1e6) return `${+(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}K`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(1)}K`;
  return String(n);
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const time = (v) => { const t = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(t) ? t : 0; };

/**
 * Pure: CSE trade summary rows -> tape items (only shares that traded today),
 * newest trade first. qty is the last trade's size when the feed has it.
 */
export function tapeItems(list, max = MAX) {
  const out = [];
  for (const it of list || []) {
    const symbol = String(it?.symbol || '').toUpperCase();
    const price = num(it?.price ?? it?.lastTradedPrice);
    const trades = num(it?.tradevolume ?? it?.tradeVolume) ?? 0;
    const qty = num(it?.quantity) ?? num(it?.lastTradedQuantity) ?? 0;
    if (!symbol || !(price > 0) || !(trades > 0 || qty > 0)) continue;
    out.push({ symbol, base: symbol.split('.')[0], qty, price, pct: num(it?.percentageChange ?? it?.changePercentage) ?? 0, at: time(it?.lastTradedTime) });
  }
  out.sort((a, b) => b.at - a.at || a.symbol.localeCompare(b.symbol));
  return out.slice(0, max);
}

function itemHtml(x, mine) {
  const dir = x.pct > 0 ? 'up' : x.pct < 0 ? 'down' : 'flat';
  const arrow = dir === 'up' ? '▲' : dir === 'down' ? '▼' : '•';
  const qty = x.qty > 0 ? `${compactQty(x.qty)}@` : '';
  return `<span class="tp-i${mine.has(x.symbol) ? ' mine' : ''}" title="${esc(x.symbol)}"><b>${esc(x.symbol)}</b> <span class="tp-q">${qty}${x.price.toFixed(2)}</span> <span class="tp-c ${dir}">${arrow}${Math.abs(x.pct).toFixed(1)}%</span></span>`;
}

/** Draws the tape from a trade summary list (called by the price refresh). */
export function renderTape(list) {
  const el = $('#tradeTape');
  if (!el) return;
  const items = tapeItems(list);
  if (!items.length) { el.hidden = true; return; }
  const key = items.map((x) => `${x.symbol}${x.qty}${x.price}${x.at}`).join('|');
  if (key === lastKey && !el.hidden) return; // nothing new: keep the animation smooth
  lastKey = key;
  const mine = new Set(state.holdings.map((h) => String(h.name || '').toUpperCase()));
  const row = items.map((x) => itemHtml(x, mine)).join('');
  const label = isMarketHours() ? 'Live trades' : 'Last trades';
  el.innerHTML = `<span class="tp-label">${label}</span><div class="tp-track"><div class="tp-run" style="--tp-dur:${Math.max(30, items.length * 4)}s">${row}<span class="tp-gap" aria-hidden="true"></span><span aria-hidden="true" class="tp-dup">${row}</span></div></div>`;
  el.hidden = false;
}

/** Own refresh each minute during market hours (the price auto-refresh may be off). */
export function startTape() {
  clearInterval(timer);
  const el = $('#tradeTape');
  if (el && !el.dataset.wired) { el.dataset.wired = '1'; el.addEventListener('click', () => el.classList.toggle('paused')); } // tap to pause on phones
  timer = setInterval(async () => {
    if (document.hidden || !isMarketHours()) return;
    try {
      const data = await cse('tradeSummary');
      renderTape(data.reqTradeSummery || data || []);
    } catch { /* keep the last tape */ }
  }, 60_000);
}
