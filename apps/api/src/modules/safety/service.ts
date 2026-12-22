/**
 * Safety: SOS, duress, "I feel unsafe", control room, armed-response dispatch, safe places.
 *
 * RULE: an SOS is written to the database (incident + alert + messages to trusted contacts
 * in the notification outbox) in ONE transaction BEFORE the app is told "help is coming".
 * Real-time pushes and unit dispatch happen after the commit and may be retried; the record
 * of the emergency can never be lost.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { ch } from '../../context.js';
import { one, many, tx, type Tx } from '../../db/pool.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { pointWkt, LatLng } from '../../lib/geo.js';
import { audit } from '../../lib/audit.js';

export type IncidentKind = 'sos' | 'duress' | 'unsafe' | 'route_deviation' | 'unusual_stop' | 'crash' | 'harassment' | 'other';
const SEVERITY: Record<IncidentKind, number> = { sos: 5, duress: 5, crash: 5, unsafe: 3, harassment: 4, route_deviation: 3, unusual_stop: 3, other: 2 };
const AUTO_DISPATCH: IncidentKind[] = ['sos', 'duress', 'crash'];

export interface RaiseInput { kind: IncidentKind; tripId?: string | null; location?: LatLng | null; accuracyM?: number; silent?: boolean; clientRef: string; description?: string;
  /** The phone sends the same alarm again when this call fails (POST /v1/safety/sos): a control-room push that did not go out is then an error, so the retry repeats it. */
  fromApp?: boolean }
export interface Recorded { incident: any; duplicate: boolean; loc: LatLng | null }

/** The database part of an alarm (incident, alert, timeline, messages to trusted contacts), on the caller's transaction. */
export async function recordIncident(c: Tx, ctx: Ctx, user: AuthUser, i: RaiseInput): Promise<Recorded> {
  const dup = await one(c, `SELECT i.*, ST_Y(i.location::geometry) AS lat, ST_X(i.location::geometry) AS lng FROM sos_alerts a JOIN incidents i ON i.id = a.incident_id
    WHERE a.user_id = $1 AND a.client_ref = $2`, [user.id, i.clientRef]);
  if (dup) return { incident: dup, duplicate: true, loc: dup.lat != null ? { lat: dup.lat, lng: dup.lng } : null };
  let trip = null;
  if (i.tripId) {
    trip = await one(c, 'SELECT id, ref, rider_id, driver_id FROM trips WHERE id = $1', [i.tripId]);
    if (!trip || ![trip.rider_id, trip.driver_id].includes(user.id)) trip = null;   // never block an SOS on a bad trip id
  }
  // If the phone sent no GPS, use FUO's last known position: the trip's driver, or the person's own when they drive for FUO.
  let loc = i.location ?? null, lastKnownAt: string | null = null;
  const whose = trip?.driver_id ?? (user.roles.includes('driver') ? user.id : null);
  if (!loc && whose) {
    const p = await one(c, 'SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng, updated_at FROM driver_presence WHERE driver_id = $1 AND location IS NOT NULL', [whose]);
    if (p?.lat != null) { loc = { lat: p.lat, lng: p.lng }; lastKnownAt = new Date(p.updated_at).toISOString(); }
  }
  const role = trip ? (trip.driver_id === user.id ? 'driver' : 'rider') : user.roles.includes('driver') ? 'driver' : 'rider';
  const inc = await one(c, `INSERT INTO incidents (trip_id, reporter_id, reporter_role, kind, severity, silent, location, description)
    VALUES ($1,$2,$3,$4,$5,$6,$7::geography,$8) RETURNING *`,
    [trip?.id ?? null, user.id, role, i.kind, SEVERITY[i.kind], !!i.silent, loc ? pointWkt(loc) : null, i.description ?? null]);
  await c.query('INSERT INTO sos_alerts (incident_id, user_id, trip_id, location, accuracy_m, client_ref) VALUES ($1,$2,$3,$4::geography,$5,$6)',
    [inc.id, user.id, trip?.id ?? null, loc ? pointWkt(loc) : null, i.accuracyM ?? null, i.clientRef]);
  await c.query(`INSERT INTO incident_events (incident_id, type, actor_id, data) VALUES ($1,'raised',$2,$3)`,
    [inc.id, user.id, { kind: i.kind, silent: !!i.silent, ...(lastKnownAt ? { location: 'last_known', locationAt: lastKnownAt } : {}) }]);
  if (['sos', 'duress', 'crash'].includes(i.kind)) {
    const name = (await one(c, 'SELECT full_name FROM users WHERE id = $1', [user.id]))?.full_name || 'Your contact';
    const where = loc ? ` Location: https://maps.google.com/?q=${loc.lat.toFixed(5)},${loc.lng.toFixed(5)}` : '';
    await c.query(`INSERT INTO notifications (user_id, channel, recipient, template, body, priority)
      SELECT $1, 'sms', phone, 'sos_contact', $2, 1 FROM trusted_contacts WHERE user_id = $1 AND notify_on_sos`,
      [user.id, `FUO SAFETY: ${name} triggered an emergency alert${trip ? ` on trip ${trip.ref}` : ''}. FUO's control room is responding.${where}`]);
    // WhatsApp as well as SMS when a WhatsApp Business number is configured (template must be approved by Meta).
    if (ctx.whatsapp) await c.query(`INSERT INTO notifications (user_id, channel, recipient, template, body, priority)
      SELECT $1, 'whatsapp', phone, 'sos_contact', $2, 1 FROM trusted_contacts WHERE user_id = $1 AND notify_on_sos`,
      [user.id, JSON.stringify({ template: 'fuo_sos_alert', params: [name, trip?.ref ?? '-', loc ? `https://maps.google.com/?q=${loc.lat.toFixed(5)},${loc.lng.toFixed(5)}` : '-'] })]);
  }
  await audit(c, user, `safety.${i.kind}`, 'incident', inc.id, { tripId: trip?.id });
  return { incident: inc, duplicate: false, loc };
}

