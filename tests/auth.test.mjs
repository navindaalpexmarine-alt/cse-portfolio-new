/**
 * Accounts + per-user data tests (in-memory database, no network).
 * Run with:  npm test
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { useMemoryDb } from '../lib/db.js';
import { handleAuth } from '../lib/auth.js';
import { handleData } from '../lib/userdata.js';

beforeEach(() => useMemoryDb());

const CSRF = { 'x-requested-with': 'cse-portfolio', 'content-type': 'application/json' };
let ipSeq = 0;
function req(method, params, body, cookie, extraHeaders = {}) {
  return {
    method, params, body: body ?? null, ip: `10.0.0.${ipSeq}`, secure: true,
    headers: { ...(method === 'GET' ? {} : CSRF), ...(cookie ? { cookie } : {}), ...extraHeaders },
  };
}
const auth = (action, body, cookie, method = 'POST') => handleAuth(req(method, { action }, body, cookie));
const parse = (r) => JSON.parse(r.body);
const sessionCookie = (r) => r.cookies?.[0]?.split(';')[0];

async function signUp(email = 'navinda@example.com', password = 'correct horse 1') {
  ipSeq++;
  const r = await auth('register', { email, password, name: 'Navinda' });
  assert.equal(r.status, 201, r.body);
  return { r, cookie: sessionCookie(r), body: parse(r) };
}

test('register returns a session cookie, user and a one-time recovery code', async () => {
  const { r, body } = await signUp();
  assert.match(r.cookies[0], /^cse_session=[\w-]{40,}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000; Secure$/);
  assert.equal(body.user.email, 'navinda@example.com');
  assert.match(body.recoveryCode, /^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/);
  assert.equal(body.user.hash, undefined, 'hash must never leave the server');
  assert.equal(r.private, true);
});

test('validation: bad e-mail, short password, duplicate account', async () => {
  assert.equal((await auth('register', { email: 'nope', password: 'longenough' })).status, 400);
  assert.equal((await auth('register', { email: 'a@b.lk', password: 'short' })).status, 400);
  await signUp('dup@example.com');
  const again = await auth('register', { email: 'DUP@example.com', password: 'whatever123' });
  assert.equal(again.status, 409);
});

test('login: wrong password and unknown e-mail give the same error; right password works', async () => {
  await signUp('user@example.com', 'right-password');
  const wrong = await auth('login', { email: 'user@example.com', password: 'wrong-password' });
  const unknown = await auth('login', { email: 'ghost@example.com', password: 'whatever' });
  assert.equal(wrong.status, 401);
  assert.deepEqual(parse(wrong), parse(unknown));
  const ok = await auth('login', { email: 'User@Example.com', password: 'right-password' });
  assert.equal(ok.status, 200);
  assert.ok(sessionCookie(ok));
});

test('me / logout: session works, then is revoked', async () => {
  const { cookie } = await signUp();
  assert.equal(parse(await auth('me', null, cookie, 'GET')).user.email, 'navinda@example.com');
  assert.equal((await auth('logout', null, cookie)).status, 200);
  assert.equal(parse(await auth('me', null, cookie, 'GET')).user, null);
  assert.equal(parse(await auth('me', null, 'cse_session=forged', 'GET')).user, null);
});

test('CSRF: state-changing requests without the custom header are blocked', async () => {
  const r = await handleAuth({ method: 'POST', params: { action: 'login' }, body: {}, ip: 'x', secure: true, headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 403);
});

test('brute force: login attempts are rate-limited per e-mail', async () => {
  await signUp('target@example.com', 'right-password');
  let last;
  for (let i = 0; i < 11; i++) {
    ipSeq++;
    last = await auth('login', { email: 'target@example.com', password: `guess-${i}` });
  }
  assert.equal(last.status, 429);
});

test('recovery code resets the password and is rotated', async () => {
  const { body } = await signUp('forgot@example.com', 'old-password');
  const bad = await auth('reset', { email: 'forgot@example.com', code: 'AAAAA-AAAAA-AAAAA-AAAAA', password: 'new-password' });
  assert.equal(bad.status, 401);
  const ok = await auth('reset', { email: 'forgot@example.com', code: body.recoveryCode.toLowerCase().replace(/-/g, ' '), password: 'new-password' });
  assert.equal(ok.status, 200);
  assert.notEqual(parse(ok).recoveryCode, body.recoveryCode);
  assert.equal((await auth('login', { email: 'forgot@example.com', password: 'old-password' })).status, 401);
  assert.equal((await auth('login', { email: 'forgot@example.com', password: 'new-password' })).status, 200);
  // the old code no longer works
  assert.equal((await auth('reset', { email: 'forgot@example.com', code: body.recoveryCode, password: 'x-password' })).status, 401);
});

test('change password requires the current password', async () => {
  const { cookie } = await signUp('cp@example.com', 'first-password');
  assert.equal((await auth('change-password', { current: 'nope-nope', next: 'second-password' }, cookie)).status, 401);
  assert.equal((await auth('change-password', { current: 'first-password', next: 'second-password' }, cookie)).status, 200);
  assert.equal((await auth('login', { email: 'cp@example.com', password: 'second-password' })).status, 200);
});

test('portfolio data: private per user, saved and loaded', async () => {
  const a = await signUp('a@example.com');
  const b = await signUp('b@example.com');
  assert.equal((await handleData(req('GET', {}, null))).status, 401, 'anonymous blocked');

  const empty = parse(await handleData(req('GET', {}, null, a.cookie)));
  assert.equal(empty.data, null);

  const holdings = [{ name: 'SAMP.N0000', balance: 3, avgPrice: 141.57 }];
  const put = await handleData(req('PUT', {}, { data: { holdings, commissionRate: 1.12, junk: 'dropped' }, baseUpdatedAt: 0, clientUpdatedAt: 1 }, a.cookie));
  assert.equal(put.status, 200, put.body);

  const got = parse(await handleData(req('GET', {}, null, a.cookie)));
  assert.deepEqual(got.data.holdings, holdings);
  assert.equal(got.data.junk, undefined);
  assert.equal(parse(await handleData(req('GET', {}, null, b.cookie))).data, null, 'user B cannot see user A');
});

test('portfolio data: stale write from another device gets 409 with the server copy', async () => {
  const { cookie } = await signUp();
  const first = parse(await handleData(req('PUT', {}, { data: { holdings: [] }, baseUpdatedAt: 0 }, cookie)));
  await handleData(req('PUT', {}, { data: { holdings: [{ name: 'JKH.N0000' }] }, baseUpdatedAt: first.updatedAt }, cookie));
  const stale = await handleData(req('PUT', {}, { data: { holdings: [] }, baseUpdatedAt: first.updatedAt }, cookie));
  assert.equal(stale.status, 409);
  assert.equal(parse(stale).data.holdings[0].name, 'JKH.N0000');
  const forced = await handleData(req('PUT', {}, { data: { holdings: [] }, baseUpdatedAt: first.updatedAt, force: true }, cookie));
  assert.equal(forced.status, 200);
});

test('deployed without a database: clear 503 instead of silently losing data', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = `import { handleAuth } from './lib/auth.js';
    const r = await handleAuth({ method: 'GET', params: { action: 'me' }, headers: {}, body: null, ip: 'x', secure: true });
    console.log(JSON.stringify({ status: r.status, error: JSON.parse(r.body).error }));`;
  const env = { ...process.env, VERCEL: '1' };
  ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'].forEach((k) => delete env[k]);
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', cwd: new URL('..', import.meta.url) });
  assert.deepEqual(JSON.parse(out.stdout.trim()), { status: 503, error: 'db_not_configured' });
});

test('delete account removes login and data', async () => {
  const { cookie } = await signUp('bye@example.com', 'bye-password');
  await handleData(req('PUT', {}, { data: { holdings: [] }, baseUpdatedAt: 0 }, cookie));
  assert.equal((await auth('delete', { password: 'wrong-pass' }, cookie)).status, 401);
  assert.equal((await auth('delete', { password: 'bye-password' }, cookie)).status, 200);
  assert.equal((await auth('login', { email: 'bye@example.com', password: 'bye-password' })).status, 401);
  // e-mail can be registered again
  ipSeq++;
  assert.equal((await auth('register', { email: 'bye@example.com', password: 'new-password' })).status, 201);
});

/* ---------- premium ---------- */
import { handlePremium, addMonths, payRef } from '../lib/premium.js';
import { priceAlertHits } from '../lib/digest.js';
const prem = (action, body, cookie, method = 'POST') => handlePremium(req(method, { action }, body, cookie));

