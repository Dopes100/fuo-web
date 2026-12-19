/**
 * Route lock: the rider chooses the fastest, medium or slowest road, and the car must keep to it.
 *
 *  1. Before booking the rider sees up to three roads (POST /v1/routes/options) and picks one. The fare does not change
 *     with the road: it was fixed by the quote. Day hire has no fixed road (the rider tells the driver where to go).
 *  2. The chosen road is locked on the trip. On the way the rider can choose again ("On the way: change route"), from
 *     where the car is now; the new road is locked and the driver is told. Only the rider can change it. A new road never
 *     goes back through a stop on the way that the car has already reached.
 *  3. During the trip every position, from the driver's phone AND the rider's phone, is compared with the road:
 *       - within 200 m                    fine
 *       - more than 200 m for 30 seconds  FUO's control room gets a silent alert and the rider is asked "Is everything
 *                                         OK?" with 20 seconds to enter their PIN. The driver is not told.
 *       - no answer in 20 s, or "Help"    full SOS: control room, nearest armed response, trusted contacts by SMS
 *       - reversed PIN                    looks like "OK" on screen, but raises a silent duress alarm
 *       - more than 1 km off the road     full SOS at once, no question asked
 *  4. The phones cannot be relied on: a hijacker can switch one off. So FUO's server watches too (routeWatchTick, every
 *     5 s): the rider's phone going silent for 30 s while the car is off the road, or BOTH phones silent for 60 s during
 *     the trip, is treated as an emergency and raises an SOS with the last known position.
 *     A switched-off phone cannot call anyone. The alarm comes from FUO's server, not from the phone. A GPS tracker
 *     wired into the car (outstanding: hardware) would keep reporting even if both phones were taken.
 *  5. Poor GPS must not cry wolf, and must never hide a real alarm:
 *       - a fix rougher than gps_max_accuracy_m (100 m), or a jump no car can make, is not used as a position; it still
 *         shows that the phone is on, so it never counts as "silent";
 *       - one reading more than 1 km off sets off the SOS at once only from the driver's phone (its fixes are filtered)
 *         when the rider's phone has not just seen the car on the road; otherwise the next reading from the same phone
 *         must say so too. Until then it counts as off the road, so the 30 s rule runs as usual;
 *       - "the rider's phone went silent" means it was heard when the car left the road and then stopped. A phone that
 *         was already quiet (in a pocket) gets the question, and no answer is still an SOS;
 *       - a ride booked for someone else: the booker's phone is not in the car, so its position is not used.
 *  6. The alarm is saved with the watch before anything is sent. If raising it fails (database or network hiccup), the
 *     server watch raises it again a few seconds later. When the control room closes a route-lock SOS, the watch keeps
 *     protecting the rest of the trip.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { ch } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import type { LatLng } from '../../lib/geo.js';
import { notify } from '../../lib/notify.js';
import { getSetting } from '../../lib/settings.js';
import { checkPin } from './stateMachine.js';
import { raiseIncident, recordIncident, afterIncident } from '../safety/service.js';

export const OFF_ROUTE_M = 200;        // further than this from the road counts as off the road
export const OFF_FOR_S = 30;           // ... for this long before the rider is asked
export const ANSWER_S = 20;            // the rider has this long to answer "Is everything OK?"
export const SOS_AT_M = 1000;          // this far off the road: SOS at once
export const RIDER_SILENT_S = 30;      // rider's phone silent this long while off the road: SOS
export const BOTH_SILENT_S = 60;       // both phones silent this long during the trip: SOS
export const CONFIRMED_QUIET_S = 180; // after the rider says "I'm OK" (or the control room closes an SOS), no new question for 3 minutes
export const READING_FRESH_S = 45;     // the other phone's reading still counts for this long
export const CONFIRM_S = 60;           // a far-off reading that needs confirming: the same phone's next reading must come within this time
export const CONTRA_S = 15;            // the rider's phone saw the car on the road this recently: one far-off driver reading is not enough
export const RIDER_ALIVE_S = 15;       // "the rider's phone went silent while off the road" only if it was heard this close to the car leaving the road
export const STOP_REACHED_M = 200;     // a stop on the way counts as reached when a fix comes this close
export const REJOIN_S = 60;            // after the road is locked again mid-trip, the first driver fix within this time may move its start to the car
export const RETRY_S = 5;              // an alarm still missing from the control room this long after it was raised is raised again
export const LOCK_RETRY_S = 30;        // a road that could not be locked at booking is tried again this often during the trip

export const CHOICES = ['fastest', 'medium', 'slowest'] as const;
export type Choice = (typeof CHOICES)[number];
const LABEL: Record<Choice, string> = { fastest: 'Fastest', medium: 'Medium', slowest: 'Slowest' };

export interface RouteOption { choice: Choice; label: string; distanceM: number; durationS: number; line: [number, number][]; provider: string; approximate: boolean }
type State = 'ok' | 'off' | 'checking' | 'confirmed' | 'sos';
export interface Watch {
  state?: State; offSince?: string; offM?: number; checkStartedAt?: string; expiresAt?: string; confirmedUntil?: string;
  sosAt?: string; sosReason?: string; n?: number; driverAt?: string; riderAt?: string; last?: LatLng & { at: string; by: 'driver' | 'rider' };
  /** Each phone's latest distance from the road. The worse of the two recent ones counts, so one phone saying "on the road" cannot hide the other. */
  dist?: { driver?: { m: number; at: string }; rider?: { m: number; at: string } };
  /** Stops on the way not reached yet. */
  stops?: { seq: number; lat: number; lng: number }[];
  /** When the road was locked again during the trip (see REJOIN_S). */
  rejoin?: string;
  /** A road that could not be locked: the last try, and when the control room was told the trip is not watched. */
  lockTriedAt?: string; lockOffAt?: string;
  /** When the control room closed the last route-lock SOS. Silence it has already judged does not raise another one. */
  rearmedAt?: string;
}

