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
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { encrypt, lookupHash, parseSaId, ageOn } from '../../lib/crypto.js';
import { audit } from '../../lib/audit.js';
import { notify } from '../../lib/notify.js';
import { requireUpload } from '../uploads/service.js';

export interface VerifyRequest { idType: 'sa_id' | 'passport'; idNumber: string; documentKey: string; selfieKey: string; gender?: 'female' | 'male' }

export async function submitVerification(ctx: Ctx, user: AuthUser, r: VerifyRequest) {
  const u = await one(ctx.db, 'SELECT full_name, id_verified FROM users WHERE id = $1', [user.id]);
  if (u!.id_verified) throw conflict('already_verified', 'You are already verified');
  if (await one(ctx.db, `SELECT 1 FROM identity_documents WHERE user_id = $1 AND status IN ('pending','review')`, [user.id]))
    throw conflict('in_review', 'Your documents are being checked');
  let dob: string | null = null, gender: string | null = r.gender ?? null;
  if (r.idType === 'sa_id') {
    const p = parseSaId(r.idNumber, ctx.now());
    if (!p.valid) throw badRequest('id_number', 'That ID number is not valid. Check all 13 digits.');
    dob = p.dateOfBirth; gender = p.gender;
  } else if (!/^[A-Z0-9]{6,12}$/i.test(r.idNumber.replace(/\s/g, ''))) throw badRequest('id_number', 'Enter the passport number as printed');
  if (dob && ageOn(dob, ctx.now()) < 18) throw badRequest('age', 'You must be 18 or older to use FUO on your own. Ask a parent to add you to their family.');
  await requireUpload(ctx, r.documentKey, user.id, ['id_document']);
  await requireUpload(ctx, r.selfieKey, user.id, ['selfie']);

  const key = ctx.cfg.DATA_ENCRYPTION_KEY;
  const number = r.idNumber.replace(/\s/g, '').toUpperCase();
  const hash = lookupHash(key, `${r.idType}:${number}`);
  const dup = await one(ctx.db, `SELECT user_id FROM identity_documents WHERE number_hash = $1 AND user_id <> $2 AND status = 'passed' LIMIT 1`, [hash, user.id]);
  const [firstName, ...rest] = (u!.full_name || '').split(' ');
  const res = dup ? { status: 'review' as const, reason: 'duplicate_id_number', reference: 'fraud-check' }
    : await ctx.kyc.verify({ userId: user.id, idType: r.idType, idNumber: number, firstName, lastName: rest.join(' '), dateOfBirth: dob ?? undefined, hasSelfie: true, hasDocument: true });

  const doc = await tx(ctx.db, async (c) => {
    const d = await one(c, `INSERT INTO identity_documents (user_id, id_type, number_enc, number_hash, number_last3, date_of_birth, gender_from_id, document_key, selfie_key, status, reason)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, status, reason`,
      [user.id, r.idType, encrypt(key, number), hash, number.slice(-3), dob, gender, r.documentKey, r.selfieKey, res.status, res.reason ?? null]);
    await c.query(`INSERT INTO verification_checks (user_id, provider, kind, status, score, reference, result) VALUES ($1,$2,'id_number',$3,$4,$5,$6)`,
      [user.id, dup ? 'fuo' : ctx.kyc.name, res.status, (res as any).faceMatch ?? null, res.reference, { reason: res.reason ?? null, duplicateOf: dup?.user_id ?? null }]);
    if (res.status === 'passed') await markVerified(c, user.id, gender);
    await audit(c, user, 'identity.submitted', 'identity_document', d!.id, { status: res.status, reason: res.reason, duplicate: !!dup });
    return d!;
  });
  return { id: doc.id, status: doc.status, message: doc.status === 'passed' ? 'You are verified.' : doc.status === 'review' ? 'Thanks. A FUO agent will check your documents, usually within an hour.' : 'We could not verify you. Check your photos and try again.' };
}

async function markVerified(c: any, userId: string, gender: string | null) {
  await c.query(`UPDATE users SET id_verified = true, gender = coalesce($2, gender), gender_verified = ($2 IS NOT NULL) WHERE id = $1`, [userId, gender]);
}

