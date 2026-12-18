/**
 * Daily e-mail summary: market wrap + the subscriber's own portfolio.
 *
 *   GET  /api/digest?action=run            Vercel Cron (Mon–Fri after close). Needs
 *                                          `Authorization: Bearer <CRON_SECRET>`.
 *   POST /api/digest?action=test           Signed-in user: send yourself one now.
 *   GET|POST /api/digest?action=unsubscribe&u=<id>&t=<token>   one-click opt-out.
 *
 * Who gets it: every account, unless they turned Settings → "Daily email summary"
 * off or used the unsubscribe link. Opt-outs live in the `digest:off` set (kept in
 * step by PUT /api/data) and in settings.digestOptOut.
 *
 * Sending: Brevo transactional API (free plan: 300 e-mails/day).
 * Env: BREVO_API_KEY, DIGEST_FROM_EMAIL (a sender verified in Brevo), CRON_SECRET,
 *      optional DIGEST_SITE_URL (default https://cse-portfolio-new.vercel.app).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getDb } from './db.js';
import { csePost, fetchSmd } from './cse.js';
import { loadCrossings, saveDay, dayContext } from './market.js';
import { ApiFail, allUserIds, isAdmin, loadUserById, premiumInfo, requireUser, runPrivate } from './auth.js';
import { DIGEST_ADMIN_OFF, DIGEST_OFF } from './userdata.js';
import { fetchWithTimeout, privateJson } from './http.js';
import { parseDate } from './dates.js';
import { buildMonthly, previousMonth, renderMonthly } from './monthly.js';
import { saveTicks, savePortfolioValues } from './history.js';
import { sendExpiryReminders } from './premium.js';
import { addSubscription, cleanSubscription, deviceCount, newVapidKeys, publicKey, pushReady, pushToUser, pushUsers, removeSubscription } from './push.js';
import { reportUrl, summariseReport } from './reports.js';
import { currentUser } from './auth.js';

const SITE = () => (process.env.DIGEST_SITE_URL || 'https://cse-portfolio-new.vercel.app').replace(/\/+$/, '');
const RUN_BUDGET_MS = 50_000;   // function limit is 60 s
const CONCURRENCY = 4;
const DEFAULT_RATE = 1.12;
const DAY = 86_400_000;

/* ------------------------------------------------------------------ helpers */

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const baseSym = (s) => String(s || '').split('.')[0].toUpperCase().trim();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = (v) => `Rs ${n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num = (v) => n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const compact = (v) => (n(v) >= 1e9 ? `Rs ${(n(v) / 1e9).toFixed(2)} bn` : n(v) >= 1e6 ? `Rs ${(n(v) / 1e6).toFixed(1)} mn` : money(v));
const pct = (v) => `${n(v) >= 0 ? '+' : '−'}${Math.abs(n(v)).toFixed(2)}%`;
const signed = (v) => `${n(v) >= 0 ? '+' : '−'}${money(Math.abs(n(v)))}`;
const GREEN = '#0E9F6E', RED = '#D93F3F', GOLD = '#B8901F', MUTED = '#6B7280', INK = '#111827';
const tone = (v) => (n(v) >= 0 ? GREEN : RED);

/** Sri Lanka calendar day, e.g. "2026-11-05". */
export const slDay = (t = Date.now()) => new Date(t + 5.5 * 3600_000).toISOString().slice(0, 10);
const slLabel = (t = Date.now()) => new Date(t + 5.5 * 3600_000)
  .toLocaleDateString('en-GB', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' });

function secret() {
  const s = process.env.CRON_SECRET;
  if (!s) throw new ApiFail(503, 'not_configured', 'Daily e-mail is not set up yet (CRON_SECRET missing).');
  return s;
}
export const unsubToken = (userId) => createHmac('sha256', secret()).update(`unsub:${userId}`).digest('base64url').slice(0, 32);
const unsubUrl = (userId) => `${SITE()}/api/digest?action=unsubscribe&u=${encodeURIComponent(userId)}&t=${unsubToken(userId)}`;

function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/* ------------------------------------------------------------ market data */

const firstArray = (o) => (Array.isArray(o) ? o : Object.values(o || {}).find(Array.isArray) || []);

/** Everything the e-mails need, fetched once per run. */
export async function loadMarket() {
  const jobs = {
    trade: csePost('tradeSummary'),
    aspi: csePost('aspiData'),
    snp: csePost('snpData'),
    summary: csePost('marketSummery'),
    daily: csePost('dailyMarketSummery'),
    fin: csePost('getFinancialAnnouncement'),
    approved: csePost('approvedAnnouncement'),
    divs: fetchSmd(),
  };
  const keys = Object.keys(jobs);
  const settled = await Promise.allSettled(Object.values(jobs));
  const r = {};
  settled.forEach((s, i) => {
    const v = s.status === 'fulfilled' ? s.value : null;
    r[keys[i]] = typeof v === 'string' ? JSON.parse(v) : v;
  });
  return buildMarket(r);
}

/**
 * Pure: dailyMarketSummery (one record or a history list) -> today's record, or null.
 * Only used when its trade date is the same Sri Lanka day as `now`, so a stale
 * previous-day summary is never shown as today's.
 */
export function pickDaily(raw, now = Date.now()) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? (firstArray(raw).length ? firstArray(raw) : [raw]) : [];
  const when = (d) => { const t = typeof d.tradeDate === 'number' ? d.tradeDate : Date.parse(d.tradeDate); return Number.isFinite(t) ? t : 0; };
  const rec = list.filter((d) => d && typeof d === 'object').sort((a, b) => when(b) - when(a))[0];
  if (!rec || !when(rec) || slDay(when(rec)) !== slDay(now)) return null;
  return rec;
}

/** Pure: raw CSE responses -> normalised market object (tested). */
export function buildMarket(r, now = Date.now()) {
  const list = firstArray(r.trade?.reqTradeSummery ?? r.trade)
    .map((t) => ({
      symbol: String(t.symbol || '').toUpperCase(),
      name: t.name || '',
      price: n(t.price ?? t.lastTradedPrice),
      change: n(t.change),
      pct: n(t.percentageChange ?? t.changePercentage),
      turnover: n(t.turnover),
      volume: n(t.sharevolume ?? t.shareVolume ?? t.volume ?? t.quantity),
      trades: n(t.tradevolume ?? t.tradeVolume ?? t.trades),
    }))
    .filter((t) => t.symbol && t.price > 0);
  const prices = Object.fromEntries(list.map((t) => [t.symbol, t]));
  const traded = list.filter((t) => t.turnover > 0);
  const byPct = [...traded].sort((a, b) => b.pct - a.pct);
  const idx = (d) => (d && n(d.value) > 0 ? { value: n(d.value), change: n(d.change), pct: n(d.percentage) } : null);
  const s = r.summary || {};
  const news = [
    ...firstArray(r.fin?.reqFinancialAnnouncemnets ?? r.fin).map((a) => ({
      symbol: String(a.symbol || '').toUpperCase(),
      title: a.fileText || a.name || 'Financial announcement',
      at: parseDate(a.uploadedDate || a.manualDate)?.getTime() || 0,
      link: a.path ? `https://cdn.cse.lk/${String(a.path).replace(/^\/+/, '')}` : 'https://www.cse.lk/',
    })),
    ...firstArray(r.approved?.approvedAnnouncements ?? r.approved).map((a) => ({
      symbol: String(a.symbol || '').toUpperCase(),
      title: [a.company, a.type, a.announcementCategory].filter(Boolean).join(' · ') || 'CSE announcement',
      at: parseDate(a.dateOfAnnouncement || a.createdDate)?.getTime() || 0,
      link: 'https://www.cse.lk/pages/announcements/announcements.component.html',
    })),
  ].filter((a) => a.symbol);
  const dividends = firstArray(r.divs).map((d) => ({
    symbol: String(d.symbol || '').toUpperCase(),
    dps: n(d.votingDivPerShare),
    xd: parseDate(d.xd),
    payment: d.payment || '',
  })).filter((d) => d.symbol && d.xd);
  return {
    prices,
    aspi: idx(r.aspi),
    snp: idx(r.snp),
    turnover: s.tradeVolume != null ? n(s.tradeVolume) : null,
    trades: s.trades != null ? n(s.trades) : null,
    gainers: byPct.filter((t) => t.pct > 0).slice(0, 5),
    losers: byPct.filter((t) => t.pct < 0).reverse().slice(0, 5),
    advancing: traded.filter((t) => t.pct > 0).length,
    declining: traded.filter((t) => t.pct < 0).length,
    news,
    dividends,
    ...dailyExtras(pickDaily(r.daily, now)),
  };
}

