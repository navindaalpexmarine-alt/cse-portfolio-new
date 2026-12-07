/**
 * Read-only shared portfolio page (share.html?t=<token>).
 * Data: /api/premium?action=shared (no e-mail, no transactions) + live CSE prices.
 */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const f2 = (n) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const f0 = (n) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 0 });
const tone = (n) => (n >= 0 ? 't-pos' : 't-neg');
const pct = (n) => `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(2)}%`;
const card = (l, v, cls = '') => `<div class="card"><div class="label">${l}</div><div class="value ${cls}">${v}</div></div>`;

async function main() {
  const t = new URLSearchParams(location.search).get('t') || '';
  let d;
  try {
    const r = await fetch(`api/premium?action=shared&t=${encodeURIComponent(t)}`, { cache: 'no-store' });
    d = await r.json();
    if (!r.ok) throw new Error(d.message || 'Not available');
  } catch (e) {
    $('#shTitle').textContent = 'Link not available';
    $('#shSub').textContent = e.message;
    return;
  }
  let prices = {};
  try {
    const r = await fetch('api/cse?endpoint=tradeSummary');
    const j = await r.json();
    (j.reqTradeSummery || []).forEach((x) => { prices[String(x.symbol).toUpperCase()] = Number(x.price) || 0; });
  } catch { prices = {}; }
  const rate = Number(d.commissionRate) || 1.12;
  $('#shTitle').textContent = d.portfolio || 'Shared portfolio';
  $('#shSub').textContent = `${d.owner ? `Shared by ${d.owner} · ` : ''}${d.holdings.length} share${d.holdings.length === 1 ? '' : 's'} · ${d.hide ? 'amounts hidden by the owner' : 'live values'}`;
  document.title = `${d.portfolio || 'Shared portfolio'} · SL Market Watch`;
  const rows = d.holdings.map((h) => {
    const price = prices[String(h.name).toUpperCase()] || Number(h.lastPrice) || 0;
    const glPct = h.avgPrice && price ? ((price * (1 - rate / 100)) / h.avgPrice - 1) * 100 : null;
    const mv = h.balance != null ? h.balance * price : null;
    return { ...h, price, glPct, mv, gl: mv != null && price ? mv * (1 - rate / 100) - h.totalCost : null };
  });
  if (d.hide) {
    $('#shHead').innerHTML = '<tr><th class="left">Share</th><th>Weight</th><th>Avg price</th><th>Market</th><th>Gain %</th></tr>';
    $('#shBody').innerHTML = rows.sort((a, b) => b.weight - a.weight).map((r) => `<tr><td class="left"><b>${esc(r.name.split('.')[0])}</b></td>
      <td>${(r.weight * 100).toFixed(1)}%</td><td>${f2(r.avgPrice)}</td><td>${r.price ? f2(r.price) : '—'}</td>
      <td class="${r.glPct == null ? '' : tone(r.glPct)}">${r.glPct == null ? '—' : pct(r.glPct)}</td></tr>`).join('');
    const w = rows.filter((r) => r.glPct != null).reduce((s, r) => s + r.weight * r.glPct, 0);
    $('#shSum').innerHTML = card('Shares', rows.length) + card('Weighted gain', pct(w), tone(w));
    return;
  }
  const priced = rows.filter((r) => r.price > 0);
  const mv = priced.reduce((s, r) => s + (r.mv || 0), 0);
  const cost = priced.reduce((s, r) => s + r.totalCost, 0);
  const gl = mv * (1 - rate / 100) - cost;
  $('#shSum').innerHTML = card('Market value', `Rs ${f2(mv)}`) + card('Total cost', `Rs ${f2(cost)}`)
    + card('Gain / loss (after fees)', `${gl >= 0 ? '+' : '−'}Rs ${f2(Math.abs(gl))}`, gl >= 0 ? 'pos' : 'neg') + card('Return', cost ? pct((gl / cost) * 100) : '—', gl >= 0 ? 'pos' : 'neg');
  $('#shHead').innerHTML = '<tr><th class="left">Share</th><th>Qty</th><th>Avg</th><th>Cost</th><th>Market</th><th>Value</th><th>Gain / loss</th><th>%</th></tr>';
  $('#shBody').innerHTML = rows.sort((a, b) => (b.mv || 0) - (a.mv || 0)).map((r) => `<tr><td class="left"><b>${esc(r.name.split('.')[0])}</b></td>
    <td>${f0(r.balance)}</td><td>${f2(r.avgPrice)}</td><td>${f2(r.totalCost)}</td><td>${r.price ? f2(r.price) : '—'}</td><td>${r.price ? f2(r.mv) : '—'}</td>
    <td class="${r.gl == null ? '' : tone(r.gl)}">${r.gl == null ? '—' : `${r.gl >= 0 ? '+' : '−'}${f2(Math.abs(r.gl))}`}</td>
    <td class="${r.glPct == null ? '' : tone(r.glPct)}">${r.glPct == null ? '—' : pct(r.glPct)}</td></tr>`).join('');
}
main();
