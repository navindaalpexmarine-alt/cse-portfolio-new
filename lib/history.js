/**
 * Daily history kept by the 3:30 pm cron:
 *   mkt:ts:<day>   { SYM: [price, pct, turnover, volume, trades] } for every traded share (420 days)
 *   mkt:tsdays     sorted set of those days (score YYYYMMDD)
 *   pv:<userId>    Premium: [[day, value, cost], …] last 400 trading days, all portfolios
 *
 * Used for the screener's turnover surge and the Premium portfolio value chart.
 */
import { allUserIds, loadUserById, premiumInfo } from './auth.js';
import { portfoliosOf } from './monthly.js';

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const parse = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return null; } };
const KEEP_DAYS = 420 * 86400;

/** Pure: market list -> compact daily record. */
export function tickRecord(market) {
  const out = {};
  for (const t of Object.values(market?.prices || {})) {
    if (!t?.symbol || !(t.price > 0)) continue;
    out[t.symbol] = [t.price, Math.round(n(t.pct) * 100) / 100, Math.round(n(t.turnover)), n(t.volume), n(t.trades)];
  }
  return out;
}

/**
 * Saves today's per-share record. Returns false (saves nothing) when there is no data,
 * or when it is identical to the last saved trading day (holiday / stale CSE data).
 */
export async function saveTicks(db, day, market) {
  const rec = tickRecord(market);
  if (!Object.keys(rec).length) return false;
  const json = JSON.stringify(rec);
  const prevDay = (await db.zrangebyscore('mkt:tsdays', 0, 99999999)).filter((d) => d !== day).pop();
  if (prevDay && (await db.get(`mkt:ts:${prevDay}`)) === json) return false;
  await db.set(`mkt:ts:${day}`, json, { ex: KEEP_DAYS });
  await db.zadd('mkt:tsdays', Number(day.replace(/-/g, '')), day);
  return true;
}

/**
 * Pure: newest-first daily records -> per share { today, avg, ratio, days } where
 * avg is the mean turnover of up to 20 earlier trading days (traded days only).
 */
export function surgeFrom(records) {
  const [latest, ...prev] = records;
  if (!latest) return {};
  const out = {};
  for (const [sym, v] of Object.entries(latest)) {
    const past = prev.slice(0, 20).map((r) => r?.[sym]?.[2]).filter((x) => x > 0);
    const avg = past.length ? past.reduce((s, x) => s + x, 0) / past.length : 0;
    out[sym] = { today: v[2], avg: Math.round(avg), days: past.length, ratio: avg && past.length >= 5 ? Math.round((v[2] / avg) * 100) / 100 : null };
  }
  return out;
}

export async function loadSurge(db) {
  const days = (await db.zrangebyscore('mkt:tsdays', 0, 99999999)).slice(-21).reverse();
  if (!days.length) return { day: null, surge: {} };
  const raws = await db.mget(...days.map((d) => `mkt:ts:${d}`));
  return { day: days[0], days: days.length, surge: surgeFrom(raws.map(parse)) };
}

/** Pure: stored data + market -> [value after fees, cost] across all portfolios. */
export function portfolioValue(data, market) {
  const rate = Number.isFinite(Number(data?.commissionRate)) ? Number(data.commissionRate) : 1.12;
  let mv = 0, cost = 0;
  for (const p of portfoliosOf(data || {})) {
    for (const h of p.holdings) {
      if (!(n(h.balance) > 0)) continue;
      const price = n(market?.prices?.[String(h.name || '').toUpperCase()]?.price) || n(h.tradedPrice);
      mv += n(h.balance) * price;
      cost += n(h.totalCost);
    }
  }
  return [Math.round(mv * (1 - rate / 100)), Math.round(cost)];
}

/** Premium users: today's value of all their portfolios (works even if they never open the app). */
export async function savePortfolioValues(db, day, market, started = Date.now(), budgetMs = 25000) {
  for (const id of await allUserIds()) {
    if (Date.now() - started > budgetMs) return;
    const user = await loadUserById(id);
    if (!user || !premiumInfo(user).active) continue;
    const doc = parse(await db.get(`data:${id}`));
    if (!doc?.data) continue;
    const [value, cost] = portfolioValue(doc.data, market);
    if (!value && !cost) continue;
    const list = (parse(await db.get(`pv:${id}`)) || []).filter((r) => Array.isArray(r) && r[0] !== day);
    list.push([day, value, cost]);
    await db.set(`pv:${id}`, JSON.stringify(list.slice(-400)));
  }
}

export async function loadValueHistory(db, userId) {
  return parse(await db.get(`pv:${userId}`)) || [];
}
