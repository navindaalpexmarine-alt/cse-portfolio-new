/**
 * Live rights issues and debenture issues (Dividends tab), from CSE:
 * company, ratio / issue price / XR date for rights; rate, tenure, type and issue dates
 * for debentures. CSE's field names vary, so facts are found by field name AND by reading
 * the announcement text; every other field is shown under "All details".
 */
import { cse } from './api.js';
import { parseDate } from './dates.js';
import { state } from './store.js';
import { $, esc, fmt, fmtInt } from './utils.js';

const CSE_ANN = 'https://www.cse.lk/pages/announcements/announcements.component.html';
let data = null;
let tab = 'rights';
let loading = false;
let failed = '';
const details = new Map();   // announcementId -> facts read from the PDF (or { none })
const reading = new Set();

/** Merge facts the AI read from the announcement PDF into a card. */
function withDetails(f) {
  const d = f.annIds.map((id) => details.get(id)).find((x) => x && !x.none && !x.unread && (x.interest?.length || x.ratio || x.price || x.dates?.length))
    || f.annIds.map((id) => details.get(id)).find((x) => x?.pdf);
  if (!d) return f;
  const dates = new Map(f.dates);
  (d.dates || []).forEach((x) => { const t = new Date(`${x.date}T00:00:00`); if (!Number.isNaN(+t) && !dates.has(x.label)) dates.set(x.label, t); });
  return {
    ...f,
    ratio: f.ratio || d.ratio || null,
    price: f.price || d.price || null,
    amount: f.amount || d.amount || null,
    interest: d.interest || [],
    rates: f.rates.length ? f.rates : (d.interest || []).map((i) => i.rate),
    rating: d.rating || '',
    summary: d.summary || '',
    fromPdf: !d.unread && !!(d.interest?.length || d.ratio || d.price || d.dates?.length),
    dates: [...dates.entries()].sort((a, b) => a[1] - b[1]),
    link: d.pdf || f.link,
  };
}

/** Reads up to 6 announcements without facts (one at a time; results are cached on the server). */
async function readMissing(items) {
  const todo = items.filter((f) => (tab === 'rights' ? !(f.ratio && f.price) : !f.rates.length))
    .map((f) => f.annIds.find((id) => !details.has(id) && !reading.has(id))).filter(Boolean).slice(0, 6);
  for (const id of todo) {
    reading.add(id);
    try { details.set(id, await cse('issueDetails', { announcementId: id })); } catch { details.set(id, { none: true }); }
    reading.delete(id);
    render(false);
  }
}

/* ---------- pure helpers (exported for tests) ---------- */
const str = (v) => (v == null ? '' : String(v).trim());
const isPrim = (v) => v != null && v !== '' && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean');

/** First field whose NAME matches the regex (and value is not empty). */
export function pick(rec, re, skip = /^$/) {
  for (const [k, v] of Object.entries(rec || {})) if (re.test(k) && !skip.test(k) && isPrim(v)) return v;
  return null;
}

const textOf = (rec) => Object.entries(rec || {})
  .filter(([k, v]) => typeof v === 'string' && v.length > 3 && !/url|path|link|file|id$/i.test(k))
  .map(([, v]) => v).join(' · ');

const WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const numWord = (w) => (/^\d+$/.test(w) ? Number(w) : WORDS[String(w).toLowerCase()] || null);

/** "One (01) new share for every Five (05)" / "1 for 5" / "1:5" -> { x: 1, y: 5 } */
export function ratioFrom(text) {
  const t = str(text);
  let m = t.match(/(\w+)\s*\(\s*(\d+)\s*\)[^.]{0,60}?for\s+(?:every\s+)?(\w+)\s*\(\s*(\d+)\s*\)/i);
  if (m) return { x: Number(m[2]), y: Number(m[4]) };
  m = t.match(/\b(\w+)\s+(?:new\s+)?(?:ordinary\s+)?(?:voting\s+)?(?:shares?\s+)?for\s+(?:every\s+)?(\w+)\b/i);
  if (m && numWord(m[1]) && numWord(m[2])) return { x: numWord(m[1]), y: numWord(m[2]) };
  m = t.match(/\b(\d{1,3})\s*:\s*(\d{1,3})\b/);
  if (m) return { x: Number(m[1]), y: Number(m[2]) };
  return null;
}

