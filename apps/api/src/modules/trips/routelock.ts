/**
 * Route lock: the rider chooses the fastest, medium or slowest road, and the car must keep to it.
 *
 *  1. Before booking the rider sees up to three roads (POST /v1/routes/options) and picks one. The fare does not change
 *     with the road: it was fixed by the quote.
 *  2. The chosen road is locked on the trip. On the way the rider can choose again ("On the way: change route"), from
 *     where the car is now; the new road is locked and the driver is told. Only the rider can change it.
 *  3. During the trip every position, from the driver's phone AND the rider's phone, is compared with the road:
 *       - within 200 m                    fine
 *       - more than 200 m for 30 seconds  FUO's control room gets a silent alert and the rider is asked "Is everything
 *                                         OK?" with 20 seconds to enter their PIN. The driver is not told.
 *       - no answer in 20 s, or "Help"    full SOS: control room, nearest armed response, trusted contacts by SMS
 *       - reversed PIN                    looks like "OK" on screen, but raises a silent duress alarm
 *       - more than 1 km off the road     full SOS at once, no question asked
 *  4. The phones cannot be relied on: a hijacker can switch one off. So FUO's server watches too (routeWatchTick, every
 *     5 s): the rider's phone silent for 30 s while the car is off the road, or BOTH phones silent for 60 s during the
 *     trip, is treated as an emergency and raises an SOS with the last known position.
 *     A switched-off phone cannot call anyone. The alarm comes from FUO's server, not from the phone. A GPS tracker
 *     wired into the car (outstanding: hardware) would keep reporting even if both phones were taken.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { ch } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import type { LatLng } from '../../lib/geo.js';
import { notify } from '../../lib/notify.js';
import { checkPin } from './stateMachine.js';
import { raiseIncident } from '../safety/service.js';

export const OFF_ROUTE_M = 200;        // further than this from the road counts as off the road
export const OFF_FOR_S = 30;           // ... for this long before the rider is asked
export const ANSWER_S = 20;            // the rider has this long to answer "Is everything OK?"
export const SOS_AT_M = 1000;          // this far off the road: SOS at once
export const RIDER_SILENT_S = 30;      // rider's phone silent this long while off the road: SOS
export const BOTH_SILENT_S = 60;       // both phones silent this long during the trip: SOS
export const CONFIRMED_QUIET_S = 180;
export const READING_FRESH_S = 45;     // the other phone's reading still counts for this long  // after the rider says "I'm OK", no new question for 3 minutes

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

/** Where the car is now (driver's last fix, else the rider's), else the pickup, then every stop still to come. */
async function pointsFrom(c: any, t: any): Promise<LatLng[]> {
  const stops = await many(c, 'SELECT seq, ST_Y(location::geometry) lat, ST_X(location::geometry) lng FROM trip_stops WHERE trip_id = $1 ORDER BY seq', [t.id]);
  let here: LatLng = { lat: stops[0].lat, lng: stops[0].lng };
  if (t.status === 'in_progress') {
    const p = await one(c, 'SELECT ST_Y(location::geometry) lat, ST_X(location::geometry) lng FROM driver_presence WHERE driver_id = $1 AND location IS NOT NULL', [t.driver_id]);
    const last = (t.route_watch as Watch)?.last;
    if (last && (!p || last.by === 'rider')) here = { lat: last.lat, lng: last.lng };
    else if (p) here = { lat: p.lat, lng: p.lng };
  }
  return [here, ...stops.slice(1).map((s: any) => ({ lat: s.lat, lng: s.lng }))];
}

export async function relock(c: any, ctx: Ctx, t: any, choice: Choice) { return lock(c, ctx, t, choice); }

async function lock(c: any, ctx: Ctx, t: any, choice: Choice) {
  const options = await routeOptions(ctx, await pointsFrom(c, t));
  if (!options.length) throw badRequest('no_route', 'No road could be found for this trip');
  const pick = options.find((o) => o.choice === choice) ?? options[0];
  const old = (t.route_watch ?? {}) as Watch;
  // A new road starts a clean watch, but keeps when each phone was last heard from and how many alarms there were.
  const watch: Watch = { state: old.state === 'sos' ? 'sos' : 'ok', n: old.n ?? 0, driverAt: old.driverAt, riderAt: old.riderAt, last: old.last, dist: {},
    ...(old.state === 'sos' ? { sosAt: old.sosAt, sosReason: old.sosReason } : {}) };
  await c.query('UPDATE trips SET route_choice = $2, route_line = $3, route_options = $4, route_watch = $5 WHERE id = $1',
    [t.id, pick.choice, JSON.stringify(pick.line), JSON.stringify(options.map(({ line, ...o }) => o)), watch]);
  // The first road the rider approved is kept unchanged; every later change is a trip_event.
  if (!t.route_original) await c.query('UPDATE trips SET route_original = $2 WHERE id = $1',
    [t.id, { choice: pick.choice, line: pick.line, distanceM: pick.distanceM, durationS: pick.durationS, at: iso(ctx) }]);
  return { pick, options };
}