/** Up to three roads, sorted: fastest first. With fewer than three, the middle label is dropped. */
export async function routeOptions(ctx: Ctx, points: LatLng[]): Promise<RouteOption[]> {
  const alts = (await ctx.router.alternatives(points)).filter((r) => r.line?.length).sort((a, b) => a.durationS - b.durationS).slice(0, 3);
  const labels: Choice[] = alts.length === 1 ? ['fastest'] : alts.length === 2 ? ['fastest', 'slowest'] : ['fastest', 'medium', 'slowest'];
  return alts.map((r, i) => ({ choice: labels[i], label: LABEL[labels[i]], distanceM: r.distanceM, durationS: r.durationS, line: r.line!,
    provider: r.provider, approximate: r.provider === 'straight' }));
}

/** Shortest distance in metres from a point to a line (flat-earth maths, accurate to well under 1% at city scale). */
export function distanceToLine(p: LatLng, line: [number, number][]): number {
  const k = 111320, kx = k * Math.cos((p.lat * Math.PI) / 180);
  const xy = (q: [number, number]) => [(q[1] - p.lng) * kx, (q[0] - p.lat) * k];
  if (line.length === 1) return Math.hypot(...(xy(line[0]) as [number, number]));
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const [ax, ay] = xy(line[i - 1]), [bx, by] = xy(line[i]);
    const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

const iso = (ctx: Ctx, plusS = 0) => new Date(ctx.now().getTime() + plusS * 1000).toISOString();
const age = (ctx: Ctx, at?: string | null) => (at ? (ctx.now().getTime() - Date.parse(at)) / 1000 : Infinity);

/** Where the car is now (driver's last fix, else the rider's), else the pickup, then every stop still to come. Stops on
 *  the way that the car has reached are left out; the others carry their seq. */
async function pointsFrom(c: any, t: any): Promise<(LatLng & { seq?: number })[]> {
  const stops = await many(c, 'SELECT seq, ST_Y(location::geometry) lat, ST_X(location::geometry) lng, reached_at FROM trip_stops WHERE trip_id = $1 ORDER BY seq', [t.id]);
  let here: LatLng = { lat: stops[0].lat, lng: stops[0].lng };
  if (t.status === 'in_progress') {
    const p = await one(c, 'SELECT ST_Y(location::geometry) lat, ST_X(location::geometry) lng FROM driver_presence WHERE driver_id = $1 AND location IS NOT NULL', [t.driver_id]);
    const last = (t.route_watch as Watch)?.last;
    if (last && (!p || last.by === 'rider')) here = { lat: last.lat, lng: last.lng };
    else if (p) here = { lat: p.lat, lng: p.lng };
  }
  const drop = stops[stops.length - 1];
  return [here, ...stops.slice(1, -1).filter((s: any) => !s.reached_at).map((s: any) => ({ seq: s.seq, lat: s.lat, lng: s.lng })), { lat: drop.lat, lng: drop.lng }];
}

export async function relock(c: any, ctx: Ctx, t: any, choice: Choice) { return lock(c, ctx, t, choice); }

async function lock(c: any, ctx: Ctx, t: any, choice: Choice) {
  const points = await pointsFrom(c, t);
  const options = await routeOptions(ctx, points);
  if (!options.length) throw badRequest('no_route', 'No road could be found for this trip');
  const pick = options.find((o) => o.choice === choice) ?? options[0];
  const old = (t.route_watch ?? {}) as Watch;
  // A new road starts a clean watch, but keeps when each phone was last heard from, how many alarms there were, and an
  // SOS or an open "Is everything OK?" (a new road never cancels them).
  const keep: Watch = old.state === 'sos' ? { state: 'sos', sosAt: old.sosAt, sosReason: old.sosReason }
    : old.state === 'checking' ? { state: 'checking', checkStartedAt: old.checkStartedAt, expiresAt: old.expiresAt, offSince: old.offSince, offM: old.offM }
    : { state: 'ok' };
  const watch: Watch = { ...keep, n: old.n ?? 0, driverAt: old.driverAt, riderAt: old.riderAt, last: old.last, dist: {}, rearmedAt: old.rearmedAt,
    stops: points.slice(1, -1).map((p) => ({ seq: p.seq!, lat: p.lat, lng: p.lng })),
    ...(t.status === 'in_progress' ? { rejoin: iso(ctx) } : {}) };
  await c.query('UPDATE trips SET route_choice = $2, route_line = $3, route_options = $4, route_watch = $5 WHERE id = $1',
    [t.id, pick.choice, JSON.stringify(pick.line), JSON.stringify(options.map(({ line, ...o }) => o)), watch]);
  // The first road the rider approved is kept unchanged; every later change is a trip_event.
  if (!t.route_original) await c.query('UPDATE trips SET route_original = $2 WHERE id = $1',
    [t.id, { choice: pick.choice, line: pick.line, distanceM: pick.distanceM, durationS: pick.durationS, at: iso(ctx) }]);
  return { pick, options, watch };
}

/**
 * At booking (called right after the trip is created). Day hire has no fixed road: false. If no road can be found now
 * (maps provider down), the choice is kept and the road is locked when the trip starts, or later by the server watch.
 */
export async function lockAtBooking(ctx: Ctx, tripId: string, choice: Choice): Promise<boolean> {
  const q = await one(ctx.db, 'SELECT q.hire FROM trips t LEFT JOIN quotes q ON q.id = t.quote_id WHERE t.id = $1', [tripId]);
  if (!q || q.hire) return false;
  try {
    await tx(ctx.db, async (c) => {
      const t = await one(c, 'SELECT * FROM trips WHERE id = $1 FOR UPDATE', [tripId]);
      if (t) await lock(c, ctx, t, choice);
    });
  } catch (e) {
    ctx.log.error(e, 'route lock failed');
    await ctx.db.query('UPDATE trips SET route_choice = $2 WHERE id = $1 AND route_line IS NULL', [tripId, choice]);
    await ctx.db.query(`INSERT INTO trip_events (trip_id, type, data) VALUES ($1,'route_lock_failed',$2)`, [tripId, { choice, error: String((e as Error)?.message ?? e).slice(0, 200) }]);
  }
  return true;
}

/**
 * A road that could not be locked at booking: try again (at the start of the trip, then every LOCK_RETRY_S). While the
 * trip is on the road without one, the control room is told once that it is not watched.
 */
export async function retryLock(ctx: Ctx, tripId: string) {
  const t0 = await one(ctx.db, 'SELECT status, rider_id, route_watch FROM trips WHERE id = $1 AND route_line IS NULL AND route_choice IS NOT NULL', [tripId]);
  if (!t0) return;
  try {
    const done = await tx(ctx.db, async (c) => {
      const t = await one(c, 'SELECT * FROM trips WHERE id = $1 FOR UPDATE', [tripId]);
      if (!t || t.route_line || !t.route_choice) return null;
      const { pick } = await lock(c, ctx, t, t.route_choice);
      await c.query(`INSERT INTO trip_events (trip_id, type, data) VALUES ($1,'route_locked',$2)`, [tripId, { choice: pick.choice, late: true }]);
      return { pick, users: [t.driver_id, t.rider_id] as (string | null)[] };
    });
    // Both apps reload the trip and show the locked road.
    if (done) for (const u of done.users) if (u) await ctx.publish(ch.user(u), { type: 'route_changed', tripId, choice: done.pick.choice, label: done.pick.label,
      line: done.pick.line, durationS: done.pick.durationS }).catch((e) => ctx.log.error(e, 'route push failed'));
  } catch (e) {
    ctx.log.error(e, 'route lock failed');
    const w = (t0.route_watch ?? {}) as Watch, live = t0.status === 'in_progress';
    await ctx.db.query('UPDATE trips SET route_watch = route_watch || $2::jsonb WHERE id = $1', [tripId, { lockTriedAt: iso(ctx), ...(live ? { lockOffAt: w.lockOffAt ?? iso(ctx) } : {}) }]);
    if (live && !w.lockOffAt) await raiseIncident(ctx, { id: t0.rider_id, roles: ['rider'], sid: 'route-watch' }, { kind: 'other', tripId, clientRef: `route-lock-off-${tripId}`,
      description: 'Route lock is off: no road could be found for this trip (maps provider error). FUO keeps trying; until then neither the road nor silent phones are watched.' })
      .catch((e2) => ctx.log.error(e2, 'route lock notice failed'));
  }
}

/** Rider or driver: the roads from where the car is now. */
export async function tripRouteOptions(ctx: Ctx, user: AuthUser, id: string) {
  const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [id]);
  if (!t) throw notFound('Trip');
  if (![t.rider_id, t.driver_id].includes(user.id)) throw forbidden();
  const options = await routeOptions(ctx, await pointsFrom(ctx.db, t));
  // The lines end at the exact drop-off, which the driver only learns once the PIN is verified.
  const hide = t.rider_id !== user.id && !(await one(ctx.db, 'SELECT 1 FROM pins WHERE trip_id = $1 AND verified_at IS NOT NULL', [id]));
  return { current: t.route_choice, options: hide ? options.map(({ line, ...o }) => o) : options };
}

