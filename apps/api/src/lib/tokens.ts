import { SignJWT, jwtVerify } from 'jose';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AuthUser, Role } from '../context.js';

const key = (secret: string) => new TextEncoder().encode(secret);

export async function signAccess(secret: string, ttlS: number, u: AuthUser): Promise<string> {
  return new SignJWT({ roles: u.roles, sid: u.sid, ...(u.fam ? { fam: u.fam } : {}) })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(u.id).setIssuer('fuo-api').setAudience('fuo-apps')
    .setIssuedAt().setExpirationTime(`${ttlS}s`).sign(key(secret));
}

export async function verifyAccess(secret: string, token: string): Promise<AuthUser> {
  const { payload } = await jwtVerify(token, key(secret), { issuer: 'fuo-api', audience: 'fuo-apps', algorithms: ['HS256'] });
  return { id: String(payload.sub), roles: (payload.roles as Role[]) ?? [], sid: String(payload.sid ?? ''), ...(payload.fam ? { fam: String(payload.fam) } : {}),
    ...(typeof payload.iat === 'number' ? { iat: payload.iat } : {}) };
}

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const hmac = (pepper: string, s: string) => createHmac('sha256', pepper).update(s).digest('hex');
export function safeEqualHex(a: string, b: string) {
  const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}