/**
 * After the commit: tell the control room and send the nearest unit. For a repeated alarm (same clientRef) it does
 * again whatever did not happen the first time; an incident never gets a second automatic unit.
 */
export async function afterIncident(ctx: Ctx, rec: Recorded, fromApp = false) {
  const inc = rec.incident;
  let pushError: unknown = null;
  await ctx.publish(ch.controlRoom, { type: 'incident', id: inc.id, ref: inc.ref, kind: inc.kind, severity: inc.severity, silent: inc.silent, tripId: inc.trip_id, at: inc.created_at })
    .catch((e) => { pushError = e; });
  // The unit goes out even when the push failed: help first.
  let unit = AUTO_DISPATCH.includes(inc.kind) && rec.loc
    ? await dispatchNearestUnit(ctx, inc.id, rec.loc, null, undefined, true).catch((e) => { ctx.log.error(e, 'auto-dispatch failed'); return null; }) : null;
  unit ??= await unitSent(ctx, inc.id);
  if (pushError) {
    if (fromApp) throw pushError;   // the phone retries with the same clientRef, and the retry pushes again
    ctx.log.error(pushError, 'control room push failed');   // the console also reloads the open incidents every minute
  }
  return unit;
}

export async function raiseIncident(ctx: Ctx, user: AuthUser, i: RaiseInput) {
  let rec: Recorded;
  try {
    rec = await tx(ctx.db, (c) => recordIncident(c, ctx, user, i));
  } catch (e: any) {
    // The same alarm twice at the same moment: the second one finds the first one's record and carries on from there.
    if (e?.constraint !== 'sos_alerts_user_id_client_ref_key') throw e;
    rec = await tx(ctx.db, (c) => recordIncident(c, ctx, user, i));
  }
  const unit = await afterIncident(ctx, rec, !!i.fromApp);
  const inc = rec.incident;
  // Silent (duress) incidents return nothing that would show on the phone screen.
  if (inc.silent) return { ok: true };
  return { incidentId: inc.id, ref: inc.ref, status: unit ? 'dispatched' : inc.status, unit, duplicate: rec.duplicate, message: 'FUO control room has your alert and location.' };
}

/** The unit already on its way to an incident, if any (same shape as a new dispatch). */
async function unitSent(ctx: Ctx, incidentId: string) {
  const d = await one(ctx.db, `SELECT d.id, r.callsign, d.distance_m FROM dispatches d JOIN response_units r ON r.id = d.unit_id
    WHERE d.incident_id = $1 AND d.status <> 'stood_down' ORDER BY d.dispatched_at DESC LIMIT 1`, [incidentId]);
  return d ? { dispatchId: d.id, unit: d.callsign, distanceM: d.distance_m, etaMin: Math.max(2, Math.round((d.distance_m ?? 0) / 1000 / 0.6)) } : null;
}

