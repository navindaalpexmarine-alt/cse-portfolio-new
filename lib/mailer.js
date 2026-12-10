/**
 * Transactional e-mails (password reset, Premium payments, renewal reminders)
 * through Brevo, the same service as the daily summary.
 * Needs BREVO_API_KEY and DIGEST_FROM_EMAIL; without them sending is skipped.
 */
import { fetchWithTimeout } from './http.js';

export const SITE = () => (process.env.DIGEST_SITE_URL || 'https://cse-portfolio-new.vercel.app').replace(/\/+$/, '');
export const mailReady = () => !!(process.env.BREVO_API_KEY && process.env.DIGEST_FROM_EMAIL);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Owner addresses from ADMIN_EMAILS (comma separated). */
export const ownerEmails = () => String(process.env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

/**
 * Pure: branded e-mail. `lines` are paragraphs (plain text, escaped here);
 * `list` optional bullet lines; `cta` { label, url }.
 */
export function brand({ title, hello, lines = [], list = [], cta, foot = '' }) {
  const p = (t) => `<p style="margin:0 0 14px;font:15px/1.6 Arial,sans-serif;color:#111827">${esc(t)}</p>`;
  const html = `<!doctype html><html><body style="margin:0;background:#EEF0F3;padding:16px 8px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fff;border-radius:14px">
<tr><td style="padding:22px 24px;background:#0B0F14;border-radius:14px 14px 0 0">
  <div style="font:700 21px/1.2 Georgia,serif;color:#D4AF37">SL Market Watch</div>
  <div style="font:13px/1.5 Arial,sans-serif;color:#A3ADBF">${esc(title)}</div></td></tr>
<tr><td style="padding:22px 24px 6px">
  ${hello ? p(hello) : ''}${lines.map(p).join('')}
  ${list.length ? `<ul style="margin:0 0 14px;padding-left:18px;font:14px/1.7 Arial,sans-serif;color:#111827">${list.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}
</td></tr>
${cta ? `<tr><td align="center" style="padding:6px 24px 22px"><a href="${esc(cta.url)}" style="display:inline-block;background:#D4AF37;color:#0B0F14;font:700 15px Arial,sans-serif;text-decoration:none;padding:12px 26px;border-radius:999px">${esc(cta.label)}</a></td></tr>` : ''}
<tr><td style="padding:0 24px 22px;font:12px/1.6 Arial,sans-serif;color:#6B7280">${esc(foot || 'Tools to organise your own records. Not investment advice.')}</td></tr>
</table></td></tr></table></body></html>`;
  const text = [`SL Market Watch · ${title}`, '', hello, ...lines, ...list.map((l) => `- ${l}`), cta ? `${cta.label}: ${cta.url}` : '', '', foot || 'Tools to organise your own records. Not investment advice.']
    .filter((x) => x != null).join('\n');
  return { html, text };
}

/** Sends one e-mail. Returns false (and logs) when mail is not set up or Brevo refuses. */
export async function sendMail({ to, name, subject, html, text, replyTo }) {
  if (!mailReady()) { console.warn('[mailer] not configured, skipped:', subject); return false; }
  try {
    const res = await fetchWithTimeout('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: 'SL Market Watch', email: process.env.DIGEST_FROM_EMAIL },
        to: [{ email: to, ...(name ? { name } : {}) }],
        ...(replyTo ? { replyTo: { email: replyTo } } : {}),
        subject, htmlContent: html, textContent: text,
      }),
    }, 10_000);
    if (!res.ok) { console.warn('[mailer] Brevo', res.status, (await res.text().catch(() => '')).slice(0, 200)); return false; }
    return true;
  } catch (err) {
    console.warn('[mailer]', err?.message || err);
    return false;
  }
}
