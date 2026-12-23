/**
 * Website pre-registration: the "Verify your email" email, the link in it, and saving the sign-up when it is used.
 *  - The form is saved at once as "not verified". The link carries the whole form, and "Verify my email" saves it as verified.
 *    So while nobody has verified for a mobile number, the first person to verify gets it. After that it never changes: a
 *    typing mistake in an email address does not block anyone, and a stranger cannot change a sign-up.
 *  - Every form gets the same answer and an email, also for a number that is already on the list, so nobody can test which
 *    numbers signed up.
 *  - The link is PUBLIC_URL/verify-signup?token=... and works for 24 hours. Redis keeps it under a hash of the token. The
 *    website gets that hash (ref) to ask whether the link was used. It cannot be used to verify.
 */
import { randomBytes } from 'node:crypto';
import type { Ctx } from '../../context.js';
import { one } from '../../db/pool.js';
import { audit } from '../../lib/audit.js';
import { randomToken, sha256 } from '../../lib/tokens.js';
import { allow } from '../auth/service.js';
import { queueEmail } from '../email/outbox.js';
import { LINK_S, verificationEmail } from '../email/verify.js';
import { drawOpen } from '../website/service.js';

export type Role = 'driver' | 'rider' | 'partner';
/** One filled-in form. */
export interface Signup {
  role: Role; firstName: string; lastName: string; phone: string; email: string; country: string; city: string; locale: string;
  details: Record<string, unknown>; marketing: boolean; source: Record<string, string>; consentVersion: string; consentAt: string;
  /** Their own code, shown after signing up. */
  referralCode: string;
  /** The code of the person who told them about FUO. */
  referredBy: string | null;
}

export const newCode = () => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; return [...randomBytes(7)].map((b) => a[b % a.length]).join(''); };

const INSERT = `INSERT INTO prelaunch_signups (role, phone, first_name, last_name, email, country, city, locale, details, marketing_opt_in, source,
    consent_version, consent_at, referral_code, referred_by, email_verified_at)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,(SELECT id FROM prelaunch_signups WHERE referral_code = $15), CASE WHEN $16 THEN now() END)
  ON CONFLICT (role, phone) DO`;
const REPLACE_UNVERIFIED = `UPDATE SET first_name = excluded.first_name, last_name = excluded.last_name, email = excluded.email, country = excluded.country,
    city = excluded.city, locale = excluded.locale, details = excluded.details, marketing_opt_in = excluded.marketing_opt_in, source = excluded.source,
    consent_version = excluded.consent_version, consent_at = excluded.consent_at, referral_code = excluded.referral_code,
    referred_by = nullif(excluded.referred_by, prelaunch_signups.id), email_verified_at = excluded.email_verified_at, updated_at = now()
  WHERE prelaunch_signups.email_verified_at IS NULL`;

/**
 * Returns the id, or null when the number was already on the list and nothing changed. Not verified: only a new number is
 * saved. Verified: it also replaces a sign-up nobody has verified. If somebody has the same referral code, s gets a new one.
 */
export async function saveSignup(ctx: Ctx, s: Signup, verified: boolean): Promise<string | null> {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await ctx.db.query(`${INSERT} ${verified ? REPLACE_UNVERIFIED : 'NOTHING'} RETURNING id`,
        [s.role, s.phone, s.firstName, s.lastName, s.email, s.country, s.city, s.locale, s.details, s.marketing, s.source,
          s.consentVersion, s.consentAt, s.referralCode, s.referredBy, verified]);
      return r.rows[0]?.id ?? null;
    } catch (e: any) {
      if (e.code !== '23505' || !/referral_code/.test(e.constraint ?? '')) throw e;
      s.referralCode = newCode();
    }
  }
  throw new Error('could not make a referral code');
}

const linkKey = (ref: string) => `signup:link:${ref}`;

/** At most 5 emails an hour and 10 a day to one address, whoever asks: the form must not be usable to fill somebody's inbox. */
export async function mayEmail(ctx: Ctx, email: string) {
  const to = sha256(email.toLowerCase());
  return (await allow(ctx, `verifyemail:to:${to}`, 5, 3600)) && allow(ctx, `verifyemail:day:${to}`, 10, 86_400);
}

export async function sendSignupEmail(ctx: Ctx, s: Signup) {
  const token = randomToken(32), ref = sha256(token);
  const url = `${ctx.cfg.PUBLIC_URL}/verify-signup?token=${token}`;
  await ctx.redis.set(linkKey(ref), JSON.stringify(s), 'EX', LINK_S.website);
  await queueEmail(ctx.db, { userId: null, to: s.email, ...verificationEmail(ctx.cfg, s.firstName, url, ctx.now(), 'website'), validForS: LINK_S.website });
  return { ref, expiresInS: LINK_S.website, ...(ctx.cfg.OTP_DEV_ECHO ? { devUrl: url } : {}) };
}

/** What a bot gets instead: it looks the same, but no email was sent. */
export const noEmail = () => ({ ref: sha256(randomToken(32)), expiresInS: LINK_S.website });

/** Asked by the website while it shows "Check your email": was one of the links it was given used? */
export async function signupVerified(ctx: Ctx, refs: string[]) {
  const links = await ctx.redis.mget(refs.map(linkKey));
  return { verified: links.some((l) => l && (JSON.parse(l) as Link).used) };
}

type Link = Signup & { used?: true };
async function getLink(ctx: Ctx, token: unknown): Promise<Link | null> {
  if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) return null;
  const raw = await ctx.redis.get(linkKey(sha256(token)));
  return raw && JSON.parse(raw);
}

export interface SignupLink { email: string; phoneEnd: string; verified: boolean; inDraw: boolean }

/** What a link is for, or null when it has expired or was never sent. */
export async function readSignupLink(ctx: Ctx, token: unknown): Promise<SignupLink | null> {
  const s = await getLink(ctx, token);
  if (!s) return null;
  // On the list with this address (through this link or another one we sent), or the number was on it with another address.
  const onList = await one(ctx.db, 'SELECT email = $3 AS mine FROM prelaunch_signups WHERE role = $1 AND phone = $2 AND email_verified_at IS NOT NULL', [s.role, s.phone, s.email]);
  return { email: s.email, phoneEnd: s.phone.slice(-3), verified: !!onList && (onList.mine || !!s.used),
    inDraw: s.role !== 'partner' && /^\+(27|263)/.test(s.phone) && drawOpen(ctx.now()) };
}

/** The button on the page was pressed. Pressing it twice does no harm. */
export async function verifySignup(ctx: Ctx, token: unknown, ip: string): Promise<SignupLink | null> {
  const l = await readSignupLink(ctx, token);
  if (!l || l.verified) return l;
  const s = (await getLink(ctx, token))!;
  const id = await saveSignup(ctx, s, true);
  if (id) await audit(ctx.db, null, 'prelaunch.email_verified', 'prelaunch_signup', id, { role: s.role }, ip);
  await ctx.redis.set(linkKey(sha256(token as string)), JSON.stringify({ ...s, used: true } satisfies Link), 'KEEPTTL');
  return readSignupLink(ctx, token);
}
