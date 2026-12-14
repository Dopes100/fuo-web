import argon2 from 'argon2';
import { randomInt, randomUUID } from 'node:crypto';
import type { Ctx, AuthUser, Role } from '../../context.js';
import { one, many, tx, Q } from '../../db/pool.js';
import { badRequest, tooMany, unauthorized, AppError } from '../../lib/errors.js';
import { hmac, randomToken, safeEqualHex, sha256, signAccess } from '../../lib/tokens.js';
import { audit } from '../../lib/audit.js';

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

export async function rolesOf(q: Q, userId: string): Promise<Role[]> {
  return (await many<{ role: Role }>(q, 'SELECT role FROM user_roles WHERE user_id = $1 ORDER BY role', [userId])).map((r) => r.role);
}

async function issueTokens(ctx: Ctx, q: Q, userId: string, opts: { familyId?: string; deviceId?: string | null; ip?: string; ua?: string } = {}) {
  const roles = await rolesOf(q, userId);
  const refresh = randomToken(48);
  const s = await one<{ id: string }>(q,
    `INSERT INTO sessions (user_id, device_id, family_id, refresh_hash, expires_at, ip, user_agent)
     VALUES ($1,$2,$3,$4, now() + $5 * interval '1 day', $6, $7) RETURNING id`,
    [userId, opts.deviceId ?? null, opts.familyId ?? randomUUID(), sha256(refresh), ctx.cfg.REFRESH_TOKEN_TTL_DAYS, opts.ip ?? null, opts.ua ?? null]);
  const user: AuthUser = { id: userId, roles, sid: s!.id };
  return { accessToken: await signAccess(ctx.cfg.JWT_SECRET, ctx.cfg.ACCESS_TOKEN_TTL_S, user), refreshToken: refresh, expiresInS: ctx.cfg.ACCESS_TOKEN_TTL_S, sessionId: s!.id, roles };
}

export interface VerifyInput { challengeId: string; code: string; fullName?: string; signUpAs?: 'rider' | 'driver'; device?: { platform: 'android' | 'ios' | 'web'; label?: string; pushToken?: string } }

export async function verifyOtp(ctx: Ctx, i: VerifyInput, ip: string, ua?: string) {
  return tx(ctx.db, async (c) => {
    const chg = await one(c, 'SELECT * FROM otp_challenges WHERE id = $1 FOR UPDATE', [i.challengeId]);
    if (!chg || chg.consumed_at) throw badRequest('otp_invalid', 'This code is no longer valid. Request a new one.');
    if (new Date(chg.expires_at) < ctx.now()) throw badRequest('otp_expired', 'This code has expired. Request a new one.');
    if (chg.attempts >= chg.max_attempts) throw tooMany('Too many wrong codes. Request a new one.');
    const ok = safeEqualHex(chg.code_hash, hmac(ctx.cfg.OTP_PEPPER, `${chg.phone}:${i.code}`));
    if (!ok) {
      // The attempt is counted in the catch below (this transaction rolls back).
      throw Object.assign(badRequest('otp_wrong', `Wrong code. ${chg.max_attempts - chg.attempts - 1} tries left.`), { commit: true });
    }
    await c.query('UPDATE otp_challenges SET consumed_at = now() WHERE id = $1', [chg.id]);

    let user = await one(c, 'SELECT * FROM users WHERE phone = $1', [chg.phone]);
    let isNew = false;
    if (!user) {
      isNew = true;
      user = await one(c, `INSERT INTO users (phone, full_name, status) VALUES ($1,$2,'active') RETURNING *`, [chg.phone, i.fullName ?? '']);
      await c.query(`INSERT INTO user_roles (user_id, role) VALUES ($1,'rider')`, [user.id]);
      await c.query('INSERT INTO rider_profiles (user_id) VALUES ($1)', [user.id]);
    }
    if (i.signUpAs === 'driver') {
      await c.query(`INSERT INTO user_roles (user_id, role) VALUES ($1,'driver') ON CONFLICT DO NOTHING`, [user.id]);
      await c.query('INSERT INTO driver_profiles (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [user.id]);
    }
    if (['suspended', 'banned'].includes(user.status)) throw new AppError(403, 'account_blocked', 'This account is blocked. Contact FUO support.');
    let deviceId: string | null = null;
    if (i.device) {
      deviceId = (await one(c, 'INSERT INTO devices (user_id, platform, label, push_token) VALUES ($1,$2,$3,$4) RETURNING id',
        [user.id, i.device.platform, i.device.label ?? null, i.device.pushToken ?? null]))!.id;
    }
    const t = await issueTokens(ctx, c, user.id, { deviceId, ip, ua });
    await audit(c, { id: user.id, roles: t.roles, sid: t.sessionId }, isNew ? 'auth.signup' : 'auth.login', 'user', user.id, { method: 'otp' }, ip);
    return { ...t, isNew, user: { id: user.id, phone: user.phone, fullName: user.full_name, status: user.status } };
  }).catch(async (e) => {
    // Wrong-code attempts must be counted even though the transaction rolled back.
    if ((e as any).commit) await ctx.db.query('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = $1', [i.challengeId]);
    throw e;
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

/** Rotate a refresh token. Re-use of an already-rotated token revokes the whole family. */
export async function refresh(ctx: Ctx, token: string, ip: string, ua?: string) {
  return tx(ctx.db, async (c) => {
    const s = await one(c, 'SELECT * FROM sessions WHERE refresh_hash = $1 FOR UPDATE', [sha256(token)]);
    if (!s) throw unauthorized('Sign in again');
    if (s.revoked_at) {
      // Revocation and the audit entry are written in the catch below, after this transaction rolls back.
      throw Object.assign(unauthorized('Sign in again'), { commit: true });
    }
    if (new Date(s.expires_at) < ctx.now()) throw unauthorized('Sign in again');
    const u = await one(c, 'SELECT status FROM users WHERE id = $1', [s.user_id]);
    if (u?.status !== 'active' && u?.status !== 'pending') throw unauthorized('Account is not active');
    const t = await issueTokens(ctx, c, s.user_id, { familyId: s.family_id, deviceId: s.device_id, ip, ua });
    await c.query('UPDATE sessions SET revoked_at = now(), replaced_by = $2 WHERE id = $1', [s.id, t.sessionId]);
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

export async function logout(ctx: Ctx, sid: string) {
  await ctx.db.query('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [sid]);
}

export const hashPassword = (p: string) => argon2.hash(p, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
