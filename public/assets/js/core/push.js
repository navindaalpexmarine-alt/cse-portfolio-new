/**
 * Evening notifications on this phone / computer (Web Push), even when the site is closed.
 * The server sends one short summary after the market closes (lib/push.js + cron).
 */
import * as account from './account.js';
import { currentUser } from './sync.js';
import { toast } from './ui.js';

export const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

const toKey = (b64u) => {
  const s = atob(b64u.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64u.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

async function registration() {
  const reg = await navigator.serviceWorker.getRegistration();
  return reg || navigator.serviceWorker.ready;
}

/** Is this device subscribed right now? */
export async function pushEnabled() {
  if (!pushSupported() || Notification.permission !== 'granted') return false;
  try { return !!(await (await registration())?.pushManager.getSubscription()); } catch { return false; }
}

/** Turns notifications on for this device. Returns true on success. */
export async function enablePush() {
  if (!pushSupported()) {
    toast(/iphone|ipad/i.test(navigator.userAgent)
      ? 'On iPhone: add SL Market Watch to your Home Screen first (Share → Add to Home Screen), then turn notifications on from the app.'
      : 'This browser cannot show notifications.', { ms: 7000 });
    return false;
  }
  if (!currentUser()) { window.__csePromptSignIn?.(); return false; }
  try {
    const { key, ready } = await account.pushKey();
    if (!ready || !key) { toast('Notifications are not set up on this site yet.', { error: true }); return false; }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('Notifications are blocked. Allow them in your browser settings for this site.', { ms: 6000 }); return false; }
    const reg = await registration();
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toKey(key) });
    await account.pushSubscribe(sub.toJSON());
    await account.pushTest().catch(() => {});
    toast('Notifications on ✓ You will get a short summary after the market closes.');
    return true;
  } catch (err) {
    toast(err.message || 'Could not turn notifications on.', { error: true });
    return false;
  }
}

export async function disablePush() {
  try {
    const sub = await (await registration())?.pushManager.getSubscription();
    if (sub) {
      await account.pushUnsubscribe(sub.endpoint).catch(() => {});
      await sub.unsubscribe();
    }
    toast('Notifications off on this device.');
  } catch { /* ignore */ }
}
