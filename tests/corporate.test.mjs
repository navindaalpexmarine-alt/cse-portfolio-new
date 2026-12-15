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
