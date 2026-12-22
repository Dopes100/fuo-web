import { splitFare } from '../../lib/money.js';
import { requireUpload } from '../uploads/service.js';
import { driverLaunchOffer } from '../../lib/settings.js';
import { driverEarnings } from '../payments/earnings.js';
import { riderNeedsView } from '../trips/access.js';
import { riderCard } from '../trips/rider-card.js';
import { photoFor } from '../vehiclelib/service.js';
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, conflict, forbidden } from '../../lib/errors.js';
import { LatLng } from '../../lib/geo.js';
import { getSetting } from '../../lib/settings.js';
import { owed } from '../payments/ledger.js';
import { setOnline, setOffline } from '../location/service.js';
import { escortProblems, checkEscortVehicle, ESCORT_CLASS } from '../escort/service.js';

const DEFAULT_REQUIRED = ['licence', 'pdp', 'vehicle_registration', 'bank_confirmation'];

/** Everything that must be true before a driver can go online. Shown to the driver as a checklist. */
export async function readiness(ctx: Ctx, driverId: string) {
  const required = await getSetting<string[]>(ctx.db, 'required_driver_documents', DEFAULT_REQUIRED);
  const p = await one(ctx.db, `SELECT u.status, dp.approval_status FROM users u JOIN driver_profiles dp ON dp.user_id = u.id WHERE u.id = $1`, [driverId]);
  if (!p) throw forbidden('Not registered as a driver');
  const docs = await many(ctx.db, `SELECT DISTINCT ON (kind) kind, status, expires_on FROM driver_documents WHERE driver_id = $1 ORDER BY kind, created_at DESC`, [driverId]);
  const vehicle = await one(ctx.db, 'SELECT * FROM vehicles WHERE driver_id = $1 AND active', [driverId]);
  const today = new Date(ctx.now().toISOString().slice(0, 10));
  const docStatus = required.map((k) => {
    const d = docs.find((x) => x.kind === k);
    const expired = d?.expires_on && new Date(d.expires_on) < today;
    return { kind: k, status: !d ? 'missing' : expired ? 'expired' : d.status };
  });
  const missing: string[] = [];
  if (p.status !== 'active') missing.push('account_not_active');
  if (p.approval_status !== 'approved') missing.push('awaiting_fuo_approval');
  if (!vehicle) missing.push('no_vehicle');
  else if (!vehicle.checked_at) missing.push('vehicle_awaiting_fuo_check');
  for (const d of docStatus) if (d.status !== 'approved') missing.push(`document_${d.kind}_${d.status}`);
  // FUO VIP Escort: only security-company drivers (PSIRA) in a company fleet vehicle.
  if (vehicle?.ride_class === ESCORT_CLASS) missing.push(...(await escortProblems(ctx.db, driverId)));
  return { ready: missing.length === 0, missing, approvalStatus: p.approval_status, documents: docStatus, vehicle: vehicle ? { ...vehicle, photo: await photoFor(ctx, vehicle.make_model, vehicle.colour) } : null };
}

export async function profile(ctx: Ctx, user: AuthUser) {
  const dp = await one(ctx.db, `SELECT u.full_name, u.phone, u.rating, u.gender, dp.* FROM users u JOIN driver_profiles dp ON dp.user_id = u.id WHERE u.id = $1`, [user.id]);
  if (!dp) throw forbidden('Not registered as a driver');
  const r = await readiness(ctx, user.id);
  const online = !!(await ctx.redis.exists(`driver:${user.id}:state`));
  return { ...dp, online, readiness: r, launchOffer: await driverLaunchOffer(ctx.db, user.id) };
}

export async function goOnline(ctx: Ctx, user: AuthUser, at: LatLng) {
  const r = await readiness(ctx, user.id);
  if (!r.ready) throw badRequest('not_ready', 'You cannot go online yet', r.missing);
  await setOnline(ctx, user.id, at);
  return { online: true };
}

export async function goOffline(ctx: Ctx, user: AuthUser) {
  const live = await one(ctx.db, `SELECT 1 FROM trips WHERE driver_id = $1 AND status IN ('accepted','arrived','in_progress')`, [user.id]);
  if (live) throw conflict('trip_in_progress', 'Finish your trip before going offline');
  await setOffline(ctx, user.id);
  return { online: false };
}

