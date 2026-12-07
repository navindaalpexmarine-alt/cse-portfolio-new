/**
 * "Install app" (Progressive Web App).
 *  - Chrome / Edge / Samsung Internet (Android, Windows, Mac): uses the browser's own
 *    install prompt; [data-install] buttons appear only when it is available.
 *  - iPhone / iPad and other browsers: [data-install-help] opens short instructions.
 *  - Already installed (standalone): every install button stays hidden.
 *  - /#install (linked from the guides and other pages) starts the same flow.
 */
import { toast } from './ui.js';

let deferred = null;

const standalone = () => window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function platform() {
  const ua = navigator.userAgent;
  if (isIOS()) return /crios|fxios|edgios/i.test(ua) ? 'ios-other' : 'ios';
  if (/android/i.test(ua)) return 'android';
  if (/firefox/i.test(ua)) return 'firefox';
  return 'desktop';
}

const STEPS = {
  ios: ['Tap the <b>Share</b> button at the bottom of Safari (the square with an arrow).', 'Scroll down and tap <b>Add to Home Screen</b>.', 'Tap <b>Add</b>. SL Market Watch now opens from your home screen like an app.'],
  'ios-other': ['Open this page in <b>Safari</b> (iPhone only lets Safari add web apps).', 'Tap <b>Share</b>, then <b>Add to Home Screen</b>.', 'Tap <b>Add</b>.'],
  android: ['Tap the browser menu <b>⋮</b> at the top right.', 'Tap <b>Install app</b> or <b>Add to Home screen</b>.', 'Tap <b>Install</b>. The app appears with your other apps.'],
  firefox: ['Firefox on computers cannot install web apps.', 'Open this site in <b>Chrome</b> or <b>Edge</b>.', 'Click the install icon at the right of the address bar.'],
  desktop: ['Click the <b>install icon</b> at the right of the address bar (a screen with a down arrow), or open the browser menu.', 'Choose <b>Install SL Market Watch</b>.', 'It opens in its own window and gets a desktop / Start-menu shortcut.'],
};

function showHelp() {
  const dlg = document.getElementById('installDialog');
  if (!dlg) return;
  const list = document.getElementById('installSteps');
  list.innerHTML = STEPS[platform()].map((s) => `<li>${s}</li>`).join('');
  if (!dlg.open) dlg.showModal();
}

async function install() {
  if (standalone()) { toast('The app is already installed on this device.'); return; }
  if (!deferred) { showHelp(); return; }
  const prompt = deferred;
  deferred = null;
  prompt.prompt();
  try {
    const { outcome } = await prompt.userChoice;
    if (outcome === 'accepted') toast('Installing SL Market Watch…');
  } catch { /* ignore */ }
  update();
}

function update() {
  const can = !!deferred && !standalone();
  document.querySelectorAll('[data-install]').forEach((b) => { b.hidden = !can; });
  document.querySelectorAll('[data-install-help]').forEach((b) => { b.hidden = standalone(); });
}

export function initInstall() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // show our own button instead of the mini-infobar
    deferred = e;
    update();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    update();
    toast('Installed! Open SL Market Watch from your home screen.');
  });
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-install], [data-install-help]');
    if (!b) return;
    e.preventDefault();
    install();
  });
  document.getElementById('installClose')?.addEventListener('click', () => document.getElementById('installDialog')?.close());
  update();
  if (location.hash === '#install') {
    history.replaceState(null, '', location.pathname + location.search);
    setTimeout(install, 600);
  }
}