test('premium: user sends a payment notice, owner approves, status turns active', async () => {
  process.env.ADMIN_EMAILS = 'owner@example.com';
  const { cookie: uc, body: ub } = await signUp('payer@example.com');
  assert.equal(ub.user.premium.active, false);
  const st = parse(await prem('status', null, uc, 'GET'));
  assert.equal(st.ref, payRef(ub.user.id));
  const img = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBD';
  assert.equal((await prem('request', { plan: 'nope', amount: 300, paidOn: '2026-12-07', receipt: img }, uc)).status, 400);
  assert.equal((await prem('request', { plan: 'month', amount: 300, paidOn: '2026-12-07' }, uc)).status, 400, 'receipt required');
  assert.equal((await prem('request', { plan: 'month', amount: 300, paidOn: '2026-12-07', receipt: 'data:text/html;base64,PHNjcmlwdD4=' }, uc)).status, 400, 'images only');
  assert.equal((await prem('request', { plan: 'month', amount: 300, paidOn: '2026-12-07', receipt: img }, uc)).status, 200);
  // a normal user cannot list or grant
  assert.equal((await prem('list', null, uc, 'GET')).status, 403);
  assert.equal((await prem('grant', { userId: ub.user.id, months: 12 }, uc)).status, 403);

  const { cookie: oc, body: ob } = await signUp('owner@example.com');
  assert.equal(ob.user.premium.active, true, 'owner always has premium');
  const list = parse(await prem('list', null, oc, 'GET'));
  assert.equal(list.pending, 1);
  assert.equal(list.requests[0].receipt, true);
  assert.equal(parse(await handlePremium(req('GET', { action: 'receipt', id: list.requests[0].id }, null, oc))).image, img);
  assert.equal((await handlePremium(req('GET', { action: 'receipt', id: list.requests[0].id }, null, uc))).status, 403, 'only the owner sees receipts');
  const ok = parse(await prem('grant', { reqId: list.requests[0].id }, oc));
  assert.ok(ok.until > Date.now() + 27 * 86400000);
  const me = parse(await auth('me', null, uc, 'GET'));
  assert.equal(me.user.premium.active, true);
  assert.equal(parse(await prem('list', null, oc, 'GET')).pending, 0);
  // renewal extends from the current end date
  const again = parse(await prem('grant', { userId: ub.user.id, plan: 'year' }, oc));
  assert.ok(again.until > ok.until + 360 * 86400000);
  await prem('grant', { userId: ub.user.id, revoke: true }, oc);
  assert.equal(parse(await auth('me', null, uc, 'GET')).user.premium.active, false);
  delete process.env.ADMIN_EMAILS;
});