/** Rider only: "On the way: change route". */
export async function changeRoute(ctx: Ctx, user: AuthUser, id: string, choice: Choice) {
  const r = await tx(ctx.db, async (c) => {
    const t = await one(c, 'SELECT * FROM trips WHERE id = $1 FOR UPDATE', [id]);
    if (!t) throw notFound('Trip');
    if (t.rider_id !== user.id) throw forbidden('Only the rider can change the route');
    if (!['requested', 'offered', 'accepted', 'arrived', 'in_progress'].includes(t.status)) throw badRequest('route_not_now', 'This trip has ended');
    if ((t.route_watch as Watch)?.state === 'checking') throw conflict('route_check_open', 'Answer "Is everything OK?" first');
    const { pick } = await lock(c, ctx, t, choice);
    await c.query(`INSERT INTO trip_events (trip_id, type, actor_id, data) VALUES ($1,'route_changed',$2,$3)`, [id, user.id, { from: t.route_choice, to: pick.choice, fromLine: t.route_line, line: pick.line, distanceM: pick.distanceM, durationS: pick.durationS }]);
    const pinVerified = !!(await one(c, 'SELECT 1 FROM pins WHERE trip_id = $1 AND verified_at IS NOT NULL', [id]));
    return { driverId: t.driver_id as string | null, pick, pinVerified };
  });
  const ev = { type: 'route_changed', tripId: id, choice: r.pick.choice, label: r.pick.label, line: r.pick.line, durationS: r.pick.durationS };
  if (r.driverId) {
    // Before the PIN the driver gets the new road without its line, which would show the exact drop-off.
    await ctx.publish(ch.user(r.driverId), r.pinVerified ? ev : { ...ev, line: undefined });
    await notify(ctx.db, r.driverId, { template: 'route_changed', title: 'The rider changed the route', body: `Follow the ${r.pick.label.toLowerCase()} route now. Leaving it alerts FUO security.`, data: { tripId: id } });
  }
  await ctx.publish(ch.user(user.id), ev);
  return { choice: r.pick.choice, label: r.pick.label, distanceM: r.pick.distanceM, durationS: r.pick.durationS, line: r.pick.line };
}

