import argon2 from 'argon2';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import type { Ctx, AuthUser, Role } from '../../context.js';
import { one, many, tx, Q } from '../../db/pool.js';
import { badRequest, tooMany, unauthorized, AppError } from '../../lib/errors.js';
import { hmac, randomToken, safeEqualHex, sha256, signAccess } from '../../lib/tokens.js';
import { encrypt, decrypt } from '../../lib/crypto.js';
import { signOutDevices } from '../../lib/sessions.js';
import { audit } from '../../lib/audit.js';
import { notify } from '../../lib/notify.js';
import { queueEmail } from '../email/outbox.js';
import { SignJWT, jwtVerify } from 'jose';
import type { IdProvider } from '../../providers/identity.js';

const OTP_TTL_S = 300;

/** Fixed-window rate limit in Redis. Returns true if allowed. */
export async function allow(ctx: Ctx, key: string, max: number, windowS: number): Promise<boolean> {
  const k = `rl:${key}`;
  const n = await ctx.redis.incr(k);
  if (n === 1) await ctx.redis.expire(k, windowS);
  return n <= max;
}

export async function requestOtp(ctx: Ctx, phone: string, ip: string) {
  if (!(await allow(ctx, `otp:phone:${phone}`, 3, 600))) throw tooMany('Too many codes requested for this number. Wait 10 minutes.');
  if (!(await allow(ctx, `otp:ip:${ip}`, 20, 3600))) throw tooMany();
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const ch = await one<{ id: string }>(ctx.db,
    `INSERT INTO otp_challenges (phone, purpose, code_hash, expires_at, ip) VALUES ($1,'login',$2, now() + $3 * interval '1 second', $4) RETURNING id`,
    [phone, hmac(ctx.cfg.OTP_PEPPER, `${phone}:${code}`), OTP_TTL_S, ip]);
  const sent = await ctx.sms.send(phone, `Your FUO code is ${code}. It expires in 5 minutes. FUO will never ask you for this code.`);
  if (!sent.ok) ctx.log.error({ phone: phone.slice(0, 6) + '…', err: sent.error }, 'OTP SMS failed');
  return { challengeId: ch!.id, expiresInS: OTP_TTL_S, ...(ctx.cfg.OTP_DEV_ECHO ? { devCode: code } : {}) };
}

/**
 * Sign-in code by email, for people who already have an account with that email. The code signs in to that account
 * (the challenge carries the account's phone). The answer is the same whether or not the email is known, so nobody
 * can use this to find out who has a FUO account: for an unknown email the challenge can never be passed.
 * Only a verified address signs in (verified with the link sent to it, or by Apple/Google): an address typed into
 * a profile is not proof that the account owns it.
 */
export async function requestEmailOtp(ctx: Ctx, email: string, ip: string) {
  const e = email.trim().toLowerCase();
  if (!(await allow(ctx, `otp:email:${e}`, 3, 600))) throw tooMany('Too many codes requested for this email. Wait 10 minutes.');
  if (!(await allow(ctx, `otp:ip:${ip}`, 20, 3600))) throw tooMany();
  const u = await one(ctx.db, `SELECT u.id, u.phone FROM users u WHERE u.email = $1 AND u.email_verified_at IS NOT NULL AND u.phone IS NOT NULL AND u.status IN ('active','pending')`, [e]);
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const ch = await one<{ id: string }>(ctx.db,
    `INSERT INTO otp_challenges (phone, purpose, code_hash, expires_at, ip) VALUES ($1,'login',$2, now() + $3 * interval '1 second', $4) RETURNING id`,
    [u?.phone ?? '', u ? hmac(ctx.cfg.OTP_PEPPER, `${u.phone}:${code}`) : randomToken(32), OTP_TTL_S, ip]);
  if (u) {
    await queueEmail(ctx.db, { userId: u.id, to: e, subject: `Your FUO code: ${code}`, validForS: OTP_TTL_S,
      html: `<p>Your FUO sign-in code is <b style="font-size:20px;letter-spacing:3px">${code}</b>.</p><p>It expires in 5 minutes. FUO will never ask you for this code.</p>` });
  }
  return { challengeId: ch!.id, expiresInS: OTP_TTL_S, sentTo: 'email' as const, ...(ctx.cfg.OTP_DEV_ECHO && u ? { devCode: code } : {}) };
}

