/**
 * Premium: a compact, factual summary of the user's own records for the AI
 * assistant (all portfolios, realized profit, dividends, margin, net worth,
 * alerts). Numbers only; the server adds the "no advice" rules.
 */
import { state } from './store.js';
import { baseSym, computeRow, sectorOf } from './finance.js';
import { allPortfolioData } from './portfolios.js';
import { assetValue, marginState } from '../views/pro-wealth.js';

const f = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });

export function premiumContext() {
  const lines = ['PREMIUM CONTEXT (user\'s own records):'];
  const rate = state.commissionRate;
  const year = new Date().getFullYear();
  let allMv = 0;
  for (const p of allPortfolioData()) {
    const rows = p.holdings.filter((h) => h.balance > 0).map((h) => {
      const live = state.priceMap[h.name]?.price;
      return { h, c: computeRow(live ? { ...h, tradedPrice: live } : h, rate) };
    });
    const mv = rows.reduce((s, r) => s + r.c.marketValue, 0);
    const cost = rows.reduce((s, r) => s + r.h.totalCost, 0);
    const gl = rows.reduce((s, r) => s + r.c.gainLoss, 0);
    allMv += mv;
    const sells = p.transactions.filter((t) => t.type === 'sell');
    const realized = (y) => sells.filter((t) => String(t.date).startsWith(String(y))).reduce((s, t) => s + t.realized, 0);
    lines.push(`Portfolio "${p.name}"${p.id === state.activePortfolio ? ' (open)' : ''}: ${rows.length} shares, value Rs ${f(mv)}, cost Rs ${f(cost)}, unrealized after fees Rs ${f(gl)}; realized ${year} Rs ${f(realized(year))}, ${year - 1} Rs ${f(realized(year - 1))}; ${p.transactions.length} transactions logged.`);
    const sectors = new Map();
    rows.forEach((r) => sectors.set(sectorOf(r.h.name), (sectors.get(sectorOf(r.h.name)) || 0) + r.c.marketValue));
    if (mv) lines.push(`  Sectors: ${[...sectors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ${((v / mv) * 100).toFixed(0)}%`).join(', ')}`);
    rows.sort((a, b) => b.c.marketValue - a.c.marketValue).slice(0, 20).forEach((r) => {
      lines.push(`  - ${baseSym(r.h.name)}: ${f(r.h.balance)} sh, avg ${f(r.h.avgPrice)}, now ${f(state.priceMap[r.h.name]?.price || r.h.tradedPrice)}, weight ${mv ? ((r.c.marketValue / mv) * 100).toFixed(1) : 0}%, P/L ${f(r.c.gainLoss)}${r.h.avgDps ? `, avg DPS ${f(r.h.avgDps)}` : ''}`);
    });
    const paid = p.divEvents.filter((e) => e.status === 'Paid' && String(e.pay || e.xd).startsWith(String(year)));
    if (paid.length) lines.push(`  Dividends marked Paid in ${year}: ${paid.map((e) => `${baseSym(e.symbol)} DPS ${f(e.dps)}`).join(', ')} (WHT 15%).`);
  }
  const m = marginState(state.margin);
  if (m.entries.length) lines.push(`Margin loan: balance Rs ${f(m.balance)}, interest charged Rs ${f(m.posted)}, unposted estimate Rs ${f(m.estimate)}, rate ${f(state.margin.rate)}%.`);
  if (state.assets.length) {
    const tot = state.assets.reduce((s, a) => s + assetValue(a), 0);
    lines.push(`Other investments: Rs ${f(tot)} — ${state.assets.slice(0, 10).map((a) => `${a.type}${a.name ? ` "${a.name}"` : ''} Rs ${f(assetValue(a))}${a.maturity ? ` matures ${a.maturity}` : ''}`).join('; ')}.`);
    lines.push(`Net worth ≈ Rs ${f(allMv * (1 - rate / 100) + tot - m.balance - m.estimate)}.`);
  }
  if (state.priceAlerts.length) lines.push(`Price alerts: ${state.priceAlerts.slice(0, 10).map((a) => `${baseSym(a.symbol)} ${a.op === 'above' ? '>=' : '<='} ${f(a.price)}${a.hitAt ? ' (reached)' : ''}`).join(', ')}.`);
  return lines.join('\n').slice(0, 5500);
}
