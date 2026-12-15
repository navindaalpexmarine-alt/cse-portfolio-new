import test from 'node:test';
import assert from 'node:assert/strict';
import { corporateFromAnnouncements, splitCorporateActions } from '../lib/cse.js';
import { nextInterestDate, premiumExtras } from '../lib/digest.js';

test('rights / debentures: split by CSE category name, announcements as a fallback', () => {
  const r = splitCorporateActions({ Announcement: { 'CASH DIVIDEND': [{ symbol: 'A' }], 'RIGHTS ISSUE': [{ symbol: 'HAYL.N0000' }], 'DEBENTURE ISSUE': [{ symbol: 'SEYB.N0000' }], 'LISTING OF DEBENTURES': [{ symbol: 'X' }] } });
  assert.deepEqual(r.rights.map((x) => x.symbol), ['HAYL.N0000']);
  assert.deepEqual(r.debentures.map((x) => x.symbol), ['SEYB.N0000', 'X']);
  assert.equal(r.rights[0].category, 'RIGHTS ISSUE');
  const a = corporateFromAnnouncements({ approvedAnnouncements: [
    { symbol: 'TAJ.N0000', announcementCategory: 'RIGHTS ISSUE' },
    { symbol: 'B', type: 'Debenture Issue' },
    { symbol: 'C', announcementCategory: 'CASH DIVIDEND' },
  ] });
  assert.deepEqual(a.rights.map((x) => x.symbol), ['TAJ.N0000']);
  assert.deepEqual(a.debentures.map((x) => x.symbol), ['B']);
  assert.equal(a.rights[0].fromAnnouncement, true);
});

test('debenture interest dates and e-mail reminder', () => {
  assert.equal(nextInterestDate('2025-03-15', 2, '2030-03-15', '2026-12-15'), '2027-03-15');
  assert.equal(nextInterestDate('2026-01-31', 12, '', '2026-12-15'), '2026-12-31', 'month-end kept');
  assert.equal(nextInterestDate('2020-01-01', 1, '2026-01-01', '2026-12-15'), null, 'matured');
  const now = Date.parse('2026-12-10T06:00:00Z');
  const ex = premiumExtras({ assets: [{ type: 'Debenture', name: 'SEYB 2025', amount: 100000, rate: 12, freq: 4, start: '2025-09-15', maturity: '2030-09-15' }] }, { cross: null, dealings: [] }, now);
  assert.equal(ex.maturities.length, 1);
  assert.equal(ex.maturities[0].maturity, '2026-12-15');
  assert.equal(ex.maturities[0].amount, 3000);
  assert.match(ex.maturities[0].name, /interest/);
});

test('issue details: PDF links found anywhere; AI answer cleaned', async () => {
  const { pdfLinks, cleanIssue } = await import('../lib/issues.js');
  assert.deepEqual(pdfLinks({ reqBaseAnnouncement: { remarks: 'x' }, docs: [{ filePath: 'cmt/upload_cse_announcements/123_abc.pdf' }, { url: 'https://cdn.cse.lk/cmt/upload_report_file/9_1.pdf' }, { logo: 'upload_logo/1.jpeg' }] }),
    ['https://cdn.cse.lk/cmt/upload_cse_announcements/123_abc.pdf', 'https://cdn.cse.lk/cmt/upload_report_file/9_1.pdf']);
  const c = cleanIssue('```json\n{"kind":"debenture","company":"CBC","issue_size_rs":"2000000000","interest":[{"type":"Type A","tenure_years":3,"rate":12.5,"frequency":"annually"},{"type":"bad","rate":0}],"dates":[{"label":"Issue opens","date":"2026-12-08"},{"label":"x","date":"soon"}],"summary_en":"Facts."}\n```');
  assert.equal(c.kind, 'debenture');
  assert.equal(c.amount, 2000000000);
  assert.deepEqual(c.interest.map((i) => i.rate), [12.5]);
  assert.deepEqual(c.dates, [{ label: 'Issue opens', date: '2026-12-08' }]);
  assert.deepEqual(cleanIssue('{"kind":"rights","ratio_new":1,"ratio_held":3,"issue_price":12}').ratio, { x: 1, y: 3 });
});
