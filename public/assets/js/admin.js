/**
 * Owner-only Users page (admin.html): lists accounts from GET /api/auth?action=users.
 * The server checks the ADMIN_EMAILS env var; this page only shows what it returns.
 */
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let users = [];

function ago(ms) {
  if (!ms) return '—';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const d = Math.floor(s / 86400);
  return d < 30 ? `${d} day${d > 1 ? 's' : ''} ago` : new Date(ms).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}
const day = (ms) => (ms ? new Date(ms).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');

function card(label, value, sub = '') {
  return `<div class="card"><div class="t-muted" style="font-size:12px;text-transform:uppercase;letter-spacing:.06em">${label}</div>
    <div style="font:700 26px var(--font-mono);margin-top:6px">${value}</div>${sub ? `<div class="hint" style="margin-top:2px">${sub}</div>` : ''}</div>`;
}

function digestCell(u) {
  if (u.digestBy === 'user') return '<span class="t-muted" title="They turned it off in Settings or unsubscribed">Off · their choice</span>';
  const on = u.digest;
  return `<button type="button" class="btn ${on ? '' : 'ghost'}" data-digest-id="${esc(u.id)}" data-on="${on ? '1' : '0'}"
    aria-pressed="${on}" style="min-width:86px;padding:6px 12px">${on ? '<span class="t-pos">●</span> On' : '○ Off'}</button>`;
}

async function toggleDigest(btn) {
  const id = btn.dataset.digestId;
  const on = btn.dataset.on !== '1';
  btn.disabled = true;
  try {
    const res = await fetch('api/auth?action=digest-admin', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'cse-portfolio' },
      body: JSON.stringify({ id, on }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { $('#adminStatus').textContent = data.message || `Could not change it (${res.status}).`; return; }
    const u = users.find((x) => x.id === id);
    await load(); // refreshes the table and the "Daily email on" count
    $('#adminStatus').textContent = `Daily email ${on ? 'on' : 'off'} for ${u?.email || 'this account'}.`;
  } finally {
    btn.disabled = false;
  }
}

function render() {
  const q = ($('#adminSearch').value || '').trim().toLowerCase();
  const list = q ? users.filter((u) => `${u.name} ${u.email}`.toLowerCase().includes(q)) : users;
  const now = Date.now();
  $('#adminRows').innerHTML = list.length ? list.map((u) => {
    const online = u.lastSeen && now - u.lastSeen < 15 * 60_000;
    return `<tr>
      <td style="text-align:left"><b>${esc(u.name || '—')}</b></td>
      <td style="text-align:left">${esc(u.email)}</td>
      <td style="text-align:left">${day(u.createdAt)}</td>
      <td style="text-align:left">${online ? '<span class="t-pos">● Active now</span>' : esc(ago(u.lastSeen))}</td>
      <td>${digestCell(u)}</td></tr>`;
  }).join('') : `<tr><td colspan="5" class="t-muted" style="padding:18px">${q ? 'No match.' : 'No accounts yet.'}</td></tr>`;
}

async function load() {
  const status = $('#adminStatus');
  status.textContent = 'Loading…';
  try {
    const res = await fetch('api/auth?action=users', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { status.innerHTML = 'Please <a href="./">sign in</a> first, then open this page again.'; return; }
    if (!res.ok) { status.textContent = data.message || `Could not load (${res.status}).`; return; }
    users = data.users || [];
    renderTraffic(data.traffic);
    $('#adminSummary').innerHTML = [
      card('Accounts', data.total),
      card('Active now', data.activeNow, 'last 15 minutes'),
      card('Active today', data.active24h, 'last 24 hours'),
      card('Active this week', data.active7d, 'last 7 days'),
      card('Daily email on', data.digest),
    ].join('');
    renderBiz();
    status.textContent = `Updated ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
    render();
  } catch {
    status.textContent = 'Cannot reach the server. Check your connection.';
  }
}

function renderTraffic(t) {
  if (!t) { $('#trafficSummary').innerHTML = ''; return; }
  const n = (v) => Number(v || 0).toLocaleString('en-US');
  $('#trafficSummary').innerHTML = [
    card('<span class="t-pos">●</span> Live now', n(t.liveNow), `${n(t.liveSignedIn)} signed in · ${n(t.liveGuests)} guests`),
    card('Visitors today', n(t.visitorsToday), `${n(t.visitsToday)} visits`),
    card('Last 7 days', n(t.visitors7d), 'unique visitors'),
    card('Last 30 days', n(t.visitors30d), 'unique visitors'),
    card('All time', n(t.visitorsAllTime), `${n(t.visitsAllTime)} visits`),
  ].join('');
  const max = Math.max(1, ...t.daily.map((d) => d.visits));
  $('#trafficChart').innerHTML = t.daily.map((d) => `
    <div title="${esc(d.day)}: ${d.visitors} visitors, ${d.visits} visits" style="flex:1;height:100%;display:flex;align-items:flex-end;position:relative">
      <div style="position:absolute;bottom:0;left:0;right:0;height:${(d.visits / max) * 100}%;background:var(--gold-wash);border:1px solid var(--gold);border-radius:4px 4px 0 0"></div>
      <div style="position:relative;width:100%;height:${(d.visitors / max) * 100}%;background:var(--gold);border-radius:4px 4px 0 0;min-height:${d.visitors ? 2 : 0}px"></div>
    </div>`).join('');
  $('#trafficDays').innerHTML = t.daily.map((d, i) => `<div class="hint" style="flex:1;text-align:center;margin:0;font-size:11px">${i % 2 === 1 || i === 13 ? esc(d.day.slice(8)) : ''}</div>`).join('');
}

async function makeWa() {
  const st = $('#waStatus');
  const btn = $('#waMake');
  btn.disabled = true;
  st.textContent = 'Getting today\'s market data…';
  try {
    const res = await fetch('api/digest?action=wa', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { st.textContent = data.message || `Could not make the post (${res.status}).`; return; }
    $('#waText').value = data.text;
    $('#waCopy').disabled = false;
    st.innerHTML = data.marketOpen
      ? '<b style="color:var(--neg)">The market is still open</b>, so these numbers will change. For the closing summary, make it again after 2:30 pm.'
      : 'Ready. Tap <b>Copy</b>, then <b>Open channel</b> and paste.';
    if (data.archived) loadNote();
  } catch {
    st.textContent = 'Cannot reach the server. Check your connection.';
  } finally {
    btn.disabled = false;
  }
}

async function copyWa() {
  const t = $('#waText');
  try { await navigator.clipboard.writeText(t.value); } catch { t.select(); document.execCommand('copy'); }
  $('#waCopy').textContent = 'Copied ✓';
  setTimeout(() => { $('#waCopy').textContent = 'Copy'; }, 2000);
}

/* ---------- reviews & suggestions ---------- */
let fbItems = [];
const KIND = { suggestion: '💡 Suggestion', review: '⭐ Review', problem: '🐞 Problem' };

async function fbCall(action, body) {
  const res = await fetch(`api/feedback?action=${action}`, {
    method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json', 'X-Requested-With': 'cse-portfolio' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `Request failed (${res.status})`);
  return data;
}

function renderFeedback(meta) {
  const f = $('#fbFilter').value;
  const list = fbItems.filter((i) => (f === 'all' ? true : f === 'unread' ? !i.read : i.kind === f));
  const unread = fbItems.filter((i) => !i.read).length;
  const badge = $('#fbUnread');
  badge.hidden = !unread;
  badge.textContent = unread;
  if (meta) {
    $('#fbSummary').textContent = fbItems.length
      ? `${fbItems.length} message${fbItems.length === 1 ? '' : 's'} · ${unread} unread${meta.avgRating ? ` · average rating ${meta.avgRating} ★ from ${meta.ratings}` : ''}`
      : 'No feedback yet. Visitors can send it from the footer link "Feedback", Settings, or the help chatbot.';
  }
  $('#fbList').innerHTML = list.length ? list.map((i) => `
    <article class="fb-item ${i.read ? '' : 'unread'}" data-id="${esc(i.id)}">
      <div class="fb-top">
        <span class="fb-kind">${KIND[i.kind] || esc(i.kind)}</span>${i.pro ? ' <span class="fb-kind" style="background:#D4AF37;color:#0B0F14">⭐ Pro</span>' : ''}
        ${i.rating ? `<span class="fb-stars" title="${i.rating} of 5">${'★'.repeat(i.rating)}${'☆'.repeat(5 - i.rating)}</span>` : ''}
        <span>${esc(day(i.at))} · ${esc(ago(i.at))}</span>
        <span>${i.userId ? 'Signed-in user' : 'Guest'}${i.name ? ` · ${esc(i.name)}` : ''}${i.page ? ` · on ${esc(i.page)}` : ''}</span>
      </div>
      <p class="fb-msg">${esc(i.message)}</p>
      <div class="fb-actions">
        ${i.email ? `<a class="btn" href="mailto:${esc(i.email)}?subject=${encodeURIComponent('Your feedback on SL Market Watch')}">Reply to ${esc(i.email)}</a>` : '<span class="hint">No email given</span>'}
        <button class="btn" type="button" data-fb-read="${i.read ? 'false' : 'true'}">${i.read ? 'Mark unread' : 'Mark read'}</button>
        <button class="btn" type="button" data-fb-del>Delete</button>
      </div>
    </article>`).join('') : (fbItems.length ? '<p class="hint">Nothing in this view.</p>' : '');
}

async function loadFeedback() {
  try {
    const data = await fbCall('list');
    fbItems = data.items || [];
    renderFeedback(data);
  } catch (e) {
    $('#fbSummary').textContent = e.message;
  }
}

$('#fbFilter').addEventListener('change', () => renderFeedback());
$('#fbAllRead').addEventListener('click', async () => {
  const ids = fbItems.filter((i) => !i.read).map((i) => i.id);
  if (!ids.length) return;
  try { await fbCall('mark', { ids, read: true }); fbItems.forEach((i) => { i.read = true; }); renderFeedback({}); loadFeedback(); } catch (e) { alert(e.message); }
});
$('#fbList').addEventListener('click', async (e) => {
  const item = e.target.closest('.fb-item');
  if (!item) return;
  const id = item.dataset.id;
  const it = fbItems.find((x) => x.id === id);
  try {
    if (e.target.closest('[data-fb-read]')) {
      const read = e.target.closest('[data-fb-read]').dataset.fbRead === 'true';
      await fbCall('mark', { id, read });
      it.read = read;
      renderFeedback();
    } else if (e.target.closest('[data-fb-del]')) {
      if (!confirm('Delete this message permanently?')) return;
      await fbCall('delete', { id });
      fbItems = fbItems.filter((x) => x.id !== id);
      renderFeedback();
      loadFeedback();
    }
  } catch (err) { alert(err.message); }
});
loadFeedback();

let noteDay = '';
async function loadNote() {
  try {
    const res = await fetch('api/market?action=note', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { $('#noteStatus').textContent = data.message || ''; return; }
    noteDay = data.day;
    $('#noteText').value = data.note || '';
    const c = data.crossings;
    $('#crossValue').value = c?.value ? +(c.value / 1e6).toFixed(2) : '';
    $('#crossSym').value = c?.largestSymbol || '';
    $('#crossLargest').value = c?.largestValue ? +(c.largestValue / 1e6).toFixed(2) : '';
    $('#noteLink').href = `market/${data.day}`;
    $('#noteStatus').textContent = `For ${data.day}.`;
  } catch { /* offline */ }
}

async function saveNote() {
  const st = $('#noteStatus');
  st.textContent = 'Saving…';
  try {
    const res = await fetch('api/market?action=note', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'cse-portfolio', Accept: 'application/json' },
      body: JSON.stringify({
        day: noteDay || undefined,
        note: $('#noteText').value,
        crossings: {
          value: Number($('#crossValue').value || 0) * 1e6,
          largestSymbol: $('#crossSym').value.trim(),
          largestValue: Number($('#crossLargest').value || 0) * 1e6,
        },
      }),
    });
    const data = await res.json().catch(() => ({}));
    st.textContent = res.ok ? `Saved for ${data.day} ✓` : (data.message || `Could not save (${res.status}).`);
  } catch { st.textContent = 'Cannot reach the server.'; }
}

async function uploadCrossingsPdf(e) {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const st = $('#crossPdfStatus');
  if (file.size > 700 * 1024) { st.textContent = 'This file is too large (max 700 KB).'; return; }
  st.textContent = 'Reading the report…';
  try {
    const b64 = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(new Error('Could not read the file.'));
      r.readAsDataURL(file);
    });
    const res = await fetch('api/market?action=crossings-pdf', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'cse-portfolio', Accept: 'application/json' },
      body: JSON.stringify({ pdf: b64 }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { st.textContent = data.message || `Could not read the report (${res.status}).`; return; }
    const c = data.crossings;
    if (data.day === noteDay || !noteDay) {
      $('#crossValue').value = +(c.value / 1e6).toFixed(2);
      $('#crossSym').value = c.largestSymbol;
      $('#crossLargest').value = +(c.largestValue / 1e6).toFixed(2);
    }
    // Rebuild the WhatsApp post right away so it includes the crossings.
    const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    if (data.day === today) makeWa();
    const top = c.items.slice(0, 3).map((x) => `${x.symbol.split('.')[0]} Rs ${(x.value / 1e6).toFixed(1)} mn`).join(', ');
    st.innerHTML = `✓ Saved for <b>${data.day}</b>: ${c.items.length} crossing${c.items.length === 1 ? '' : 's'}, total Rs ${(c.value / 1e6).toFixed(1)} mn (${top}).`
      + (data.skipped?.length ? ` <b style="color:var(--neg)">Could not read ${data.skipped.length} row${data.skipped.length === 1 ? '' : 's'}: ${data.skipped.map((x) => x.split('.')[0]).join(', ')}. Please send this PDF to be checked.</b>` : '')
      + (noteDay && data.day < noteDay ? ` <b style="color:var(--neg)">This report is for an earlier day than the latest market page (${noteDay}).</b>` : ' The WhatsApp post below is being updated.');
  } catch (err) {
    st.textContent = err.message || 'Upload failed.';
  }
}

$('#crossPdf').addEventListener('change', uploadCrossingsPdf);
$('#noteSave').addEventListener('click', saveNote);
loadNote();
$('#waMake').addEventListener('click', makeWa);
$('#waCopy').addEventListener('click', copyWa);
$('#adminSearch').addEventListener('input', render);
$('#adminRows').addEventListener('click', (e) => { const b = e.target.closest('[data-digest-id]'); if (b) toggleDigest(b); });
// keep "Live now" fresh while the page is open
setInterval(() => { if (document.visibilityState === 'visible') { load(); loadFeedback(); } }, 30_000);
$('#adminRefresh').addEventListener('click', load);
load();

/* ---------- premium payments ---------- */
const PLAN_LABEL = { month: '1 month · Rs 300', year: '1 year · Rs 3,000' };
let premData = null;

async function premCall(action, body) {
  const res = await fetch(`api/premium?action=${action}`, {
    method: body ? 'POST' : 'GET', credentials: 'same-origin', cache: 'no-store',
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json', 'X-Requested-With': 'cse-portfolio' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `Request failed (${res.status})`);
  return data;
}

const untilTxt = (ms) => (ms ? new Date(ms).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');

function renderPremium() {
  const d = premData;
  if (!d) return;
  const badge = $('#premPending');
  badge.hidden = !d.pending;
  badge.textContent = d.pending;
  $('#premSummary').innerHTML = `${d.active} active member${d.active === 1 ? '' : 's'} · ${d.pending} payment${d.pending === 1 ? '' : 's'} to check.`
    + ' Check your HNB statement for the amount and the <b>SLMW-…</b> reference, then press Approve.';
  const reqs = d.requests.filter((r) => r.status === 'pending').concat(d.requests.filter((r) => r.status !== 'pending').slice(0, 10));
  $('#premReqs').innerHTML = reqs.length ? reqs.map((r) => `
    <article class="fb-item ${r.status === 'pending' ? 'unread' : ''}" data-req="${esc(r.id)}">
      <div class="fb-top">
        <span class="fb-kind">${r.status === 'pending' ? '⏳ To check' : r.status === 'approved' ? '✓ Approved' : '✕ Rejected'}</span>
        <span>${esc(PLAN_LABEL[r.plan] || r.plan)}</span>
        <span>sent ${esc(ago(r.at))}</span>
      </div>
      <p class="fb-msg"><b>${esc(r.name || r.email)}</b> (${esc(r.email)}) paid <b>Rs ${Number(r.amount).toLocaleString('en-LK')}</b> on <b>${esc(r.paidOn)}</b> · reference <b>${esc(r.ref)}</b>${r.note ? `\n${esc(r.note)}` : ''}${r.until ? `\nPremium until ${esc(untilTxt(r.until))}` : ''}</p>
      ${r.receipt ? '<div class="fb-actions"><button class="btn" type="button" data-prem-rcpt>🧾 View receipt</button></div>' : '<p class="hint">No receipt attached (older notice).</p>'}
      ${r.status === 'rejected' ? `<div class="fb-actions"><button class="btn" type="button" data-prem-ok>Payment arrived · Approve now</button></div>` : ''}
      ${r.status === 'pending' ? `<div class="fb-actions">
        <button class="btn primary" type="button" data-prem-ok>Approve (${esc(PLAN_LABEL[r.plan]?.split(' ·')[0] || '')})</button>
        <button class="btn" type="button" data-prem-no>Not received</button>
        <a class="btn" href="mailto:${esc(r.email)}?subject=${encodeURIComponent('Your SL Market Watch Premium')}">Email</a>
      </div>` : ''}
    </article>`).join('') : '<p class="hint">No payment notices yet. Users send one from Premium → "I\'ve paid".</p>';
  const now = Date.now();
  $('#premUsers').innerHTML = d.users.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th class="left">Account</th><th>Until</th><th></th></tr></thead><tbody>${
    d.users.map((u) => `<tr><td class="left">${esc(u.name || '')} <span class="hint">${esc(u.email)}</span></td>
      <td class="${u.until > now ? 't-pos' : 't-muted'}">${esc(untilTxt(u.until))}${u.until > now ? '' : ' (ended)'}</td>
      <td>${u.until > now ? `<button class="btn" type="button" data-prem-end="${esc(u.id)}">End</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`
    : '<p class="hint">No premium members yet.</p>';
}

async function loadPremium() {
  try { premData = await premCall('list'); renderPremium(); renderBiz(); } catch (e) { $('#premSummary').textContent = e.message; }
}

/** Business at a glance: accounts, members, money in, renewals coming up. */
function renderBiz() {
  const d = premData;
  if (!d) return;
  const now = Date.now();
  const ym = (ms) => new Date(ms + 5.5 * 3600000).toISOString().slice(0, 7); // Sri Lanka month
  const thisMonth = ym(now);
  const approved = d.requests.filter((r) => r.status === 'approved');
  const sum = (list) => list.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const monthRev = sum(approved.filter((r) => ym(r.handledAt || r.at) === thisMonth));
  const lastRev = sum(approved.filter((r) => ym(r.handledAt || r.at) === ym(new Date(thisMonth + '-01T00:00:00Z').getTime() - 86400000)));
  const due = d.users.filter((u) => u.until > now && u.until - now <= 14 * 86400000).sort((a, b) => a.until - b.until);
  const ended = d.users.filter((u) => u.until <= now && now - u.until <= 30 * 86400000);
  const newWeek = users.filter((u) => now - (u.createdAt || 0) <= 7 * 86400000).length;
  const rs = (n) => `Rs ${Math.round(n).toLocaleString('en-US')}`;
  $('#bizSummary').innerHTML = [
    card('Accounts', users.length || '—', `+${newWeek} in the last 7 days`),
    card('Premium active', d.active, `${d.pending} payment${d.pending === 1 ? '' : 's'} to check`),
    card('Revenue this month', rs(monthRev), `last month ${rs(lastRev)}`),
    card('Revenue all time', rs(sum(approved)), `${approved.length} approved payment${approved.length === 1 ? '' : 's'}`),
    card('Renewals due', due.length, `next 14 days · ${ended.length} ended in last 30 days`),
  ].join('');
  const left = (u) => Math.max(0, Math.ceil((u.until - now) / 86400000));
  $('#bizDue').innerHTML = due.length || ended.length ? `<p class="hint" style="margin:0 0 10px">${[
    ...due.map((u) => `⏳ <b>${esc(u.name || u.email)}</b> ends ${esc(untilTxt(u.until))} (${left(u)} day${left(u) === 1 ? '' : 's'})`),
    ...ended.map((u) => `✕ <b>${esc(u.name || u.email)}</b> ended ${esc(untilTxt(u.until))}`),
  ].join('<br>')}<br><span class="t-muted">Members get reminder e-mails automatically 7 days and 1–2 days before, and on the day it ends.</span></p>` : '';
}

$('#premReqs').addEventListener('click', async (e) => {
  const item = e.target.closest('[data-req]');
  if (!item) return;
  const reqId = item.dataset.req;
  try {
    if (e.target.closest('[data-prem-rcpt]')) {
      const { image } = await premCall(`receipt&id=${encodeURIComponent(reqId)}`);
      showReceipt(image);
      return;
    }
    if (e.target.closest('[data-prem-ok]')) {
      const r = await premCall('grant', { reqId });
      alert(`Premium is on until ${untilTxt(r.until)}.${r.mailed ? '\nA welcome e-mail was sent to them.' : '\n(No e-mail sent: e-mail is not set up. You can use the Email button.)'}${r.referrer ? `\nInvited by ${r.referrer}: both got 1 free month.` : ''}`);
    } else if (e.target.closest('[data-prem-no]')) {
      if (!confirm('Mark this payment as not received? Premium will not be activated.')) return;
      await premCall('grant', { reqId, reject: true });
    } else return;
    loadPremium();
  } catch (err) { alert(err.message); }
});
$('#premUsers').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-prem-end]');
  if (!b || !confirm('End Premium for this account now?')) return;
  try { await premCall('grant', { userId: b.dataset.premEnd, revoke: true }); loadPremium(); } catch (err) { alert(err.message); }
});
$('#premManual').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const r = await premCall('grant', { email: $('#premEmail').value.trim(), months: Number($('#premMonths').value) });
    alert(`Premium is on until ${untilTxt(r.until)}.${r.mailed ? '\nA confirmation e-mail was sent to them.' : ''}`);
    $('#premEmail').value = '';
    loadPremium();
  } catch (err) { alert(err.message); }
});
$('#premRefresh').addEventListener('click', loadPremium);

