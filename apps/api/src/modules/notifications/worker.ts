/**
 * Delivers the notifications outbox: SMS, push and WhatsApp. SOS messages (priority 1) go first.
 * Each message is tried up to 5 times. A push token the phone no longer uses is removed.
 */
import type { Ctx } from '../../context.js';
import { many } from '../../db/pool.js';

async function deliverOne(ctx: Ctx, n: any): Promise<{ ok: boolean; ref?: string; error?: string; permanent?: boolean }> {
  if (n.channel === 'sms') return ctx.sms.send(n.recipient, n.body);
  if (n.channel === 'push') {
    const m = JSON.parse(n.body);
    const r = await ctx.push.send({ to: n.recipient, title: m.title, body: m.body, data: m.data });
    if (r.deviceGone) await ctx.db.query('UPDATE devices SET push_token = NULL WHERE push_token = $1', [n.recipient]);
    return { ...r, permanent: r.deviceGone };
  }
  if (n.channel === 'whatsapp') {
    if (!ctx.whatsapp) return { ok: false, error: 'whatsapp not configured', permanent: true };
    const m = JSON.parse(n.body);
    return ctx.whatsapp.sendTemplate(n.recipient, m.template, m.params);
  }
  return { ok: false, error: `${n.channel} is not supported`, permanent: true };
}

export async function deliverQueued(ctx: Ctx, limit = 50) {
  const rows = await many(ctx.db, `UPDATE notifications SET attempts = attempts + 1 WHERE id IN (
      SELECT id FROM notifications WHERE status = 'queued' AND attempts < 5 ORDER BY priority, created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
    RETURNING *`, [limit]);
  let sent = 0;
  for (const n of rows) {
    const r = await deliverOne(ctx, n).catch((e) => ({ ok: false, error: String(e), ref: undefined, permanent: false }));
    const status = r.ok ? 'sent' : (r as any).permanent || n.attempts >= 5 ? 'failed' : 'queued';
    await ctx.db.query(`UPDATE notifications SET status = $2, provider_ref = $3, last_error = $4, sent_at = CASE WHEN $2 = 'sent' THEN now() END WHERE id = $1`,
      [n.id, status, r.ref ?? null, r.error ?? null]);
    if (r.ok) sent++;
  }
  return { processed: rows.length, sent };
}
