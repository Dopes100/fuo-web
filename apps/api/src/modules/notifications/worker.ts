/**
 * Delivers the notifications outbox: SMS, push and WhatsApp. SOS messages (priority 1) go first.
 * Each message is tried up to 5 times. A push token the phone no longer uses is removed.
 */
import type { Ctx } from '../../context.js';
import { one, tx } from '../../db/pool.js';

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

/** A provider that has not answered after this long counts as a failed try (tried again later), so one hung call
 *  cannot hold up the messages behind it (SOS included). */
const SEND_TIMEOUT_MS = 15_000;

function capped<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('provider did not answer in time')), SEND_TIMEOUT_MS); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * Each message stays locked (FOR UPDATE) until its result is saved, so an overlapping run (the next tick on this
 * server, or another API copy) skips it instead of sending it again. One message per transaction, so a slow
 * provider holds one row, and a crash can repeat at most the message that was being sent.
 */
export async function deliverQueued(ctx: Ctx, limit = 50) {
  const tried: string[] = [];   // each message is tried at most once per run
  let sent = 0;
  while (tried.length < limit) {
    const r = await tx(ctx.db, async (c) => {
      const n = await one(c, `SELECT * FROM notifications WHERE status = 'queued' AND attempts < 5 AND NOT (id = ANY($1::uuid[]))
        ORDER BY priority, created_at LIMIT 1 FOR UPDATE SKIP LOCKED`, [tried]);
      if (!n) return null;
      tried.push(n.id);
      const attempts = n.attempts + 1;
      const r = await capped(deliverOne(ctx, n)).catch((e) => ({ ok: false, error: String(e), ref: undefined, permanent: false }));
      const status = r.ok ? 'sent' : (r as any).permanent || attempts >= 5 ? 'failed' : 'queued';
      await c.query(`UPDATE notifications SET status = $2, provider_ref = $3, last_error = $4, attempts = $5, sent_at = CASE WHEN $2 = 'sent' THEN now() END WHERE id = $1`,
        [n.id, status, r.ref ?? null, r.error ?? null, attempts]);
      return r;
    });
    if (!r) break;
    if (r.ok) sent++;
  }
  return { processed: tried.length, sent };
}
