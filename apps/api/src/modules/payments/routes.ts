import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam } from '../../http/route.js';
import * as sp from './splits.js';
import * as po from './payouts.js';
import * as ho from './holds.js';
import * as rc from './receipts.js';
import * as er from './earnings.js';
import * as pa from './admin.js';
import { STEP_UP_HEADER } from '../../lib/stepup.js';
import { one } from '../../db/pool.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import type { AuthUser } from '../../context.js';

export function paymentRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Payments'];
  route(app, ctx, { method: 'GET', url: '/v1/me/splits', tags, summary: 'Split-fare requests sent to me, and ones I sent' }, ({ user }) => sp.mySplits(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/splits/:id/pay', tags, summary: 'Pay my share of a split fare', params: IdParam }, ({ user, params }) => sp.payShare(ctx, user, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/splits/:id/accept', tags, summary: 'Accept my share of a split fare and authorise a hold for it on my card or FUO Wallet', params: IdParam,
    body: z.object({ paymentMethodId: z.string().uuid().optional() }).default({}) },
  ({ user, params, body }) => ho.acceptShare(ctx, user, params.id, body.paymentMethodId));
  route(app, ctx, { method: 'POST', url: '/v1/splits/:id/decline', tags, summary: 'Decline my share (the booker pays it)', params: IdParam }, ({ user, params }) => sp.declineShare(ctx, user, params.id));

  // Holds, trip payment status, balances, receipts
  const tripOf = async (user: AuthUser, id: string, driverToo = true) => {
    const t = await one(ctx.db, 'SELECT id, rider_id, driver_id, status FROM trips WHERE id = $1', [id]);
    const staff = user.roles.some((r) => r === 'admin' || r === 'support');
    if (!t || !(t.rider_id === user.id || (driverToo && t.driver_id === user.id) || staff)) throw notFound('Trip');
    return t;
  };
  route(app, ctx, { method: 'POST', url: '/v1/payments/holds/:id/complete-action', tags, summary: 'After 3-D Secure in the bank page: FUO asks the gateway how it ended (the app’s word is never taken)', params: IdParam },
    ({ user, params }) => ho.completeAction(ctx, user, params.id));
  route(app, ctx, { method: 'GET', url: '/v1/trips/:id/payment', tags, summary: 'Where the money for this trip is: hold, capture, release, refunds and status history', params: IdParam },
    async ({ user, params }) => { await tripOf(user, params.id); return ho.tripPayment(ctx.db, params.id); });
  route(app, ctx, { method: 'POST', url: '/v1/trips/:id/pay-balance', tags, summary: 'Pay an outstanding balance for this trip with another card or my FUO Wallet', params: IdParam,
    body: z.object({ paymentMethodId: z.string().uuid().optional(), useWallet: z.boolean().default(false) }), rateLimit: { max: 5, timeWindow: '15 minutes' } },
  async ({ user, params, body }) => { await tripOf(user, params.id, false); return ho.payBalance(ctx, user, params.id, body); });
  route(app, ctx, { method: 'POST', url: '/v1/driver/trips/:id/tolls', tags, roles: ['driver'], summary: 'Add a toll paid on this trip (the rider is told; it is added to the final fare)', params: IdParam,
    body: z.object({ cents: z.number().int().min(100).max(50000), plaza: z.string().trim().min(2).max(80) }), rateLimit: { max: 10, timeWindow: '1 hour' } },
  async ({ user, params, body }) => {
    const t = await one(ctx.db, 'SELECT id, driver_id, status, toll_cents FROM trips WHERE id = $1', [params.id]);
    if (!t || t.driver_id !== user.id) throw notFound('Trip');
    if (!['arrived', 'in_progress'].includes(t.status)) throw badRequest('trip_not_active', 'Tolls can only be added during the trip');
    // One statement checks the cap and adds the toll, so tolls sent at the same moment can never pass R2,000 together.
    const up = await one(ctx.db, `UPDATE trips SET toll_cents = toll_cents + $2 WHERE id = $1 AND driver_id = $3 AND status IN ('arrived','in_progress')
      AND toll_cents + $2 <= 200000 RETURNING toll_cents`, [t.id, body.cents, user.id]);
    if (!up) {
      const now = await one(ctx.db, 'SELECT status FROM trips WHERE id = $1', [t.id]);
      if (!['arrived', 'in_progress'].includes(now?.status)) throw badRequest('trip_not_active', 'Tolls can only be added during the trip');
      throw badRequest('toll_limit', 'Tolls on one trip are capped at R2,000. Contact support for more.');
    }
    await ctx.db.query('INSERT INTO payment_events (trip_id, status, cents, source, data) VALUES ($1,$2,$3,$4,$5)', [t.id, 'toll_added', body.cents, 'driver', { toll: body.plaza }]);
    await audit(ctx.db, user, 'trip.toll_added', 'trip', t.id, { cents: body.cents, plaza: body.plaza });
    const rise = await ho.fareChanged(ctx, t.id);
    return { tollCents: Number(up.toll_cents), fareIncrease: rise };
  });
  route(app, ctx, { method: 'GET', url: '/v1/trips/:id/receipts', tags, summary: 'Receipts for this trip (trip, additional payment, cancellation fee, refunds)', params: IdParam },
    ({ user, params }) => rc.tripReceipts(ctx, user, params.id));
  const Num = z.object({ number: z.string().regex(/^FUO-R-\d{4}-\d{6,}$/) });
  route(app, ctx, { method: 'GET', url: '/v1/receipts/:number', tags, summary: 'One receipt with every detail', params: Num },
    ({ user, params }) => rc.getReceipt(ctx, user, params.number));
  route(app, ctx, { method: 'GET', url: '/v1/receipts/:number/pdf', tags, summary: 'Download the receipt as a PDF', params: Num },
    async ({ user, params, reply }) => {
      const pdf = await rc.receiptPdf(ctx, user, params.number);
      return reply.type('application/pdf').header('content-disposition', `attachment; filename="${params.number}.pdf"`).send(pdf);
    });
  route(app, ctx, { method: 'POST', url: '/v1/receipts/:number/link', tags, summary: 'A 5-minute link to open the PDF in the phone’s browser', params: Num },
    ({ user, params }) => rc.receiptLink(ctx, user, params.number));
  route(app, ctx, { method: 'GET', url: '/v1/receipts/:number/file', tags, auth: 'public', summary: 'The PDF behind a signed 5-minute link', params: Num,
    query: z.object({ exp: z.coerce.number().int(), sig: z.string().regex(/^[0-9a-f]{64}$/) }) },
  async ({ params, query, reply }) => reply.type('application/pdf').header('content-disposition', `inline; filename="${params.number}.pdf"`)
    .header('cache-control', 'no-store').send(await rc.receiptPdfBySignature(ctx, params.number, query.exp, query.sig)));
  route(app, ctx, { method: 'POST', url: '/v1/receipts/:number/email', tags, summary: 'Email the receipt to the address on my profile', params: Num, rateLimit: { max: 10, timeWindow: '1 hour' } },
    ({ user, params }) => rc.emailReceipt(ctx, user, params.number));

  route(app, ctx, { method: 'GET', url: '/v1/driver/bank-account', tags, roles: ['driver'], summary: 'My payout bank account (number masked)' }, ({ user }) => po.myBank(ctx, user));
  route(app, ctx, { method: 'PUT', url: '/v1/driver/bank-account', tags, roles: ['driver'], summary: 'Set my payout bank account (stored encrypted; you get an SMS whenever it changes)',
    body: z.object({ accountHolder: z.string().trim().min(2).max(80), bankName: z.string().trim().min(2).max(60), branchCode: z.string().regex(/^\d{6}$/),
      accountType: z.enum(['cheque', 'savings', 'transmission']), accountNumber: z.string().regex(/^\d{6,16}$/) }),
    rateLimit: { max: 5, timeWindow: '1 hour' } },
  ({ user, body }) => po.saveBank(ctx, user, body));

  const admin = ['admin' as const];
  // Admin payments section
  const readers = ['admin' as const, 'analyst' as const];
  const Range = { from: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(), to: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional() };
  const TxQ = z.object({ ...Range, q: z.string().max(80).optional(), status: z.string().max(30).optional(), purpose: z.string().max(30).optional(), gateway: z.string().max(20).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(50), offset: z.coerce.number().int().min(0).default(0) });
  route(app, ctx, { method: 'GET', url: '/v1/admin/payments/overview', tags, roles: readers, summary: 'Payments overview: collected, refunded, holds, pending captures, commission, driver earnings, fees, disputes, flags', query: z.object(Range) },
    ({ query }) => pa.overview(ctx, query.from, query.to));
  route(app, ctx, { method: 'GET', url: '/v1/admin/payments/transactions', tags, roles: readers, summary: 'Search and filter payments (trip ref, gateway reference, customer, phone; status, purpose, gateway, dates)', query: TxQ },
    ({ query }) => pa.transactions(ctx, query));
  route(app, ctx, { method: 'GET', url: '/v1/admin/payments/transactions.csv', tags, roles: readers, summary: 'Export the filtered payments as CSV (up to 500 rows; audited)', query: TxQ },
    async ({ user, query, reply }) => reply.type('text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="fuo-payments.csv"').send(await pa.transactionsCsv(ctx, user, query)));
  route(app, ctx, { method: 'GET', url: '/v1/admin/payments/reports', tags, roles: readers, summary: 'Daily, weekly or monthly payment report', query: z.object({ ...Range, period: z.enum(['day', 'week', 'month']).default('day') }) },
    ({ query }) => pa.report(ctx, query.period, query.from, query.to));
  route(app, ctx, { method: 'POST', url: '/v1/admin/payments/reconciliation', tags, roles: admin, summary: 'Compare the gateway settlement statement (CSV) with FUO payments for a period; lists every difference',
    body: z.object({ csv: z.string().min(10).max(5_000_000), from: z.string(), to: z.string() }) },
  ({ user, body }) => pa.reconcile(ctx, user, body.csv, body.from, body.to));
  route(app, ctx, { method: 'GET', url: '/v1/admin/payments/flags', tags, roles: readers, summary: 'Suspicious payment activity (card testing, many new cards, repeated declines, disputes)',
    query: z.object({ status: z.enum(['open', 'cleared', 'blocked']).default('open') }) }, ({ query }) => pa.listFlags(ctx, query.status));
  route(app, ctx, { method: 'POST', url: '/v1/admin/payments/flags/:id', tags, roles: admin, summary: 'Clear a flag, or block payments for that account', params: IdParam,
    body: z.object({ action: z.enum(['clear', 'block']), note: z.string().trim().min(3).max(300) }) }, ({ user, params, body }) => pa.reviewFlag(ctx, user, params.id, body.action, body.note));
  route(app, ctx, { method: 'POST', url: '/v1/admin/payments/users/:id/unblock', tags, roles: admin, summary: 'Lift a payment block on an account', params: IdParam,
    body: z.object({ note: z.string().trim().min(3).max(300) }) }, ({ user, params, body }) => pa.unblockUser(ctx, user, params.id, body.note));
  route(app, ctx, { method: 'GET', url: '/v1/admin/payments/disputes', tags, roles: readers, summary: 'Disputes and chargebacks',
    query: z.object({ status: z.enum(['open', 'won', 'lost']).optional() }) }, ({ query }) => pa.listDisputes(ctx, query.status));
  route(app, ctx, { method: 'POST', url: '/v1/admin/payments/disputes/:id', tags, roles: admin, summary: 'Close a dispute as won or lost (needs a step-up code)', params: IdParam,
    body: z.object({ outcome: z.enum(['won', 'lost']), note: z.string().trim().min(3).max(300) }) },
  ({ user, params, body, req }) => pa.closeDispute(ctx, user, params.id, body.outcome, body.note, req.headers[STEP_UP_HEADER]));

  route(app, ctx, { method: 'GET', url: '/v1/admin/payouts', tags, roles: admin, summary: 'Recent payouts' }, () => po.listPayouts(ctx));
  route(app, ctx, { method: 'POST', url: '/v1/admin/payouts/batches', tags, roles: admin, summary: 'Create a payout batch and send it with the payout provider',
    body: z.object({ minCents: z.number().int().min(100).default(10000) }) },
  ({ user, body, req }) => po.runPayouts(ctx, user, body.minCents, req.headers[STEP_UP_HEADER]));
  route(app, ctx, { method: 'POST', url: '/v1/admin/drivers/:id/bank-account/verify', tags, roles: admin, summary: 'Confirm a driver’s bank account is theirs (needs a step-up code); payouts go only to verified accounts', params: IdParam,
    body: z.object({ verifyRef: z.string().trim().min(3).max(100) }) },
  ({ user, params, body, req }) => er.verifyBank(ctx, user, params.id, body.verifyRef, req.headers[STEP_UP_HEADER]));
  route(app, ctx, { method: 'POST', url: '/v1/admin/drivers/:id/adjustments', tags, roles: admin, summary: 'Add a bonus (+) or correction (-) to a driver’s earnings, with a reason the driver sees', params: IdParam,
    body: z.object({ cents: z.number().int().min(-1000000).max(1000000), reason: z.string().trim().min(5).max(200) }) },
  ({ user, params, body, req }) => er.adjustDriver(ctx, user, params.id, body.cents, body.reason, req.headers[STEP_UP_HEADER]));
  route(app, ctx, { method: 'GET', url: '/v1/admin/payouts/batches/:batch/file', tags, roles: admin, summary: 'Bank bulk-payment CSV for a batch',
    params: z.object({ batch: z.string().regex(/^FUO-\d{8}-[A-Z0-9]{4}$/) }) },
  async ({ user, params, reply }) => {
    const csv = await po.batchCsv(ctx, user, params.batch);
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${params.batch}.csv"`).header('cache-control', 'no-store');
    return csv;
  });
  route(app, ctx, { method: 'POST', url: '/v1/admin/payouts/batches/:batch/paid', tags, roles: admin, summary: 'The bank paid the batch: mark every payout in it paid',
    params: z.object({ batch: z.string().regex(/^FUO-\d{8}-[A-Z0-9]{4}$/) }), body: z.object({ bankRef: z.string().min(2).max(100) }) },
  ({ user, params, body }) => po.markBatchPaid(ctx, user, params.batch, body.bankRef));
}
