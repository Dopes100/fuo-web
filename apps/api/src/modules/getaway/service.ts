/**
 * FUO Getaway bookings: plan → vehicle → driver arrangement → accommodation → review → pay (full or split)
 * → driver accepts → confirmed → My Getaway.
 *
 * A booking is CONFIRMED only when (1) every rand of the package is paid and (2) a driver has accepted.
 * Money is held in `getaway_held:<booking>` until the holiday is delivered. The driver's accommodation
 * allowance is released 24 hours before departure, so it is in their account before they need it.
 */
import { randomBytes } from 'node:crypto';
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, tx, type Q } from '../../db/pool.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { getSetting, platformFeeBps } from '../../lib/settings.js';
import { notify, smsTo } from '../../lib/notify.js';
import { audit } from '../../lib/audit.js';
import { allocate, rands, bpsOf } from '../../lib/money.js';
import { post, owed, lockWallet } from '../payments/ledger.js';
import { defaultMethod, walletBalance, attemptState, claimAttempt, sendIntent, unconfirmed, inProgress, cardOf } from '../payments/service.js';
import { requireRiderState } from '../identity/state.js';
import { ch } from '../../context.js';
import {
  Arrangement, Accommodation, DEFAULT_GETAWAY_RULES, GetawayRules, categoryOf, eligibleCategories, compare, quote, refundBps, allocateByWeights, ARRANGEMENT_INFO,
} from './pricing.js';

export const held = (bookingId: string) => `getaway_held:${bookingId}`;
const DAY = 86400000;
const token = () => randomBytes(18).toString('base64url');
const km = (m: number) => Math.round(m / 100) / 10;

export async function rules(q: Q): Promise<GetawayRules> {
  const v = await getSetting<Partial<GetawayRules>>(q, 'getaway_rules', {});
  return { ...DEFAULT_GETAWAY_RULES, ...v, perKmByCategory: { ...DEFAULT_GETAWAY_RULES.perKmByCategory, ...(v.perKmByCategory ?? {}) } };
}

export interface PlanInput {
  pickup: { lat: number; lng: number; address: string };
  destination: { lat: number; lng: number; address: string };
  stops: { lat: number; lng: number; address: string }[];
  departAt: string; returnAt?: string | null;
  adults: number; children: number; bags: number; childSeats: number;
  specialLuggage?: string; instructions?: string;
}

/** Distances (road router) and dates checked against the rules. */
async function plan(ctx: Ctx, p: PlanInput, r: GetawayRules) {
  const depart = new Date(p.departAt), ret = p.returnAt ? new Date(p.returnAt) : null;
  if (Number.isNaN(depart.getTime()) || (ret && Number.isNaN(ret.getTime()))) throw badRequest('bad_date', 'Choose a valid date and time');
  const lead = (depart.getTime() - ctx.now().getTime()) / DAY;
  if (lead < r.minLeadDays) throw badRequest('too_soon', `Holiday bookings must be made at least ${r.minLeadDays} days before departure, so the driver can prepare the vehicle, arrange accommodation and plan the journey.`);
  if (ret && ret <= depart) throw badRequest('bad_return', 'The return must be after the departure');
  if (p.childSeats > p.children) throw badRequest('child_seats', 'You asked for more child seats than children');
  const out = await ctx.router.route([p.pickup, ...p.stops, p.destination]);
  const back = await ctx.router.route([p.destination, p.pickup]);
  return { depart, ret, outboundKm: km(out.distanceM), returnKm: km(back.distanceM), provider: out.provider, passengers: p.adults + p.children };
}

function quoteInput(ctx: Ctx, category: string, p: Awaited<ReturnType<typeof plan>>, x: { accommodation: Accommodation; childSeats: number; localKm?: number; extraServiceDays?: number; extraKm?: number }) {
  return { category, outboundKm: p.outboundKm, returnKm: p.returnKm, departAt: p.depart, returnAt: p.ret, accommodation: x.accommodation, childSeats: x.childSeats,
    localKm: x.localKm, extraServiceDays: x.extraServiceDays, extraKm: x.extraKm, timeZone: ctx.cfg.TIMEZONE };
}

/** Steps 1–5 in one call: distances, nights, eligible vehicles with prices, and all four arrangements compared. */
export async function getQuote(ctx: Ctx, body: PlanInput & { category?: string; arrangement?: Arrangement; accommodation: Accommodation; localKm?: number; extraServiceDays?: number; extraKm?: number }) {
  const r = await rules(ctx.db), bps = await platformFeeBps(ctx.db);
  const p = await plan(ctx, body, r);
  const opts = { accommodation: body.accommodation, childSeats: body.childSeats, localKm: body.localKm, extraServiceDays: body.extraServiceDays, extraKm: body.extraKm };
  const arr = body.arrangement ?? 'dedicated';
  const vehicles = eligibleCategories(p.passengers, body.bags).map((c) => ({ ...c, estimate: c.fits ? quote(arr, quoteInput(ctx, c.key, p, opts), r, bps).totalCents : null }));
  const cat = body.category ?? vehicles.find((v) => v.fits)?.key;
  if (body.category && !vehicles.find((v) => v.key === body.category)?.fits) throw badRequest('vehicle_too_small', 'That vehicle is too small for your group or luggage');
  const arrangements = cat ? compare(quoteInput(ctx, cat, p, opts), r, bps) : [];
  return {
    distance: { outboundKm: p.outboundKm, returnKm: p.returnKm, router: p.provider },
    nights: arrangements[0]?.nights ?? null, days: arrangements[0]?.days ?? null,
    passengers: p.passengers, vehicles, category: cat ?? null, arrangements,
    rules: { perKmCents: r.perKmCents, accommodationNightCents: r.accommodationNightCents, serviceDayCents: r.serviceDayCents, standbyDayCents: r.standbyDayCents,
      minLeadDays: r.minLeadDays, maxDrivingKmPerDay: r.maxDrivingKmPerDay, maxServiceHoursPerDay: r.maxServiceHoursPerDay, cancellation: r.cancellation },
  };
}

function hoursBetween(h: { start: string; end: string }) {
  const m = (s: string) => { const [a, b] = s.split(':').map(Number); return a * 60 + b; };
  return (m(h.end) - m(h.start)) / 60;
}

export async function createBooking(ctx: Ctx, user: AuthUser, body: PlanInput & { category: string; arrangement: Arrangement; accommodation: Accommodation;
  serviceHours?: { start: string; end: string } | null; localKm?: number; extraServiceDays?: number; extraKm?: number }) {
  // The same identity gate as booking a ride: a holiday with a driver is booked only by a rider who may book.
  await requireRiderState(ctx.db, user.id, 'book');
  const r = await rules(ctx.db), bps = await platformFeeBps(ctx.db);
  const p = await plan(ctx, body, r);
  const cat = categoryOf(body.category);
  if (!cat) throw badRequest('bad_category', 'Choose a Getaway vehicle');
  if (cat.passengers < p.passengers || cat.bags < body.bags) throw badRequest('vehicle_too_small', 'That vehicle is too small for your group or luggage');
  if (body.arrangement !== 'one_way' && !p.ret) throw badRequest('bad_return', 'Choose a return date and time');
  if (body.arrangement === 'dedicated') {
    if (!body.serviceHours) throw badRequest('service_hours', 'Choose the daily hours your chauffeur works');
    const h = hoursBetween(body.serviceHours);
    if (h <= 0 || h > r.maxServiceHoursPerDay) throw badRequest('service_hours', `A chauffeur day can be at most ${r.maxServiceHoursPerDay} hours, with breaks. Drivers do not work around the clock.`);
  }
  const accommodation: Accommodation = ['dedicated', 'stay_park'].includes(body.arrangement) ? body.accommodation : 'included';
  const q = quote(body.arrangement, quoteInput(ctx, cat.key, p, { accommodation, childSeats: body.childSeats, localKm: body.localKm, extraServiceDays: body.extraServiceDays, extraKm: body.extraKm }), r, bps);
  if (!q.available) throw badRequest('arrangement_unavailable', q.unavailableReason ?? 'This arrangement is not possible for these dates');
  const deadline = new Date(Math.min(ctx.now().getTime() + r.payDeadlineHours * 3600000, p.depart.getTime() - r.payDeadlineBeforeDepartureHours * 3600000));
  const b = await tx(ctx.db, async (c) => {
    const me = await one(c, 'SELECT full_name, phone, email FROM users WHERE id = $1', [user.id]);
    const b = await one(c, `INSERT INTO getaway_bookings (organiser_id, category, arrangement, accommodation, pickup, pickup_address, destination, destination_address, stops,
        depart_at, return_at, adults, children, bags, special_luggage, child_seats, instructions, service_hours, quote, total_cents, platform_fee_bps, pay_deadline)
      VALUES ($1,$2,$3,$4,ST_SetSRID(ST_MakePoint($6,$5),4326)::geography,$7,ST_SetSRID(ST_MakePoint($9,$8),4326)::geography,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
      RETURNING *`,
      [user.id, cat.key, body.arrangement, accommodation, body.pickup.lat, body.pickup.lng, body.pickup.address, body.destination.lat, body.destination.lng, body.destination.address,
        JSON.stringify(body.stops), p.depart, body.arrangement === 'one_way' ? null : p.ret, body.adults, body.children, body.bags, body.specialLuggage ?? null, body.childSeats,
        body.instructions ?? null, body.arrangement === 'dedicated' ? body.serviceHours : null, q, q.totalCents, bps, deadline]);
    await c.query(`INSERT INTO getaway_contributors (booking_id, user_id, name, phone, email, passengers, share_cents, is_organiser, pay_token)
      VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8)`, [b!.id, user.id, me?.full_name || 'Organiser', me?.phone ?? null, me?.email ?? null, p.passengers, q.totalCents, token()]);
    await audit(c, user, 'getaway.booked', 'getaway_booking', b!.id, { total: q.totalCents, arrangement: body.arrangement, category: cat.key });
    return b!;
  });
  const offered = await offerToDrivers(ctx, b.id);
  return { ...(await dashboard(ctx, user, b.id)), offeredTo: offered };
}

