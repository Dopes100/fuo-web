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
import { one, many, tx } from '../../db/pool.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { pointWkt, LatLng } from '../../lib/geo.js';
import { audit } from '../../lib/audit.js';

export type IncidentKind = 'sos' | 'duress' | 'unsafe' | 'route_deviation' | 'unusual_stop' | 'crash' | 'harassment' | 'other';
const SEVERITY: Record<IncidentKind, number> = { sos: 5, duress: 5, crash: 5, unsafe: 3, harassment: 4, route_deviation: 3, unusual_stop: 3, other: 2 };
const AUTO_DISPATCH: IncidentKind[] = ['sos', 'duress', 'crash'];

export interface RaiseInput { kind: IncidentKind; tripId?: string | null; location?: LatLng | null; accuracyM?: number; silent?: boolean; clientRef: string; description?: string }

export async function raiseIncident(ctx: Ctx, user: AuthUser, i: RaiseInput) {
  const rec = await tx(ctx.db, async (c) => {
    const dup = await one(c, `SELECT i.* FROM sos_alerts a JOIN incidents i ON i.id = a.incident_id WHERE a.user_id = $1 AND a.client_ref = $2`, [user.id, i.clientRef]);
    if (dup) return { incident: dup, duplicate: true };
    let trip = null;
    if (i.tripId) {
      trip = await one(c, 'SELECT id, ref, rider_id, driver_id FROM trips WHERE id = $1', [i.tripId]);
      if (!trip || ![trip.rider_id, trip.driver_id].includes(user.id)) trip = null;   // never block an SOS on a bad trip id
    }
    // If the phone sent no GPS, use the last known driver position on the trip.
    let loc = i.location ?? null;
    if (!loc && trip?.driver_id) {
      const p = await one(c, 'SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng FROM driver_presence WHERE driver_id = $1', [trip.driver_id]);
      if (p?.lat) loc = { lat: p.lat, lng: p.lng };
    }
    const role = trip ? (trip.driver_id === user.id ? 'driver' : 'rider') : user.roles.includes('driver') ? 'driver' : 'rider';
    const inc = await one(c, `INSERT INTO incidents (trip_id, reporter_id, reporter_role, kind, severity, silent, location, description)
      VALUES ($1,$2,$3,$4,$5,$6,$7::geography,$8) RETURNING *`,
      [trip?.id ?? null, user.id, role, i.kind, SEVERITY[i.kind], !!i.silent, loc ? pointWkt(loc) : null, i.description ?? null]);
    await c.query('INSERT INTO sos_alerts (incident_id, user_id, trip_id, location, accuracy_m, client_ref) VALUES ($1,$2,$3,$4::geography,$5,$6)',
      [inc.id, user.id, trip?.id ?? null, loc ? pointWkt(loc) : null, i.accuracyM ?? null, i.clientRef]);
    await c.query(`INSERT INTO incident_events (incident_id, type, actor_id, data) VALUES ($1,'raised',$2,$3)`, [inc.id, user.id, { kind: i.kind, silent: !!i.silent }]);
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
    return { incident: inc, duplicate: false };
  });

  const inc = rec.incident;
  let unit = null;
  if (!rec.duplicate) {
    await ctx.publish(ch.controlRoom, { type: 'incident', id: inc.id, ref: inc.ref, kind: inc.kind, severity: inc.severity, silent: inc.silent, tripId: inc.trip_id, at: inc.created_at });
    if (AUTO_DISPATCH.includes(i.kind) && i.location) {
      unit = await dispatchNearestUnit(ctx, inc.id, i.location, null).catch((e) => { ctx.log.error(e, 'auto-dispatch failed'); return null; });
    }
  }
  // Silent (duress) incidents return nothing that would show on the phone screen.
  if (inc.silent) return { ok: true };
  return { incidentId: inc.id, ref: inc.ref, status: unit ? 'dispatched' : inc.status, unit, duplicate: rec.duplicate, message: 'FUO control room has your alert and location.' };
}

export async function dispatchNearestUnit(ctx: Ctx, incidentId: string, at: LatLng, by: AuthUser | null, unitId?: string) {
  return tx(ctx.db, async (c) => {
    const u = await one(c, `SELECT id, callsign, ST_Distance(location, $1::geography) AS d FROM response_units
      WHERE status = 'available' ${unitId ? 'AND id = $2' : ''} AND location IS NOT NULL ORDER BY location <-> $1::geography LIMIT 1 FOR UPDATE SKIP LOCKED`,
      unitId ? [pointWkt(at), unitId] : [pointWkt(at)]);
    if (!u) return null;
    await c.query(`UPDATE response_units SET status = 'dispatched', updated_at = now() WHERE id = $1`, [u.id]);
    const d = await one(c, `INSERT INTO dispatches (incident_id, unit_id, distance_m, dispatched_by) VALUES ($1,$2,$3,$4) RETURNING id`, [incidentId, u.id, Math.round(u.d), by?.id ?? null]);
    await c.query(`UPDATE incidents SET status = 'dispatched' WHERE id = $1 AND status IN ('open','acknowledged')`, [incidentId]);
    await c.query(`INSERT INTO incident_events (incident_id, type, actor_id, data) VALUES ($1,'unit_dispatched',$2,$3)`, [incidentId, by?.id ?? null, { unit: u.callsign, distanceM: Math.round(u.d) }]);
    await ctx.publish(ch.controlRoom, { type: 'dispatch', incidentId, unit: u.callsign, distanceM: Math.round(u.d) });
    return { dispatchId: d!.id, unit: u.callsign, distanceM: Math.round(u.d), etaMin: Math.max(2, Math.round(u.d / 1000 / 0.6)) };
  });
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