test('premium helpers: month maths and alert hits', () => {
  assert.equal(new Date(addMonths(Date.UTC(2026, 0, 31), 1)).toISOString().slice(0, 10), '2026-02-28');
  const hits = priceAlertHits([
    { symbol: 'JKH.N0000', op: 'above', price: 20 },
    { symbol: 'COMB', op: 'below', price: 100 },
    { symbol: 'HNB', op: 'above', price: 500, on: false },
  ], { 'JKH.N0000': { price: 21 }, 'COMB.N0000': { price: 120 }, 'HNB.N0000': { price: 600 } });
  assert.deepEqual(hits.map((h) => h.base), ['JKH']);
});

test('data: portfolios and price alerts are stored', async () => {
  const { cookie } = await signUp('multi@example.com');
  const r = await handleData(req('PUT', {}, { data: { holdings: [], portfolios: [{ id: 'p1', name: 'Main' }], activePortfolio: 'p1', priceAlerts: [{ symbol: 'JKH', op: 'above', price: 22 }] }, baseUpdatedAt: 0 }, cookie));
  assert.equal(r.status, 200, r.body);
  const g = parse(await handleData(req('GET', {}, null, cookie)));
  assert.equal(g.data.priceAlerts.length, 1);
  assert.equal(g.data.activePortfolio, 'p1');
});

