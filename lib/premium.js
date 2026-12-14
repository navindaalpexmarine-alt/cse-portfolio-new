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
import { randomBytes, randomUUID } from 'node:crypto';
import { getDb } from './db.js';
import { ApiFail, isAdmin, loadUserById, premiumInfo, requireUser, runPrivate, saveUser } from './auth.js';
import { privateJson } from './http.js';
import { pdfStrings } from './pdftext.js';
import { reportUrl, summariseReport } from './reports.js';
import { loadSurge, loadValueHistory } from './history.js';
import { screenFromText } from './screenai.js';
import { SITE, brand, ownerEmails, sendMail } from './mailer.js';

export const PLANS = {
  month: { months: 1, price: 300, label: '1 month' },
  year: { months: 12, price: 3000, label: '1 year' },
};
const KEEP = 1000;
const RECEIPT_TTL = 180 * 86400;
const MAX_RECEIPT = 650_000; // characters of the data URL (~480 KB image)

/** A receipt image as a data URL (JPEG/PNG/WebP), or null. The browser shrinks it before upload. */
export function cleanReceipt(v) {
  const s = String(v || '');
  if (s.length > MAX_RECEIPT || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) return null;
  return s;
}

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

/* ---------- referrals: invite link, 1 month free for both when the friend buys Premium ---------- */
const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_REF_REWARDS = 12;

async function referral(req) {
  const user = await requireUser(req);
  const db = getDb();
  let code = user.refCode;
  for (let i = 0; !code && i < 5; i++) {
    const c = [...randomBytes(7)].map((x) => REF_ALPHABET[x % REF_ALPHABET.length]).join('');
    if (await db.set(`ref:${c}`, user.id, { nx: true })) {
      code = c;
      await saveUser({ ...(await loadUserById(user.id)), refCode: c });
    }
  }
  if (!code) throw new ApiFail(503, 'busy', 'Please try again.');
  return privateJson(200, { code, link: `${SITE()}/?ref=${code}`, rewards: Number(user.refRewards) || 0, max: MAX_REF_REWARDS, invited: !!user.referredBy });
}

/** On a friend's first approved payment: +1 month for them and +1 month for whoever invited them. */
async function referralBonus(user, until) {
  if (!user.referredBy || user.refRewarded) return { until, referrer: null };
  const bonusUntil = addMonths(until, 1);
  const ref = await loadUserById(user.referredBy);
  if (!ref || ref.id === user.id || (Number(ref.refRewards) || 0) >= MAX_REF_REWARDS) return { until: bonusUntil, referrer: null };
  const refUntil = addMonths(Math.max(Date.now(), Number(ref.premiumUntil) || 0), 1);
  await saveUser({ ...ref, premiumUntil: refUntil, premiumPlan: ref.premiumPlan || 'referral', refRewards: (Number(ref.refRewards) || 0) + 1 });
  await getDb().sadd('prem:users', ref.id);
  const mail = brand({
    title: 'You earned 1 month of Premium',
    hello: `Hi ${ref.name || 'there'},`,
    lines: ['A friend you invited just bought Premium. Thank you for sharing SL Market Watch!', `We added 1 free month to your Premium. It is now active until ${fmtDay(refUntil)}.`],
    cta: { label: 'Open Premium tools', url: `${SITE()}/#pro` },
  });
  await sendMail({ to: ref.email, name: ref.name, subject: 'You earned 1 free month of Premium', ...mail }).catch(() => {});
  return { until: bonusUntil, referrer: ref.email };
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
  const receipt = cleanReceipt(b.receipt);
  if (!receipt) throw new ApiFail(400, 'no_receipt', 'Please attach a screenshot or photo of the transfer receipt.');
  await limit(`prem-req:${user.id}`, 5, 86400);

  const db = getDb();
  const item = {
    id: randomUUID(), userId: user.id, email: user.email, name: clean(user.name, 60),
    plan, amount: Math.round(amount * 100) / 100, paidOn, ref: clean(b.ref, 60) || payRef(user.id),
    note: clean(b.note, 300), at: Date.now(), status: 'pending', receipt: true,
  };
  await db.set(`prem:rcpt:${item.id}`, receipt, { ex: RECEIPT_TTL });
  await db.set(`prem:req:${item.id}`, JSON.stringify(item));
  await db.zadd('prem:reqs', item.at, item.id);
  await db.sadd('prem:pending', item.id);
  const ids = await db.zrangebyscore('prem:reqs', 0, '+inf');
  if (ids.length > KEEP) {
    const old = ids.slice(0, ids.length - KEEP);
    await db.del(...old.map((id) => `prem:req:${id}`), ...old.map((id) => `prem:rcpt:${id}`));
    await db.zrem('prem:reqs', ...old);
    await db.srem('prem:pending', ...old);
  }
  await mailOwnerNewPayment(item).catch((e) => console.warn('[premium] owner mail', e?.message));
  return privateJson(200, { ok: true });
}

