import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCrossingsReport, rowFromCells } from '../lib/market.js';

test('crossings report: negative change in brackets and % cells do not shift the row', () => {
  const s = ['Daily Symbol Trading Summary', 'Exchange: CSE    Date: 12/10/2026', 'Company Name', 'Security', 'Trades', 'Volume', 'Turnover',
    'ACCESS ENGINEERING PLC', 'AEL.N0000', '30.00', '30.00', '29.50', '29.50', '29.50', '(0.50)', '-1.67%', '1', '2,000,000', '59,000,000.00',
    'HAYLEYS PLC', 'HAYL.N0000', '100.00', '100.00', '100.00', '100.00', '100.00', '0.00', '0.00%', '1', '100,000', '10,000,000.00',
    'ACME PLC', 'ACME.N0000', '-', '5.00', '5.00', '5.00', '5.00', '-', '-', '3', '1,000,000', '5,000,000.00'];
  const r = parseCrossingsReport(s);
  assert.equal(r.day, '2026-12-10');
  assert.deepEqual(r.items.map((x) => [x.symbol, x.qty, x.value]), [['AEL.N0000', 2000000, 59000000], ['HAYL.N0000', 100000, 10000000], ['ACME.N0000', 1000000, 5000000]]);
  assert.equal(r.largest.symbol, 'AEL.N0000');
  assert.equal(r.value, 74000000);
});

test('crossings row: a shifted row (price far from the day range) is skipped, not saved wrong', () => {
  assert.equal(rowFromCells(['20.50', '19.80', '20.00', '12', '5,000,000', '1,005,000.00']), null);
  assert.deepEqual(rowFromCells(['0.00', '104.00', '104.00', '104.00', '104.00', '0.00', '1', '500,000', '52,000,000.00']), { trades: 1, qty: 500000, value: 52000000, price: 104 });
});

test('crossings report 2026-12-10: wrapped turnover (2,209,415,605.0 / 0) is joined, ATL is the largest', async () => {
  const { readFileSync } = await import('node:fs');
  const { pdfStrings } = await import('../lib/pdftext.js');
  const r = parseCrossingsReport(pdfStrings(readFileSync(new URL('./fixtures/crossings-2026-12-10.pdf', import.meta.url))));
  assert.equal(r.day, '2026-12-10');
  assert.equal(r.items.length, 8);
  assert.deepEqual(r.skipped, []);
  assert.equal(r.largest.symbol, 'ATL.N0000');
  assert.equal(r.largest.qty, 76186745);
  assert.equal(r.largest.value, 2209415605);
  assert.equal(r.value, 2670905420);
});
