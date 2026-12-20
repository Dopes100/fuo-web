/**
 * Admin payments section: overview totals, transaction search and CSV export, daily / weekly / monthly reports,
 * reconciliation against the gateway's settlement statement, suspicious-activity flags and disputes.
 * Read access: admin and analyst. Changes: admin only, audited; disputes need a step-up code.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { requireStepUp } from '../../lib/stepup.js';
import { post } from './ledger.js';
import { setStatus } from './holds.js';
import { onDisputeWon } from '../rewards/service.js';

const n = (v: unknown) => Number(v ?? 0);
const range = (from?: string, to?: string) => [from ?? '1970-01-01', to ?? '2999-01-01'];

export async function overview(ctx: Ctx, from?: string, to?: string) {
  const [f, t] = range(from, to);
  const pi = await one(ctx.db, `SELECT
      coalesce(sum(amount_cents) FILTER (WHERE status IN ('succeeded','partially_refunded','refunded','refund_pending','disputed','chargeback')),0) AS collected,
      count(*) FILTER (WHERE status = 'failed') AS failed,
      coalesce(sum(gateway_fee_cents),0) AS fees
    FROM payment_intents WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz`, [f, t]);
  const rf = await one(ctx.db, `SELECT coalesce(sum(amount_cents) FILTER (WHERE status = 'succeeded'),0) AS refunded,
      coalesce(sum(amount_cents) FILTER (WHERE status = 'pending'),0) AS refund_pending FROM refunds WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz`, [f, t]);
  const holds = await one(ctx.db, `SELECT coalesce(sum(amount_cents) FILTER (WHERE status = 'authorised'),0) AS held,
      count(*) FILTER (WHERE status = 'authorised') AS held_n,
      coalesce(sum(captured_cents) FILTER (WHERE status = 'capture_pending'),0) AS capture_pending,
      count(*) FILTER (WHERE status = 'capture_pending') AS capture_pending_n,
      count(*) FILTER (WHERE status = 'authorisation_failed' AND created_at >= $1::timestamptz AND created_at < $2::timestamptz) AS auth_failed
    FROM payment_holds`, [f, t]);
  const led = await many(ctx.db, `SELECT split_part(a.code, ':', 1) AS acct, sum(e.amount_cents)::bigint AS cents FROM ledger_entries e
      JOIN ledger_accounts a ON a.id = e.account_id WHERE e.created_at >= $1::timestamptz AND e.created_at < $2::timestamptz GROUP BY 1`, [f, t]);
  const L = Object.fromEntries(led.map((r) => [r.acct, n(r.cents)]));
  const owedBal = await one(ctx.db, `SELECT coalesce(sum(cents),0) AS c, count(*) AS k FROM payment_balances WHERE status = 'open'`);
  const payouts = await one(ctx.db, `SELECT coalesce(sum(amount_cents) FILTER (WHERE status = 'paid' AND paid_at >= $1::timestamptz AND paid_at < $2::timestamptz),0) AS paid,
      coalesce(sum(amount_cents) FILTER (WHERE status IN ('pending','processing')),0) AS processing FROM payouts`, [f, t]);
  return {
    period: { from: from ?? null, to: to ?? null },
    collectedCents: n(pi!.collected), failedPayments: n(pi!.failed),
    refundedCents: n(rf!.refunded), refundPendingCents: n(rf!.refund_pending),
    activeHoldsCents: n(holds!.held), activeHolds: n(holds!.held_n),
    capturePendingCents: n(holds!.capture_pending), capturePending: n(holds!.capture_pending_n), authorisationFailures: n(holds!.auth_failed),
    commissionCents: -n(L.platform_revenue), driverEarningsCents: -n(L.driver_payable), gatewayFeesCents: n(L.gateway_fees),
    promotionsCents: n(L.promotions), chargebacksCents: n(L.chargebacks),
    outstandingBalancesCents: n(owedBal!.c), outstandingBalances: n(owedBal!.k),
    payoutsPaidCents: n(payouts!.paid), payoutsProcessingCents: n(payouts!.processing),
    openDisputes: n((await one(ctx.db, `SELECT count(*) AS k FROM payment_disputes WHERE status = 'open'`))!.k),
    openFlags: n((await one(ctx.db, `SELECT count(*) AS k FROM payment_flags WHERE status = 'open'`))!.k),
    mode: ctx.cfg.PAYMENT_MODE, provider: ctx.gateway.name,
  };
}

export interface TxFilter { q?: string; status?: string; purpose?: string; gateway?: string; from?: string; to?: string; limit?: number; offset?: number }

export async function transactions(ctx: Ctx, fl: TxFilter) {
  const [f, t] = range(fl.from, fl.to);
  const rows = await many(ctx.db, `SELECT p.id, p.created_at, p.purpose, p.gateway, p.gateway_ref, p.amount_cents, p.gateway_fee_cents, p.status, p.failure_reason,
      t.id AS trip_id, t.ref AS trip_ref, t.payment_status, u.full_name AS customer, '••••' || right(u.phone, 4) AS phone, pm.brand, pm.last4,
      coalesce((SELECT sum(amount_cents) FROM refunds r WHERE r.payment_intent_id = p.id AND r.status = 'succeeded'),0) AS refunded_cents
    FROM payment_intents p LEFT JOIN trips t ON t.id = p.trip_id LEFT JOIN users u ON u.id = p.user_id LEFT JOIN payment_methods pm ON pm.id = p.payment_method_id
    WHERE p.created_at >= $1::timestamptz AND p.created_at < $2::timestamptz
      AND ($3::text IS NULL OR p.status = $3) AND ($4::text IS NULL OR p.purpose = $4) AND ($5::text IS NULL OR p.gateway = $5)
      AND ($6::text IS NULL OR t.ref ILIKE '%' || $6 || '%' OR p.gateway_ref = $6 OR p.id::text = $6 OR u.full_name ILIKE '%' || $6 || '%' OR u.phone LIKE '%' || $6)
    ORDER BY p.created_at DESC LIMIT $7 OFFSET $8`,
  [f, t, fl.status ?? null, fl.purpose ?? null, fl.gateway ?? null, fl.q?.trim() || null, Math.min(fl.limit ?? 50, 500), fl.offset ?? 0]);
  return rows.map((r) => ({ ...r, amount_cents: n(r.amount_cents), gateway_fee_cents: n(r.gateway_fee_cents), refunded_cents: n(r.refunded_cents) }));
}

const cell = (v: unknown) => { const s = v instanceof Date ? v.toISOString() : String(v ?? ''); return /[",\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : s; };

export async function transactionsCsv(ctx: Ctx, admin: AuthUser, fl: TxFilter) {
  const rows = await transactions(ctx, { ...fl, limit: 500, offset: 0 });
  await audit(ctx.db, admin, 'payments.exported', 'payment_intents', undefined, { rows: rows.length, filter: fl });
  const head = ['date', 'transaction_id', 'trip_ref', 'purpose', 'gateway', 'gateway_reference', 'amount_rand', 'refunded_rand', 'gateway_fee_rand', 'status', 'trip_payment_status', 'customer', 'card'];
  const lines = rows.map((r) => [r.created_at, r.id, r.trip_ref, r.purpose, r.gateway, r.gateway_ref, (r.amount_cents / 100).toFixed(2), (r.refunded_cents / 100).toFixed(2),
    (r.gateway_fee_cents / 100).toFixed(2), r.status, r.payment_status, r.customer, r.last4 ? `${r.brand ?? ''} ${r.last4}` : ''].map(cell).join(','));
  return [head.join(','), ...lines].join('\n') + '\n';
}

export async function report(ctx: Ctx, period: 'day' | 'week' | 'month', from?: string, to?: string) {
  const [f, t] = range(from, to);
  const rows = await many(ctx.db, `WITH p AS (
      SELECT date_trunc($1, created_at AT TIME ZONE 'Africa/Johannesburg') AS b, amount_cents, gateway_fee_cents, status, purpose FROM payment_intents
      WHERE created_at >= $2::timestamptz AND created_at < $3::timestamptz),
    r AS (SELECT date_trunc($1, created_at AT TIME ZONE 'Africa/Johannesburg') AS b, amount_cents FROM refunds WHERE status = 'succeeded' AND created_at >= $2::timestamptz AND created_at < $3::timestamptz),
    c AS (SELECT date_trunc($1, e.created_at AT TIME ZONE 'Africa/Johannesburg') AS b, -e.amount_cents AS cents FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
      WHERE a.code = 'platform_revenue' AND e.created_at >= $2::timestamptz AND e.created_at < $3::timestamptz)
    SELECT b AS period_start,
      coalesce((SELECT sum(amount_cents) FROM p WHERE p.b = x.b AND status <> 'failed' AND status <> 'pending'),0)::bigint AS collected,
      coalesce((SELECT count(*) FROM p WHERE p.b = x.b AND purpose = 'trip' AND status <> 'failed'),0)::int AS trip_payments,
      coalesce((SELECT count(*) FROM p WHERE p.b = x.b AND status = 'failed'),0)::int AS failed,
      coalesce((SELECT sum(gateway_fee_cents) FROM p WHERE p.b = x.b),0)::bigint AS fees,
      coalesce((SELECT sum(amount_cents) FROM r WHERE r.b = x.b),0)::bigint AS refunded,
      coalesce((SELECT sum(cents) FROM c WHERE c.b = x.b),0)::bigint AS commission
    FROM (SELECT b FROM p UNION SELECT b FROM r UNION SELECT b FROM c) x ORDER BY b DESC LIMIT 400`, [period, f, t]);
  return { period, rows: rows.map((r) => ({ periodStart: r.period_start, collectedCents: n(r.collected), tripPayments: n(r.trip_payments), failed: n(r.failed),
    gatewayFeesCents: n(r.fees), refundedCents: n(r.refunded), commissionCents: n(r.commission), netCents: n(r.collected) - n(r.refunded) - n(r.fees) })) };
}

/**
 * Reconciliation: compare the gateway's settlement statement (CSV with reference, amount and status columns)
 * against FUO's records for the same period. Nothing is changed automatically; mismatches are listed for review.
 */
