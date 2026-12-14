/**
 * Web push notifications (phone / desktop notifications even when the site is closed).
 * Standard Web Push: VAPID (RFC 8292) + aes128gcm payload encryption (RFC 8291),
 * done with node:crypto only (no extra packages).
 *
 * Env: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (base64url, made once in the admin page),
 *      optional VAPID_SUBJECT (mailto: address; defaults to the first ADMIN_EMAILS).
 * Redis: push:subs:<userId> JSON list (max 5 devices) · push:users set
 */
import {
  createCipheriv, createECDH, createHmac, createPrivateKey, generateKeyPairSync, randomBytes, sign,
} from 'node:crypto';
import { getDb } from './db.js';
import { fetchWithTimeout } from './http.js';

const MAX_DEVICES = 5;
const b64u = (buf) => Buffer.from(buf).toString('base64url');

export const pushReady = () => !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
export const publicKey = () => process.env.VAPID_PUBLIC_KEY || '';

/** New VAPID key pair (owner copies them into Vercel once). */
export function newVapidKeys() {
  const { publicKey: pub, privateKey: priv } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const j = pub.export({ format: 'jwk' });
  const d = priv.export({ format: 'jwk' }).d;
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')]);
  return { publicKey: b64u(raw), privateKey: d };
}

/* ---------- RFC 8291 encryption ---------- */
function hkdf(salt, ikm, info, len) {
  const prk = createHmac('sha256', salt).update(ikm).digest();
  return createHmac('sha256', prk).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, len);
}

/** Pure-ish: encrypts `payload` for one subscription (aes128gcm body). */
export function encryptPayload(payload, keys, { salt = randomBytes(16), ecdh = null } = {}) {
  const uaPublic = Buffer.from(keys.p256dh, 'base64url');
  const authSecret = Buffer.from(keys.auth, 'base64url');
  const local = ecdh || createECDH('prime256v1');
  if (!ecdh) local.generateKeys();
  const asPublic = local.getPublicKey();
  const shared = local.computeSecret(uaPublic);
  const ikm = hkdf(authSecret, shared, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head, 0);
  head.writeUInt32BE(4096, 16);
  head.writeUInt8(asPublic.length, 20);
  return Buffer.concat([head, asPublic, body]);
}

/* ---------- RFC 8292 VAPID ---------- */
function vapidKey() {
  const raw = Buffer.from(process.env.VAPID_PUBLIC_KEY, 'base64url');
  return createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: process.env.VAPID_PRIVATE_KEY, x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33, 65)) },
    format: 'jwk',
  });
}

function vapidHeader(endpoint) {
  const aud = new URL(endpoint).origin;
  const subject = process.env.VAPID_SUBJECT || `mailto:${String(process.env.ADMIN_EMAILS || 'owner@example.com').split(',')[0].trim()}`;
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject }));
  const sig = sign('sha256', Buffer.from(`${head}.${claims}`), { key: vapidKey(), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${process.env.VAPID_PUBLIC_KEY}`;
}

/* ---------- subscriptions ---------- */
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com|wns2-[a-z0-9-]+\.notify\.windows\.com)$/i;

/** Pure: validates a browser PushSubscription; returns a clean copy or null. */
export function cleanSubscription(s) {
  try {
    const u = new URL(String(s?.endpoint || ''));
    if (u.protocol !== 'https:' || !PUSH_HOSTS.test(u.hostname)) return null;
    const p256dh = String(s?.keys?.p256dh || ''), auth = String(s?.keys?.auth || '');
    if (!/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,30}$/.test(auth)) return null;
    return { endpoint: u.toString(), keys: { p256dh, auth } };
  } catch { return null; }
}

async function loadSubs(userId) {
  const raw = await getDb().get(`push:subs:${userId}`);
  try { return raw ? JSON.parse(raw) : []; } catch { return []; }
}
async function saveSubs(userId, subs) {
  const db = getDb();
  if (subs.length) {
    await db.set(`push:subs:${userId}`, JSON.stringify(subs.slice(-MAX_DEVICES)));
    await db.sadd('push:users', userId);
  } else {
    await db.del(`push:subs:${userId}`);
    await db.srem('push:users', userId);
  }
}

export async function addSubscription(userId, sub) {
  const subs = (await loadSubs(userId)).filter((s) => s.endpoint !== sub.endpoint);
  subs.push({ ...sub, at: Date.now() });
  await saveSubs(userId, subs);
  return subs.length;
}
export async function removeSubscription(userId, endpoint) {
  await saveSubs(userId, (await loadSubs(userId)).filter((s) => s.endpoint !== endpoint));
}
export const pushUsers = () => getDb().smembers('push:users');
export const deviceCount = async (userId) => (await loadSubs(userId)).length;

/**
 * Sends one notification to all of a user's devices.
 * msg: { title, body, url?, tag? } · Returns how many devices got it. Dead subscriptions are removed.
 */
export async function pushToUser(userId, msg) {
  if (!pushReady()) return 0;
  const subs = await loadSubs(userId);
  if (!subs.length) return 0;
  const payload = JSON.stringify({ title: String(msg.title).slice(0, 80), body: String(msg.body || '').slice(0, 300), url: msg.url || '/', tag: msg.tag || 'slmw' });
  let ok = 0;
  const alive = [];
  for (const s of subs) {
    try {
      const res = await fetchWithTimeout(s.endpoint, {
        method: 'POST',
        headers: { Authorization: vapidHeader(s.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '43200', Urgency: 'normal' },
        body: encryptPayload(payload, s.keys),
      }, 8000);
      if (res.status === 404 || res.status === 410) continue; // device unsubscribed
      alive.push(s);
      if (res.ok) ok++; else console.warn('[push]', res.status, (await res.text().catch(() => '')).slice(0, 120));
    } catch (err) {
      alive.push(s);
      console.warn('[push]', err?.message || err);
    }
  }
  if (alive.length !== subs.length) await saveSubs(userId, alive);
  return ok;
}
