/**
 * "Tell us about yourself", FUO Women reviews and changing the account's phone number.
 *
 *  - The profile must be completed before the rider uses the app (Apple and Google sign-in included).
 *  - Date of birth: riders must meet the minimum age for an independent account (platform setting, default 18).
 *  - Gender: chosen once on this screen. Later changes go through a respectful, confidential Support review,
 *    so repeated edits cannot be used to get into FUO Women.
 *  - After identity verification, a change of legal name or date of birth asks for verification again.
 */
import { randomInt } from 'node:crypto';
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { AppError, badRequest, conflict, forbidden, notFound, tooMany } from '../../lib/errors.js';
import { ageOn } from '../../lib/crypto.js';
import { hmac, safeEqualHex } from '../../lib/tokens.js';
import { audit } from '../../lib/audit.js';
import { notify } from '../../lib/notify.js';
import { requireStepUp } from '../../lib/stepup.js';
import { signOutDevices } from '../../lib/sessions.js';
import type { Q } from '../../db/pool.js';
import { allow } from '../auth/service.js';
import { accountState, loadAccount, riderGate, womenEligibility } from './state.js';

export type ProfileGender = 'female' | 'male' | 'non_binary' | 'self_describe' | 'undisclosed';
export interface ProfileInput {
  firstName: string; middleName?: string | null; lastName: string; dateOfBirth: string;
  gender: ProfileGender; genderDescription?: string | null; country: string; email: string;
  acceptTerms: true; acknowledgePrivacy: true; termsVersion: string;
}

const iso = (d: any) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const norm = (s?: string | null) => (s ?? '').trim().replace(/\s+/g, ' ');