/** Rider's phone: "I'm here" every 10 s during the trip, with its own GPS (and the fix's accuracy when the app sends it). */
export async function riderPing(ctx: Ctx, user: AuthUser, id: string, at: LatLng & { accuracyM?: number }) {
  const t = await one(ctx.db, 'SELECT rider_id, status, booked_for, route_watch FROM trips WHERE id = $1', [id]);
  if (!t) throw notFound('Trip');
  if (t.rider_id !== user.id) throw forbidden();
  if (t.status !== 'in_progress') return { watching: false };
  // A ride booked for someone else: the booker's phone is not in the car, so it says nothing about where the car is.
  if (t.booked_for) return { watching: false, state: (t.route_watch as Watch)?.state ?? 'ok' };
  const maxAcc = Number(await getSetting(ctx.db, 'gps_max_accuracy_m', 100));
  return { watching: true, ...(await position(ctx, id, { lat: at.lat, lng: at.lng }, 'rider', at.accuracyM != null && at.accuracyM > maxAcc)) };
}

/**
 * Every GPS fix during the trip, from either phone. A poor fix (rougher than gps_max_accuracy_m, or a jump no car can
 * make) is not used as a position: it only shows that the phone is on.
 */
export async function position(ctx: Ctx, tripId: string, p: LatLng, by: 'driver' | 'rider', poor = false) {
  const r = await tx(ctx.db, async (c) => {
    const t = await one(c, `SELECT id, status, rider_id, driver_id, route_line, route_choice, route_original, route_watch FROM trips WHERE id = $1 FOR UPDATE`, [tripId]);
    if (!t || t.status !== 'in_progress' || !t.route_line) return null;
    let w: Watch = { ...(t.route_watch ?? {}) };
    w[by === 'driver' ? 'driverAt' : 'riderAt'] = iso(ctx);
    if (poor) { await c.query('UPDATE trips SET route_watch = $2 WHERE id = $1', [tripId, w]); return null; }
    w.last = { lat: p.lat, lng: p.lng, at: iso(ctx), by };
    let line = t.route_line as [number, number][], mine = Math.round(distanceToLine(p, line)), moved: RouteOption | null = null;
    // Just after the road was locked again mid-trip, the car may already be past where the new road starts (its last
    // position was a few seconds old). The first driver fix that is off the new road, but under 1 km, locks it again
    // from where the car really is. Once only.
    if (w.rejoin && by === 'driver') {
      if (mine > OFF_ROUTE_M && mine <= SOS_AT_M && age(ctx, w.rejoin) <= REJOIN_S && t.route_choice) {
        const re = await lock(c, ctx, { ...t, route_watch: w }, t.route_choice).catch((e) => { ctx.log.error(e, 'route lock failed'); return null; });
        if (re) {
          await c.query(`INSERT INTO trip_events (trip_id, type, data) VALUES ($1,'route_rejoined',$2)`, [tripId, { choice: re.pick.choice, offM: mine, fromLine: line, line: re.pick.line }]);
          w = re.watch; line = re.pick.line; mine = Math.round(distanceToLine(p, line)); moved = re.pick;
        }
      }
      delete w.rejoin;
    }
    // A stop on the way is reached when a fix comes close to it (stops before it count as passed).
    const reached = (w.stops ?? []).filter((s) => distanceToLine(p, [[s.lat, s.lng]]) <= STOP_REACHED_M).map((s) => s.seq);
    if (reached.length) {
      const upto = Math.max(...reached);
      await c.query('UPDATE trip_stops SET reached_at = coalesce(reached_at, now()) WHERE trip_id = $1 AND seq > 0 AND seq <= $2', [tripId, upto]);
      w.stops = (w.stops ?? []).filter((s) => s.seq > upto);
    }
    const prev = w.dist?.[by];
    w.dist = { ...(w.dist ?? {}), [by]: { m: mine, at: iso(ctx) } };
    const other = w.dist[by === 'driver' ? 'rider' : 'driver'];
    const d = other && age(ctx, other.at) < READING_FRESH_S ? Math.max(mine, other.m) : mine;
    // More than 1 km off: SOS at once when the reading can stand alone (the driver's phone, whose fixes are filtered, with
    // no recent "on the road" from the rider's phone), or when the same phone's previous reading said so too.
    const seenOnRoad = by === 'driver' && !!other && other.m <= OFF_ROUTE_M && age(ctx, other.at) <= CONTRA_S;
    const far = mine > SOS_AT_M && ((by === 'driver' && !seenOnRoad) || (!!prev && prev.m > SOS_AT_M && age(ctx, prev.at) <= CONFIRM_S));
    const next = step(ctx, w, d, far ? mine : null);
    await c.query('UPDATE trips SET route_watch = $2 WHERE id = $1', [tripId, w]);
    return { act: next, moved, riderId: t.rider_id as string, driverId: t.driver_id as string | null };
  });
  if (r?.moved) {
    const ev = { type: 'route_changed', tripId, choice: r.moved.choice, label: r.moved.label, line: r.moved.line, durationS: r.moved.durationS };
    for (const u of [r.driverId, r.riderId]) if (u) await ctx.publish(ch.user(u), ev).catch((e) => ctx.log.error(e, 'route push failed'));
  }
  // The alarm is saved with the watch: if raising it fails now, routeWatchTick raises it again.
  if (r?.act) await act_(ctx, tripId, r.act).catch((e) => ctx.log.error(e, 'route watch action failed'));
  return { state: (await one(ctx.db, 'SELECT route_watch FROM trips WHERE id = $1', [tripId]))?.route_watch?.state ?? 'ok' };
}