const money = (t) => { const m = str(t).match(/(?:Rs\.?|LKR)\s*([\d,]+(?:\.\d+)?)/i); return m ? Number(m[1].replace(/,/g, '')) : null; };
const percents = (t) => [...str(t).matchAll(/(\d{1,2}(?:\.\d{1,2})?)\s*%/g)].map((m) => Number(m[1])).filter((v) => v > 0 && v < 40);

function dateVal(v) {
  if (!isPrim(v)) return null;
  const d = typeof v === 'number' ? new Date(v) : parseDate(String(v));
  return d && !Number.isNaN(+d) ? d : null;
}
/** Rs 5,000,000,000 -> "Rs 5 bn" */
export const bigRs = (v) => (v >= 1e9 ? `Rs ${+(v / 1e9).toFixed(2)} bn` : v >= 1e6 ? `Rs ${+(v / 1e6).toFixed(1)} mn` : `Rs ${fmt(v)}`);
const dayText = (d) => (d ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

function linkOf(rec) {
  const raw = str(pick(rec, /url|link|path|file/i));
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw && /\.pdf$/i.test(raw)) return `https://cdn.cse.lk/${raw.replace(/^\/+/, '')}`;
  return CSE_ANN;
}

function base(rec) {
  const symbol = str(pick(rec, /^(symbol|securitySymbol|stockSymbol)$/i)).toUpperCase();
  const company = str(pick(rec, /^(company|companyName|name|issuer)$/i));
  const announced = dateVal(pick(rec, /dateOfAnnouncement|announcementDate|createdDate|^date$/i));
  return { symbol, company, announced, link: linkOf(rec), text: textOf(rec), category: str(rec.category), fromAnnouncement: !!rec.fromAnnouncement };
}

/** Pure: one CSE rights record -> facts. */
export function rightsFacts(rec) {
  const b = base(rec);
  const ratioField = str(pick(rec, /ratio|proportion|basis|entitlement/i));
  const ratio = ratioFrom(ratioField) || ratioFrom(b.text);
  const priceField = pick(rec, /issuePrice|rightsPrice|rightPrice|subscriptionPrice|^price$|offerPrice/i);
  const price = Number(String(priceField ?? '').replace(/[^\d.]/g, '')) || money(b.text);
  return {
    ...b,
    ratio,
    price: price > 0 ? price : null,
    dates: [
      ['XR date', dateVal(pick(rec, /^xr|exRight|xrDate/i))],
      ['Record date', dateVal(pick(rec, /record|provisional/i))],
      ['Rights trading starts', dateVal(pick(rec, /trad.*(start|commenc)|commenc/i))],
      ['Last day to renounce', dateVal(pick(rec, /renunc/i))],
      ['Last day to accept & pay', dateVal(pick(rec, /accept|lastDate|closing|payment/i, /record/i))],
    ].filter(([, d]) => d),
  };
}

/** Pure: one CSE debenture record -> facts. */
export function debentureFacts(rec) {
  const b = base(rec);
  const rateField = pick(rec, /rate|coupon|interest/i, /effective|aer/i);
  const rates = [...new Set([...(Number(String(rateField ?? '').replace(/[^\d.]/g, '')) ? [Number(String(rateField).replace(/[^\d.]/g, ''))] : []), ...percents(b.text)])].filter((v) => v > 0 && v < 40);
  const amountField = pick(rec, /amount|issueSize|size|value|noOf|quantity/i, /par|face/i);
  const amt = Number(String(amountField ?? '').replace(/[^\d.]/g, ''));
  const tenureField = str(pick(rec, /tenure|term|period|years/i));
  const yrs = [...new Set([...b.text.matchAll(/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:\(\s*\d+\s*\))?\s*[- ]?\s*years?\b/gi)]
    .map((m) => numWord(m[1])).filter((v) => v > 0 && v <= 30))].sort((a, b) => a - b);
  const tenure = tenureField || (yrs.length ? `${yrs.join(' / ')} year${yrs.length === 1 && yrs[0] === 1 ? '' : 's'}` : '');
  const kind = str(pick(rec, /^(type|debentureType|instrumentType|debentureCategory)$/i, /announcement/i))
    || ['senior', 'subordinated', 'secured', 'unsecured', 'listed', 'rated', 'redeemable', 'fixed', 'floating']
      .filter((w) => new RegExp(`\\b${w}\\b`, 'i').test(b.text)).join(', ');
  return {
    ...b,
    rates,
    amount: amt >= 1e6 ? amt : (money(b.text) >= 1e6 ? money(b.text) : null),
    tenure: tenure.slice(0, 40),
    kind: kind.slice(0, 80),
    dates: [
      ['Opens', dateVal(pick(rec, /open/i))],
      ['Closes', dateVal(pick(rec, /clos/i))],
      ['Listing', dateVal(pick(rec, /listing|list/i))],
      ['Maturity', dateVal(pick(rec, /matur/i))],
    ].filter(([, d]) => d),
  };
}

