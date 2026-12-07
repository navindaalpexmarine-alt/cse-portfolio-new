/**
 * Premium (paid tools): payment notices from users and activation by the site owner.
 *
 * Payment is a bank transfer. The user taps "I've paid" and sends the plan,
 * amount, date and their transfer reference. The owner checks the bank
 * statement and activates the account from the Users page (admin.html).
 *
 * Premium unlocks tools only (more portfolios, Excel export, yearly tax &
 * dividend report, P&L history, price alerts). Market data stays free and
 * there is never any investment advice.
 *
 * Redis keys:
 *   user:<id>        premiumUntil (ms) + premiumPlan on the user record
 *   prem:users       set of user ids that have (or had) premium
 *   prem:req:<id>    JSON { id, userId, email, name, plan, amount, paidOn, ref, at, status }
 *   prem:reqs        sorted set of request ids (score = time)
 *   prem:pending     set of request ids not handled yet
 */
import { randomUUID } from 'node:crypto';
import { getDb } from './db.js';
import { ApiFail, isAdmin, loadUserById, premiumInfo, requireUser, runPrivate, saveUser } from './auth.js';
import { privateJson } from './http.js';

export const PLANS = {
  month: { months: 1, price: 300, label: '1 month' },
  year: { months: 12, price: 3000, label: '1 year' },
};
const KEEP = 1000;

const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001F\u007F<>]/g, '').trim().slice(0, max);

async function limit(key, max, windowSec) {
  const n = await getDb().incr(`rl:${key}`, windowSec);
  if (n > max) throw new ApiFail(429, 'rate_limited', 'Too many requests. Please try again later.');
}

async function owner(req) {
  const user = await requireUser(req);
  if (!isAdmin(user)) throw new ApiFail(403, 'forbidden', 'Only the site owner can do this.');
  return user;
}

/** Adds `months` calendar months to `from` (end-of-month safe). */
export function addMonths(from, months) {
  const d = new Date(from);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.getTime();
}

/** The reference a user should write on the bank transfer. */
export const payRef = (userId) => `SLMW-${String(userId || '').replace(/-/g, '').slice(0, 6).toUpperCase()}`;

/* ---------- user ---------- */

async function status(req) {
  const user = await requireUser(req);
  const db = getDb();
  const ids = (await db.zrangebyscore('prem:reqs', 0, '+inf')).reverse().slice(0, 200);
  const raws = ids.length ? await db.mget(...ids.map((id) => `prem:req:${id}`)) : [];
  const mine = raws.filter(Boolean).map((r) => JSON.parse(r)).filter((r) => r.userId === user.id)
    .slice(0, 5).map(({ plan, amount, paidOn, at, status: st }) => ({ plan, amount, paidOn, at, status: st }));
  return privateJson(200, { premium: premiumInfo(user), ref: payRef(user.id), plans: PLANS, requests: mine });
}

async function request(req) {
  const user = await requireUser(req);
  const b = req.body || {};
  const plan = PLANS[b.plan] ? b.plan : null;
  if (!plan) throw new ApiFail(400, 'bad_plan', 'Please choose a plan.');
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) throw new ApiFail(400, 'bad_amount', 'Please enter the amount you paid.');
  const paidOn = clean(b.paidOn, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) throw new ApiFail(400, 'bad_date', 'Please enter the date you paid.');
  await limit(`prem-req:${user.id}`, 5, 86400);

  const db = getDb();
  const item = {
    id: randomUUID(), userId: user.id, email: user.email, name: clean(user.name, 60),
    plan, amount: Math.round(amount * 100) / 100, paidOn, ref: clean(b.ref, 60) || payRef(user.id),
    note: clean(b.note, 300), at: Date.now(), status: 'pending',
  };
  await db.set(`prem:req:${item.id}`, JSON.stringify(item));
  await db.zadd('prem:reqs', item.at, item.id);
  await db.sadd('prem:pending', item.id);
  const ids = await db.zrangebyscore('prem:reqs', 0, '+inf');
  if (ids.length > KEEP) {
    const old = ids.slice(0, ids.length - KEEP);
    await db.del(...old.map((id) => `prem:req:${id}`));
    await db.zrem('prem:reqs', ...old);
    await db.srem('prem:pending', ...old);
  }
  return privateJson(200, { ok: true });
}

