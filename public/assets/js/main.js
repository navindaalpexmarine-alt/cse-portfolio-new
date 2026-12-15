/**
 * SL Market Watch – application entry point.
 *
 * Start-up: theme -> check the session (sign-in screen if needed) -> download
 * the user's portfolio from their account -> boot the app (router, live
 * prices, auto-refresh). Also wired here: keyboard shortcuts, multi-tab and
 * multi-device sync, offline notices, service worker.
 */
import { startTape } from './core/tape.js';
import { initToday } from './core/today.js';
import { initProHints } from './core/prohints.js';
import { initCorporate } from './core/corporate.js';
import { state, load, commit, onChange, reloadFromStorage, KEYS, ACCOUNT_KEYS, writeRaw } from './core/store.js';
import * as account from './core/account.js';
import * as sync from './core/sync.js';
import { showAuth, hideAuth } from './views/auth.js';
import { register, startRouter, refreshCurrent, current, go, viewIds } from './core/router.js';
import { refreshPrices, startAutoRefresh } from './core/prices.js';
import { applyChartTheme } from './core/loader.js';
import { $, num } from './core/utils.js';
import { toast } from './core/ui.js';
import { initSettings } from './views/settings.js';
import { initChatbot } from './views/chatbot.js';
import { initHowTo } from './core/howto.js';
import { initFeedback, setFeedbackUser } from './core/feedback.js';
import { initInstall } from './core/install.js';
import { initSupport } from './core/support.js';
import { initPremium } from './core/premium.js';
import { startVisits } from './core/visits.js';

import portfolio from './views/portfolio.js';
import calculator from './views/calculator.js';
import dividends from './views/dividends.js';
import charts from './views/charts.js';
import history from './views/history.js';
import news from './views/news.js';
import fundamentals from './views/fundamentals.js';
import technical from './views/technical.js';
import insights, { startReminders } from './views/insights.js';
import pro, { initPremiumView } from './views/premium.js';

/* ---------- views ---------- */
register('portfolio', portfolio);
register('calc', calculator);
register('div', dividends);
register('charts', charts);
register('history', history);
register('news', news);
register('fund', fundamentals);
register('tech', technical);
register('insights', insights);
register('pro', pro);

/* ---------- theme ---------- */
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  writeRaw(KEYS.theme, theme);
  const btn = $('#themeBtn');
  btn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
  btn.querySelector('use').setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#0B0F14' : '#F6F4EE');
  applyChartTheme();
  if (current() === 'tech') technical.onTheme();
  else refreshCurrent('theme');
}
const toggleTheme = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');

/* ---------- live-data banner ---------- */
function updateLiveBanner() {
  const down = state.live === 'down';
  $('#liveBanner').hidden = !down;
}

/* ---------- keyboard shortcuts ---------- */
function isTyping(el) {
  return el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
}
function onKey(e) {
  if (document.body.classList.contains('locked')) return;
  if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]')) return;
  if (isTyping(document.activeElement)) {
    if (e.key === 'Escape') document.activeElement.blur();
    return;
  }
  const ids = viewIds();
  if (/^[1-9]$/.test(e.key) && ids[Number(e.key) - 1]) { go(ids[Number(e.key) - 1]); e.preventDefault(); return; }
  switch (e.key) {
    case 'r': case 'R': refreshPrices(); break;
    case 't': case 'T': toggleTheme(); break;
    case '?': $('#helpDialog').showModal(); break;
    case '/': {
      const box = document.querySelector('main .view:not([hidden]) [data-search]');
      if (box) { e.preventDefault(); box.focus(); box.select?.(); }
      break;
    }
    default: return;
  }
}

/* ---------- sign-in ---------- */

/**
 * Public mode: open the app without forcing sign-in.
 * Returns the user when a session exists; otherwise null (guest).
 */
async function authenticate() {
  try {
    const { user } = await account.me();
    if (user) return await prepare(user);
  } catch (err) {
    if (err.code === 'offline') {
      const cached = sync.cachedAccount();
      if (cached) {
        await sync.startSession(cached, { offline: true });
        toast('Offline — showing the copy saved on this device', { ms: 4000 });
        return cached;
      }
    }
    // 401 / no session → guest. Other errors still allow browsing.
    if (err.status && err.status !== 401 && err.code !== 'offline') {
      console.warn('session check', err);
    }
  }
  return null;
}

