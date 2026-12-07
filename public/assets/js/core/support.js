/**
 * "Support us" dialog. Any [data-support] element opens it; /#support too.
 * Fill SUPPORT below to show a Ko-fi / Buy Me a Coffee button and bank-transfer details.
 * Sections with nothing configured stay hidden.
 */
import { toast } from './ui.js';

export const SUPPORT = {
  /** e.g. 'https://ko-fi.com/slmarketwatch' or 'https://buymeacoffee.com/slmarketwatch' */
  link: '',
  linkLabel: 'Support on Ko-fi',
  /** Sri Lankan bank transfer, or null. */
  bank: { bank: 'HNB (Hatton National Bank)', name: 'A D N Dayanjana', number: '085020377790', branch: 'Thalangama' },
};

const SITE = 'https://cse-portfolio-new.vercel.app/';

function render() {
  const linkBox = document.getElementById('supportLinkBox');
  const bankBox = document.getElementById('supportBankBox');
  if (linkBox) {
    linkBox.hidden = !SUPPORT.link;
    const a = document.getElementById('supportLink');
    if (a && SUPPORT.link) { a.href = SUPPORT.link; a.querySelector('span').textContent = SUPPORT.linkLabel; }
  }
  if (bankBox) {
    const b = SUPPORT.bank;
    bankBox.hidden = !(b && b.number);
    if (b && b.number) {
      document.getElementById('supportBankRows').innerHTML = [
        ['Bank', b.bank], ['Account name', b.name], ['Account number', b.number], ['Branch', b.branch],
      ].filter(([, v]) => v).map(([k, v]) => `<div><dt>${k}</dt><dd>${String(v).replace(/[<>&]/g, '')}</dd></div>`).join('');
    }
  }
  const none = document.getElementById('supportPaidNone');
  if (none) none.hidden = !!(SUPPORT.link || SUPPORT.bank?.number);
}

async function share() {
  const data = { title: 'SL Market Watch', text: 'Free share tracker for Sri Lankan investors: live prices, break-even price, dividends and a daily market summary.', url: SITE };
  try {
    if (navigator.share) { await navigator.share(data); return; }
    await navigator.clipboard.writeText(`${data.text} ${SITE}`);
    toast('Link copied. Paste it to a friend!');
  } catch { /* cancelled */ }
}

export function initSupport() {
  const dlg = document.getElementById('supportDialog');
  if (!dlg) return;
  render();
  const open = () => { if (!dlg.open) dlg.showModal(); };
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-support]')) {
      e.preventDefault();
      e.target.closest('dialog:not(#supportDialog)')?.close();
      open();
    }
  });
  document.getElementById('supportClose')?.addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  document.getElementById('supportShare')?.addEventListener('click', share);
  document.getElementById('supportCopyAcc')?.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(SUPPORT.bank?.number || ''); toast('Account number copied.'); } catch { /* ignore */ }
  });
  if (location.hash === '#support') {
    history.replaceState(null, '', location.pathname + location.search);
    setTimeout(open, 400);
  }
}