export async function rolesOf(q: Q, userId: string): Promise<Role[]> {
  return (await many<{ role: Role }>(q, 'SELECT role FROM user_roles WHERE user_id = $1 ORDER BY role', [userId])).map((r) => r.role);
}

async function issueTokens(ctx: Ctx, q: Q, userId: string, opts: { familyId?: string; deviceId?: string | null; ip?: string; ua?: string } = {}) {
  const roles = await rolesOf(q, userId);
  const refresh = randomToken(48);
  const familyId = opts.familyId ?? randomUUID();
  const s = await one<{ id: string }>(q,
    `INSERT INTO sessions (user_id, device_id, family_id, refresh_hash, expires_at, ip, user_agent)
     VALUES ($1,$2,$3,$4, now() + $5 * interval '1 day', $6, $7) RETURNING id`,
    [userId, opts.deviceId ?? null, familyId, sha256(refresh), ctx.cfg.REFRESH_TOKEN_TTL_DAYS, opts.ip ?? null, opts.ua ?? null]);
  const user: AuthUser = { id: userId, roles, sid: s!.id, fam: familyId };
  return { accessToken: await signAccess(ctx.cfg.JWT_SECRET, ctx.cfg.ACCESS_TOKEN_TTL_S, user), refreshToken: refresh, expiresInS: ctx.cfg.ACCESS_TOKEN_TTL_S, sessionId: s!.id, roles };
}

export interface VerifyInput { challengeId: string; code: string; linkToken?: string; fullName?: string; signUpAs?: 'rider' | 'driver'; device?: { platform: 'android' | 'ios' | 'web'; label?: string; pushToken?: string; installId?: string } }