/* ---------- e-mails (best effort: a failed e-mail never fails the action) ---------- */
const fmtDay = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Colombo' });
const PLAN_NAME = { month: '1 month', year: '1 year' };

async function mailOwnerNewPayment(item) {
  const mail = brand({
    title: 'New Premium payment notice',
    lines: [`${item.name || item.email} says they paid for Premium. Check the bank, then approve in the admin page.`],
    list: [`Account: ${item.email}`, `Plan: ${PLAN_NAME[item.plan] || item.plan}`, `Amount: Rs ${item.amount.toLocaleString('en-US')}`, `Paid on: ${item.paidOn}`, `Reference: ${item.ref}`, ...(item.note ? [`Note: ${item.note}`] : [])],
    cta: { label: 'Open admin page', url: `${SITE()}/admin.html#premium` },
    foot: 'Sent to the site owner (ADMIN_EMAILS).',
  });
  for (const to of ownerEmails()) {
    await sendMail({ to, subject: `New payment notice · Rs ${item.amount} · ${item.email}`, ...mail, replyTo: item.email });
  }
}

export async function mailPremiumWelcome(user, until, { renewal = false } = {}) {
  const mail = brand({
    title: renewal ? 'Premium renewed' : 'Welcome to Premium',
    hello: `Hi ${user.name || 'there'},`,
    lines: [
      renewal ? 'Thank you! We received your payment and your Premium has been extended.' : 'Thank you for your payment. Premium is now active on your account.',
      `Premium is active until ${fmtDay(until)}. Sign in on any device to use it.`,
    ],
    list: ['Multiple portfolios and synced price alerts', 'Company analysis, compare and AI report summaries', 'Stock screener, crossings and director dealings', 'Tax & dividend report, XIRR, Excel export and more'],
    cta: { label: 'Open Premium tools', url: `${SITE()}/#pro` },
    foot: 'Questions? Just reply to this e-mail. Tools to organise your own records, not investment advice.',
  });
  return sendMail({ to: user.email, name: user.name, subject: renewal ? 'Your Premium is renewed' : 'Welcome to SL Market Watch Premium', ...mail, replyTo: ownerEmails()[0] });
}

/**
 * Pure: which renewal reminder (if any) is due. 7 = "a week left", 1 = "ends in 1–2 days", 0 = "has ended".
 * Returns null when nothing is due.
 */
export function reminderStage(until, now = Date.now()) {
  if (!until) return null;
  const days = (until - now) / 86400000;
  if (days > 7) return null;
  if (days > 2) return 7;
  if (days > 0) return 1;
  if (days > -3) return 0;
  if (days <= -28 && days > -35) return 30; // win-back, about a month after it ended
  return null;
}

