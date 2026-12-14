import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam } from '../../http/route.js';
import * as sp from './splits.js';
import * as po from './payouts.js';

export function paymentRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Payments'];
  route(app, ctx, { method: 'GET', url: '/v1/me/splits', tags, summary: 'Split-fare requests sent to me, and ones I sent' }, ({ user }) => sp.mySplits(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/splits/:id/pay', tags, summary: 'Pay my share of a split fare', params: IdParam }, ({ user, params }) => sp.payShare(ctx, user, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/splits/:id/decline', tags, summary: 'Decline my share (the booker pays it)', params: IdParam }, ({ user, params }) => sp.declineShare(ctx, user, params.id));

  route(app, ctx, { method: 'GET', url: '/v1/driver/bank-account', tags, roles: ['driver'], summary: 'My payout bank account (number masked)' }, ({ user }) => po.myBank(ctx, user));
  route(app, ctx, { method: 'PUT', url: '/v1/driver/bank-account', tags, roles: ['driver'], summary: 'Set my payout bank account (stored encrypted; you get an SMS whenever it changes)',
    body: z.object({ accountHolder: z.string().trim().min(2).max(80), bankName: z.string().trim().min(2).max(60), branchCode: z.string().regex(/^\d{6}$/),
      accountType: z.enum(['cheque', 'savings', 'transmission']), accountNumber: z.string().regex(/^\d{6,16}$/) }),
    rateLimit: { max: 5, timeWindow: '1 hour' } },
  ({ user, body }) => po.saveBank(ctx, user, body));

  const admin = ['admin' as const];
  route(app, ctx, { method: 'GET', url: '/v1/admin/payouts', tags, roles: admin, summary: 'Recent payouts' }, () => po.listPayouts(ctx));
  route(app, ctx, { method: 'POST', url: '/v1/admin/payouts/batches', tags, roles: admin, summary: 'Create a payout batch and send it with the payout provider',
    body: z.object({ minCents: z.number().int().min(100).default(10000) }) },
  ({ user, body }) => po.runPayouts(ctx, user, body.minCents));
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