export async function setVehicle(ctx: Ctx, user: AuthUser, v: { rideClass: string; makeModel: string; colour: string; plate: string; year?: number; seats: number }) {
  // VIP Escort vehicles come from the approved security company's fleet: that check is the company's (see escort).
  const fleet = v.rideClass === ESCORT_CLASS;
  if (fleet) await checkEscortVehicle(ctx.db, user.id, v.plate);
  // The same plate again with the same class, make and model, colour and seats keeps FUO's check.
  const same = `(vehicles.ride_class, lower(vehicles.make_model), lower(vehicles.colour), vehicles.seats) = (EXCLUDED.ride_class, lower(EXCLUDED.make_model), lower(EXCLUDED.colour), EXCLUDED.seats)`;
  return tx(ctx.db, async (c) => {
    await c.query('UPDATE vehicles SET active = false WHERE driver_id = $1 AND active', [user.id]);
    // A new or changed vehicle is not used for trips until FUO has checked it (staff approve the driver again after
    // checking its registration). Its Getaway category, from an inspection of the old details, no longer applies.
    return one(c, `INSERT INTO vehicles (driver_id, ride_class, make_model, colour, plate, year, seats, checked_at) VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $8 THEN now() END)
      ON CONFLICT (plate) DO UPDATE SET active = true, ride_class = EXCLUDED.ride_class, make_model = EXCLUDED.make_model, colour = EXCLUDED.colour, seats = EXCLUDED.seats,
        checked_at = CASE WHEN $8 THEN now() WHEN ${same} THEN vehicles.checked_at END, checked_by = CASE WHEN ${same} THEN vehicles.checked_by END,
        getaway_category = CASE WHEN ${same} THEN vehicles.getaway_category END
      WHERE vehicles.driver_id = $1 RETURNING *`, [user.id, v.rideClass, v.makeModel, v.colour, v.plate.toUpperCase(), v.year ?? null, v.seats, fleet])
      .then((r) => { if (!r) throw conflict('plate_taken', 'That number plate is registered to another driver'); return r; });
  }).then(async (r: any) => {
    // Waiting for FUO's check: the driver leaves the online pool until then (readiness says why).
    if (!r.checked_at && (await ctx.redis.exists(`driver:${user.id}:state`))) await setOffline(ctx, user.id);
    // The photo riders will see. Null means no photo for this make, model and colour yet: riders see the details and plate only.
    const photo = await photoFor(ctx, r.make_model, r.colour);
    return { ...r, photo };
  });
}

export async function addDocument(ctx: Ctx, user: AuthUser, d: { kind: string; storageKey: string; expiresOn?: string }) {
  // The file must have been uploaded by this driver as a driver document (see /v1/uploads).
  await requireUpload(ctx, d.storageKey, user.id, ['driver_document']);
  return one(ctx.db, `INSERT INTO driver_documents (driver_id, kind, storage_key, expires_on) VALUES ($1,$2,$3,$4) RETURNING id, kind, status, expires_on`,
    [user.id, d.kind, d.storageKey, d.expiresOn ?? null]);
}

export async function setPreferences(ctx: Ctx, user: AuthUser, p: Partial<{ womenRidersOnly: boolean; avoidRedZonesAtNight: boolean; offersChildSeat: boolean; acceptsPets: boolean; wheelchairAccessible: boolean; drivesManual: boolean }>) {
  const u = await one(ctx.db, 'SELECT gender, gender_verified FROM users WHERE id = $1', [user.id]);
  if (p.womenRidersOnly && (u.gender !== 'female' || !u.gender_verified)) throw badRequest('women_only', 'Women-riders-only is for verified women drivers');
  return one(ctx.db, `UPDATE driver_profiles SET
      women_riders_only = coalesce($2, women_riders_only), avoid_red_zones_at_night = coalesce($3, avoid_red_zones_at_night),
      offers_child_seat = coalesce($4, offers_child_seat), accepts_pets = coalesce($5, accepts_pets), wheelchair_accessible = coalesce($6, wheelchair_accessible),
      drives_manual = coalesce($7, drives_manual)
    WHERE user_id = $1 RETURNING women_riders_only, avoid_red_zones_at_night, offers_child_seat, accepts_pets, wheelchair_accessible, drives_manual`,
    [user.id, p.womenRidersOnly ?? null, p.avoidRedZonesAtNight ?? null, p.offersChildSeat ?? null, p.acceptsPets ?? null, p.wheelchairAccessible ?? null, p.drivesManual ?? null]);
}

