/**
 * Premium: AI summary of a company's financial report (quarterly / annual) from
 * the CSE (cdn.cse.lk PDF). The AI reads the PDF and returns the key figures with
 * last year's comparison, a few factual highlights and a short summary in
 * English, Sinhala and Tamil. Cached for everyone, so each report is read once.
 *
 * Facts only: no advice, opinions on value, recommendations or forecasts.
 *
 * Redis: qsum:<sha1(url)> JSON (180 days) · rl:qsum-g:<day> global daily cap
 */
import { createHash } from 'node:crypto';
import { getDb } from './db.js';
import { fetchWithTimeout } from './http.js';
import { pdfStrings } from './pdftext.js';

const MAX_PDF = 18 * 1024 * 1024;
const TTL = 180 * 86400;

/** Only CSE's own document host. */
export function reportUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'https:' || u.hostname !== 'cdn.cse.lk' || !/\.pdf$/i.test(u.pathname)) return null;
    return u.toString();
  } catch { return null; }
}

const PROMPT = `You read financial reports of companies listed on the Colombo Stock Exchange (Sri Lanka).
From this report, extract facts ONLY as written in it. Return ONLY valid JSON, no markdown fences:
{
 "company": string, "period": string (e.g. "Quarter ended 30 September 2026" or "Year ended 31 March 2026"),
 "group": true if figures are Group/consolidated (else company),
 "currency": string (e.g. "LKR '000"),
 "months": number (length of the period the figures cover: 3, 6, 9 or 12),
 "figures": [ { "name": one of "Revenue","Gross profit","Operating profit","Profit before tax","Profit after tax","Profit attributable to owners","EPS (Rs)","Net assets per share (Rs)","Total assets","Total equity","Total liabilities","Interest-bearing borrowings","Cash and cash equivalents","Net cash from operating activities","Shares in issue",
                "current": number, "prior": number|null } ],
 "highlights": [ up to 4 short factual sentences, e.g. "Revenue rose 12% year on year to Rs 4.2 Bn." ],
 "summary_en": string (max 70 words, plain English, facts only),
 "summary_si": string (the same in simple Sinhala),
 "summary_ta": string (the same in simple Tamil)
}
Rules: for interim reports use the cumulative year-to-date columns (e.g. six or nine months) and their comparative (same period last year); balance sheet items as at the period end vs the prior year end. Numbers as plain numbers in the report's unit (no commas). Use null if not given.
Never give opinions, advice, valuation views, buy/sell/hold words or predictions.`;

function parseJson(text) {
  const t = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  const obj = JSON.parse(t.slice(start, end + 1));
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  return {
    company: String(obj.company || '').slice(0, 120),
    period: String(obj.period || '').slice(0, 120),
    group: !!obj.group,
    months: [3, 6, 9, 12].includes(Number(obj.months)) ? Number(obj.months) : null,
    currency: String(obj.currency || '').slice(0, 30),
    figures: (Array.isArray(obj.figures) ? obj.figures : []).slice(0, 16).map((f) => ({ name: String(f.name || '').slice(0, 50), current: num(f.current), prior: num(f.prior) }))
      .filter((f) => f.name && f.current != null),
    highlights: (Array.isArray(obj.highlights) ? obj.highlights : []).slice(0, 4).map((h) => String(h).slice(0, 240)),
    summary: { en: String(obj.summary_en || '').slice(0, 900), si: String(obj.summary_si || '').slice(0, 1200), ta: String(obj.summary_ta || '').slice(0, 1400) },
  };
}

async function viaGemini(pdf, prompt = PROMPT) {
  if (pdf.length > 14 * 1024 * 1024) throw new Error('gemini: PDF too large to send inline');
  const models = [...new Set([process.env.GEMINI_MODEL, 'gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.5-flash-lite'].filter(Boolean))];
  let last;
  for (const model of models) {
    const res = await fetchWithTimeout(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ inline_data: { mime_type: 'application/pdf', data: pdf.toString('base64') } }, { text: prompt }] }],
        generationConfig: { temperature: 0.1, maxOutputTokens: 4096, responseMimeType: 'application/json' },
      }),
    }, 45000);
    if (!res.ok) { last = new Error(`gemini ${model} ${res.status}`); if (res.status === 401 || res.status === 403) throw last; continue; }
    const d = await res.json();
    const text = (d?.candidates?.[0]?.content?.parts || []).filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('');
    if (text) return text;
    last = new Error(`gemini ${model} empty`);
  }
  throw last || new Error('gemini failed');
}