type Act = { do: 'check'; offM: number; n: number } | { do: 'sos'; reason: string; n: number } | null;

/** The rules, applied to a new distance from the road. Changes w in place; says what to do after the commit. farM: a
 *  reading more than 1 km off that can be trusted (see position). */
function step(ctx: Ctx, w: Watch, d: number, farM: number | null = null): Act {
  w.offM = d;
  const st = w.state ?? 'ok';
  if (st === 'sos') return null;
  // 1 km off: SOS at once, also while "Is everything OK?" is waiting for an answer.
  if (farM != null) return sosNow(ctx, w, `The car is ${(farM / 1000).toFixed(1)} km off the route the rider chose`);
  if (st === 'checking') return null;
  if (st === 'confirmed' && age(ctx, w.confirmedUntil) < 0) return null;
  if (d <= OFF_ROUTE_M) { w.state = 'ok'; delete w.offSince; delete w.confirmedUntil; return null; }
  if (st !== 'off') { w.state = 'off'; w.offSince = iso(ctx); delete w.confirmedUntil; return null; }
  if (age(ctx, w.offSince) >= OFF_FOR_S) return checkNow(ctx, w, d);
  return null;
}
function sosNow(ctx: Ctx, w: Watch, reason: string): Act {
  w.state = 'sos'; w.sosAt = iso(ctx); w.sosReason = reason; w.n = (w.n ?? 0) + 1;
  return { do: 'sos', reason, n: w.n };
}
function checkNow(ctx: Ctx, w: Watch, d: number): Act {
  w.state = 'checking'; w.checkStartedAt = iso(ctx); w.expiresAt = iso(ctx, ANSWER_S); w.n = (w.n ?? 0) + 1;
  return { do: 'check', offM: d, n: w.n };
}

