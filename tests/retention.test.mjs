import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createHmac, createPublicKey, randomBytes, verify } from 'node:crypto';
import { cleanSubscription, encryptPayload, newVapidKeys } from '../lib/push.js';
import { pushMessage, todayInput, weekChange } from '../lib/digest.js';
import { renderMonthly } from '../lib/monthly.js';
import { reminderStage } from '../lib/premium.js';

const hkdf = (salt, ikm, info, len) => createHmac('sha256', createHmac('sha256', salt).update(ikm).digest()).update(Buffer.concat([info, Buffer.from([1])])).digest().subarray(0, len);

test('web push: payload encrypted per RFC 8291 decrypts on the browser side', () => {
  const ua = createECDH('prime256v1'); ua.generateKeys();
  const auth = randomBytes(16);
  const keys = { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') };
  const body = encryptPayload('{"title":"Hi"}', keys);
  const salt = body.subarray(0, 16), idlen = body[20], asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  assert.equal(body.readUInt32BE(16), 4096);
  const shared = ua.computeSecret(asPub);
  const ikm = hkdf(auth, shared, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPub]), 32);
  const d = createDecipheriv('aes-128-gcm', hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16), hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12));
  d.setAuthTag(ct.subarray(-16));
  const plain = Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]);
  assert.equal(plain.subarray(0, -1).toString(), '{"title":"Hi"}');
  assert.equal(plain.at(-1), 2);
});

test('web push: VAPID keys are a valid P-256 pair; subscriptions are checked', async () => {
  const k = newVapidKeys();
  assert.equal(Buffer.from(k.publicKey, 'base64url').length, 65);
  process.env.VAPID_PUBLIC_KEY = k.publicKey; process.env.VAPID_PRIVATE_KEY = k.privateKey;
  const raw = Buffer.from(k.publicKey, 'base64url');
  const pub = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
  const { createPrivateKey, sign } = await import('node:crypto');
  const priv = createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: k.privateKey, x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
  const sig = sign('sha256', Buffer.from('x'), { key: priv, dsaEncoding: 'ieee-p1363' });
  assert.ok(verify('sha256', Buffer.from('x'), { key: pub, dsaEncoding: 'ieee-p1363' }, sig));
  delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY;
  const good = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) } };
  assert.ok(cleanSubscription(good));
  assert.equal(cleanSubscription({ ...good, endpoint: 'https://evil.example.com/x' }), null, 'only real push services');
  assert.equal(cleanSubscription({ ...good, endpoint: 'http://fcm.googleapis.com/x' }), null);
  assert.equal(cleanSubscription({ ...good, keys: { p256dh: 'x', auth: 'y' } }), null);
});

test('today card input is trimmed; week change ignores buying; push message', () => {
  const t = todayInput({ holdings: [{ name: 'JKH.N0000', balance: '100', junk: 1 }], watchlist: ['samp.n0000'], valueSnaps: [{ day: '2026-12-07', mv: 1000, cost: 900 }] });
  assert.deepEqual(Object.keys(t.holdings[0]).sort(), ['avgPrice', 'balance', 'besPrice', 'name', 'totalCost', 'tradedPrice']);
  assert.equal(t.watchlist[0], 'SAMP.N0000');
  const now = Date.parse('2026-12-14T10:00:00Z');
  // bought Rs 500 more this week: mv 1600, cost 1400 -> profit went 100 -> 200
  const w = weekChange([{ day: '2026-12-07', mv: 1000, cost: 900 }, { day: '2026-12-13', mv: 1500, cost: 1400 }], { mv: 1600, cost: 1400 }, now);
  assert.equal(w.change, 100);
  assert.equal(weekChange([{ day: '2026-12-13', mv: 1, cost: 1 }], { mv: 2, cost: 1 }, now), null, 'no snapshot a week old');
  const port = { rows: [{}], total: { day: 1234.5, dayPct: 1.2 }, best: { base: 'JKH', dayPct: 3.1 }, alerts: [{}], news: [{}, {}], xd: [{ base: 'HNB', days: 1 }], watch: [] };
  const m = pushMessage(port, { pro: true });
  assert.match(m.body, /Portfolio \+Rs 1,235 \(\+1\.20%\)/);
  assert.match(m.body, /JKH \+3\.10%/);
  assert.match(m.body, /1 price alert hit/);
  assert.match(m.body, /2 announcements/);
  assert.match(m.body, /HNB XD tomorrow/);
  assert.doesNotMatch(pushMessage(port).body, /alert/, 'alerts only for Premium');
  assert.equal(pushMessage({ ...port, rows: [], watch: [] }), null);
});

test('Premium: monthly value block, tax season note, win-back reminder', () => {
  const r = { label: 'January 2027', portfolios: [{}], realized: 0, div: { gross: 0, wht: 0, net: 0, items: [] }, fees: 0, bought: 0, sold: 0, value: null, sells: [], now: { rows: [], count: 0, mv: 0, gl: 0 } };
  const out = renderMonthly({ name: 'A', r, site: 'https://x', unsub: '', value: { alerts: 3, news: 2, summaries: 1, push: 0, portfolios: 2, alertsSet: 5, screens: 1 }, taxSeason: true });
  assert.match(out.html, /Your Premium in January 2027/);
  assert.match(out.text, /3 price alerts reached/);
  assert.doesNotMatch(out.text, /evening notification/, 'zero counts are left out');
  assert.match(out.text, /Tax year ends 31 March/);
  const now = Date.UTC(2026, 11, 14), day = 86400000;
  assert.equal(reminderStage(now - 30 * day, now), 30);
  assert.equal(reminderStage(now - 40 * day, now), null);
});
