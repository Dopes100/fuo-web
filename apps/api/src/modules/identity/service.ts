/**
 * Identity (prototype: "Sign-in verification + security centre").
 *  - Riders and drivers verify once: ID number (or passport) + photo of the document + selfie.
 *  - SA ID numbers are checked locally (check digit, date of birth, gender digits) before the provider is called.
 *  - The number is stored encrypted; a keyed hash finds the same ID on two accounts (fraud flag, staff review).
 *  - A passed check sets id_verified and gender_verified (from the ID number), which women-only rides rely on.
 *  - Staff see only the last 3 digits.
 * Also: push devices, POPIA consents, "download my data" and "delete my account".
 */
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { encrypt, lookupHash, parseSaId, ageOn } from '../../lib/crypto.js';
import { audit } from '../../lib/audit.js';
import { notify } from '../../lib/notify.js';
import { accountChanged } from '../../lib/sessions.js';
import { requireUpload, removeStored } from '../uploads/service.js';
import { accountState, loadAccount, riderGate, womenEligibility } from './state.js';
import { enrol, forfeitForDeletedAccount } from '../rewards/service.js';

export interface VerifyRequest { idType: 'sa_id' | 'passport'; idNumber: string; documentKey: string; selfieKey: string; gender?: 'female' | 'male'; sessionId?: string }

export async function submitVerification(ctx: Ctx, user: AuthUser, r: VerifyRequest) {
  const u = await one(ctx.db, 'SELECT full_name, first_name, last_name, date_of_birth, id_verified FROM users WHERE id = $1', [user.id]);
  if (u!.id_verified) throw conflict('already_verified', 'You are already verified');
  if (await one(ctx.db, `SELECT 1 FROM identity_documents WHERE user_id = $1 AND status IN ('pending','review')`, [user.id]))
    throw conflict('in_review', 'Your documents are being checked');
  // Only an SA ID number carries a gender. A gender sent by the app (e.g. with a passport) is never recorded as read from
  // the ID: FUO Women for passport holders goes through the confidential women review instead.
  let dob: string | null = null, gender: string | null = null;
  if (r.idType === 'sa_id') {
    const p = parseSaId(r.idNumber, ctx.now());
    if (!p.valid) throw badRequest('id_number', 'That ID number is not valid. Check all 13 digits.');
    dob = p.dateOfBirth; gender = p.gender;
  } else if (!/^[A-Z0-9]{6,12}$/i.test(r.idNumber.replace(/\s/g, ''))) throw badRequest('id_number', 'Enter the passport number as printed');
  const minAge = (await riderGate(ctx.db)).minAge;
  if (dob && ageOn(dob, ctx.now()) < minAge) throw badRequest('age', 'You must be 18 or older to use FUO on your own. Ask a parent to add you to their family.');
  await requireUpload(ctx, r.documentKey, user.id, ['id_document']);
  await requireUpload(ctx, r.selfieKey, user.id, ['selfie']);

  const key = ctx.cfg.DATA_ENCRYPTION_KEY;
  const number = r.idNumber.replace(/\s/g, '').toUpperCase();
  const hash = lookupHash(key, `${r.idType}:${number}`);
  const dup = await one(ctx.db, `SELECT user_id FROM identity_documents WHERE number_hash = $1 AND user_id <> $2 AND status = 'passed' LIMIT 1`, [hash, user.id]);
  const [firstName, ...rest] = (u!.full_name || '').split(' ');
  // The date of birth on the ID must match the one the rider entered; if not, a person checks it.
  const profileDob = u!.date_of_birth ? new Date(u!.date_of_birth).toISOString().slice(0, 10) : null;
  const dobMismatch = !!(dob && profileDob && dob !== profileDob);
  const session = r.sessionId ? await one(ctx.db, `SELECT id, status, expires_at, liveness FROM verification_sessions WHERE id = $1 AND user_id = $2`, [r.sessionId, user.id]) : null;
  if (r.sessionId && (!session || session.status !== 'started' || new Date(session.expires_at) < ctx.now()))
    throw badRequest('session_expired', 'This verification session has ended. Start again.');
  const res = dup ? { status: 'review' as const, reason: 'duplicate_id_number', reference: 'fraud-check' }
    : dobMismatch ? { status: 'review' as const, reason: 'date_of_birth_mismatch', reference: 'profile-check' }
    : await ctx.kyc.verify({ userId: user.id, idType: r.idType, idNumber: number, firstName, lastName: rest.join(' '), dateOfBirth: dob ?? undefined, hasSelfie: true, hasDocument: true });

  const gone: string[] = [];
  const doc = await tx(ctx.db, async (c) => {
    const d = await one(c, `INSERT INTO identity_documents (user_id, id_type, number_enc, number_hash, number_last3, date_of_birth, gender_from_id, document_key, selfie_key, status, reason)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, status, reason`,
      [user.id, r.idType, encrypt(key, number), hash, number.slice(-3), dob, gender, r.documentKey, r.selfieKey, res.status, res.reason ?? null]);
    await c.query(`INSERT INTO verification_checks (user_id, provider, kind, status, score, reference, result) VALUES ($1,$2,'id_number',$3,$4,$5,$6)`,
      [user.id, dup ? 'fuo' : ctx.kyc.name, res.status, (res as any).faceMatch ?? null, res.reference, { reason: res.reason ?? null, duplicateOf: dup?.user_id ?? null }]);
    // Liveness: the mock provider does not run a real liveness check, so it is recorded as simulated, never as passed.
    if (session) {
      await c.query(`UPDATE verification_sessions SET status = $2, document_id = $3, reference = $4, finished_at = now(),
          liveness = coalesce(liveness, $5) WHERE id = $1`,
        [session.id, res.status === 'passed' ? 'passed' : res.status === 'review' ? 'review' : 'failed', d!.id, res.reference, ctx.kyc.name === 'mock' ? 'simulated' : 'not_run']);
      if (ctx.kyc.name === 'mock') await c.query(`INSERT INTO verification_checks (user_id, provider, kind, status, reference, result) VALUES ($1,'mock','liveness','passed',$2,$3)`,
        [user.id, res.reference, { simulated: true, note: 'Test mode: no real liveness check was run' }]);
    }
    if (dup) await c.query('UPDATE users SET promo_hold = true WHERE id = $1', [user.id]);
    if (res.status === 'passed') {
      await markVerified(c, user.id, gender); gone.push(...await deleteMedia(c, d!.id));
      // Founding Riders: a verified rider gets their reward in the same transaction, if a campaign is active and has room.
      await enrol(c, ctx.now(), user.id);
    }
    else if (res.status === 'review') await c.query(`UPDATE users SET identity_status = 'manual_review' WHERE id = $1`, [user.id]);
    else { await setUnverified(c, user.id); gone.push(...await deleteMedia(c, d!.id)); }
    await audit(c, user, 'identity.submitted', 'identity_document', d!.id, { status: res.status, reason: res.reason, duplicate: !!dup });
    return d!;
  });
  await removeStored(ctx, gone);
  return { id: doc.id, status: doc.status, message: doc.status === 'passed' ? 'You are verified.' : doc.status === 'review' ? 'Thanks. A FUO agent will check your documents, usually within an hour.' : 'We could not verify you. Check your photos and try again.' };
}

