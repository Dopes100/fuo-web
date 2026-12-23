/**
 * "Verify your email" for an account in the app: the email with the button, the link behind the button, and what happens when
 * it is used. The website's pre-register form sends the same email: see modules/prelaunch/signup-email.ts.
 *  - The link is PUBLIC_URL/verify-email?token=... and works for 30 minutes. The token is 32 random bytes. Redis keeps only a
 *    hash of it, with the account and the address the email went to.
 *  - Opening the link only shows a page with a button (routes.ts). Pressing that button verifies the address. Some mail
 *    scanners open every link in an email by themselves, and that must not verify an address which somebody else typed
 *    into their own account.
 *  - A link verifies only the address it was sent to, and only while that address is still on the account.
 */
import type { Config } from '../../config.js';
import type { Ctx } from '../../context.js';
import { ch } from '../../context.js';
import { one } from '../../db/pool.js';
import { badRequest } from '../../lib/errors.js';
import { randomToken, sha256 } from '../../lib/tokens.js';
import { audit } from '../../lib/audit.js';
import { allow } from '../auth/service.js';
import { queueEmail } from './outbox.js';
import { emailTemplate } from './template.js';

/** How long a link works, in seconds: for an account in the app, and for a pre-registration on the website. */
export const LINK_S = { app: 30 * 60, website: 24 * 3600 };
const LASTS = { app: '30 minutes', website: '24 hours' };
const PRIVACY_URL = 'https://www.myfuo.com/#privacy';
const TERMS_URL = 'https://www.myfuo.com/#terms';
const design = emailTemplate('verify-email');
const linkKey = (token: string) => `email:link:${sha256(token)}`;

/** The name for "Hi <name>,". Anything that does not look like a name (a web address, an advert) is left out: "Hi there,". */
export function greetingName(name?: string | null) {
  const n = (name ?? '').trim().replace(/\s+/g, ' ');
  return n.length <= 40 && /^[\p{L}\p{M}'’. -]+$/u.test(n) && !/\p{L}{2}\.\p{L}/u.test(n) ? n : '';
}

/** The approved design (apps/api/emails/verify-email.html and .txt), filled in. The website's has its own opening sentence. */
export function verificationEmail(cfg: Config, firstName: string | null, verifyUrl: string, now: Date, from: 'app' | 'website' = 'app') {
  const social = { instagram_url: cfg.SOCIAL_INSTAGRAM_URL ?? '', facebook_url: cfg.SOCIAL_FACEBOOK_URL ?? '', tiktok_url: cfg.SOCIAL_TIKTOK_URL ?? '', x_url: cfg.SOCIAL_X_URL ?? '' };
  return {
    subject: 'Verify your email for FUO',
    ...design({ first_name: greetingName(firstName), verify_url: verifyUrl, expires_in: LASTS[from], pre_registered: from === 'website' ? 'yes' : '', asset_url: `${cfg.PUBLIC_URL}/email`,
      privacy_url: PRIVACY_URL, terms_url: TERMS_URL, ...social, has_social: Object.values(social).join(''), year: String(now.getFullYear()) }),
  };
}

/**
 * Emails a new link to the address on the account, unless it is already verified. Links sent earlier keep working until they
 * expire, so it does not matter which of two emails is opened. Returns null, and sends nothing, after 5 emails in an hour
 * for one account or to one address: FUO must not be usable to fill somebody's inbox.
 */
export async function sendVerificationEmail(ctx: Ctx, userId: string) {
  const u = await one(ctx.db, `SELECT email, email_verified_at, coalesce(nullif(first_name, ''), split_part(full_name, ' ', 1)) AS first_name FROM users WHERE id = $1`, [userId]);
  if (!u?.email) throw badRequest('no_email', 'Add an email address to your profile first');
  if (u.email_verified_at) return { alreadyVerified: true as const };
  if (!(await allow(ctx, `verifyemail:user:${userId}`, 5, 3600)) || !(await allow(ctx, `verifyemail:to:${sha256(u.email.toLowerCase())}`, 5, 3600))) return null;
  const token = randomToken(32);
  const url = `${ctx.cfg.PUBLIC_URL}/verify-email?token=${token}`;
  await ctx.redis.set(linkKey(token), JSON.stringify({ userId, email: u.email }), 'EX', LINK_S.app);
  await queueEmail(ctx.db, { userId, to: u.email, ...verificationEmail(ctx.cfg, u.first_name, url, ctx.now()), validForS: LINK_S.app });
  return { sentTo: 'email' as const, expiresInS: LINK_S.app, ...(ctx.cfg.OTP_DEV_ECHO ? { devUrl: url } : {}) };
}

export interface VerifyLink { userId: string; email: string; phoneEnd: string | null; verified: boolean }

/** What a link is for, or null when it has expired, was never sent, or the account now has another address. */
export async function readLink(ctx: Ctx, token: unknown): Promise<VerifyLink | null> {
  if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) return null;
  const raw = await ctx.redis.get(linkKey(token));
  if (!raw) return null;
  const l = JSON.parse(raw) as { userId: string; email: string };
  const u = await one(ctx.db, 'SELECT phone, email_verified_at FROM users WHERE id = $1 AND email = $2', [l.userId, l.email]);
  return u && { userId: l.userId, email: l.email, phoneEnd: u.phone ? String(u.phone).slice(-3) : null, verified: !!u.email_verified_at };
}

/** The button on the page was pressed. Pressing it twice does no harm. */
export async function verifyByLink(ctx: Ctx, token: unknown, ip: string): Promise<VerifyLink | null> {
  const l = await readLink(ctx, token);
  if (!l || l.verified) return l;
  const r = await ctx.db.query('UPDATE users SET email_verified_at = now() WHERE id = $1 AND email = $2 AND email_verified_at IS NULL', [l.userId, l.email]);
  if (r.rowCount) {
    await audit(ctx.db, null, 'account.email_confirmed', 'user', l.userId, { by: 'link' }, ip);
    await ctx.publish(ch.user(l.userId), { type: 'email_verified' });   // the app's screen updates by itself
  }
  return readLink(ctx, token);
}
