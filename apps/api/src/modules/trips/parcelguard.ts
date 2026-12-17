/**
 * Parcel security, so parcels are not stolen or swapped:
 *
 *  1. At pickup the driver photographs the parcel. The trip cannot start without the photo, and the driver must
 *     also enter the pickup PIN (the rider's PIN; when the rider is receiving, the sender gets it by SMS).
 *  2. The person who handed it over sees the photo (in the app, or on the tracking page) and confirms
 *     "Yes, that's my parcel" or "That's not my parcel" (the second alerts the control room).
 *  3. At drop-off the driver photographs the parcel again and must enter the DROP-OFF CODE, which only the receiver
 *     has (SMS/WhatsApp to the receiver, or in the app when the rider is the receiver). No code, no completed trip.
 *  4. Late-delivery watch (watchParcels, run every minute): once the delivery is past its due time the driver is
 *     asked "Are you still OK?". "Yes" gives 10 more minutes. No answer within 5 minutes, or 30 minutes past the
 *     original due time whatever the driver says, raises a parcel incident in the control room with the driver's
 *     last location; at 30 minutes the nearest response unit is sent to recover the parcel. When the driver does
 *     not answer, FUO also rings them automatically and reads the message out. The rider and the other person are
 *     told by SMS.
 */
import { randomInt } from 'node:crypto';
import type { Ctx, AuthUser } from '../../context.js';
import { ch } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, forbidden, notFound } from '../../lib/errors.js';
import { pointWkt } from '../../lib/geo.js';
import { notify, smsTo } from '../../lib/notify.js';
import { newPin } from './stateMachine.js';
import { dispatchNearestUnit } from '../safety/service.js';

export const ASK_AFTER_LATE_MIN = 0;     // ask as soon as it is past due
export const ANSWER_WITHIN_MIN = 5;      // no answer in 5 minutes → control room
export const STILL_OK_EXTENDS_MIN = 10;  // "Yes, I'm OK" moves the due time on by 10 minutes
export const RECOVER_AFTER_MIN = 30;     // 30 minutes past the original due time → response unit sent
export const MAX_CODE_TRIES = 5;

export const newDeliveryCode = () => newPin(randomInt);

export interface Watch { firstDue?: string; askedAt?: string; answeredAt?: string; note?: string; lateToldAt?: string; alertAt?: string; recoverAt?: string; incidentId?: string }

/** Due time when the parcel is collected: route time from the quote, plus 10 minutes. */
export async function startWatch(c: any, tripId: string, now: Date) {
  const r = await one(c, 'SELECT q.duration_s FROM trips t JOIN quotes q ON q.id = t.quote_id WHERE t.id = $1', [tripId]);
  const due = new Date(now.getTime() + ((r?.duration_s ?? 1800) + 600) * 1000);
  await c.query(`UPDATE trips SET due_at = $2, watch = $3 WHERE id = $1`, [tripId, due, { firstDue: due.toISOString() }]);
}

/** Who handed the parcel over confirms the pickup photo: the rider when sending, the sender (tracking link) when receiving. */
export async function confirmHandover(ctx: Ctx, tripId: string, ok: boolean, by: 'rider' | 'sender', note?: string) {
  const t = await one(ctx.db, 'SELECT id, ref, status, rider_id, driver_id, parcel, handover_checked FROM trips WHERE id = $1', [tripId]);
  if (!t) throw notFound('Trip');
  if (!t.parcel) throw badRequest('not_parcel', 'This is not a delivery');
  if ((t.parcel.role === 'sending') !== (by === 'rider')) throw forbidden();
  if (!(await one(ctx.db, `SELECT 1 FROM trip_photos WHERE trip_id = $1 AND stage = 'before'`, [tripId]))) throw badRequest('no_photo', 'The driver has not taken the parcel photo yet');
  if (t.handover_checked) return { ok: t.handover_checked.ok, already: true };
  await ctx.db.query('UPDATE trips SET handover_checked = $2 WHERE id = $1', [tripId, { ok, by, at: ctx.now().toISOString(), note: note ?? null }]);
  await ctx.db.query(`INSERT INTO trip_events (trip_id, type, data) VALUES ($1,'parcel_checked',$2)`, [tripId, { ok, by }]);
  let incident = null;
  if (!ok) incident = await parcelIncident(ctx, t, 'parcel_dispute', 4, `The ${by} says the pickup photo is NOT their parcel${note ? `: ${note}` : ''}. Call the driver now.`);
  if (t.driver_id) await ctx.publish(ch.user(t.driver_id), { type: 'parcel_checked', tripId, ok });
  return { ok, incident: incident?.ref ?? null };
}