/** Foreign buying/selling and market valuation from today's daily summary (if any). */
function dailyExtras(d) {
  if (!d) return { foreign: null, valuation: null };
  const buy = n(d.equityForeignPurchase), sell = n(d.equityForeignSales);
  const per = n(d.per), pbv = n(d.pbv), dy = n(d.dy);
  return {
    foreign: buy > 0 || sell > 0 ? { buy, sell, net: buy - sell } : null,
    valuation: per > 0 || pbv > 0 || dy > 0 ? { per: per || null, pbv: pbv || null, dy: dy || null } : null,
  };
}

/* ---------------------------------------------------------- per-user part */

/** Every share the user holds (all portfolios) or watches, as base symbols. */
function userSymbols(data) {
  const set = new Set();
  const add = (list) => (Array.isArray(list) ? list : []).forEach((h) => { if (n(h.balance) > 0) set.add(baseSym(h.name)); });
  add(data?.holdings);
  (Array.isArray(data?.portfolios) ? data.portfolios : []).forEach((p) => add(p?.data?.holdings));
  (Array.isArray(data?.watchlist) ? data.watchlist : []).forEach((w) => set.add(baseSym(w?.symbol || w)));
  return set;
}

/** Pure: next debenture interest date on/after `today` (every 12/freq months from start, up to maturity). */
export function nextInterestDate(start, freq, maturity, today) {
  const [y, m, d] = String(start).split('-').map(Number);
  if (!y || !m || !d) return null;
  for (let k = 1; k <= freq * 40; k++) {
    const t = new Date(Date.UTC(y, m - 1 + (12 / freq) * k, 1));
    const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
    t.setUTCDate(Math.min(d, last));
    const iso = t.toISOString().slice(0, 10);
    if (maturity && iso > maturity) return null;
    if (iso >= today) return iso;
  }
  return null;
}

/** Pure: Premium e-mail extras — crossings and director dealings in the user's shares, assets maturing soon (tested). */
export function premiumExtras(data, market, now = Date.now()) {
  const syms = userSymbols(data);
  const cross = (market.cross?.items || []).filter((x) => syms.has(baseSym(x.symbol))).slice(0, 10).map((x) => ({ ...x, day: market.cross.day }));
  const dealings = (market.dealings || []).filter((d) => syms.has(baseSym(d.symbol))).slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  const soon = new Date(now + 7 * 86400000).toISOString().slice(0, 10);
  const maturities = (Array.isArray(data?.assets) ? data.assets : [])
    .filter((a) => a && a.maturity && a.maturity >= today && a.maturity <= soon)
    .map((a) => ({ name: String(a.name || a.type || 'Investment').slice(0, 60), type: a.type, maturity: a.maturity, amount: n(a.amount) }));
  // Debenture interest payments in the same 7 days.
  for (const a of Array.isArray(data?.assets) ? data.assets : []) {
    if (a?.type !== 'Debenture' || ![1, 2, 4, 12].includes(Number(a.freq)) || !a.start || !(n(a.rate) > 0)) continue;
    const d = nextInterestDate(a.start, Number(a.freq), a.maturity, today);
    if (d && d <= soon) maturities.push({ name: `${String(a.name || 'Debenture').slice(0, 50)} · interest`, type: 'Debenture interest', maturity: d, amount: (n(a.amount) * n(a.rate)) / 100 / Number(a.freq) });
  }
  maturities.sort((a, b) => a.maturity.localeCompare(b.maturity));
  return { cross, dealings, maturities };
}

/** Latest stored crossings (today, or up to 4 days back when today's report is not in yet). */
async function latestCrossings(db, day) {
  const d = new Date(`${day}T00:00:00Z`);
  for (let i = 0; i < 5; i++) {
    const k = new Date(d.getTime() - i * 86400000).toISOString().slice(0, 10);
    const c = await loadCrossings(db, k).catch(() => null);
    if (c?.items?.length) return { day: k, items: c.items };
  }
  return null;
}

/** CSE "dealings by directors" announcements from the last 3 days. */
async function directorDealings(now = Date.now()) {
  try {
    const d = JSON.parse(await csePost('approvedAnnouncement'));
    return (d?.approvedAnnouncements || []).filter((a) => /dealing/i.test(`${a.announcementCategory} ${a.type}`))
      .map((a) => ({ symbol: String(a.symbol || '').toUpperCase(), company: String(a.company || '').slice(0, 80), date: parseDate(a.dateOfAnnouncement || a.createdDate) }))
      .filter((a) => a.symbol && a.date && now - a.date.getTime() < 3 * 86400000)
      .map((a) => ({ ...a, date: a.date.toISOString().slice(0, 10) }));
  } catch { return []; }
}

/** Pure: user price alerts + price map -> alerts reached at today's price (tested). */
export function priceAlertHits(alerts, prices) {
  const bySym = {};
  for (const [k, v] of Object.entries(prices || {})) { bySym[k] = v; bySym[baseSym(k)] ||= v; }
  return (Array.isArray(alerts) ? alerts : []).filter((a) => a && a.on !== false && n(a.price) > 0).map((a) => {
    const sym = String(a.symbol || '').toUpperCase().trim();
    const live = bySym[sym] || bySym[baseSym(sym)];
    if (!live?.price) return null;
    const hit = a.op === 'below' ? live.price <= n(a.price) : live.price >= n(a.price);
    return hit ? { base: baseSym(sym), op: a.op === 'below' ? 'below' : 'above', level: n(a.price), price: live.price, note: String(a.note || '').slice(0, 80) } : null;
  }).filter(Boolean).slice(0, 20);
}