/* ---------- owner ---------- */

async function list(req) {
  await owner(req);
  const db = getDb();
  const ids = (await db.zrangebyscore('prem:reqs', 0, '+inf')).reverse().slice(0, 300);
  const raws = ids.length ? await db.mget(...ids.map((id) => `prem:req:${id}`)) : [];
  const requests = raws.filter(Boolean).map((r) => JSON.parse(r));
  const memberIds = await db.smembers('prem:users');
  const users = [];
  for (const id of memberIds) {
    const u = await loadUserById(id);
    if (!u) continue;
    users.push({ id, email: u.email, name: u.name || '', until: Number(u.premiumUntil) || 0, plan: u.premiumPlan || '' });
  }
  users.sort((a, b) => b.until - a.until);
  const now = Date.now();
  return privateJson(200, {
    pending: requests.filter((r) => r.status === 'pending').length,
    active: users.filter((u) => u.until > now).length,
    requests, users, plans: PLANS,
  });
}

/**
 * Owner: activate / extend / end premium for one account.
 * Body: { userId? | email?, months?, plan?, revoke?, reqId?, reject? }
 */
async function grant(req) {
  await owner(req);
  const b = req.body || {};
  const db = getDb();
  let reqItem = null;
  if (b.reqId) {
    const raw = await db.get(`prem:req:${clean(b.reqId, 40)}`);
    if (!raw) throw new ApiFail(404, 'not_found', 'Payment notice not found.');
    reqItem = JSON.parse(raw);
  }
  let userId = clean(b.userId || reqItem?.userId, 40);
  if (!userId && b.email) userId = await db.get(`user:email:${clean(b.email, 200).toLowerCase()}`);
  const user = userId ? await loadUserById(userId) : null;
  if (!user) throw new ApiFail(404, 'not_found', 'Account not found.');

  if (b.reject) {
    if (!reqItem) throw new ApiFail(400, 'bad_request', 'Nothing to reject.');
    await db.set(`prem:req:${reqItem.id}`, JSON.stringify({ ...reqItem, status: 'rejected', handledAt: Date.now() }));
    await db.srem('prem:pending', reqItem.id);
    return privateJson(200, { ok: true });
  }

  if (b.revoke) {
    await saveUser({ ...user, premiumUntil: 0 });
    return privateJson(200, { ok: true, until: 0 });
  }

  const plan = PLANS[b.plan] ? b.plan : PLANS[reqItem?.plan] ? reqItem.plan : null;
  const months = Number(b.months) || (plan ? PLANS[plan].months : 0);
  if (!Number.isInteger(months) || months < 1 || months > 36) throw new ApiFail(400, 'bad_months', 'Choose 1–36 months.');
  const from = Math.max(Date.now(), Number(user.premiumUntil) || 0); // renewals extend, never shorten
  const until = addMonths(from, months);
  await saveUser({ ...user, premiumUntil: until, premiumPlan: plan || `${months}m` });
  await db.sadd('prem:users', user.id);
  if (reqItem) {
    await db.set(`prem:req:${reqItem.id}`, JSON.stringify({ ...reqItem, status: 'approved', handledAt: Date.now(), until }));
    await db.srem('prem:pending', reqItem.id);
  }
  return privateJson(200, { ok: true, until });
}

const ACTIONS = {
  status: ['GET', status],
  request: ['POST', request],
  list: ['GET', list],
  grant: ['POST', grant],
};

/** Entry: /api/premium?action=<name> */
export function handlePremium(req) {
  const entry = ACTIONS[req.params?.action];
  if (!entry) return privateJson(404, { error: 'not_found', message: 'Unknown action.' });
  const [method, fn] = entry;
  return runPrivate(req, [method], () => fn(req));
}

/** True when this account may use the paid tools right now. */
export const isPremium = (u) => premiumInfo(u).active;