/**
 * A passed check. The gender on the ID is applied only where the rider has not chosen one on "Tell us about yourself":
 * a rider who chose non-binary, self-described or prefer-not-to-say keeps that choice (gender_verified stays false).
 * FUO Women eligibility follows from a verified female ID unless a review already decided it.
 */
async function markVerified(c: any, userId: string, gender: string | null) {
  await c.query(`UPDATE users SET id_verified = true, identity_status = 'verified', identity_verified_at = now(),
      gender = CASE WHEN profile_completed_at IS NULL THEN coalesce($2, gender) ELSE gender END,
      gender_verified = ($2::text IS NOT NULL AND (profile_completed_at IS NULL OR gender = $2)),
      women_eligibility = CASE WHEN women_eligibility IN ('eligible','not_eligible','under_review') THEN women_eligibility
        WHEN $2 = 'female' AND (profile_completed_at IS NULL OR gender = 'female') THEN 'eligible' ELSE 'none' END
    WHERE id = $1`, [userId, gender]);
}
async function setUnverified(c: any, userId: string) {
  await c.query(`UPDATE users SET identity_status = CASE WHEN identity_verified_at IS NOT NULL THEN 'reverify_required' ELSE 'unverified' END WHERE id = $1`, [userId]);
}
/**
 * Retention: once a decision is made, the selfie and ID photos are deleted. Only the outcome and the masked number stay.
 * Returns the storage keys; the caller deletes the files once its transaction has committed.
 */