/** Pure: stored portfolio + market -> what this user's e-mail shows (tested). */
export function buildPortfolio(data, market, now = Date.now(), { premium = false } = {}) {
  const rate = Number.isFinite(Number(data?.commissionRate)) ? Number(data.commissionRate) : DEFAULT_RATE;
  const holdings = (Array.isArray(data?.holdings) ? data.holdings : []).filter((h) => n(h.balance) > 0);
  const rows = holdings.map((h) => {
    const sym = String(h.name || '').toUpperCase().trim();
    const live = market.prices[sym];
    const price = live?.price || n(h.tradedPrice);
    const qty = n(h.balance);
    const cost = n(h.totalCost) || qty * n(h.avgPrice);
    const mv = qty * price;
    const net = mv * (1 - rate / 100);
    const gl = net - cost;
    const bes = n(h.besPrice) || (n(h.avgPrice) > 0 ? Math.ceil((n(h.avgPrice) / (1 - rate / 100)) * 100) / 100 : 0);
    const status = bes > 0 && price >= bes ? 'SELL' : bes > 0 && price >= bes * 0.99 ? 'NEAR' : '';
    return { sym, base: baseSym(sym), qty, price, mv, cost, gl, glPct: cost ? (gl / cost) * 100 : 0,
      dayChg: live ? qty * live.change : 0, dayPct: live ? live.pct : 0, hasLive: !!live, status };
  }).filter((r) => r.price > 0);

  const t = rows.reduce((a, r) => ({ mv: a.mv + r.mv, cost: a.cost + r.cost, gl: a.gl + r.gl, day: a.day + r.dayChg }), { mv: 0, cost: 0, gl: 0, day: 0 });
  const prevMv = t.mv - t.day;
  const live = rows.filter((r) => r.hasLive);
  const sorted = [...live].sort((a, b) => b.dayPct - a.dayPct);

  const mine = new Set(rows.map((r) => r.base));
  const today = new Date(slDay(now) + 'T00:00:00');
  const xd = market.dividends
    .filter((d) => mine.has(baseSym(d.symbol)))
    .map((d) => {
      const day = new Date(d.xd.getFullYear(), d.xd.getMonth(), d.xd.getDate());
      const days = Math.round((day - today) / DAY);
      const qty = rows.find((r) => r.base === baseSym(d.symbol))?.qty || 0;
      return { base: baseSym(d.symbol), days, date: day, dps: d.dps, expected: d.dps * qty };
    })
    .filter((d) => d.days >= 0 && d.days <= 7)
    .sort((a, b) => a.days - b.days);

  const news = market.news
    .filter((a) => mine.has(baseSym(a.symbol)) && a.at && now - a.at < 36 * 3600_000)
    .sort((a, b) => b.at - a.at)
    .slice(0, 8);

  const watch = (Array.isArray(data?.watchlist) ? data.watchlist : [])
    .map((s) => market.prices[String(s).toUpperCase()])
    .filter(Boolean)
    .slice(0, 10);

  // Premium: the user's own price alerts, checked against today's closing prices.
  const alerts = premium ? priceAlertHits(data?.priceAlerts, market.prices) : [];
  const extra = premium ? premiumExtras(data, market, now) : { cross: [], dealings: [], maturities: [] };

  return {
    alerts,
    ...extra,
    week: weekChange(data?.valueSnaps, t, now),
    rows: [...rows].sort((a, b) => b.mv - a.mv),
    total: { ...t, glPct: t.cost ? (t.gl / t.cost) * 100 : 0, dayPct: prevMv > 0 ? (t.day / prevMv) * 100 : 0 },
    best: sorted[0] || null,
    worst: sorted.length > 1 ? sorted[sorted.length - 1] : null,
    signals: rows.filter((r) => r.status),
    xd,
    news,
    watch,
  };
}

/**
 * Pure: profit change over the last week from the app's daily value snapshots
 * ({ day, mv, cost }). Buying or selling does not count as profit. Null without a snapshot 5–9 days old.
 */
export function weekChange(snaps, total, now = Date.now()) {
  if (!Array.isArray(snaps) || !(total?.mv > 0)) return null;
  const today = slDay(now);
  const old = snaps
    .filter((x) => x && x.day && n(x.mv) > 0)
    .map((x) => ({ ...x, age: Math.round((Date.parse(today) - Date.parse(x.day)) / DAY) }))
    .filter((x) => x.age >= 5 && x.age <= 9)
    .sort((a, b) => Math.abs(a.age - 7) - Math.abs(b.age - 7))[0];
  if (!old) return null;
  const change = (total.mv - total.cost) - (n(old.mv) - n(old.cost));
  return { change, pct: n(old.mv) > 0 ? (change / n(old.mv)) * 100 : 0, from: old.day };
}

/* ---------------------------------------------------------------- e-mail */

const h2 = (t) => `<tr><td style="padding:22px 24px 8px;font:700 13px/1.4 Arial,sans-serif;letter-spacing:.06em;color:${GOLD};text-transform:uppercase">${t}</td></tr>`;
const block = (inner) => `<tr><td style="padding:0 24px">${inner}</td></tr>`;
const table = (rows) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font:14px/1.45 Arial,sans-serif;color:${INK}">${rows}</table>`;
const tr = (cells) => `<tr>${cells.map((c, i) => `<td style="padding:7px 0;border-bottom:1px solid #EEF0F3;${i ? 'text-align:right;' : ''}">${c}</td>`).join('')}</tr>`;
const big = (label, value, color) => `<td style="padding:10px 12px;background:#F7F8FA;border-radius:10px;width:50%;vertical-align:top">
  <div style="font:12px/1.3 Arial,sans-serif;color:${MUTED}">${label}</div>
  <div style="font:700 20px/1.3 Arial,sans-serif;color:${color}">${value}</div></td>`;