export async function reconcile(ctx: Ctx, admin: AuthUser, csv: string, from: string, to: string) {
  const lines = csv.replace(/\r/g, '').split('\n').filter((l) => l.trim());
  if (lines.length < 2) throw badRequest('empty_statement', 'The statement has no rows');
  const split = (l: string) => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g)!.map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"').trim()).slice(0, -1);
  const head = split(lines[0]).map((h) => h.toLowerCase());
  const iRef = head.findIndex((h) => /ref|id/.test(h)), iAmt = head.findIndex((h) => /amount/.test(h)), iSt = head.findIndex((h) => /status|result/.test(h));
  if (iRef < 0 || iAmt < 0) throw badRequest('bad_columns', 'The statement needs a reference column and an amount column (in rand)');
  if (lines.length > 20001) throw badRequest('too_many_rows', 'Upload at most 20 000 rows at a time');
  const statement = new Map<string, { cents: number; status: string }>();
  for (const l of lines.slice(1)) {
    const c = split(l);
    const ref = c[iRef]; if (!ref) continue;
    statement.set(ref, { cents: Math.round(Number(String(c[iAmt]).replace(/[^\d.-]/g, '')) * 100), status: (iSt >= 0 ? c[iSt] : 'settled').toLowerCase() });
  }
  const fuo = await many(ctx.db, `SELECT id, gateway_ref, amount_cents, status, created_at FROM payment_intents
    WHERE gateway NOT IN ('wallet','corporate','cash') AND gateway_ref IS NOT NULL AND status <> 'failed' AND created_at >= $1::timestamptz AND created_at < $2::timestamptz`, [from, to]);
  const matched: unknown[] = [], mismatched: unknown[] = [], missingInStatement: unknown[] = [];
  const seen = new Set<string>();
  for (const p of fuo) {
    const s = statement.get(p.gateway_ref);
    if (!s) { missingInStatement.push({ paymentId: p.id, reference: p.gateway_ref, fuoCents: n(p.amount_cents) }); continue; }
    seen.add(p.gateway_ref);
    if (s.cents === n(p.amount_cents)) matched.push({ paymentId: p.id, reference: p.gateway_ref, cents: s.cents });
    else mismatched.push({ paymentId: p.id, reference: p.gateway_ref, fuoCents: n(p.amount_cents), statementCents: s.cents, statementStatus: s.status });
  }
  const missingInFuo = [...statement.entries()].filter(([r]) => !seen.has(r)).map(([reference, s]) => ({ reference, statementCents: s.cents, statementStatus: s.status }));
  const summary = { statementRows: statement.size, fuoPayments: fuo.length, matched: matched.length, mismatched: mismatched.length, missingInStatement: missingInStatement.length, missingInFuo: missingInFuo.length };
  await audit(ctx.db, admin, 'payments.reconciled', 'payment_intents', undefined, { from, to, ...summary });
  return { from, to, summary, balanced: mismatched.length === 0 && missingInStatement.length === 0 && missingInFuo.length === 0, mismatched, missingInStatement, missingInFuo };
}

