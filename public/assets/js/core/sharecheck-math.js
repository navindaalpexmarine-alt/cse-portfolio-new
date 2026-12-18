/**
 * Share check (Premium): pure maths, no DOM and no imports, so it is unit-tested.
 * Everything here is arithmetic on public data (CSE prices and the company's own
 * report). It describes; it never rates a share as cheap, dear, good or bad.
 */

/** "LKR '000" -> 1000 · "Rs. Mn" -> 1e6 · "LKR Bn" -> 1e9 · "LKR" -> 1 */
export function unitOf(currency) {
  const c = String(currency || '').toLowerCase();
  if (/'?000'?|thousand/.test(c)) return 1e3;
  if (/\bmn\b|million/.test(c)) return 1e6;
  if (/\bbn\b|billion/.test(c)) return 1e9;
  return 1;
}

/** Months a report covers, from its own field or its period text. */
export function monthsOf(s) {
  if ([3, 6, 9, 12].includes(Number(s?.months))) return Number(s.months);
  const p = String(s?.period || '').toLowerCase();
  if (/year ended|twelve|12 months|annual/.test(p)) return 12;
  if (/nine|9 months/.test(p)) return 9;
  if (/six|6 months|half/.test(p)) return 6;
  if (/quarter|three|3 months/.test(p)) return 3;
  return null;
}

const fig = (s, re) => (s?.figures || []).find((f) => re.test(f.name)) || null;
const pct = (a, b) => (a != null && b != null && b !== 0 ? ((a - b) / Math.abs(b)) * 100 : null);
const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

/**
 * Report summary + price -> fundamentals and valuation figures.
 * EPS and profit are annualised from the report period (e.g. 6 months × 2) and say so.
 */
export function fundamentals(s, price) {
  if (!s) return null;
  const unit = unitOf(s.currency);
  const months = monthsOf(s);
  const annual = months ? 12 / months : null;
  const rev = fig(s, /^revenue/i), pat = fig(s, /attributable/i) || fig(s, /after tax/i), eps = fig(s, /^eps/i);
  const nav = fig(s, /net assets per share/i), eq = fig(s, /total equity/i), liab = fig(s, /total liabilities/i);
  const debt = fig(s, /borrowings/i), cash = fig(s, /^cash and cash/i), cfo = fig(s, /operating activities/i);
  const epsNow = num(eps?.current), epsAnnual = epsNow != null && annual ? epsNow * annual : null;
  const patAnnual = num(pat?.current) != null && annual ? pat.current * annual * unit : null;
  const equity = num(eq?.current) != null ? eq.current * unit : null;
  const out = {
    period: s.period || '', months, group: !!s.group,
    revenue: rev ? { now: rev.current * unit, prior: num(rev.prior) != null ? rev.prior * unit : null, growth: pct(rev.current, rev.prior) } : null,
    profit: pat ? { now: pat.current * unit, prior: num(pat.prior) != null ? pat.prior * unit : null, growth: pct(pat.current, pat.prior) } : null,
    eps: eps ? { now: epsNow, prior: num(eps.prior), growth: pct(epsNow, num(eps.prior)), annual: epsAnnual } : null,
    margin: rev && pat && rev.current ? (pat.current / rev.current) * 100 : null,
    roe: patAnnual != null && equity > 0 ? (patAnnual / equity) * 100 : null,
    debtToEquity: debt && equity > 0 ? (debt.current * unit) / equity : null,
    liabToEquity: liab && equity > 0 ? (liab.current * unit) / equity : null,
    netCash: cash && debt ? (cash.current - debt.current) * unit : null,
    cashFromOps: cfo ? cfo.current * unit : null,
    pe: price > 0 && epsAnnual > 0 ? price / epsAnnual : null,
    pb: price > 0 && num(nav?.current) > 0 ? price / nav.current : null,
  };
  const g = out.eps?.growth;
  out.peg = out.pe != null && g != null && g > 0 ? out.pe / g : null;
  return out;
}

/** Middle value (null for an empty list). */
export function median(list) {
  const v = list.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** Simple moving average of the last n closes. */
export function sma(closes, n) {
  if (closes.length < n) return null;
  return closes.slice(-n).reduce((a, b) => a + b, 0) / n;
}

/** 14-day RSI (Wilder). */
export function rsi(closes, n = 14) {
  if (closes.length <= n) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= n; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) gain += d; else loss -= d; }
  gain /= n; loss /= n;
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
  }
  return loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
}

/**
 * Price history [{ t, p }] -> technical facts: averages, RSI, recent low/high
 * (support / resistance zones of the last 3 months), volatility and the biggest fall in a year.
 */
export function technicals(pts) {
  const closes = pts.map((x) => x.p);
  const last = closes.at(-1);
  if (!last) return null;
  const yearAgo = pts.at(-1).t - 365 * 86400000;
  const yr = pts.filter((x) => x.t >= yearAgo).map((x) => x.p);
  const q = closes.slice(-63);
  const rets = [];
  for (let i = 1; i < yr.length; i++) rets.push(Math.log(yr[i] / yr[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / (rets.length || 1);
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length - 1));
  let peak = -Infinity, dd = 0;
  for (const p of yr) { peak = Math.max(peak, p); dd = Math.min(dd, (p - peak) / peak); }
  return {
    last,
    ma50: sma(closes, 50), ma200: sma(closes, 200),
    rsi: rsi(closes.slice(-120)),
    low3m: q.length ? Math.min(...q) : null, high3m: q.length ? Math.max(...q) : null,
    low1y: yr.length ? Math.min(...yr) : null, high1y: yr.length ? Math.max(...yr) : null,
    volatility: rets.length > 20 ? sd * Math.sqrt(250) * 100 : null,
    maxDrop: yr.length > 20 ? dd * 100 : null,
  };
}

/** What share of your money one share (and its sector) would be after buying `amount` more. */
export function concentration({ portfolioValue, shareValue, sectorValue, amount }) {
  const total = Math.max(0, portfolioValue) + Math.max(0, amount);
  if (!(total > 0)) return null;
  return {
    share: ((Math.max(0, shareValue) + Math.max(0, amount)) / total) * 100,
    sector: ((Math.max(0, sectorValue) + Math.max(0, amount)) / total) * 100,
  };
}