export async function dispatchNearestUnit(ctx: Ctx, incidentId: string, at: LatLng, by: AuthUser | null, unitId?: string, auto = false) {
  const sent = await tx(ctx.db, async (c) => {
    // Automatic dispatch: one unit per incident, also when the same alarm is handled twice at the same moment.
    if (auto && !(await one(c, `SELECT id FROM incidents WHERE id = $1 AND status IN ('open','acknowledged')
      AND NOT EXISTS (SELECT 1 FROM dispatches WHERE incident_id = $1) FOR UPDATE`, [incidentId]))) return null;
    const u = await one(c, `SELECT id, callsign, ST_Distance(location, $1::geography) AS d FROM response_units
      WHERE status = 'available' ${unitId ? 'AND id = $2' : ''} AND location IS NOT NULL ORDER BY location <-> $1::geography LIMIT 1 FOR UPDATE SKIP LOCKED`,
      unitId ? [pointWkt(at), unitId] : [pointWkt(at)]);
    if (!u) return null;
    await c.query(`UPDATE response_units SET status = 'dispatched', updated_at = now() WHERE id = $1`, [u.id]);
    const d = await one(c, `INSERT INTO dispatches (incident_id, unit_id, distance_m, dispatched_by) VALUES ($1,$2,$3,$4) RETURNING id`, [incidentId, u.id, Math.round(u.d), by?.id ?? null]);
    await c.query(`UPDATE incidents SET status = 'dispatched' WHERE id = $1 AND status IN ('open','acknowledged')`, [incidentId]);
    await c.query(`INSERT INTO incident_events (incident_id, type, actor_id, data) VALUES ($1,'unit_dispatched',$2,$3)`, [incidentId, by?.id ?? null, { unit: u.callsign, distanceM: Math.round(u.d) }]);
    return { dispatchId: d!.id, unit: u.callsign, distanceM: Math.round(u.d), etaMin: Math.max(2, Math.round(u.d / 1000 / 0.6)) };
  });
  // After the commit, so a failed push can never undo a dispatch.
  if (sent) await ctx.publish(ch.controlRoom, { type: 'dispatch', incidentId, unit: sent.unit, distanceM: sent.distanceM }).catch((e) => ctx.log.error(e, 'control room push failed'));
  return sent;
}

export async function openIncidents(ctx: Ctx) {
  return many(ctx.db, `SELECT i.id, i.ref, i.kind, i.severity, i.status, i.silent, i.trip_id, i.reporter_role, i.created_at,
      ST_Y(i.location::geometry) AS lat, ST_X(i.location::geometry) AS lng, u.full_name AS reporter, u.phone AS reporter_phone, t.ref AS trip_ref,
      (SELECT json_agg(json_build_object('unit', r.callsign, 'status', d.status, 'at', d.dispatched_at)) FROM dispatches d JOIN response_units r ON r.id = d.unit_id WHERE d.incident_id = i.id) AS units
    FROM incidents i LEFT JOIN users u ON u.id = i.reporter_id LEFT JOIN trips t ON t.id = i.trip_id
    WHERE i.status NOT IN ('resolved','false_alarm') ORDER BY i.severity DESC, i.created_at`);
}

export async function updateIncident(ctx: Ctx, user: AuthUser, id: string, action: 'acknowledge' | 'resolve' | 'false_alarm', note?: string) {
  return tx(ctx.db, async (c) => {
    const i = await one(c, 'SELECT * FROM incidents WHERE id = $1 FOR UPDATE', [id]);
    if (!i) throw notFound('Incident');
    if (action === 'acknowledge') {
      if (i.status === 'open') await c.query(`UPDATE incidents SET status = 'acknowledged', acknowledged_by = $2, acknowledged_at = now() WHERE id = $1`, [id, user.id]);
    } else {
      if (!note) throw badRequest('note_required', 'Write what happened before closing an incident');
      await c.query(`UPDATE incidents SET status = $2, resolved_by = $3, resolved_at = now(), resolution = $4 WHERE id = $1`, [id, action === 'resolve' ? 'resolved' : 'false_alarm', user.id, note]);
      await c.query(`UPDATE response_units SET status = 'available' WHERE id IN (SELECT unit_id FROM dispatches WHERE incident_id = $1 AND status <> 'stood_down')`, [id]);
      await c.query(`UPDATE dispatches SET status = 'stood_down' WHERE incident_id = $1`, [id]);
    }
    await c.query('INSERT INTO incident_events (incident_id, type, actor_id, data) VALUES ($1,$2,$3,$4)', [id, action, user.id, { note }]);
    await audit(c, user, `incident.${action}`, 'incident', id, { note });
    await ctx.publish(ch.controlRoom, { type: 'incident_update', id, action });
    return one(c, 'SELECT id, ref, status, resolution FROM incidents WHERE id = $1', [id]);
  });
}

export async function nearestSafePlaces(ctx: Ctx, at: LatLng, limit = 5) {
  return many(ctx.db, `SELECT id, name, kind, open_24h, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng,
      round(ST_Distance(location, $1::geography)) AS distance_m FROM safe_places ORDER BY location <-> $1::geography LIMIT $2`, [pointWkt(at), limit]);
}

export async function updateUnit(ctx: Ctx, callsign: string, u: { location?: LatLng; status?: 'available' | 'offline' }) {
  const r = await one(ctx.db, `UPDATE response_units SET location = coalesce($2::geography, location), status = coalesce($3, status), updated_at = now()
    WHERE callsign = $1 RETURNING id, callsign, status`, [callsign, u.location ? pointWkt(u.location) : null, u.status ?? null]);
  if (!r) throw notFound('Response unit');
  await ctx.publish(ch.controlRoom, { type: 'unit', callsign, status: r.status, ...(u.location ?? {}) });
  return r;
}
