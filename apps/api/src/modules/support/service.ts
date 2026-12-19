/**
 * Help desk and lost items (prototype: "How can we help?" for riders and drivers, staff inbox in admin).
 *  - A ticket is a conversation between a rider or driver and FUO staff (role 'support' or 'admin').
 *  - "Lost an item" (rider) and "Rider left an item" (driver) also open a lost-item case that tells
 *    the other person, and lets them speak through a masked call. Return: free at a FUO Help Point,
 *    or delivered for R40 paid by the rider, 100% to the driver.
 *  - "Report a safety issue" also opens a control-room incident.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { ch } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { notify } from '../../lib/notify.js';
import { getSetting } from '../../lib/settings.js';
import { audit } from '../../lib/audit.js';
import { raiseIncident } from '../safety/service.js';
import { chargeRiderForDriver } from '../payments/service.js';
import { rands } from '../../lib/money.js';
import { requireUpload } from '../uploads/service.js';

export const RIDER_CATEGORIES = ['lost', 'fare', 'safety', 'driver', 'acct', 'privacy', 'other'] as const;
export const DRIVER_CATEGORIES = ['found', 'dispute', 'damage', 'safety', 'rider', 'payout', 'acct', 'other'] as const;
const LABEL: Record<string, string> = {
  lost: 'Lost an item', found: 'Rider left an item', fare: 'Fare or payment', dispute: 'Fare dispute', safety: 'Safety issue',
  driver: 'Driver behaviour', rider: 'Rider behaviour', damage: 'Rider damaged my car', acct: 'Account and login', payout: 'Payouts',
  privacy: 'My personal information (POPIA request)', other: 'Something else',
};
const PRIORITY: Record<string, number> = { safety: 1, fare: 2, dispute: 2, payout: 2, damage: 2, lost: 2, found: 2 };
const isStaff = (u: AuthUser) => u.roles.includes('support') || u.roles.includes('admin');
const first = (n: string) => (n || '').split(' ')[0] || 'your driver';

export interface NewTicket { asRole: 'rider' | 'driver'; category: string; tripId?: string | null; message: string; item?: string; attachmentKey?: string }

export async function createTicket(ctx: Ctx, user: AuthUser, r: NewTicket) {
  const allowed: readonly string[] = r.asRole === 'driver' ? DRIVER_CATEGORIES : RIDER_CATEGORIES;
  if (!allowed.includes(r.category)) throw badRequest('category', 'Choose one of the listed topics');
  if (r.asRole === 'driver' && !user.roles.includes('driver')) throw forbidden();
  const trip = r.tripId ? await one(ctx.db, 'SELECT * FROM trips WHERE id = $1', [r.tripId]) : null;
  if (r.tripId && !trip) throw notFound('Trip');
  if (trip && (r.asRole === 'rider' ? trip.rider_id : trip.driver_id) !== user.id) throw forbidden('That is not one of your trips');
  const lost = r.category === 'lost' || r.category === 'found';
  if (lost) {
    if (!trip || trip.status !== 'completed' || !trip.driver_id) throw badRequest('trip_required', 'Choose the trip the item was left on');
    if (!r.item?.trim()) throw badRequest('item_required', 'Say what was left behind');
  }
  if (r.attachmentKey) await requireUpload(ctx, r.attachmentKey, user.id, ['ticket_attachment', 'lost_item_photo']);

  const out = await tx(ctx.db, async (c) => {
    const subject = lost ? `${LABEL[r.category]}: ${r.item!.trim().slice(0, 80)}` : LABEL[r.category];
    const t = await one(c, `INSERT INTO support_tickets (user_id, as_role, category, trip_id, subject, priority) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [user.id, r.asRole, r.category, trip?.id ?? null, subject, PRIORITY[r.category] ?? 3]);
    await c.query('INSERT INTO ticket_messages (ticket_id, author_id, body, attachment_key) VALUES ($1,$2,$3,$4)', [t.id, user.id, r.message, r.attachmentKey ?? null]);
    let lostItem = null, message = 'A FUO agent will reply in the app in about 4 minutes.';
    // One lost-item case per trip at a time, and a case FUO staff closed is not reopened by asking again:
    // a repeat goes to staff as a plain ticket, without telling the other person again.
    if (lost) await c.query('SELECT pg_advisory_xact_lock(727102, hashtext($1))', [trip.id]);
    const existing = lost ? await one(c, `SELECT id FROM lost_items WHERE trip_id = $1 AND status NOT IN ('returned','not_found') LIMIT 1`, [trip.id]) : null;
    if (existing) message = 'There is already a lost-item case for this trip. A FUO agent will look at it and reply in the app.';
    else if (lost) {
      const other = r.category === 'lost' ? trip.driver_id : trip.rider_id;
      const otherName = (await one(c, 'SELECT full_name FROM users WHERE id = $1', [other]))!.full_name;
      lostItem = await one(c, `INSERT INTO lost_items (ticket_id, trip_id, rider_id, driver_id, description, reported_by, status)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [t.id, trip.id, trip.rider_id, trip.driver_id, r.item!.trim(), r.asRole, r.category === 'found' ? 'found' : 'reported']);
      const fee = await getSetting<number>(c, 'lost_item_delivery_fee_cents', 4000);
      if (r.category === 'lost') {
        await notify(c, trip.driver_id, { template: 'lost_item_driver', title: 'A rider left something in your car',
          body: `Your rider from trip ${trip.ref} lost: ${r.item!.trim()}. Please check your car and answer in the FUO app.`, data: { lostItemId: lostItem!.id }, sms: 'always' });
        message = `We've told ${first(otherName)} about your ${r.item!.trim()}. If ${first(otherName)} has it, collect it at a FUO Help Point or have it delivered for ${rands(fee)}. You can call ${first(otherName)} through a masked number.`;
      } else {
        await notify(c, trip.rider_id, { template: 'lost_item_rider', title: 'Your driver found something',
          body: `Your driver found an item after trip ${trip.ref}: ${r.item!.trim()}. Open the FUO app to collect it or have it delivered for ${rands(fee)}.`, data: { lostItemId: lostItem!.id }, sms: 'always' });
        message = `We told the rider. Keep the item safe; we pay you ${rands(fee)} if you deliver it.`;
      }
    }
    await audit(c, user, `support.ticket.${r.category}`, 'support_ticket', t.id, { tripId: trip?.id });
    return { ticket: t, lostItem, message };
  });
  if (r.category === 'safety') {
    await raiseIncident(ctx, user, { kind: 'unsafe', tripId: trip?.id ?? null, clientRef: `ticket:${out.ticket.id}`, description: r.message.slice(0, 500) });
  }
  await ctx.publish('support', { type: 'ticket', id: out.ticket.id, ref: out.ticket.ref, category: r.category, priority: out.ticket.priority });
  return { ticketId: out.ticket.id, ref: out.ticket.ref, lostItemId: out.lostItem?.id ?? null, message: out.message };
}

async function loadTicket(ctx: Ctx, user: AuthUser, id: string) {
  const t = await one(ctx.db, 'SELECT * FROM support_tickets WHERE id = $1', [id]);
  if (!t) throw notFound('Ticket');
  if (t.user_id !== user.id && !isStaff(user)) throw forbidden();
  return t;
}

export async function getTicket(ctx: Ctx, user: AuthUser, id: string) {
  const t = await loadTicket(ctx, user, id);
  const messages = await many(ctx.db, `SELECT m.id, m.author_id, m.from_staff, m.body, m.attachment_key, m.created_at, CASE WHEN m.from_staff THEN 'FUO Support' ELSE u.full_name END AS author
    FROM ticket_messages m JOIN users u ON u.id = m.author_id WHERE m.ticket_id = $1 ORDER BY m.id`, [id]);
  const lost = await one(ctx.db, 'SELECT * FROM lost_items WHERE ticket_id = $1', [id]);
  return { ...t, messages, lostItem: lost };
}

export const myTickets = (ctx: Ctx, user: AuthUser) =>
  many(ctx.db, `SELECT id, ref, category, subject, status, trip_id, created_at, updated_at FROM support_tickets WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`, [user.id]);

export async function reply(ctx: Ctx, user: AuthUser, id: string, body: string, attachmentKey?: string) {
  const t = await loadTicket(ctx, user, id);
  if (t.status === 'closed') throw conflict('ticket_closed', 'This conversation is closed. Open a new one.');
  if (attachmentKey) await requireUpload(ctx, attachmentKey, user.id, ['ticket_attachment', 'lost_item_photo']);
  const staff = t.user_id !== user.id;
  await tx(ctx.db, async (c) => {
    await c.query('INSERT INTO ticket_messages (ticket_id, author_id, from_staff, body, attachment_key) VALUES ($1,$2,$3,$4,$5)', [id, user.id, staff, body, attachmentKey ?? null]);
    if (staff) {
      await c.query(`UPDATE support_tickets SET status = 'waiting_on_user', first_reply_at = coalesce(first_reply_at, now()), assigned_to = coalesce(assigned_to, $2) WHERE id = $1`, [id, user.id]);
      await notify(c, t.user_id, { template: 'ticket_reply', title: 'FUO Support replied', body: body.slice(0, 140), data: { ticketId: id } });
    } else {
      await c.query(`UPDATE support_tickets SET status = 'open' WHERE id = $1`, [id]);
    }
  });
  if (!staff) await ctx.publish('support', { type: 'ticket_reply', id });
  else await ctx.publish(ch.user(t.user_id), { type: 'ticket_reply', ticketId: id });
  return getTicket(ctx, user, id);
}

export async function setStatus(ctx: Ctx, staff: AuthUser, id: string, status: 'open' | 'resolved' | 'closed', assignTo?: string | null) {
  const t = await loadTicket(ctx, staff, id);
  await tx(ctx.db, async (c) => {
    await c.query(`UPDATE support_tickets SET status = $2, resolved_at = CASE WHEN $2 IN ('resolved','closed') THEN coalesce(resolved_at, now()) END,
      assigned_to = coalesce($3, assigned_to) WHERE id = $1`, [id, status, assignTo ?? null]);
    // Closing the ticket also closes its lost-item case, which ends the chat and masked calls it had reopened.
    if (status === 'closed') await c.query(`UPDATE lost_items SET status = 'closed' WHERE ticket_id = $1 AND status NOT IN ('returned','not_found','closed')`, [id]);
    await audit(c, staff, 'support.ticket.status', 'support_ticket', id, { from: t.status, to: status });
  });
  return getTicket(ctx, staff, id);
}

export const queue = (ctx: Ctx, status: string[]) =>
  many(ctx.db, `SELECT t.id, t.ref, t.category, t.subject, t.status, t.priority, t.as_role, t.created_at, t.updated_at, t.first_reply_at, u.full_name AS who,
      (SELECT body FROM ticket_messages m WHERE m.ticket_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_message
    FROM support_tickets t JOIN users u ON u.id = t.user_id WHERE t.status = ANY($1) ORDER BY t.priority, t.created_at LIMIT 200`, [status]);

// ---------- Lost items ----------
async function loadLost(ctx: Ctx, id: string) {
  const l = await one(ctx.db, 'SELECT l.*, t.ref AS trip_ref FROM lost_items l JOIN trips t ON t.id = l.trip_id WHERE l.id = $1', [id]);
  if (!l) throw notFound('Lost item');
  return l;
}

/** Driver answers a rider's report: found it or not. */
export async function driverAnswer(ctx: Ctx, user: AuthUser, id: string, found: boolean) {
  const l = await loadLost(ctx, id);
  if (l.driver_id !== user.id) throw forbidden();
  if (l.status !== 'reported') throw conflict('already_answered', 'You already answered');
  await tx(ctx.db, async (c) => {
    await c.query('UPDATE lost_items SET status = $2 WHERE id = $1', [id, found ? 'found' : 'not_found']);
    await c.query('INSERT INTO ticket_messages (ticket_id, author_id, body) VALUES ($1,$2,$3)', [l.ticket_id, user.id, found ? 'Driver: I have the item.' : 'Driver: I could not find the item in my car.']);
    await notify(c, l.rider_id, { template: found ? 'lost_found' : 'lost_not_found', title: found ? 'Your driver has your item' : 'Your driver could not find the item',
      body: found ? `Good news: your ${l.description} is safe. Choose a FUO Help Point or delivery in the app.` : `Your driver could not find your ${l.description}. FUO Support will keep helping you.`,
      data: { lostItemId: id }, sms: 'always' });
  });
  return loadLost(ctx, id);
}