/** Opens the sign-in screen; after success, reload so sync starts cleanly. */
async function promptSignIn(opts = {}) {
  let notice = '';
  let disabled = false;
  try {
    await account.me();
  } catch (err) {
    if (err.code === 'db_not_configured') {
      notice = 'Accounts are not set up on this site yet.';
      disabled = true;
    } else if (err.code === 'unavailable') {
      notice = 'The account service is not available right now.';
      disabled = true;
    } else if (err.code === 'offline') {
      notice = 'You are offline. Connect to the internet to sign in.';
    }
  }
  const user = await showAuth({ notice, disabled, token: opts.token || '' });
  if (!user) {
    hideAuth();
    return;
  }
  await prepare(user);
  location.reload();
}

/** Downloads (or imports) the user's portfolio before the app renders. */
async function prepare(user) {
  try {
    await sync.startSession(user);
  } catch (err) {
    console.warn('initial sync failed', err);
    await sync.startSession(user, { offline: true });
    toast('Could not reach your account — using the copy on this device for now', { error: true, ms: 5000 });
  }
  return user;
}

function showAccount(user) {
  setFeedbackUser(user);
  if (!user) {
    $('#accountInitial').textContent = '?';
    $('#accountBtn').setAttribute('aria-label', 'Sign in');
    const gb = $('#guestBanner');
    if (gb) gb.hidden = false;
    const ab = $('#aboutApp');
    if (ab) ab.hidden = false;
    return;
  }
  const label = (user.name || user.email || '?').trim();
  $('#accountInitial').textContent = label.charAt(0).toUpperCase();
  $('#accountBtn').setAttribute('aria-label', `Account: ${user.email}`);
  const gb = $('#guestBanner');
  if (gb) gb.hidden = true;
  // The public "about this app" text is for visitors and search engines, not signed-in users.
  const ab = $('#aboutApp');
  if (ab) ab.hidden = true;
}

/* ---------- boot ---------- */
function boot(user) {
  hideAuth();
  showAccount(user);
  load();
  // Sign-up with "daily summary" unticked: switch it off on the new account.
  try {
    if (user && localStorage.getItem('cse_digest_off_pending') === '1') {
      localStorage.removeItem('cse_digest_off_pending');
      state.settings.digestOptOut = true;
      commit('settings');
    }
  } catch { /* ignore */ }
  $('#commissionRate').value = state.commissionRate;

  onChange((topic) => {
    if (topic === 'live') { updateLiveBanner(); return; }
    if (topic === 'all') {
      $('#commissionRate').value = state.commissionRate;
      updateLiveBanner();
    }
    refreshCurrent(topic);
  });

  $('#commissionRate').addEventListener('change', (e) => {
    const v = num(e.target.value, NaN);
    if (!(v >= 0 && v < 50)) { e.target.value = state.commissionRate; toast('Commission must be between 0 and 50%', { error: true }); return; }
    state.commissionRate = v;
    commit('rate');
  });
  $('#refreshBtn').addEventListener('click', () => refreshPrices());
  $('#bannerRetryBtn').addEventListener('click', () => refreshPrices());
  $('#helpBtn').addEventListener('click', () => $('#helpDialog').showModal());
  document.addEventListener('keydown', onKey);
  initSettings();
  initChatbot();
  initPremium();
  initPremiumView();
  startReminders(); // XD reminders for your shares (Insights → Alerts)

  // Another tab saved changes -> reload so tabs never overwrite each other.
  // Another tab signed out / switched account -> restart this one too.
  window.addEventListener('storage', (e) => {
    if (e.key === KEYS.theme && e.newValue) setTheme(e.newValue);
    else if (e.key === ACCOUNT_KEYS.account || (e.key === null)) location.reload();
    else if (e.key && Object.values(KEYS).includes(e.key)) reloadFromStorage();
  });

  window.addEventListener('online', () => { toast('Back online'); refreshPrices({ silent: true }); });
  window.addEventListener('offline', () => toast('You are offline — showing saved data', { error: true }));

  // Coming back to the tab after a while: refresh once.
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); sync.flush(); return; }
    sync.pull(); // changes made on another device
    const sec = Number(state.settings.refreshSec) || 0;
    if (sec && hiddenAt && Date.now() - hiddenAt > sec * 1000) refreshPrices({ silent: true });
  });

  window.addEventListener('pagehide', () => sync.flush());

  // Guests land on News (public content); signed-in users on Portfolio.
  startRouter(user ? 'portfolio' : 'news');
  refreshPrices({ silent: true });
  startTape();
  initToday();
  initProHints();
  initCorporate();
  startAutoRefresh();

  $('#guestSignInBtn')?.addEventListener('click', () => promptSignIn());
}