/** Daily (from the cron): e-mails Premium members whose plan is ending. Each stage is sent once per paid period. */
export async function sendExpiryReminders(db, now = Date.now()) {
  const out = { sent: 0 };
  for (const id of await db.smembers('prem:users')) {
    const user = await loadUserById(id);
    if (!user || isAdmin(user)) continue;
    const until = Number(user.premiumUntil) || 0;
    const stage = reminderStage(until, now);
    if (stage == null) continue;
    if (!(await db.set(`prem:remind:${id}:${until}:${stage}`, '1', { ex: 60 * 86400, nx: true }))) continue;
    const left = Math.max(1, Math.ceil((until - now) / 86400000));
    const monthly = /^(month|1m)$/.test(String(user.premiumPlan || ''));
    const yearly = monthly ? ['Tip: the yearly plan is Rs 3,000, which is 2 months free (you save Rs 600) and no monthly renewals.'] : [];
    const title = stage === 30 ? 'Your records are still here' : stage === 0 ? 'Your Premium has ended' : `Your Premium ends in ${left} day${left === 1 ? '' : 's'}`;
    const lines = stage === 30
      ? ['It has been about a month since your Premium ended. Your portfolios, alerts, history and reports are all still saved and waiting.',
        'Since then we have added new tools: a live trade tape, a daily "Today for you" card, evening notifications and AI summaries of reports for your shares.',
        'Come back any time: Rs 300 for a month or Rs 3,000 for a year.']
      : stage === 0
        ? [`Your Premium ended on ${fmtDay(until)}. Your portfolios, alerts and records are all still saved.`, 'Renew any time (Rs 300 / month or Rs 3,000 / year) to switch the Premium tools back on.', ...yearly]
        : [`Your Premium is active until ${fmtDay(until)}.`, 'To keep using the Premium tools without a break, renew by bank transfer and send the payment notice from the Premium tab.', ...yearly];
    const mail = brand({
      title,
      hello: `Hi ${user.name || 'there'},`,
      lines,
      cta: { label: stage === 30 ? 'See what is new' : stage === 0 ? 'Renew Premium' : 'Renew now', url: `${SITE()}/#pro` },
      foot: 'You get at most four of these e-mails per plan. Not investment advice.',
    });
    const ok = await sendMail({ to: user.email, name: user.name, subject: title, ...mail, replyTo: ownerEmails()[0] });
    if (ok) out.sent++; else await db.del(`prem:remind:${id}:${until}:${stage}`);
  }
  return out;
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
  const renewal = (Number(user.premiumUntil) || 0) > 0;
  const from = Math.max(Date.now(), Number(user.premiumUntil) || 0); // renewals extend, never shorten
  let until = addMonths(from, months);
  let referrer = null;
  if (reqItem) ({ until, referrer } = await referralBonus(user, until)); // only for real payments
  await saveUser({ ...user, premiumUntil: until, premiumPlan: plan || `${months}m`, ...(user.referredBy && reqItem ? { refRewarded: true } : {}) });
  await db.sadd('prem:users', user.id);
  if (reqItem) {
    await db.set(`prem:req:${reqItem.id}`, JSON.stringify({ ...reqItem, status: 'approved', handledAt: Date.now(), until }));
    await db.srem('prem:pending', reqItem.id);
  }
  const mailed = b.notify === false ? false : await mailPremiumWelcome(user, until, { renewal }).catch(() => false);
  return privateJson(200, { ok: true, until, mailed, referrer });
}

/* ---------- read-only share links (Premium) ----------
 *   shr:<token>       JSON { userId, portfolioId, hide, label, at }
 *   shr:user:<id>     set of that user's tokens (max 10)
 */
const MAX_LINKS = 10;
const cleanToken = (t) => String(t || '').replace(/[^\w-]/g, '').slice(0, 64);

async function requirePremiumUser(req) {
  const user = await requireUser(req);
  if (!premiumInfo(user).active) throw new ApiFail(403, 'premium', 'Share links are a Premium tool.');
  return user;
}