export const listFlags = (ctx: Ctx, status = 'open') => many(ctx.db, `SELECT f.*, u.full_name, '••••' || right(u.phone, 4) AS phone FROM payment_flags f LEFT JOIN users u ON u.id = f.user_id
  WHERE f.status = $1 ORDER BY f.created_at DESC LIMIT 200`, [status]);

export async function reviewFlag(ctx: Ctx, admin: AuthUser, id: string, action: 'clear' | 'block', note: string) {
  const f = await one(ctx.db, `UPDATE payment_flags SET status = $2, reviewed_by = $3, reviewed_at = now(), detail = detail || jsonb_build_object('note', $4::text)
    WHERE id = $1 AND status = 'open' RETURNING *`, [id, action === 'clear' ? 'cleared' : 'blocked', admin.id, note]);
  if (!f) throw notFound('Open flag');
  // Clearing a card-testing block lifts it for the user: any other 'blocked' flags stay.
  await audit(ctx.db, admin, `payment.flag.${action}`, 'payment_flag', id, { userId: f.user_id, kind: f.kind, note });
  return f;
}

export async function unblockUser(ctx: Ctx, admin: AuthUser, userId: string, note: string) {
  const r = await ctx.db.query(`UPDATE payment_flags SET status = 'cleared', reviewed_by = $2, reviewed_at = now(), detail = detail || jsonb_build_object('note', $3::text) WHERE user_id = $1 AND status = 'blocked'`, [userId, admin.id, note]);
  await audit(ctx.db, admin, 'payment.unblocked', 'user', userId, { note, flags: r.rowCount });
  return { cleared: r.rowCount };
}