/** Periods the driver is busy. Drop & collect: only the drop-off trip and the collection trip. */
export function reservationPeriods(b: { arrangement: Arrangement; depart_at: Date; return_at: Date | null; quote: any }, maxKmDay: number): [Date, Date][] {
  const d = new Date(b.depart_at).getTime(), r = b.return_at ? new Date(b.return_at).getTime() : null;
  const days = (k: number) => Math.max(1, Math.ceil(k / maxKmDay));
  const kmq = b.quote.km;
  if (b.arrangement === 'one_way') return [[new Date(d), new Date(d + days(kmq.outbound * 2) * DAY)]];
  if (b.arrangement === 'drop_collect') return [[new Date(d), new Date(d + days(kmq.outbound * 2) * DAY)], [new Date(r! - days(kmq.return) * DAY), new Date(r! + days(kmq.return) * DAY)]];
  return [[new Date(d), new Date(r! + days(kmq.return) * DAY)]];
}

/** Approved drivers with an active vehicle of the booked category, big enough, and free for the whole period. */
export async function eligibleDrivers(ctx: Ctx, bookingId: string, exclude: string[] = []) {
  const b = await one(ctx.db, 'SELECT * FROM getaway_bookings WHERE id = $1', [bookingId]);
  const r = await rules(ctx.db);
  const periods = reservationPeriods(b, r.maxDrivingKmPerDay).map(([a, z]) => `[${a.toISOString()},${z.toISOString()})`);
  return many(ctx.db, `SELECT v.driver_id, v.id AS vehicle_id FROM vehicles v JOIN driver_profiles dp ON dp.user_id = v.driver_id
    WHERE v.active AND v.checked_at IS NOT NULL AND v.getaway_category = $1 AND dp.approval_status = 'approved' AND v.driver_id <> $2 AND NOT (v.driver_id = ANY($3::uuid[])) AND v.seats >= $5
      AND NOT EXISTS (SELECT 1 FROM driver_reservations dr WHERE dr.driver_id = v.driver_id AND dr.period && ANY($4::tstzrange[]))`,
    [b.category, b.organiser_id, exclude, periods, b.adults + b.children]);
}

async function offerToDrivers(ctx: Ctx, bookingId: string, exclude: string[] = []) {
  const drivers = await eligibleDrivers(ctx, bookingId, exclude);
  const b = await one(ctx.db, 'SELECT ref, destination_address, depart_at, quote FROM getaway_bookings WHERE id = $1', [bookingId]);
  for (const d of drivers) {
    const ins = await ctx.db.query(`INSERT INTO getaway_offers (booking_id, driver_id, vehicle_id) VALUES ($1,$2,$3)
      ON CONFLICT (booking_id, driver_id) DO UPDATE SET status = 'offered', offered_at = now(), responded_at = NULL WHERE getaway_offers.status = 'withdrawn'`, [bookingId, d.driver_id, d.vehicle_id]);
    if (ins.rowCount) await notify(ctx.db, d.driver_id, { template: 'getaway_offer', title: 'New FUO Getaway holiday',
      body: `${b!.destination_address}, from ${new Date(b!.depart_at).toLocaleDateString('en-ZA', { timeZone: ctx.cfg.TIMEZONE })}. Expected payout ${rands(b!.quote.driver.payoutCents)}.`, data: { bookingId } });
  }
  return drivers.length;
}

async function loadBooking(ctx: Ctx, user: AuthUser, id: string, as: 'organiser' | 'any' = 'any') {
  const b = await one(ctx.db, 'SELECT * FROM getaway_bookings WHERE id = $1', [id]);
  if (!b) throw notFound('Holiday booking');
  const admin = user.roles.includes('admin') || user.roles.includes('support');
  if (b.organiser_id !== user.id && !admin && (as === 'organiser' || b.driver_id !== user.id)) throw forbidden();
  return b;
}

async function payProgress(q: Q, bookingId: string, total: number) {
  const rows = await many(q, `SELECT id, name, phone, email, passengers, share_cents, paid_cents, status, is_organiser, invited_via, last_reminded_at, paid_at
    FROM getaway_contributors WHERE booking_id = $1 AND expense_id IS NULL AND status <> 'replaced' ORDER BY is_organiser DESC, created_at`, [bookingId]);
  const paid = rows.reduce((s, r) => s + Number(r.paid_cents), 0);
  return { totalCents: total, contributors: rows.length, paidCents: paid, outstandingCents: Math.max(0, total - paid),
    pending: rows.filter((r) => r.status === 'pending').length, progressBps: Math.min(10000, Math.floor((paid * 10000) / total)), people: rows };
}

export async function dashboard(ctx: Ctx, user: AuthUser, id: string) {
  const b = await loadBooking(ctx, user, id);
  const pay = await payProgress(ctx.db, id, Number(b.total_cents));
  const driver = b.driver_id ? await one(ctx.db, `SELECT u.id, u.full_name, (SELECT round(avg(stars)::numeric, 2) FROM ratings WHERE to_user = u.id) AS rating,
      (SELECT key FROM uploads WHERE owner_id = u.id AND purpose = 'selfie' AND status = 'uploaded' ORDER BY created_at DESC LIMIT 1) AS photo_key,
      v.make_model, v.colour, v.plate, v.has_canopy, v.aircon, v.photo_keys FROM users u JOIN vehicles v ON v.id = $2 WHERE u.id = $1`, [b.driver_id, b.vehicle_id]) : null;
  const expenses = await many(ctx.db, `SELECT e.*, (SELECT coalesce(sum(paid_cents),0) FROM getaway_contributors WHERE expense_id = e.id) AS paid_cents FROM getaway_expenses e WHERE booking_id = $1 ORDER BY created_at`, [id]);
  const changes = await many(ctx.db, 'SELECT id, kind, details, extra_cents, status, created_at, decided_at FROM getaway_changes WHERE booking_id = $1 ORDER BY created_at', [id]);
  const r = await rules(ctx.db);
  const isOrganiser = b.organiser_id === user.id;
  return {
    id: b.id, ref: b.ref, status: b.status, confirmed: b.status === 'confirmed' || b.status === 'in_progress',
    waitingFor: b.status === 'pending' ? [...(pay.outstandingCents > 0 ? ['payment'] : []), ...(!b.driver_accepted_at ? ['driver'] : [])] : [],
    category: { key: b.category, ...categoryOf(b.category) }, arrangement: { key: b.arrangement, ...ARRANGEMENT_INFO[b.arrangement as Arrangement] },
    accommodation: b.accommodation, serviceHours: b.service_hours,
    itinerary: { pickup: b.pickup_address, stops: b.stops, destination: b.destination_address, departAt: b.depart_at, returnAt: b.return_at,
      schedule: reservationPeriods(b, r.maxDrivingKmPerDay).map(([a, z]) => ({ from: a, to: z })) },
    group: { adults: b.adults, children: b.children, bags: b.bags, childSeats: b.child_seats, specialLuggage: b.special_luggage, instructions: b.instructions },
    countdownSeconds: Math.max(0, Math.floor((new Date(b.depart_at).getTime() - ctx.now().getTime()) / 1000)),
    price: { totalCents: Number(b.total_cents), quote: b.quote },
    payments: { mode: b.pay_mode, deadline: b.pay_deadline, ...pay, people: isOrganiser || user.roles.includes('admin') ? pay.people : undefined },
    driver: driver ? { id: driver.id, name: driver.full_name, rating: driver.rating ? Number(driver.rating) : null, photoKey: driver.photo_key,
      vehicle: { makeModel: driver.make_model, colour: driver.colour, plate: driver.plate, canopy: driver.has_canopy, aircon: driver.aircon, photoKeys: driver.photo_keys } } : null,
    expenses, changes,
    emergency: { sos: 'POST /v1/safety/sos', note: 'SOS reaches the FUO control room and your emergency contacts at any time during the holiday.' },
    cancellation: r.cancellation,
  };
}

