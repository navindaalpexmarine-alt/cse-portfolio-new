/**
 * CSE price ticks (equity securities).
 * Price up to and including Rs 100 → tick Rs 0.10
 * Price above Rs 100             → tick Rs 0.25
 * Works in whole cents so floating-point errors never creep in.
 */
const BOUNDARY = 10000; // Rs 100.00 in cents

export const tickSize = (price) => (Number(price) > 100 ? 0.25 : 0.1);

/** Next valid CSE price strictly above `price`. */
export function tickUp(price) {
  const c = Math.max(0, Math.round((Number(price) || 0) * 100));
  const next = c < BOUNDARY
    ? Math.floor(c / 10) * 10 + 10
    : Math.floor(c / 25) * 25 + 25;
  return next / 100;
}

/** Next valid CSE price strictly below `price` (never below 0). */
export function tickDown(price) {
  const c = Math.max(0, Math.round((Number(price) || 0) * 100));
  const prev = c > BOUNDARY
    ? Math.ceil(c / 25) * 25 - 25
    : Math.ceil(c / 10) * 10 - 10;
  return Math.max(0, prev) / 100;
}