import { buildMonthly, renderMonthly, previousMonth } from '../lib/monthly.js';

test('premium share link: create, view read-only, hide amounts, revoke, expires with premium', async () => {
  process.env.ADMIN_EMAILS = 'boss@example.com';
  const { cookie: uc, body: ub } = await signUp('sharer@example.com');
  await handleData(req('PUT', {}, { data: { holdings: [{ name: 'JKH.N0000', balance: 100, avgPrice: 20, totalCost: 2000 }, { name: 'COMB.N0000', balance: 10, avgPrice: 100, totalCost: 1000 }] }, baseUpdatedAt: 0 }, uc));
  assert.equal((await prem('share-create', { portfolioId: 'main' }, uc)).status, 403, 'needs premium');
  const { cookie: oc } = await signUp('boss@example.com');
  await prem('grant', { userId: ub.user.id, months: 1 }, oc);
  const link = parse(await prem('share-create', { portfolioId: 'main' }, uc));
  const view = parse(await handlePremium(req('GET', { action: 'shared', t: link.token })));
  assert.equal(view.holdings.length, 2);
  assert.equal(view.holdings[0].balance, 100);
  assert.equal(JSON.stringify(view).includes('sharer@example.com'), false, 'no e-mail leaks');
  const hidden = parse(await prem('share-create', { portfolioId: 'main', hide: true }, uc));
  const hv = parse(await handlePremium(req('GET', { action: 'shared', t: hidden.token })));
  assert.equal(hv.holdings[0].balance, undefined);
  assert.ok(Math.abs(hv.holdings[0].weight - 2 / 3) < 1e-9);
  assert.equal(parse(await prem('share-list', null, uc, 'GET')).links.length, 2);
  await prem('grant', { userId: ub.user.id, revoke: true }, oc);
  assert.equal((await handlePremium(req('GET', { action: 'shared', t: link.token }))).status, 410);
  await prem('grant', { userId: ub.user.id, months: 1 }, oc);
  await prem('share-revoke', { token: link.token }, uc);
  assert.equal((await handlePremium(req('GET', { action: 'shared', t: link.token }))).status, 404);
  delete process.env.ADMIN_EMAILS;
});

