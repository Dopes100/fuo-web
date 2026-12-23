/** Public addresses that FUO's emails use: the pictures in them, and the pages behind "Verify my email". */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Ctx } from '../../context.js';
import { EMAILS_DIR } from './template.js';
import { readLink, verifyByLink } from './verify.js';
import { readSignupLink, verifySignup } from '../prelaunch/signup-email.js';
import { signupPage, verifyPage } from './page.js';

/** Only what the page needs: its own form and picture, and the Inter font. */
const PAGE_POLICY = [`default-src 'none'`, `img-src 'self' data:`, `style-src 'unsafe-inline' https://fonts.googleapis.com`, 'font-src https://fonts.gstatic.com',
  `form-action 'self'`, `base-uri 'none'`, `frame-ancestors 'none'`].join('; ');

export function emailRoutes(app: FastifyInstance, ctx: Ctx) {
  const dir = path.join(EMAILS_DIR, 'images');
  const pictures = new Map(readdirSync(dir).map((f) => [f, readFileSync(path.join(dir, f))]));
  // Email apps show these from other sites, so browsers must be allowed to. Not rate limited: one mail service fetches them
  // for many people.
  app.get<{ Params: { file: string } }>('/email/:file', { config: { rateLimit: false } }, async (req, reply) => {
    const picture = pictures.get(req.params.file);
    if (!picture) return reply.code(404).send('Not found');
    return reply.type(req.params.file.endsWith('.png') ? 'image/png' : 'image/jpeg')
      .headers({ 'cache-control': 'public, max-age=604800', 'cross-origin-resource-policy': 'cross-origin' }).send(picture);
  });

  app.register(async (pages) => {
    // The page's form has no fields. Only here: the rest of the API accepts JSON only, so other websites cannot post forms to it.
    pages.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, _body, done) => done(null, undefined));
    /** read: what a link is for (null: it no longer works). press: the button on the page. */
    function linkPage<L>(url: string, read: (ctx: Ctx, token: unknown) => Promise<L | null>, press: (ctx: Ctx, token: unknown, ip: string) => Promise<L | null>, html: (link: L | null, year: number) => string) {
      const show = (reply: FastifyReply, link: L | null) => reply.code(link ? 200 : 410).type('text/html; charset=utf-8')
        .headers({ 'cache-control': 'no-store', 'content-security-policy': PAGE_POLICY, 'referrer-policy': 'no-referrer' }).send(html(link, ctx.now().getFullYear()));
      pages.get<{ Querystring: { token?: unknown } }>(url, async (req, reply) => show(reply, await read(ctx, req.query.token)));
      pages.post<{ Querystring: { token?: unknown } }>(url, async (req, reply) => {
        const link = await press(ctx, req.query.token, req.ip);
        // Back to the same page, which now says that it worked. Reloading it does not send the form again.
        return link ? reply.redirect(`?token=${req.query.token}`, 303) : show(reply, null);
      });
    }
    linkPage('/verify-email', readLink, verifyByLink, verifyPage);              // an account in the app
    linkPage('/verify-signup', readSignupLink, verifySignup, signupPage);       // a pre-registration on the website
  });
}
