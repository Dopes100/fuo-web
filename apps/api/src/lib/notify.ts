/**
 * Queue a notification in the outbox (sent by the notifications worker, retried on failure).
 * Push goes to every device the user signed in on; SMS is used when asked for, or when the user has no device.
 */
import type { Q } from '../db/pool.js';

export interface Note { title: string; body: string; template: string; data?: Record<string, unknown>; sms?: 'always' | 'fallback' | 'never'; priority?: number }

export async function notify(q: Q, userId: string, n: Note) {
  const devices = (await q.query(`SELECT push_token FROM devices WHERE user_id = $1 AND push_token IS NOT NULL`, [userId])).rows;
  const payload = JSON.stringify({ title: n.title, body: n.body, data: n.data ?? {} });
  for (const d of devices) {
    await q.query(`INSERT INTO notifications (user_id, channel, recipient, template, body, priority) VALUES ($1,'push',$2,$3,$4,$5)`,
      [userId, d.push_token, n.template, payload, n.priority ?? 5]);
  }
  const sms = n.sms ?? 'fallback';
  if (sms === 'always' || (sms === 'fallback' && devices.length === 0)) {
    await q.query(`INSERT INTO notifications (user_id, channel, recipient, template, body, priority)
      SELECT id, 'sms', phone, $2, $3, $4 FROM users WHERE id = $1 AND phone IS NOT NULL AND deleted_at IS NULL`,
      [userId, n.template, `FUO: ${n.body}`, n.priority ?? 5]);
  }
  return devices.length;
}

/** SMS to a phone number that may not have a FUO account (split-fare request, ride booked for someone else). */
export async function smsTo(q: Q, phone: string, template: string, body: string, priority = 5) {
  await q.query(`INSERT INTO notifications (channel, recipient, template, body, priority) VALUES ('sms',$1,$2,$3,$4)`, [phone, template, body, priority]);
}