/**
 * Side effects after the watch is saved: the question to the rider, or the SOS. The driver is never told.
 * Safe to run again for the same alarm (n): the clientRef makes it one incident. routeWatchTick runs it again when the
 * incident is missing.
 */
async function act_(ctx: Ctx, tripId: string, a: NonNullable<Act>) {
  const t = await one(ctx.db, 'SELECT id, ref, rider_id, route_watch FROM trips WHERE id = $1', [tripId]);
  const w = t.route_watch as Watch;
  const rider: AuthUser = { id: t.rider_id, roles: ['rider'], sid: 'route-watch' };
  const at = w.last ? { lat: w.last.lat, lng: w.last.lng } : null;
  if (a.do === 'check') {
    // The question first (the rider has only ANSWER_S seconds), then the control room's silent alert.
    await ctx.publish(ch.user(t.rider_id), { type: 'route_check', tripId, expiresAt: w.expiresAt, offM: a.offM });
    await notify(ctx.db, t.rider_id, { template: 'route_check', priority: 1, title: 'Is everything OK?', body: `Your car has left the route you chose. Enter your PIN within ${ANSWER_S} seconds or FUO sends help.`, data: { tripId, routeCheck: true } });
    await raiseIncident(ctx, rider, { kind: 'route_deviation', tripId, location: at, silent: true, clientRef: `route-check-${tripId}-${a.n}`,
      description: `Car ${a.offM} m off the route the rider chose for ${OFF_FOR_S}+ s. Rider asked "Is everything OK?" (${ANSWER_S} s to answer).` });
  } else {
    await raiseIncident(ctx, rider, { kind: 'sos', tripId, location: at, clientRef: `route-sos-${tripId}-${a.n}`, description: `Route lock: ${a.reason}.` });
    await ctx.publish(ch.user(t.rider_id), { type: 'route_sos', tripId, reason: a.reason });
    await notify(ctx.db, t.rider_id, { template: 'route_sos', priority: 1, title: 'FUO is sending help', body: 'Our control room has your location and is sending help. Stay calm.', data: { tripId, routeSos: true } });
  }
}