async function shareList(req) {
  const user = await requireUser(req);
  const db = getDb();
  const tokens = await db.smembers(`shr:user:${user.id}`);
  const raws = tokens.length ? await db.mget(...tokens.map((t) => `shr:${t}`)) : [];
  const links = tokens.map((t, i) => (raws[i] ? { token: t, ...JSON.parse(raws[i]) } : null)).filter(Boolean)
    .map(({ token, portfolioId, hide, label, at }) => ({ token, portfolioId, hide, label, at })).sort((a, b) => b.at - a.at);
  return privateJson(200, { links });
}

async function shareCreate(req) {
  const user = await requirePremiumUser(req);
  const b = req.body || {};
  const db = getDb();
  await limit(`shr-new:${user.id}`, 20, 86400);
  const tokens = await db.smembers(`shr:user:${user.id}`);
  if (tokens.length >= MAX_LINKS) throw new ApiFail(400, 'too_many', `You can have up to ${MAX_LINKS} share links. Delete one first.`);
  const token = randomBytes(18).toString('base64url');
  const item = { userId: user.id, portfolioId: clean(b.portfolioId, 40) || 'main', hide: !!b.hide, label: clean(b.label, 40), at: Date.now() };
  await db.set(`shr:${token}`, JSON.stringify(item));
  await db.sadd(`shr:user:${user.id}`, token);
  return privateJson(200, { token, ...item });
}

async function shareRevoke(req) {
  const user = await requireUser(req);
  const token = cleanToken(req.body?.token);
  const db = getDb();
  const raw = token ? await db.get(`shr:${token}`) : null;
  if (!raw || JSON.parse(raw).userId !== user.id) throw new ApiFail(404, 'not_found', 'Link not found.');
  await db.del(`shr:${token}`);
  await db.srem(`shr:user:${user.id}`, token);
  return privateJson(200, { ok: true });
}

/** Public, read-only: the holdings behind a share link (no e-mail, no transactions). */
async function shared(req) {
  const token = cleanToken(req.params?.t);
  await limit(`shr-view:${req.ip}`, 120, 3600);
  const db = getDb();
  const raw = token.length >= 20 ? await db.get(`shr:${token}`) : null;
  if (!raw) throw new ApiFail(404, 'not_found', 'This link is not valid or was turned off by its owner.');
  const link = JSON.parse(raw);
  const owner = await loadUserById(link.userId);
  if (!owner) throw new ApiFail(404, 'not_found', 'This link is not valid any more.');
  if (!premiumInfo(owner).active) throw new ApiFail(410, 'expired', 'This shared portfolio is not available right now.');
  const docRaw = await db.get(`data:${owner.id}`);
  const data = docRaw ? JSON.parse(docRaw).data || {} : {};
  const list = Array.isArray(data.portfolios) ? data.portfolios : [];
  const entry = list.find((p) => p.id === link.portfolioId);
  const isOpen = !list.length || !entry || link.portfolioId === data.activePortfolio || !entry.data;
  const src = isOpen ? data : entry.data;
  const name = entry?.name || 'Portfolio';
  const holdings = (Array.isArray(src.holdings) ? src.holdings : []).filter((h) => Number(h.balance) > 0).slice(0, 300);
  const totalCost = holdings.reduce((s, h) => s + (Number(h.totalCost) || 0), 0);
  return privateJson(200, {
    portfolio: name,
    owner: String(owner.name || '').split(' ')[0].slice(0, 30),
    hide: !!link.hide,
    commissionRate: Number.isFinite(Number(data.commissionRate)) ? Number(data.commissionRate) : 1.12,
    holdings: holdings.map((h) => (link.hide
      ? { name: h.name, avgPrice: Number(h.avgPrice) || 0, lastPrice: Number(h.tradedPrice) || 0, weight: totalCost ? (Number(h.totalCost) || 0) / totalCost : 0 }
      : { name: h.name, balance: Number(h.balance) || 0, avgPrice: Number(h.avgPrice) || 0, totalCost: Number(h.totalCost) || 0, lastPrice: Number(h.tradedPrice) || 0 })),
  });
}

/* ---------- contract note import (Premium) ---------- */

