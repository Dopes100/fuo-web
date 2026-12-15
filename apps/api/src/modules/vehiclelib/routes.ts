import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam } from '../../http/route.js';
import * as lib from './service.js';

const Key = z.string().min(10).max(300).regex(/^vehicle_photo\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|webp)$/, 'Upload the photo first (purpose vehicle_photo)');
const Name = z.string().trim().min(1).max(40);

export function vehicleLibraryRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Vehicle library'], roles = ['admin' as const];

  route(app, ctx, { method: 'GET', url: '/v1/vehicle-library/options', tags, summary: 'Colours drivers can pick, and the makes and models that have photos (for suggestions)' },
    () => lib.options(ctx));
  route(app, ctx, { method: 'GET', url: '/v1/vehicle-library/classes', auth: 'public', tags, summary: 'Example car photo for each ride class (booking screen)' },
    () => lib.classPhotos(ctx));
  route(app, ctx, { method: 'GET', url: '/v1/vehicle-library/match', tags, summary: 'Photo for a make/model and colour, or null when there is no exact match',
    query: z.object({ makeModel: z.string().min(2).max(60), colour: z.string().min(2).max(30) }) },
  async ({ query }) => ({ photo: await lib.photoFor(ctx, query.makeModel, query.colour), colour: lib.canonColour(query.colour) }));

  // The photo itself. Public and cacheable: it is a stock photo of a car model, not a photo of a person or a plate.
  app.get('/v1/vehicle-library/:id/photo', async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const p = await lib.photo(ctx, id);
    if ('redirect' in p) return reply.redirect(p.redirect);
    return reply.type(p.type).header('Cache-Control', 'public, max-age=86400').header('Cross-Origin-Resource-Policy', 'cross-origin').send(p.body);
  });

  route(app, ctx, { method: 'GET', url: '/v1/admin/vehicle-library', tags, roles, summary: 'Every photo in the library, with how many registered cars each one matches' },
    () => lib.list(ctx));
  route(app, ctx, { method: 'GET', url: '/v1/admin/vehicle-library/missing', tags, roles, summary: 'Registered cars with no matching photo yet, most common first' },
    () => lib.missing(ctx));
  route(app, ctx, { method: 'POST', url: '/v1/admin/vehicle-library', tags, roles, summary: 'Add a photo for a make, model and colour (replaces the photo if that combination exists). paintedFrom marks a photo painted from a white blueprint; it never replaces a real photo',
    body: z.object({ make: Name, model: Name, colour: z.string().min(3).max(30), aliases: z.array(z.string().max(30)).max(10).optional(), rideClass: z.string().max(20).nullable().optional(), imageKey: Key, paintedFrom: z.string().uuid().nullable().optional() }) },
  ({ user, body }) => lib.add(ctx, user, body));
  route(app, ctx, { method: 'PATCH', url: '/v1/admin/vehicle-library/:id', tags, roles, summary: 'Turn a photo off or on, set it as a ride class example, or change its other names',
    params: IdParam, body: z.object({ active: z.boolean().optional(), rideClass: z.string().max(20).nullable().optional(), aliases: z.array(z.string().max(30)).max(10).optional() }) },
  ({ user, params, body }) => lib.update(ctx, user, params.id, body));
}