/** Heading home: only trips that end closer to this place than they start. Twice a day (local date); null turns it off. */
export async function setHeadingHome(ctx: Ctx, user: AuthUser, to: { lat: number; lng: number; address: string } | null) {
  if (!to) {
    await ctx.db.query('UPDATE driver_profiles SET heading_home = NULL, heading_home_address = NULL WHERE user_id = $1', [user.id]);
    return { on: false };
  }
  const perDay = Number(await getSetting(ctx.db, 'heading_home_per_day', 2));
  const r = await one(ctx.db, `UPDATE driver_profiles SET heading_home = ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography, heading_home_address = $4,
      heading_home_uses = CASE WHEN heading_home_day = ($5::timestamptz AT TIME ZONE $6)::date THEN heading_home_uses + 1 ELSE 1 END,
      heading_home_day = ($5::timestamptz AT TIME ZONE $6)::date
    WHERE user_id = $1 AND (heading_home_day IS DISTINCT FROM ($5::timestamptz AT TIME ZONE $6)::date OR heading_home_uses < $7)
    RETURNING heading_home_uses`, [user.id, to.lat, to.lng, to.address, ctx.now(), ctx.cfg.TIMEZONE, perDay]);
  if (!r) throw badRequest('heading_home_limit', `You can use Heading home ${perDay} times a day`);
  return { on: true, address: to.address, usesLeftToday: perDay - r.heading_home_uses };
}

export async function earnings(ctx: Ctx, user: AuthUser) {
  const today = await one(ctx.db, `SELECT count(*)::int AS trips, coalesce(sum(fare_cents),0)::bigint AS fares, coalesce(sum(waiting_fee_cents + tip_cents),0)::bigint AS extras
    FROM trips WHERE driver_id = $1 AND status = 'completed' AND completed_at >= date_trunc('day', now() AT TIME ZONE 'Africa/Johannesburg') AT TIME ZONE 'Africa/Johannesburg'`, [user.id]);
  const payouts = await many(ctx.db, 'SELECT id, amount_cents, status, created_at, paid_at FROM payouts WHERE driver_id = $1 ORDER BY created_at DESC LIMIT 10', [user.id]);
  return { owedCents: await owed(ctx.db, `driver_payable:${user.id}`), today, ...(await driverEarnings(ctx, user)), recentPayouts: payouts };
}

export async function currentOffer(ctx: Ctx, user: AuthUser) {
  const o = await one(ctx.db, `SELECT o.id, o.trip_id, o.expires_at, o.distance_m, o.eta_s, o.favourite, t.ride_class, t.pax, t.fare_cents, t.waiting_fee_cents, t.platform_fee_bps, t.options, t.pickup_address,
      ru.access_needs AS rider_needs, t.rider_id, ru.full_name AS rider_name, ru.rating AS rider_rating, ru.photo_key AS rider_photo_key, ru.identity_status AS rider_identity
    FROM trip_offers o JOIN trips t ON t.id = o.trip_id JOIN users ru ON ru.id = t.rider_id WHERE o.driver_id = $1 AND o.status = 'pending' AND o.expires_at > $2::timestamptz AND t.status IN ('requested','offered')`, [user.id, ctx.now()]);
  if (!o) return o;
  // Blind, guide dog, deaf: the driver knows before accepting.
  const { rider_needs, rider_id, rider_name, rider_rating, rider_photo_key, rider_identity, ...rest } = o;
  const rider = await riderCard(ctx, { rider_id, rider_name, rider_rating, rider_photo_key, rider_identity, options: o.options });
  // The commission this driver would pay if they accept (the launch offer is applied at accept).
  const lo = await driverLaunchOffer(ctx.db, user.id);
  const std = Number(o.platform_fee_bps);
  const launch = lo.active && lo.feeBps < std;
  const fee = launch ? lo.feeBps : std;
  const split = splitFare(Number(o.fare_cents), fee, Number(o.waiting_fee_cents));
  return { ...rest, platform_fee_bps: fee, launchOffer: launch ? { feeBps: lo.feeBps, rideNumber: lo.used + 1, rides: lo.rides } : null, riderNeeds: riderNeedsView(rider_needs), rider,
    // Shown before accepting: what the driver keeps from this trip (tips and tolls come on top, in full).
    earnings: { estimatedCents: split.driverTotal, commissionBps: fee, commissionCents: split.platformFee, note: 'Tips and tolls go to you in full.' } };
}
