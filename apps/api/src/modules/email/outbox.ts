/**
 * The email outbox. Every email FUO writes goes into email_outbox first and is sent from there within a few seconds
 * (src/index.ts looks every 3 s). With EMAIL_PROVIDER=outbox nothing is sent and the emails can be read in the table.
 */
import type { Ctx } from '../../context.js';
import { one, tx, type Q } from '../../db/pool.js';
import type { EmailResult } from '../../providers/email.js';

/** Seconds to wait after each failed try. The fifth try, about 20 minutes after the first, is the last. */
const RETRY_AFTER_S = [10, 60, 300, 900];
const SEND_TIMEOUT_MS = 15_000;

export interface NewEmail {
  /** null: somebody without an account (a pre-registration on the website). */
  userId: string | null; to: string; subject: string; html: string;
  text?: string;
  /** How long the email is worth sending, for example the life of the code or link in it. Default: one day. */
  validForS?: number;
}

export async function queueEmail(q: Q, m: NewEmail): Promise<string> {
  const r = await one<{ id: string }>(q, `INSERT INTO email_outbox (user_id, to_email, subject, html, text_body, send_before)
    VALUES ($1,$2,$3,$4,$5, now() + $6 * interval '1 second') RETURNING id`, [m.userId, m.to, m.subject, m.html, m.text ?? null, m.validForS ?? 86_400]);
  return r!.id;
}

function capped<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('The email service did not answer in time')), SEND_TIMEOUT_MS); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * Sends the emails that are waiting and returns how many went out. Each one stays locked until its result is saved, so an
 * overlapping run or a second server skips it instead of sending it twice. A temporary failure is tried again later.
 */
export async function sendEmails(ctx: Ctx, limit = 20): Promise<number> {
  const sender = ctx.email;
  if (!sender) return 0;
  await ctx.db.query(`UPDATE email_outbox SET status = 'failed', error = concat_ws('; ', error, 'Too late to send') WHERE status = 'queued' AND send_before < now()`);
  let sent = 0;
  for (let tried = 0; tried < limit; tried++) {
    const r = await tx(ctx.db, async (c) => {
      const m = await one(c, `SELECT id, to_email, subject, html, text_body, attempts FROM email_outbox
        WHERE status = 'queued' AND (retry_at IS NULL OR retry_at <= now()) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
      if (!m) return null;
      const r: EmailResult = await capped(sender.send({ to: m.to_email, subject: m.subject, html: m.html, text: m.text_body }))
        .catch((e) => ({ ok: false, error: (e as Error).message }));
      const wait = RETRY_AFTER_S[m.attempts];
      const status = r.ok ? 'sent' : r.permanent || wait === undefined ? 'failed' : 'queued';
      await c.query(`UPDATE email_outbox SET status = $2, provider_ref = $3, error = $4, attempts = attempts + 1,
          retry_at = CASE WHEN $2 = 'queued' THEN now() + $5 * interval '1 second' END, sent_at = CASE WHEN $2 = 'sent' THEN now() END
        WHERE id = $1`, [m.id, status, r.ref ?? null, r.ok ? null : (r.error ?? 'Not sent').slice(0, 300), wait ?? 0]);
      return r;
    });
    if (!r) break;
    if (r.ok) sent++;
  }
  return sent;
}
