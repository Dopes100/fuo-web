/**
 * Trip extras: masked calls, Drive My Car photos, trip recordings, flights and spoken-destination matching.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { ch } from '../../context.js';
import { one, many } from '../../db/pool.js';
import { badRequest, forbidden, notFound, tooMany } from '../../lib/errors.js';
import type { LatLng } from '../../lib/geo.js';
import { requireUpload } from '../uploads/service.js';
import { getSetting } from '../../lib/settings.js';

const isStaff = (u: AuthUser) => u.roles.some((r) => r === 'security' || r === 'admin');

// ---------- Masked calls ----------
/** Ring the caller from FUO's number and connect them to the other person. Neither sees the other's number. */
export async function maskedCall(ctx: Ctx, user: AuthUser, tripId: string) {
  const t = await one(ctx.db, `SELECT t.*, ru.phone AS rider_phone, du.phone AS driver_phone,
      EXISTS (SELECT 1 FROM lost_items l WHERE l.trip_id = t.id AND l.status NOT IN ('returned','closed','not_found')) AS lost_open
    FROM trips t JOIN users ru ON ru.id = t.rider_id LEFT JOIN users du ON du.id = t.driver_id WHERE t.id = $1`, [tripId]);
  if (!t) throw notFound('Trip');
  if (![t.rider_id, t.driver_id].includes(user.id)) throw forbidden();
  const live = ['accepted', 'arrived', 'in_progress'].includes(t.status);
  if (!live && !(t.status === 'completed' && t.lost_open)) throw badRequest('call_closed', 'Calls are open during the trip, or after it while a lost item is being returned');
  const n = await one(ctx.db, 'SELECT count(*)::int AS n FROM trip_calls WHERE trip_id = $1 AND caller_id = $2', [tripId, user.id]);
  if (n!.n >= 10) throw tooMany('Too many calls on this trip. Use the chat or contact FUO Support.');
  const toRider = user.id === t.driver_id;
  const callee = toRider ? t.rider_id : t.driver_id;
  const r = await ctx.calls.connect(toRider ? t.driver_phone : t.rider_phone, toRider ? t.rider_phone : t.driver_phone,
    toRider ? 'Connecting you to your FUO rider.' : 'Connecting you to your FUO driver.');
  await ctx.db.query('INSERT INTO trip_calls (trip_id, caller_id, callee_id, provider, provider_ref, status) VALUES ($1,$2,$3,$4,$5,$6)',
    [tripId, user.id, callee, ctx.calls.name, r.ref ?? null, r.status]);
  return { status: r.status, message: r.status === 'simulated' ? 'Test mode: no real call was placed.' : 'Your phone will ring from a FUO number.' };
}

// ---------- Drive My Car photos ----------
export async function addPhoto(ctx: Ctx, user: AuthUser, tripId: string, stage: 'before' | 'after', uploadKey: string) {
  const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  if (!t) throw notFound('Trip');
  if (t.driver_id !== user.id) throw forbidden();
  // Drive My Car: the client's car. Deliveries: the parcel ('before' = at pickup, 'after' = at the door).
  if (t.ride_class !== 'dmc' && !t.parcel) throw badRequest('not_dmc', 'Photos are for Drive My Car trips and deliveries');
  if (stage === 'before' && !['accepted', 'arrived'].includes(t.status)) throw badRequest('stage', 'Take "before" photos at pickup');
  if (stage === 'after' && t.status !== 'in_progress') throw badRequest('stage', 'Take "after" photos at drop-off');
  await requireUpload(ctx, uploadKey, user.id, t.parcel ? ['parcel_photo'] : ['dmc_photo']);
  const p = await one(ctx.db, 'INSERT INTO trip_photos (trip_id, stage, upload_key, taken_by) VALUES ($1,$2,$3,$4) RETURNING id, stage, created_at', [tripId, stage, uploadKey, user.id]);
  await ctx.publish(ch.user(t.rider_id), { type: t.parcel ? 'parcel_photo' : 'dmc_photo', tripId, stage });
  return p;
}

// ---------- Recordings ----------
export async function addRecording(ctx: Ctx, user: AuthUser, tripId: string, r: { uploadKey: string; kind: 'audio' | 'video'; sha256: string }) {
  const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  if (!t) throw notFound('Trip');
  if (![t.rider_id, t.driver_id].includes(user.id)) throw forbidden();
  if (!['arrived', 'in_progress', 'completed'].includes(t.status)) throw badRequest('recording_window', 'Recordings belong to a trip in progress');
  if (t.status === 'completed' && ctx.now().getTime() - new Date(t.completed_at).getTime() > 3600_000) throw badRequest('recording_window', 'Upload recordings within an hour of the trip');
  await requireUpload(ctx, r.uploadKey, user.id, ['recording']);
  const days = await getSetting<any>(ctx.db, 'retention_days', {});
  const inc = await one(ctx.db, 'SELECT id FROM incidents WHERE trip_id = $1 ORDER BY created_at DESC LIMIT 1', [tripId]);
  const keepDays = inc ? days.recordingsWithIncident ?? 365 : days.recordings ?? 30;
  return one(ctx.db, `INSERT INTO recordings (trip_id, incident_id, uploader_id, kind, storage_key, sha256, retention_until)
    VALUES ($1,$2,$3,$4,$5,$6, now() + $7 * interval '1 day') RETURNING id, kind, retention_until`,
    [tripId, inc?.id ?? null, user.id, r.kind, r.uploadKey, r.sha256, keepDays]);
}

