/**
 * Premium: turns a plain-language screener request ("banks with yield over 5%
 * and turnover above 10 million") into filter settings. It only builds a
 * filter; it never picks or recommends shares.
 */
import { fetchWithTimeout } from './http.js';

export const FIELDS = ['price', 'pct', 'turnover', 'volume', 'trades', 'yield', 'surge'];

const prompt = (sectors) => `You convert a request about filtering Colombo Stock Exchange shares into JSON filter settings.
Fields (numbers): price (Rs), pct (today's % change), turnover (Rs, today), volume (shares today), trades (count today), yield (dividend yield % from last 12 months of cash dividends), surge (today's turnover ÷ 20-day average, e.g. 3 = three times).
Sectors (use exactly one of these or null): ${sectors.join(' | ')}
Return ONLY JSON: {"sector": string|null, "min": {field: number}, "max": {field: number}, "sort": field, "dir": "desc"|"asc", "mine": boolean, "text": string, "note": string}
- "mine": true only if the user says my/our shares, portfolio or watchlist.
- "text": a company name or symbol fragment to search for, else "".
- Millions: "10 million"/"10 Mn"/"1 crore" = 10000000. Billions = 1000000000.
- "note": one short sentence (same language as the request) saying what the filter does. Never recommend, rank as good/bad or predict.
- If the request asks which share to buy or sell, return no min/max, sort "turnover", and a note saying you can only filter by facts.`;

function clean(raw, sectors) {
  const t = String(raw || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  const o = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
  const nums = (m) => Object.fromEntries(Object.entries(m && typeof m === 'object' ? m : {})
    .filter(([k, v]) => FIELDS.includes(k) && Number.isFinite(Number(v))).map(([k, v]) => [k, Number(v)]));
  return {
    sector: sectors.includes(o.sector) ? o.sector : null,
    min: nums(o.min), max: nums(o.max),
    sort: FIELDS.includes(o.sort) ? o.sort : 'turnover',
    dir: o.dir === 'asc' ? 'asc' : 'desc',
    mine: o.mine === true,
    text: String(o.text || '').replace(/[^\w .&-]/g, '').slice(0, 40),
    note: String(o.note || '').slice(0, 200),
  };
}

export async function screenFromText(text, sectors) {
  const sys = prompt(sectors);
  const q = String(text || '').slice(0, 300);
  const tries = [];
  if (process.env.GROQ_API_KEY) tries.push(async () => {
    const r = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      body: JSON.stringify({ model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b', temperature: 0, max_tokens: 500, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: sys }, { role: 'user', content: q }] }),
    }, 15000);
    if (!r.ok) throw new Error(`groq ${r.status}`);
    return (await r.json())?.choices?.[0]?.message?.content;
  });
  if (process.env.GEMINI_API_KEY) tries.push(async () => {
    const r = await fetchWithTimeout(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(process.env.GEMINI_MODEL || 'gemini-2.5-flash')}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: sys }] }, contents: [{ role: 'user', parts: [{ text: q }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 800, responseMimeType: 'application/json' } }),
    }, 15000);
    if (!r.ok) throw new Error(`gemini ${r.status}`);
    return ((await r.json())?.candidates?.[0]?.content?.parts || []).filter((p) => p.text && !p.thought).map((p) => p.text).join('');
  });
  if (!tries.length) throw Object.assign(new Error('AI is not set up on this site.'), { status: 503 });
  let last;
  for (const t of tries) {
    try { return clean(await t(), sectors); } catch (err) { last = err; console.warn('[screenai]', err?.message || err); }
  }
  throw Object.assign(new Error('The AI could not read that. Try the filters instead.'), { status: 502, cause: last });
}

export const __test = { clean };
