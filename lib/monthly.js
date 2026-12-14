/**
 * Premium: monthly portfolio report e-mail (sent on the first trading days of
 * each month for the month before) + pure helpers shared with tests.
 *
 * Built only from the user's own records (holdings, transactions, dividends
 * marked Paid, daily value snapshots) and today's CSE prices. Facts only:
 * no advice, recommendations or target prices.
 */
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const arr = (v) => (Array.isArray(v) ? v : []);
const baseSym = (s) => String(s || '').split('.')[0].toUpperCase().trim();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (v) => n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (v) => `Rs ${num(v)}`;
const signed = (v) => `${n(v) >= 0 ? '+' : '−'}${money(Math.abs(n(v)))}`;
const GREEN = '#0E9F6E', RED = '#D93F3F', GOLD = '#B8901F', MUTED = '#6B7280', INK = '#111827';
const tone = (v) => (n(v) >= 0 ? GREEN : RED);
const WHT = 0.15;

/** "2026-11" -> previous month of the Sri Lanka day `day` ("2026-12-02" -> "2026-11"). */
export function previousMonth(day) {
  const [y, m] = day.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}
const monthEnd = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};
export const monthLabel = (ym) => new Date(`${ym}-15T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Every portfolio in a stored document: [{ name, holdings, transactions, divEvents, valueSnaps }]. */
export function portfoliosOf(data) {
  const open = { holdings: arr(data?.holdings), transactions: arr(data?.transactions), divEvents: arr(data?.divEvents), valueSnaps: arr(data?.valueSnaps) };
  const list = arr(data?.portfolios);
  if (!list.length) return [{ name: 'My portfolio', ...open }];
  return list.map((p) => (p.id === data.activePortfolio || !p.data
    ? { name: p.name || 'My portfolio', ...open }
    : { name: p.name || 'Portfolio', holdings: arr(p.data.holdings), transactions: arr(p.data.transactions), divEvents: arr(p.data.divEvents), valueSnaps: arr(p.data.valueSnaps) }));
}

function qtyOn(p, sym, day) {
  const base = baseSym(sym);
  const tx = p.transactions.filter((t) => baseSym(t.symbol) === base);
  if (!tx.length || !day) return n(p.holdings.find((h) => baseSym(h.name) === base)?.balance);
  return Math.max(0, tx.filter((t) => t.date && t.date < day).reduce((q, t) => q + (t.type === 'buy' ? n(t.qty) : -n(t.qty)), 0));
}

/** Pure: everything the monthly report shows (tested). */
export function buildMonthly(data, market, ym, rate = 1.12) {
  const from = `${ym}-01`, to = monthEnd(ym);
  const ports = portfoliosOf(data);
  const prices = market?.prices || {};
  let realized = 0, fees = 0, bought = 0, sold = 0, divGross = 0, startV = 0, endV = 0, snapsOk = true;
  const divs = [], sells = [], hold = new Map();
  for (const p of ports) {
    for (const t of p.transactions.filter((x) => x.date >= from && x.date <= to)) {
      fees += n(t.fee);
      if (t.type === 'sell') { realized += n(t.realized); sold += n(t.net); sells.push({ ...t, portfolio: p.name }); } else bought += n(t.net);
    }
    for (const e of p.divEvents.filter((x) => x.status === 'Paid')) {
      const day = String(e.pay || e.xd || '').slice(0, 10);
      if (!day || day < from || day > to) continue;
      const gross = qtyOn(p, e.symbol, String(e.xd || e.pay).slice(0, 10)) * n(e.dps);
      if (gross > 0) { divGross += gross; divs.push({ symbol: baseSym(e.symbol), day, gross, net: gross * (1 - WHT) }); }
    }
    const snaps = p.valueSnaps.filter((s) => s.day).sort((a, b) => a.day.localeCompare(b.day));
    const before = snaps.filter((s) => s.day < from).at(-1);
    const inMonth = snaps.filter((s) => s.day <= to).at(-1);
    if (p.holdings.some((h) => n(h.balance) > 0) && (!before || !inMonth || inMonth.day < from)) snapsOk = false;
    startV += n(before?.mv); endV += n(inMonth?.mv);
    for (const h of p.holdings.filter((x) => n(x.balance) > 0)) {
      const sym = String(h.name || '').toUpperCase();
      const price = n(prices[sym]?.price) || n(h.tradedPrice);
      const r = hold.get(baseSym(sym)) || { symbol: baseSym(sym), qty: 0, cost: 0, mv: 0 };
      r.qty += n(h.balance); r.cost += n(h.totalCost); r.mv += n(h.balance) * price;
      hold.set(r.symbol, r);
    }
  }
  const rows = [...hold.values()].map((r) => ({ ...r, gl: r.mv * (1 - rate / 100) - r.cost })).sort((a, b) => b.mv - a.mv);
  const mv = rows.reduce((s, r) => s + r.mv, 0);
  const cost = rows.reduce((s, r) => s + r.cost, 0);
  return {
    ym, label: monthLabel(ym), from, to,
    realized, fees, bought, sold,
    div: { gross: divGross, wht: divGross * WHT, net: divGross * (1 - WHT), items: divs.sort((a, b) => a.day.localeCompare(b.day)) },
    sells: sells.sort((a, b) => a.date.localeCompare(b.date)),
    value: snapsOk && startV > 0 ? { start: startV, end: endV, change: endV - startV, pct: ((endV - startV) / startV) * 100 } : null,
    now: { mv, cost, gl: mv * (1 - rate / 100) - cost, rows: rows.slice(0, 10), count: rows.length },
    portfolios: ports.map((p) => p.name),
    empty: !rows.length && !sells.length && !divs.length,
  };
}

const h2 = (t) => `<tr><td style="padding:22px 24px 8px;font:700 13px/1.4 Arial,sans-serif;letter-spacing:.06em;color:${GOLD};text-transform:uppercase">${t}</td></tr>`;
const block = (inner) => `<tr><td style="padding:0 24px">${inner}</td></tr>`;
const table = (rows) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font:14px/1.45 Arial,sans-serif;color:${INK}">${rows}</table>`;
const tr = (cells) => `<tr>${cells.map((c, i) => `<td style="padding:7px 0;border-bottom:1px solid #EEF0F3;${i ? 'text-align:right;' : ''}">${c}</td>`).join('')}</tr>`;
const tile = (label, value, color = INK) => `<td style="padding:10px 12px;background:#F7F8FA;border-radius:10px;width:33%;vertical-align:top">
  <div style="font:12px/1.3 Arial,sans-serif;color:${MUTED}">${label}</div><div style="font:700 17px/1.3 Arial,sans-serif;color:${color}">${value}</div></td>`;

/** Pure: report -> { subject, html, text } (tested). */
export function renderMonthly({ name, r, site, unsub, value = null, taxSeason = false }) {
  const subject = `Your ${r.label} portfolio report · SL Market Watch`;
  const p = [];
  const t = [`SL Market Watch · Monthly report · ${r.label}`, ''];
  p.push(`<tr><td style="padding:24px 24px 6px;background:#0B0F14;border-radius:14px 14px 0 0">
    <div style="font:700 22px/1.2 Georgia,serif;color:#D4AF37">SL Market Watch <span style="font:700 11px Arial;color:#0B0F14;background:#D4AF37;border-radius:99px;padding:2px 8px;vertical-align:middle">PREMIUM</span></div>
    <div style="font:13px/1.5 Arial,sans-serif;color:#A3ADBF;padding-bottom:16px">Monthly report · ${esc(r.label)}</div></td></tr>`);
  p.push(`<tr><td style="padding:18px 24px 0;font:15px/1.5 Arial,sans-serif;color:${INK}">Hi ${esc(name || 'there')}, here is your summary for ${esc(r.label)}${r.portfolios.length > 1 ? ` across ${r.portfolios.length} portfolios` : ''}.</td></tr>`);
  p.push(block(`<table role="presentation" width="100%" cellpadding="0" cellspacing="6" style="margin-top:12px"><tr>
    ${tile('Realized profit', signed(r.realized), tone(r.realized))}${tile('Dividends (net)', money(r.div.net), GREEN)}${tile('Fees paid', money(r.fees))}</tr><tr>
    ${tile('Bought', money(r.bought))}${tile('Sold', money(r.sold))}${tile('Value change', r.value ? `${signed(r.value.change)}<div style="font:12px Arial;color:${tone(r.value.change)}">${r.value.pct >= 0 ? '+' : ''}${r.value.pct.toFixed(2)}%</div>` : '<span style="font:12px Arial;color:#6B7280">open the app daily to track</span>', r.value ? tone(r.value.change) : INK)}</tr></table>`));
  t.push(`Realized profit: ${signed(r.realized)}`, `Dividends: gross ${money(r.div.gross)}, WHT ${money(r.div.wht)}, net ${money(r.div.net)}`, `Fees: ${money(r.fees)} · Bought ${money(r.bought)} · Sold ${money(r.sold)}`);
  if (r.value) t.push(`Portfolio value: ${money(r.value.start)} -> ${money(r.value.end)} (${signed(r.value.change)})`);
  t.push('');

  if (r.div.items.length) {
    p.push(h2('Dividends received'));
    p.push(block(table(r.div.items.map((d) => tr([`<b>${esc(d.symbol)}</b> <span style="color:${MUTED}">${esc(d.day)}</span>`, money(d.gross), `net <b>${money(d.net)}</b>`])).join(''))));
  }
  if (r.sells.length) {
    p.push(h2('Shares sold'));
    p.push(block(table(r.sells.slice(0, 15).map((s) => tr([`<b>${esc(baseSym(s.symbol))}</b> <span style="color:${MUTED}">${esc(s.date)} · ${num(s.qty)} @ ${num(s.price)}</span>`, `<span style="color:${tone(s.realized)}">${signed(s.realized)}</span>`])).join(''))));
  }
  if (r.now.rows.length) {
    p.push(h2(`Your holdings today (${r.now.count})`));
    p.push(block(table(tr(['<b>Total value</b>', `<b>${money(r.now.mv)}</b>`, `<span style="color:${tone(r.now.gl)}">${signed(r.now.gl)}</span>`])
      + r.now.rows.map((h) => tr([`<b>${esc(h.symbol)}</b> <span style="color:${MUTED}">${num(h.qty).replace('.00', '')} sh</span>`, money(h.mv), `<span style="color:${tone(h.gl)}">${signed(h.gl)}</span>`])).join(''))));
    t.push(`Holdings value today: ${money(r.now.mv)} (${signed(r.now.gl)} after fees)`, '');
  }
  if (value) {
    const lines = [
      value.alerts && `${value.alerts} price alert${value.alerts === 1 ? '' : 's'} reached`,
      value.news && `${value.news} announcement${value.news === 1 ? '' : 's'} for your shares sent to you`,
      value.summaries && `${value.summaries} AI report summar${value.summaries === 1 ? 'y' : 'ies'}`,
      value.push && `${value.push} evening notification${value.push === 1 ? '' : 's'}`,
      `${value.portfolios} portfolio${value.portfolios === 1 ? '' : 's'} · ${value.alertsSet} price alert${value.alertsSet === 1 ? '' : 's'} watching · ${value.screens} saved screen${value.screens === 1 ? '' : 's'}`,
      'This report, your tax & dividend report and Excel export, ready any time',
    ].filter(Boolean);
    p.push(h2(`Your Premium in ${esc(r.label)}`));
    p.push(block(`<ul style="margin:0;padding-left:18px;font:14px/1.7 Arial,sans-serif;color:${INK}">${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`));
    t.push(`YOUR PREMIUM IN ${r.label.toUpperCase()}:`, ...lines.map((l) => `  - ${l}`), '');
  }
  if (taxSeason) {
    p.push(`<tr><td style="padding:14px 24px 0"><div style="padding:12px 14px;background:#FBF6E6;border-radius:10px;font:14px/1.5 Arial,sans-serif;color:${INK}"><b>Tax year ends 31 March.</b> Your tax &amp; dividend report (dividends, WHT and realized profit for the year) is ready in Premium → Reports.</div></td></tr>`);
    t.push('Tax year ends 31 March: your tax & dividend report is ready in Premium -> Reports.', '');
  }
  p.push(`<tr><td style="padding:26px 24px 8px" align="center">
    <a href="${site}/#pro" style="display:inline-block;background:#D4AF37;color:#0B0F14;font:700 15px Arial,sans-serif;text-decoration:none;padding:12px 26px;border-radius:999px">Open full report (print / PDF)</a></td></tr>`);
  p.push(`<tr><td style="padding:16px 24px 24px;font:12px/1.6 Arial,sans-serif;color:${MUTED}">Based on the records you entered and CSE prices (may be delayed). Dividends count shares held on the XD date for dividends marked Paid; WHT 15% is final tax. Information only, not investment or tax advice.${unsub ? `<br><a href="${unsub}" style="color:${MUTED}">Stop e-mails</a>` : ''}</td></tr>`);
  t.push(`Full report: ${site}/#pro`, '', 'Information only, not investment or tax advice.');
  const html = `<!doctype html><html><body style="margin:0;background:#EEF0F3;padding:16px 8px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:14px">${p.join('')}</table>
    </td></tr></table></body></html>`;
  return { subject, html, text: t.join('\n') };
}
