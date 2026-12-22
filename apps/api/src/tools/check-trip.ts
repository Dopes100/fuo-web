/**
 * Full trip check for a TEST server: one rider and one driver go through the real API, from sign-up to payment.
 *
 *   node apps/api/dist/tools/check-trip.js
 *   (on the test server: docker compose exec api node apps/api/dist/tools/check-trip.js)
 *
 * It does what two phones and the staff console would do: signs up a rider (on-screen code, profile, simulated ID
 * check, test card) and a driver (application, documents, vehicle, bank), approves the driver as staff, then books,
 * matches, picks up with the PIN, drives, finishes and pays with the test card. Each run adds two test accounts.
 * It refuses to run unless the server is in test mode, so it can never touch real money or real people.
 * Prints PASS or FAIL per step and exits 1 on the first failure.
 */
import { randomInt } from 'node:crypto';
import { loadConfig } from '../config.js';

const cfg = loadConfig();
const BASE = (process.env.FUO_CHECK_URL ?? `http://127.0.0.1:${cfg.PORT}`).replace(/\/+$/, '');
const PICKUP = { lat: -26.107458, lng: 28.057492, address: 'Sandton City' };
const DROPOFF = { lat: -26.145422, lng: 28.043398, address: 'Rosebank Mall' };
const TERMS_VERSION = 'draft-2026';   // the version the app sends

type Res = { status: number; body: any };

async function call(method: string, path: string, token?: string | null, body?: unknown): Promise<Res> {
  const r = await fetch(BASE + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await r.text();
  let json: any = text;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON: keep the text for the error message */ }
  return { status: r.status, body: json };
}

/** The body of a 2xx answer; anything else stops the check with the server's own error. */
function ok(r: Res, what: string): any {
  if (r.status >= 200 && r.status < 300) return r.body;
  const e = r.body?.error;
  throw new Error(`${what}: HTTP ${r.status}${e ? ` ${e.code}: ${e.message}${e.details ? ` ${JSON.stringify(e.details)}` : ''}` : typeof r.body === 'string' ? ` ${r.body.slice(0, 200)}` : ''}`);
}

function expect(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

let n = 0;
async function step<T>(title: string, fn: () => Promise<T>): Promise<T> {
  n += 1;
  const no = String(n).padStart(2);
  try {
    const v = await fn();
    console.log(`PASS ${no}. ${title}`);
    return v;
  } catch (e) {
    console.log(`FAIL ${no}. ${title}\n         ${e instanceof Error ? e.message : String(e)}`);
    throw e;
  }
}

/** A valid South African ID number (Luhn check digit) for a made-up person born on dob. */
function saId(dob: string, female: boolean, serial: number) {
  const base = dob.slice(2).replace(/-/g, '') + String((female ? 0 : 5000) + serial).padStart(4, '0') + '08';
  for (let c = 0; c <= 9; c++) {
    const id = base + c;
    let sum = 0;
    for (let i = 0; i < 13; i++) { let d = Number(id[12 - i]); if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; } sum += d; }
    if (sum % 10 === 0) return id;
  }
  throw new Error('no check digit');
}

/** Same steps as the app: ask for a signed link, upload the photo, confirm. */
async function upload(token: string, purpose: string) {
  const bytes = Buffer.from('FUO server check: stand-in photo');
  const s = ok(await call('POST', '/v1/uploads', token, { purpose, contentType: 'image/jpeg', sizeBytes: bytes.length }), `upload link (${purpose})`);
  // Local storage links use the public address; from inside the server, send the same path to the API directly.
  const link = new URL(s.upload.url);
  const target = link.origin === new URL(cfg.PUBLIC_URL).origin ? BASE + link.pathname + link.search : s.upload.url;
  const put = await fetch(target, { method: 'PUT', headers: s.upload.headers ?? { 'content-type': 'image/jpeg' }, body: bytes, signal: AbortSignal.timeout(20_000) });
  expect(put.ok, `upload (${purpose}): HTTP ${put.status}`);
  ok(await call('POST', '/v1/uploads/confirm', token, { key: s.key }), `upload confirm (${purpose})`);
  return s.key as string;
}