const coKey = (x) => String(x.company || x.symbol || '').toUpperCase().replace(/\.N\d+$/, '').replace(/\bPLC\b|\bLIMITED\b|\bLTD\b/g, '').replace(/[^A-Z0-9]/g, '');
const score = (x) => (x.ratio ? 2 : 0) + (x.price ? 2 : 0) + (x.rates?.length ? 2 : 0) + (x.amount ? 1 : 0) + (x.tenure ? 1 : 0) + x.dates.length + (x.symbol ? 1 : 0);

/**
 * Pure: one card per company issue. Notices about the same company within 60 days
 * (the issue itself, "basis of allotment", the smd table row) are merged into one card,
 * keeping every fact found and listing the notices as steps. Newest first.
 */
export function tidy(list) {
  const groups = [];
  const sorted = [...list].filter((x) => x.symbol || x.company)
    .sort((a, b) => (b.announced?.getTime() || 0) - (a.announced?.getTime() || 0));
  for (const x of sorted) {
    const k = coKey(x);
    const t = x.announced?.getTime() || 0;
    const g = groups.find((y) => y.key === k && Math.abs((y.t || t) - t) < 60 * 86400000);
    if (g) g.items.push(x); else groups.push({ key: k, t, items: [x] });
  }
  return groups.slice(0, 40).map(({ items }) => {
    const best = [...items].sort((a, b) => score(b) - score(a))[0];
    const first = (f) => items.map(f).find((v) => v != null && v !== '' && !(Array.isArray(v) && !v.length));
    const dates = new Map();
    items.forEach((i) => i.dates.forEach(([l, d]) => { if (!dates.has(l)) dates.set(l, d); }));
    const steps = [...new Map(items.filter((i) => i.category).map((i) => [i.category.toUpperCase(), { label: i.category, at: i.announced, link: i.link }])).values()]
      .sort((a, b) => (a.at?.getTime() || 0) - (b.at?.getTime() || 0));
    const pdf = items.map((i) => i.link).find((l) => /\.pdf($|\?)/i.test(l));
    return {
      ...best,
      symbol: first((i) => i.symbol) || '',
      company: first((i) => i.company) || best.company,
      announced: items[0].announced,
      ratio: first((i) => i.ratio), price: first((i) => i.price),
      rates: first((i) => i.rates) || [], amount: first((i) => i.amount), tenure: first((i) => i.tenure), kind: first((i) => i.kind),
      dates: [...dates.entries()],
      link: pdf || best.link,
      steps: steps.length > 1 ? steps : [],
      raws: items.map((i) => i.raw).filter(Boolean),
      annIds: [...new Set(items.map((i) => str(i.raw && (i.raw.announcementId ?? i.raw.id))).filter((v) => /^\d{1,12}$/.test(v)))],
    };
  });
}

function aiNote(f) {
  if (f.fromPdf) return `<p class="ca-ai">✨ Read from the announcement by AI${f.summary ? `: ${esc(f.summary)}` : ''} <span class="t-muted">Check the original.</span></p>`;
  return '';
}

const SKIP_DETAIL = /^(id|.*Id|category|fromAnnouncement|symbol|company|companyName|name|url|link|path|filePath|file)$/i;
const human = (k) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());

