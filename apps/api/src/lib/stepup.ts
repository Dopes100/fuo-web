/**
 * Step-up verification for sensitive admin actions (large refunds, large payouts, payout-account and
 * commission changes): a fresh 6-digit SMS code to the admin's own phone, exchanged for a one-time token
 * bound to the admin's current session and to the action. The token is sent in the `x-fuo-step-up` header.
 *
 * This is SMS-based step-up, not an authenticator app (TOTP) - that is listed as outstanding work.
 */
import { randomInt } from 'node:crypto';
import type { Ctx, AuthUser } from '../context.js';
import { one, Q } from '../db/pool.js';
import { AppError, badRequest, forbidden, tooMany } from './errors.js';
import { hmac, randomToken, safeEqualHex } from './tokens.js';
import { audit } from './audit.js';

const CODE_TTL_S = 300;
const TOKEN_TTL_S = 600;
export const STEP_UP_HEADER = 'x-fuo-step-up';
export type StepUpAction = 'refund' | 'payout' | 'commission' | 'bank_account' | 'dispute' | 'role' | 'phone' | 'campaign';
const LABEL: Partial<Record<StepUpAction, string>> = { role: 'staff role', phone: 'phone number change', campaign: 'reward campaign change' };

async function bump(ctx: Ctx, k: string, max: number, windowS: number) {
  const n = await ctx.redis.incr(k);
  if (n === 1) await ctx.redis.expire(k, windowS);
  return n <= max;
}

export async function startStepUp(ctx: Ctx, user: AuthUser, action: StepUpAction) {
  if (!(await bump(ctx, `stepup:req:${user.id}`, 5, 900))) throw tooMany('Too many verification codes requested. Wait 15 minutes.');
  const u = await one(ctx.db, 'SELECT phone FROM users WHERE id = $1 AND deleted_at IS NULL', [user.id]);
  if (!u?.phone) throw badRequest('no_phone', 'Add a mobile number to your account to approve this action.');
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const id = randomToken(12);
  await ctx.redis.set(`stepup:code:${id}`, JSON.stringify({ uid: user.id, sid: user.sid, action, h: hmac(ctx.cfg.OTP_PEPPER, `${id}:${code}`), tries: 0 }), 'EX', CODE_TTL_S);
  const sent = await ctx.sms.send(u.phone, `FUO admin approval code: ${code}. It approves one ${LABEL[action] ?? action.replace('_', ' ')} action and expires in 5 minutes. If you did not ask for it, tell security now.`);
  if (!sent.ok) ctx.log.error({ err: sent.error }, 'step-up SMS failed');
  return { challengeId: id, expiresInS: CODE_TTL_S, ...(ctx.cfg.OTP_DEV_ECHO ? { devCode: code } : {}) };
}

export async function finishStepUp(ctx: Ctx, user: AuthUser, challengeId: string, code: string) {
  const k = `stepup:code:${challengeId}`;
  const raw = await ctx.redis.get(k);
  if (!raw) throw badRequest('code_expired', 'That code has expired. Ask for a new one.');
  const c = JSON.parse(raw);
  if (c.uid !== user.id || c.sid !== user.sid) throw forbidden();
  // Tries are counted in one Redis step, so codes sent together cannot get more than 5 checks.
  const tries = await ctx.redis.incr(`${k}:tries`);
  if (tries === 1) await ctx.redis.expire(`${k}:tries`, CODE_TTL_S);
  if (tries > 5) { await ctx.redis.del(k); throw tooMany('Too many wrong codes. Ask for a new one.'); }
  if (!safeEqualHex(c.h, hmac(ctx.cfg.OTP_PEPPER, `${challengeId}:${code}`))) throw badRequest('wrong_code', 'That code is not right.');
  // One code gives one token, even when the right code arrives twice at once.
  if (!(await ctx.redis.del(k))) throw badRequest('code_expired', 'That code has expired. Ask for a new one.');
  const token = randomToken(24);
  await ctx.redis.set(`stepup:tok:${token}`, JSON.stringify({ uid: user.id, sid: user.sid, action: c.action }), 'EX', TOKEN_TTL_S);
  await audit(ctx.db, user, 'admin.step_up', 'user', user.id, { action: c.action });
  return { stepUpToken: token, action: c.action, expiresInS: TOKEN_TTL_S };
}

/** Use (and burn) a step-up token. Throws a 403 with code step_up_required when missing or invalid. */
export async function requireStepUp(ctx: Ctx, user: AuthUser, action: StepUpAction, token?: string | string[]) {
  const t = Array.isArray(token) ? token[0] : token;
  const err = () => new AppError(403, 'step_up_required', 'This action needs extra verification. Request a code, then try again.', { action });
  if (!t) throw err();
  const raw = await ctx.redis.getdel(`stepup:tok:${t}`);
  if (!raw) throw err();
  const s = JSON.parse(raw);
  if (s.uid !== user.id || s.sid !== user.sid || s.action !== action) throw err();
}

/**
 * Step-up for amounts that add up (refunds, driver adjustments): the limit counts what this person did WITHOUT a code in the
 * last 24 hours (same audit action, same direction) plus this amount, so a large amount cannot be sent in small slices.
 * Call it inside the transaction that then writes that audit row with `stepUp` and `cents` in its data; a lock per person
 * and action makes parallel requests wait their turn. Returns true when a code was used.
 */
export async function stepUpForTotal(ctx: Ctx, q: Q, user: AuthUser, o: { action: StepUpAction; kind: string; cents: number; limit: number; token?: string | string[] }) {
  await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`stepup:${user.id}:${o.kind}`]);
  const r = await one(q, `SELECT coalesce(sum(abs((data->>'cents')::bigint)), 0)::bigint AS s FROM audit_log
    WHERE actor_id = $1 AND action = $2 AND created_at > now() - interval '24 hours' AND coalesce((data->>'stepUp')::boolean, false) = false
      AND sign((data->>'cents')::bigint) = sign($3::bigint)`, [user.id, o.kind, o.cents]);
  if (Number(r!.s) + Math.abs(o.cents) <= o.limit) return false;
  await requireStepUp(ctx, user, o.action, o.token);
  return true;
}