async function viaAnthropic(pdf, prompt = PROMPT) {
  const res = await fetchWithTimeout('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
      max_tokens: 2500,
      messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf.toString('base64') } }, { type: 'text', text: prompt }] }],
    }),
  }, 50000);
  if (!res.ok) throw new Error(`anthropic ${res.status}`);
  const d = await res.json();
  return (d?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

/**
 * Pure: the parts of a long report that hold the main statements (income statement,
 * balance sheet, cash flow), so the text fits a small AI request. The text is cut into
 * blocks; blocks with the most statement words AND numbers win (tables, not the contents page).
 */
export function keyParts(text, max = 14000) {
  if (text.length <= max) return text;
  const size = 1750;
  const terms = [/revenue|turnover/gi, /profit (for|attributable)|attributable to/gi, /earnings per share/gi, /net assets? (value )?per share/gi,
    /total equity/gi, /borrowings|interest[- ]bearing/gi, /cash and cash equivalents/gi, /operating activities/gi, /total liabilities/gi, /profit before tax/gi];
  const blocks = [];
  for (let i = 0; i < text.length; i += size) {
    const t = text.slice(i, i + size);
    const words = terms.reduce((n, re) => n + (t.match(re)?.length || 0), 0);
    const nums = (t.match(/\(?\d{1,3}(,\d{3})+\)?/g) || []).length;
    blocks.push({ i, t, score: words ? words * 3 + Math.min(nums, 60) : 0 });
  }
  const pick = blocks.filter((x) => x.score > 0).sort((x, y) => y.score - x.score).slice(0, Math.floor(max / size)).sort((x, y) => x.i - y.i);
  return (pick.length ? pick.map((x) => x.t).join(' … ') : text.slice(0, max)).slice(0, max + 50);
}

async function viaGroqText(pdf, prompt = PROMPT, minText = 1500) {
  let text = '';
  try { text = pdfStrings(pdf, MAX_PDF).join(' ').replace(/\s+/g, ' '); } catch { text = ''; }
  if (text.length < minText) throw new Error('no text layer');
  text = keyParts(text);
  const res = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
    body: JSON.stringify({
      model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
      messages: [{ role: 'system', content: prompt }, { role: 'user', content: `Document text (parts, may be out of order):\n${text}` }],
      temperature: 0.1, max_tokens: 2000, response_format: { type: 'json_object' },
    }),
  }, 45000);
  if (!res.ok) throw new Error(`groq ${res.status}`);
  const d = await res.json();
  return String(d?.choices?.[0]?.message?.content || '');
}

/** url (validated) -> cached or fresh summary. Throws Error with .status on failure. */
export async function summariseReport(url) {
  const db = getDb();
  const key = `qsum:${createHash('sha1').update(url).digest('hex')}`;
  const hit = await db.get(key);
  if (hit) {
    const h = typeof hit === 'string' ? JSON.parse(hit) : hit;
    const thin = (h.figures || []).length < 4 && !(h.retry >= 2);
    if (!thin || Date.now() - (h.at || 0) < 3600_000) return { ...h, cached: true };
    var retryCount = (h.retry || 0) + 1; // read again: the first read found too few figures
  }

  const providers = [
    process.env.GEMINI_API_KEY && viaGemini,
    process.env.ANTHROPIC_API_KEY && viaAnthropic,
    process.env.GROQ_API_KEY && viaGroqText,
  ].filter(Boolean);
  if (!providers.length) throw Object.assign(new Error('AI is not set up on this site.'), { status: 503 });
  if (await db.incr(`rl:qsum-g:${new Date().toISOString().slice(0, 10)}`, 86400) > Number(process.env.QSUM_PER_DAY || 300)) {
    throw Object.assign(new Error('Daily limit for report summaries reached. Please try tomorrow.'), { status: 429 });
  }
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0 (SL Market Watch)', Accept: 'application/pdf' } }, 20000);
  if (!res.ok) throw Object.assign(new Error(`The CSE did not send the report (${res.status}).`), { status: 502 });
  const pdf = Buffer.from(await res.arrayBuffer());
  if (pdf.length > MAX_PDF) throw Object.assign(new Error('This report is too large to read.'), { status: 413 });

  let lastErr;
  const errs = [];
  for (const p of providers) {
    try {
      const out = { ...parseJson(await p(pdf)), url, at: Date.now(), ...(typeof retryCount === 'number' ? { retry: retryCount } : {}) };
      if (!out.figures.length && !out.summary.en) throw new Error('nothing extracted');
      await db.set(key, JSON.stringify(out), { ex: TTL });
      return out;
    } catch (err) {
      lastErr = err;
      errs.push(String(err?.message || err).slice(0, 60));
      console.warn('[reports]', err?.message || err);
    }
  }
  const why = errs.join(' · ');
  const hint = /429/.test(why) ? ' (the AI service is busy or its daily free limit is used up)' : /no text layer/.test(why) ? ' (this PDF is a scanned image, which needs Gemini or Anthropic)' : /too large/.test(why) ? ' (the PDF is very large)' : '';
  throw Object.assign(new Error(`The AI could not read this report right now${hint}. Please try again later. [${why || 'no details'}]`), { status: 502, cause: lastErr });
}

/** Downloads a cdn.cse.lk PDF (size-checked). */
export async function fetchCsePdf(url, max = MAX_PDF) {
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0 (SL Market Watch)', Accept: 'application/pdf' } }, 20000);
  if (!res.ok) throw Object.assign(new Error(`The CSE did not send the document (${res.status}).`), { status: 502 });
  const pdf = Buffer.from(await res.arrayBuffer());
  if (pdf.length > max) throw Object.assign(new Error('This document is too large to read.'), { status: 413 });
  return pdf;
}

/** Any AI provider that is set up reads `pdf` with `prompt`; returns the raw text answer. */
export async function readPdfWithAi(pdf, prompt) {
  const providers = [
    process.env.GEMINI_API_KEY && ((b) => viaGemini(b, prompt)),
    process.env.ANTHROPIC_API_KEY && ((b) => viaAnthropic(b, prompt)),
    process.env.GROQ_API_KEY && ((b) => viaGroqText(b, prompt, 200)),
  ].filter(Boolean);
  if (!providers.length) throw Object.assign(new Error('AI is not set up on this site.'), { status: 503 });
  let lastErr;
  for (const p of providers) {
    try { const t = await p(pdf); if (t) return t; } catch (err) { lastErr = err; console.warn('[reports] ai', err?.message || err); }
  }
  throw lastErr || new Error('AI failed');
}

export const __test = { parseJson };
