/**
 * Payment gateway webhooks: POST /v1/payments/webhooks/:provider
 *
 *  - The raw body is checked with the provider's signature scheme (HMAC / AES-GCM) BEFORE anything is read.
 *    Unsigned or wrongly signed calls get 401 and change nothing.
 *  - Each event is stored once in webhook_events (UNIQUE provider + event id): a resent event is answered
 *    200 "duplicate" and not applied twice.
 *  - Events only move money state forward and every change is idempotent (same keys as the API paths),
 *    so a webhook arriving before, after or instead of the synchronous gateway answer all end the same way.
 */
import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../../context.js';
import type { GatewayEvent } from '../../providers/payments.js';
import { one, many, tx } from '../../db/pool.js';
import { audit } from '../../lib/audit.js';
import { notify } from '../../lib/notify.js';
import { rands } from '../../lib/money.js';
import { post } from './ledger.js';
import { MSG, applyAuthResult, failTripForPayment, setStatus, settleTrip, retryFee } from './holds.js';
import { finishRefund, releaseRefundReserve } from './service.js';
import { onTripDisputed } from '../rewards/service.js';

export function webhookRoutes(app: FastifyInstance, ctx: Ctx) {
  app.register(async (inst) => {
    inst.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 512 * 1024 }, (_req, body, done) => done(null, body));
    inst.removeContentTypeParser('application/json');
    inst.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 512 * 1024 }, (_req, body, done) => done(null, body));
    inst.post('/v1/payments/webhooks/:provider', async (req, reply) => {
      const provider = (req.params as any).provider as string;
      if (provider !== ctx.gateway.name) return reply.code(404).send({ error: { code: 'not_found', message: 'Unknown payment provider' } });
      const raw = typeof req.body === 'string' ? req.body : '';
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v[0] : v]));
      let events: GatewayEvent[] | null = null;
      try { events = ctx.gateway.verifyWebhook(raw, headers); } catch { events = null; }
      if (!events) {
        ctx.log.warn({ provider, ip: req.ip }, 'payment webhook with a bad signature rejected');
        return reply.code(401).send({ error: { code: 'bad_signature', message: 'Signature check failed' } });
      }
      const results = [];
      for (const e of events) results.push(await handleEvent(ctx, provider, e));
      // Adyen expects this exact text; the others accept any 2xx.
      if (provider === 'adyen') return reply.code(200).type('text/plain').send('[accepted]');
      return reply.code(200).send({ received: results.length, results });
    });
  });
}

export async function handleEvent(ctx: Ctx, provider: string, e: GatewayEvent) {
  if (!e.id) return { id: '', result: 'ignored_no_id' };
  const ins = await one(ctx.db, `INSERT INTO webhook_events (provider, event_id, type, payload) VALUES ($1,$2,$3,$4) ON CONFLICT (provider, event_id) DO NOTHING RETURNING id`,
    [provider, e.id, e.kind, JSON.stringify(e.raw ?? {})]);
  if (!ins) return { id: e.id, result: 'duplicate' };
  let result = 'ignored';
  try {
    result = await apply(ctx, e);
  } catch (err) {
    result = `error: ${(err as Error).message}`.slice(0, 200);
    ctx.log.error({ err, event: e.id }, 'payment webhook handling failed');
    // Let the provider resend it: forget this delivery so the retry is not treated as a duplicate.
    await ctx.db.query('DELETE FROM webhook_events WHERE id = $1', [ins.id]);
    throw err;
  }
  await ctx.db.query('UPDATE webhook_events SET processed_at = now(), result = $2 WHERE id = $1', [ins.id, result]);
  return { id: e.id, result };
}

