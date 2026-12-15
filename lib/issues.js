/**
 * Rights issue / debenture issue details read from the CSE announcement PDF.
 * The CSE lists only the notice (company, category, date); the ratio, issue price,
 * interest rates and dates are inside the PDF. We find the PDF through
 * getAnnouncementById, let the AI read it once, and cache the facts for everyone.
 *
 * Redis: qiss:<announcementId> JSON (180 days; "none" for 1 day when nothing was found)
 *        rl:qiss-g:<day> global daily cap (ISSUE_READS_PER_DAY, default 150)
 */
import { csePost } from './cse.js';
import { getDb } from './db.js';
import { fetchCsePdf, readPdfWithAi, reportUrl } from './reports.js';

const TTL = 180 * 86400;

const PROMPT = `You read a Colombo Stock Exchange (Sri Lanka) announcement about a RIGHTS ISSUE or a DEBENTURE ISSUE.
Extract facts ONLY as written. Return ONLY valid JSON, no markdown:
{
 "kind": "rights" | "debenture" | "other",
 "company": string,
 "ratio_new": number|null, "ratio_held": number|null,   (rights: e.g. "one new share for every five" -> 1 and 5)
 "issue_price": number|null,                            (rights: Rs per new share)
 "issue_size_rs": number|null,                          (total amount to be raised, in rupees, plain number)
 "interest": [ { "type": string (e.g. "Type A"), "tenure_years": number|null, "rate": number (% a year), "frequency": "monthly"|"quarterly"|"semi-annually"|"annually"|"at maturity"|null, "aer": number|null, "fixed": true|false|null } ],
 "dates": [ { "label": string (e.g. "XR date", "Last day of renunciation", "Last day of acceptance and payment", "Issue opens", "Issue closes", "Date of allotment"), "date": "YYYY-MM-DD" } ],
 "rating": string|null,
 "summary_en": string (max 45 words, plain English, facts only)
}
Use null or [] when not given. Never give opinions, advice, buy/sell words or predictions.`;

/** Pure: every cdn.cse.lk PDF address found anywhere in a CSE response. */
export function pdfLinks(obj) {
  const out = new Set();
  const walk = (v) => {
    if (typeof v === 'string') {
      const m = v.match(/(?:https?:\/\/cdn\.cse\.lk\/)?((?:cmt|upload)[\w\-./%]*?\.pdf)/i);
      if (m) out.add(`https://cdn.cse.lk/${m[1].replace(/^\/+/, '')}`);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(obj);
  return [...out].map((u) => reportUrl(u)).filter(Boolean);
}

/** Pure: cleans the AI answer. */
export function cleanIssue(text) {
  const t = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const o = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const iso = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
  return {
    kind: ['rights', 'debenture'].includes(o.kind) ? o.kind : 'other',
    company: String(o.company || '').slice(0, 120),
    ratio: num(o.ratio_new) > 0 && num(o.ratio_held) > 0 ? { x: num(o.ratio_new), y: num(o.ratio_held) } : null,
    price: num(o.issue_price) > 0 ? num(o.issue_price) : null,
    amount: num(o.issue_size_rs) >= 1e6 ? num(o.issue_size_rs) : null,
    interest: (Array.isArray(o.interest) ? o.interest : []).slice(0, 8).map((i) => ({
      type: String(i?.type || '').slice(0, 30), tenure: num(i?.tenure_years), rate: num(i?.rate), freq: String(i?.frequency || '').slice(0, 20), aer: num(i?.aer), fixed: i?.fixed === true ? true : i?.fixed === false ? false : null,
    })).filter((i) => i.rate > 0 && i.rate < 50),
    dates: (Array.isArray(o.dates) ? o.dates : []).slice(0, 10).map((d) => ({ label: String(d?.label || '').slice(0, 50), date: iso(d?.date) })).filter((d) => d.label && d.date),
    rating: String(o.rating || '').slice(0, 40),
    summary: String(o.summary_en || '').slice(0, 400),
  };
}

/** announcementId -> { pdf, ...facts } (cached). */
export async function issueDetails(announcementId) {
  const id = String(announcementId || '');
  if (!/^\d{1,12}$/.test(id)) throw Object.assign(new Error('Bad announcement id.'), { status: 400 });
  const db = getDb();
  const key = `qiss:${id}`;
  const hit = await db.get(key);
  if (hit === 'none') return { none: true };
  if (hit) return { ...(typeof hit === 'string' ? JSON.parse(hit) : hit), cached: true };
  if ((await db.incr(`rl:qiss-g:${new Date().toISOString().slice(0, 10)}`, 86400)) > Number(process.env.ISSUE_READS_PER_DAY || 150)) {
    throw Object.assign(new Error('Daily limit reached. Open the announcement for details.'), { status: 429 });
  }
  let links = [];
  for (const form of [{ announcementId: id }, { id }]) {
    try { links = pdfLinks(JSON.parse(await csePost('getAnnouncementById', form))); } catch (err) { console.warn('[issues] lookup', err?.message || err); }
    if (links.length) break;
  }
  if (!links.length) { await db.set(key, 'none', { ex: 86400 }); return { none: true }; }
  const pdf = links[0];
  try {
    const out = { ...cleanIssue(await readPdfWithAi(await fetchCsePdf(pdf, 12 * 1024 * 1024), PROMPT)), pdf, links: links.slice(0, 4), at: Date.now() };
    await db.set(key, JSON.stringify(out), { ex: TTL });
    return out;
  } catch (err) {
    console.warn('[issues] read', err?.message || err);
    return { pdf, links: links.slice(0, 4), unread: true }; // still give the PDF link
  }
}
