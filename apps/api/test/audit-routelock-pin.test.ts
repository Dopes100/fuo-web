/**
 * AUDIT (reviewer routelock): pickup PIN lock-out ("5 wrong PINs and the trip is locked").
 * The wrong attempt is counted in a separate statement AFTER the transaction rolled back, so a burst of
 * guesses sent at the same moment is all checked against the old count. A FAILING test shows the hole.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const A = place('sandton'), B = place('rosebank');

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550381', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

const trip = async (id: string, who = 'rider') => (await t.call('GET', `/v1/trips/${id}`, tok[who])).body;
const rev = (s: string) => [...s].reverse().join('');

async function arrived() {
  t.clock.t = Date.now();
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [A, B] })).body;
  const b = await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId });
  expect(b.status).toBe(200);
  const id = b.body.id as string;
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
  const pin = (await trip(id)).pin as string;
  await t.call('POST', '/v1/driver/location', tok.thabo, A);   // the driver reaches the pickup ("arrived" checks the GPS)
  await t.call('POST', `/v1/trips/${id}/arrived`, tok.thabo);
  return { id, pin };
}
/** n different 4-digit guesses that are neither the PIN nor the PIN backwards. */
const wrongGuesses = (pin: string, n: number) => {
  const out: string[] = [];
  for (let g = 1000; out.length < n; g++) { const s = String(g); if (s !== pin && s !== rev(pin)) out.push(s); }
  return out;
};
async function finish(id: string) {
  await t.call('POST', `/v1/trips/${id}/complete`, tok.thabo, {});
  await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reason: 'audit clean-up' });
  await t.db.query(`UPDATE trips SET status = 'completed' WHERE id = $1 AND status NOT IN ('completed','cancelled')`, [id]);
}

describe('AUDIT pickup PIN lock-out', () => {
  it('guesses one after the other: locked after 5 (control: this is how it is meant to work)', async () => {
    const a = await arrived();
    const codes: string[] = [];
    for (const g of wrongGuesses(a.pin, 7)) codes.push((await t.call('POST', `/v1/trips/${a.id}/start`, tok.thabo, { pin: g })).body.error?.code ?? 'started');
    const right = await t.call('POST', `/v1/trips/${a.id}/start`, tok.thabo, { pin: a.pin });
    await finish(a.id);
    expect(codes).toEqual(['pin_wrong', 'pin_wrong', 'pin_wrong', 'pin_wrong', 'pin_wrong', 'pin_locked', 'pin_locked']);
    expect(right.body.error?.code).toBe('pin_locked');
  });

  it('60 guesses sent at the same moment: no more than 5 may be checked', async () => {
    const a = await arrived();
    const res = await Promise.all(wrongGuesses(a.pin, 60).map((g) => t.call('POST', `/v1/trips/${a.id}/start`, tok.thabo, { pin: g })));
    const codes = res.map((r) => r.body.error?.code ?? 'started');
    const counted = (await t.db.query('SELECT attempts FROM pins WHERE trip_id = $1', [a.id])).rows[0].attempts;
    await finish(a.id);
    expect({ checked: codes.filter((c) => c === 'pin_wrong').length, refused: codes.filter((c) => c === 'pin_locked').length, counted })
      .toEqual({ checked: 5, refused: 55, counted: 5 });
  });

  it('the right PIN as the 30th guess of one burst must not start the trip (the rider is not in the car), and somebody must be told', async () => {
    const a = await arrived();
    const w = wrongGuesses(a.pin, 59);
    const guesses = [...w.slice(0, 29), a.pin, ...w.slice(29)];
    const res = await Promise.all(guesses.map((g) => t.call('POST', `/v1/trips/${a.id}/start`, tok.thabo, { pin: g })));
    const status = (await trip(a.id)).status;
    const told = {
      riderMessages: (await t.db.query(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND (template ILIKE '%pin%' OR body ILIKE '%PIN%')`, [ids.rider])).rows[0].n,
      controlRoomIncidents: (await t.db.query('SELECT count(*)::int AS n FROM incidents WHERE trip_id = $1', [a.id])).rows[0].n,
      tripEvents: (await t.db.query(`SELECT count(*)::int AS n FROM trip_events WHERE trip_id = $1 AND type ILIKE '%pin%'`, [a.id])).rows[0].n,
    };
    await finish(a.id);
    expect({ status, wrongGuessesChecked: res.filter((r) => r.body.error?.code === 'pin_wrong').length, toldAboutWrongPins: told.riderMessages + told.controlRoomIncidents + told.tripEvents > 0 })
      .toEqual({ status: 'arrived', wrongGuessesChecked: 5, toldAboutWrongPins: true });
  });
});