async function signUp(phone: string, fullName: string, signUpAs: 'rider' | 'driver') {
  const a = ok(await call('POST', '/v1/auth/otp/request', null, { phone }), 'ask for a sign-in code');
  expect(a.devCode, 'the server did not show the sign-in code (test mode needs OTP_DEV_ECHO=true)');
  const v = ok(await call('POST', '/v1/auth/otp/verify', null, { challengeId: a.challengeId, code: a.devCode, fullName, signUpAs }), 'sign in with the code');
  return { token: v.accessToken as string, id: v.user.id as string };
}

/** Live connection (/v1/ws), as the app keeps open during a trip. */
function liveConnection(token: string) {
  const events: any[] = [];
  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/v1/ws');
  const ready = new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no answer on the live connection within 10 seconds')), 10_000);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
    ws.addEventListener('message', (m) => {
      let e: any;
      try { e = JSON.parse(String(m.data)); } catch { return; }
      events.push(e);
      if (e.type === 'ready') { clearTimeout(t); resolve(); }
    });
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('the live connection failed')); });
    ws.addEventListener('close', (c) => { clearTimeout(t); reject(new Error(`the live connection closed (${c.code} ${c.reason})`)); });
  });
  return { ready, events, close: () => ws.close() };
}

const rands = (cents: number) => `R${(cents / 100).toFixed(2)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // Test mode only: on-screen codes, the mock card gateway in sandbox and the simulated ID check.
  if (cfg.NODE_ENV === 'production' || !cfg.OTP_DEV_ECHO || cfg.PAYMENT_PROVIDER !== 'mock' || cfg.PAYMENT_MODE !== 'sandbox' || cfg.KYC_PROVIDER !== 'mock') {
    console.log('This check runs only on a test server (on-screen codes, test cards, simulated ID checks). Nothing was done.');
    process.exit(1);
  }
  const password = process.env.SEED_STAFF_PASSWORD;
  if (!password) {
    console.log('SEED_STAFF_PASSWORD is not set, so the check cannot sign in as staff to approve the test driver. Nothing was done.');
    process.exit(1);
  }
  console.log(`FUO full trip check against ${BASE} (test mode)\n`);
  const tag = String(randomInt(0, 1000)).padStart(3, '0');
  const riderPhone = `+27825558${tag}`, driverPhone = `+27825559${tag}`;
  let driverToken = null as string | null, live = null as ReturnType<typeof liveConnection> | null;

  try {
    await step('The API answers', async () => {
      const h = ok(await call('GET', '/health'), 'health');
      expect(h.ok, `health check says the database or Redis is down: ${JSON.stringify(h)}`);
    });
    const admin = await step('Staff sign in (admin@fuo.test)', async () =>
      ok(await call('POST', '/v1/auth/password/login', null, { email: 'admin@fuo.test', password }), 'staff sign-in').accessToken as string);

    // ---- Rider phone ----
    const rider = await step(`Rider signs up with a phone code (${riderPhone})`, () => signUp(riderPhone, 'Check Rider', 'rider'));
    const year = 1970 + randomInt(0, 30), dob = `${year}-0${1 + randomInt(0, 9)}-1${randomInt(0, 9)}`;
    await step('Rider fills in "Tell us about yourself"', async () => {
      ok(await call('PUT', '/v1/me/profile', rider.token, {
        firstName: 'Check', lastName: 'Rider', dateOfBirth: dob, gender: 'female', country: 'ZA', email: `check.rider.${tag}.${Date.now()}@example.com`,
        acceptTerms: true, acknowledgePrivacy: true, termsVersion: TERMS_VERSION,
      }), 'profile');
    });
    await step('Rider verifies identity: SA ID and selfie (simulated check in test mode)', async () => {
      const s = ok(await call('POST', '/v1/me/verification/session', rider.token), 'start verification');
      const documentKey = await upload(rider.token, 'id_document'), selfieKey = await upload(rider.token, 'selfie');
      const v = ok(await call('POST', '/v1/me/verification', rider.token, { idType: 'sa_id', idNumber: saId(dob, true, randomInt(0, 5000)), documentKey, selfieKey, sessionId: s.sessionId }), 'verification');
      expect(v.status === 'passed', `verification result is "${v.status}", expected "passed" (${v.message ?? ''})`);
    });
    await step('Rider adds a test card', async () => {
      ok(await call('POST', '/v1/me/payment-methods', rider.token, { token: `tok_check_${Date.now().toString(36)}`, brand: 'Visa', last4: '4242', expMonth: 12, expYear: new Date().getFullYear() + 3 }), 'test card');
    });

    // ---- Driver phone ----
    const driver = await step(`Driver signs up with a phone code (${driverPhone})`, () => signUp(driverPhone, 'Check Driver', 'driver'));
    driverToken = driver.token;
    await step('Driver application: details, documents, vehicle (Economy), bank and bank letter, submitted', async () => {
      const t = driver.token;
      ok(await call('PATCH', '/v1/me', t, { fullName: 'Check Driver', email: `check.driver.${tag}.${Date.now()}@example.com` }), 'name and email');
      ok(await call('PATCH', '/v1/driver/application', t, { dateOfBirth: '1988-04-12', country: 'ZA', city: 'Johannesburg' }), 'personal details');
      for (const kind of ['id_document', 'licence', 'pdp']) ok(await call('POST', '/v1/driver/documents', t, { kind, storageKey: await upload(t, 'driver_document') }), kind);
      ok(await call('PUT', '/v1/me/photo', t, { key: await upload(t, 'profile_photo') }), 'profile photo');
      ok(await call('PUT', '/v1/driver/vehicle', t, { rideClass: 'economy', makeModel: 'Toyota Corolla', colour: 'White', plate: `CHK ${tag} GP`, year: 2021, seats: 4 }), 'vehicle');
      for (const kind of ['vehicle_registration', 'insurance', 'roadworthy']) ok(await call('POST', '/v1/driver/documents', t, { kind, storageKey: await upload(t, 'driver_document') }), kind);
      ok(await call('PATCH', '/v1/driver/application', t, { vehicleOwnership: 'own' }), 'vehicle ownership');
      ok(await call('PUT', '/v1/driver/bank-account', t, { accountHolder: 'Check Driver', bankName: 'Capitec', branchCode: '470010', accountType: 'savings', accountNumber: '1234567890' }), 'bank account');
      ok(await call('PATCH', '/v1/driver/application', t, { payoutMethod: 'bank_weekly' }), 'payout method');
      ok(await call('POST', '/v1/driver/documents', t, { kind: 'bank_confirmation', storageKey: await upload(t, 'driver_document') }), 'bank confirmation letter');
      ok(await call('POST', '/v1/driver/application/submit', t), 'submit');
    });

    // ---- Staff console ----
    await step('Staff approve each document, then the driver (console, Drivers)', async () => {
      const list = ok(await call('GET', '/v1/admin/drivers?status=pending', admin), 'drivers waiting');
      const d = (Array.isArray(list) ? list : list.drivers ?? list.items ?? []).find((x: any) => x.id === driver.id);
      expect(d, 'the new driver is not in the console list "Waiting for approval"');
      for (const doc of d.documents ?? []) if (doc.status === 'pending') ok(await call('POST', `/v1/admin/documents/${doc.id}/review`, admin, { decision: 'approved' }), `approve ${doc.kind}`);
      ok(await call('POST', `/v1/admin/drivers/${driver.id}/status`, admin, { status: 'approved' }), 'approve driver');
    });
    await step('Driver goes online at the pickup', async () => {
      const r = await call('POST', '/v1/driver/online', driver.token, { lat: PICKUP.lat, lng: PICKUP.lng });
      if (r.status === 400 && r.body?.error?.code === 'not_ready') throw new Error(`the driver is not ready: ${JSON.stringify(r.body.error.details)}`);
      expect(ok(r, 'go online').online === true, 'the driver did not go online');
    });

    // ---- Booking and matching ----
    await step("Rider's live connection is open (/v1/ws)", async () => {
      live = liveConnection(rider.token);
      await live.ready;
    });
    const quote = await step(`Rider gets a price: Economy, ${PICKUP.address} to ${DROPOFF.address}`, async () => {
      const q = ok(await call('POST', '/v1/quotes', rider.token, { rideClass: 'economy', stops: [PICKUP, DROPOFF] }), 'price');
      expect(q.quoteId && q.totalCents > 0, `no price in the answer: ${JSON.stringify(q).slice(0, 200)}`);
      return q;
    });
    const tripId = await step(`Rider requests the ride (${rands(quote.totalCents)}, test card held)`, async () => {
      const t = ok(await call('POST', '/v1/trips', rider.token, { quoteId: quote.quoteId }), 'request');
      expect(['offered', 'searching', 'requested'].includes(t.status), `trip status is "${t.status}" after the request`);
      return t.id as string;
    });
    await step('Driver receives the offer and accepts', async () => {
      let offer: any = null;
      for (let i = 0; i < 20 && !offer?.id; i++) {
        offer = (await call('GET', '/v1/driver/offer', driver.token)).body;
        if (!offer?.id) await sleep(1000);
      }
      expect(offer?.id, 'no offer reached the driver within 20 seconds (matching did not find the driver)');
      expect(offer.trip_id === tripId, 'the driver was offered a different trip');
      const a = ok(await call('POST', `/v1/offers/${offer.id}/accept`, driver.token), 'accept');
      expect(a.status === 'accepted', `trip status is "${a.status}" after accepting`);
    });
    const pin = await step('Rider sees the driver, the car and the trip PIN', async () => {
      const t = ok(await call('GET', `/v1/trips/${tripId}`, rider.token), 'trip as rider');
      expect(/^\d{4}$/.test(String(t.pin)), 'the rider has no 4-digit PIN');
      expect(t.driver?.plate, 'the rider does not see the car registration');
      return String(t.pin);
    });

    // ---- Pickup, trip and payment ----
    await step('Driver arrives at the pickup (GPS within 300 m)', async () => {
      ok(await call('POST', '/v1/driver/location', driver.token, { lat: PICKUP.lat, lng: PICKUP.lng }), 'location at pickup');
      expect(ok(await call('POST', `/v1/trips/${tripId}/arrived`, driver.token), 'arrived').status === 'arrived', 'status is not "arrived"');
    });
    await step("Driver starts the trip with the rider's PIN", async () => {
      expect(ok(await call('POST', `/v1/trips/${tripId}/start`, driver.token, { pin }), 'start').status === 'in_progress', 'status is not "in_progress"');
    });
    await step("Driver drives; the rider's phone gets live positions", async () => {
      for (let i = 1; i <= 3; i++) {
        const p = { lat: PICKUP.lat + ((DROPOFF.lat - PICKUP.lat) * i) / 4, lng: PICKUP.lng + ((DROPOFF.lng - PICKUP.lng) * i) / 4, heading: 200, speedKmh: 40 };
        ok(await call('POST', '/v1/driver/location', driver.token, p), 'location on the way');
      }
      for (let i = 0; i < 20 && !live!.events.some((e) => e.type === 'driver_location'); i++) await sleep(250);
      expect(live!.events.some((e) => e.type === 'driver_location'), 'no live driver position reached the rider');
    });
    const done = await step('Driver finishes at the drop-off; the test card is charged', async () => {
      ok(await call('POST', '/v1/driver/location', driver.token, { lat: DROPOFF.lat, lng: DROPOFF.lng }), 'location at drop-off');
      const c = ok(await call('POST', `/v1/trips/${tripId}/complete`, driver.token, { waitedUntilInside: true }), 'complete');
      expect(c.trip?.status === 'completed', `status is "${c.trip?.status}", expected "completed"`);
      expect(c.payment?.status === 'succeeded', `payment status is "${c.payment?.status}", expected "succeeded"`);
      return c;
    });
    await step('Rider rates the trip', async () => {
      ok(await call('POST', `/v1/trips/${tripId}/rating`, rider.token, { stars: 5 }), 'rating');
    });
    await step('Driver goes offline', async () => {
      ok(await call('POST', '/v1/driver/offline', driver.token), 'go offline');
      driverToken = null;
    });

    const charged = done.payment?.paidCents ?? done.payment?.finalCents ?? quote.totalCents;
    console.log(`\nFULL TRIP CHECK PASSED: sign-up, approval, request, matching, pickup with PIN, live tracking, trip and payment all work on this server.`);
    console.log(`Trip ${tripId}: test card charged ${rands(charged)} (test money only).`);
  } finally {
    live?.close();
    // Never leave the test driver online, where it could be offered a real tester's ride.
    if (driverToken) await call('POST', '/v1/driver/offline', driverToken).catch(() => undefined);
  }
}

main().then(() => process.exit(0), () => {
  console.log('\nFULL TRIP CHECK FAILED at the step above. The server log shows more: docker compose logs --tail 100 api');
  process.exit(1);
});
