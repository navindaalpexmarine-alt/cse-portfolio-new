/**
 * Buy / Sell calculator with break-even price and profit check.
 */
import { state } from '../core/store.js';
import { $, fmt, num } from '../core/utils.js';
import { tickUp, tickDown } from '../core/ticks.js';

let mode = 'buy';

const row = (label, value, cls = '') => `<div class="res-row ${cls}"><span class="l">${label}</span><span class="v">${value}</span></div>`;

export function render() {
  const qty = num($('#cQty').value);
  const price = num($('#cPrice').value);
  const rate = state.commissionRate;
  const gross = qty * price;
  const fee = gross * (rate / 100);
  const be = $('#cBe');
  const pl = $('#cPL');

  if (mode === 'buy') {
    const total = gross + fee;
    const cps = qty > 0 ? total / qty : 0;
    const factor = 1 - rate / 100;
    const bePrice = qty > 0 && factor > 0 ? total / (qty * factor) : 0;
    $('#cResults').innerHTML =
      row('Gross (qty × price)', `Rs ${fmt(gross)}`) +
      row(`Commission (${fmt(rate)}%)`, `+ Rs ${fmt(fee)}`, 'neg') +
      row('Total cost (you pay)', `Rs ${fmt(total)}`, 'hi') +
      row('Cost / share', `Rs ${fmt(cps)}`);
    be.hidden = false;
    be.innerHTML = `<div class="t">Break-even Sell Price</div><div class="p">Rs ${fmt(bePrice)}</div>
      <div class="n">Selling above this (after sell commission) means no loss.</div>`;
    pl.innerHTML = row('See profit on the SELL tab', '—');
    return;
  }

  const net = gross - fee;
  $('#cResults').innerHTML =
    row('Gross (qty × sell)', `Rs ${fmt(gross)}`) +
    row(`Commission (${fmt(rate)}%)`, `− Rs ${fmt(fee)}`, 'neg') +
    row('Net (you receive)', `Rs ${fmt(net)}`, 'hi pos') +
    row('Net / share', `Rs ${fmt(qty > 0 ? net / qty : 0)}`);
  be.hidden = true;

  const buyCost = num($('#cBuyCost').value, NaN);
  if (!(buyCost > 0)) {
    pl.innerHTML = row('Enter buy cost to see P/L', '—');
    return;
  }
  const gl = net - buyCost;
  const pct = (gl / buyCost) * 100;
  const pos = gl >= 0;
  pl.innerHTML =
    row('Buy cost', `Rs ${fmt(buyCost)}`) +
    row(pos ? 'Profit' : 'Loss', `${pos ? '+' : ''}Rs ${fmt(gl)}`, pos ? 'pos' : 'neg') +
    row(`${pos ? 'Profit' : 'Loss'} %`, `${pos ? '+' : ''}${pct.toFixed(2)}%`, pos ? 'pos' : 'neg');
}

function setMode(m) {
  mode = m;
  const buy = $('#cTabBuy'), sell = $('#cTabSell');
  buy.className = 'calc-tab' + (m === 'buy' ? ' on-buy' : '');
  sell.className = 'calc-tab' + (m === 'sell' ? ' on-sell' : '');
  buy.setAttribute('aria-checked', String(m === 'buy'));
  sell.setAttribute('aria-checked', String(m === 'sell'));
  $('#cPriceLbl').textContent = m === 'buy' ? 'Market Price (Rs)' : 'Sell Price (Rs)';
  render();
}

/** Move the price one CSE tick (Rs 0.10 up to Rs 100, Rs 0.25 above). */
function stepPrice(dir) {
  const input = $('#cPrice');
  const cur = num(input.value);
  input.value = (dir > 0 ? tickUp(cur) : tickDown(cur)).toFixed(2);
  render();
}

export function init() {
  $('#cTabBuy').addEventListener('click', () => setMode('buy'));
  $('#cTabSell').addEventListener('click', () => setMode('sell'));
  ['#cQty', '#cPrice', '#cBuyCost'].forEach((id) => $(id).addEventListener('input', render));
  $('#cPriceUp').addEventListener('click', () => stepPrice(1));
  $('#cPriceDown').addEventListener('click', () => stepPrice(-1));
  $('#cPrice').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      stepPrice(e.key === 'ArrowUp' ? 1 : -1);
    }
  });

  // Mouse wheel over the focused price box moves one tick per notch
  // (like the old number box). Small trackpad scrolls are added up first
  // so the price doesn't race.
  let wheelAcc = 0;
  $('#cPrice').addEventListener('wheel', (e) => {
    if (document.activeElement !== e.currentTarget) return; // page scrolls as normal
    e.preventDefault();
    const px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
    wheelAcc += px;
    if (Math.abs(wheelAcc) >= 40) {
      stepPrice(wheelAcc < 0 ? 1 : -1); // wheel up = price up, one tick per notch
      wheelAcc = 0;
    }
  }, { passive: false });
  $('#cPrice').addEventListener('blur', () => { wheelAcc = 0; });
}

export default { init, render };