export async function myVerification(ctx: Ctx, user: AuthUser) {
  const u = await one(ctx.db, 'SELECT id_verified, gender_verified FROM users WHERE id = $1', [user.id]);
  const last = await one(ctx.db, `SELECT id, id_type, number_last3, status, reason, created_at FROM identity_documents WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [user.id]);
  return { verified: u!.id_verified, genderVerified: u!.gender_verified, latest: last };
}

// ---------- Staff review ----------
export const reviewQueue = (ctx: Ctx) => many(ctx.db, `SELECT d.id, d.user_id, u.full_name, d.id_type, '•••' || d.number_last3 AS id_number, d.date_of_birth, d.gender_from_id,
    d.status, d.reason, d.document_key, d.selfie_key, d.created_at,
    (SELECT count(*) FROM identity_documents x WHERE x.number_hash = d.number_hash AND x.user_id <> d.user_id)::int AS same_id_on_other_accounts
  FROM identity_documents d JOIN users u ON u.id = d.user_id WHERE d.status IN ('pending','review') ORDER BY d.created_at`);

export async function decide(ctx: Ctx, staff: AuthUser, id: string, approve: boolean, note?: string) {
  return tx(ctx.db, async (c) => {
    const d = await one(c, 'SELECT * FROM identity_documents WHERE id = $1 FOR UPDATE', [id]);
    if (!d) throw notFound('Verification');
    if (!['pending', 'review'].includes(d.status)) throw conflict('decided', 'Already decided');
    if (d.user_id === staff.id) throw forbidden('You cannot approve your own documents');
    await c.query(`UPDATE identity_documents SET status = $2, reason = coalesce($3, reason), decided_by = $4, decided_at = now() WHERE id = $1`, [id, approve ? 'passed' : 'failed', note ?? null, staff.id]);
    if (approve) await markVerified(c, d.user_id, d.gender_from_id);
    await notify(c, d.user_id, { template: 'identity_decided', title: approve ? 'You are verified' : 'Verification not approved',
      body: approve ? 'Your ID and selfie were approved. Thanks for keeping FUO safe.' : `We could not approve your documents${note ? `: ${note}` : ''}. You can try again in the app.` });
    await audit(c, staff, approve ? 'identity.approved' : 'identity.rejected', 'identity_document', id, { note });
    return { id, status: approve ? 'passed' : 'failed' };
  });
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
  const [profile] = await q(`SELECT id, phone, email, full_name, gender, locale, status, id_verified, rating, created_at FROM users WHERE id = $1`);
  await audit(ctx.db, user, 'privacy.export', 'user', user.id);
  return {
    generatedAt: ctx.now().toISOString(), profile,
    riderProfile: (await q('SELECT * FROM rider_profiles WHERE user_id = $1'))[0] ?? null,
    savedPlaces: await q('SELECT label, address, created_at FROM saved_places WHERE user_id = $1'),
    trustedContacts: await q('SELECT name, phone, notify_on_sos, share_trips FROM trusted_contacts WHERE user_id = $1'),
    trips: await q(`SELECT ref, status, ride_class, pickup_address, dropoff_address, fare_cents, waiting_fee_cents, tip_cents, requested_at, completed_at
      FROM trips WHERE rider_id = $1 OR driver_id = $1 ORDER BY requested_at`),
    messagesSent: await q('SELECT trip_id, body, sent_at FROM trip_messages WHERE sender_id = $1 ORDER BY sent_at'),
    ratingsGiven: await q('SELECT trip_id, stars, tags, comment, created_at FROM ratings WHERE from_user = $1'),
    payments: await q('SELECT purpose, amount_cents, status, created_at FROM payment_intents WHERE user_id = $1 ORDER BY created_at'),
    cards: await q('SELECT brand, last4, exp_month, exp_year, created_at FROM payment_methods WHERE user_id = $1 AND deleted_at IS NULL'),
    identity: await q(`SELECT id_type, '•••' || number_last3 AS number, status, created_at FROM identity_documents WHERE user_id = $1`),
    incidentsReported: await q('SELECT ref, kind, status, created_at FROM incidents WHERE reporter_id = $1'),
    helpConversations: await q('SELECT ref, category, subject, status, created_at FROM support_tickets WHERE user_id = $1'),
    consents: await q('SELECT kind, version, granted, created_at FROM consents WHERE user_id = $1 ORDER BY created_at'),
    devices: await q('SELECT platform, label, last_seen_at FROM devices WHERE user_id = $1'),
  };
}

/**
 * "Delete my account". Personal details are removed and sessions ended. Trip, payment and incident records
 * are kept without the person's name and contact details, because tax and safety law require them.
 */
export async function deleteMyAccount(ctx: Ctx, user: AuthUser) {
  return tx(ctx.db, async (c) => {
    if (await one(c, `SELECT 1 FROM trips WHERE (rider_id = $1 OR driver_id = $1) AND status IN ('scheduled','requested','offered','accepted','arrived','in_progress')`, [user.id]))
      throw conflict('trip_open', 'Finish or cancel your trips first');
    const d = await one(c, `SELECT coalesce(-sum(e.amount_cents),0)::bigint AS owed FROM ledger_accounts a JOIN ledger_entries e ON e.account_id = a.id WHERE a.code = $1`, [`driver_payable:${user.id}`]);
    if (Number(d?.owed ?? 0) > 0) throw conflict('earnings_owed', 'FUO still owes you earnings. We will pay them out first, then you can delete your account.');
    await c.query(`UPDATE users SET full_name = 'Deleted user', phone = NULL, email = $2, status = 'banned', deleted_at = now(), photo_key = NULL WHERE id = $1`, [user.id, `deleted+${user.id}@invalid.fuo`]);
    for (const sql of ['DELETE FROM saved_places WHERE user_id = $1', 'DELETE FROM trusted_contacts WHERE user_id = $1', 'DELETE FROM devices WHERE user_id = $1',
      'DELETE FROM family_members WHERE owner_id = $1', 'UPDATE payment_methods SET deleted_at = now(), token = NULL WHERE user_id = $1',
      'UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', 'DELETE FROM credentials WHERE user_id = $1',
      `UPDATE identity_documents SET number_enc = 'erased', document_key = NULL, selfie_key = NULL WHERE user_id = $1`,
      'DELETE FROM driver_bank_accounts WHERE driver_id = $1'])
      await c.query(sql, [user.id]);
    await c.query(`UPDATE uploads SET status = 'deleted' WHERE owner_id = $1 AND purpose IN ('id_document','selfie','profile_photo')`, [user.id]);
    await audit(c, user, 'privacy.account_deleted', 'user', user.id);
    return { deleted: true };
  });
}
