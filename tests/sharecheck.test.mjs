import test from 'node:test';
import assert from 'node:assert/strict';
import { concentration, fundamentals, median, monthsOf, rsi, sma, technicals, unitOf } from '../public/assets/js/core/sharecheck-math.js';

test('share check: units, months, fundamentals and valuation from a report summary', () => {
  assert.equal(unitOf("LKR '000"), 1000);
  assert.equal(unitOf('Rs. Mn'), 1e6);
  assert.equal(monthsOf({ period: 'Six months ended 30 September 2026' }), 6);
  assert.equal(monthsOf({ months: 9 }), 9);
  const s = { period: 'Six months ended 30 September 2026', currency: "LKR '000", months: 6, figures: [
    { name: 'Revenue', current: 50000, prior: 40000 },
    { name: 'Profit attributable to owners', current: 5000, prior: 4000 },
    { name: 'EPS (Rs)', current: 2.5, prior: 2 },
    { name: 'Net assets per share (Rs)', current: 40, prior: 38 },
    { name: 'Total equity', current: 80000, prior: 76000 },
    { name: 'Interest-bearing borrowings', current: 40000, prior: null },
    { name: 'Cash and cash equivalents', current: 10000, prior: null },
  ] };
  const f = fundamentals(s, 50);
  assert.equal(f.revenue.growth, 25);
  assert.equal(f.profit.now, 5e6);
  assert.equal(f.eps.annual, 5);
  assert.equal(f.pe, 10);
  assert.equal(f.pb, 1.25);
  assert.equal(f.roe, 12.5);                 // 10 mn a year / 80 mn equity
  assert.equal(f.debtToEquity, 0.5);
  assert.equal(f.netCash, -30e6);
  assert.equal(f.peg, 0.4);                  // P/E 10 / EPS growth 25
  assert.equal(f.margin, 10);
  assert.equal(fundamentals({ ...s, figures: [{ name: 'EPS (Rs)', current: -1, prior: 1 }] }, 50).pe, null, 'no P/E for a loss');
});

test('share check: technical and risk maths', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([null, NaN]), null);
  assert.equal(sma([1, 2, 3, 4], 2), 3.5);
  assert.equal(rsi([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]), 100);
  const day = 86400000;
  const pts = Array.from({ length: 300 }, (_, i) => ({ t: i * day, p: 100 + (i < 150 ? i : 300 - i) }));
  const t = technicals(pts);
  assert.equal(t.high1y, 250);
  assert.ok(t.maxDrop < -55 && t.maxDrop > -65, String(t.maxDrop));
  assert.ok(t.ma50 > 0 && t.ma200 > 0);
  const c = concentration({ portfolioValue: 300000, shareValue: 0, sectorValue: 50000, amount: 100000 });
  assert.equal(c.share, 25);
  assert.equal(c.sector, 37.5);
});

test('company extras: finds the list in any CSE wrapper', async () => {
  const { listIn } = await import('../lib/companydata.js');
  assert.deepEqual(listIn({ reqSectors: [{ id: 1 }] }), [{ id: 1 }]);
  assert.deepEqual(listIn({ data: { items: [1, 2] } }), [1, 2]);
  assert.deepEqual(listIn(null), []);
});
