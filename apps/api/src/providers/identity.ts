/**
 * Checks Apple and Google ID tokens (the signed proof the phone gets after "Continue with Apple/Google").
 * The token's signature is checked against the provider's published keys, and its audience must be one of
 * FUO's own client IDs, so a token made for another app is refused. Nothing here trusts the app's word.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { createHash } from 'node:crypto';
import type { Config } from '../config.js';

export type IdProvider = 'apple' | 'google';
export interface VerifiedIdentity { provider: IdProvider; subject: string; email: string | null; emailVerified: boolean }
export interface IdTokenVerifier {
  enabled(p: IdProvider): boolean;
  verify(p: IdProvider, idToken: string, nonce?: string): Promise<VerifiedIdentity>;
}

const ISSUERS: Record<IdProvider, string[]> = {
  apple: ['https://appleid.apple.com'],
  google: ['https://accounts.google.com', 'accounts.google.com'],
};
const JWKS_URLS: Record<IdProvider, string> = {
  apple: 'https://appleid.apple.com/auth/keys',
  google: 'https://www.googleapis.com/oauth2/v3/certs',
};
const list = (s?: string) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

export class OidcVerifier implements IdTokenVerifier {
  private keys: Partial<Record<IdProvider, JWTVerifyGetKey>> = {};
  constructor(private audiences: Record<IdProvider, string[]>, keys?: Partial<Record<IdProvider, JWTVerifyGetKey>>) {
    if (keys) this.keys = keys;
  }
  enabled(p: IdProvider) { return this.audiences[p].length > 0; }
  async verify(p: IdProvider, idToken: string, nonce?: string): Promise<VerifiedIdentity> {
    if (!this.enabled(p)) throw Object.assign(new Error(`${p} sign-in is not set up`), { code: 'provider_off' });
    const getKey = this.keys[p] ??= createRemoteJWKSet(new URL(JWKS_URLS[p]));
    const { payload } = await jwtVerify(idToken, getKey, { issuer: ISSUERS[p], audience: this.audiences[p], algorithms: ['RS256', 'ES256'] });
    if (!payload.sub) throw new Error('token has no subject');
    if (nonce !== undefined) {
      const got = String(payload.nonce ?? '');
      const hashed = createHash('sha256').update(nonce).digest('hex');
      if (got !== nonce && got !== hashed) throw new Error('nonce mismatch');
    }
    const ev = payload.email_verified;
    return { provider: p, subject: String(payload.sub), email: typeof payload.email === 'string' ? payload.email.toLowerCase() : null, emailVerified: ev === true || ev === 'true' };
  }
}

export function createIdVerifier(cfg: Config): IdTokenVerifier {
  return new OidcVerifier({ apple: list(cfg.APPLE_CLIENT_IDS), google: list(cfg.GOOGLE_CLIENT_IDS) });
}