/** Driver: "Yes, I'm still OK" when FUO asks about a late delivery. */
export async function stillOk(ctx: Ctx, user: AuthUser, tripId: string, note?: string) {
  const t = await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  if (!t) throw notFound('Trip');
  if (t.driver_id !== user.id) throw forbidden();
  if (t.status !== 'in_progress' || !t.due_at) throw badRequest('not_watched', 'Nothing to confirm on this trip');
  const w: Watch = t.watch ?? {};
  const now = ctx.now();
  const cap = new Date(new Date(w.firstDue ?? t.due_at).getTime() + RECOVER_AFTER_MIN * 60000);
  const due = new Date(Math.min(now.getTime() + STILL_OK_EXTENDS_MIN * 60000, cap.getTime()));
  await ctx.db.query('UPDATE trips SET due_at = greatest(due_at, $2), watch = watch || $3 WHERE id = $1', [tripId, due, { answeredAt: now.toISOString(), note: note ?? null }]);
  await ctx.db.query(`INSERT INTO trip_events (trip_id, type, actor_id, data) VALUES ($1,'still_ok',$2,$3)`, [tripId, user.id, { note: note ?? null }]);
  await notify(ctx.db, t.rider_id, { template: 'parcel_late', title: 'Your parcel is running late', body: `The driver says all is fine${note ? `: ${note}` : ''}. FUO is watching the trip.`, data: { tripId } });
  return { dueAt: due.toISOString() };
}

async function parcelIncident(ctx: Ctx, t: any, kind: 'parcel_late' | 'parcel_dispute', severity: number, description: string) {
  const loc = t.driver_id ? await one(ctx.db, 'SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng FROM driver_presence WHERE driver_id = $1', [t.driver_id]) : null;
  const inc = await tx(ctx.db, async (c) => {
    const i = await one(c, `INSERT INTO incidents (trip_id, reporter_id, reporter_role, kind, severity, location, description)
      VALUES ($1, NULL, 'system', $2, $3, $4::geography, $5) RETURNING *`, [t.id, kind, severity, loc?.lat != null ? pointWkt(loc) : null, `${t.ref}: ${description}`]);
    await c.query(`INSERT INTO incident_events (incident_id, type, data) VALUES ($1,'raised',$2)`, [i.id, { kind, auto: true }]);
    return i;
  });
  await ctx.publish(ch.controlRoom, { type: 'incident', id: inc.id, ref: inc.ref, kind, severity, silent: false, tripId: t.id, at: inc.created_at });
  return { ...inc, loc: loc?.lat != null ? loc : null };
}

/** Tell the rider (push) and the other person (SMS) something about the parcel. */
async function tellBoth(ctx: Ctx, t: any, title: string, body: string) {
  await notify(ctx.db, t.rider_id, { template: 'parcel_watch', title, body, data: { tripId: t.id }, priority: 2 });
  if (t.parcel?.phone) await smsTo(ctx.db, t.parcel.phone, 'parcel_watch', `FUO: ${body} (${t.ref})`, 2);
}

