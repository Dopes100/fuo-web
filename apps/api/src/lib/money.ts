/**
 * Money helpers. Every amount is an integer number of cents (ZAR).
 * Never use floating-point rands in a money path.
 */
export type Cents = number;

export function assertCents(n: number, label = 'amount'): Cents {
  if (!Number.isSafeInteger(n)) throw new Error(`${label} must be an integer number of cents, got ${n}`);
  return n;
}

/** Round to the nearest multiple of `step` cents, halves away from zero (e.g. step 50 = nearest R0.50). */
export function roundTo(n: number, step: number): Cents {
  const q = n / step;
  return Math.sign(q) * Math.round(Math.abs(q) + 1e-9) * step;
}

/** basis points: 1800 bps = 18%. Result rounded half-up to whole cents. */
export function bpsOf(amount: Cents, bps: number): Cents {
  assertCents(amount);
  return Math.floor((amount * bps + 5000) / 10000);
}

/**
 * The commission split. FUO's platform fee is `platformFeeBps` of the FARE ONLY.
 * The driver gets the rest of the fare plus 100% of tips and waiting fees.
 * Payment-gateway charges are paid by FUO out of its fee, never deducted from the driver.
 */
export function splitFare(fare: Cents, platformFeeBps: number, extrasToDriver: Cents = 0) {
  assertCents(fare, 'fare');
  assertCents(extrasToDriver, 'extras');
  if (platformFeeBps < 0 || platformFeeBps > 10000) throw new Error('platformFeeBps out of range');
  const driverFromFare = bpsOf(fare, 10000 - platformFeeBps);
  const platformFee = fare - driverFromFare;
  return { fare, platformFee, driverFromFare, driverTotal: driverFromFare + extrasToDriver, extrasToDriver };
}

/** Split an amount into n shares that add up EXACTLY to the amount (first shares get the extra cents). */
export function allocate(amount: Cents, n: number): Cents[] {
  assertCents(amount);
  if (!Number.isInteger(n) || n < 1) throw new Error('n must be >= 1');
  const base = Math.floor(amount / n);
  const rem = amount - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < rem ? 1 : 0));
}

export const rands = (c: Cents) => `R${(c / 100).toFixed(2)}`;