export async function myBookings(ctx: Ctx, user: AuthUser) {
  return many(ctx.db, `SELECT id, ref, status, category, arrangement, destination_address, depart_at, return_at, total_cents FROM getaway_bookings
    WHERE organiser_id = $1 OR id IN (SELECT booking_id FROM getaway_contributors WHERE user_id = $1) ORDER BY depart_at DESC LIMIT 50`, [user.id]);
}

/* ---------- Split fare ---------- */

export interface SplitBody { mode: 'full' | 'equal' | 'custom' | 'group'; organiser?: { passengers?: number; amountCents?: number; percentBps?: number };
  others: { name: string; phone?: string; email?: string; passengers?: number; amountCents?: number; percentBps?: number }[] }

/** Choose how the package is paid. Allowed only before anyone has paid; after that use adjust/replace/cover. */
export async function setSplit(ctx: Ctx, user: AuthUser, id: string, s: SplitBody) {
  const b = await loadBooking(ctx, user, id, 'organiser');
  if (b.status !== 'pending') throw conflict('not_pending', 'This booking is already confirmed or closed');
  const total = Number(b.total_cents);
  const others = s.mode === 'full' ? [] : s.others;
  if (s.mode !== 'full' && others.length < 1) throw badRequest('no_contributors', 'Add at least one person to split with');
  if (others.length > 19) throw badRequest('too_many', 'A split can have up to 20 people');
  const people = [{ name: '', ...s.organiser, organiser: true }, ...others.map((o) => ({ ...o, organiser: false }))];
  let shares: number[];
  if (s.mode === 'full') shares = [total];
  else if (s.mode === 'equal') shares = allocate(total, people.length);
  else if (s.mode === 'group') {
    const w = people.map((p) => p.passengers ?? 1);
    if (w.some((x) => x < 0) || w.reduce((a, c) => a + c, 0) <= 0) throw badRequest('bad_passengers', 'Say how many passengers each person pays for');
    shares = allocateByWeights(total, w);
  } else {
    if (people.every((p) => p.percentBps != null)) {
      if (people.reduce((a, p) => a + p.percentBps!, 0) !== 10000) throw badRequest('bad_split', 'The percentages must add up to 100%');
      shares = allocateByWeights(total, people.map((p) => p.percentBps!));
    } else if (people.every((p) => p.amountCents != null)) {
      shares = people.map((p) => p.amountCents!);
      if (shares.reduce((a, c) => a + c, 0) !== total) throw badRequest('bad_split', `The amounts must add up to ${rands(total)}`);
    } else throw badRequest('bad_split', 'Give every person an amount, or every person a percentage');
  }
  if (shares.some((x) => x < 0)) throw badRequest('bad_split', 'A share cannot be negative');
  return tx(ctx.db, async (c) => {
    const paid = await one(c, `SELECT 1 FROM getaway_contributors WHERE booking_id = $1 AND expense_id IS NULL AND paid_cents > 0 LIMIT 1`, [id]);
    if (paid) throw conflict('allocation_locked', 'Someone has already paid. Adjust unpaid shares, replace a person or cover the balance instead. Changing a paid share needs FUO support to refund or adjust it.');
    await c.query(`DELETE FROM getaway_contributors WHERE booking_id = $1 AND expense_id IS NULL AND NOT is_organiser`, [id]);
    await c.query(`UPDATE getaway_contributors SET share_cents = $2, passengers = $3 WHERE booking_id = $1 AND expense_id IS NULL AND is_organiser`,
      [id, shares[0], s.mode === 'full' ? b.adults + b.children : people[0].passengers ?? 1]);
    for (const [i, o] of others.entries()) {
      const u = o.phone ? await one(c, 'SELECT id FROM users WHERE phone = $1 AND deleted_at IS NULL', [o.phone]) : null;
      await c.query(`INSERT INTO getaway_contributors (booking_id, user_id, name, phone, email, passengers, share_cents, pay_token) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, u?.id ?? null, o.name, o.phone ?? null, o.email ?? null, o.passengers ?? 1, shares[i + 1], token()]);
    }
    await c.query('UPDATE getaway_bookings SET pay_mode = $2 WHERE id = $1', [id, s.mode]);
    await audit(c, user, 'getaway.split_set', 'getaway_booking', id, { mode: s.mode, people: people.length });
    return payProgress(c, id, total);
  });
}

/** Move money between UNPAID shares. Their total must not change; paid shares cannot be touched here. */
export async function adjustShares(ctx: Ctx, user: AuthUser, id: string, shares: { contributorId: string; amountCents: number }[]) {
  const b = await loadBooking(ctx, user, id, 'organiser');
  if (b.status !== 'pending') throw conflict('not_pending', 'Shares can only change before the booking is confirmed');
  return tx(ctx.db, async (c) => {
    const rows = await many(c, `SELECT id, share_cents, status FROM getaway_contributors WHERE booking_id = $1 AND expense_id IS NULL AND id = ANY($2::uuid[]) FOR UPDATE`, [id, shares.map((x) => x.contributorId)]);
    if (rows.length !== shares.length) throw notFound('Contributor');
    if (rows.some((r) => r.status !== 'pending')) throw conflict('allocation_locked', 'Paid shares cannot be changed without FUO support (refund or adjustment)');
    const before = rows.reduce((s, r) => s + Number(r.share_cents), 0), after = shares.reduce((s, x) => s + x.amountCents, 0);
    if (before !== after) throw badRequest('bad_split', `These shares must still add up to ${rands(before)}`);
    for (const x of shares) await c.query('UPDATE getaway_contributors SET share_cents = $2 WHERE id = $1', [x.contributorId, x.amountCents]);
    await audit(c, user, 'getaway.split_adjusted', 'getaway_booking', id, { shares });
    return payProgress(c, id, Number(b.total_cents));
  });
}

/** Swap an unpaid person for someone else. Their share moves to the new person, with a new payment link. */
export async function replaceContributor(ctx: Ctx, user: AuthUser, id: string, cid: string, who: { name: string; phone?: string; email?: string; passengers?: number }) {
  const b = await loadBooking(ctx, user, id, 'organiser');
  if (b.status !== 'pending') throw conflict('not_pending', 'Contributors can only change before the booking is confirmed');
  return tx(ctx.db, async (c) => {
    const old = await one(c, 'SELECT * FROM getaway_contributors WHERE id = $1 AND booking_id = $2 FOR UPDATE', [cid, id]);
    if (!old || old.is_organiser) throw notFound('Contributor');
    if (old.status !== 'pending') throw conflict('allocation_locked', 'This person has already paid');
    if ((await attemptState(c, `getaway:${cid}`)).open) throw inProgress();   // they are paying right now
    await c.query(`UPDATE getaway_contributors SET status = 'replaced' WHERE id = $1`, [cid]);
    const u = who.phone ? await one(c, 'SELECT id FROM users WHERE phone = $1 AND deleted_at IS NULL', [who.phone]) : null;
    return one(c, `INSERT INTO getaway_contributors (booking_id, expense_id, user_id, name, phone, email, passengers, share_cents, pay_token)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, name, share_cents, status`, [id, old.expense_id, u?.id ?? null, who.name, who.phone ?? null, who.email ?? null, who.passengers ?? old.passengers, old.share_cents, token()]);
  });
}

export function payLink(ctx: Ctx, t: string) { return `${ctx.cfg.PUBLIC_URL.replace(/\/$/, '')}/getaway/pay/${t}`; }

/** Send a person their payment link. WhatsApp, email and QR return a link or text the organiser's phone shares. */
export async function invite(ctx: Ctx, user: AuthUser, id: string, cid: string, channels: ('whatsapp' | 'sms' | 'email' | 'app' | 'link' | 'qr')[]) {
  const b = await loadBooking(ctx, user, id, 'organiser');
  const p = await one(ctx.db, `SELECT * FROM getaway_contributors WHERE id = $1 AND booking_id = $2 AND status = 'pending' AND NOT is_organiser`, [cid, id]);
  if (!p) throw notFound('Unpaid contributor');
  const me = await one(ctx.db, 'SELECT full_name FROM users WHERE id = $1', [user.id]);
  const link = payLink(ctx, p.pay_token);
  const text = `${(me?.full_name || 'Your friend').split(' ')[0]} booked a FUO Getaway to ${b.destination_address}. Your share is ${rands(Number(p.share_cents))}, due by ${new Date(b.pay_deadline).toLocaleString('en-ZA', { timeZone: ctx.cfg.TIMEZONE, dateStyle: 'medium', timeStyle: 'short' })}. Pay securely, no app needed: ${link}`;
  const out: Record<string, string | boolean> = {};
  for (const chn of channels) {
    if (chn === 'sms') { if (!p.phone) throw badRequest('no_phone', 'Add a phone number for this person'); await smsTo(ctx.db, p.phone, 'getaway_invite', `FUO: ${text}`); out.sms = true; }
    else if (chn === 'email') { if (!p.email) throw badRequest('no_email', 'Add an email address for this person');
      await ctx.db.query(`INSERT INTO notifications (channel, recipient, template, body) VALUES ('email',$1,'getaway_invite',$2)`, [p.email, JSON.stringify({ subject: 'Your FUO Getaway share', text })]); out.email = true; }
    else if (chn === 'app') { if (!p.user_id) throw badRequest('not_on_fuo', 'This person does not use FUO yet. Send SMS, WhatsApp or the link.');
      await notify(ctx.db, p.user_id, { template: 'getaway_invite', title: 'Holiday payment request', body: text, data: { bookingId: id, payToken: p.pay_token }, sms: 'never' }); out.app = true; }
    else if (chn === 'whatsapp') out.whatsapp = `https://wa.me/${(p.phone ?? '').replace(/^\+/, '')}?text=${encodeURIComponent(text)}`;
    else if (chn === 'link') out.link = link;
    else if (chn === 'qr') out.qr = link;   // the app draws this as a QR code
  }
  await ctx.db.query('UPDATE getaway_contributors SET invited_via = (SELECT array_agg(DISTINCT x) FROM unnest(invited_via || $2::text[]) x), last_reminded_at = now() WHERE id = $1', [cid, channels]);
  return { contributorId: cid, link, message: text, ...out };
}

/** What a contributor sees from their link, without signing in. Only their own share and the trip summary. */
export async function publicShare(ctx: Ctx, t: string) {
  const p = await one(ctx.db, `SELECT c.*, b.ref, b.destination_address, b.pickup_address, b.depart_at, b.return_at, b.pay_deadline, b.status AS booking_status, b.category, b.arrangement,
      u.full_name AS organiser, e.description AS expense FROM getaway_contributors c JOIN getaway_bookings b ON b.id = c.booking_id JOIN users u ON u.id = b.organiser_id
      LEFT JOIN getaway_expenses e ON e.id = c.expense_id WHERE c.pay_token = $1`, [t]);
  if (!p || p.status === 'replaced') throw notFound('Payment link');
  return { ref: p.ref, organiser: (p.organiser || '').split(' ')[0], name: p.name, for: p.expense ? `Extra: ${p.expense}` : 'Holiday package',
    trip: { from: p.pickup_address, to: p.destination_address, departAt: p.depart_at, returnAt: p.return_at, vehicle: categoryOf(p.category)?.name, arrangement: ARRANGEMENT_INFO[p.arrangement as Arrangement].name },
    shareCents: Number(p.share_cents), paidCents: Number(p.paid_cents), status: p.status, deadline: p.pay_deadline, bookingStatus: p.booking_status };
}

/**
 * Charge one share of a holiday (or of an extra expense). The share is locked while the attempt is written down, before
 * the bank is called, so a double tap, a retry or two payers at the same moment (the person by link, the organiser
 * covering it) take the share once. Only the payer who started an attempt sends it again: the link its link attempts, a
 * FUO user their own card attempts. Returns the cents this request charged; settled means it was already paid.
 */
async function chargeContributor(ctx: Ctx, p: any, how: { cardToken?: string; payerUserId?: string }, status: 'paid' | 'covered' = 'paid') {
  if (!how.cardToken && !how.payerUserId) throw badRequest('payment_failed', 'No payment method');
  const pm = how.cardToken ? null : await defaultMethod(ctx.db, how.payerUserId!);
  const byCard = !!how.cardToken || pm?.kind === 'card';
  const base = `getaway:${p.id}`;
  const claim = await tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT * FROM getaway_contributors WHERE id = $1 FOR UPDATE', [p.id]);
    if (cur.status !== 'pending') return { settled: true };
    const cents = Number(cur.share_cents) - Number(cur.paid_cents);
    if (cents <= 0) return { cents: 0 };
    if (byCard) {
      const a = await claimAttempt(c, base, { userId: how.payerUserId ?? cur.user_id ?? null, pmId: pm?.id ?? null, purpose: 'getaway', gateway: ctx.gateway.name, cents, bookingId: cur.booking_id },
        (o) => (how.cardToken ? o.payment_method_id == null : o.payment_method_id != null && o.user_id === how.payerUserId));
      if (a.done) return { settled: true };
      if (!a.intent) throw inProgress();
      return { intent: a.intent };
    }
    const s = await attemptState(c, base);
    if (s.done) return { settled: true };
    if (s.open) throw inProgress();
    // FUO Wallet: no network call, so the whole payment is this one transaction.
    await lockWallet(c, how.payerUserId!);
    if ((await walletBalance(c, how.payerUserId!)) < cents) throw badRequest('payment_failed', 'Add a card or top up your wallet first');
    const pi = await one(c, `INSERT INTO payment_intents (user_id, purpose, gateway, amount_cents, status, idempotency_key, getaway_booking_id)
      VALUES ($1,'getaway','wallet',$2,'succeeded',$3,$4) RETURNING *`, [how.payerUserId, cents, s.nextKey, cur.booking_id]);
    await bookShare(c, cur, pi, 0, status, null);
    return { cents };
  });
  if (!claim.intent) return { ok: true, cents: claim.cents ?? 0, settled: !!claim.settled };
  const pi = claim.intent;
  const token = how.cardToken ?? (pi.payment_method_id === pm!.id ? pm : (await cardOf(ctx.db, pi)) ?? pm).token;
  const r = await sendIntent(ctx, pi, token, `getaway-${p.id.slice(0, 8)}`);
  if (!r) throw unconfirmed();
  const ok = await tx(ctx.db, async (c) => {
    const share = await one(c, 'SELECT * FROM getaway_contributors WHERE id = $1 FOR UPDATE', [p.id]);   // same lock order as above
    const cur = await one(c, 'SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE', [pi.id]);
    if (cur.status !== 'pending') return cur.status !== 'failed';
    if (r.status !== 'succeeded') {
      await c.query(`UPDATE payment_intents SET status = 'failed', gateway_ref = $2, failure_reason = $3 WHERE id = $1`, [cur.id, r.gatewayRef, r.failureReason ?? 'declined']);
      return false;
    }
    await c.query(`UPDATE payment_intents SET status = 'succeeded', gateway_ref = $2, gateway_fee_cents = $3 WHERE id = $1`, [cur.id, r.gatewayRef, r.feeCents]);
    await bookShare(c, share, cur, r.feeCents, status, r.gatewayRef);
    return true;
  });
  if (!ok) throw badRequest('payment_failed', how.cardToken ? 'The card was declined' : 'Your card was declined');
  return { ok: true, cents: Number(pi.amount_cents), settled: false };
}

/** Book a paid share: the money is held for the holiday until it is delivered. Runs inside the payment's transaction. */
async function bookShare(c: Q, share: any, pi: any, fee: number, status: 'paid' | 'covered', gatewayRef: string | null) {
  const cents = Number(pi.amount_cents);
  await post(c, { kind: 'getaway_payment', refType: 'getaway_contributor', refId: share.id, idempotencyKey: pi.idempotency_key, lines: [
    { account: pi.gateway === 'wallet' ? `rider_wallet:${pi.user_id}` : 'gateway_clearing', cents },
    { account: held(share.booking_id), cents: -cents },
    ...(fee ? [{ account: 'gateway_fees', cents: fee }, { account: 'gateway_clearing', cents: -fee }] : []),
  ] });
  // Cannot normally happen: the share closed while the bank answered (the holiday was cancelled at that moment).
  // The money stays with the holiday and staff are told, so they refund it.
  if (share.status !== 'pending') return audit(c, 'system', 'getaway.paid_after_close', 'getaway_contributor', share.id, { cents, intentId: pi.id, shareStatus: share.status });
  await c.query(`UPDATE getaway_contributors SET status = $2, paid_cents = paid_cents + $3, paid_at = now(), gateway_ref = coalesce($4, gateway_ref) WHERE id = $1`, [share.id, status, cents, gatewayRef]);
}

/** Pay from a link (no app needed). The card is tokenised by the gateway's hosted form; FUO never sees the number. */
export async function payByLink(ctx: Ctx, t: string, cardToken: string) {
  const p = await one(ctx.db, 'SELECT c.*, b.status AS bs FROM getaway_contributors c JOIN getaway_bookings b ON b.id = c.booking_id WHERE c.pay_token = $1', [t]);
  if (!p || p.status === 'replaced') throw notFound('Payment link');
  if (p.status !== 'pending') throw conflict('already_paid', 'This share is already paid');
  if (p.bs === 'cancelled') throw conflict('cancelled', 'This holiday was cancelled');
  if ((await chargeContributor(ctx, p, { cardToken })).settled) throw conflict('already_paid', 'This share is already paid');
  const org = await one(ctx.db, 'SELECT organiser_id FROM getaway_bookings WHERE id = $1', [p.booking_id]);
  await notify(ctx.db, org!.organiser_id, { template: 'getaway_paid', title: 'Holiday payment received', body: `${p.name} paid ${rands(Number(p.share_cents))}.`, sms: 'never' });
  await maybeConfirm(ctx, p.booking_id);
  return publicShare(ctx, t);
}

/** A signed-in person pays their own share (organiser, or a contributor who uses FUO). */
export async function payMine(ctx: Ctx, user: AuthUser, id: string) {
  const me = await one(ctx.db, 'SELECT phone FROM users WHERE id = $1', [user.id]);
  const p = await one(ctx.db, `SELECT * FROM getaway_contributors WHERE booking_id = $1 AND status = 'pending' AND (user_id = $2 OR (phone IS NOT NULL AND phone = $3))
    ORDER BY expense_id NULLS FIRST LIMIT 1`, [id, user.id, me?.phone ?? null]);
  if (!p) throw notFound('Unpaid share');
  if ((await chargeContributor(ctx, p, { payerUserId: user.id })).settled) throw conflict('already_paid', 'This share is already paid');
  await maybeConfirm(ctx, id);
  if (p.is_organiser) return dashboard(ctx, user, id);
  return publicShare(ctx, p.pay_token);
}

/** The organiser pays everything still outstanding (package shares, or one expense). */
export async function coverBalance(ctx: Ctx, user: AuthUser, id: string) {
  const b = await loadBooking(ctx, user, id, 'organiser');
  if (b.status === 'cancelled') throw conflict('cancelled', 'This holiday was cancelled');
  const rows = await many(ctx.db, `SELECT * FROM getaway_contributors WHERE booking_id = $1 AND expense_id IS NULL AND status = 'pending' ORDER BY is_organiser DESC`, [id]);
  let covered = 0;
  const done: any[] = [];
  for (const p of rows) {
    // A share someone is paying at this moment is left to them, and one paid meanwhile is skipped: never charged twice.
    const r = await chargeContributor(ctx, p, { payerUserId: user.id }, p.is_organiser ? 'paid' : 'covered')
      .catch((e) => { if (e instanceof AppError && e.code === 'payment_in_progress') return null; throw e; });
    if (r?.cents) { covered += r.cents; done.push(p); }
  }
  for (const p of done.filter((x) => !x.is_organiser && x.phone)) await smsTo(ctx.db, p.phone, 'getaway_covered', `FUO: ${p.name.split(' ')[0]}, your share of the holiday was covered by the organiser. You do not need to pay.`);
  await audit(ctx.db, user, 'getaway.covered', 'getaway_booking', id, { cents: covered });
  await maybeConfirm(ctx, id);
  return { coveredCents: covered, ...(await dashboard(ctx, user, id)) };
}

/** Confirm when fully paid AND a driver has accepted. Safe to call any time. */
export async function maybeConfirm(ctx: Ctx, id: string) {
  const done = await tx(ctx.db, async (c) => {
    const b = await one(c, 'SELECT * FROM getaway_bookings WHERE id = $1 FOR UPDATE', [id]);
    if (!b || !['pending', 'replacing'].includes(b.status) || !b.driver_accepted_at) return null;
    const paid = Number((await one(c, `SELECT coalesce(sum(paid_cents),0) AS s FROM getaway_contributors WHERE booking_id = $1 AND expense_id IS NULL`, [id]))!.s);
    if (paid < Number(b.total_cents)) return null;
    await c.query(`UPDATE getaway_bookings SET status = 'confirmed', confirmed_at = coalesce(confirmed_at, now()) WHERE id = $1`, [id]);
    await audit(c, 'system', 'getaway.confirmed', 'getaway_booking', id);
    return b;
  });
  if (done) {
    const body = `Your FUO Getaway ${done.ref} to ${done.destination_address} is confirmed.`;
    await notify(ctx.db, done.organiser_id, { template: 'getaway_confirmed', title: 'Holiday confirmed', body, sms: 'always' });
    await notify(ctx.db, done.driver_id, { template: 'getaway_confirmed', title: 'Holiday confirmed', body: `Holiday ${done.ref} is fully paid and confirmed. Your dates are reserved.` });
    await ctx.publish(ch.user(done.organiser_id), { type: 'getaway_confirmed', bookingId: id });
  }
  return !!done;
}

/* ---------- Drivers ---------- */

/** Holiday work, like trips, is only for drivers whose application FUO has approved and who are not suspended. */
async function requireApprovedDriver(q: Q, driverId: string) {
  const d = await one(q, `SELECT 1 FROM driver_profiles dp JOIN users u ON u.id = dp.user_id WHERE dp.user_id = $1 AND dp.approval_status = 'approved' AND u.status = 'active'`, [driverId]);
  if (!d) throw forbidden('Only drivers approved by FUO can take holidays');
}

export async function driverOffers(ctx: Ctx, user: AuthUser) {
  const rows = await many(ctx.db, `SELECT o.status AS offer_status, o.offered_at, b.* , ST_Y(b.pickup::geometry) AS plat, ST_X(b.pickup::geometry) AS plng
    FROM getaway_offers o JOIN getaway_bookings b ON b.id = o.booking_id WHERE o.driver_id = $1 AND o.status IN ('offered','accepted') AND b.status <> 'cancelled' ORDER BY b.depart_at`, [user.id]);
  const r = await rules(ctx.db);
  return rows.map((b) => {
    const q = b.quote;
    return {
      bookingId: b.id, ref: b.ref, offerStatus: b.offer_status, bookingStatus: b.status,
      pickup: b.pickup_address, destination: b.destination_address, stops: b.stops,
      departAt: b.depart_at, returnAt: b.return_at, passengers: { adults: b.adults, children: b.children }, luggage: { bags: b.bags, special: b.special_luggage, childSeats: b.child_seats },
      instructions: b.instructions, arrangement: { key: b.arrangement, ...ARRANGEMENT_INFO[b.arrangement as Arrangement] },
      accommodation: b.accommodation === 'customer' ? 'Customer provides a private room (bed, bathroom access, privacy). No allowance for those nights.' : `Allowance R${(r.accommodationNightCents / 100).toFixed(2)} a night, paid to you before departure`,
      dailyWork: b.arrangement === 'dedicated' ? { hours: b.service_hours, maxHours: r.maxServiceHoursPerDay } : null,
      estimatedKm: q.km, serviceDays: q.serviceDays, accommodationNights: q.accommodationNights,
      earnings: { serviceAndKmCents: q.driver.commissionableCents, commissionCents: q.driver.platformFeeCents, commissionBps: b.platform_fee_bps,
        accommodationAllowanceCents: q.driver.allowanceCents, tollsAndParkingCents: q.driver.reimbursedCents, totalPayoutCents: q.driver.payoutCents },
      reservedPeriods: reservationPeriods(b, r.maxDrivingKmPerDay).map(([a, z]) => ({ from: a, to: z })),
    };
  });
}

export async function acceptOffer(ctx: Ctx, user: AuthUser, id: string) {
  const r = await rules(ctx.db);
  await tx(ctx.db, async (c) => {
    const b = await one(c, 'SELECT * FROM getaway_bookings WHERE id = $1 FOR UPDATE', [id]);
    const o = await one(c, 'SELECT * FROM getaway_offers WHERE booking_id = $1 AND driver_id = $2 FOR UPDATE', [id, user.id]);
    if (!b || !o) throw notFound('Holiday offer');
    // Checked again now, not only when the offer went out: the driver may have been suspended or changed vehicle since.
    await requireApprovedDriver(c, user.id);
    if (!(await one(c, 'SELECT 1 FROM vehicles WHERE id = $1 AND driver_id = $2 AND active AND checked_at IS NOT NULL AND getaway_category = $3', [o.vehicle_id, user.id, b.category])))
      throw conflict('vehicle_not_eligible', 'The vehicle this holiday was offered for is no longer approved for it');
    if (o.status !== 'offered' || b.driver_id || !['pending', 'replacing'].includes(b.status)) throw conflict('offer_taken', 'This holiday is no longer available');
    await c.query('SAVEPOINT res');
    try {
      for (const [a, z] of reservationPeriods(b, r.maxDrivingKmPerDay))
        await c.query('INSERT INTO driver_reservations (driver_id, booking_id, period) VALUES ($1,$2,tstzrange($3,$4))', [user.id, id, a, z]);
    } catch (e: any) {
      if (e.code === '23P01') { await c.query('ROLLBACK TO SAVEPOINT res'); throw conflict('driver_busy', 'You already have a holiday booked on these dates'); }
      throw e;
    }
    await c.query(`UPDATE getaway_offers SET status = 'accepted', responded_at = now() WHERE booking_id = $1 AND driver_id = $2`, [id, user.id]);
    await c.query(`UPDATE getaway_offers SET status = 'withdrawn', responded_at = now() WHERE booking_id = $1 AND driver_id <> $2 AND status = 'offered'`, [id, user.id]);
    await c.query('UPDATE getaway_bookings SET driver_id = $2, vehicle_id = $3, driver_accepted_at = now() WHERE id = $1', [id, user.id, o.vehicle_id]);
    await audit(c, user, 'getaway.driver_accepted', 'getaway_booking', id);
  });
  const b = await one(ctx.db, 'SELECT organiser_id, ref FROM getaway_bookings WHERE id = $1', [id]);
  await notify(ctx.db, b!.organiser_id, { template: 'getaway_driver', title: 'Your holiday driver accepted', body: `A verified FUO driver accepted holiday ${b!.ref}.` });
  await maybeConfirm(ctx, id);
  return dashboard(ctx, user, id);
}

export async function declineOffer(ctx: Ctx, user: AuthUser, id: string, reason?: string) {
  const r = await ctx.db.query(`UPDATE getaway_offers SET status = 'declined', responded_at = now(), reason = $3 WHERE booking_id = $1 AND driver_id = $2 AND status = 'offered'`, [id, user.id, reason ?? null]);
  if (!r.rowCount) throw notFound('Open holiday offer');
  return { declined: true };
}

/** Emergency, breakdown or cancellation: free the driver, keep the customer's money, offer the holiday to other drivers. */
export async function replaceDriver(ctx: Ctx, actor: AuthUser, id: string, reason: string) {
  const b0 = await one(ctx.db, 'SELECT * FROM getaway_bookings WHERE id = $1', [id]);
  if (!b0) throw notFound('Holiday booking');
  const isAdmin = actor.roles.includes('admin') || actor.roles.includes('support');
  if (!isAdmin && b0.driver_id !== actor.id) throw forbidden();
  if (!b0.driver_id || ['completed', 'cancelled'].includes(b0.status)) throw conflict('no_driver', 'There is no driver to replace');
  const old = b0.driver_id;
  await tx(ctx.db, async (c) => {
    await c.query('DELETE FROM driver_reservations WHERE booking_id = $1', [id]);
    // An allowance paid to the old driver before the holiday started moves to the replacement:
    // it is taken back now and released again to whoever accepts.
    if (b0.allowance_released_at && b0.status !== 'in_progress' && Number(b0.quote.driver.allowanceCents) > 0) {
      const cents = Number(b0.quote.driver.allowanceCents);
      await post(c, { kind: 'getaway_allowance_reversal', refType: 'getaway_booking', refId: id, idempotencyKey: `getaway_allowance_back:${id}:${old}`, lines: [
        { account: `driver_payable:${old}`, cents }, { account: held(id), cents: -cents }] });
      await c.query('UPDATE getaway_bookings SET allowance_released_at = NULL WHERE id = $1', [id]);
    }
    await c.query(`UPDATE getaway_offers SET status = 'released', responded_at = now(), reason = $3 WHERE booking_id = $1 AND driver_id = $2`, [id, old, reason]);
    await c.query(`UPDATE getaway_bookings SET driver_id = NULL, vehicle_id = NULL, driver_accepted_at = NULL,
      status = CASE WHEN status IN ('confirmed','in_progress') THEN 'replacing' ELSE status END WHERE id = $1`, [id]);
    await audit(c, actor, 'getaway.driver_replaced', 'getaway_booking', id, { old, reason });
  });
  const released = (await many(ctx.db, `SELECT driver_id FROM getaway_offers WHERE booking_id = $1 AND status IN ('released','declined')`, [id])).map((x) => x.driver_id);
  const offered = await offerToDrivers(ctx, id, released);
  await notify(ctx.db, b0.organiser_id, { template: 'getaway_replacing', title: 'We are arranging a replacement driver',
    body: `Your driver for ${b0.ref} can no longer make it. Your booking and payments are safe. We have asked ${offered} other verified driver${offered === 1 ? '' : 's'}.`, sms: 'always' });
  return { offeredTo: offered };
}

export async function setTripStatus(ctx: Ctx, user: AuthUser, id: string, to: 'in_progress' | 'completed') {
  const b = await one(ctx.db, 'SELECT * FROM getaway_bookings WHERE id = $1', [id]);
  if (!b) throw notFound('Holiday booking');
  if (b.driver_id !== user.id) throw forbidden();
  if (to === 'in_progress' && b.status !== 'confirmed') throw conflict('illegal_transition', 'The holiday must be confirmed first');
  if (to === 'completed' && b.status !== 'in_progress') throw conflict('illegal_transition', 'Start the holiday first');
  // The holiday starts on its departure day and finishes no earlier than its last day (local dates), so the held
  // money is never paid out for a holiday that has not happened.
  const day = (d: Date | string) => new Date(d).toLocaleDateString('en-CA', { timeZone: ctx.cfg.TIMEZONE });
  if (to === 'in_progress' && day(ctx.now()) < day(b.depart_at)) throw conflict('too_early', 'Start the holiday on its departure day');
  if (to === 'completed' && day(ctx.now()) < day(b.return_at ?? b.depart_at)) throw conflict('too_early', 'Finish the holiday on its last day');
  if (to === 'in_progress') await requireApprovedDriver(ctx.db, user.id);
  if (to === 'in_progress') await releaseAllowance(ctx, id);
  await tx(ctx.db, async (c) => {
    await c.query('UPDATE getaway_bookings SET status = $2 WHERE id = $1', [id, to]);
    if (to === 'completed') {
      const q = b.quote;
      const extras = Number((await one(c, `SELECT coalesce(sum(extra_cents),0) AS s FROM getaway_changes WHERE booking_id = $1 AND status = 'accepted'`, [id]))!.s);
      const fee = bpsOf(q.driver.commissionableCents + extras, b.platform_fee_bps);
      // Extra expenses the group paid for (not changes) pass straight to the driver who paid them on the road.
      const passThrough = Number((await one(c, `SELECT coalesce(sum(p.paid_cents),0) AS s FROM getaway_contributors p JOIN getaway_expenses e ON e.id = p.expense_id
        WHERE p.booking_id = $1 AND e.change_id IS NULL`, [id]))!.s);
      const payout = q.driver.commissionableCents + extras - fee + q.driver.reimbursedCents + passThrough;
      await post(c, { kind: 'getaway_payout', refType: 'getaway_booking', refId: id, idempotencyKey: `getaway_complete:${id}`, lines: [
        { account: held(id), cents: payout + fee },
        { account: `driver_payable:${b.driver_id}`, cents: -payout },
        { account: 'platform_revenue', cents: -fee },
      ] });
    }
    await audit(c, user, `getaway.${to}`, 'getaway_booking', id);
  });
  return dashboard(ctx, user, id);
}

/** The accommodation allowance goes to the driver before it is needed: 24 hours before departure (or at start). */
export async function releaseAllowance(ctx: Ctx, id: string) {
  return tx(ctx.db, async (c) => {
    const b = await one(c, 'SELECT * FROM getaway_bookings WHERE id = $1 FOR UPDATE', [id]);
    if (!b || b.allowance_released_at || !b.driver_id || !['confirmed', 'in_progress'].includes(b.status)) return 0;
    const cents = Number(b.quote.driver.allowanceCents);
    if (cents > 0) await post(c, { kind: 'getaway_allowance', refType: 'getaway_booking', refId: id, idempotencyKey: `getaway_allowance:${id}:${b.driver_id}`, lines: [
      { account: held(id), cents }, { account: `driver_payable:${b.driver_id}`, cents: -cents }] });
    await c.query('UPDATE getaway_bookings SET allowance_released_at = now() WHERE id = $1', [id]);
    return cents;
  });
}

/* ---------- Cancellation ---------- */

export async function cancelBooking(ctx: Ctx, user: AuthUser, id: string, reason?: string) {
  const b = await loadBooking(ctx, user, id, 'organiser');
  if (['completed', 'cancelled', 'in_progress'].includes(b.status)) throw conflict('illegal_transition', 'This holiday can no longer be cancelled in the app. Contact FUO support.');
  const r = await rules(ctx.db);
  const daysBefore = (new Date(b.depart_at).getTime() - ctx.now().getTime()) / DAY;
  const bps = refundBps(r, daysBefore);
  const paid = await many(ctx.db, `SELECT * FROM getaway_contributors WHERE booking_id = $1 AND paid_cents > 0`, [id]);
  let refunded = 0;
  const available = await owed(ctx.db, held(id));
  for (const p of paid) {
    const amt = Math.min(bpsOf(Number(p.paid_cents), bps), available - refunded);
    if (amt <= 0) continue;
    if (p.gateway_ref) { const rr = await ctx.gateway.refund(p.gateway_ref, amt); if (rr.status !== 'succeeded') continue; }
    await tx(ctx.db, async (c) => {
      await post(c, { kind: 'refund', refType: 'getaway_contributor', refId: p.id, idempotencyKey: `getaway_refund:${p.id}`, lines: [
        { account: held(id), cents: amt }, { account: p.gateway_ref ? 'gateway_clearing' : `rider_wallet:${p.user_id ?? b.organiser_id}`, cents: -amt }] });
      await c.query(`UPDATE getaway_contributors SET status = 'refunded' WHERE id = $1`, [p.id]);
    });
    refunded += amt;
    if (p.phone) await smsTo(ctx.db, p.phone, 'getaway_refund', `FUO: The holiday ${b.ref} was cancelled. ${rands(amt)} is being refunded to you.`);
  }
  // What is kept compensates the driver who reserved these dates (80%) and FUO (20%).
  const kept = (await owed(ctx.db, held(id)));
  await tx(ctx.db, async (c) => {
    if (kept > 0 && b.driver_id) {
      const fee = bpsOf(kept, b.platform_fee_bps);
      await post(c, { kind: 'getaway_cancellation_fee', refType: 'getaway_booking', refId: id, idempotencyKey: `getaway_cancel_fee:${id}`, lines: [
        { account: held(id), cents: kept }, { account: `driver_payable:${b.driver_id}`, cents: -(kept - fee) }, { account: 'platform_revenue', cents: -fee }] });
    } else if (kept > 0) {
      await post(c, { kind: 'getaway_cancellation_fee', refType: 'getaway_booking', refId: id, idempotencyKey: `getaway_cancel_fee:${id}`, lines: [
        { account: held(id), cents: kept }, { account: 'platform_revenue', cents: -kept }] });
    }
    await c.query('DELETE FROM driver_reservations WHERE booking_id = $1', [id]);
    await c.query(`UPDATE getaway_offers SET status = 'withdrawn' WHERE booking_id = $1 AND status = 'offered'`, [id]);
    await c.query(`UPDATE getaway_contributors SET status = 'refunded' WHERE booking_id = $1 AND status = 'pending'`, [id]);
    await c.query(`UPDATE getaway_bookings SET status = 'cancelled', cancelled_at = now(), cancel_reason = $2, refund_cents = $3 WHERE id = $1`, [id, reason ?? null, refunded]);
    await audit(c, user, 'getaway.cancelled', 'getaway_booking', id, { refunded, refundBps: bps, kept });
  });
  if (b.driver_id) await notify(ctx.db, b.driver_id, { template: 'getaway_cancelled', title: 'Holiday cancelled', body: `Holiday ${b.ref} was cancelled by the customer. Your dates are free again.` });
  return { status: 'cancelled', refundBps: bps, refundedCents: refunded };
}

/* ---------- Changes and extra expenses during the holiday ---------- */

export async function requestChange(ctx: Ctx, user: AuthUser, id: string, body: { kind: 'add_stop' | 'extend' | 'collection_time' | 'extra_service';
  stop?: { lat: number; lng: number; address: string }; newReturnAt?: string; date?: string; km?: number }) {
  const b = await loadBooking(ctx, user, id, 'organiser');
  if (!['confirmed', 'in_progress'].includes(b.status)) throw conflict('not_confirmed', 'Changes can be requested once the holiday is confirmed');
  const r = await rules(ctx.db);
  const perKm = r.perKmByCategory[b.category] ?? r.perKmCents;
  let extra = 0; const details: Record<string, unknown> = { ...body };
  const arr = b.arrangement as Arrangement;
  if (body.kind === 'add_stop') {
    if (!body.stop) throw badRequest('stop', 'Choose the stop');
    if (arr === 'drop_collect' || arr === 'one_way') throw badRequest('no_driver_there', 'Your driver is not with you during the holiday. Book a FUO ride instead.');
    const dest = await one(ctx.db, 'SELECT ST_Y(destination::geometry) AS lat, ST_X(destination::geometry) AS lng FROM getaway_bookings WHERE id = $1', [id]);
    const rr = await ctx.router.route([dest!, body.stop, dest!]);
    details.km = km(rr.distanceM);
    extra = Math.round(km(rr.distanceM) * perKm) + (arr === 'stay_park' ? r.serviceDayCents : 0);
  } else if (body.kind === 'extend' || body.kind === 'collection_time') {
    if (arr === 'one_way') throw badRequest('one_way', 'A one-way transfer has no return to change');
    const nr = new Date(body.newReturnAt ?? '');
    if (Number.isNaN(nr.getTime()) || nr <= new Date(b.depart_at)) throw badRequest('bad_return', 'Choose a valid new return time');
    const { nightsBetween } = await import('./pricing.js');
    const n = nightsBetween(new Date(b.return_at), nr, ctx.cfg.TIMEZONE);
    if (body.kind === 'collection_time' && n !== 0) throw badRequest('use_extend', 'To change the day, extend or shorten the holiday instead');
    if (body.kind === 'extend' && n <= 0) throw badRequest('not_longer', 'The new return must be on a later day');
    details.extraNights = n;
    if (n > 0) {
      const acc = b.accommodation === 'customer' ? 0 : r.accommodationNightCents;
      extra = arr === 'dedicated' ? n * (r.serviceDayCents + acc + r.localKmPerDay * perKm) : arr === 'stay_park' ? n * (acc + r.standbyDayCents) : 0;
    }
  } else {
    if (arr === 'drop_collect' || arr === 'one_way') throw badRequest('no_driver_there', 'Your driver is not with you during the holiday. Book a FUO ride instead.');
    const k = Math.max(0, Math.round(body.km ?? 0));
    extra = k * perKm + (arr === 'stay_park' ? r.serviceDayCents : 0);
    details.km = k;
  }
  const row = await one(ctx.db, 'INSERT INTO getaway_changes (booking_id, kind, details, extra_cents) VALUES ($1,$2,$3,$4) RETURNING *', [id, body.kind, details, extra]);
  return { ...row, message: extra ? `This costs ${rands(extra)}. Approve it to send it to your driver.` : 'No extra cost. Approve it to send it to your driver.' };
}

export async function approveChange(ctx: Ctx, user: AuthUser, id: string, cid: string) {
  await loadBooking(ctx, user, id, 'organiser');
  const r = await ctx.db.query(`UPDATE getaway_changes SET status = 'awaiting_driver' WHERE id = $1 AND booking_id = $2 AND status = 'quoted' RETURNING *`, [cid, id]);
  if (!r.rowCount) throw notFound('Quoted change');
  const b = await one(ctx.db, 'SELECT driver_id, ref FROM getaway_bookings WHERE id = $1', [id]);
  if (b?.driver_id) await notify(ctx.db, b.driver_id, { template: 'getaway_change', title: 'Holiday change request', body: `Holiday ${b.ref}: the customer asked for a change. Accept or decline it in the app.`, data: { changeId: cid } });
  return r.rows[0];
}

export async function decideChange(ctx: Ctx, user: AuthUser, cid: string, accept: boolean) {
  const ch0 = await one(ctx.db, 'SELECT c.*, b.driver_id, b.organiser_id, b.return_at, b.arrangement, b.quote FROM getaway_changes c JOIN getaway_bookings b ON b.id = c.booking_id WHERE c.id = $1', [cid]);
  if (!ch0) throw notFound('Change');
  if (ch0.driver_id !== user.id) throw forbidden();
  if (ch0.status !== 'awaiting_driver') throw conflict('not_waiting', 'This change is not waiting for you');
  if (!accept) {
    const d = await ctx.db.query(`UPDATE getaway_changes SET status = 'declined', decided_at = now() WHERE id = $1 AND status = 'awaiting_driver'`, [cid]);
    if (!d.rowCount) throw conflict('not_waiting', 'This change is not waiting for you');
    await notify(ctx.db, ch0.organiser_id, { template: 'getaway_change', title: 'Change not possible', body: 'Your driver could not accept the change. You have not been charged.' });
    return { status: 'declined' };
  }
  const r = await rules(ctx.db);
  // The change is locked while it is prepared, so a double tap on Accept prepares it once: one expense, one share to pay.
  // A second tap (or one after a declined card) finds that share again, and chargeContributor takes it once.
  const p = await tx(ctx.db, async (c) => {
    const cur = await one(c, 'SELECT status FROM getaway_changes WHERE id = $1 FOR UPDATE', [cid]);
    if (cur.status !== 'awaiting_driver') throw conflict('not_waiting', 'This change is not waiting for you');
    if (ch0.kind === 'extend' || ch0.kind === 'collection_time') {
      const nr = new Date(ch0.details.newReturnAt);
      const b = await one(c, 'SELECT * FROM getaway_bookings WHERE id = $1 FOR UPDATE', [ch0.booking_id]);
      await c.query('DELETE FROM driver_reservations WHERE booking_id = $1', [b.id]);
      try {
        for (const [a, z] of reservationPeriods({ ...b, return_at: nr }, r.maxDrivingKmPerDay))
          await c.query('INSERT INTO driver_reservations (driver_id, booking_id, period) VALUES ($1,$2,tstzrange($3,$4))', [b.driver_id, b.id, a, z]);
      } catch (e: any) { if (e.code === '23P01') throw conflict('driver_busy', 'You have another holiday booked on those dates'); throw e; }
      await c.query('UPDATE getaway_bookings SET return_at = $2 WHERE id = $1', [b.id, nr]);
    }
    if (!(Number(ch0.extra_cents) > 0)) return null;
    const had = await one(c, `SELECT p.* FROM getaway_contributors p JOIN getaway_expenses e ON e.id = p.expense_id WHERE e.change_id = $1 AND p.status <> 'replaced' LIMIT 1`, [cid]);
    if (had) return had;
    const e = await one(c, `INSERT INTO getaway_expenses (booking_id, description, amount_cents, mode, change_id) VALUES ($1,$2,$3,'self',$4) RETURNING id`,
      [ch0.booking_id, `Change: ${ch0.kind.replace('_', ' ')}`, ch0.extra_cents, cid]);
    const org = await one(c, 'SELECT full_name, phone FROM users WHERE id = $1', [ch0.organiser_id]);
    return one(c, `INSERT INTO getaway_contributors (booking_id, expense_id, user_id, name, phone, passengers, share_cents, is_organiser, pay_token)
      VALUES ($1,$2,$3,$4,$5,0,$6,true,$7) RETURNING *`, [ch0.booking_id, e!.id, ch0.organiser_id, org?.full_name || 'Organiser', org?.phone ?? null, ch0.extra_cents, token()]);
  });
  if (p) await chargeContributor(ctx, p, { payerUserId: ch0.organiser_id });
  const done = await ctx.db.query(`UPDATE getaway_changes SET status = 'accepted', decided_at = now() WHERE id = $1 AND status = 'awaiting_driver'`, [cid]);
  if (!done.rowCount) return { status: 'accepted' };   // the other tap finished first and told the customer
  await notify(ctx.db, ch0.organiser_id, { template: 'getaway_change', title: 'Change accepted', body: Number(ch0.extra_cents) ? `Your driver accepted. ${rands(Number(ch0.extra_cents))} was charged.` : 'Your driver accepted the change.' });
  return { status: 'accepted' };
}

export async function addExpense(ctx: Ctx, user: AuthUser, id: string, body: { description: string; amountCents: number; mode: 'self' | 'group' }) {
  const b = await loadBooking(ctx, user, id, 'organiser');
  if (b.status === 'cancelled') throw conflict('cancelled', 'This holiday was cancelled');
  const e = await one(ctx.db, 'INSERT INTO getaway_expenses (booking_id, description, amount_cents, mode) VALUES ($1,$2,$3,$4) RETURNING *', [id, body.description, body.amountCents, body.mode]);
  const people = body.mode === 'self' ? [await one(ctx.db, `SELECT * FROM getaway_contributors WHERE booking_id = $1 AND expense_id IS NULL AND is_organiser`, [id])]
    : await many(ctx.db, `SELECT * FROM getaway_contributors WHERE booking_id = $1 AND expense_id IS NULL AND status IN ('pending','paid','covered') ORDER BY is_organiser DESC, created_at`, [id]);
  const shares = allocate(body.amountCents, people.length);
  const rows = [];
  for (const [i, p] of people.entries()) {
    rows.push(await one(ctx.db, `INSERT INTO getaway_contributors (booking_id, expense_id, user_id, name, phone, email, passengers, share_cents, is_organiser, pay_token)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [id, e!.id, p.user_id, p.name, p.phone, p.email, p.passengers, shares[i], p.is_organiser, token()]));
  }
  if (body.mode === 'self') await chargeContributor(ctx, rows[0], { payerUserId: user.id });
  return { expense: e, shares: rows.map((r: any) => ({ id: r.id, name: r.name, shareCents: Number(r.share_cents), link: r.is_organiser ? null : payLink(ctx, r.pay_token) })) };
}

export async function rate(ctx: Ctx, user: AuthUser, id: string, stars: number, comment?: string) {
  const b = await one(ctx.db, 'SELECT organiser_id, driver_id, status FROM getaway_bookings WHERE id = $1', [id]);
  if (!b) throw notFound('Holiday booking');
  if (b.status !== 'completed') throw conflict('not_completed', 'You can rate once the holiday is over');
  const to = user.id === b.organiser_id ? b.driver_id : user.id === b.driver_id ? b.organiser_id : null;
  if (!to) throw forbidden();
  await ctx.db.query('INSERT INTO getaway_ratings (booking_id, from_user, to_user, stars, comment) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (booking_id, from_user) DO UPDATE SET stars = EXCLUDED.stars, comment = EXCLUDED.comment',
    [id, user.id, to, stars, comment ?? null]);
  return { ok: true };
}

/* ---------- Background job ---------- */

/** Every minute: remind unpaid contributors once a day, and release driver allowances 24 hours before departure. */
export async function getawayTick(ctx: Ctx) {
  const now = ctx.now();
  const due = await many(ctx.db, `SELECT c.*, b.ref, b.destination_address, b.pay_deadline, b.organiser_id FROM getaway_contributors c JOIN getaway_bookings b ON b.id = c.booking_id
    WHERE c.status = 'pending' AND NOT c.is_organiser AND b.status = 'pending' AND b.pay_deadline > $1
      AND coalesce(c.last_reminded_at, c.created_at) < $1::timestamptz - interval '24 hours' LIMIT 200`, [now]);
  for (const p of due) {
    const msg = `Reminder: your FUO Getaway share of ${rands(Number(p.share_cents))} for ${p.destination_address} is due by ${new Date(p.pay_deadline).toLocaleString('en-ZA', { timeZone: ctx.cfg.TIMEZONE, dateStyle: 'medium', timeStyle: 'short' })}. ${payLink(ctx, p.pay_token)}`;
    if (p.user_id) await notify(ctx.db, p.user_id, { template: 'getaway_reminder', title: 'Holiday payment reminder', body: msg, sms: 'fallback' });
    else if (p.phone) await smsTo(ctx.db, p.phone, 'getaway_reminder', `FUO: ${msg}`);
    await ctx.db.query('UPDATE getaway_contributors SET last_reminded_at = $2 WHERE id = $1', [p.id, now]);
  }
  const rel = await many(ctx.db, `SELECT id FROM getaway_bookings WHERE status = 'confirmed' AND allowance_released_at IS NULL AND depart_at < $1::timestamptz + interval '24 hours'`, [now]);
  for (const b of rel) await releaseAllowance(ctx, b.id);
  return { reminded: due.length, allowances: rel.length };
}
