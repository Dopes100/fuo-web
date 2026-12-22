import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route } from '../../http/route.js';
import { LocalStorage } from '../../providers/storage.js';
import { one } from '../../db/pool.js';
import * as up from './service.js';

const Key = z.string().min(10).max(300).regex(/^[a-z_]+\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.[a-z0-9]{2,5}$/, 'Invalid file key');

export function uploadRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Uploads'];
  route(app, ctx, { method: 'POST', url: '/v1/uploads', tags, summary: 'Get a signed link to upload a file (documents, selfie, recordings, photos)',
    body: z.object({ purpose: z.enum(Object.keys(up.RULES) as [up.Purpose, ...up.Purpose[]]), contentType: z.string(), sizeBytes: z.number().int().min(1) }) },
  ({ user, body }) => up.createUpload(ctx, user, body));
  route(app, ctx, { method: 'POST', url: '/v1/uploads/confirm', tags, summary: 'Tell the API the upload finished (it checks the file is there)',
    body: z.object({ key: Key }) },
  async ({ user, body }) => {
    const u = await up.requireUpload(ctx, body.key, user.id, Object.keys(up.RULES) as up.Purpose[]);
    return { key: u.key, status: u.status, sizeBytes: Number(u.size_bytes) };
  });
  route(app, ctx, { method: 'POST', url: '/v1/uploads/download', tags, summary: 'Signed link to view a file (owner or staff)', body: z.object({ key: Key }) },
    ({ user, body }) => up.downloadLink(ctx, user, body.key));

  // Development storage: the signed links point here. Not registered when STORAGE_PROVIDER=s3.
  if (ctx.storage instanceof LocalStorage) {
    const local = ctx.storage;
    app.register(async (inst) => {
      inst.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 210 * 1024 * 1024 }, (_req, body, done) => done(null, body));
      // The signed link and the announced size are checked before any of the body is read.
      inst.addHook('onRequest', async (req, reply) => {
        if (req.method !== 'PUT') return;
        const q = req.query as any;
        let key = '';
        try { key = decodeURI((req.params as any)['*'] ?? ''); } catch { /* refused below */ }
        if (!key || !local.verify('PUT', key, Number(q.exp), Number(q.max), q.sig))
          return reply.code(403).send({ error: { code: 'bad_signature', message: 'Link expired or invalid' } });
        if (Number(req.headers['content-length'] ?? 0) > Number(q.max)) return reply.code(413).send({ error: { code: 'file_size', message: 'Too large' } });
      });
      inst.put('/v1/uploads/local/*', { bodyLimit: 210 * 1024 * 1024 }, async (req, reply) => {
        const key = decodeURI((req.params as any)['*']);
        const q = req.query as any;
        if (!local.verify('PUT', key, Number(q.exp), Number(q.max), q.sig)) return reply.code(403).send({ error: { code: 'bad_signature', message: 'Link expired or invalid' } });
        const u = await one(ctx.db, 'SELECT content_type, status FROM uploads WHERE key = $1', [key]);
        if (!u) return reply.code(404).send({ error: { code: 'not_found', message: 'Unknown upload' } });
        // A link uploads once: after the file is confirmed (or deleted) it cannot be replaced through it.
        if (u.status !== 'pending') return reply.code(409).send({ error: { code: 'already_uploaded', message: 'This file was already received. Ask for a new link.' } });
        if ((req.headers['content-type'] ?? '').split(';')[0] !== u.content_type) return reply.code(400).send({ error: { code: 'file_type', message: 'Content-Type does not match the upload' } });
        const body = req.body as Buffer;
        if (!Buffer.isBuffer(body) || body.length === 0 || body.length > Number(q.max)) return reply.code(400).send({ error: { code: 'file_size', message: 'Empty or too large' } });
        await local.put(key, body);
        return reply.code(200).send({ ok: true });
      });
      inst.get('/v1/uploads/local/*', async (req, reply) => {
        const key = decodeURI((req.params as any)['*']);
        const q = req.query as any;
        if (!local.verify('GET', key, Number(q.exp), 0, q.sig)) return reply.code(403).send({ error: { code: 'bad_signature', message: 'Link expired or invalid' } });
        const u = await one(ctx.db, 'SELECT content_type FROM uploads WHERE key = $1', [key]);
        if (!u) return reply.code(404).send();
        // The link is signed and short-lived, so other origins (the staff console) may show it in an <img>.
        return reply.type(u.content_type).header('Cache-Control', 'private, no-store').header('Cross-Origin-Resource-Policy', 'cross-origin').send(await local.get(key));
      });
    });
  }
}
