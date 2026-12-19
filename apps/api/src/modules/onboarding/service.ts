/**
 * Onboarding: a rider applies to drive on the same account, and the 5-stage driver application.
 * One person = one users row; rider and driver are roles on it (user_roles), each with its own profile,
 * dashboard and money records. Approval stays with FUO staff (approval_status).
 */
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, forbidden } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { getSetting } from '../../lib/settings.js';

const MIN_AGE = 21;

export async function becomeDriver(ctx: Ctx, user: AuthUser) {
  await tx(ctx.db, async (c) => {
    const u = await one(c, 'SELECT status FROM users WHERE id = $1', [user.id]);
    if (!u || ['suspended', 'banned'].includes(u.status)) throw forbidden('This account cannot apply to drive. Contact FUO support.');
    const r = await c.query(`INSERT INTO user_roles (user_id, role) VALUES ($1,'driver') ON CONFLICT DO NOTHING`, [user.id]);
    await c.query('INSERT INTO driver_profiles (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [user.id]);
    if (r.rowCount) await audit(c, user, 'driver.application_started', 'user', user.id);
  });
  // Roles live in the access token: the app refreshes its tokens to pick up the driver role.
  return { ok: true, refreshTokens: true };
}

export async function application(ctx: Ctx, user: AuthUser) {
  const p = await one(ctx.db, `SELECT u.full_name, u.email, u.phone, u.photo_key, dp.* FROM users u JOIN driver_profiles dp ON dp.user_id = u.id WHERE u.id = $1`, [user.id]);
  if (!p) throw forbidden('Start a driver application first');
  const docs = new Set((await many<{ kind: string }>(ctx.db, `SELECT DISTINCT kind FROM driver_documents WHERE driver_id = $1 AND status <> 'rejected'`, [user.id])).map((d) => d.kind));
  const idDoc = await one(ctx.db, `SELECT status FROM identity_documents WHERE user_id = $1 AND status <> 'failed' ORDER BY created_at DESC LIMIT 1`, [user.id]);
  const bank = await one(ctx.db, 'SELECT 1 FROM driver_bank_accounts WHERE driver_id = $1', [user.id]);
  const vehicle = await one(ctx.db, 'SELECT make_model, colour, plate, year FROM vehicles WHERE driver_id = $1 AND active', [user.id]);
  const need = (cond: boolean, item: string, l: string[]) => { if (!cond) l.push(item); };
  const personal: string[] = [], documents: string[] = [], vehicleMissing: string[] = [], payment: string[] = [];
  need(!!p.full_name?.trim(), 'full_name', personal); need(!!p.email, 'email', personal); need(!!p.date_of_birth, 'date_of_birth', personal);
  need(!!p.country, 'country', personal); need(!!p.city, 'city', personal);
  need(!!idDoc || docs.has('id_document'), 'id_document', documents); need(docs.has('licence'), 'licence', documents);
  need(p.country !== 'ZA' || docs.has('pdp'), 'pdp', documents); need(!!p.photo_key, 'profile_photo', documents);
  need(!!vehicle, 'vehicle_details', vehicleMissing); need(!!vehicle?.year, 'vehicle_year', vehicleMissing); need(!!p.vehicle_ownership, 'vehicle_ownership', vehicleMissing);
  need(docs.has('vehicle_registration'), 'vehicle_registration', vehicleMissing); need(docs.has('insurance'), 'insurance', vehicleMissing);
  if (p.country === 'ZA') need(docs.has('roadworthy'), 'roadworthy', vehicleMissing);
  need(!!bank || !!p.bank_account_ref, 'bank_account', payment); need(!!p.payout_method, 'payout_method', payment);
  // A driver cannot go online without every required document (drivers/service.ts readiness), so the application asks
  // for the one no other step covers: the bank confirmation letter.
  const required = await getSetting<string[]>(ctx.db, 'required_driver_documents', ['licence', 'pdp', 'vehicle_registration', 'bank_confirmation']);
  if (required.includes('bank_confirmation')) need(docs.has('bank_confirmation'), 'bank_confirmation', payment);
  const stages = [
    { key: 'personal', done: personal.length === 0, missing: personal },
    { key: 'documents', done: documents.length === 0, missing: documents },
    { key: 'vehicle', done: vehicleMissing.length === 0, missing: vehicleMissing },
    { key: 'payment', done: payment.length === 0, missing: payment },
  ];
  return {
    stages, readyToSubmit: stages.every((s) => s.done), submittedAt: p.application_submitted_at, approvalStatus: p.approval_status,
    personal: { fullName: p.full_name, email: p.email, phone: p.phone, dateOfBirth: p.date_of_birth, country: p.country, city: p.city },
    vehicle: vehicle ? { ...vehicle, ownership: p.vehicle_ownership } : null, payoutMethod: p.payout_method,
  };
}

export interface AppPatch { dateOfBirth?: string; country?: string; city?: string; vehicleOwnership?: string; payoutMethod?: string }

export async function saveApplication(ctx: Ctx, user: AuthUser, b: AppPatch) {
  if (b.dateOfBirth) {
    const dob = new Date(b.dateOfBirth + 'T00:00:00Z'), now = ctx.now();
    let age = now.getUTCFullYear() - dob.getUTCFullYear();
    if (now.getUTCMonth() < dob.getUTCMonth() || (now.getUTCMonth() === dob.getUTCMonth() && now.getUTCDate() < dob.getUTCDate())) age--;
    if (Number.isNaN(age) || age < MIN_AGE || age > 90) throw badRequest('too_young', `Drivers must be at least ${MIN_AGE} years old.`);
  }
  const r = await ctx.db.query(`UPDATE driver_profiles SET
      date_of_birth = COALESCE($2, date_of_birth), country = COALESCE($3, country), city = COALESCE($4, city),
      vehicle_ownership = COALESCE($5, vehicle_ownership), payout_method = COALESCE($6, payout_method)
    WHERE user_id = $1 AND application_submitted_at IS NULL`,
  [user.id, b.dateOfBirth ?? null, b.country ?? null, b.city ?? null, b.vehicleOwnership ?? null, b.payoutMethod ?? null]);
  if (!r.rowCount) {
    const p = await one(ctx.db, 'SELECT application_submitted_at FROM driver_profiles WHERE user_id = $1', [user.id]);
    if (!p) throw forbidden('Start a driver application first');
    throw badRequest('already_submitted', 'Your application is with FUO for review. Contact support to change it.');
  }
  return application(ctx, user);
}

export async function submitApplication(ctx: Ctx, user: AuthUser) {
  const a = await application(ctx, user);
  if (a.submittedAt) return a;
  if (!a.readyToSubmit) throw badRequest('application_incomplete', 'Finish every step before you submit.', a.stages.filter((s) => !s.done));
  await ctx.db.query('UPDATE driver_profiles SET application_submitted_at = now() WHERE user_id = $1', [user.id]);
  await audit(ctx.db, user, 'driver.application_submitted', 'user', user.id);
  await ctx.publish('control-room', { type: 'driver_application', driverId: user.id });
  return application(ctx, user);
}