/** Rider chooses how to get the item back. Delivery is charged to the rider and paid 100% to the driver. */
export async function arrangeReturn(ctx: Ctx, user: AuthUser, id: string, method: 'help_point' | 'delivery') {
  const l = await loadLost(ctx, id);
  if (l.rider_id !== user.id) throw forbidden();
  if (l.status !== 'found') throw badRequest('not_found_yet', 'The driver has not confirmed they have the item');
  const fee = method === 'delivery' ? await getSetting<number>(ctx.db, 'lost_item_delivery_fee_cents', 4000) : 0;
  if (fee) await chargeRiderForDriver(ctx, l.rider_id, l.driver_id, fee, `lost:${id}`, `${l.trip_ref}-lost`, 'lost_item_delivery');
  await tx(ctx.db, async (c) => {
    // A double tap pays once (above) and tells the driver once: only the first request moves the item on.
    const r = await c.query(`UPDATE lost_items SET status = 'return_arranged', return_method = $2, delivery_fee_cents = $3 WHERE id = $1 AND status = 'found'`, [id, method, fee]);
    if (!r.rowCount) return;
    await notify(c, l.driver_id, { template: 'lost_return', title: method === 'delivery' ? 'Please deliver the item' : 'Please drop the item at a FUO Help Point',
      body: method === 'delivery' ? `The rider paid ${rands(fee)} for delivery of the ${l.description}. You get all of it.` : `Drop the ${l.description} at your nearest FUO Help Point.`,
      data: { lostItemId: id }, sms: 'always' });
  });
  return loadLost(ctx, id);
}

/** Driver or staff confirms the item is back with the rider. */
export async function markReturned(ctx: Ctx, user: AuthUser, id: string) {
  const l = await loadLost(ctx, id);
  if (l.driver_id !== user.id && !isStaff(user)) throw forbidden();
  if (l.status !== 'return_arranged') throw badRequest('not_arranged', 'Arrange the return first');
  await tx(ctx.db, async (c) => {
    await c.query(`UPDATE lost_items SET status = 'returned' WHERE id = $1`, [id]);
    await c.query(`UPDATE support_tickets SET status = 'resolved', resolved_at = now() WHERE id = $1`, [l.ticket_id]);
    await notify(c, l.rider_id, { template: 'lost_returned', title: 'Item returned', body: `Your ${l.description} has been returned. Thanks for riding with FUO.` });
  });
  return loadLost(ctx, id);
}

export const lostItem = async (ctx: Ctx, user: AuthUser, id: string) => {
  const l = await loadLost(ctx, id);
  if (![l.rider_id, l.driver_id].includes(user.id) && !isStaff(user)) throw forbidden();
  return l;
};
