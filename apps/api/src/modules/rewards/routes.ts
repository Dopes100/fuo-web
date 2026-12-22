import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam } from '../../http/route.js';
import { STEP_UP_HEADER } from '../../lib/stepup.js';
import { myRewards, markSeen, restoreTripCredit } from './service.js';
import * as adm from './admin.js';

const Cents = z.number().int().min(0).max(100_000_000);
const Settings = {
  name: z.string().trim().min(3).max(80),
  rewardCents: z.number().int().min(100).max(1_000_000),
  requiredTrips: z.number().int().min(1).max(500),
  maxParticipants: z.number().int().min(1).max(1_000_000),
  budgetCents: z.number().int().min(100).max(10_000_000_000),
  minFareCents: Cents,
  qualifyDays: z.number().int().min(1).max(730),
  validDays: z.number().int().min(1).max(730),
  maxTripsPerDay: z.number().int().min(1).max(50),
  maxTripsPerDriver: z.number().int().min(1).max(500),
  minDistanceM: z.number().int().min(0).max(100_000),
  minDurationS: z.number().int().min(0).max(36_000),
};
const Page = { limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) };
const Note = z.string().trim().min(3).max(500);

/**
 * FUO Founding Riders Rewards. Riders can only READ their reward (and dismiss its popups): every balance is changed
 * by the server alone. Staff: Promotions and Rewards in the console (read: admin, analyst; change: admin).
 */
export function rewardRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Rewards'];
  route(app, ctx, { method: 'GET', url: '/v1/me/rewards', tags,
    summary: 'My Founding Rider reward: locked or available credit, ride progress (e.g. 12/25), expiry, history, terms, and a popup to show once (welcome or unlocked)' },
  ({ user }) => myRewards(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/me/rewards/seen', tags, summary: 'I have seen the welcome or unlocked popup (it is not shown again)',
    body: z.object({ popup: z.enum(['welcome', 'unlocked']) }) },
  ({ user, body }) => markSeen(ctx, user, body.popup));

  const at = ['Admin: Promotions and Rewards'];
  const readers = ['admin' as const, 'analyst' as const], writers = ['admin' as const];
  route(app, ctx, { method: 'GET', url: '/v1/admin/rewards/campaigns', tags: at, roles: readers,
    summary: 'Reward campaigns with participants, locked / unlocked / used / expired rewards, promotional spend, driver settlement and open flags' },
  () => adm.listCampaigns(ctx));
  route(app, ctx, { method: 'POST', url: '/v1/admin/rewards/campaigns', tags: at, roles: writers, summary: 'Create a campaign (as a draft: nobody gets a reward until it is activated)',
    body: z.object({ ...Settings, key: z.string().trim().min(3).max(40).optional(), maxTripsPerDay: Settings.maxTripsPerDay.default(4), maxTripsPerDriver: Settings.maxTripsPerDriver.default(5),
      minDistanceM: Settings.minDistanceM.default(1000), minDurationS: Settings.minDurationS.default(180) }) },
  ({ user, body }) => adm.createCampaign(ctx, user, body));
  route(app, ctx, { method: 'GET', url: '/v1/admin/rewards/campaigns/:id', tags: at, roles: readers,
    summary: 'One campaign: settings, figures, what riders see (popup and terms) and the ledger reconciliation', params: IdParam },
  ({ params }) => adm.getCampaign(ctx, params.id));
  route(app, ctx, { method: 'PATCH', url: '/v1/admin/rewards/campaigns/:id', tags: at, roles: writers, params: IdParam,
    summary: 'Change a campaign’s settings (reward, rides and period are fixed once riders join; a live campaign needs a verification code: step-up "campaign")',
    body: z.object(Settings).partial() },
  ({ user, params, body, req }) => adm.updateCampaign(ctx, user, params.id, body, req.headers[STEP_UP_HEADER]));
  route(app, ctx, { method: 'POST', url: '/v1/admin/rewards/campaigns/:id/status', tags: at, roles: writers, params: IdParam,
    summary: 'Activate (verification code needed: step-up "campaign"; one campaign at a time) or pause a campaign (riders who joined keep their progress)',
    body: z.object({ status: z.enum(['active', 'paused']) }) },
  ({ user, params, body, req }) => adm.setCampaignStatus(ctx, user, params.id, body.status, req.headers[STEP_UP_HEADER]));
  route(app, ctx, { method: 'GET', url: '/v1/admin/rewards/campaigns/:id/participants', tags: at, roles: readers, params: IdParam,
    summary: 'Riders in a campaign and their progress (filter by status, paused, name or last digits of the phone)',
    query: z.object({ ...Page, status: z.enum(['locked', 'available', 'used', 'expired', 'forfeited']).optional(), q: z.string().trim().max(60).optional(),
      onHold: z.enum(['true', 'false']).transform((v) => v === 'true').optional() }) },
  ({ params, query }) => adm.participants(ctx, params.id, query));
  route(app, ctx, { method: 'GET', url: '/v1/admin/rewards/:id', tags: at, roles: readers, params: IdParam,
    summary: 'One rider’s reward: every movement of credit with the balances after it, every trip checked (counted or why not) and its flags' },
  ({ params }) => adm.rewardDetail(ctx, params.id));
  route(app, ctx, { method: 'POST', url: '/v1/admin/rewards/:id/hold', tags: at, roles: writers, params: IdParam,
    summary: 'Pause a reward for review (it cannot unlock or be spent) or lift a pause', body: z.object({ hold: z.boolean(), note: Note }) },
  ({ user, params, body }) => adm.setHold(ctx, user, params.id, body.hold, body.note));
  route(app, ctx, { method: 'POST', url: '/v1/admin/rewards/:id/forfeit', tags: at, roles: writers, params: IdParam,
    summary: 'Cancel a reward (fraud, collusion, more than one account): credit not yet used is forfeited', body: z.object({ note: Note }) },
  ({ user, params, body }) => adm.forfeitReward(ctx, user, params.id, body.note));
  route(app, ctx, { method: 'GET', url: '/v1/admin/rewards/flags', tags: at, roles: readers,
    summary: 'Suspicious reward activity: driver and rider the same person, same driver again and again, very short trips, refunds or disputes after unlock',
    query: z.object({ ...Page, status: z.enum(['open', 'cleared', 'forfeited', 'all']).default('open'), campaignId: z.string().uuid().optional() }) },
  ({ query }) => adm.listFlags(ctx, query));
  route(app, ctx, { method: 'POST', url: '/v1/admin/rewards/flags/:id/resolve', tags: at, roles: writers, params: IdParam,
    summary: 'Resolve a flag: clear it (nothing wrong) or cancel the reward', body: z.object({ action: z.enum(['clear', 'forfeit']), note: Note }) },
  ({ user, params, body }) => adm.resolveFlag(ctx, user, params.id, body.action, body.note));
  route(app, ctx, { method: 'POST', url: '/v1/admin/rewards/trips/:id/restore', tags: at, roles: writers, params: IdParam,
    summary: 'Give back the reward credit used on a trip (e.g. after a complaint). FUO and the driver each give back their share, like a refund; above the refund limit a verification code is needed',
    body: z.object({ reason: Note }) },
  ({ user, params, body, req }) => restoreTripCredit(ctx, user, params.id, body.reason, req.headers[STEP_UP_HEADER]));
}