export const listDisputes = (ctx: Ctx, status?: string) => many(ctx.db, `SELECT d.*, t.ref AS trip_ref, p.gateway_ref AS payment_ref, p.amount_cents AS payment_cents
  FROM payment_disputes d JOIN payment_intents p ON p.id = d.payment_intent_id LEFT JOIN trips t ON t.id = d.trip_id
  WHERE ($1::text IS NULL OR d.status = $1) ORDER BY d.created_at DESC LIMIT 200`, [status ?? null]);

/** Close a dispute: won = the bank returned the money (a chargeback is reversed in the ledger); lost = FUO bears it. */
export async function closeDispute(ctx: Ctx, admin: AuthUser, id: string, outcome: 'won' | 'lost', note: string, stepUpToken?: string | string[]) {
  await requireStepUp(ctx, admin, 'dispute', stepUpToken);
  return tx(ctx.db, async (c) => {
    const d = await one(c, 'SELECT * FROM payment_disputes WHERE id = $1 FOR UPDATE', [id]);
    if (!d) throw notFound('Dispute');
    if (d.status !== 'open') throw conflict('dispute_closed', 'This dispute is already closed');
    const cents = n(d.cents);
    const cb = await one(c, `SELECT 1 FROM ledger_journals WHERE idempotency_key = $1`, [`chargeback:${d.payment_intent_id}`]);
    if (outcome === 'won' && cb) await post(c, { kind: 'chargeback_reversal', refType: 'payment_dispute', refId: id, idempotencyKey: `chargeback-won:${id}`, memo: note,
      lines: [{ account: 'gateway_clearing', cents }, { account: 'chargebacks', cents: -cents }] });
    if (outcome === 'lost' && !cb) await post(c, { kind: 'chargeback', refType: 'payment_intent', refId: d.payment_intent_id, idempotencyKey: `chargeback:${d.payment_intent_id}`, memo: note,
      lines: [{ account: 'chargebacks', cents }, { account: 'gateway_clearing', cents: -cents }] });
    await c.query(`UPDATE payment_disputes SET status = $2, reason = $3, closed_at = now() WHERE id = $1`, [id, outcome, note]);
    await c.query(`UPDATE payment_intents SET status = $2 WHERE id = $1`, [d.payment_intent_id, outcome === 'won' ? 'succeeded' : 'chargeback']);
    if (d.trip_id) await setStatus(c, d.trip_id, outcome === 'won' ? 'payment_successful' : 'chargeback', 'admin', { disputeId: id, outcome }, null, cents);
    // Founding Riders: FUO won, so the trip counts again (and may unlock the reward).
    if (d.trip_id && outcome === 'won') await onDisputeWon(c, d.trip_id, ctx.now());
    await audit(c, admin, `payment.dispute_${outcome}`, 'payment_dispute', id, { cents, note });
    return { id, status: outcome };
  });
}
