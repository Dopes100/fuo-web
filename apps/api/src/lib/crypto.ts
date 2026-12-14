/**
 * Field encryption for the most sensitive data (ID numbers, bank account numbers).
 * AES-256-GCM with a random 12-byte nonce; output "v1.<nonce>.<tag>.<ciphertext>" (base64url).
 * The key comes from DATA_ENCRYPTION_KEY. To rotate: add a v2 key, re-encrypt, then remove v1.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

function key(b64: string) {
  const k = Buffer.from(b64, 'base64');
  if (k.length !== 32) throw new Error('DATA_ENCRYPTION_KEY must be 32 bytes, base64-encoded');
  return k;
}

export function encrypt(b64Key: string, plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(b64Key), iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), enc.toString('base64url')].join('.');
}

export function decrypt(b64Key: string, boxed: string): string {
  const [v, iv, tag, data] = boxed.split('.');
  if (v !== 'v1') throw new Error('Unknown encryption version');
  const d = createDecipheriv('aes-256-gcm', key(b64Key), Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8');
}

/** Keyed hash, so equal values can be matched (duplicate ID on two accounts) without storing them in the clear. */
export const lookupHash = (b64Key: string, value: string) => createHmac('sha256', key(b64Key)).update(value.replace(/\s/g, '').toUpperCase()).digest('hex');

/**
 * South African ID number: YYMMDD SSSS C A Z.
 * SSSS < 5000 = female, >= 5000 = male. C = 0 citizen, 1 permanent resident. Z = Luhn check digit.
 */
export function parseSaId(raw: string, today = new Date()) {
  const id = raw.replace(/\s/g, '');
  if (!/^\d{13}$/.test(id)) return { valid: false as const, reason: 'must_be_13_digits' };
  let sum = 0;
  for (let i = 0; i < 13; i++) {
    let d = Number(id[12 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  if (sum % 10 !== 0) return { valid: false as const, reason: 'check_digit' };
  const yy = Number(id.slice(0, 2)), mm = Number(id.slice(2, 4)), dd = Number(id.slice(4, 6));
  const century = 2000 + yy > today.getFullYear() ? 1900 : 2000;
  const dob = new Date(Date.UTC(century + yy, mm - 1, dd));
  if (dob.getUTCMonth() !== mm - 1 || dob.getUTCDate() !== dd) return { valid: false as const, reason: 'date_of_birth' };
  if (!['0', '1'].includes(id[10])) return { valid: false as const, reason: 'citizenship_digit' };
  return {
    valid: true as const,
    dateOfBirth: dob.toISOString().slice(0, 10),
    gender: Number(id.slice(6, 10)) < 5000 ? 'female' as const : 'male' as const,
    citizen: id[10] === '0',
  };
}

export function ageOn(dob: string, now: Date) {
  const b = new Date(dob);
  let a = now.getUTCFullYear() - b.getUTCFullYear();
  if (now.getUTCMonth() < b.getUTCMonth() || (now.getUTCMonth() === b.getUTCMonth() && now.getUTCDate() < b.getUTCDate())) a--;
  return a;
}
