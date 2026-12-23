/**
 * Background jobs, run every minute by src/index.ts. A Postgres advisory lock makes sure only one
 * API instance runs them at a time. Each job is safe to run again if it is interrupted.
 */
import { paymentJobs } from './modules/payments/holds.js';
import { rewardJobs } from './modules/rewards/service.js';
import type { Ctx } from './context.js';
import { many } from './db/pool.js';
import { getSetting } from './lib/settings.js';
import { notify } from './lib/notify.js';
import { expireSplits } from './modules/payments/splits.js';
import { getawayTick } from './modules/getaway/service.js';
import { watchParcels } from './modules/trips/parcelguard.js';
import { lateWatch } from './modules/trips/reliability.js';
import { demandTick } from './modules/pricing/engine.js';
import { dropSilent } from './modules/location/service.js';

const LOCK = 727_001;
/** Online drivers with no GPS fix and no sign of life from the app for this long leave the search set (phone off, app closed). */
const SILENT_DRIVER_S = 600;

export async function backgroundTick(ctx: Ctx) {
  const c = await ctx.db.connect();
  try {
    const got = (await c.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK])).rows[0].ok;
    if (!got) return { skipped: true };
    try {
      // Demand levels first: they are recalculated every 60 s and must not wait behind slower jobs.
      const pricing = await demandTick(ctx).catch((e) => { ctx.log.error(e, 'demand job failed'); return { error: true }; });
      return { pricing, flights: await refreshFlights(ctx), splits: await expireSplits(ctx), getaway: await getawayTick(ctx), parcels: await watchParcels(ctx), lateDrivers: await lateWatch(ctx), silentDrivers: await dropSilent(ctx, SILENT_DRIVER_S), retention: await applyRetention(ctx), payments: await paymentJobs(ctx), rewards: await rewardJobs(ctx) };
    } finally {
      await c.query('SELECT pg_advisory_unlock($1)', [LOCK]);
    }
  } finally {
    c.release();
  }
}

/** Airport pickups: follow the flight and move the pickup when it lands early or late. */
export async function refreshFlights(ctx: Ctx) {
  const trips = await many(ctx.db, `SELECT id, rider_id, flight, scheduled_for FROM trips WHERE status = 'scheduled' AND flight IS NOT NULL
    AND scheduled_for < $1::timestamptz + interval '12 hours'
    AND coalesce((flight->>'checkedAt')::timestamptz, 'epoch') < $1::timestamptz - interval '10 minutes' LIMIT 50`, [ctx.now()]);
  let moved = 0;
  for (const t of trips) {
    const f = await ctx.flights.status(t.flight.number, t.flight.date).catch(() => null);
    const flight = { ...t.flight, checkedAt: ctx.now().toISOString(), ...(f ? { status: f.status, estimatedArrival: f.estimatedArrival, terminal: f.terminal } : {}) };
    let pickup = new Date(t.scheduled_for);
    if (f?.estimatedArrival) {
      const want = new Date(Date.parse(f.estimatedArrival) + 20 * 60000);
      // Only move it if it changes by 5 minutes or more, and never to less than 10 minutes from now.
      if (Math.abs(want.getTime() - pickup.getTime()) >= 5 * 60000 && want.getTime() > ctx.now().getTime() + 10 * 60000) {
        pickup = want; moved++;
        await notify(ctx.db, t.rider_id, { template: 'flight_moved', title: 'Pickup time updated',
          body: `Flight ${f.number} is ${f.status.toLowerCase()}. Your driver will meet you at ${pickup.toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit', timeZone: ctx.cfg.TIMEZONE })}.` });
      }
    }
    await ctx.db.query('UPDATE trips SET flight = $2, scheduled_for = $3 WHERE id = $1', [t.id, flight, pickup]);
  }
  return { checked: trips.length, moved };
}

/**
 * POPIA retention (periods in platform_settings.retention_days; agree them with FUO's information officer).
 * Recordings and trails linked to an incident are kept longer, for investigations.
 */
export async function applyRetention(ctx: Ctx) {
  const d = await getSetting<any>(ctx.db, 'retention_days', {});
  const days = (k: string, def: number) => Number(d[k] ?? def);
  const now = ctx.now();
  const run = async (sql: string, params: unknown[]) => (await ctx.db.query(sql, params)).rowCount ?? 0;

  // Recordings on trips that later got an incident: keep for the longer period.
  await run(`UPDATE recordings r SET incident_id = i.id, retention_until = greatest(r.retention_until, r.created_at + $1 * interval '1 day')
    FROM incidents i WHERE i.trip_id = r.trip_id AND r.incident_id IS NULL`, [days('recordingsWithIncident', 365)]);
  const expired = await many(ctx.db, `SELECT r.id, r.storage_key FROM recordings r LEFT JOIN incidents i ON i.id = r.incident_id
    WHERE r.retention_until < $1 AND (i.id IS NULL OR i.status IN ('resolved','false_alarm')) LIMIT 200`, [now]);
  for (const r of expired) {
    await ctx.storage.remove(r.storage_key).catch(() => {});
    await ctx.db.query('DELETE FROM recordings WHERE id = $1', [r.id]);
    await ctx.db.query(`UPDATE uploads SET status = 'deleted' WHERE key = $1`, [r.storage_key]);
  }
  const gps = await run(`DELETE FROM trip_routes tr USING trips t WHERE tr.trip_id = t.id AND tr.recorded_at < $1::timestamptz - $2 * interval '1 day'
    AND NOT EXISTS (SELECT 1 FROM incidents i WHERE i.trip_id = t.id)`, [now, days('gpsTrail', 90)]);
  const chat = await run(`DELETE FROM trip_messages m USING trips t WHERE m.trip_id = t.id AND m.sent_at < $1::timestamptz - $2 * interval '1 day'
    AND NOT EXISTS (SELECT 1 FROM incidents i WHERE i.trip_id = t.id)`, [now, days('chat', 30)]);
  const otp = await run(`DELETE FROM otp_challenges WHERE created_at < $1::timestamptz - $2 * interval '1 day'`, [now, days('otp', 1)]);
  const signupEmails = await run(`DELETE FROM email_outbox WHERE user_id IS NULL AND created_at < $1::timestamptz - $2 * interval '1 day'`, [now, days('signupEmail', 30)]);   // to people who pre-registered on the website
  const sessions = await run(`DELETE FROM sessions WHERE expires_at < $1::timestamptz - interval '30 days'`, [now]);
  const uploads = await run(`UPDATE uploads SET status = 'deleted' WHERE status = 'pending' AND created_at < $1::timestamptz - interval '1 day'`, [now]);
  return { recordings: expired.length, gpsPoints: gps, chatMessages: chat, otpCodes: otp, signupEmails, sessions, abandonedUploads: uploads };
}