export async function listRecordings(ctx: Ctx, user: AuthUser, tripId: string) {
  const t = await one(ctx.db, 'SELECT rider_id, driver_id FROM trips WHERE id = $1', [tripId]);
  if (!t) throw notFound('Trip');
  const staff = isStaff(user);
  if (![t.rider_id, t.driver_id].includes(user.id) && !staff) throw forbidden();
  const rows = await many(ctx.db, `SELECT id, kind, storage_key, sha256, uploader_id, incident_id, retention_until, created_at FROM recordings
    WHERE trip_id = $1 AND ($2 OR uploader_id = $3) ORDER BY created_at`, [tripId, staff, user.id]);
  return Promise.all(rows.map(async (r) => ({ ...r, download: await ctx.storage.signDownload(r.storage_key) })));
}

// ---------- Flights ----------
export async function flightStatus(ctx: Ctx, number: string, date: string) {
  const f = await ctx.flights.status(number, date);
  if (!f) throw notFound('Flight');
  const freeWait = await getSetting<number>(ctx.db, 'flight_free_wait_min', 45);
  return { ...f, suggestedPickup: f.estimatedArrival ? new Date(Date.parse(f.estimatedArrival) + 20 * 60000).toISOString() : null, freeWaitMin: freeWait };
}

/** "Catching a flight?": when to leave, from check-in time and the drive to the airport. */
export async function departurePickup(ctx: Ctx, r: { departAt: string; international: boolean; from: LatLng }) {
  const airport = await one(ctx.db, `SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng FROM places WHERE key = 'airport'`);
  if (!airport) throw notFound('Airport');
  const route = await ctx.router.route([r.from, airport]);
  const checkInMin = r.international ? 180 : 120;
  const bufferMin = 15;
  const t = Date.parse(r.departAt) - (checkInMin + bufferMin) * 60000 - route.durationS * 1000;
  const pickup = new Date(Math.floor(t / 300000) * 300000);
  if (pickup.getTime() < ctx.now().getTime()) throw badRequest('too_late', 'There is not enough time to make this flight by road. Leave now.');
  return { pickupAt: pickup.toISOString(), driveMin: Math.round(route.durationS / 60), checkInMin, bufferMin };
}

// ---------- Spoken destination -> places ----------
export async function searchPlaces(ctx: Ctx, user: AuthUser | null, text: string, near?: LatLng | null, limit = 3) {
  const saved = user ? await many(ctx.db, `SELECT 'saved:' || id AS key, label AS name, address AS area, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, 1.0 AS score
    FROM saved_places WHERE user_id = $1 AND lower(label) = lower($2)`, [user.id, text.trim()]) : [];
  const rows = await many(ctx.db, `SELECT key, name, area, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng,
      greatest(similarity(lower(name), lower($1)), word_similarity(lower($1), lower(name || ' ' || keywords))) AS score
    FROM places WHERE lower(name || ' ' || keywords) % lower($1) OR word_similarity(lower($1), lower(name || ' ' || keywords)) > 0.45
    ORDER BY score DESC, CASE WHEN $2::float8 IS NULL THEN 0 ELSE ST_Distance(location, ST_MakePoint($3, $2)::geography) END LIMIT $4`,
    [text, near?.lat ?? null, near?.lng ?? null, limit]);
  return [...saved, ...rows.map((r) => ({ ...r, score: Number(Number(r.score).toFixed(2)) }))].slice(0, limit);
}

export async function matchSpoken(ctx: Ctx, user: AuthUser, text: string, near?: LatLng | null) {
  const classes = await many(ctx.db, 'SELECT key, name FROM ride_classes WHERE active ORDER BY sort');
  const parsed = await ctx.ai.parseRequest(text, classes);
  const find = (s: string | null) => (s ? searchPlaces(ctx, user, s, near) : Promise.resolve([]));
  const [destination, pickup, ...stops] = await Promise.all([find(parsed.destination), find(parsed.pickup), ...parsed.stops.map(find)]);
  return { heard: text, parsed, destination, pickup: parsed.pickup ? pickup : null, stops,
    confident: destination.length > 0 && destination[0].score >= 0.5 && stops.every((s) => s.length > 0) };
}