/** Rider answers "Is everything OK?": their PIN (OK), the PIN backwards (silent duress), or Help. */
export async function answerCheck(ctx: Ctx, user: AuthUser, id: string, a: { pin?: string; help?: boolean }) {
  const r = await tx(ctx.db, async (c) => {
    const t = await one(c, 'SELECT id, rider_id, route_watch FROM trips WHERE id = $1 FOR UPDATE', [id]);
    if (!t) throw notFound('Trip');
    if (t.rider_id !== user.id) throw forbidden();
    const w: Watch = { ...(t.route_watch ?? {}) };
    if (w.state === 'sos') return { already: true };
    if (w.state !== 'checking') throw badRequest('no_route_check', 'There is no question to answer');
    const n = w.n ?? 0;
    if (a.help) {
      const s = sosNow(ctx, w, 'The rider pressed Help when asked about the route');
      await c.query('UPDATE trips SET route_watch = $2 WHERE id = $1', [id, w]);
      return { act: s, alert: await answered(c, t.rider_id, id, n, 'help') };
    }
    const p = await one(c, 'SELECT pin FROM pins WHERE trip_id = $1', [id]);
    const res = checkPin(p.pin, a.pin ?? '');
    if (res === 'wrong') throw badRequest('pin_wrong', 'That is not your PIN. Try again.');
    w.state = 'confirmed'; w.confirmedUntil = iso(ctx, CONFIRMED_QUIET_S); delete w.offSince; delete w.expiresAt;
    await c.query('UPDATE trips SET route_watch = $2 WHERE id = $1', [id, w]);
    await c.query(`INSERT INTO trip_events (trip_id, type, actor_id, data) VALUES ($1,'route_check_answered',$2,$3)`, [id, user.id, { ok: true }]);
    const alert = await answered(c, t.rider_id, id, n, res === 'duress' ? 'duress' : 'pin');
    // The PIN backwards: a silent duress alarm, saved with the answer so it cannot be lost, with the car's last position.
    const duress = res === 'duress' ? await recordIncident(c, ctx, user, { kind: 'duress', tripId: id, silent: true, location: w.last ? { lat: w.last.lat, lng: w.last.lng } : null,
      clientRef: `route-duress-${id}-${n}`, description: 'Reversed PIN given when asked about the route' }) : null;
    return { duress, alert };
  });
  if ('alert' in r && r.alert) await ctx.publish(ch.controlRoom, { type: 'incident_update', id: r.alert, action: 'answered' }).catch(() => {});
  // Help: the SOS is saved with the watch; if raising it fails now, routeWatchTick raises it again.
  if ('act' in r && r.act) { await act_(ctx, id, r.act).catch((e) => ctx.log.error(e, 'route watch action failed')); return { ok: true, sos: true }; }
  if ('duress' in r && r.duress) await afterIncident(ctx, r.duress).catch((e) => ctx.log.error(e, 'duress follow-up failed'));
  if ('already' in r) return { ok: true, sos: true };
  return { ok: true };   // the same answer for the real PIN and the reversed one
}

/** The control room's silent alert for this question learns how the rider answered. The real PIN closes it. */
async function answered(c: any, riderId: string, tripId: string, n: number, how: 'pin' | 'duress' | 'help'): Promise<string | null> {
  const inc = await one(c, `SELECT i.id, i.status FROM sos_alerts a JOIN incidents i ON i.id = a.incident_id WHERE a.user_id = $1 AND a.client_ref = $2`,
    [riderId, `route-check-${tripId}-${n}`]);
  if (!inc) return null;
  await c.query(`INSERT INTO incident_events (incident_id, type, actor_id, data) VALUES ($1,'answered',$2,$3)`, [inc.id, riderId, { answer: how }]);
  if (how === 'pin') await c.query(`UPDATE incidents SET status = 'resolved', resolved_at = now(), resolution = $2 WHERE id = $1 AND status = 'open'`,
    [inc.id, 'The rider answered "Is everything OK?" with their PIN.']);
  return inc.id;
}

