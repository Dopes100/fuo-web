/**
 * Pre-launch sign-ups from the website (drivers, riders, partners).
 * Public: sign up, withdraw. Staff: summary, list, CSV export, delete. Every staff read of personal data is audited.
 * The form proves nothing about who owns a phone number, so a second form with a number already on the list changes
 * nothing and gets the same kind of answer as a new sign-up (never the first person's referral code).
 */
import { randomBytes } from 'node:crypto';
import type { AuthUser, Ctx } from '../../context.js';
import { audit } from '../../lib/audit.js';
import { notFound } from '../../lib/errors.js';

export const CONSENT_VERSION = 'prelaunch-2026-12';
export type Role = 'driver' | 'rider' | 'partner';
export interface SignupIn {
  role: Role; firstName: string; lastName: string; phone: string; email?: string | null; country: string; city: string;
  locale?: string; consent: true; marketing?: boolean; referralCode?: string | null; website?: string;
  details?: Record<string, unknown>; utm?: Record<string, string>;
}

const code = () => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; return [...randomBytes(7)].map((b) => a[b % a.length]).join(''); };

export async function signup(ctx: Ctx, b: SignupIn) {
  // Bots fill the hidden "website" field. Answer as if it worked and store nothing.
  if (b.website) return { ok: true, referralCode: code(), already: false };
  const ref = b.referralCode ? (await ctx.db.query('SELECT id FROM prelaunch_signups WHERE referral_code = $1', [b.referralCode.toUpperCase()])).rows[0]?.id ?? null : null;
  for (let i = 0; i < 5; i++) {
    const r = await ctx.db.query(
      `INSERT INTO prelaunch_signups (role, first_name, last_name, phone, email, country, city, locale, details, consent_version, marketing_opt_in, referral_code, referred_by, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (role, phone) DO NOTHING
       RETURNING referral_code`,
      [b.role, b.firstName, b.lastName, b.phone, b.email || null, b.country.toUpperCase(), b.city, b.locale ?? 'en', b.details ?? {}, CONSENT_VERSION,
        !!b.marketing, code(), ref, b.utm ?? {}],
    ).catch((e) => { if (e.code === '23505' && /referral_code/.test(e.constraint ?? '')) return null; throw e; });
    if (r) {
      const already = !r.rows.length;
      ctx.log.info({ role: b.role, country: b.country, already }, 'prelaunch signup');
      // Already on the list: answer as if it worked (like a new sign-up), store nothing, show a code that is not theirs.
      // Changes go through Contact us; the person who signed up can still withdraw with their own code.
      if (already) return { ok: true, referralCode: code(), already: false };
      return { ok: true, referralCode: r.rows[0].referral_code as string, already: false };
    }
  }
  throw new Error('could not make a referral code');
}

/** Self-service: remove my sign-up. Needs the phone number and the referral code we showed after signing up. */
export async function withdraw(ctx: Ctx, phone: string, referralCode: string) {
  const r = await ctx.db.query('DELETE FROM prelaunch_signups WHERE phone = $1 AND referral_code = $2 RETURNING id', [phone, referralCode.toUpperCase()]);
  if (r.rowCount) await audit(ctx.db, 'system', 'prelaunch.withdrawn', 'prelaunch_signup', r.rows[0].id);
  return { ok: true };   // same answer either way, so nobody can test which numbers signed up
}

export async function summary(ctx: Ctx) {
  const q = (sql: string) => ctx.db.query(sql).then((r) => r.rows);
  const [byRole, byPlace, last7] = await Promise.all([
    q('SELECT role, count(*)::int AS n, count(*) FILTER (WHERE marketing_opt_in)::int AS marketing FROM prelaunch_signups GROUP BY role ORDER BY role'),
    q('SELECT role, country, city, count(*)::int AS n FROM prelaunch_signups GROUP BY role, country, city ORDER BY n DESC LIMIT 50'),
    q(`SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day, role, count(*)::int AS n FROM prelaunch_signups
       WHERE created_at > now() - interval '7 days' GROUP BY 1, 2 ORDER BY 1`),
  ]);
  return { total: byRole.reduce((s, r) => s + r.n, 0), byRole, byPlace, last7 };
}

export interface ListQ { role?: Role; country?: string; city?: string; q?: string; limit: number; offset: number }
function where(f: Omit<ListQ, 'limit' | 'offset'>) {
  const w: string[] = [], v: unknown[] = [];
  if (f.role) { v.push(f.role); w.push(`role = $${v.length}`); }
  if (f.country) { v.push(f.country.toUpperCase()); w.push(`country = $${v.length}`); }
  if (f.city) { v.push(f.city); w.push(`lower(city) = lower($${v.length})`); }
  if (f.q) { v.push(`%${f.q}%`); w.push(`(first_name || ' ' || last_name || ' ' || phone || ' ' || coalesce(email::text, '')) ILIKE $${v.length}`); }
  return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', v };
}
const COLS = `id, role, first_name AS "firstName", last_name AS "lastName", phone, email, country, city, locale, details, marketing_opt_in AS "marketing",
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
  const head = ['id', 'role', 'firstName', 'lastName', 'phone', 'email', 'country', 'city', 'locale', 'marketing', 'referralCode', 'referrals', 'status', 'createdAt', 'details', 'source'];
  return [head.join(','), ...rows.map((r) => head.map((h) => cell(h === 'createdAt' ? new Date(r[h]).toISOString() : r[h])).join(','))].join('\r\n') + '\r\n';
}

export async function setStatus(ctx: Ctx, user: AuthUser, id: string, status: string) {
  const r = await ctx.db.query('UPDATE prelaunch_signups SET status = $2, updated_at = now() WHERE id = $1 RETURNING id', [id, status]);
  if (!r.rowCount) throw notFound('Sign-up');
  await audit(ctx.db, user, 'prelaunch.status', 'prelaunch_signup', id, { status });
  return { ok: true };
}

export async function remove(ctx: Ctx, user: AuthUser, id: string) {
  const r = await ctx.db.query('DELETE FROM prelaunch_signups WHERE id = $1 RETURNING id', [id]);
  if (!r.rowCount) throw notFound('Sign-up');
  await audit(ctx.db, user, 'prelaunch.deleted', 'prelaunch_signup', id);
  return { ok: true };
}