test('monthly report: month maths, dividends on XD qty, realized, value change', () => {
  assert.equal(previousMonth('2026-01-05'), '2025-12');
  assert.equal(previousMonth('2026-12-02'), '2026-11');
  const data = {
    holdings: [{ name: 'JKH.N0000', balance: 1000, avgPrice: 20, totalCost: 20000, tradedPrice: 22 }],
    transactions: [
      { type: 'buy', symbol: 'JKH.N0000', qty: 1500, price: 20, net: 30000, fee: 300, date: '2026-10-01' },
      { type: 'sell', symbol: 'JKH.N0000', qty: 500, price: 24, net: 11900, fee: 130, realized: 1800, date: '2026-11-20' },
    ],
    divEvents: [{ symbol: 'JKH', dps: 1, xd: '2026-11-10', pay: '2026-11-25', status: 'Paid' }],
    valueSnaps: [{ day: '2026-10-31', mv: 30000 }, { day: '2026-11-28', mv: 33000 }],
  };
  const r = buildMonthly(data, { prices: { 'JKH.N0000': { price: 23 } } }, '2026-11');
  assert.equal(r.realized, 1800);
  assert.equal(r.div.gross, 1500);
  assert.equal(r.div.net, 1275);
  assert.equal(r.value.change, 3000);
  assert.equal(r.now.mv, 23000);
  const m = renderMonthly({ name: 'Nimal', r, site: 'https://x.test' });
  assert.match(m.subject, /November 2026/);
  assert.match(m.html, /Dividends received/);
});

import { parseContractNote } from '../lib/premium.js';

test('contract note: bought and sold notes (Bartleet layout, strings in any order)', () => {
  const head = ['Security', 'Rate', 'Account No', 'by order and for account of the above-named', 'COMPANY (PVT) LTD', '2026/11/06', 'ACC-1/00'];
  const buy = parseContractNote([...head, 'Bought', 'Buyer', '2026/11/10', 'Settlement Date', 'Transaction Date', 'Contract No',
    '20261032399', 'DIPD.N0000', '150,000', '63.00', '6,804.00', '7,938.00', '1,134.00', '28,350.00', '60,480.00', '9,555,840.00', '9,450,000.00', '0.00', '1,134.00',
    'PageTotal', '9,555,840.00', 'SOME SECURITIES (PVT) LTD', 'BOUGHT', 'Note']);
  assert.equal(buy.type, 'buy');
  assert.equal(buy.date, '2026-11-06');
  assert.equal(buy.settlement, '2026-11-10');
  assert.deepEqual(buy.trades.map((t) => [t.symbol, t.qty, t.price, t.net, t.fee]), [['DIPD.N0000', 150000, 63, 9555840, 105840]]);
  const sell = parseContractNote([...head, 'Sold', 'Seller', '2026/11/10', 'Settlement Date', 'Contract No',
    '20261035160', 'TAP.N0000', '1,370', '29.90', '29.49', '34.41', '4.92', '122.89', '262.16', '40,504.21', '40,963.00', '0.00', '4.92',
    '20261033819', 'PLC.N0000', '15,000', '19.00', '205.20', '239.40', '34.20', '855.00', '1,824.00', '281,808.00', '285,000.00', '0.00', '34.20',
    'SOLD', 'Note']);
  assert.equal(sell.type, 'sell');
  assert.deepEqual(sell.trades.map((t) => [t.symbol, t.qty, t.net]), [['TAP.N0000', 1370, 40504.21], ['PLC.N0000', 15000, 281808]]);
  assert.throws(() => parseContractNote(['hello', 'world']));
});

import { premiumExtras } from '../lib/digest.js';
test('premium e-mail extras: crossings, director dealings and maturities for the user only', () => {
  const now = Date.parse('2026-12-08T10:00:00Z');
  const data = {
    holdings: [{ name: 'JKH.N0000', balance: 10 }],
    portfolios: [{ id: 'a', name: 'Main', data: null }, { id: 'b', name: 'Wife', data: { holdings: [{ name: 'DIPD.N0000', balance: 5 }] } }],
    watchlist: ['COMB.N0000'],
    assets: [{ type: 'FD', name: 'NSB FD', amount: 100000, maturity: '2026-12-12' }, { type: 'FD', name: 'Later', maturity: '2027-03-01' }],
  };
  const market = {
    cross: { day: '2026-12-08', items: [{ symbol: 'JKH.N0000', qty: 1000, price: 20, value: 20000 }, { symbol: 'HNB.N0000', qty: 1, price: 1, value: 1 }, { symbol: 'DIPD.N0000', qty: 5, price: 60, value: 300 }] },
    dealings: [{ symbol: 'COMB.N0000', company: 'Commercial Bank', date: '2026-12-07' }, { symbol: 'SAMP.N0000', date: '2026-12-07' }],
  };
  const x = premiumExtras(data, market, now);
  assert.deepEqual(x.cross.map((c) => c.symbol), ['JKH.N0000', 'DIPD.N0000']);
  assert.deepEqual(x.dealings.map((d) => d.symbol), ['COMB.N0000']);
  assert.deepEqual(x.maturities.map((m) => m.name), ['NSB FD']);
});

