/**
 * CSE tick-size stepping used by the calculator's −/+ price buttons.
 * Run with:  npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tickSize, tickUp, tickDown } from '../public/assets/js/core/ticks.js';

test('tick size is Rs 0.10 up to and including Rs 100, Rs 0.25 above', () => {
  assert.equal(tickSize(25), 0.1);
  assert.equal(tickSize(100), 0.1);
  assert.equal(tickSize(100.25), 0.25);
  assert.equal(tickSize(349.25), 0.25);
});

test('tickUp moves Rs 0.10 below 100 and Rs 0.25 from 100 up', () => {
  assert.equal(tickUp(25), 25.1);
  assert.equal(tickUp(19.9), 20);
  assert.equal(tickUp(99.9), 100);
  assert.equal(tickUp(100), 100.25);
  assert.equal(tickUp(153), 153.25);
  assert.equal(tickUp(0), 0.1);
});

test('tickDown moves Rs 0.25 above 100 and Rs 0.10 from 100 down', () => {
  assert.equal(tickDown(153), 152.75);
  assert.equal(tickDown(100.25), 100);
  assert.equal(tickDown(100), 99.9);
  assert.equal(tickDown(25), 24.9);
  assert.equal(tickDown(0.1), 0);
  assert.equal(tickDown(0), 0);
});

test('off-tick typed prices snap to the next valid tick', () => {
  assert.equal(tickUp(25.03), 25.1);
  assert.equal(tickDown(25.03), 25);
  assert.equal(tickUp(100.1), 100.25);
  assert.equal(tickDown(100.1), 100);
  assert.equal(tickUp(152.9), 153);
  assert.equal(tickDown(152.9), 152.75);
});

test('repeated steps never drift (no floating-point error)', () => {
  let p = 95;
  for (let i = 0; i < 60; i++) p = tickUp(p);
  assert.equal(p, 102.5); // 50 steps of 0.10 to 100, then 10 of 0.25
  for (let i = 0; i < 60; i++) p = tickDown(p);
  assert.equal(p, 95);
});