function detailsHtml(f) {
  const seen = new Set();
  const rows = [];
  for (const rec of f.raws || []) {
    for (const [k, v] of Object.entries(rec)) {
      if (!isPrim(v) || SKIP_DETAIL.test(k) || String(v).length >= 400) continue;
      const key = `${k}=${v}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push([k, v]);
    }
  }
  if (!rows.length) return '';
  return `<details class="ca-more"><summary>All details</summary><dl>${rows.map(([k, v]) => `<dt>${esc(human(k))}</dt><dd>${esc(String(v))}</dd>`).join('')}</dl></details>`;
}

function stepsHtml(f) {
  if (!f.steps?.length) return '';
  return `<ol class="ca-steps">${f.steps.map((s) => `<li><span>${esc(s.label.replace(/\s*\(/, ' (').toLowerCase().replace(/^./, (c) => c.toUpperCase()))}</span><b>${esc(dayText(s.at))}</b></li>`).join('')}</ol>`;
}

/* ---------- view ---------- */
function held() {
  const m = new Map();
  for (const h of state.holdings) m.set(String(h.name || '').toUpperCase().split('.')[0], h);
  return m;
}

function rightsCard(f, raw, mine) {
  const h = f.symbol ? mine.get(f.symbol.split('.')[0]) : null;
  const newShares = h && f.ratio ? Math.floor((Number(h.balance) || 0) * f.ratio.x / f.ratio.y) : 0;
  const isNew = f.announced && Date.now() - f.announced < 7 * 86400000;
  return `<article class="ca-card${h ? ' mine' : ''}">
    <header><b>${esc(f.company || f.symbol)}</b>${f.symbol ? ` <span class="t-muted">${esc(f.symbol)}</span>` : ''}${isNew ? ' <span class="badge new">NEW</span>' : ''}${h ? ' <span class="badge port">YOUR SHARE</span>' : ''}</header>
    <div class="ca-facts">
      ${f.ratio ? `<span><small>Ratio</small><b>${f.ratio.x} new for every ${f.ratio.y}</b></span>` : ''}
      ${f.price ? `<span><small>Issue price</small><b>Rs ${fmt(f.price)}</b></span>` : ''}
      ${f.announced ? `<span><small>Announced</small><b>${esc(dayText(f.announced))}</b></span>` : ''}
    </div>
    ${f.dates.length ? `<ul class="ca-dates">${f.dates.map(([l, d]) => `<li><span>${esc(l)}</span><b>${esc(dayText(d))}</b></li>`).join('')}</ul>` : ''}
    ${h && f.ratio ? `<p class="ca-you">You hold ${fmtInt(Number(h.balance) || 0)} → entitled to about <b>${fmtInt(newShares)}</b> new shares${f.price ? ` · cost to take them all <b>Rs ${fmt(newShares * f.price)}</b>` : ''}.</p>` : ''}
    ${!f.ratio && !f.price ? `<p class="hint">${f.annIds.some((id) => reading.has(id)) ? '⏳ Reading the announcement…' : 'Ratio and price are in the announcement.'}</p>` : ''}
    ${aiNote(f)}
    <div class="row-inline wrap-gap">
      <a class="btn sm" href="${esc(f.link)}" target="_blank" rel="noopener">Open announcement ↗</a>
      ${f.ratio || f.price ? `<button class="btn sm ghost" type="button" data-ca-calc='${esc(JSON.stringify({ sym: f.symbol, x: f.ratio?.x || '', y: f.ratio?.y || '', price: f.price || '', held: h ? Number(h.balance) || 0 : '', mkt: h ? Number(h.tradedPrice) || '' : '' }))}'>🧮 Calculate</button>` : ''}
    </div>
    ${stepsHtml(f)}
    ${detailsHtml(f)}
  </article>`;
}

function debCard(f, raw) {
  const isNew = f.announced && Date.now() - f.announced < 7 * 86400000;
  return `<article class="ca-card">
    <header><b>${esc(f.company || f.symbol)}</b>${f.symbol ? ` <span class="t-muted">${esc(f.symbol)}</span>` : ''}${isNew ? ' <span class="badge new">NEW</span>' : ''}</header>
    <div class="ca-facts">
      ${f.rates.length ? `<span><small>Interest rate${f.rates.length > 1 ? 's' : ''}</small><b>${f.rates.map((r) => `${r}%`).join(' · ')}</b></span>` : ''}
      ${f.tenure ? `<span><small>Tenure</small><b>${esc(f.tenure)}</b></span>` : ''}
      ${f.amount ? `<span><small>Issue size</small><b>${esc(bigRs(f.amount))}</b></span>` : ''}
      ${f.announced ? `<span><small>Announced</small><b>${esc(dayText(f.announced))}</b></span>` : ''}
    </div>
    ${f.kind ? `<p class="hint" style="margin:0">${esc(f.kind)}</p>` : ''}
    ${f.dates.length ? `<ul class="ca-dates">${f.dates.map(([l, d]) => `<li><span>${esc(l)}</span><b>${esc(dayText(d))}</b></li>`).join('')}</ul>` : ''}
    ${f.interest?.length ? `<table class="ca-rates"><thead><tr><th>Type</th><th>Years</th><th>Rate</th><th>Paid</th><th>AER</th></tr></thead><tbody>${f.interest.map((i) => `<tr><td>${esc(i.type || '—')}${i.fixed === false ? ' <small>floating</small>' : ''}</td><td>${i.tenure ?? '—'}</td><td><b>${i.rate}%</b></td><td>${esc(i.freq || '—')}</td><td>${i.aer ? `${i.aer}%` : '—'}</td></tr>`).join('')}</tbody></table>` : ''}
    ${f.rating ? `<p class="hint" style="margin:0">Rating: <b>${esc(f.rating)}</b></p>` : ''}
    ${!f.rates.length ? `<p class="hint">${f.annIds.some((id) => reading.has(id)) ? '⏳ Reading the announcement…' : 'Rates are in the announcement / prospectus.'}</p>` : ''}
    ${aiNote(f)}
    <div class="row-inline wrap-gap">
      <a class="btn sm" href="${esc(f.link)}" target="_blank" rel="noopener">Open announcement ↗</a>
      ${f.rates.length ? `<button class="btn sm ghost" type="button" data-deb-calc='${esc(JSON.stringify({ rate: f.rates[0] }))}'>🧮 Interest calculator</button>` : ''}
    </div>
    ${stepsHtml(f)}
    ${detailsHtml(f)}
  </article>`;
}

function render(fetchMore = true) {
  const el = $('#caList');
  if (!el) return;
  document.querySelectorAll('[data-catab]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.catab === tab)));
  if (loading && !data) { el.innerHTML = '<div class="empty">Loading rights issues and debentures from CSE…</div>'; return; }
  if (!data) { el.innerHTML = `<div class="empty">${esc(failed || 'Tap Refresh to load rights issues and debentures.')}</div>`; return; }
  const mine = held();
  const raw = tab === 'rights' ? data.rights : data.debentures;
  const items = tidy(raw.map((r) => ({ ...(tab === 'rights' ? rightsFacts(r) : debentureFacts(r)), raw: r }))).map(withDetails);
  window.__caDebug = items; // handy when checking CSE field names
  if (!items.length) {
    el.innerHTML = `<div class="empty">No ${tab === 'rights' ? 'rights issues' : 'debenture issues'} listed by CSE right now.</div>`;
    return;
  }
  // Your shares first for rights.
  if (tab === 'rights') items.sort((a, b) => Number(!!mine.get((b.symbol || '').split('.')[0])) - Number(!!mine.get((a.symbol || '').split('.')[0])));
  el.innerHTML = `<div class="ca-grid">${items.map((f) => (tab === 'rights' ? rightsCard(f, null, mine) : debCard(f, null))).join('')}</div>`;
  if (fetchMore) readMissing(items);
}

export async function loadCorporate(force = false) {
  if (loading || (data && !force)) { render(); return; }
  loading = true;
  failed = '';
  render();
  try {
    const d = await cse('corporateActions');
    data = { rights: Array.isArray(d.rights) ? d.rights : [], debentures: Array.isArray(d.debentures) ? d.debentures : [] };
  } catch (err) {
    failed = 'Could not load from CSE right now. Try Refresh in a minute.';
  }
  loading = false;
  render();
}

function fillInsights(values, anchor) {
  location.hash = '#insights';
  setTimeout(() => {
    for (const [id, v] of Object.entries(values)) {
      const inp = document.getElementById(id);
      if (inp && v !== '' && v != null) { inp.value = v; inp.dispatchEvent(new Event('input', { bubbles: true })); }
    }
    document.getElementById(anchor)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, 600);
}

export function initCorporate() {
  const panel = $('#caPanel');
  if (!panel) return;
  panel.addEventListener('click', (e) => {
    const t = e.target.closest('[data-catab]');
    if (t) { tab = t.dataset.catab; render(); return; }
    if (e.target.closest('#caRefresh')) { loadCorporate(true); return; }
    const rc = e.target.closest('[data-ca-calc]');
    if (rc) {
      const v = JSON.parse(rc.dataset.caCalc);
      const live = state.priceMap?.[v.sym]?.price || state.priceMap?.[`${v.sym}.N0000`]?.price || v.mkt || '';
      fillInsights({ riPrice: live, riSub: v.price, riHeld: v.held, riB: v.x, riA: v.y }, 'insRights');
      return;
    }
    const dc = e.target.closest('[data-deb-calc]');
    if (dc) fillInsights({ dbRate: JSON.parse(dc.dataset.debCalc).rate }, 'insDeb');
  });
  // Load when the panel is first scrolled into view (saves a CSE call for people who never look).
  const io = new IntersectionObserver((ents) => {
    if (ents.some((x) => x.isIntersecting)) { io.disconnect(); loadCorporate(); }
  });
  io.observe(panel);
}
