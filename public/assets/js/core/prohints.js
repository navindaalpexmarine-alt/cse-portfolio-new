/**
 * Small "PRO" hints at the moment a free user needs a Premium tool
 * (a second portfolio, the tax report after a sell, AI summaries, the screener…).
 * Quiet by design: one line, no popups, each can be closed (comes back after 30 days).
 * Hidden for Premium members via body.is-pro.
 */
import { isPremium, onPremiumChange, openPremium } from './premium.js';
import { onChange, state } from './store.js';
import { esc } from './utils.js';

const KEY = 'cse_prohint_off';
const DAYS30 = 30 * 86400000;

const closed = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; } };
const isClosed = (id) => Date.now() - (closed()[id] || 0) < DAYS30;

/** HTML for one hint. `feature` is what the Premium dialog shows as the reason. */
export function proHint(id, text, feature = text) {
  if (isPremium() || isClosed(id)) return '';
  return `<div class="pro-hint" data-hint="${esc(id)}"><button type="button" class="pro-hint-go" data-pro-feature="${esc(feature)}">✨ ${esc(text)} <span class="pro-tag">PRO</span></button><button type="button" class="pro-hint-x" aria-label="Hide this tip">✕</button></div>`;
}

/* Static hints placed in the page: <div data-prohint="id" data-text="…" data-feature="…"></div> */
function paintStatic() {
  document.body.classList.toggle('is-pro', isPremium());
  document.querySelectorAll('[data-prohint]').forEach((el) => {
    const needsHoldings = el.dataset.needs === 'holdings';
    el.innerHTML = needsHoldings && !state.holdings.length ? '' : proHint(el.dataset.prohint, el.dataset.text, el.dataset.feature || el.dataset.text);
  });
}

/** Shows a hint just under the toast area for a few seconds (e.g. right after a sell). */
export function flashHint(id, text, feature = text) {
  const html = proHint(id, text, feature);
  if (!html) return;
  document.getElementById('flashHint')?.remove();
  const box = document.createElement('div');
  box.id = 'flashHint';
  box.className = 'pro-hint-flash';
  box.innerHTML = html;
  document.body.appendChild(box);
  setTimeout(() => box.remove(), 12000);
}

export function initProHints() {
  document.addEventListener('click', (e) => {
    const go = e.target.closest('.pro-hint-go');
    if (go) { openPremium(go.dataset.proFeature); return; }
    const x = e.target.closest('.pro-hint-x');
    if (!x) return;
    const box = x.closest('[data-hint]');
    const all = closed();
    all[box.dataset.hint] = Date.now();
    try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* ignore */ }
    (box.closest('.pro-hint-flash') || box).remove();
  });
  onPremiumChange(paintStatic);
  paintStatic();
  // Hints that depend on having shares appear once the portfolio loads.
  onChange((topic) => { if (['holdings', 'all', 'data'].includes(topic)) paintStatic(); });
}
