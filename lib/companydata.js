/**
 * Company extras for the Premium Share check, all from public CSE endpoints:
 *  - the company's financial reports (getFinancialAnnouncement for a date range, then by symbol),
 *  - its GICS sector and industry group, the group's other companies, and the CSE's own
 *    industry-group P/E and P/B (GICSSectorSummery).
 * CSE field names are not documented, so values are found by name patterns.
 *
 * Redis: cse:gics:v1 (symbol -> group map, 7 days) · cse:reps:v1 (reports list, 6 hours)
 */
import { csePost } from './cse.js';
import { getDb } from './db.js';
import { fetchWithTimeout } from './http.js';

const BASE = 'https://www.cse.lk/api/';
const HEADERS = { Origin: 'https://www.cse.lk', Referer: 'https://www.cse.lk/', 'User-Agent': 'Mozilla/5.0 (CSEPortfolio/3.0)', Accept: 'application/json' };
const baseSym = (s) => String(s || '').toUpperCase().split('.')[0];

async function multipart(endpoint, fields) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  const res = await fetchWithTimeout(BASE + endpoint, { method: 'POST', headers: HEADERS, body: fd }, 9000);
  if (!res.ok) throw new Error(`CSE ${endpoint} ${res.status}`);
  return res.json();
}
const post = async (endpoint, form) => JSON.parse(await csePost(endpoint, form));

/** Pure: the first array found in a CSE response (they wrap lists in different keys). */
export function listIn(d) {
  if (Array.isArray(d)) return d;
  if (d && typeof d === 'object') {
    for (const v of Object.values(d)) if (Array.isArray(v)) return v;
    for (const v of Object.values(d)) { const inner = v && typeof v === 'object' ? listIn(v) : null; if (inner?.length) return inner; }
  }
  return [];
}
const pickKey = (o, re) => { for (const [k, v] of Object.entries(o || {})) if (re.test(k) && v != null && v !== '') return v; return null; };
const idOf = (o, re = /^(id|sectorId|industryGroupId|groupId)$/i) => pickKey(o, re);
const nameOf = (o) => String(pickKey(o, /^(name|sectorName|industryGroupName|groupName|description|industryGroup|sector)$/i) || '').trim();
const num = (v) => { const n = Number(String(v ?? '').replace(/[^\d.-]/g, '')); return Number.isFinite(n) && n !== 0 ? n : null; };