/** Pure: builds { subject, html, text } (tested). */
export function renderEmail({ name, market, port, unsub, now = Date.now(), wa = '' }) {
  const site = SITE();
  const hasPort = port.rows.length > 0;
  const aspiTxt = market.aspi ? `ASPI ${pct(market.aspi.pct)}` : 'Market wrap';
  const subject = `CSE ${slLabel(now).split(' ').slice(1, 3).join(' ')}: ${aspiTxt}${hasPort ? ` · Your portfolio ${pct(port.total.dayPct)}` : ''}`;

  const parts = [];
  const text = [];
  parts.push(`<tr><td style="padding:24px 24px 6px;background:#0B0F14;border-radius:14px 14px 0 0">
    <div style="font:700 22px/1.2 Georgia,serif;color:#D4AF37">SL Market Watch</div>
    <div style="font:13px/1.5 Arial,sans-serif;color:#A3ADBF;padding-bottom:16px">Daily summary · ${esc(slLabel(now))}</div></td></tr>`);
  parts.push(`<tr><td style="padding:18px 24px 0;font:15px/1.5 Arial,sans-serif;color:${INK}">Hi ${esc(name || 'there')}, here is how the market and your shares did today.</td></tr>`);
  text.push(`SL Market Watch · Daily summary · ${slLabel(now)}`, '');

  if (hasPort) {
    const t = port.total;
    parts.push(h2('Your portfolio'));
    parts.push(block(`<table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="border-collapse:separate"><tr>
      ${big('Value', money(t.mv), INK)}${big('Today', `${signed(t.day)} (${pct(t.dayPct)})`, tone(t.day))}</tr><tr>
      ${big('Total P/L (after selling costs)', `${signed(t.gl)} (${pct(t.glPct)})`, tone(t.gl))}${big('Shares', String(port.rows.length), INK)}</tr></table>`));
    const bw = [port.best && `Best today: <b>${esc(port.best.base)}</b> <span style="color:${tone(port.best.dayPct)}">${pct(port.best.dayPct)}</span>`,
      port.worst && `Weakest: <b>${esc(port.worst.base)}</b> <span style="color:${tone(port.worst.dayPct)}">${pct(port.worst.dayPct)}</span>`].filter(Boolean);
    if (bw.length) parts.push(`<tr><td style="padding:8px 24px 0;font:14px/1.5 Arial,sans-serif;color:${INK}">${bw.join(' &nbsp;·&nbsp; ')}</td></tr>`);
    if (port.week) {
      parts.push(`<tr><td style="padding:8px 24px 0;font:14px/1.5 Arial,sans-serif;color:${INK}">This week: <b style="color:${tone(port.week.change)}">${signed(port.week.change)} (${pct(port.week.pct)})</b></td></tr>`);
      text.push(`This week: ${signed(port.week.change)} (${pct(port.week.pct)})`);
    }
    parts.push(block(table(tr(['<b>Share</b>', '<b>Price</b>', '<b>Today</b>', '<b>P/L</b>']) +
      port.rows.slice(0, 15).map((r) => tr([
        `<b>${esc(r.base)}</b>${r.status ? ` <span style="font:700 10px Arial;color:#fff;background:${r.status === 'SELL' ? GREEN : GOLD};border-radius:4px;padding:1px 5px">${r.status}</span>` : ''}`,
        num(r.price),
        `<span style="color:${tone(r.dayPct)}">${pct(r.dayPct)}</span>`,
        `<span style="color:${tone(r.gl)}">${pct(r.glPct)}</span>`,
      ])).join(''))));
    text.push(`YOUR PORTFOLIO: value ${money(t.mv)}, today ${signed(t.day)} (${pct(t.dayPct)}), total P/L ${signed(t.gl)} (${pct(t.glPct)})`);
    port.rows.slice(0, 15).forEach((r) => text.push(`  ${r.base}  ${num(r.price)}  today ${pct(r.dayPct)}  P/L ${pct(r.glPct)}${r.status ? '  ' + r.status : ''}`));
    text.push('');
  } else {
    parts.push(`<tr><td style="padding:12px 24px 0;font:14px/1.5 Arial,sans-serif;color:${MUTED}">Add your shares in the app to see your own portfolio here.</td></tr>`);
  }

  if (port.xd.length) {
    parts.push(h2('Coming XD dates (next 7 days)'));
    parts.push(block(table(port.xd.map((d) => tr([
      `<b>${esc(d.base)}</b>`,
      d.days === 0 ? 'Today' : d.days === 1 ? 'Tomorrow' : d.date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }),
      d.dps ? `Rs ${num(d.dps)}/share` : '',
      d.expected ? `≈ ${money(d.expected)}` : '',
    ])).join(''))));
    parts.push(`<tr><td style="padding:6px 24px 0;font:12px/1.5 Arial,sans-serif;color:${MUTED}">To get the dividend you must hold the shares before the XD date.</td></tr>`);
    text.push('COMING XD DATES:', ...port.xd.map((d) => `  ${d.base}  in ${d.days} day(s)  DPS ${num(d.dps)}`), '');
  }

  if (port.news.length) {
    parts.push(h2('News for your shares'));
    parts.push(block(table(port.news.map((a) => `<tr><td style="padding:7px 0;border-bottom:1px solid #EEF0F3"><b>${esc(baseSym(a.symbol))}</b> · <a href="${esc(a.link)}" style="color:#1D4ED8;text-decoration:none">${esc(a.title)}</a>${a.ai ? `<div style="margin-top:4px;padding:8px 10px;background:#FBF6E6;border-radius:8px;font:13px/1.5 Arial,sans-serif;color:${INK}"><b style="color:${GOLD}">AI summary:</b> ${esc(a.ai)}</div>` : ''}</td></tr>`).join(''))));
    text.push('NEWS FOR YOUR SHARES:', ...port.news.flatMap((a) => [`  ${baseSym(a.symbol)}: ${a.title}`, ...(a.ai ? [`    AI summary: ${a.ai}`] : [])]), '');
  }

  parts.push(h2('Market today'));
  const idx = [market.aspi && ['ASPI', market.aspi], market.snp && ['S&amp;P SL20', market.snp]].filter(Boolean);
  if (idx.length) {
    parts.push(block(table(idx.map(([k, v]) => tr([`<b>${k}</b>`, num(v.value), `<span style="color:${tone(v.change)}">${v.change >= 0 ? '+' : '−'}${num(Math.abs(v.change))} (${pct(v.pct)})</span>`])).join(''))));
  }
  const stats = [market.turnover != null && `Turnover ${compact(market.turnover)}`, market.trades != null && `${market.trades.toLocaleString('en-US')} trades`,
    (market.advancing || market.declining) && `${market.advancing} up · ${market.declining} down`].filter(Boolean);
  if (stats.length) parts.push(`<tr><td style="padding:8px 24px 0;font:13px/1.5 Arial,sans-serif;color:${MUTED}">${stats.join(' &nbsp;·&nbsp; ')}</td></tr>`);
  const movers = (title, list) => `<td style="width:50%;vertical-align:top;padding:0 6px">
    <div style="font:700 13px Arial,sans-serif;padding:8px 0 4px">${title}</div>
    ${list.map((t) => `<div style="font:13px/1.7 Arial,sans-serif"><b>${esc(baseSym(t.symbol))}</b> ${num(t.price)} <span style="color:${tone(t.pct)}">${pct(t.pct)}</span></div>`).join('') || `<div style="font:13px Arial;color:${MUTED}">—</div>`}</td>`;
  parts.push(block(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${movers('Top gainers', market.gainers)}${movers('Top losers', market.losers)}</tr></table>`));
  if (market.aspi) text.push(`MARKET: ASPI ${num(market.aspi.value)} (${pct(market.aspi.pct)})${market.snp ? `, S&P SL20 ${num(market.snp.value)} (${pct(market.snp.pct)})` : ''}`);
  text.push(`Top gainers: ${market.gainers.map((t) => `${baseSym(t.symbol)} ${pct(t.pct)}`).join(', ') || '—'}`);
  text.push(`Top losers: ${market.losers.map((t) => `${baseSym(t.symbol)} ${pct(t.pct)}`).join(', ') || '—'}`, '');

  if (port.maturities?.length) {
    parts.push(h2('Maturing or paying interest in the next 7 days'));
    parts.push(block(table(port.maturities.map((a) => tr([`<b>${esc(a.name)}</b> <span style="color:${MUTED}">${esc(a.type || '')}</span>`, esc(a.maturity), `Rs ${num(a.amount)}`])).join(''))));
    text.push('MATURING SOON:', ...port.maturities.map((a) => `  ${a.name} on ${a.maturity} (Rs ${num(a.amount)})`), '');
  }
  if (port.cross?.length) {
    parts.push(h2(`Crossings in your shares (${esc(port.cross[0].day)})`));
    parts.push(block(table(port.cross.map((x) => tr([`<b>${esc(baseSym(x.symbol))}</b>`, `${n(x.qty).toLocaleString('en-US')} sh @ ${num(x.price)}`, `<b>${compact(x.value)}</b>`])).join(''))));
    text.push('CROSSINGS IN YOUR SHARES:', ...port.cross.map((x) => `  ${baseSym(x.symbol)} ${n(x.qty)} sh @ ${num(x.price)} = ${compact(x.value)}`), '');
  }
  if (port.dealings?.length) {
    parts.push(h2('Director dealings in your shares'));
    parts.push(block(table(port.dealings.map((d) => tr([`<b>${esc(baseSym(d.symbol))}</b> <span style="color:${MUTED}">${esc(d.company)}</span>`, esc(d.date)])).join(''))));
    parts.push(`<tr><td style="padding:6px 24px 0;font:12px/1.5 Arial,sans-serif;color:${MUTED}">Details are in the announcement on cse.lk.</td></tr>`);
    text.push('DIRECTOR DEALINGS IN YOUR SHARES:', ...port.dealings.map((d) => `  ${baseSym(d.symbol)} (${d.date})`), '');
  }
  if (port.alerts?.length) {
    parts.push(h2('Your price alerts reached today'));
    parts.push(block(table(port.alerts.map((a) => tr([`<b>${esc(a.base)}</b>${a.note ? ` <span style="color:${MUTED}">${esc(a.note)}</span>` : ''}`,
      `${a.op === 'below' ? '≤' : '≥'} ${num(a.level)}`, `close <b>${num(a.price)}</b>`])).join(''))));
    text.push('PRICE ALERTS REACHED:', ...port.alerts.map((a) => `${a.base} ${a.op === 'below' ? '<=' : '>='} ${num(a.level)} (close ${num(a.price)})`), '');
  }
  if (port.watch.length) {
    parts.push(h2('Your watchlist'));
    parts.push(block(table(port.watch.map((t) => tr([`<b>${esc(baseSym(t.symbol))}</b>`, num(t.price), `<span style="color:${tone(t.pct)}">${pct(t.pct)}</span>`])).join(''))));
  }

  parts.push(`<tr><td style="padding:26px 24px 8px" align="center">
    <a href="${site}/" style="display:inline-block;background:#D4AF37;color:#0B0F14;font:700 15px Arial,sans-serif;text-decoration:none;padding:12px 26px;border-radius:999px">Open SL Market Watch</a></td></tr>`);
  if (wa) {
    parts.push(`<tr><td style="padding:22px 24px 0"><div style="font:700 13px Arial,sans-serif;color:${GOLD};padding-bottom:6px">FOR YOUR WHATSAPP CHANNEL (only you see this) · copy and post</div>
      <pre style="margin:0;padding:14px;background:#F3F4F6;border-radius:10px;white-space:pre-wrap;font:13px/1.55 Arial,sans-serif;color:${INK}">${esc(wa)}</pre></td></tr>`);
    text.push('', '--- For your WhatsApp channel ---', wa, '---', '');
  }
  parts.push(`<tr><td style="padding:6px 24px 0;font:13px/1.6 Arial,sans-serif" align="center">
    Get updates on WhatsApp: <a href="https://whatsapp.com/channel/0029Vb9Fn5V5kg7CmUkexe2t" style="color:#1FAF57;font-weight:700">join SL Market Watch</a></td></tr>`);
  parts.push(`<tr><td style="padding:14px 24px 24px;font:12px/1.6 Arial,sans-serif;color:${MUTED}" align="center">
    Prices are from the CSE at the time this e-mail was made and may be delayed. This is not investment advice.<br>
    You get this daily summary because you have a SL Market Watch account. Don’t want it? <a href="${esc(unsub)}" style="color:${MUTED}">Unsubscribe</a> or turn it off in Settings.</td></tr>`);
  text.push(`Open: ${site}/`, 'WhatsApp channel: https://whatsapp.com/channel/0029Vb9Fn5V5kg7CmUkexe2t', 'Not investment advice.', `Unsubscribe: ${unsub}`);

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#EEF0F3">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EEF0F3"><tr><td align="center" style="padding:20px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#FFFFFF;border-radius:14px">
${parts.join('\n')}
</table></td></tr></table></body></html>`;
  return { subject, html, text: text.join('\n') };
}

/* --------------------------------------------------------------- sending */

function mailConfig() {
  const key = process.env.BREVO_API_KEY;
  const from = process.env.DIGEST_FROM_EMAIL;
  if (!key || !from) throw new ApiFail(503, 'not_configured', 'Daily e-mail is not set up yet (BREVO_API_KEY / DIGEST_FROM_EMAIL missing).');
  return { key, from };
}

async function sendEmail({ to, name, subject, html, text, unsub }) {
  const { key, from } = mailConfig();
  const res = await fetchWithTimeout('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': key, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      sender: { name: 'SL Market Watch', email: from },
      to: [{ email: to, ...(name ? { name } : {}) }],
      subject,
      htmlContent: html,
      textContent: text,
      headers: { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    }),
  }, 10_000);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Brevo ${res.status}: ${body.slice(0, 200)}`);
  }
}

async function loadDoc(userId) {
  const raw = await getDb().get(`data:${userId}`);
  return raw ? JSON.parse(raw) : null;
}

async function mailOne(user, doc, market, now) {
  const pro = premiumInfo(user).active;
  const port = buildPortfolio(doc?.data || {}, market, now, { premium: pro });
  if (pro) {
    port.news = await Promise.all(port.news.map(async (a) => ({ ...a, ai: await cachedSummary(a.link) })));
    await bump(user.id, 'alerts', port.alerts.length);
    await bump(user.id, 'news', port.news.length);
    await bump(user.id, 'summaries', port.news.filter((a) => a.ai).length);
  }
  const unsub = unsubUrl(user.id);
  const mail = renderEmail({ name: user.name, market, port, unsub, now, wa: isAdmin(user) ? waSummary(market, now) : '' });
  await sendEmail({ to: user.email, name: user.name, ...mail, unsub });
}

/** Premium: last month's report e-mail. */
async function mailMonthly(user, doc, market, ym) {
  const data = doc?.data || {};
  const r = buildMonthly(data, market, ym, Number.isFinite(Number(data.commissionRate)) ? Number(data.commissionRate) : DEFAULT_RATE);
  if (r.empty) return false;
  const unsub = unsubUrl(user.id);
  const value = {
    ...(await valueCounts(user.id, ym)),
    portfolios: Array.isArray(data.portfolios) ? data.portfolios.length : 1,
    alertsSet: Array.isArray(data.priceAlerts) ? data.priceAlerts.length : 0,
    screens: Array.isArray(data.screens) ? data.screens.length : 0,
  };
  const taxSeason = ['01', '02'].includes(ym.slice(5, 7)); // sent in Feb / Mar: tax year ends 31 March
  await sendEmail({ to: user.email, name: user.name, ...renderMonthly({ name: user.name, r, site: SITE(), unsub, value, taxSeason }), unsub });
  return true;
}

/* ------------------------------------------------- WhatsApp channel post */

const WA_CHANNEL = 'https://whatsapp.com/channel/0029Vb9Fn5V5kg7CmUkexe2t';

/** Pure: market -> ready-to-paste WhatsApp channel post (plain text, *bold* = WhatsApp bold). */
export function waSummary(market, now = Date.now(), { crossings = null, history = [], note = '', url = '' } = {}) {
  const d = new Date(now + 5.5 * 3600_000)
    .toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const arrow = (v) => (n(v) >= 0 ? '▲' : '▼');
  const idx = (label, x) => x && `*${label}* ${num(x.value)} ${arrow(x.pct)} ${pct(x.pct)}`;
  const mover = (t) => `• ${baseSym(t.symbol)} ${pct(t.pct)} (Rs ${num(t.price)})`;
  const lines = [`📊 *Market close* · ${d}`, ''];
  const idxLines = [idx('ASPI', market.aspi), idx('S&P SL20', market.snp)].filter(Boolean);
  if (idxLines.length) lines.push(...idxLines, '');
  const stats = [market.turnover != null && `💰 Turnover ${compact(market.turnover)}`, market.trades != null && `${market.trades.toLocaleString('en-US')} trades`].filter(Boolean);
  const prev = history.length ? history[history.length - 1] : null;
  if (stats.length) {
    let t = stats.join(' · ');
    if (prev?.turnover && market.turnover) {
      const ch = ((market.turnover - prev.turnover) / prev.turnover) * 100;
      if (Math.abs(ch) >= 5) t += ` (${ch > 0 ? '+' : '−'}${Math.round(Math.abs(ch))}% vs ${compact(prev.turnover)} last session)`;
    }
    lines.push(t);
  }
  // ASPI for the week so far (vs the last session of the previous week).
  if (market.aspi && history.length) {
    const sl = new Date(now + 5.5 * 3600_000);
    const monday = new Date(Date.UTC(sl.getUTCFullYear(), sl.getUTCMonth(), sl.getUTCDate()) - ((sl.getUTCDay() + 6) % 7) * DAY);
    const lastWeek = [...history].reverse().find((h) => h.aspi && new Date(`${h.day}T00:00:00Z`) < monday);
    if (lastWeek) {
      const wk = ((market.aspi.value - lastWeek.aspi.value) / lastWeek.aspi.value) * 100;
      lines.push(`📆 ASPI this week ${wk >= 0 ? '▲' : '▼'} ${pct(wk)}`);
    }
  }
  if (market.advancing || market.declining) {
    const unchanged = Object.values(market.prices || {}).filter((t) => n(t.turnover) > 0 && n(t.pct) === 0).length;
    lines.push(`🟢 ${market.advancing} up · 🔴 ${market.declining} down${unchanged ? ` · ⚪ ${unchanged} unchanged` : ''}`);
  }
  if (crossings?.value) {
    const share = market.turnover ? ` (${Math.round((crossings.value / market.turnover) * 100)}% of turnover)` : '';
    if (Array.isArray(crossings.items) && crossings.items.length) {
      lines.push(`🤝 Crossings ${compact(crossings.value)}${share}`);
      const shares = (q) => (q >= 1e6 ? `${(q / 1e6).toFixed(2)} mn` : q.toLocaleString('en-US'));
      lines.push(...crossings.items.slice(0, 3).map((x) => `   • ${baseSym(x.symbol)} ${shares(n(x.qty))} sh @ Rs ${num(x.price)} = ${compact(x.value)}`));
      if (market.turnover) lines.push(`   Turnover without crossings ${compact(Math.max(0, market.turnover - crossings.value))}`);
    } else {
      lines.push(`🤝 Crossings ${compact(crossings.value)}${share}${crossings.largestSymbol ? ` · largest ${baseSym(crossings.largestSymbol)}${crossings.largestValue ? ` ${compact(crossings.largestValue)}` : ''}` : ''}`);
    }
  }
  if (market.foreign) {
    const f = market.foreign;
    lines.push(`🌍 Foreign: net ${f.net >= 0 ? 'inflow' : 'outflow'} ${compact(Math.abs(f.net))} (bought ${compact(f.buy).replace('Rs ', '')} · sold ${compact(f.sell).replace('Rs ', '')})`);
  }
  if (market.valuation) {
    const v = market.valuation;
    lines.push(`📐 ${[v.per && `Market P/E ${v.per.toFixed(1)}`, v.pbv && `P/BV ${v.pbv.toFixed(2)}`, v.dy && `Div. yield ${v.dy.toFixed(2)}%`].filter(Boolean).join(' · ')}`);
  }
  if (stats.length || market.advancing || market.declining || crossings?.value || market.foreign || market.valuation) lines.push('');
  if (market.gainers.length) lines.push('🔼 *Top gainers*', ...market.gainers.map(mover), '');
  if (market.losers.length) lines.push('🔽 *Top losers*', ...market.losers.map(mover), '');
  const active = Object.values(market.prices || {}).filter((t) => n(t.turnover) > 0).sort((a, b) => n(b.turnover) - n(a.turnover)).slice(0, 3);
  if (active.length) lines.push('💸 *Most active (value)*', ...active.map((t) => `• ${baseSym(t.symbol)} ${compact(t.turnover)} · Rs ${num(t.price)} (${pct(t.pct)})`), '');
  const today = new Date(slDay(now) + 'T00:00:00');
  const xd = (market.dividends || [])
    .map((x) => ({ ...x, days: Math.round((new Date(x.xd.getFullYear(), x.xd.getMonth(), x.xd.getDate()) - today) / DAY) }))
    .filter((x) => x.days >= 1 && x.days <= 7)
    .sort((a, b) => a.days - b.days)
    .slice(0, 6);
  if (xd.length) {
    lines.push('📅 *Coming XD dates*', ...xd.map((x) => `• ${baseSym(x.symbol)}${x.dps ? ` Rs ${num(x.dps)}` : ''} · XD ${x.xd.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}`), '');
  }
  if (note.trim()) {
    // Long notes: keep whole sentences (never cut a word), the rest is on the page.
    const full = note.trim().replace(/\n{3,}/g, '\n\n');
    let short = full;
    if (full.length > 700) {
      const cut = full.slice(0, 700);
      const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'), cut.lastIndexOf('\n\n'));
      short = `${(end > 200 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '')).trim()} …${url ? ' (more on the page below)' : ''}`;
    }
    lines.push(`📝 ${short}`, '');
  }
  if (url) lines.push(`📰 Full market close: ${url}`);
  lines.push(`📱 Track your shares free: ${SITE()}/`, '_Prices from the CSE, may be delayed. For information only, not investment advice._');
  return lines.join('\n');
}

/** Owner only: today's channel post, built from live CSE data. */
async function wa(req) {
  const user = await requireUser(req);
  if (!isAdmin(user)) throw new ApiFail(403, 'forbidden', 'Only the site owner can do this.');
  const market = await loadMarket();
  if (!market.aspi) throw new ApiFail(502, 'no_market', 'CSE data is not available right now. Try again in a few minutes.');
  const now = Date.now();
  const sl = new Date(now + 5.5 * 3600_000);
  const mins = sl.getUTCHours() * 60 + sl.getUTCMinutes();
  const wd = sl.getUTCDay();
  // After the close on a weekday, also save today's archive page (unless the market did not trade).
  let archived = false;
  if (wd >= 1 && wd <= 5 && mins >= 870) {
    const db = getDb();
    const day = slDay(now);
    const last = await db.get('digest:lastMarket');
    const stamp = `${market.aspi.value}|${market.turnover}`;
    if (!(last && last.split('#')[0] === stamp && last.split('#')[1] !== day)) {
      archived = await saveDay(day, market, db).catch(() => false);
    }
  }
  const crossings = await loadCrossings(getDb(), slDay(now));
  const ctx = await dayContext(slDay(now)).catch(() => ({}));
  return privateJson(200, { ok: true, text: waSummary(market, now, { crossings, ...ctx, url: (archived || (await getDb().get(`mkt:day:${slDay(now)}`))) ? ctx.url : '' }), channel: WA_CHANNEL, marketOpen: wd >= 1 && wd <= 5 && mins >= 570 && mins < 870, archived });
}

/* --------------------------------------------------------------- actions */

/** Cron: e-mail every subscriber once per Sri Lanka trading day. */
async function run(req) {
  const auth = String(req.headers.authorization || '');
  if (!safeEq(auth, `Bearer ${secret()}`)) throw new ApiFail(401, 'unauthorized', 'Not allowed.');
  const started = Date.now();
  const db = getDb();
  const day = slDay(started);

  // Premium renewal reminders (date based, so they also go out on holidays).
  try { const r = await sendExpiryReminders(db, started); if (r.sent) console.log('[digest] reminders', r.sent); } catch (err) { console.warn('[digest] reminders failed:', err?.message || err); }

  const market = await loadMarket();
  if (!market.aspi) return privateJson(502, { error: 'no_market', message: 'CSE data unavailable — nothing sent.' });
  // Holiday guard: if ASPI and turnover are exactly as at the last run, the market did not trade today.
  const stamp = `${market.aspi.value}|${market.turnover}`;
  const last = await db.get('digest:lastMarket');
  if (market.turnover === 0 || (last && last.split('#')[0] === stamp && last.split('#')[1] !== day)) {
    return privateJson(200, { ok: true, skipped: 'no trading today', day });
  }
  await db.set('digest:lastMarket', `${stamp}#${day}`);
  // Public archive page (/market/<day>) — saved even if e-mail sending is not set up.
  try { await saveDay(day, market, db); } catch (err) { console.warn('[digest] archive save failed:', err?.message || err); }
  // Daily history for the screener (turnover surge) and Premium value history.
  let fresh = false;
  try { fresh = await saveTicks(db, day, market); } catch (err) { console.warn('[digest] ticks save failed:', err?.message || err); }
  if (fresh) {
    try { await savePortfolioValues(db, day, market, started); } catch (err) { console.warn('[digest] values save failed:', err?.message || err); }
  }
  // Premium extras, loaded once for every user.
  market.cross = await latestCrossings(db, day).catch(() => null);
  market.dealings = await directorDealings();
  // Premium: AI summaries of today's reports for shares Premium members hold (cached for everyone).
  try {
    const held = new Set();
    for (const pid of await db.smembers('prem:users')) {
      const [pu, pd] = await Promise.all([loadUserById(pid), loadDoc(pid)]);
      if (!pu || !premiumInfo(pu).active) continue;
      (pd?.data?.holdings || []).forEach((h) => h?.name && held.add(baseSym(h.name)));
    }
    const made = await summariseHoldingsNews(market, held, started + 18_000);
    if (made) console.log('[digest] AI summaries', made);
  } catch (err) { console.warn('[digest] summaries failed:', err?.message || err); }
  // Phone / desktop notifications (cheap, before the e-mails).
  try { const p = await pushAll(db, market, day, started + 28_000); if (p.pushed) console.log('[digest] pushed', p.pushed); } catch (err) { console.warn('[digest] push failed:', err?.message || err); }
  mailConfig();

  const off = new Set([...(await db.smembers(DIGEST_OFF)), ...(await db.smembers(DIGEST_ADMIN_OFF))]);
  const ids = (await allUserIds()).filter((id) => !off.has(id));
  const stats = { subscribers: ids.length, sent: 0, skipped: 0, failed: 0, left: 0 };
  let capped = false;
  const queue = [...ids];
  async function worker() {
    while (queue.length) {
      if (capped || Date.now() - started > RUN_BUDGET_MS) { stats.left += queue.length; queue.length = 0; return; }
      const id = queue.shift();
      try {
        const [user, doc] = await Promise.all([loadUserById(id), loadDoc(id)]);
        if (!user) { stats.skipped++; continue; }
        if (doc?.data?.settings?.digestOptOut === true) { await db.sadd(DIGEST_OFF, id); stats.skipped++; continue; }
        // Weekly readers: Fridays (or the first run after a missed week).
        if (doc?.data?.settings?.digestFreq === 'weekly') {
          const friday = new Date(`${day}T00:00:00Z`).getUTCDay() === 5;
          if (!friday && (await db.get(`digest:wk:${id}`))) { stats.skipped++; continue; }
          await db.set(`digest:wk:${id}`, '1', { ex: 6 * 86400 });
        }
        // Never e-mail the same person twice in one day, even if cron fires again.
        if (!(await db.set(`digest:sent:${day}:${id}`, '1', { ex: 2 * 86400, nx: true }))) { stats.skipped++; continue; }
        try {
          await mailOne(user, doc, market, started);
          stats.sent++;
        } catch (err) {
          await db.del(`digest:sent:${day}:${id}`);
          throw err;
        }
        // Premium: last month's report, once, on the first trading days of the month.
        if (premiumInfo(user).active && Number(day.slice(8, 10)) <= 7) {
          const ym = previousMonth(day);
          if (await db.set(`mrep:${ym}:${id}`, '1', { ex: 40 * 86400, nx: true })) {
            try { if (await mailMonthly(user, doc, market, ym)) stats.monthly = (stats.monthly || 0) + 1; } catch (err) {
              await db.del(`mrep:${ym}:${id}`);
              console.warn('[digest] monthly failed:', err?.message || err);
            }
          }
        }
      } catch (err) {
        stats.failed++;
        // Brevo's daily allowance used up (free plan: 300/day): stop, try the rest tomorrow.
        if (/Brevo (402|429)/.test(String(err?.message))) capped = true;
        console.warn('[digest] send failed:', err?.message || err);
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log('[digest]', day, JSON.stringify(stats));
  return privateJson(200, { ok: true, day, ...stats });
}

/** Signed-in user: "Send me a test e-mail" (max 3 a day). */
async function test(req) {
  const user = await requireUser(req);
  mailConfig();
  secret();
  const n = await getDb().incr(`rl:digest-test:${user.id}`, 86400);
  if (n > 3) throw new ApiFail(429, 'rate_limited', 'You can send up to 3 test e-mails a day.');
  const market = await loadMarket();
  try {
    await mailOne(user, await loadDoc(user.id), market, Date.now());
  } catch (err) {
    console.warn('[digest] test failed:', err?.message || err);
    throw new ApiFail(502, 'send_failed', `Could not send the e-mail. ${String(err?.message || err).slice(0, 200)}`);
  }
  return privateJson(200, { ok: true, to: user.email });
}

/** Premium user: "E-mail me last month's report now" (max 3 a day). */
async function monthlyNow(req) {
  const user = await requireUser(req);
  if (!premiumInfo(user).active) throw new ApiFail(403, 'premium', 'The monthly report is a Premium tool.');
  mailConfig();
  secret();
  if (await getDb().incr(`rl:digest-test:${user.id}`, 86400) > 3) throw new ApiFail(429, 'rate_limited', 'You can send up to 3 report e-mails a day.');
  const day = slDay();
  const ym = req.body?.month === 'current' ? day.slice(0, 7) : previousMonth(day);
  const market = await loadMarket();
  let sent;
  try { sent = await mailMonthly(user, await loadDoc(user.id), market, ym); } catch (err) {
    throw new ApiFail(502, 'send_failed', `Could not send the e-mail. ${String(err?.message || err).slice(0, 200)}`);
  }
  if (!sent) throw new ApiFail(404, 'empty', 'Nothing to report for that month yet.');
  return privateJson(200, { ok: true, to: user.email, month: ym });
}

const page = (title, msg) => ({
  status: 200,
  private: true,
  contentType: 'text/html; charset=utf-8',
  body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;font-family:Arial,sans-serif;background:#0B0F14;color:#EEF1F6;display:flex;min-height:100vh;align-items:center;justify-content:center">
<div style="max-width:460px;padding:32px;text-align:center"><div style="font:700 26px Georgia,serif;color:#D4AF37;margin-bottom:12px">SL Market Watch</div>
<h1 style="font-size:20px;margin:0 0 10px">${esc(title)}</h1><p style="color:#A3ADBF;line-height:1.6">${esc(msg)}</p>
<p><a href="${SITE()}/" style="color:#D4AF37">Open SL Market Watch</a></p></div></body></html>`,
});

/** One-click opt-out from the e-mail footer (no sign-in needed). */
async function unsubscribe(req) {
  const id = String(req.params.u || '').slice(0, 64);
  const ok = id && safeEq(String(req.params.t || ''), unsubToken(id));
  if (!ok) return { ...page('Link not valid', 'This unsubscribe link is not valid. You can turn the daily e-mail off in Settings.'), status: 400 };
  const db = getDb();
  await db.sadd(DIGEST_OFF, id);
  const doc = await loadDoc(id);
  if (doc?.data && doc.data.settings?.digestOptOut !== true) {
    doc.data.settings = { ...(doc.data.settings || {}), digestOptOut: true };
    const now = Date.now();
    doc.updatedAt = Math.max(now, (doc.updatedAt || 0) + 1);
    doc.clientUpdatedAt = now; // newest edit, so other devices take it
    await db.set(`data:${id}`, JSON.stringify(doc));
  }
  return page('You are unsubscribed', 'You will not get the daily summary e-mail any more. You can turn it back on any time in Settings.');
}


/* ------------------------------------------- live market cache + "Today for you" */

/** Market data cached 10 minutes for the in-app "Today" card. */
async function cachedMarket() {
  const db = getDb();
  const raw = await db.get('mkt:live');
  if (raw) {
    const m = typeof raw === 'string' ? JSON.parse(raw) : raw;
    m.dividends = (m.dividends || []).map((d) => ({ ...d, xd: new Date(d.xd) }));
    return m;
  }
  const m = await loadMarket();
  if (Object.keys(m.prices).length) await db.set('mkt:live', JSON.stringify(m), { ex: 600 });
  return m;
}

/** Pure: trims what the browser sends to what buildPortfolio needs. */
export function todayInput(b = {}) {
  const holdings = (Array.isArray(b.holdings) ? b.holdings : []).slice(0, 300).map((h) => ({
    name: String(h?.name || '').slice(0, 30), balance: n(h?.balance), totalCost: n(h?.totalCost), avgPrice: n(h?.avgPrice),
    tradedPrice: n(h?.tradedPrice), besPrice: n(h?.besPrice),
  }));
  const watchlist = (Array.isArray(b.watchlist) ? b.watchlist : []).slice(0, 50).map((x) => String(x).toUpperCase().slice(0, 30));
  const valueSnaps = (Array.isArray(b.valueSnaps) ? b.valueSnaps : []).slice(-15).map((x) => ({ day: String(x?.day || '').slice(0, 10), mv: n(x?.mv), cost: n(x?.cost) }));
  return { holdings, watchlist, valueSnaps, commissionRate: Number.isFinite(Number(b.commissionRate)) ? Number(b.commissionRate) : DEFAULT_RATE };
}

/** POST /api/digest?action=today — "Today for you" card (works for guests too; nothing is stored). */
async function today(req) {
  const db = getDb();
  if ((await db.incr(`rl:today:${req.ip || 'x'}`, 3600)) > 240) throw new ApiFail(429, 'slow_down', 'Too many requests. Try again later.');
  const data = todayInput(req.body || {});
  const market = await cachedMarket();
  const port = buildPortfolio(data, market, Date.now());
  const user = await currentUser(req).catch(() => null);
  const pro = user ? premiumInfo(user).active : false;
  let news = port.news;
  if (pro) news = await Promise.all(news.map(async (a) => ({ ...a, ai: await cachedSummary(a.link) })));
  const pick = (r) => (r ? { symbol: r.base, pct: r.dayPct } : null);
  return privateJson(200, {
    day: slDay(), aspi: market.aspi, total: port.total, week: port.week, count: port.rows.length,
    best: pick(port.best), worst: pick(port.worst),
    xd: port.xd.map((d) => ({ symbol: d.base, days: d.days, dps: d.dps, expected: d.expected })),
    news: news.map((a) => ({ symbol: baseSym(a.symbol), title: a.title, link: a.link, at: a.at, pdf: !!reportUrl(a.link), ai: a.ai || '' })),
    watch: port.watch.map((w) => ({ symbol: w.symbol, price: w.price, pct: w.pct })),
  });
}

/* ------------------------------------------------- AI summaries for holdings news */

async function cachedSummary(link) {
  const url = reportUrl(link);
  if (!url) return '';
  const hit = await getDb().get(`qsum:${createHash('sha1').update(url).digest('hex')}`);
  if (!hit) return '';
  try { return (typeof hit === 'string' ? JSON.parse(hit) : hit).summary?.en || ''; } catch { return ''; }
}

/** Cron: summarises today's financial reports (PDFs) of shares held by Premium members, within a time budget. */
async function summariseHoldingsNews(market, premiumSymbols, deadline) {
  const todo = market.news
    .filter((a) => reportUrl(a.link) && premiumSymbols.has(baseSym(a.symbol)) && a.at && Date.now() - a.at < 36 * 3600_000)
    .slice(0, 6);
  let made = 0;
  await Promise.all(todo.map(async (a) => {
    if (Date.now() > deadline || (await cachedSummary(a.link))) return;
    try {
      await Promise.race([summariseReport(reportUrl(a.link)), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), Math.max(1000, deadline - Date.now())))]);
      made++;
    } catch (err) { console.warn('[digest] summary', a.symbol, err?.message || err); }
  }));
  return made;
}

/* ------------------------------------------------------- Premium value counters */

const ym = (t = Date.now()) => slDay(t).slice(0, 7);
async function bump(userId, field, by = 1) {
  if (!by) return;
  const db = getDb();
  for (let i = 0; i < by; i++) await db.incr(`pv:${ym()}:${userId}:${field}`, 70 * 86400);
}
export async function valueCounts(userId, month) {
  const fields = ['alerts', 'news', 'push', 'summaries'];
  const vals = await getDb().mget(...fields.map((f) => `pv:${month}:${userId}:${f}`));
  return Object.fromEntries(fields.map((f, i) => [f, n(vals[i])]));
}

/* ------------------------------------------------------------- push notifications */

/** Pure: the evening notification for one user (null when there is nothing worth sending). */
export function pushMessage(port, { pro = false } = {}) {
  const bits = [];
  if (port.rows.length) bits.push(`Portfolio ${port.total.day >= 0 ? '+' : '−'}Rs ${Math.abs(Math.round(port.total.day)).toLocaleString('en-US')} (${pct(port.total.dayPct)})`);
  if (port.best && port.best.dayPct > 0) bits.push(`${port.best.base} ${pct(port.best.dayPct)}`);
  if (pro && port.alerts.length) bits.push(`${port.alerts.length} price alert${port.alerts.length === 1 ? '' : 's'} hit`);
  if (port.news.length) bits.push(`${port.news.length} announcement${port.news.length === 1 ? '' : 's'} for your shares`);
  const xd = port.xd.find((d) => d.days <= 2);
  if (xd) bits.push(`${xd.base} XD ${xd.days === 0 ? 'today' : xd.days === 1 ? 'tomorrow' : 'in 2 days'}`);
  if (!port.rows.length && !port.watch.length) return null;
  if (!port.rows.length) bits.push(port.watch.slice(0, 3).map((w) => `${baseSym(w.symbol)} ${pct(w.pct)}`).join(' · '));
  return { title: 'Today on SL Market Watch', body: bits.join(' · '), url: '/#portfolio', tag: 'daily' };
}

async function pushAll(db, market, day, deadline) {
  if (!pushReady()) return { pushed: 0 };
  let pushed = 0;
  for (const id of await pushUsers()) {
    if (Date.now() > deadline) break;
    if (!(await db.set(`push:sent:${day}:${id}`, '1', { ex: 2 * 86400, nx: true }))) continue;
    try {
      const [user, doc] = await Promise.all([loadUserById(id), loadDoc(id)]);
      if (!user || doc?.data?.settings?.pushOff) continue;
      const pro = premiumInfo(user).active;
      const msg = pushMessage(buildPortfolio(doc?.data || {}, market, Date.now(), { premium: pro }), { pro });
      if (msg && (await pushToUser(id, msg))) { pushed++; if (pro) await bump(id, 'push'); }
    } catch (err) { console.warn('[digest] push', err?.message || err); }
  }
  return { pushed };
}

async function pushKey() {
  return privateJson(200, { key: publicKey(), ready: pushReady() });
}
async function pushSub(req) {
  const user = await requireUser(req);
  if (!pushReady()) throw new ApiFail(503, 'not_configured', 'Notifications are not set up on this site yet.');
  const sub = cleanSubscription(req.body?.subscription);
  if (!sub) throw new ApiFail(400, 'bad_subscription', 'This browser did not give a valid notification address.');
  return privateJson(200, { ok: true, devices: await addSubscription(user.id, sub) });
}
async function pushUnsub(req) {
  const user = await requireUser(req);
  await removeSubscription(user.id, String(req.body?.endpoint || ''));
  return privateJson(200, { ok: true, devices: await deviceCount(user.id) });
}
async function pushTest(req) {
  const user = await requireUser(req);
  if ((await getDb().incr(`rl:pushtest:${user.id}`, 3600)) > 5) throw new ApiFail(429, 'slow_down', 'Try again later.');
  const sent = await pushToUser(user.id, { title: 'SL Market Watch', body: 'Notifications are on ✓ You will get a short summary after the market closes.', url: '/#portfolio', tag: 'test' });
  return privateJson(200, { ok: true, sent });
}
async function pushKeysNew(req) {
  const user = await requireUser(req);
  if (!isAdmin(user)) throw new ApiFail(403, 'forbidden', 'Owner only.');
  return privateJson(200, { ...newVapidKeys(), ready: pushReady() });
}

/** Entry: /api/digest?action=run|test|unsubscribe|wa|today|push-* */
export async function handleDigest(req) {
  const action = req.params.action;
  try {
    if (action === 'unsubscribe') {
      if (!['GET', 'POST'].includes(req.method)) throw new ApiFail(405, 'method_not_allowed', 'Method not allowed.');
      secret();
      return await unsubscribe(req);
    }
    if (action === 'run') {
      if (req.method !== 'GET') throw new ApiFail(405, 'method_not_allowed', 'Method not allowed.');
      return await run(req);
    }
  } catch (err) {
    if (err instanceof ApiFail) return privateJson(err.status, { error: err.code, message: err.message });
    console.error('[digest] unhandled', err);
    return privateJson(500, { error: 'internal_error', message: 'Something went wrong.' });
  }
  if (action === 'test') return runPrivate(req, ['POST'], () => test(req));
  if (action === 'monthly') return runPrivate(req, ['POST'], () => monthlyNow(req));
  if (action === 'wa') return runPrivate(req, ['GET'], () => wa(req));
  if (action === 'today') return runPrivate(req, ['POST'], () => today(req));
  if (action === 'push-key') return runPrivate(req, ['GET'], () => pushKey(req));
  if (action === 'push-sub') return runPrivate(req, ['POST'], () => pushSub(req));
  if (action === 'push-unsub') return runPrivate(req, ['POST'], () => pushUnsub(req));
  if (action === 'push-test') return runPrivate(req, ['POST'], () => pushTest(req));
  if (action === 'push-keys-new') return runPrivate(req, ['GET'], () => pushKeysNew(req));
  return privateJson(404, { error: 'not_found', message: 'Unknown action.' });
}
