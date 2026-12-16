/**
 * Rider account state, worked out on the server only (the app shows it, it never decides it).
 *
 *   account_suspended            the account is suspended or banned
 *   mobile_verification_pending  no SMS-verified phone number
 *   profile_incomplete           "Tell us about yourself" not finished: the app shows that screen before anything else
 *   identity_unverified          can explore, compare fares and see promotions; cannot request a ride
 *   verification_in_progress     a verification session is open
 *   pending_manual_review        a FUO agent is checking the documents
 *   identity_verified            can book
 *   reverification_required      verified before, but something changed (name, date of birth, phone, staff flag)
 *
 * FUO Women eligibility comes from verified ID data or a confidential staff review, and the market must be switched on.
 * Never from facial appearance: the selfie is only compared with the ID photo by the provider (same person or not).
 */
import type { Q } from '../../db/pool.js';
import { one } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { getSetting } from '../../lib/settings.js';

export type AccountState = 'account_suspended' | 'mobile_verification_pending' | 'profile_incomplete' | 'identity_unverified'
  | 'verification_in_progress' | 'pending_manual_review' | 'identity_verified' | 'reverification_required';

export interface RiderGate { required: boolean; minAge: number }
export async function riderGate(q: Q): Promise<RiderGate> {
  const v = await getSetting<Partial<RiderGate>>(q, 'rider_verification', {});
  return { required: v.required !== false, minAge: Number(v.minAge ?? 18) };
}

export const ACCOUNT_COLS = `u.id, u.status, u.phone, u.phone_verified_at, u.profile_completed_at, u.identity_status, u.identity_verified_at,
  u.id_verified, u.gender, u.gender_verified, u.women_eligibility, u.country, u.deleted_at`;

export function accountState(u: any): AccountState {
  if (['suspended', 'banned'].includes(u.status) || u.deleted_at) return 'account_suspended';
  if (!u.phone || !u.phone_verified_at) return 'mobile_verification_pending';
  if (!u.profile_completed_at) return 'profile_incomplete';
  switch (u.identity_status) {
    case 'verified': return 'identity_verified';
    case 'in_progress': return 'verification_in_progress';
    case 'manual_review': return 'pending_manual_review';
    case 'reverify_required': return 'reverification_required';
    default: return 'identity_unverified';
  }
}

export async function loadAccount(q: Q, userId: string) {
  return one(q, `SELECT ${ACCOUNT_COLS} FROM users u WHERE u.id = $1`, [userId]);
}

export interface WomenView { eligible: boolean; status: string; available: boolean; reason: string | null; message: string | null }

/** Can this rider choose FUO Women? Same answer for the app (to show or hide it) and for booking (to enforce it). */
export async function womenEligibility(q: Q, u: any): Promise<WomenView> {
  const countries = await getSetting<string[]>(q, 'women_service_countries', ['ZA']);
  const available = !u.country || countries.includes(String(u.country).toUpperCase());
  const byId = u.gender === 'female' && u.gender_verified;
  const ok = u.id_verified && u.identity_status === 'verified' && (u.women_eligibility === 'eligible' || (byId && u.women_eligibility !== 'not_eligible'));
  if (!available) return { eligible: false, status: u.women_eligibility, available, reason: 'market', message: 'FUO Women is not available in your country yet. You can choose another ride.' };
  if (ok) return { eligible: true, status: 'eligible', available, reason: null, message: null };
  if (!u.id_verified || u.identity_status !== 'verified')
    return { eligible: false, status: u.women_eligibility, available, reason: 'verify_first', message: 'Verify your identity once to use FUO Women.' };
  if (u.women_eligibility === 'under_review')
    return { eligible: false, status: 'under_review', available, reason: 'under_review', message: 'Your request is being reviewed confidentially. We will let you know.' };
  return { eligible: false, status: u.women_eligibility, available, reason: 'women_only', message: 'FUO Women is for women riders. If this is wrong, you can ask for a confidential review.' };
}

const BLOCK: Record<Exclude<AccountState, 'identity_verified'>, [number, string, string]> = {
  account_suspended: [403, 'account_blocked', 'This account is suspended. Contact FUO Support.'],
  mobile_verification_pending: [403, 'phone_unverified', 'Confirm your mobile number first.'],
  profile_incomplete: [403, 'profile_incomplete', 'Tell us about yourself first.'],
  identity_unverified: [403, 'identity_required', 'Verify your identity once before your first ride.'],
  verification_in_progress: [403, 'identity_required', 'Finish verifying your identity to book this ride.'],
  pending_manual_review: [403, 'verification_pending', 'A FUO agent is checking your documents. You can book as soon as you are verified.'],
  reverification_required: [403, 'reverification_required', 'Please verify your identity again before your next ride.'],
};

/** Used by booking: throws unless the rider may request a ride. Quotes only need a completed profile. */
export async function requireRiderState(q: Q, userId: string, need: 'quote' | 'book') {
  const gate = await riderGate(q);
  if (!gate.required) return;
  const u = await loadAccount(q, userId);
  const s = accountState(u);
  if (s === 'identity_verified') return;
  if (need === 'quote' && !['account_suspended', 'mobile_verification_pending', 'profile_incomplete'].includes(s)) return;
  const [status, code, msg] = BLOCK[s];
  throw new AppError(status, code, msg, { accountState: s });
}