/** At booking (called right after the trip is created). */
export async function lockAtBooking(ctx: Ctx, tripId: string, choice: Choice) {
  await tx(ctx.db, async (c) => {
    const t = await one(c, 'SELECT * FROM trips WHERE id = $1 FOR UPDATE', [tripId]);
    if (t) await lock(c, ctx, t, choice);
  });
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

/** Rider's phone: "I'm here" every 10 s during the trip, with its own GPS. */
export async function riderPing(ctx: Ctx, user: AuthUser, id: string, at: LatLng) {
  const t = await one(ctx.db, 'SELECT rider_id, status FROM trips WHERE id = $1', [id]);
  if (!t) throw notFound('Trip');
  if (t.rider_id !== user.id) throw forbidden();
  if (t.status !== 'in_progress') return { watching: false };
  return { watching: true, ...(await position(ctx, id, at, 'rider')) };
}

/** Every GPS fix during the trip, from either phone. */
export async function position(ctx: Ctx, tripId: string, p: LatLng, by: 'driver' | 'rider') {
  const act = await tx(ctx.db, async (c) => {
    const t = await one(c, `SELECT id, status, route_line, route_watch FROM trips WHERE id = $1 FOR UPDATE`, [tripId]);
    if (!t || t.status !== 'in_progress' || !t.route_line) return null;
    const w: Watch = { ...(t.route_watch ?? {}) };
    w[by === 'driver' ? 'driverAt' : 'riderAt'] = iso(ctx);
    w.last = { lat: p.lat, lng: p.lng, at: iso(ctx), by };
    const mine = Math.round(distanceToLine(p, t.route_line));
    w.dist = { ...(w.dist ?? {}), [by]: { m: mine, at: iso(ctx) } };
    const other = w.dist[by === 'driver' ? 'rider' : 'driver'];
    const d = other && age(ctx, other.at) < READING_FRESH_S ? Math.max(mine, other.m) : mine;
    const next = step(ctx, w, d);
    await c.query('UPDATE trips SET route_watch = $2 WHERE id = $1', [tripId, w]);
    return next;
  });
  if (act) await act_(ctx, tripId, act);
  return { state: (await one(ctx.db, 'SELECT route_watch FROM trips WHERE id = $1', [tripId]))?.route_watch?.state ?? 'ok' };
}

type Act = { do: 'check'; offM: number } | { do: 'sos'; reason: string } | null;

/** The rules, applied to a new distance from the road. Changes w in place; says what to do after the commit. */
function step(ctx: Ctx, w: Watch, d: number): Act {
  w.offM = d;
  const st = w.state ?? 'ok';
  if (st === 'sos') return null;
  // 1 km off: SOS at once, also while "Is everything OK?" is waiting for an answer.
  if (d > SOS_AT_M) return sosNow(ctx, w, `The car is ${(d / 1000).toFixed(1)} km off the route the rider chose`);
  if (st === 'checking') return null;
  if (st === 'confirmed' && age(ctx, w.confirmedUntil) < 0) return null;
  if (d <= OFF_ROUTE_M) { w.state = 'ok'; delete w.offSince; delete w.confirmedUntil; return null; }
  if (st !== 'off') { w.state = 'off'; w.offSince = iso(ctx); delete w.confirmedUntil; return null; }
  if (age(ctx, w.offSince) >= OFF_FOR_S) return checkNow(ctx, w, d);
  return null;
}
function sosNow(ctx: Ctx, w: Watch, reason: string): Act {
  w.state = 'sos'; w.sosAt = iso(ctx); w.sosReason = reason; w.n = (w.n ?? 0) + 1;
  return { do: 'sos', reason };
}
function checkNow(ctx: Ctx, w: Watch, d: number): Act {
  w.state = 'checking'; w.checkStartedAt = iso(ctx); w.expiresAt = iso(ctx, ANSWER_S); w.n = (w.n ?? 0) + 1;
  return { do: 'check', offM: d };
}

/** Side effects after the watch is saved: the question to the rider, or the SOS. The driver is never told. */
async function act_(ctx: Ctx, tripId: string, a: NonNullable<Act>) {
  const t = await one(ctx.db, 'SELECT id, ref, rider_id, route_watch FROM trips WHERE id = $1', [tripId]);
  const w = t.route_watch as Watch;
  const rider: AuthUser = { id: t.rider_id, roles: ['rider'], sid: 'route-watch' };
  const at = w.last ? { lat: w.last.lat, lng: w.last.lng } : null;
  if (a.do === 'check') {
    await raiseIncident(ctx, rider, { kind: 'route_deviation', tripId, location: at, silent: true, clientRef: `route-check-${tripId}-${w.n}`,
      description: `Car ${a.offM} m off the route the rider chose for ${OFF_FOR_S}+ s. Rider asked "Is everything OK?" (${ANSWER_S} s to answer).` });
    await ctx.publish(ch.user(t.rider_id), { type: 'route_check', tripId, expiresAt: w.expiresAt, offM: a.offM });
    await notify(ctx.db, t.rider_id, { template: 'route_check', priority: 1, title: 'Is everything OK?', body: `Your car has left the route you chose. Enter your PIN within ${ANSWER_S} seconds or FUO sends help.`, data: { tripId, routeCheck: true } });
  } else {
    await raiseIncident(ctx, rider, { kind: 'sos', tripId, location: at, clientRef: `route-sos-${tripId}-${w.n}`, description: `Route lock: ${a.reason}.` });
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
    if (a.help) { const s = sosNow(ctx, w, 'The rider pressed Help when asked about the route'); await c.query('UPDATE trips SET route_watch = $2 WHERE id = $1', [id, w]); return { act: s }; }
    const p = await one(c, 'SELECT pin FROM pins WHERE trip_id = $1', [id]);
    const res = checkPin(p.pin, a.pin ?? '');
    if (res === 'wrong') throw badRequest('pin_wrong', 'That is not your PIN. Try again.');
    w.state = 'confirmed'; w.confirmedUntil = iso(ctx, CONFIRMED_QUIET_S); delete w.offSince; delete w.expiresAt;
    await c.query('UPDATE trips SET route_watch = $2 WHERE id = $1', [id, w]);
    await c.query(`INSERT INTO trip_events (trip_id, type, actor_id, data) VALUES ($1,'route_check_answered',$2,$3)`, [id, user.id, { ok: true }]);
    return { duress: res === 'duress', n: w.n };
  });
  if ('act' in r && r.act) { await act_(ctx, id, r.act); return { ok: true, sos: true }; }
  if ('duress' in r && r.duress) await raiseIncident(ctx, user, { kind: 'duress', tripId: id, silent: true, clientRef: `route-duress-${id}-${r.n}`, description: 'Reversed PIN given when asked about the route' });
  if ('already' in r) return { ok: true, sos: true };
  return { ok: true };   // the same answer for the real PIN and the reversed one
}