/** Full-screen receipt viewer (click or Esc to close). */
function showReceipt(src) {
  const wrap = document.createElement('div');
  wrap.className = 'rcpt-view';
  wrap.setAttribute('role', 'dialog');
  wrap.setAttribute('aria-label', 'Payment receipt');
  wrap.innerHTML = '<img alt="Payment receipt"><p>Click anywhere or press Esc to close</p>';
  wrap.querySelector('img').src = src;
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  wrap.addEventListener('click', close);
  document.addEventListener('keydown', onKey);
  document.body.append(wrap);
}
loadPremium();

/* ---------- phone notifications (VAPID keys, one-time) ---------- */
(async function pushSetup() {
  const st = document.getElementById('pushState');
  if (!st) return;
  try {
    const r = await fetch('api/digest?action=push-key', { credentials: 'same-origin', headers: { Accept: 'application/json', 'X-Requested-With': 'cse-portfolio' } }).then((x) => x.json());
    st.textContent = r.ready ? '· ✓ set up' : '· not set up yet';
    if (!r.ready) document.getElementById('pushSetup').open = true;
  } catch { st.textContent = ''; }
  document.getElementById('pushKeysOut').addEventListener('focusin', (e) => e.target.select?.());
  document.getElementById('pushKeysBtn').addEventListener('click', async () => {
    const out = document.getElementById('pushKeysOut');
    try {
      const r = await fetch('api/digest?action=push-keys-new', { credentials: 'same-origin', headers: { Accept: 'application/json', 'X-Requested-With': 'cse-portfolio' } }).then((x) => x.json());
      if (!r.publicKey) throw new Error(r.message || 'Failed');
      const row = (name, val) => `<div style="margin:6px 0"><b>${name}</b><input class="search full mono" readonly value="${val}" style="width:100%;font-size:12px"></div>`;
      out.innerHTML = (r.ready ? '<p class="hint" style="color:var(--neg)">Keys are already set. Making new ones means every device must turn notifications on again.</p>' : '')
        + row('VAPID_PUBLIC_KEY', r.publicKey) + row('VAPID_PRIVATE_KEY', r.privateKey);
    } catch (e) { out.textContent = e.message; }
  });
})();
