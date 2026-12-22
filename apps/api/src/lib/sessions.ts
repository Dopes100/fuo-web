/**
 * Ending a sign-in before its access token runs out (access tokens live ACCESS_TOKEN_TTL_S, 15 minutes by default).
 * Every signed-in request and live connection reads two small Redis keys (one round trip):
 *  - auth:device:<family>  this device signed out: its tokens stop working. The person's other devices keep theirs.
 *  - auth:account:<user>   the account after an admin changed its status or roles, or it was deleted: tokens of a
 *                          blocked or deleted account stop working, and a removed role stops counting at once.
 * Both keys only need to outlive the access tokens issued before the change. Open live connections are closed too
 * (every API copy listens on SIGNED_OUT_CHANNEL).
 */
import type { AuthUser, Ctx, Role } from '../context.js';
import { one } from '../db/pool.js';
import { unauthorized } from './errors.js';

export const SIGNED_OUT_CHANNEL = 'auth:signed-out';
const keep = (ctx: Ctx) => ctx.cfg.ACCESS_TOKEN_TTL_S + 60;

/** Signs out devices (refresh-token families) of one person. Call after the session rows are revoked. */
export async function signOutDevices(ctx: Ctx, userId: string, families: string[]) {
  const fams = [...new Set(families.filter(Boolean))];
  if (!fams.length) return;
  const m = ctx.redis.multi();
  for (const f of fams) m.set(`auth:device:${f}`, '1', 'EX', keep(ctx));
  await m.exec();
  for (const f of fams) await ctx.redis.publish(SIGNED_OUT_CHANNEL, JSON.stringify({ userId, family: f }));
}

/** Call after a status or role change is committed: tokens already issued follow the account as it is now. */
export async function accountChanged(ctx: Ctx, userId: string) {
  const u = await one(ctx.db, `SELECT status, deleted_at, array(SELECT role FROM user_roles WHERE user_id = $1 ORDER BY role) AS roles FROM users WHERE id = $1`, [userId]);
  const state = { active: !!u && !u.deleted_at && ['active', 'pending'].includes(u.status), roles: (u?.roles ?? []) as Role[], at: Math.floor(Date.now() / 1000) };
  await ctx.redis.set(`auth:account:${userId}`, JSON.stringify(state), 'EX', keep(ctx));
  await ctx.redis.publish(SIGNED_OUT_CHANNEL, JSON.stringify({ userId, ...state }));
}

/** After the token's signature is checked: refuses signed-out devices and blocked accounts; drops removed roles. */
export async function checkSignedIn(ctx: Ctx, u: AuthUser): Promise<AuthUser> {
  const [device, account] = await ctx.redis.mget(`auth:device:${u.fam ?? u.sid}`, `auth:account:${u.id}`);
  if (device) throw unauthorized('You signed out on this device. Sign in again.');
  if (!account) return u;
  const a = JSON.parse(account) as { active: boolean; roles: Role[]; at?: number };
  // A token issued well after the change already reflects it, and may carry a role added since (e.g. driver).
  if (u.iat && a.at && u.iat > a.at + 5) return u;
  if (!a.active) throw unauthorized('Your session has ended. Sign in again.');
  return { ...u, roles: u.roles.filter((r) => a.roles.includes(r)) };
}