/** Server-side watch, every 5 s: deadlines pass even when no phone is sending anything. */
export async function routeWatchTick(ctx: Ctx) {
  // Roads that could not be locked at booking (maps provider down) are tried again.
  const unlocked = await many(ctx.db, `SELECT id, route_watch FROM trips WHERE status = 'in_progress' AND route_line IS NULL AND route_choice IS NOT NULL`);
  for (const t of unlocked) if (age(ctx, (t.route_watch as Watch)?.lockTriedAt) >= LOCK_RETRY_S) await retryLock(ctx, t.id).catch((e) => ctx.log.error(e, 'route lock failed'));
  const live = await many(ctx.db, `SELECT id, started_at, rider_id FROM trips WHERE status = 'in_progress' AND route_line IS NOT NULL`);
  for (const t of live) {
    const act = await tx(ctx.db, async (c) => {
      const row = await one(c, `SELECT route_watch, status FROM trips WHERE id = $1 FOR UPDATE SKIP LOCKED`, [t.id]);
      if (!row || row.status !== 'in_progress') return null;
      const w: Watch = { ...(row.route_watch ?? {}) };
      const st = w.state ?? 'ok';
      let a: Act = null;
      const tripAge = age(ctx, t.started_at && new Date(t.started_at).toISOString());
      // Silence counts from the start of the trip when a phone never reported at all.
      const silent = (at?: string) => Math.min(age(ctx, at), tripAge);
      const alarm = (ref: string) => one(c, `SELECT i.status FROM sos_alerts a JOIN incidents i ON i.id = a.incident_id WHERE a.user_id = $1 AND a.client_ref = $2`, [t.rider_id, ref]);
      if (st === 'sos') {
        if (age(ctx, w.sosAt) < RETRY_S) return null;
        const inc = await alarm(`route-sos-${t.id}-${w.n}`);
        // Saved but never raised (database or network hiccup): raise it now.
        if (!inc) return { do: 'sos', reason: w.sosReason ?? 'Route lock alarm', n: w.n ?? 0 } as Act;
        // The control room closed it (false alarm, or dealt with): watch the rest of the trip, after the same quiet time as "I'm OK".
        if (['resolved', 'false_alarm'].includes(inc.status)) {
          w.state = 'confirmed'; w.confirmedUntil = iso(ctx, CONFIRMED_QUIET_S); w.dist = {}; w.rearmedAt = iso(ctx);
          delete w.sosAt; delete w.sosReason; delete w.offSince; delete w.offM; delete w.expiresAt; delete w.checkStartedAt;
          await c.query('UPDATE trips SET route_watch = $2 WHERE id = $1', [t.id, w]);
        }
        return null;
      }
      if (st === 'checking' && age(ctx, w.expiresAt) >= 0) a = sosNow(ctx, w, `No answer to "Is everything OK?" within ${ANSWER_S} seconds`);
      else if (riderWentSilent(ctx, w, st)) a = sosNow(ctx, w, "The rider's phone went silent while the car was off the route");
      else if (heardSinceRearm(w) && silent(w.driverAt) >= BOTH_SILENT_S && silent(w.riderAt) >= BOTH_SILENT_S) a = sosNow(ctx, w, 'Both phones went silent during the trip');
      else if (st === 'off' && age(ctx, w.offSince) >= OFF_FOR_S) a = checkNow(ctx, w, w.offM ?? 0);
      else if (st === 'confirmed' && age(ctx, w.confirmedUntil) >= 0) {
        if ((w.offM ?? 0) > OFF_ROUTE_M) { w.state = 'off'; w.offSince = iso(ctx); } else w.state = 'ok';
        delete w.confirmedUntil;
      } else if (st === 'checking' && age(ctx, w.checkStartedAt) >= RETRY_S && !(await alarm(`route-check-${t.id}-${w.n}`))) {
        return { do: 'check', offM: w.offM ?? 0, n: w.n ?? 0 } as Act;   // the question or its alert did not go out: again
      } else return null;
      await c.query('UPDATE trips SET route_watch = $2 WHERE id = $1', [t.id, w]);
      return a;
    }).catch((e) => { ctx.log.error(e, 'route watch failed'); return null; });   // one trip's error never stops the others
    if (act) await act_(ctx, t.id, act).catch((e) => ctx.log.error(e, 'route watch action failed'));
  }
}

/** After the control room closed an SOS, "both phones silent" counts again only once a phone has been heard since. */
function heardSinceRearm(w: Watch) {
  return !w.rearmedAt || [w.driverAt, w.riderAt].some((at) => !!at && Date.parse(at) > Date.parse(w.rearmedAt!));
}

/** The rider's phone was heard when the car left the road (or later) and has been silent for RIDER_SILENT_S since. */
function riderWentSilent(ctx: Ctx, w: Watch, st: State) {
  if ((st !== 'off' && st !== 'checking') || !w.riderAt || !w.offSince) return false;
  const heard = Date.parse(w.riderAt), left = Date.parse(w.offSince);
  return heard >= left - RIDER_ALIVE_S * 1000 && (ctx.now().getTime() - Math.max(heard, left)) / 1000 >= RIDER_SILENT_S;
}

/** What the rider and the driver see about the road on the trip screen. */
export function routeLockView(t: any, forRider: boolean) {
  if (!t.route_line) return null;
  const w = (t.route_watch ?? {}) as Watch;
  const options = (t.route_options ?? []) as Omit<RouteOption, 'line'>[];
  const cur = options.find((o) => o.choice === t.route_choice);
  return {
    // The driver gets the line (it ends at the exact drop-off) only once the PIN is verified.
    choice: t.route_choice, label: LABEL[t.route_choice as Choice], line: forRider || t.pin_verified_at ? t.route_line : undefined, options,
    durationS: cur?.durationS ?? null, distanceM: cur?.distanceM ?? null, approximate: cur?.approximate ?? false,
    ...(forRider
      ? { watch: { state: w.state ?? 'ok', expiresAt: w.state === 'checking' ? w.expiresAt : null, offM: w.offM ?? null } }
      : { warning: "Stay on the rider's chosen route. Leaving it alerts FUO security." }),
  };
}