export async function verifyOtp(ctx: Ctx, i: VerifyInput, ip: string, ua?: string) {
  // Checked before the code is used up, so an expired Apple/Google link doesn't waste the SMS code.
  const link = i.linkToken ? await readLinkToken(ctx, i.linkToken) : null;
  // Each check first takes one of the challenge's tries in a single statement, so codes sent together
  // never get more than max_attempts checks.
  const chg = await one(ctx.db, `UPDATE otp_challenges SET attempts = attempts + 1
    WHERE id = $1 AND purpose = 'login' AND consumed_at IS NULL AND expires_at >= $2 AND attempts < max_attempts RETURNING *`, [i.challengeId, ctx.now()]);
  if (!chg) {
    const was = await one(ctx.db, `SELECT consumed_at, expires_at FROM otp_challenges WHERE id = $1 AND purpose = 'login'`, [i.challengeId]);
    if (!was || was.consumed_at) throw badRequest('otp_invalid', 'This code is no longer valid. Request a new one.');
    if (new Date(was.expires_at) < ctx.now()) throw badRequest('otp_expired', 'This code has expired. Request a new one.');
    throw tooMany('Too many wrong codes. Request a new one.');
  }
  if (!safeEqualHex(chg.code_hash, hmac(ctx.cfg.OTP_PEPPER, `${chg.phone}:${i.code}`)))
    throw badRequest('otp_wrong', `Wrong code. ${chg.max_attempts - chg.attempts} tries left.`);
  return tx(ctx.db, async (c) => {
    const used = await c.query('UPDATE otp_challenges SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL', [chg.id]);
    if (!used.rowCount) throw badRequest('otp_invalid', 'This code is no longer valid. Request a new one.');

    if (!chg.phone) throw badRequest('otp_wrong', 'Wrong code.');
    let user = await one(c, 'SELECT * FROM users WHERE phone = $1', [chg.phone]);
    let isNew = false;
    if (!user) {
      isNew = true;
      user = await one(c, `INSERT INTO users (phone, full_name, status, phone_verified_at) VALUES ($1,$2,'active',now()) RETURNING *`, [chg.phone, i.fullName ?? link?.name ?? '']);
      await c.query(`INSERT INTO user_roles (user_id, role) VALUES ($1,'rider')`, [user.id]);
      await c.query('INSERT INTO rider_profiles (user_id) VALUES ($1)', [user.id]);
    }
    if (i.signUpAs === 'driver') {
      await c.query(`INSERT INTO user_roles (user_id, role) VALUES ($1,'driver') ON CONFLICT DO NOTHING`, [user.id]);
      await c.query('INSERT INTO driver_profiles (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [user.id]);
    }
    if (['suspended', 'banned'].includes(user.status)) throw new AppError(403, 'account_blocked', 'This account is blocked. Contact FUO support.');
    if (!isNew && await isStaffAccount(c, user.id)) throw passwordRequired();
    if (link) await linkIdentity(c, user, link, ip);
    if (!user.phone_verified_at) await c.query('UPDATE users SET phone_verified_at = now() WHERE id = $1', [user.id]);
    const deviceId = i.device ? await saveDevice(c, user.id, i.device, !isNew) : null;
    const t = await issueTokens(ctx, c, user.id, { deviceId, ip, ua });
    await audit(c, { id: user.id, roles: t.roles, sid: t.sessionId }, isNew ? 'auth.signup' : 'auth.login', 'user', user.id, { method: link ? `otp+${link.provider}` : 'otp' }, ip);
    return { ...t, isNew, user: { id: user.id, phone: user.phone, fullName: user.full_name, status: user.status } };
  });
}

/**
 * Admin accounts and accounts with a staff password sign in with the password only. An SMS or emailed code, or
 * Apple/Google, is not enough on its own: the admin step-up code goes to the same phone.
 */
async function isStaffAccount(q: Q, userId: string) {
  return !!(await one(q, `SELECT 1 FROM users u WHERE u.id = $1 AND (EXISTS (SELECT 1 FROM credentials c WHERE c.user_id = u.id)
    OR EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'admin'))`, [userId]));
}
const passwordRequired = () => new AppError(403, 'password_required', 'This is a FUO staff account. Sign in with your email and password.');

/** Remembers the app install. A sign-in from a new install on an account that has others gets a notice. */
async function saveDevice(c: Q, userId: string, d: NonNullable<VerifyInput['device']>, warnIfNew: boolean) {
  if (d.installId) {
    const ex = await one(c, 'SELECT id FROM devices WHERE user_id = $1 AND install_id = $2', [userId, d.installId]);
    if (ex) {
      await c.query('UPDATE devices SET last_seen_at = now(), push_token = coalesce($2, push_token), label = coalesce($3, label) WHERE id = $1', [ex.id, d.pushToken ?? null, d.label ?? null]);
      return ex.id as string;
    }
    const others = await one(c, 'SELECT count(*)::int AS n FROM devices WHERE user_id = $1 AND install_id IS NOT NULL', [userId]);
    if (warnIfNew && others!.n > 0) await notify(c, userId, { template: 'new_device', title: 'New sign-in to your FUO account',
      body: `Your account was signed in on ${d.label ?? `a new ${d.platform} device`}. If this was not you, contact FUO Support now.` });
  }
  return (await one(c, 'INSERT INTO devices (user_id, platform, label, push_token, install_id) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [userId, d.platform, d.label ?? null, d.pushToken ?? null, d.installId ?? null]))!.id as string;
}

// ---- Sign in with Apple / Google ----------------------------------------------------------------------------
// The phone number stays the account's anchor: the first Apple/Google sign-in asks for the phone code once, then links.

interface LinkClaims { provider: IdProvider; subject: string; email: string | null; emailVerified: boolean; name: string | null }
const LINK_AUD = 'fuo-link';
const secretKey = (s: string) => new TextEncoder().encode(s);

async function makeLinkToken(ctx: Ctx, l: LinkClaims) {
  return new SignJWT({ ...l }).setProtectedHeader({ alg: 'HS256' }).setIssuer('fuo-api').setAudience(LINK_AUD)
    .setIssuedAt(Math.floor(ctx.now().getTime() / 1000)).setExpirationTime(Math.floor(ctx.now().getTime() / 1000) + 15 * 60).sign(secretKey(ctx.cfg.JWT_SECRET));
}
async function readLinkToken(ctx: Ctx, token: string): Promise<LinkClaims> {
  try {
    const { payload } = await jwtVerify(token, secretKey(ctx.cfg.JWT_SECRET), { issuer: 'fuo-api', audience: LINK_AUD, algorithms: ['HS256'], currentDate: ctx.now() });
    return payload as unknown as LinkClaims;
  } catch {
    throw badRequest('link_expired', 'Your Apple or Google sign-in has expired. Start again.');
  }
}

async function linkIdentity(c: Q, user: any, l: LinkClaims, ip: string) {
  const other = await one(c, 'SELECT user_id FROM user_identities WHERE provider = $1 AND subject = $2', [l.provider, l.subject]);
  if (other && other.user_id !== user.id) throw new AppError(409, 'identity_in_use', `This ${l.provider === 'apple' ? 'Apple ID' : 'Google account'} is already linked to another FUO account.`);
  const mine = await one(c, 'SELECT subject FROM user_identities WHERE user_id = $1 AND provider = $2', [user.id, l.provider]);
  if (mine && mine.subject !== l.subject) throw new AppError(409, 'identity_other', `This FUO account is already linked to a different ${l.provider === 'apple' ? 'Apple ID' : 'Google account'}.`);
  if (!mine) await c.query('INSERT INTO user_identities (user_id, provider, subject, email) VALUES ($1,$2,$3,$4)', [user.id, l.provider, l.subject, l.email]);
  // Fill in the name and a verified email only where the account has none, and only if no other account uses that email.
  if (!user.full_name && l.name) await c.query('UPDATE users SET full_name = $2 WHERE id = $1', [user.id, l.name]);
  if (!user.email && l.email && l.emailVerified)
    await c.query('UPDATE users SET email = $2, email_verified_at = now() WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM users WHERE email = $2)', [user.id, l.email]);
  else if (user.email && l.email && l.emailVerified && String(user.email).toLowerCase() === l.email.toLowerCase())
    await c.query('UPDATE users SET email_verified_at = coalesce(email_verified_at, now()) WHERE id = $1', [user.id]);
  if (!mine) await audit(c, null, 'auth.identity_linked', 'user', user.id, { provider: l.provider }, ip);
}

export function providers(ctx: Ctx) {
  // web: public client IDs the website needs to show its own Google / Apple buttons (not secrets). Null when not set up.
  return { apple: ctx.idp.enabled('apple'), google: ctx.idp.enabled('google'),
    web: { googleClientId: ctx.idp.enabled('google') ? ctx.cfg.WEB_GOOGLE_CLIENT_ID ?? null : null, appleServicesId: ctx.idp.enabled('apple') ? ctx.cfg.WEB_APPLE_SERVICES_ID ?? null : null } };
}

export interface SocialInput { provider: IdProvider; idToken: string; nonce?: string; fullName?: string; signUpAs?: 'rider' | 'driver'; device?: VerifyInput['device'] }

export async function socialSignIn(ctx: Ctx, i: SocialInput, ip: string, ua?: string) {
  if (!ctx.idp.enabled(i.provider)) throw new AppError(503, 'provider_off', `${i.provider === 'apple' ? 'Apple' : 'Google'} sign-in is not available yet. Use your phone number.`);
  if (!(await allow(ctx, `social:ip:${ip}`, 30, 3600))) throw tooMany();
  let id;
  try { id = await ctx.idp.verify(i.provider, i.idToken, i.nonce); } catch { throw unauthorized('We could not confirm that sign-in. Try again.'); }
  const linked = await one(ctx.db, `SELECT u.* FROM user_identities x JOIN users u ON u.id = x.user_id WHERE x.provider = $1 AND x.subject = $2`, [id.provider, id.subject]);
  if (!linked) {
    // First time with this Apple/Google account: confirm a phone number once (POST /v1/auth/otp/request + verify with linkToken).
    // Name and email (where the provider shares them) prefill the sign-up form. Nothing is merged by email.
    return { needsPhone: true as const, linkToken: await makeLinkToken(ctx, { ...id, name: i.fullName ?? null }),
      profile: { fullName: i.fullName ?? null, email: id.emailVerified ? id.email : null } };
  }
  if (['suspended', 'banned'].includes(linked.status)) throw new AppError(403, 'account_blocked', 'This account is blocked. Contact FUO support.');
  if (await isStaffAccount(ctx.db, linked.id)) throw passwordRequired();
  // New-device check: once an account has a known app install, Apple/Google sign-in from any other install
  // (or with no install id) also needs the SMS code sent to the account's phone.
  const installs = await many(ctx.db, 'SELECT install_id FROM devices WHERE user_id = $1 AND install_id IS NOT NULL', [linked.id]);
  const known = !!i.device?.installId && installs.some((d) => d.install_id === i.device!.installId);
  if (installs.length && !known && linked.phone) {
    const ch = await requestOtp(ctx, linked.phone, ip);
    await audit(ctx.db, null, 'auth.new_device_challenge', 'user', linked.id, { method: id.provider }, ip);
    return { needsPhone: false as const, needsCode: true as const, reason: 'new_device', phoneHint: `•••${String(linked.phone).slice(-3)}`, ...ch };
  }
  return tx(ctx.db, async (c) => {
    if (i.signUpAs === 'driver') {
      await c.query(`INSERT INTO user_roles (user_id, role) VALUES ($1,'driver') ON CONFLICT DO NOTHING`, [linked.id]);
      await c.query('INSERT INTO driver_profiles (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [linked.id]);
    }
    await c.query('UPDATE user_identities SET last_used_at = now() WHERE provider = $1 AND subject = $2', [id.provider, id.subject]);
    const deviceId = i.device ? await saveDevice(c, linked.id, i.device, false) : null;
    const t = await issueTokens(ctx, c, linked.id, { deviceId, ip, ua });
    await audit(c, { id: linked.id, roles: t.roles, sid: t.sessionId }, 'auth.login', 'user', linked.id, { method: id.provider }, ip);
    return { needsPhone: false as const, ...t, isNew: false, user: { id: linked.id, phone: linked.phone, fullName: linked.full_name, status: linked.status } };
  });
}

const MAX_FAILS = 5, LOCK_MIN = 15;

export async function passwordLogin(ctx: Ctx, email: string, password: string, ip: string, ua?: string) {
  const u = await one(ctx.db, `SELECT u.id, u.status, c.password_hash, c.failed_attempts, c.locked_until
    FROM users u JOIN credentials c ON c.user_id = u.id WHERE u.email = $1`, [email]);
  // Same error for unknown email and wrong password (no account enumeration).
  const fail = unauthorized('Email or password is incorrect');
  if (!u) { await argon2.hash('timing-equaliser'); throw fail; }
  if (u.locked_until && new Date(u.locked_until) > ctx.now()) throw tooMany(`Account locked after ${MAX_FAILS} wrong passwords. Try again in ${LOCK_MIN} minutes.`);
  if (!(await argon2.verify(u.password_hash, password))) {
    await ctx.db.query(`UPDATE credentials SET failed_attempts = failed_attempts + 1,
      locked_until = CASE WHEN failed_attempts + 1 >= $2 THEN now() + $3 * interval '1 minute' ELSE locked_until END WHERE user_id = $1`, [u.id, MAX_FAILS, LOCK_MIN]);
    await audit(ctx.db, null, 'auth.password_failed', 'user', u.id, {}, ip);
    throw fail;
  }
  if (u.status !== 'active') throw new AppError(403, 'account_blocked', 'This account is not active');
  await ctx.db.query('UPDATE credentials SET failed_attempts = 0, locked_until = NULL WHERE user_id = $1', [u.id]);
  const t = await issueTokens(ctx, ctx.db, u.id, { ip, ua });
  await audit(ctx.db, { id: u.id, roles: t.roles, sid: t.sessionId }, 'auth.login', 'user', u.id, { method: 'password' }, ip);
  return t;
}

/** A refresh sent again this soon (its answer was lost on a weak signal) gets the same answer. */
const REFRESH_RETRY_S = 60;
const retryKey = (token: string) => `auth:refresh-answer:${sha256(token)}`;
// The answer is stored encrypted with a key made from the old refresh token, so Redis never holds a usable token.
const retryLock = (token: string) => createHash('sha256').update(`fuo-refresh-answer:${token}`).digest('base64');

async function lostAnswer(ctx: Ctx, c: Q, s: any, token: string) {
  if (!s.replaced_by) return null;
  // Only while the new refresh token from that answer has not been used yet (or signed out).
  const unused = await one(c, `SELECT 1 FROM sessions WHERE id = $1 AND revoked_at IS NULL AND $2::timestamptz > now() - $3 * interval '1 second'`,
    [s.replaced_by, s.revoked_at, REFRESH_RETRY_S]);
  const box = unused ? await ctx.redis.get(retryKey(token)) : null;
  if (!box) return null;
  try { return JSON.parse(decrypt(retryLock(token), box)); } catch { return null; }
}

/** Rotate a refresh token. Re-use of an already-rotated token revokes the whole family. */
export async function refresh(ctx: Ctx, token: string, ip: string, ua?: string) {
  return tx(ctx.db, async (c) => {
    const s = await one(c, 'SELECT * FROM sessions WHERE refresh_hash = $1 FOR UPDATE', [sha256(token)]);
    if (!s) throw unauthorized('Sign in again');
    if (s.revoked_at) {
      const again = await lostAnswer(ctx, c, s, token);
      if (again) return again;
      // Revocation and the audit entry are written in the catch below, after this transaction rolls back.
      throw Object.assign(unauthorized('Sign in again'), { commit: true });
    }
    if (new Date(s.expires_at) < ctx.now()) throw unauthorized('Sign in again');
    const u = await one(c, 'SELECT status FROM users WHERE id = $1', [s.user_id]);
    if (u?.status !== 'active' && u?.status !== 'pending') throw unauthorized('Account is not active');
    const t = await issueTokens(ctx, c, s.user_id, { familyId: s.family_id, deviceId: s.device_id, ip, ua });
    await c.query('UPDATE sessions SET revoked_at = now(), replaced_by = $2 WHERE id = $1', [s.id, t.sessionId]);
    // Saved before COMMIT, so a retry waiting on this row's lock finds it.
    await ctx.redis.set(retryKey(token), encrypt(retryLock(token), JSON.stringify(t)), 'EX', REFRESH_RETRY_S);
    return t;
  }).catch(async (e) => {
    if ((e as any).commit) {
      const s = await one(ctx.db, 'SELECT family_id, user_id FROM sessions WHERE refresh_hash = $1', [sha256(token)]);
      if (s) {
        await ctx.db.query('UPDATE sessions SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL', [s.family_id]);
        await audit(ctx.db, null, 'auth.refresh_reuse_detected', 'user', s.user_id, { family: s.family_id }, ip);
      }
    }
    throw e;
  });
}

/** Sign out this device: its refresh token and its access tokens stop working now. Other devices stay signed in. */
export async function logout(ctx: Ctx, user: AuthUser) {
  const r = await ctx.db.query(`UPDATE sessions SET revoked_at = now() WHERE family_id = (SELECT family_id FROM sessions WHERE id = $1)
    AND revoked_at IS NULL RETURNING family_id`, [user.sid]);
  await signOutDevices(ctx, user.id, [user.fam ?? user.sid, ...r.rows.map((x) => x.family_id as string)]);
}

export const hashPassword = (p: string) => argon2.hash(p, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