/** Server-side watch, every 5 s: deadlines pass even when no phone is sending anything. */
export async function routeWatchTick(ctx: Ctx) {
  const live = await many(ctx.db, `SELECT id, started_at FROM trips WHERE status = 'in_progress' AND route_line IS NOT NULL`);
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
      if (st === 'sos') return null;
      if (st === 'checking' && age(ctx, w.expiresAt) >= 0) a = sosNow(ctx, w, `No answer to "Is everything OK?" within ${ANSWER_S} seconds`);
      else if ((st === 'off' || st === 'checking') && silent(w.riderAt) >= RIDER_SILENT_S) a = sosNow(ctx, w, "The rider's phone went silent while the car was off the route");
      else if (silent(w.driverAt) >= BOTH_SILENT_S && silent(w.riderAt) >= BOTH_SILENT_S) a = sosNow(ctx, w, 'Both phones went silent during the trip');
      else if (st === 'off' && age(ctx, w.offSince) >= OFF_FOR_S) a = checkNow(ctx, w, w.offM ?? 0);
      else if (st === 'confirmed' && age(ctx, w.confirmedUntil) >= 0) {
        if ((w.offM ?? 0) > OFF_ROUTE_M) { w.state = 'off'; w.offSince = iso(ctx); } else w.state = 'ok';
        delete w.confirmedUntil;
      } else return null;
      await c.query('UPDATE trips SET route_watch = $2 WHERE id = $1', [t.id, w]);
      return a;
    });
    if (act) await act_(ctx, t.id, act).catch((e) => ctx.log.error(e, 'route watch action failed'));
  }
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