async function start() {
  setTheme(document.documentElement.dataset.theme || 'dark');
  $('#themeBtn').addEventListener('click', toggleTheme);
  initHowTo(); // "Watch how it works" works on the sign-in screen too
  initFeedback();
  initInstall();
  initSupport();
  // Landing "Create a free account" button: open sign-up.
  document.addEventListener('click', async (e) => {
    if (!e.target.closest('[data-signup]')) return;
    e.preventDefault();
    const p = window.__csePromptSignIn?.();
    setTimeout(() => document.querySelector('[data-auth-tab="register"]')?.click(), 60);
    await p;
  });

  // Offline support + installable app (PWA). Not available on file:// or plain http (except localhost).
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').then(watchForUpdates).catch((err) => console.warn('SW registration failed', err));
  }

  const user = await authenticate();
  boot(user);
  startVisits(); // anonymous visitor count for the owner's page
  // Let Settings open sign-in when browsing as guest.
  window.__csePromptSignIn = promptSignIn;

  const qs = new URLSearchParams(location.search);
  // Friend's invite link: ?ref=CODE (used when this visitor creates an account).
  const refCode = qs.get('ref');
  if (refCode && /^[A-Za-z0-9]{5,12}$/.test(refCode)) {
    try { localStorage.setItem('cse_ref', JSON.stringify({ code: refCode.toUpperCase(), at: Date.now() })); } catch { /* ignore */ }
    window.history.replaceState(null, '', location.pathname + location.hash);
    if (!user) setTimeout(() => toast('A friend invited you 🎁 Create a free account. If you buy Premium later, you both get 1 month free.', { ms: 7000 }), 1200);
  }

  // Link from the "reset your password" e-mail: ?reset=<token>
  const resetTok = qs.get('reset');
  if (resetTok) {
    window.history.replaceState(null, '', location.pathname + location.hash); // keep the token out of history
    promptSignIn({ token: resetTok });
  }
}

start();

/**
 * Installed apps (Home Screen) stay open for days, so look for a new version whenever the app
 * comes back to the screen, and switch to it: straight away if nobody is looking, otherwise
 * with a small "New version · Update" bar.
 */
function watchForUpdates(reg) {
  let lastCheck = Date.now();
  const check = () => {
    if (document.visibilityState !== 'visible' || Date.now() - lastCheck < 10 * 60_000) return;
    lastCheck = Date.now();
    reg.update().catch(() => {});
  };
  document.addEventListener('visibilitychange', check);
  window.addEventListener('focus', check);
  setInterval(() => { lastCheck = 0; check(); }, 60 * 60_000);

  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return; // first install: nothing old on screen
    const reload = () => { if (!reloading) { reloading = true; location.reload(); } };
    if (document.visibilityState === 'hidden') { reload(); return; }
    // Do not interrupt someone typing in a form or dialog.
    if (document.querySelector('dialog[open]')) { document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && reload()); }
    if (document.getElementById('updateBar')) return;
    const bar = document.createElement('div');
    bar.id = 'updateBar';
    bar.className = 'install-nudge update-bar';
    bar.setAttribute('role', 'status');
    bar.innerHTML = '<img src="assets/icons/icon-192.png" alt="" width="40" height="40"><div><b>New version ready</b><span>Tap Update to get the latest features.</span></div><button class="btn primary sm" type="button">Update</button>';
    bar.querySelector('button').addEventListener('click', reload);
    document.body.appendChild(bar);
  });
}
