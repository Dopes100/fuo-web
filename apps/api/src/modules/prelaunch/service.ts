/**
 * Pre-launch sign-ups from the website (drivers, riders, partners).
 * Public: sign up, verify the email address (signup-email.ts), withdraw. Staff: summary, list, CSV export, delete. Every
 * staff read of personal data is audited.
 * The form proves nothing about who owns a phone number, so a second form with a number already on the list changes
 * nothing and gets the same kind of answer as a new sign-up (never the first person's referral code).
 */
import type { AuthUser, Ctx } from '../../context.js';
import { audit } from '../../lib/audit.js';
import { AppError, notFound, tooMany } from '../../lib/errors.js';
import { mayEmail, newCode, noEmail, saveSignup, sendSignupEmail, type Role, type Signup } from './signup-email.js';

/** The website's privacy notice they agreed to. Change it whenever that notice changes. */
export const CONSENT_VERSION = 'prelaunch-2026-12-23';
export interface SignupIn {
  role: Role; firstName: string; lastName: string; phone: string; email: string; country: string; city: string;
  locale?: string; consent: true; marketing?: boolean; referralCode?: string | null; website?: string;
  details?: Record<string, unknown>; utm?: Record<string, string>;
}

export async function signup(ctx: Ctx, b: SignupIn) {
  // Bots fill the hidden "website" field. Answer as if it worked, store nothing and send nothing.
  if (b.website) return { ok: true, referralCode: newCode(), already: false, verification: noEmail() };
  // Without an email service nobody could finish. Say so, instead of telling people to look for an email that never comes.
  if (!ctx.email && !ctx.cfg.OTP_DEV_ECHO) {
    ctx.log.error('A website sign-up was refused: connect an email service (EMAIL_PROVIDER), so people can verify their address');
    throw new AppError(503, 'email_off', 'Pre-registration isn’t open yet. Please try again soon.');
  }
  if (!(await mayEmail(ctx, b.email))) throw tooMany('We’ve already sent several emails to this address. Look in your spam or junk folder, or use another email address.');
  const s: Signup = {
    role: b.role, firstName: b.firstName, lastName: b.lastName, phone: b.phone, email: b.email, country: b.country.toUpperCase(), city: b.city,
    locale: b.locale ?? 'en', details: b.details ?? {}, marketing: !!b.marketing, source: b.utm ?? {}, consentVersion: CONSENT_VERSION,
    consentAt: ctx.now().toISOString(), referralCode: newCode(), referredBy: b.referralCode?.toUpperCase() ?? null,
  };
  const already = !(await saveSignup(ctx, s, false));
  ctx.log.info({ role: b.role, country: b.country, already }, 'prelaunch signup');
  // Already on the list: nothing was saved, and the answer is the same as for a new sign-up, with a code that is not theirs.
  // Changes go through Contact us; the person who signed up can still withdraw with their own code.
  return { ok: true, referralCode: s.referralCode, already: false, verification: await sendSignupEmail(ctx, s) };
}

/** The emails we sent about a sign-up are deleted with it. */
const forgetEmails = (ctx: Ctx, to: string | null) => ctx.db.query('DELETE FROM email_outbox WHERE user_id IS NULL AND lower(to_email) = lower($1)', [to]);

/** Self-service: remove my sign-up. Needs the phone number and the referral code we showed after signing up. */
export async function withdraw(ctx: Ctx, phone: string, referralCode: string) {
  const r = await ctx.db.query('DELETE FROM prelaunch_signups WHERE phone = $1 AND referral_code = $2 RETURNING id, email', [phone, referralCode.toUpperCase()]);
  if (r.rowCount) {
    await forgetEmails(ctx, r.rows[0].email);
    await audit(ctx.db, 'system', 'prelaunch.withdrawn', 'prelaunch_signup', r.rows[0].id);
  }
  return { ok: true };   // same answer either way, so nobody can test which numbers signed up
}

export async function summary(ctx: Ctx) {
  const q = (sql: string) => ctx.db.query(sql).then((r) => r.rows);
  const [byRole, byPlace, last7] = await Promise.all([
    q('SELECT role, count(*)::int AS n, count(email_verified_at)::int AS verified, count(*) FILTER (WHERE marketing_opt_in)::int AS marketing FROM prelaunch_signups GROUP BY role ORDER BY role'),
    q('SELECT role, country, city, count(*)::int AS n FROM prelaunch_signups GROUP BY role, country, city ORDER BY n DESC LIMIT 50'),
    q(`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, role, count(*)::int AS n FROM prelaunch_signups
       WHERE created_at > now() - interval '7 days' GROUP BY 1, 2 ORDER BY 1`),
  ]);
  return { total: byRole.reduce((s, r) => s + r.n, 0), verified: byRole.reduce((s, r) => s + r.verified, 0), byRole, byPlace, last7 };
}