async function deleteMedia(c: any, docId: string): Promise<string[]> {
  const d = await one(c, 'SELECT document_key, selfie_key FROM identity_documents WHERE id = $1', [docId]);
  const keys = [d?.document_key, d?.selfie_key].filter(Boolean);
  if (keys.length) await c.query(`UPDATE uploads SET status = 'deleted' WHERE key = ANY($1)`, [keys]);
  await c.query('UPDATE identity_documents SET document_key = NULL, selfie_key = NULL, media_deleted_at = now() WHERE id = $1', [docId]);
  return keys;
}

// ---------- Verification sessions (live selfie + liveness + ID) ----------
const SESSION_MIN = 15;
export async function startSession(ctx: Ctx, user: AuthUser) {
  const u = await loadAccount(ctx.db, user.id);
  if (u!.id_verified && u!.identity_status === 'verified') throw conflict('already_verified', 'You are already verified');
  if (u!.identity_status === 'manual_review') throw conflict('in_review', 'Your documents are being checked');
  if (!(await one(ctx.db, `SELECT 1 FROM users WHERE id = $1 AND profile_completed_at IS NOT NULL`, [user.id])) && (await riderGate(ctx.db)).required)
    throw badRequest('profile_incomplete', 'Tell us about yourself first.');
  await ctx.db.query(`UPDATE verification_sessions SET status = 'expired', finished_at = now() WHERE user_id = $1 AND status = 'started'`, [user.id]);
  const sdk = ctx.kyc.name !== 'mock';
  const s = await one(ctx.db, `INSERT INTO verification_sessions (user_id, provider, mode, expires_at) VALUES ($1,$2,$3, $4::timestamptz + interval '${SESSION_MIN} minutes')
    RETURNING id, provider, mode, expires_at`, [user.id, ctx.kyc.name, sdk ? 'sdk' : 'capture', ctx.now().toISOString()]);
  await ctx.db.query(`UPDATE users SET identity_status = 'in_progress' WHERE id = $1 AND identity_status IN ('unverified','reverify_required')`, [user.id]);
  await audit(ctx.db, user, 'identity.session_started', 'verification_session', s!.id, { provider: ctx.kyc.name });
  return { sessionId: s!.id, provider: s!.provider, mode: s!.mode, expiresAt: s!.expires_at,
    // What the app collects. A live selfie alone is never proof of identity: an ID number and document are always needed.
    steps: ['selfie', 'id_number', 'id_document'], acceptedDocuments: ['sa_id', 'passport'],
    liveness: sdk ? 'provider' : 'simulated',
    testMode: !sdk, note: sdk ? null : 'Test mode: liveness and face match are simulated until a verification provider is connected.' };
}

/** "Do this later": an open session is closed and the rider goes back to exploring. */
export async function cancelSession(ctx: Ctx, user: AuthUser) {
  await ctx.db.query(`UPDATE verification_sessions SET status = 'expired', finished_at = now() WHERE user_id = $1 AND status = 'started'`, [user.id]);
  await ctx.db.query(`UPDATE users SET identity_status = CASE WHEN identity_verified_at IS NOT NULL THEN 'reverify_required' ELSE 'unverified' END
    WHERE id = $1 AND identity_status = 'in_progress'`, [user.id]);
  return { ok: true };
}

/** Assisted verification: for riders who cannot use the camera flow. A FUO agent contacts them. */
export async function requestAssisted(ctx: Ctx, user: AuthUser, r: { reason: string; message?: string }) {
  const open = await one(ctx.db, `SELECT s.id, t.ref FROM verification_sessions s JOIN support_tickets t ON t.id = s.ticket_id WHERE s.user_id = $1 AND s.mode = 'assisted' AND s.status = 'requested'`, [user.id]);
  if (open) return { ticketRef: open.ref, status: 'requested', message: 'We already have your request. A FUO agent will contact you.' };
  return tx(ctx.db, async (c) => {
    const t = await one(c, `INSERT INTO support_tickets (user_id, as_role, category, subject, priority) VALUES ($1,'rider','verification',$2,2) RETURNING id, ref`,
      [user.id, 'Help with identity verification']);
    await c.query('INSERT INTO ticket_messages (ticket_id, author_id, body) VALUES ($1,$2,$3)', [t!.id, user.id, `Reason: ${r.reason}${r.message ? `\n${r.message}` : ''}`]);
    await c.query(`INSERT INTO verification_sessions (user_id, provider, mode, status, ticket_id, expires_at) VALUES ($1,'fuo','assisted','requested',$2, now() + interval '14 days')`, [user.id, t!.id]);
    await audit(c, user, 'identity.assisted_requested', 'support_ticket', t!.id, { reason: r.reason });
    return { ticketRef: t!.ref, status: 'requested', message: 'Thanks. A FUO agent will contact you to verify your identity with you.' };
  });
}

