import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam } from '../../http/route.js';
import { listFavourites, addFavourite, removeFavourite } from './service.js';

/** Favourite drivers. "Offer my trips to my favourite drivers first" is the favouritesFirst setting of PATCH /v1/me. */
export function favouriteRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Me'];
  route(app, ctx, { method: 'GET', url: '/v1/me/favourite-drivers', tags,
    summary: 'My favourite drivers (name, photo, rating, car, trips together) and whether my trips go to them first. Never their location or online status' },
  ({ user }) => listFavourites(ctx, user));
  route(app, ctx, { method: 'POST', url: '/v1/me/favourite-drivers', tags,
    summary: 'Save the driver of one of my trips as a favourite (the trip must have started). Up to 20',
    body: z.object({ tripId: z.string().uuid() }) },
  ({ user, body }) => addFavourite(ctx, user, body.tripId));
  route(app, ctx, { method: 'DELETE', url: '/v1/me/favourite-drivers/:id', tags, summary: 'Remove a favourite driver (id = the driver)', params: IdParam },
    ({ user, params }) => removeFavourite(ctx, user, params.id));
}