export interface ListQ { role?: Role; country?: string; city?: string; q?: string; verified?: boolean; limit: number; offset: number }
function where(f: Omit<ListQ, 'limit' | 'offset'>) {
  const w: string[] = [], v: unknown[] = [];
  if (f.role) { v.push(f.role); w.push(`role = $${v.length}`); }
  if (f.country) { v.push(f.country.toUpperCase()); w.push(`country = $${v.length}`); }
  if (f.city) { v.push(f.city); w.push(`lower(city) = lower($${v.length})`); }
  if (f.q) { v.push(`%${f.q}%`); w.push(`(first_name || ' ' || last_name || ' ' || phone || ' ' || coalesce(email::text, '')) ILIKE $${v.length}`); }
  if (f.verified !== undefined) w.push(`email_verified_at IS ${f.verified ? 'NOT ' : ''}NULL`);
  return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', v };
}
const COLS = `id, role, first_name AS "firstName", last_name AS "lastName", phone, email, email_verified_at AS "emailVerifiedAt", country, city, locale, details, marketing_opt_in AS "marketing",
  referral_code AS "referralCode", (SELECT count(*)::int FROM prelaunch_signups r WHERE r.referred_by = s.id) AS referrals, source, status, created_at AS "createdAt"`;

export async function list(ctx: Ctx, user: AuthUser, f: ListQ) {
  const { sql, v } = where(f);
  const rows = (await ctx.db.query(`SELECT ${COLS} FROM prelaunch_signups s ${sql} ORDER BY created_at DESC LIMIT ${f.limit} OFFSET ${f.offset}`, v)).rows;
  const total = (await ctx.db.query(`SELECT count(*)::int AS n FROM prelaunch_signups s ${sql}`, v)).rows[0].n;
  await audit(ctx.db, user, 'prelaunch.viewed', 'prelaunch_signup', undefined, { filter: { ...f, q: f.q ? '(search)' : undefined }, rows: rows.length });
  return { total, rows };
}

// A cell starting with = + - @ would run as a formula in Excel: prefix it with '.
const cell = (x: unknown) => { let s = x == null ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

export async function exportCsv(ctx: Ctx, user: AuthUser, f: Omit<ListQ, 'limit' | 'offset'> & { marketingOnly?: boolean }) {
  const { sql, v } = where(f);
  const extra = f.marketingOnly ? `${sql ? ' AND' : 'WHERE'} marketing_opt_in` : '';
  const rows = (await ctx.db.query(`SELECT ${COLS} FROM prelaunch_signups s ${sql}${extra} ORDER BY created_at`, v)).rows;
  await audit(ctx.db, user, 'prelaunch.exported', 'prelaunch_signup', undefined, { filter: { ...f, q: f.q ? '(search)' : undefined }, rows: rows.length });
  const head = ['id', 'role', 'firstName', 'lastName', 'phone', 'email', 'country', 'city', 'locale', 'marketing', 'referralCode', 'referrals', 'status', 'emailVerifiedAt', 'createdAt', 'details', 'source'];
  return [head.join(','), ...rows.map((r) => head.map((h) => cell(r[h] instanceof Date ? r[h].toISOString() : r[h])).join(','))].join('\r\n') + '\r\n';
}

export async function setStatus(ctx: Ctx, user: AuthUser, id: string, status: string) {
  const r = await ctx.db.query('UPDATE prelaunch_signups SET status = $2, updated_at = now() WHERE id = $1 RETURNING id', [id, status]);
  if (!r.rowCount) throw notFound('Sign-up');
  await audit(ctx.db, user, 'prelaunch.status', 'prelaunch_signup', id, { status });
  return { ok: true };
}

export async function remove(ctx: Ctx, user: AuthUser, id: string) {
  const r = await ctx.db.query('DELETE FROM prelaunch_signups WHERE id = $1 RETURNING email', [id]);
  if (!r.rowCount) throw notFound('Sign-up');
  await forgetEmails(ctx, r.rows[0].email);
  await audit(ctx.db, user, 'prelaunch.deleted', 'prelaunch_signup', id);
  return { ok: true };
}