export async function myVerification(ctx: Ctx, user: AuthUser) {
  const u = await loadAccount(ctx.db, user.id);
  const last = await one(ctx.db, `SELECT id, id_type, number_last3, status, reason, created_at FROM identity_documents WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [user.id]);
  const assisted = await one(ctx.db, `SELECT t.ref FROM verification_sessions s JOIN support_tickets t ON t.id = s.ticket_id WHERE s.user_id = $1 AND s.mode = 'assisted' AND s.status = 'requested'`, [user.id]);
  return { verified: u!.id_verified && u!.identity_status === 'verified', genderVerified: u!.gender_verified, identityStatus: u!.identity_status,
    accountState: accountState(u), verifiedAt: u!.identity_verified_at, latest: last, assistedTicket: assisted?.ref ?? null, provider: ctx.kyc.name, testMode: ctx.kyc.name === 'mock' };
}

// ---------- Staff review ----------
export const reviewQueue = (ctx: Ctx) => many(ctx.db, `SELECT d.id, d.user_id, u.full_name, d.id_type, '•••' || d.number_last3 AS id_number, d.date_of_birth, d.gender_from_id,
    d.status, d.reason, d.document_key, d.selfie_key, d.created_at,
    (SELECT count(*) FROM identity_documents x WHERE x.number_hash = d.number_hash AND x.user_id <> d.user_id)::int AS same_id_on_other_accounts
  FROM identity_documents d JOIN users u ON u.id = d.user_id WHERE d.status IN ('pending','review') ORDER BY d.created_at`);

export async function decide(ctx: Ctx, staff: AuthUser, id: string, approve: boolean, note?: string) {
  const gone: string[] = [];
  const out = await tx(ctx.db, async (c) => {
    const d = await one(c, 'SELECT * FROM identity_documents WHERE id = $1 FOR UPDATE', [id]);
    if (!d) throw notFound('Verification');
    if (!['pending', 'review'].includes(d.status)) throw conflict('decided', 'Already decided');
    if (d.user_id === staff.id) throw forbidden('You cannot approve your own documents');
    await c.query(`UPDATE identity_documents SET status = $2, reason = coalesce($3, reason), decided_by = $4, decided_at = now() WHERE id = $1`, [id, approve ? 'passed' : 'failed', note ?? null, staff.id]);
    if (approve) await markVerified(c, d.user_id, d.gender_from_id); else await setUnverified(c, d.user_id);
    // A rejected duplicate stays on promo hold; an approved one is released.
    if (approve) await c.query('UPDATE users SET promo_hold = false WHERE id = $1', [d.user_id]);
    // Founding Riders: one reward per person, so an approved second account with the same ID number gets none.
    if (approve) await enrol(c, ctx.now(), d.user_id);
    gone.push(...await deleteMedia(c, id));
    await notify(c, d.user_id, { template: 'identity_decided', title: approve ? 'You are verified' : 'Verification not approved',
      body: approve ? 'Your ID and selfie were approved. Thanks for keeping FUO safe.' : `We could not approve your documents${note ? `: ${note}` : ''}. You can try again in the app.` });
    await audit(c, staff, approve ? 'identity.approved' : 'identity.rejected', 'identity_document', id, { note });
    return { id, status: approve ? 'passed' : 'failed' };
  });
  await removeStored(ctx, gone);
  return out;
}

// ---------- Devices (push) ----------
export async function registerDevice(ctx: Ctx, user: AuthUser, r: { platform: 'android' | 'ios' | 'web'; pushToken?: string | null; label?: string }) {
  if (r.pushToken) await ctx.db.query('UPDATE devices SET push_token = NULL WHERE push_token = $1 AND user_id <> $2', [r.pushToken, user.id]);
  const ex = r.pushToken ? await one(ctx.db, 'SELECT id FROM devices WHERE push_token = $1', [r.pushToken]) : null;
  if (ex) return one(ctx.db, 'UPDATE devices SET last_seen_at = now(), label = coalesce($2, label) WHERE id = $1 RETURNING id, platform', [ex.id, r.label ?? null]);
  return one(ctx.db, 'INSERT INTO devices (user_id, platform, label, push_token) VALUES ($1,$2,$3,$4) RETURNING id, platform', [user.id, r.platform, r.label ?? null, r.pushToken ?? null]);
}

// ---------- POPIA ----------
export async function setConsent(ctx: Ctx, user: AuthUser, r: { kind: string; version: string; granted: boolean }) {
  await ctx.db.query('INSERT INTO consents (user_id, kind, version, granted) VALUES ($1,$2,$3,$4)', [user.id, r.kind, r.version, r.granted]);
  return myConsents(ctx, user);
}
export const myConsents = (ctx: Ctx, user: AuthUser) =>
  many(ctx.db, `SELECT DISTINCT ON (kind) kind, version, granted, created_at FROM consents WHERE user_id = $1 ORDER BY kind, created_at DESC`, [user.id]);

/** "Download my data" (POPIA section 23). Everything FUO holds about the person, in one file. */
export async function exportMyData(ctx: Ctx, user: AuthUser) {
  const q = (sql: string) => many(ctx.db, sql, [user.id]);
  const [profile] = await q(`SELECT id, phone, email, full_name, first_name, middle_name, last_name, date_of_birth, gender, gender_description, country, locale, status, id_verified, identity_status, women_eligibility, rating, created_at FROM users WHERE id = $1`);
  await audit(ctx.db, user, 'privacy.export', 'user', user.id);
  return {
    generatedAt: ctx.now().toISOString(), profile,
    riderProfile: (await q('SELECT * FROM rider_profiles WHERE user_id = $1'))[0] ?? null,
    savedPlaces: await q('SELECT label, address, created_at FROM saved_places WHERE user_id = $1'),
    favouriteDrivers: await q(`SELECT split_part(u.full_name, ' ', 1) AS driver, f.created_at FROM favourite_drivers f JOIN users u ON u.id = f.driver_id WHERE f.rider_id = $1 ORDER BY f.created_at`),
    trustedContacts: await q('SELECT name, phone, notify_on_sos, share_trips FROM trusted_contacts WHERE user_id = $1'),
    // A driver's drop-off address only once the PIN was verified, as on the trip screen.
    trips: await q(`SELECT ref, status, ride_class, pickup_address,
        CASE WHEN rider_id <> $1 AND NOT EXISTS (SELECT 1 FROM pins p WHERE p.trip_id = trips.id AND p.verified_at IS NOT NULL) THEN NULL ELSE dropoff_address END AS dropoff_address,
        fare_cents, waiting_fee_cents, tip_cents, requested_at, completed_at
      FROM trips WHERE rider_id = $1 OR driver_id = $1 ORDER BY requested_at`),
    messagesSent: await q('SELECT trip_id, body, sent_at FROM trip_messages WHERE sender_id = $1 ORDER BY sent_at'),
    ratingsGiven: await q('SELECT trip_id, stars, tags, comment, created_at FROM ratings WHERE from_user = $1'),
    payments: await q('SELECT purpose, amount_cents, status, created_at FROM payment_intents WHERE user_id = $1 ORDER BY created_at'),
    cards: await q('SELECT brand, last4, exp_month, exp_year, created_at FROM payment_methods WHERE user_id = $1 AND deleted_at IS NULL'),
    identity: await q(`SELECT id_type, '•••' || number_last3 AS number, status, created_at FROM identity_documents WHERE user_id = $1`),
    verificationSessions: await q('SELECT provider, mode, status, liveness, created_at, finished_at FROM verification_sessions WHERE user_id = $1 ORDER BY created_at'),
    womenReviews: await q('SELECT kind, requested_gender, status, created_at, decided_at FROM women_reviews WHERE user_id = $1 ORDER BY created_at'),
    incidentsReported: await q('SELECT ref, kind, status, created_at FROM incidents WHERE reporter_id = $1'),
    helpConversations: await q('SELECT ref, category, subject, status, created_at FROM support_tickets WHERE user_id = $1'),
    consents: await q('SELECT kind, version, granted, created_at FROM consents WHERE user_id = $1 ORDER BY created_at'),
    devices: await q('SELECT platform, label, last_seen_at FROM devices WHERE user_id = $1'),
    rewards: await q(`SELECT k.name AS campaign, r.status, r.allocation_cents, r.locked_cents, r.available_cents, r.redeemed_cents, r.expired_cents, r.forfeited_cents,
        r.qualifying_trips, r.required_trips, r.enrolled_at, r.qualify_by, r.unlocked_at, r.expires_at
      FROM promo_rewards r JOIN promo_campaigns k ON k.id = r.campaign_id WHERE r.rider_id = $1 ORDER BY r.enrolled_at`),
    rewardHistory: await q(`SELECT x.kind, x.cents, x.created_at FROM promo_reward_transactions x WHERE x.rider_id = $1 ORDER BY x.seq`),
  };
}

/**
 * "Delete my account". Personal details are removed and sessions ended. Trip, payment and incident records
 * are kept without the person's name and contact details, because tax and safety law require them.
 */
export async function deleteMyAccount(ctx: Ctx, user: AuthUser) {
  let files: string[] = [];
  const out = await tx(ctx.db, async (c) => {
    // A blocked account cannot delete itself to come back with the same phone number as a new account.
    const me = await one(c, 'SELECT status, email FROM users WHERE id = $1 FOR UPDATE', [user.id]);
    if (!me || me.status === 'suspended' || me.status === 'banned') throw new AppError(403, 'account_blocked', 'This account is blocked. Contact FUO support.');
    if (await one(c, `SELECT 1 FROM trips WHERE (rider_id = $1 OR driver_id = $1) AND status IN ('scheduled','requested','offered','accepted','arrived','in_progress')`, [user.id]))
      throw conflict('trip_open', 'Finish or cancel your trips first');
    const d = await one(c, `SELECT coalesce(-sum(e.amount_cents),0)::bigint AS owed FROM ledger_accounts a JOIN ledger_entries e ON e.account_id = a.id WHERE a.code = $1`, [`driver_payable:${user.id}`]);
    if (Number(d?.owed ?? 0) > 0) throw conflict('earnings_owed', 'FUO still owes you earnings. We will pay them out first, then you can delete your account.');
    await c.query(`UPDATE users SET full_name = 'Deleted user', first_name = NULL, middle_name = NULL, last_name = NULL, date_of_birth = NULL, gender_description = NULL, phone = NULL, email = $2, email_verified_at = NULL, status = 'banned', deleted_at = now(), photo_key = NULL WHERE id = $1`, [user.id, `deleted+${user.id}@invalid.fuo`]);
    for (const sql of ['DELETE FROM saved_places WHERE user_id = $1', 'DELETE FROM trusted_contacts WHERE user_id = $1', 'DELETE FROM devices WHERE user_id = $1',
      // Favourite drivers: the person's own list, and their place on other riders' lists (a deleted driver drives no more).
      'DELETE FROM favourite_drivers WHERE rider_id = $1 OR driver_id = $1',
      'DELETE FROM family_members WHERE owner_id = $1', 'UPDATE payment_methods SET deleted_at = now(), token = NULL WHERE user_id = $1',
      'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', 'DELETE FROM credentials WHERE user_id = $1',
      `UPDATE identity_documents SET number_enc = 'erased', date_of_birth = NULL, document_key = NULL, selfie_key = NULL WHERE user_id = $1`,
      'DELETE FROM women_reviews WHERE user_id = $1',
      'DELETE FROM driver_bank_accounts WHERE driver_id = $1',
      // Contact details kept elsewhere: Apple/Google links (so the person can come back later), queued emails,
      // the driver application's personal answers, sign-in addresses and work email.
      'DELETE FROM user_identities WHERE user_id = $1',
      `UPDATE driver_profiles SET date_of_birth = NULL, city = NULL, licence_no = NULL, pdp_no = NULL, psira_officer_no = NULL, support_partner = NULL,
         heading_home = NULL, heading_home_address = NULL WHERE user_id = $1`,
      'UPDATE sessions SET ip = NULL, user_agent = NULL WHERE user_id = $1',
      'UPDATE org_members SET work_email = NULL WHERE user_id = $1'])
      await c.query(sql, [user.id]);
    await c.query('DELETE FROM email_outbox WHERE user_id = $1 OR ($2::text IS NOT NULL AND lower(to_email) = lower($2))', [user.id, me.email]);
    // Unused promotional credit can't be cashed out or moved to another account, so it is cancelled. The reward record (with the
    // keyed hash of the ID number, not the number) stays, so the same person cannot join the campaign again with a new account.
    await forfeitForDeletedAccount(c, user.id);
    files = (await c.query(`UPDATE uploads SET status = 'deleted' WHERE owner_id = $1 AND purpose IN ('id_document','selfie','profile_photo') RETURNING key`, [user.id])).rows.map((r) => r.key);
    await audit(c, user, 'privacy.account_deleted', 'user', user.id);
    return { deleted: true };
  });
  // After the commit: the files are deleted and the access tokens and live connections stop working.
  await removeStored(ctx, files);
  await accountChanged(ctx, user.id);
  return out;
}