async function apply(ctx: Ctx, e: GatewayEvent): Promise<string> {
  const ref = e.gatewayRef;
  if (!ref) return 'ignored_no_ref';
  switch (e.kind) {
    case 'authorised':
    case 'authorisation_failed': {
      const h = await one(ctx.db, `SELECT * FROM payment_holds WHERE gateway_ref = $1 AND status IN ('awaiting_authorisation','requires_action')`, [ref]);
      if (!h) return 'no_open_hold';
      const out = await applyAuthResult(ctx, h.id, h.trip_id, { status: e.kind === 'authorised' ? 'authorised' : 'failed', gatewayRef: ref, failureReason: e.kind === 'authorised' ? undefined : 'declined' });
      if (h.trip_id && !h.split_id && out.state === 'authorised') await notify(ctx.db, h.user_id, { template: 'payment_authorised', title: 'Payment verified', body: MSG.authorised, sms: 'never' });
      if (h.trip_id && !h.split_id && out.state === 'failed') await failTripForPayment(ctx, h.trip_id, out.reason);
      return out.state;
    }
    case 'captured': {
      const h = await one(ctx.db, `SELECT * FROM payment_holds WHERE gateway_ref = $1`, [ref]);
      if (!h) return 'no_hold';
      if (h.status === 'capture_pending') {
        await ctx.db.query(`UPDATE payment_holds SET status = 'captured', captured_cents = coalesce($2, captured_cents), released_cents = amount_cents - coalesce($2, captured_cents), next_attempt_at = NULL, failure_reason = NULL WHERE id = $1`,
          [h.id, e.cents ?? null]);
        // A cancellation fee waiting for this capture is booked; a completed trip is settled.
        const fee = h.trip_id ? await one(ctx.db, `SELECT id FROM payment_intents WHERE hold_id = $1 AND purpose = 'cancellation_fee' AND status = 'pending'`, [h.id]) : null;
        if (fee) await retryFee(ctx, fee.id);
        else if (h.trip_id) await settleTrip(ctx, h.trip_id);
        return 'capture_confirmed';
      }
      return 'already_' + h.status;
    }
    case 'capture_failed': {
      const r = await ctx.db.query(`UPDATE payment_holds SET status = 'capture_pending', failure_reason = 'capture_failed', next_attempt_at = now() WHERE gateway_ref = $1 AND status IN ('capture_pending','captured') RETURNING trip_id`, [ref]);
      return r.rowCount ? 'capture_retry_queued' : 'no_hold';
    }
    case 'released': {
      const h = await one(ctx.db, `UPDATE payment_holds SET status = 'authorisation_released', released_cents = amount_cents - captured_cents WHERE gateway_ref = $1 AND status IN ('authorised','authorisation_failed','expired') RETURNING *`, [ref]);
      if (h?.trip_id) await ctx.db.query('INSERT INTO payment_events (trip_id, hold_id, status, cents, source, data) VALUES ($1,$2,$3,$4,$5,$6)', [h.trip_id, h.id, 'authorisation_released', h.amount_cents, 'gateway', {}]);
      return h ? 'released' : 'no_change';
    }
    case 'refunded':
    case 'refund_failed': {
      // Refund events name either the refund's own reference or the original payment's.
      const rf = await one(ctx.db, `SELECT rf.* FROM refunds rf JOIN payment_intents p ON p.id = rf.payment_intent_id
        WHERE rf.status = 'pending' AND (rf.gateway_ref = $1 OR p.gateway_ref = $1) AND ($2::bigint IS NULL OR rf.amount_cents = $2) ORDER BY rf.created_at LIMIT 1`, [ref, e.cents ?? null]);
      if (!rf) return 'no_pending_refund';
      if (e.kind === 'refunded') { await finishRefund(ctx, rf.id, null); return 'refund_confirmed'; }
      await tx(ctx.db, async (c) => {
        await c.query(`UPDATE refunds SET status = 'failed' WHERE id = $1`, [rf.id]);
        await releaseRefundReserve(c, rf.id);
        const pi = await one(c, 'SELECT * FROM payment_intents WHERE id = $1', [rf.payment_intent_id]);
        const done = Number((await one(c, `SELECT coalesce(sum(amount_cents),0) AS s FROM refunds WHERE payment_intent_id = $1 AND status = 'succeeded'`, [pi.id]))!.s);
        await c.query('UPDATE payment_intents SET status = $2 WHERE id = $1', [pi.id, done > 0 ? 'partially_refunded' : 'succeeded']);
        if (pi.trip_id) await setStatus(c, pi.trip_id, done > 0 ? 'partially_refunded' : 'payment_successful', 'gateway', { refundFailed: rf.id }, pi.hold_id, Number(rf.amount_cents));
        await audit(c, 'system', 'payment.refund_failed', 'refund', rf.id, {});
      });
      return 'refund_failed';
    }
    case 'dispute':
    case 'chargeback': {
      const pi = await one(ctx.db, `SELECT * FROM payment_intents WHERE gateway_ref = $1 AND status <> 'failed' ORDER BY created_at LIMIT 1`, [ref]);
      if (!pi) return 'no_payment';
      const cents = Math.min(Number(e.cents ?? pi.amount_cents) || Number(pi.amount_cents), Number(pi.amount_cents));
      await tx(ctx.db, async (c) => {
        const d = await one(c, `INSERT INTO payment_disputes (payment_intent_id, trip_id, kind, cents, gateway_ref) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (payment_intent_id, kind) DO NOTHING RETURNING id`, [pi.id, pi.trip_id, e.kind, cents, ref]);
        if (!d) return;
        await c.query('UPDATE payment_intents SET status = $2 WHERE id = $1', [pi.id, e.kind === 'chargeback' ? 'chargeback' : 'disputed']);
        if (pi.trip_id) await setStatus(c, pi.trip_id, e.kind === 'chargeback' ? 'chargeback' : 'disputed', 'gateway', { disputeId: d.id, cents }, pi.hold_id, cents);
        // Founding Riders: a disputed trip stops counting towards the reward (after unlock, the reward is paused for review).
        if (pi.trip_id) await onTripDisputed(c, pi.trip_id);
        // The bank took the money back: book it so the ledger matches the gateway statement.
        if (e.kind === 'chargeback') await post(c, { kind: 'chargeback', refType: 'payment_intent', refId: pi.id, idempotencyKey: `chargeback:${pi.id}`, memo: 'Chargeback by the cardholder’s bank',
          lines: [{ account: 'chargebacks', cents }, { account: 'gateway_clearing', cents: -cents }] });
        await c.query(`INSERT INTO payment_flags (user_id, trip_id, kind, detail) VALUES ($1,$2,$3,$4)`, [pi.user_id, pi.trip_id, e.kind, { cents, paymentIntentId: pi.id }]);
        await audit(c, 'system', `payment.${e.kind}`, 'payment_intent', pi.id, { cents });
        const staff = await many(c, `SELECT u.id FROM users u JOIN user_roles r ON r.user_id = u.id AND r.role = 'admin' WHERE u.deleted_at IS NULL LIMIT 20`);
        for (const s of staff) await notify(c, s.id, { template: 'admin.dispute', title: e.kind === 'chargeback' ? 'Chargeback received' : 'Payment disputed', body: `${rands(cents)} on a trip payment. Review it in Payments → Disputes.`, sms: 'never' });
      });
      return e.kind;
    }
    default:
      return 'ignored';
  }
}