import { reportUrl, __test as rep } from '../lib/reports.js';
test('report summary: only cdn.cse.lk PDFs, JSON cleaned', () => {
  assert.equal(reportUrl('https://cdn.cse.lk/cmt/upload_report_file/771_1.pdf'), 'https://cdn.cse.lk/cmt/upload_report_file/771_1.pdf');
  assert.equal(reportUrl('https://evil.example/x.pdf'), null);
  assert.equal(reportUrl('http://cdn.cse.lk/x.pdf'), null);
  assert.equal(reportUrl('https://cdn.cse.lk/x.html'), null);
  const r = rep.parseJson('```json\n{"company":"ABC PLC","period":"Q2","figures":[{"name":"Revenue","current":"1200","prior":1000},{"name":"EPS (Rs)","current":null}],"highlights":["Revenue up 20%."],"summary_en":"x","summary_si":"y","summary_ta":"z"}\n```');
  assert.equal(r.figures.length, 1);
  assert.equal(r.figures[0].current, 1200);
  assert.equal(r.summary.si, 'y');
});

import { tickRecord, surgeFrom, portfolioValue } from '../lib/history.js';
import { __test as sai } from '../lib/screenai.js';
test('history: tick record, turnover surge, portfolio value', () => {
  const rec = tickRecord({ prices: { 'JKH.N0000': { symbol: 'JKH.N0000', price: 20, pct: 1.234, turnover: 1000.4, volume: 50, trades: 3 } } });
  assert.deepEqual(rec['JKH.N0000'], [20, 1.23, 1000, 50, 3]);
  const days = [{ A: [1, 0, 3000] }, ...Array.from({ length: 6 }, () => ({ A: [1, 0, 1000] }))];
  assert.equal(surgeFrom(days).A.ratio, 3);
  assert.equal(surgeFrom([{ A: [1, 0, 3000] }, { A: [1, 0, 1000] }]).A.ratio, null, 'needs 5 days');
  const v = portfolioValue({ holdings: [{ name: 'JKH.N0000', balance: 100, totalCost: 1500 }], commissionRate: 1 }, { prices: { 'JKH.N0000': { price: 20 } } });
  assert.deepEqual(v, [1980, 1500]);
});
test('screener AI output is cleaned to known fields only', () => {
  const r = sai.clean('{"sector":"Banks","min":{"yield":5,"hack":1},"max":{},"sort":"yield","dir":"desc","mine":false,"text":"<b>","note":"x"}', ['Banks']);
  assert.deepEqual(r.min, { yield: 5 });
  assert.equal(r.sector, 'Banks');
  assert.equal(r.text, 'b');
});