/** Runs every minute (jobs.ts). Returns what it did, for tests and logs. */
export async function watchParcels(ctx: Ctx) {
  const now = ctx.now();
  const rows = await many(ctx.db, `SELECT * FROM trips WHERE status = 'in_progress' AND due_at IS NOT NULL AND parcel IS NOT NULL AND due_at < $1::timestamptz LIMIT 200`, [now]);
  const out = { asked: 0, alerted: 0, recovering: 0 };
  for (const t of rows) {
    const w: Watch = t.watch ?? {};
    const firstDue = new Date(w.firstDue ?? t.due_at);
    const pending = w.askedAt && (!w.answeredAt || w.answeredAt < w.askedAt);
    if (w.recoverAt) continue;   // the security team has it now
    const set = async (patch: Watch) => { Object.assign(w, patch); await ctx.db.query('UPDATE trips SET watch = watch || $2 WHERE id = $1', [t.id, patch]); };

    // 30 minutes past the original due time: send a response unit to the driver's last location.
    if (!w.recoverAt && now.getTime() >= firstDue.getTime() + RECOVER_AFTER_MIN * 60000) {
      const inc = await parcelIncident(ctx, t, 'parcel_late', 5, `Parcel is ${RECOVER_AFTER_MIN}+ minutes late. Track the driver and recover the parcel.`);
      const unit = inc.loc ? await dispatchNearestUnit(ctx, inc.id, inc.loc, null).catch(() => null) : null;
      await set({ recoverAt: now.toISOString(), incidentId: inc.id });
      await ctx.db.query(`INSERT INTO trip_events (trip_id, type, data) VALUES ($1,'parcel_recovery',$2)`, [t.id, { incident: inc.ref, unit: unit?.unit?.callsign ?? null }]);
      await tellBoth(ctx, t, 'FUO security is following your parcel', `The parcel is over ${RECOVER_AFTER_MIN} minutes late. FUO's security team is tracking the driver${unit ? ' and a response unit is on its way' : ''}.`);
      out.recovering++;
      continue;
    }
    // Asked, and no answer within 5 minutes: control room, and FUO rings the driver automatically.
    if (pending && !w.alertAt && now.getTime() >= new Date(w.askedAt!).getTime() + ANSWER_WITHIN_MIN * 60000) {
      const inc = await parcelIncident(ctx, t, 'parcel_late', 4, `Driver did not answer "Are you still OK?" within ${ANSWER_WITHIN_MIN} minutes. Call the driver and track the car.`);
      await set({ alertAt: now.toISOString(), incidentId: inc.id });
      const driver = await one(ctx.db, 'SELECT phone FROM users WHERE id = $1', [t.driver_id]);
      const call = driver?.phone
        ? await ctx.calls.say(driver.phone, `This is FUO. Parcel ${t.ref} is late and we could not reach you in the app. Please tap I am OK, or our control room will call you.`).catch((e) => { ctx.log.warn({ err: e, tripId: t.id }, 'automatic driver call failed'); return null; })
        : null;
      await ctx.db.query(`INSERT INTO trip_events (trip_id, type, data) VALUES ($1,'parcel_call',$2)`, [t.id, { status: call?.status ?? 'no_phone', ref: call?.ref ?? null }]);
      await tellBoth(ctx, t, 'FUO is checking on your parcel', "The driver hasn't answered us. FUO's control room is tracking the car and calling the driver.");
      out.alerted++;
      continue;
    }
    // Past due and not waiting on an answer: ask the driver.
    if (!pending) {
      await set({ askedAt: now.toISOString(), ...(w.lateToldAt ? {} : { lateToldAt: now.toISOString() }) });
      await ctx.publish(ch.user(t.driver_id), { type: 'still_ok', tripId: t.id, answerWithinMin: ANSWER_WITHIN_MIN });
      await notify(ctx.db, t.driver_id, { template: 'still_ok', title: 'Are you still OK?', body: `Parcel ${t.ref} is late. Tap "I'm OK" within ${ANSWER_WITHIN_MIN} minutes or FUO security will call you.`, data: { tripId: t.id }, priority: 1, sms: 'always' });
      if (!w.lateToldAt || w.lateToldAt === now.toISOString()) await tellBoth(ctx, t, 'Your parcel is running late', 'The parcel is running late. FUO has asked the driver to check in.');
      out.asked++;
    }
  }
  return out;
}

/** What the app shows. `who` is from getTrip. */
export async function parcelView(ctx: Ctx, t: any, who: string) {
  if (!t.parcel) return null;
  const photos = await many(ctx.db, `SELECT stage, upload_key, created_at FROM trip_photos WHERE trip_id = $1 ORDER BY created_at`, [t.id]);
  const pick = photos.find((p) => p.stage === 'before'), drop = photos.find((p) => p.stage === 'after');
  const w: Watch = t.watch ?? {};
  const rider = who === 'rider';
  return {
    pickupPhoto: pick ? { at: pick.created_at, url: await ctx.storage.signDownload(pick.upload_key) } : null,
    dropoffPhoto: drop ? { at: drop.created_at, url: rider ? await ctx.storage.signDownload(drop.upload_key) : null } : null,
    handover: t.handover_checked ?? null,
    // The receiver's code. Shown in the app only when the rider IS the receiver; otherwise it went to the receiver by SMS/WhatsApp.
    deliveryCode: rider && t.parcel.role === 'receiving' && !['completed', 'cancelled'].includes(t.status) ? t.delivery_code : undefined,
    codeLocked: (t.delivery_attempts ?? 0) >= MAX_CODE_TRIES,
    dueAt: t.due_at,
    late: !!t.due_at && t.status === 'in_progress' && new Date(t.due_at).getTime() < ctx.now().getTime(),
    stillOkAsked: !!w.askedAt && (!w.answeredAt || w.answeredAt < w.askedAt),
    security: w.recoverAt ? 'recovery' : w.alertAt ? 'control_room' : null,
  };
}