const NUM = /^-?[\d,]+(\.\d+)?$/;
const toNum = (s) => Number(String(s).replace(/,/g, ''));
const SYM = /^[A-Z0-9]{1,10}\.[A-Z]\d{4}$/;

/**
 * Pure: text strings of a broker contract note -> trades (tested with
 * Bartleet Religare notes). Rows: contract no, symbol, qty, rate, fees…, net, gross
 * in any order; gross = qty × rate, and the net amount is the one that differs
 * from gross by the fees (bought: above gross, sold: below).
 */
export function parseContractNote(strings) {
  const s = strings.map((x) => String(x).trim()).filter(Boolean);
  const joined = s.join(' ');
  const type = /\b(BOUGHT|Bought by order|Buyer)\b/i.test(joined) && !/\bSOLD Note\b|\bSold by order\b|\bSeller\b/i.test(joined) ? 'buy'
    : /\bSOLD\b|\bSold by order\b|\bSeller\b/i.test(joined) ? 'sell' : null;
  if (!type) throw new Error('This does not look like a contract note (no Bought / Sold).');
  const dates = s.filter((x) => /^\d{4}\/\d{2}\/\d{2}$/.test(x));
  const settleIdx = s.findIndex((x) => /^Settlement Date$/i.test(x));
  // The trade date is the first date; the settlement date is the one next to "Settlement Date".
  const date = (dates[0] || '').replace(/\//g, '-');
  const settlement = (settleIdx > 0 && /^\d{4}\/\d{2}\/\d{2}$/.test(s[settleIdx - 1]) ? s[settleIdx - 1] : dates[1] || '').replace(/\//g, '-');
  const broker = s.find((x) => /SECURITIES|STOCK ?BROKERS|CAPITAL/i.test(x) && /\(PVT\)|LTD|LIMITED/i.test(x)) || '';
  const trades = [];
  for (let i = 0; i < s.length; i++) {
    if (!/^\d{9,14}$/.test(s[i])) continue;
    const row = [];
    let j = i + 1;
    while (j < s.length && !/^\d{9,14}$/.test(s[j]) && (SYM.test(s[j]) || NUM.test(s[j]))) row.push(s[j++]);
    const symbol = row.find((x) => SYM.test(x));
    const nums = row.filter((x) => NUM.test(x) && !SYM.test(x)).map(toNum);
    if (!symbol || nums.length < 4) continue;
    const qty = nums.find((x) => Number.isInteger(x) && x > 0);
    const rest = nums.slice(nums.indexOf(qty) + 1);
    const price = rest[0];
    const gross = Math.round(qty * price * 100) / 100;
    if (!(qty > 0) || !(price > 0) || !rest.some((x) => Math.abs(x - gross) < 0.02)) continue;
    const others = rest.slice(1).filter((x) => Math.abs(x - gross) >= 0.02);
    const net = type === 'buy' ? Math.max(...others) : Math.max(...others.filter((x) => x < gross));
    if (!Number.isFinite(net) || (type === 'buy' && net < gross) || (type === 'sell' && net > gross)) continue;
    trades.push({ contract: s[i], symbol, qty, price, gross, fee: Math.round(Math.abs(net - gross) * 100) / 100, net });
    i = j - 1;
  }
  if (!trades.length) throw new Error('No trades found in this PDF.');
  return { type, date, settlement, broker: broker.slice(0, 80), trades };
}

async function parseNote(req) {
  const user = await requireUser(req);
  if (!premiumInfo(user).active) throw new ApiFail(403, 'premium', 'Contract note upload is a Premium tool.');
  await limit(`note:${user.id}`, 60, 3600);
  const b64 = String(req.body?.pdf || '');
  if (!b64 || b64.length > 900_000) throw new ApiFail(400, 'bad_pdf', 'Choose a PDF up to about 600 KB.');
  let strings;
  try { strings = pdfStrings(Buffer.from(b64, 'base64')); } catch (err) {
    throw new ApiFail(400, 'bad_pdf', /Encrypted/.test(err.message) ? 'This PDF has a password. Open it, then Print → Save as PDF and upload the new copy.' : err.message);
  }
  try { return privateJson(200, parseContractNote(strings)); } catch (err) { throw new ApiFail(422, 'not_a_note', err.message); }
}

/** Premium: crossings from the owner's daily ATrad uploads, last 15 trading days. */
async function crossings(req) {
  const user = await requireUser(req);
  if (!premiumInfo(user).active) throw new ApiFail(403, 'premium', 'Crossing alerts are a Premium tool.');
  const db = getDb();
  const days = (await db.zrangebyscore('mkt:days', 0, 99999999)).slice(-15).reverse();
  const raws = days.length ? await db.mget(...days.map((d) => `mkt:cross:${d}`)) : [];
  const list = days.map((day, i) => {
    try { const c = raws[i] ? (typeof raws[i] === 'string' ? JSON.parse(raws[i]) : raws[i]) : null; return c?.items?.length ? { day, value: c.value, items: c.items } : null; } catch { return null; }
  }).filter(Boolean);
  return privateJson(200, { days: list });
}

/** Premium: AI summary of a CSE financial report PDF (cached for everyone). */
async function reportSummary(req) {
  const user = await requireUser(req);
  if (!premiumInfo(user).active) throw new ApiFail(403, 'premium', 'Report summaries are a Premium tool.');
  const url = reportUrl(req.body?.url);
  if (!url) throw new ApiFail(400, 'bad_url', 'Only CSE report PDFs (cdn.cse.lk) can be summarised.');
  await limit(`qsum:${user.id}`, 30, 86400);
  try { return privateJson(200, await summariseReport(url)); } catch (err) {
    throw new ApiFail(err.status || 502, 'summary_failed', err.message);
  }
}

async function premiumUser(req, what) {
  const user = await requireUser(req);
  if (!premiumInfo(user).active) throw new ApiFail(403, 'premium', `${what} is a Premium tool.`);
  return user;
}

/** Premium: today's turnover vs the 20-day average for every share. */
async function surge(req) {
  await premiumUser(req, 'Turnover surge');
  return privateJson(200, await loadSurge(getDb()));
}

/** Premium: server-kept daily value of all portfolios (last 400 trading days). */
async function valueHistory(req) {
  const user = await premiumUser(req, 'Value history');
  return privateJson(200, { days: await loadValueHistory(getDb(), user.id) });
}

/** Premium: plain-language screener request -> filter settings. */
async function screenAi(req) {
  const user = await premiumUser(req, 'Screener AI');
  await limit(`screen-ai:${user.id}`, 60, 86400);
  const sectors = (Array.isArray(req.body?.sectors) ? req.body.sectors : []).map((x) => clean(x, 60)).filter(Boolean).slice(0, 40);
  try { return privateJson(200, await screenFromText(clean(req.body?.text, 300), sectors)); } catch (err) {
    throw new ApiFail(err.status || 502, 'screen_ai_failed', err.message);
  }
}

/** Owner: the receipt image sent with a payment notice. */
async function receipt(req) {
  await owner(req);
  const id = clean(req.params?.id, 40);
  const image = id ? await getDb().get(`prem:rcpt:${id}`) : null;
  if (!image) throw new ApiFail(404, 'not_found', 'No receipt saved for this payment (or it is older than 180 days).');
  return privateJson(200, { image });
}

const ACTIONS = {
  status: ['GET', status],
  referral: ['GET', referral],
  receipt: ['GET', receipt],
  surge: ['GET', surge],
  'value-history': ['GET', valueHistory],
  'screen-ai': ['POST', screenAi],
  'report-summary': ['POST', reportSummary],
  crossings: ['GET', crossings],
  'parse-note': ['POST', parseNote],
  'share-list': ['GET', shareList],
  'share-create': ['POST', shareCreate],
  'share-revoke': ['POST', shareRevoke],
  shared: ['GET', shared],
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