export async function saveProfile(ctx: Ctx, user: AuthUser, p: ProfileInput) {
  const dob = p.dateOfBirth;
  const d = new Date(`${dob}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.getTime() > ctx.now().getTime()) throw badRequest('date_of_birth', 'Enter a valid date of birth');
  const age = ageOn(dob, ctx.now());
  if (age > 120) throw badRequest('date_of_birth', 'Enter a valid date of birth');
  const { minAge } = await riderGate(ctx.db);
  if (age < minAge) throw badRequest('age', `You must be ${minAge} or older to have your own FUO account. A parent or guardian can add you to their family.`);
  if (p.gender === 'self_describe' && !norm(p.genderDescription)) throw badRequest('gender_description', 'Tell us how you describe your gender, or choose another option');
  let emailChanged = false;
  const view = await tx(ctx.db, async (c) => {
    const u = await one(c, `SELECT * FROM users WHERE id = $1 FOR UPDATE`, [user.id]);
    if (!u) throw notFound('User');
    // Never merged with another account because the email matches.
    emailChanged = await setEmail(c, user.id, p.email);
    const genderChanged = u.gender !== p.gender && !(u.gender === 'undisclosed' && !u.profile_completed_at);
    if (genderChanged && u.gender_verified) throw badRequest('gender_locked', 'Your gender was confirmed during verification. Contact FUO Support to change it.');
    if (genderChanged && u.profile_completed_at)
      throw badRequest('gender_change_support', 'To change your gender, ask for a confidential review. Our Support team will help you.');

    const names = { first: norm(p.firstName), middle: norm(p.middleName) || null, last: norm(p.lastName) };
    const full = [names.first, names.middle, names.last].filter(Boolean).join(' ');
    // Risk-based re-verification: legal name or date of birth changed after the ID was checked.
    const verified = u.identity_status === 'verified';
    const legalChange = verified && u.profile_completed_at &&
      ((u.date_of_birth && iso(u.date_of_birth) !== dob) || (u.first_name && norm(u.first_name).toLowerCase() !== names.first.toLowerCase())
        || (u.last_name && norm(u.last_name).toLowerCase() !== names.last.toLowerCase()));
    await c.query(`UPDATE users SET first_name = $2, middle_name = $3, last_name = $4, full_name = $5, date_of_birth = $6, gender = $7,
        gender_description = $8, country = $9, profile_completed_at = coalesce(profile_completed_at, $10)
      WHERE id = $1`, [user.id, names.first, names.middle, names.last, full, dob, p.gender, p.gender === 'self_describe' ? norm(p.genderDescription) : null,
      p.country.toUpperCase(), ctx.now()]);
    if (legalChange) {
      await c.query(`UPDATE users SET identity_status = 'reverify_required', id_verified = false WHERE id = $1`, [user.id]);
      await audit(c, user, 'identity.reverify_required', 'user', user.id, { reason: 'profile_changed' });
    }
    for (const kind of ['terms', 'privacy'])
      await c.query('INSERT INTO consents (user_id, kind, version, granted) VALUES ($1,$2,$3,true)', [user.id, kind, p.termsVersion]);
    await audit(c, user, u.profile_completed_at ? 'profile.updated' : 'profile.completed', 'user', user.id, { country: p.country.toUpperCase() });
    return accountView(ctx, c, user.id);
  });
  if (emailChanged) await sendEmailCode(ctx, user.id);
  return view;
}

// ---------- Email address: a way to sign in only once confirmed ----------
const EMAIL_CODE_S = 1800;

/**
 * Puts an email address on the account. An address another account has confirmed is refused (accounts are never
 * merged by email). An address nobody has confirmed belongs to no one yet: it moves to this account, so a person cannot
 * be locked out of their own address. A new address is unconfirmed until the code sent to it is entered.
 * Returns true when the address changed.
 */
export async function setEmail(q: Q, userId: string, email: string) {
  const e = email.trim().toLowerCase();
  const cur = await one(q, 'SELECT email FROM users WHERE id = $1', [userId]);
  if (cur?.email && String(cur.email).toLowerCase() === e) return false;
  const other = await one(q, 'SELECT id, email_verified_at, phone FROM users WHERE email = $1 AND id <> $2 FOR UPDATE', [e, userId]);
  if (other && (other.email_verified_at || !other.phone))
    throw conflict('email_in_use', 'This email is used by another FUO account. Use a different email, or sign in to that account.');
  if (other) await q.query('UPDATE users SET email = NULL WHERE id = $1', [other.id]);
  await q.query('UPDATE users SET email = $2, email_verified_at = NULL WHERE id = $1', [userId, e]);
  return true;
}

/** Sends a 6-digit code to the account's unconfirmed email address. */
export async function sendEmailCode(ctx: Ctx, userId: string) {
  const u = await one(ctx.db, 'SELECT email, email_verified_at FROM users WHERE id = $1', [userId]);
  if (!u?.email) throw badRequest('no_email', 'Add an email address to your profile first');
  if (u.email_verified_at) return { sentTo: 'email' as const, alreadyConfirmed: true };
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const k = `email:code:${userId}`;
  await ctx.redis.multi().set(k, JSON.stringify({ email: u.email, h: hmac(ctx.cfg.OTP_PEPPER, `${userId}:${u.email}:${code}`) }), 'EX', EMAIL_CODE_S)
    .del(`${k}:tries`).exec();
  await ctx.db.query('INSERT INTO email_outbox (user_id, to_email, subject, html) VALUES ($1,$2,$3,$4)', [userId, u.email, `Confirm your email for FUO: ${code}`,
    `<p>Your code to confirm this email for your FUO account is <b style="font-size:20px;letter-spacing:3px">${code}</b>.</p><p>It expires in 30 minutes. If you did not add this email to a FUO account, you can ignore this message.</p>`]);
  return { sentTo: 'email' as const, expiresInS: EMAIL_CODE_S, ...(ctx.cfg.OTP_DEV_ECHO ? { devCode: code } : {}) };
}

export async function requestEmailCode(ctx: Ctx, user: AuthUser) {
  if (!(await allow(ctx, `emailcode:${user.id}`, 3, 600))) throw tooMany('Too many codes requested. Wait 10 minutes.');
  return sendEmailCode(ctx, user.id);
}

export async function confirmEmail(ctx: Ctx, user: AuthUser, code: string) {
  const k = `email:code:${user.id}`;
  const raw = await ctx.redis.get(k);
  if (!raw) throw badRequest('code_expired', 'That code has expired. Ask for a new one.');
  const c = JSON.parse(raw) as { email: string; h: string };
  // Tries are counted in one Redis step, so codes sent together cannot get more than 5 checks.
  const tries = await ctx.redis.incr(`${k}:tries`);
  if (tries === 1) await ctx.redis.expire(`${k}:tries`, EMAIL_CODE_S);
  if (tries > 5) { await ctx.redis.del(k); throw tooMany('Too many wrong codes. Ask for a new one.'); }
  if (!safeEqualHex(c.h, hmac(ctx.cfg.OTP_PEPPER, `${user.id}:${c.email}:${code}`))) throw badRequest('wrong_code', 'That code is not right.');
  await ctx.redis.del(k, `${k}:tries`);
  const r = await ctx.db.query('UPDATE users SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1 AND email = $2', [user.id, c.email]);
  if (!r.rowCount) throw badRequest('email_changed', 'The email on your account changed after the code was sent. Ask for a new code.');
  await audit(ctx.db, user, 'account.email_confirmed', 'user', user.id);
  return { email: c.email, confirmed: true };
}

/** What GET /v1/me adds: the profile fields, the account state and the FUO Women answer. */
export async function accountView(ctx: Ctx, q: any, userId: string) {
  const u = await loadAccount(q, userId);
  const p = await one(q, `SELECT first_name, middle_name, last_name, date_of_birth, gender_description, profile_completed_at FROM users WHERE id = $1`, [userId]);
  const state = accountState(u);
  const gate = await riderGate(q);
  return {
    profile: { firstName: p!.first_name, middleName: p!.middle_name, lastName: p!.last_name, dateOfBirth: iso(p!.date_of_birth),
      gender: u!.gender, genderDescription: p!.gender_description, country: u!.country, completedAt: p!.profile_completed_at },
    accountState: state,
    canBook: !gate.required || state === 'identity_verified',
    identity: { status: u!.identity_status, verified: state === 'identity_verified', verifiedAt: u!.identity_verified_at, badge: state === 'identity_verified' },
    women: await womenEligibility(q, u),
    rules: { minAge: gate.minAge, verificationRequired: gate.required },
  };
}

// ---------- FUO Women: confidential review ----------
export async function requestWomenReview(ctx: Ctx, user: AuthUser, r: { kind: 'appeal' | 'gender_correction'; requestedGender?: ProfileGender; note?: string }) {
  if (r.kind === 'gender_correction' && !r.requestedGender) throw badRequest('requested_gender', 'Choose the gender that should be on your account');
  return tx(ctx.db, async (c) => {
    const u = await one(c, 'SELECT id, gender, identity_status FROM users WHERE id = $1 FOR UPDATE', [user.id]);
    if (await one(c, `SELECT 1 FROM women_reviews WHERE user_id = $1 AND status = 'open'`, [user.id])) throw conflict('review_open', 'You already have a review in progress');
    const n = await one(c, `SELECT count(*)::int AS n FROM women_reviews WHERE user_id = $1 AND created_at > $2::timestamptz - interval '365 days'`, [user.id, ctx.now()]);
    if (n!.n >= 3) throw tooMany('You have asked for several reviews this year. Contact FUO Support and we will help you.');
    if (r.kind === 'appeal' && u!.identity_status !== 'verified') throw badRequest('verify_first', 'Verify your identity first, then ask for a review.');
    const w = await one(c, `INSERT INTO women_reviews (user_id, kind, requested_gender, note) VALUES ($1,$2,$3,$4) RETURNING id, kind, status, created_at`,
      [user.id, r.kind, r.requestedGender ?? null, r.note ?? null]);
    await c.query(`UPDATE users SET women_eligibility = 'under_review' WHERE id = $1 AND women_eligibility <> 'eligible'`, [user.id]);
    await audit(c, user, 'women.review_requested', 'women_review', w!.id, { kind: r.kind });
    return { ...w, message: 'Thank you. A trained FUO agent will review this confidentially and let you know.' };
  });
}

export const myWomenReviews = (ctx: Ctx, user: AuthUser) =>
  many(ctx.db, 'SELECT id, kind, requested_gender, status, decision_note, created_at, decided_at FROM women_reviews WHERE user_id = $1 ORDER BY created_at DESC', [user.id]);

/** Staff see the request, verification status and history only. Never ID numbers, photos or a guess from a face. */
export const womenReviewQueue = (ctx: Ctx) => many(ctx.db, `SELECT w.id, w.user_id, u.first_name, w.kind, w.requested_gender, w.note, w.created_at,
    u.identity_status, u.gender AS current_gender, u.gender_verified, u.gender_changes,
    (SELECT count(*) FROM women_reviews x WHERE x.user_id = w.user_id)::int AS reviews_total
  FROM women_reviews w JOIN users u ON u.id = w.user_id WHERE w.status = 'open' ORDER BY w.created_at`);

export async function decideWomenReview(ctx: Ctx, staff: AuthUser, id: string, approve: boolean, note?: string) {
  return tx(ctx.db, async (c) => {
    const w = await one(c, 'SELECT * FROM women_reviews WHERE id = $1 FOR UPDATE', [id]);
    if (!w) throw notFound('Review');
    if (w.status !== 'open') throw conflict('decided', 'Already decided');
    if (w.user_id === staff.id) throw forbidden('You cannot decide your own review');
    await c.query(`UPDATE women_reviews SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1`, [id, approve ? 'approved' : 'declined', staff.id, note ?? null]);
    if (w.kind === 'gender_correction' && approve) {
      await c.query(`UPDATE users SET gender = $2, gender_verified = true, gender_changes = gender_changes + 1, gender_description = NULL,
          women_eligibility = CASE WHEN $2 = 'female' AND identity_status = 'verified' THEN 'eligible' ELSE 'none' END WHERE id = $1`, [w.user_id, w.requested_gender]);
    } else if (w.kind === 'appeal') {
      await c.query(`UPDATE users SET women_eligibility = $2 WHERE id = $1`, [w.user_id, approve ? 'eligible' : 'not_eligible']);
    } else {
      await c.query(`UPDATE users SET women_eligibility = 'none' WHERE id = $1 AND women_eligibility = 'under_review'`, [w.user_id]);
    }
    await notify(c, w.user_id, { template: 'women_review', title: 'Your review is complete',
      body: approve ? 'Thank you for your patience. Your account has been updated.' : 'We could not approve your request this time. Open Help for details and next steps.' });
    await audit(c, staff, approve ? 'women.review_approved' : 'women.review_declined', 'women_review', id, { kind: w.kind });
    return { id, status: approve ? 'approved' : 'declined' };
  });
}

// ---------- Changing the account's phone number ----------
export async function requestPhoneChange(ctx: Ctx, user: AuthUser, phone: string, ip: string, stepUp?: string | string[]) {
  // An admin's phone receives the step-up codes, so moving it needs a code sent to the current phone first.
  if (user.roles.includes('admin')) await requireStepUp(ctx, user, 'phone', stepUp);
  if (!(await allow(ctx, `otp:phone:${phone}`, 3, 600))) throw tooMany('Too many codes requested for this number. Wait 10 minutes.');
  if (!(await allow(ctx, `phonechange:${user.id}`, 5, 86400))) throw tooMany();
  if (await one(ctx.db, 'SELECT 1 FROM users WHERE phone = $1', [phone])) throw conflict('phone_in_use', 'This number is used by another FUO account.');
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const ch = await one(ctx.db, `INSERT INTO otp_challenges (phone, purpose, code_hash, expires_at, ip) VALUES ($1,'verify_phone',$2, $3::timestamptz + interval '5 minutes', $4) RETURNING id`,
    [phone, hmac(ctx.cfg.OTP_PEPPER, `${user.id}:${phone}:${code}`), ctx.now(), ip]);
  await ctx.sms.send(phone, `Your FUO code to confirm this number is ${code}. FUO will never ask you for this code.`);
  return { challengeId: ch!.id, expiresInS: 300, ...(ctx.cfg.OTP_DEV_ECHO ? { devCode: code } : {}) };
}

export async function confirmPhoneChange(ctx: Ctx, user: AuthUser, challengeId: string, code: string) {
  let others: string[] = [];
  const out = await tx(ctx.db, async (c) => {
    const ch = await one(c, `SELECT * FROM otp_challenges WHERE id = $1 AND purpose = 'verify_phone' FOR UPDATE`, [challengeId]);
    if (!ch || ch.consumed_at) throw badRequest('otp_invalid', 'This code is no longer valid. Request a new one.');
    if (new Date(ch.expires_at) < ctx.now()) throw badRequest('otp_expired', 'This code has expired. Request a new one.');
    if (ch.attempts >= ch.max_attempts) throw tooMany('Too many wrong codes. Request a new one.');
    if (!safeEqualHex(ch.code_hash, hmac(ctx.cfg.OTP_PEPPER, `${user.id}:${ch.phone}:${code}`)))
      throw Object.assign(badRequest('otp_wrong', `Wrong code. ${ch.max_attempts - ch.attempts - 1} tries left.`), { commit: true });
    await c.query('UPDATE otp_challenges SET consumed_at = now() WHERE id = $1', [ch.id]);
    const old = await one(c, 'SELECT phone, identity_status FROM users WHERE id = $1 FOR UPDATE', [user.id]);
    if (await one(c, 'SELECT 1 FROM users WHERE phone = $1 AND id <> $2', [ch.phone, user.id])) throw conflict('phone_in_use', 'This number is used by another FUO account.');
    // A new number is a takeover risk: a verified rider confirms their identity again before the next ride.
    await c.query(`UPDATE users SET phone = $2, phone_verified_at = now(),
        identity_status = CASE WHEN identity_status = 'verified' THEN 'reverify_required' ELSE identity_status END,
        id_verified = CASE WHEN identity_status = 'verified' THEN false ELSE id_verified END WHERE id = $1`, [user.id, ch.phone]);
    // Other devices are signed out (this device stays signed in).
    others = (await c.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL
      AND family_id IS DISTINCT FROM (SELECT family_id FROM sessions WHERE id = $2) RETURNING family_id`, [user.id, user.sid])).rows.map((r) => r.family_id);
    await audit(c, user, 'account.phone_changed', 'user', user.id, { from: old?.phone ? `•••${String(old.phone).slice(-3)}` : null, to: `•••${ch.phone.slice(-3)}` });
    if (old?.phone) await ctx.sms.send(old.phone, 'The phone number on your FUO account was changed. If this was not you, contact FUO Support now.');
    return { phone: ch.phone, reverificationRequired: old?.identity_status === 'verified' };
  }).catch(async (e) => {
    if ((e as any).commit) await ctx.db.query('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = $1', [challengeId]);
    throw e;
  });
  await signOutDevices(ctx, user.id, others);
  return out;
}

/** Staff: ask a rider to verify again (risk signal, report, suspected account sharing). */
export async function flagReverify(ctx: Ctx, staff: AuthUser, userId: string, reason: string) {
  const r = await ctx.db.query(`UPDATE users SET identity_status = 'reverify_required', id_verified = false WHERE id = $1 AND identity_status = 'verified'`, [userId]);
  if (!r.rowCount) throw new AppError(409, 'not_verified', 'This account is not verified');
  await notify(ctx.db, userId, { template: 'reverify', title: 'Please verify your identity again', body: 'For your safety, please confirm your identity before your next ride. It takes about a minute.' });
  await audit(ctx.db, staff, 'identity.reverify_required', 'user', userId, { reason });
  return { userId, identityStatus: 'reverify_required' };
}