/** symbol -> { sector, group } and group -> { pe, pb, members } (built once a week). */
async function gicsMap(debug) {
  const db = getDb();
  const hit = await db.get('cse:gics:v2');
  if (hit) return typeof hit === 'string' ? JSON.parse(hit) : hit;
  const map = { bySymbol: {}, groups: {} };
  const note = (k, v) => { if (debug && !(k in debug)) debug[k] = v; };
  let rawSectors = null;
  try { rawSectors = await post('GICSSectors'); } catch (err) { note('sectorsError', String(err?.message || err)); }
  if (!rawSectors) {
    try { const r = await fetchWithTimeout(BASE + 'GICSSectors', { headers: HEADERS }, 9000); rawSectors = await r.json(); } catch (err) { note('sectorsGetError', String(err?.message || err)); }
  }
  note('sectorsShape', rawSectors && typeof rawSectors === 'object' ? Object.keys(rawSectors).slice(0, 6) : typeof rawSectors);
  const sectors = listIn(rawSectors).slice(0, 20);
  note('sectorsCount', sectors.length);
  note('sectorSample', sectors[0] || null);
  const work = sectors.map(async (s) => {
    const sid = idOf(s, /^(id|sectorId)$/i);
    if (sid == null) return;
    let groups = [];
    try { const raw = await multipart('GICSIndustryGroup', { sectorId: sid }); note('groupsShape', raw && typeof raw === 'object' ? Object.keys(raw).slice(0, 6) : typeof raw); groups = listIn(raw); note('groupSample', groups[0] || null); } catch (err) { note('groupsError', String(err?.message || err)); }
    await Promise.all(groups.slice(0, 12).map(async (g) => {
      const gid = idOf(g, /^(id|industryGroupId|groupId)$/i);
      if (gid == null) return;
      const gname = nameOf(g) || nameOf(s);
      let comps = [];
      try { const raw = await multipart('gics_sector_companies', { sectorId: sid, industryGroupId: gid }); comps = listIn(raw); note('companySample', comps[0] || null); } catch (err) { note('companiesError', String(err?.message || err)); }
      const members = comps.map((c) => baseSym(pickKey(c, /^(symbol|securitySymbol)$/i))).filter(Boolean);
      map.groups[gname] = { ...(map.groups[gname] || {}), sector: nameOf(s), members: [...new Set([...(map.groups[gname]?.members || []), ...members])] };
      for (const m of members) map.bySymbol[m] = { sector: nameOf(s), group: gname };
    }));
  });
  await Promise.race([Promise.all(work), new Promise((r) => setTimeout(r, 25000))]);
  // If CSE ignored the group filter, every group gets the same list: then group membership is useless.
  const sigs = Object.values(map.groups).map((g) => (g.members || []).slice().sort().join(','));
  const distinct = new Set(sigs.filter(Boolean)).size;
  note('groupsBuilt', sigs.length);
  note('distinctMemberLists', distinct);
  if (sigs.length > 2 && distinct < sigs.length / 2) { map.bySymbol = {}; Object.values(map.groups).forEach((g) => { g.members = []; }); note('gicsUnreliable', true); }
  note('symbolsMapped', Object.keys(map.bySymbol).length);
  try {
    const rawSum = await post('GICSSectorSummery');
    note('summarySample', listIn(rawSum)[0] || null);
    for (const r of listIn(rawSum)) {
      const g = nameOf(r);
      if (!g) continue;
      map.groups[g] = { ...(map.groups[g] || {}), pe: num(pickKey(r, /^(per|pe|peRatio|priceEarning)/i)), pb: num(pickKey(r, /^(pbv|pb|priceBook)/i)) };
    }
  } catch { /* optional */ }
  if (Object.keys(map.bySymbol).length > 20 || map.groups && Object.keys(map.groups).length) await db.set('cse:gics:v2', JSON.stringify(map), { ex: 7 * 86400 });
  return map;
}

const iso = (d) => d.toISOString().slice(0, 10);

/** All financial reports of the last ~2 years (cached 6 h), as { base, title, date, url }. */
async function reportsList() {
  const db = getDb();
  const hit = await db.get('cse:reps:v1');
  if (hit) return typeof hit === 'string' ? JSON.parse(hit) : hit;
  const to = new Date();
  const from = new Date(Date.now() - 730 * 86400000);
  let rows = [];
  for (const form of [{ fromDate: iso(from), toDate: iso(to) }, {}]) {
    try { rows = listIn(await post('getFinancialAnnouncement', form)); } catch { rows = []; }
    if (rows.length > 50) break;
  }
  const out = rows.map((a) => ({
    base: baseSym(a.symbol), title: String(a.fileText || a.name || 'Financial report').slice(0, 120),
    date: String(a.uploadedDate || a.manualDate || a.createdDate || ''),
    url: a.path ? `https://cdn.cse.lk/${String(a.path).replace(/^\/+/, '')}` : '',
  })).filter((r) => r.base && r.url);
  if (out.length) await db.set('cse:reps:v1', JSON.stringify(out), { ex: 6 * 3600 });
  return out;
}

/** Share check extras for one symbol. */
export async function companyExtras(symbol, wantDebug = false) {
  const base = baseSym(symbol);
  const debug = wantDebug ? {} : null;
  const [g, reps] = await Promise.allSettled([gicsMap(debug), reportsList()]);
  const map = g.status === 'fulfilled' ? g.value : { bySymbol: {}, groups: {} };
  const where = map.bySymbol[base] || null;
  const group = where ? map.groups[where.group] || {} : {};
  return {
    sector: where?.sector || null,
    group: where?.group || null,
    groupPE: group.pe ?? null,
    groupPB: group.pb ?? null,
    peers: (group.members || []).filter((m) => m !== base).slice(0, 30),
    reports: (reps.status === 'fulfilled' ? reps.value : []).filter((r) => r.base === base).slice(0, 12),
    ...(debug ? { debug: { ...debug, gicsError: g.status === 'rejected' ? String(g.reason?.message || g.reason) : null, reportsTotal: reps.status === 'fulfilled' ? reps.value.length : String(reps.reason) } } : {}),
  };
}