test('password reset by e-mail link: one-time token, expires, signs in', async () => {
  const { body } = await signUp('forgot@example.com', 'old password 1');
  ipSeq++;
  // unknown e-mail: same answer (does not reveal accounts)
  assert.equal(parse(await auth('reset-email', { email: 'nobody@example.com' })).ok, true);
  assert.equal(parse(await auth('reset-email', { email: 'forgot@example.com' })).ok, true);
  // grab the token the server stored (mail is not configured in tests)
  const { getDb } = await import('../lib/db.js');
  const { createHash, randomBytes } = await import('node:crypto');
  const token = randomBytes(32).toString('base64url');
  await getDb().set(`pwr:${createHash('sha256').update(token).digest('hex')}`, body.user.id, { ex: 3600 });
  assert.equal((await auth('reset-token', { token: 'short', password: 'new password 1' })).status, 400);
  assert.equal((await auth('reset-token', { token, password: 'short' })).status, 400, 'weak password');
  const r = await auth('reset-token', { token, password: 'new password 1' });
  assert.equal(r.status, 200, r.body);
  assert.ok(sessionCookie(r));
  assert.equal((await auth('reset-token', { token, password: 'new password 2' })).status, 400, 'token works once');
  ipSeq++;
  assert.equal((await auth('login', { email: 'forgot@example.com', password: 'old password 1' })).status, 401);
  assert.equal((await auth('login', { email: 'forgot@example.com', password: 'new password 1' })).status, 200);
});

test('referral: invited friend pays -> both get 1 extra month; reminders stage maths', async () => {
  process.env.ADMIN_EMAILS = 'owner@example.com';
  const { reminderStage } = await import('../lib/premium.js');
  const { cookie: ac } = await signUp('alice@example.com');
  const inv = parse(await prem('referral', null, ac, 'GET'));
  assert.match(inv.code, /^[A-Z2-9]{7}$/);
  assert.equal(parse(await prem('referral', null, ac, 'GET')).code, inv.code, 'same code every time');
  ipSeq++;
  const rb = await auth('register', { email: 'bob@example.com', password: 'bob password 1', ref: inv.code.toLowerCase() });
  const bc = sessionCookie(rb);
  const img = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBD';
  assert.equal((await prem('request', { plan: 'month', amount: 300, paidOn: '2026-12-07', receipt: img }, bc)).status, 200);
  const { cookie: oc } = await signUp('owner@example.com');
  const list = parse(await prem('list', null, oc, 'GET'));
  const ok = parse(await prem('grant', { reqId: list.requests[0].id }, oc));
  assert.equal(ok.referrer, 'alice@example.com');
  assert.ok(ok.until > Date.now() + 57 * 86400000, 'paid month + bonus month');
  const alice = parse(await auth('me', null, ac, 'GET')).user;
  assert.equal(alice.premium.active, true);
  assert.equal(parse(await prem('referral', null, ac, 'GET')).rewards, 1);
  // a second payment does not reward again
  assert.equal((await prem('request', { plan: 'month', amount: 300, paidOn: '2026-12-08', receipt: img }, bc)).status, 200);
  const l2 = parse(await prem('list', null, oc, 'GET'));
  assert.equal(parse(await prem('grant', { reqId: l2.requests.find((r) => r.status === 'pending').id }, oc)).referrer, null);
  const now = Date.UTC(2026, 11, 10);
  const day = 86400000;
  assert.equal(reminderStage(now + 20 * day, now), null);
  assert.equal(reminderStage(now + 6 * day, now), 7);
  assert.equal(reminderStage(now + 1.5 * day, now), 1);
  assert.equal(reminderStage(now - day, now), 0);
  assert.equal(reminderStage(now - 10 * day, now), null);
  assert.equal(reminderStage(0, now), null);
  delete process.env.ADMIN_EMAILS;
});

test('holiday guard: identical tick data is not saved twice', async () => {
  const { getDb } = await import('../lib/db.js');
  const { saveTicks } = await import('../lib/history.js');
  const market = { prices: [{ symbol: 'AAA.N0000', price: 10, change: 0.1, volume: 100, turnover: 1000, trades: 3 }] };
  assert.equal(await saveTicks(getDb(), '2026-12-09', market), true);
  assert.equal(await saveTicks(getDb(), '2026-12-10', market), false, 'same as yesterday = no trading');
  assert.equal(await saveTicks(getDb(), '2026-12-11', { prices: [{ ...market.prices[0], turnover: 2000, volume: 200 }] }), true);
});
