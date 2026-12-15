import { dispatchTrip } from '../dispatch/service.js';
import { assertTransition } from '../trips/stateMachine.js';
/**
 * FUO VIP Escort is only for registered security companies.
 *
 * 1. A security company registers with its PSIRA licence (number, expiry, certificate upload).      -> status 'pending'
 * 2. FUO (admin) checks the licence and approves, rejects or later suspends the company.
 * 3. The company loads its escort vehicles (fleet) and confirms which drivers work for it.
 * 4. A driver asks to join a company, gives their PSIRA security-officer number and uploads the
 *    'psira_officer' certificate (POST /v1/driver/documents), which FUO approves like any document.
 * 5. The driver registers one of the company's fleet vehicles as an 'escort' class vehicle.
 *
 * Escort trips are offered only when every check in escortProblems() passes. Suspending the company,
 * an expired licence, removing the driver or the vehicle from the fleet stops escort offers at once.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, Q } from '../../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { notify } from '../../lib/notify.js';
import { requireUpload } from '../uploads/service.js';

export const ESCORT_CLASS = 'escort';

/**
 * SQL that is true when driver `u` (with driver_profiles `dp` and active vehicle `v`) may take escort trips.
 * Used by dispatch so the rule lives in one place with escortProblems() below.
 */
export const ESCORT_OK_SQL = `(
  dp.escort_status = 'approved'
  AND EXISTS (SELECT 1 FROM security_companies sc WHERE sc.id = dp.escort_company_id AND sc.status = 'approved' AND sc.psira_expires_on >= current_date)
  AND EXISTS (SELECT 1 FROM escort_fleet f WHERE f.company_id = dp.escort_company_id AND f.active AND f.plate = v.plate)
  AND EXISTS (SELECT 1 FROM driver_documents d WHERE d.driver_id = u.id AND d.kind = 'psira_officer' AND d.status = 'approved'
              AND (d.expires_on IS NULL OR d.expires_on >= current_date))
)`;

/** Why this driver cannot take escort trips yet (empty = cleared). Shown on the driver's checklist. */
export async function escortProblems(q: Q, driverId: string): Promise<string[]> {
  const r = await one(q, `SELECT dp.escort_status, dp.escort_company_id, sc.status AS company_status, sc.psira_expires_on < current_date AS licence_expired,
      v.plate, EXISTS (SELECT 1 FROM escort_fleet f WHERE f.company_id = dp.escort_company_id AND f.active AND f.plate = v.plate) AS in_fleet,
      (SELECT CASE WHEN d.status = 'approved' AND d.expires_on IS NOT NULL AND d.expires_on < current_date THEN 'expired' ELSE d.status END
         FROM driver_documents d WHERE d.driver_id = dp.user_id AND d.kind = 'psira_officer' ORDER BY d.created_at DESC LIMIT 1) AS officer_doc
    FROM driver_profiles dp
    LEFT JOIN security_companies sc ON sc.id = dp.escort_company_id
    LEFT JOIN vehicles v ON v.driver_id = dp.user_id AND v.active
    WHERE dp.user_id = $1`, [driverId]);
  if (!r) return ['not_a_driver'];
  const p: string[] = [];
  if (!r.escort_company_id) p.push('escort_no_security_company');
  else {
    if (r.company_status !== 'approved') p.push(`escort_company_${r.company_status}`);
    else if (r.licence_expired) p.push('escort_company_licence_expired');
    if (r.escort_status !== 'approved') p.push(`escort_company_confirmation_${r.escort_status}`);
    if (!r.in_fleet) p.push('escort_vehicle_not_in_company_fleet');
  }
  p.push(...(r.officer_doc === 'approved' ? [] : [`document_psira_officer_${r.officer_doc ?? 'missing'}`]));
  return p;
}

const today = (ctx: Ctx) => ctx.now().toISOString().slice(0, 10);

// ---------- Company ----------
export interface CompanyIn { name: string; regNo: string; psiraNo: string; psiraExpiresOn: string; licenceKey: string; phone?: string; email?: string }

export async function register(ctx: Ctx, user: AuthUser, b: CompanyIn) {
  if (b.psiraExpiresOn < today(ctx)) throw badRequest('licence_expired', 'This PSIRA licence has expired');
  await requireUpload(ctx, b.licenceKey, user.id, ['company_document']);
  const psira = b.psiraNo.trim().toUpperCase();
  if (await one(ctx.db, 'SELECT 1 FROM security_companies WHERE psira_no = $1', [psira])) throw conflict('psira_taken', 'A company with this PSIRA number is already registered');
  const c = await one(ctx.db, `INSERT INTO security_companies (owner_id, name, reg_no, psira_no, psira_expires_on, licence_key, phone, email)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [user.id, b.name.trim(), b.regNo.trim().toUpperCase(), psira, b.psiraExpiresOn, b.licenceKey, b.phone ?? null, b.email ?? null]);
  await audit(ctx.db, user, 'security_company.registered', 'security_company', c.id, { psiraNo: psira });
  return view(c);
}

/** A licence renewal (new expiry + new certificate) sends the company back to FUO for checking. */
export async function renewLicence(ctx: Ctx, user: AuthUser, id: string, b: { psiraExpiresOn: string; licenceKey: string }) {
  await owned(ctx, user, id);
  if (b.psiraExpiresOn < today(ctx)) throw badRequest('licence_expired', 'This PSIRA licence has expired');
  await requireUpload(ctx, b.licenceKey, user.id, ['company_document']);
  const c = await one(ctx.db, `UPDATE security_companies SET psira_expires_on = $2, licence_key = $3, status = CASE WHEN status = 'rejected' THEN 'pending' ELSE status END,
      note = 'Licence renewed: check the new certificate' WHERE id = $1 RETURNING *`, [id, b.psiraExpiresOn, b.licenceKey]);
  await audit(ctx.db, user, 'security_company.licence_renewed', 'security_company', id, { expiresOn: b.psiraExpiresOn });
  return view(c);
}

async function owned(ctx: Ctx, user: AuthUser, id: string) {
  const c = await one(ctx.db, 'SELECT * FROM security_companies WHERE id = $1', [id]);
  if (!c) throw notFound('Security company');
  if (c.owner_id !== user.id && !user.roles.includes('admin')) throw forbidden('Only the company account can do this');
  return c;
}

const view = (c: any) => ({ id: c.id, name: c.name, regNo: c.reg_no, psiraNo: c.psira_no, psiraExpiresOn: c.psira_expires_on, status: c.status, note: c.note,
  phone: c.phone, email: c.email, hasLicence: !!c.licence_key, reviewedAt: c.reviewed_at });

/** The company's own dashboard: company, fleet and drivers (asked to join or confirmed). */
export async function mine(ctx: Ctx, user: AuthUser) {
  const cs = await many(ctx.db, 'SELECT * FROM security_companies WHERE owner_id = $1 ORDER BY created_at', [user.id]);
  return Promise.all(cs.map(async (c) => ({
    ...view(c),
    fleet: await many(ctx.db, 'SELECT id, plate, make_model AS "makeModel", colour, seats, active FROM escort_fleet WHERE company_id = $1 ORDER BY created_at', [c.id]),
    drivers: await many(ctx.db, `SELECT u.id, u.full_name AS name, u.phone, dp.escort_status AS status, dp.psira_officer_no AS "psiraOfficerNo", v.plate
      FROM driver_profiles dp JOIN users u ON u.id = dp.user_id LEFT JOIN vehicles v ON v.driver_id = u.id AND v.active
      WHERE dp.escort_company_id = $1 ORDER BY u.full_name`, [c.id]),
  })));
}

/** Approved companies a driver can ask to join. */
export const approvedCompanies = (ctx: Ctx) =>
  many(ctx.db, `SELECT id, name, psira_no AS "psiraNo" FROM security_companies WHERE status = 'approved' AND psira_expires_on >= current_date ORDER BY name`);

export async function addVehicle(ctx: Ctx, user: AuthUser, id: string, v: { plate: string; makeModel: string; colour: string; seats: number }) {
  await owned(ctx, user, id);
  const plate = v.plate.trim().toUpperCase();
  const r = await one(ctx.db, `INSERT INTO escort_fleet (company_id, plate, make_model, colour, seats) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (plate) DO UPDATE SET active = true, make_model = EXCLUDED.make_model, colour = EXCLUDED.colour, seats = EXCLUDED.seats
    WHERE escort_fleet.company_id = $1 RETURNING id, plate, make_model AS "makeModel", colour, seats, active`, [id, plate, v.makeModel, v.colour, v.seats]);
  if (!r) throw conflict('plate_taken', 'This vehicle is in another security company\'s fleet');
  await audit(ctx.db, user, 'security_company.vehicle_added', 'security_company', id, { plate });
  return r;
}

export async function removeVehicle(ctx: Ctx, user: AuthUser, id: string, vehicleId: string) {
  await owned(ctx, user, id);
  const r = await one(ctx.db, 'UPDATE escort_fleet SET active = false WHERE id = $1 AND company_id = $2 RETURNING id, plate, active', [vehicleId, id]);
  if (!r) throw notFound('Vehicle');
  await audit(ctx.db, user, 'security_company.vehicle_removed', 'security_company', id, { plate: r.plate });
  return r;
}

/** The company confirms (or refuses / removes) a driver who asked to escort for it. */
export async function decideDriver(ctx: Ctx, user: AuthUser, id: string, driverId: string, decision: 'approved' | 'rejected' | 'removed') {
  const c = await owned(ctx, user, id);
  const r = await one(ctx.db, `UPDATE driver_profiles SET escort_status = $3 WHERE user_id = $1 AND escort_company_id = $2 RETURNING user_id, escort_status`, [driverId, id, decision]);
  if (!r) throw notFound('Driver for this company');
  await audit(ctx.db, user, 'security_company.driver_' + decision, 'user', driverId, { companyId: id });
  const words = { approved: `${c.name} confirmed you as one of its escort drivers.`, rejected: `${c.name} did not confirm you as an escort driver.`, removed: `${c.name} removed you as an escort driver. You will not get VIP Escort trips.` };
  await notify(ctx.db, driverId, { title: 'FUO VIP Escort', body: words[decision], template: 'escort_company_decision', data: { companyId: id, decision } });
  return { driverId, status: r.escort_status };
}

// ---------- Driver ----------
export async function requestToJoin(ctx: Ctx, user: AuthUser, b: { companyId: string; psiraOfficerNo: string }) {
  const c = await one(ctx.db, `SELECT * FROM security_companies WHERE id = $1 AND status = 'approved' AND psira_expires_on >= current_date`, [b.companyId]);
  if (!c) throw badRequest('company_not_approved', 'Choose a security company that FUO has approved');
  const r = await one(ctx.db, `UPDATE driver_profiles SET escort_company_id = $2, escort_status = 'requested', psira_officer_no = $3 WHERE user_id = $1
    RETURNING escort_company_id AS "companyId", escort_status AS status, psira_officer_no AS "psiraOfficerNo"`, [user.id, c.id, b.psiraOfficerNo.trim().toUpperCase()]);
  if (!r) throw forbidden('Not registered as a driver');
  await audit(ctx.db, user, 'driver.escort_requested', 'security_company', c.id, {});
  await notify(ctx.db, c.owner_id, { title: 'Escort driver wants to join', body: 'A driver asked to escort for your company. Confirm them in FUO.', template: 'escort_join_request', data: { driverId: user.id } });
  return { ...r, companyName: c.name };
}

export async function myEscort(ctx: Ctx, user: AuthUser) {
  const r = await one(ctx.db, `SELECT dp.escort_status AS status, dp.psira_officer_no AS "psiraOfficerNo", sc.id AS "companyId", sc.name AS "companyName", sc.status AS "companyStatus"
    FROM driver_profiles dp LEFT JOIN security_companies sc ON sc.id = dp.escort_company_id WHERE dp.user_id = $1`, [user.id]);
  if (!r) throw forbidden('Not registered as a driver');
  const problems = await escortProblems(ctx.db, user.id);
  return { ...r, cleared: problems.length === 0, problems };
}

/** Called before a driver registers a vehicle: escort vehicles must come from their company's fleet. */
export async function checkEscortVehicle(q: Q, driverId: string, plate: string) {
  const dp = await one(q, 'SELECT escort_company_id FROM driver_profiles WHERE user_id = $1', [driverId]);
  if (!dp?.escort_company_id) throw badRequest('escort_company_needed', 'VIP Escort is for security companies only. Join your security company first.');
  const f = await one(q, 'SELECT * FROM escort_fleet WHERE company_id = $1 AND plate = $2 AND active', [dp.escort_company_id, plate.toUpperCase()]);
  if (!f) throw badRequest('escort_vehicle_not_in_fleet', 'Your security company must load this vehicle into its fleet first');
  return f;
}

// ---------- FUO admin ----------
export const listForAdmin = (ctx: Ctx, status?: string) => many(ctx.db, `SELECT sc.*, u.full_name AS owner_name, u.phone AS owner_phone,
    (SELECT count(*)::int FROM escort_fleet f WHERE f.company_id = sc.id AND f.active) AS vehicles,
    (SELECT count(*)::int FROM driver_profiles dp WHERE dp.escort_company_id = sc.id AND dp.escort_status = 'approved') AS drivers
  FROM security_companies sc JOIN users u ON u.id = sc.owner_id WHERE $1::text IS NULL OR sc.status = $1 ORDER BY sc.created_at DESC LIMIT 200`, [status ?? null])
  .then((rows) => rows.map((c) => ({ ...view(c), ownerName: c.owner_name, ownerPhone: c.owner_phone, licenceKey: c.licence_key, vehicles: c.vehicles, drivers: c.drivers })));

export async function review(ctx: Ctx, user: AuthUser, id: string, decision: 'approved' | 'rejected' | 'suspended', note?: string) {
  const c = await one(ctx.db, 'SELECT * FROM security_companies WHERE id = $1', [id]);
  if (!c) throw notFound('Security company');
  if (decision === 'approved') {
    if (!c.licence_key) throw badRequest('licence_missing', 'The company has not uploaded its PSIRA certificate');
    if (String(c.psira_expires_on instanceof Date ? c.psira_expires_on.toISOString().slice(0, 10) : c.psira_expires_on) < today(ctx)) throw badRequest('licence_expired', 'The PSIRA licence has expired');
  }
  const r = await one(ctx.db, `UPDATE security_companies SET status = $2, note = $3, reviewed_by = $4, reviewed_at = now() WHERE id = $1 RETURNING *`, [id, decision, note ?? null, user.id]);
  await audit(ctx.db, user, 'security_company.' + decision, 'security_company', id, { note });
  await notify(ctx.db, c.owner_id, { title: 'FUO VIP Escort', body: decision === 'approved' ? `${c.name} is approved. Load your escort vehicles and confirm your drivers.` : `${c.name} was ${decision}${note ? `: ${note}` : ''}.`, template: 'security_company_review', data: { companyId: id, decision } });
  return view(r);
}

// ---------- VIP bookings that need a security provider (armed, convoy, armoured, custom quotation) ----------

async function approvedOwned(ctx: Ctx, user: AuthUser, id: string) {
  const c = await owned(ctx, user, id);
  if (c.status !== 'approved' || String(c.psira_expires_on instanceof Date ? c.psira_expires_on.toISOString().slice(0, 10) : c.psira_expires_on) < today(ctx))
    throw forbidden('Only approved security companies with a valid PSIRA licence can take VIP bookings');
  return c;
}

/** Waiting VIP bookings an approved company can approve, decline or quote. Confidential clients stay anonymous. */
export async function vipRequests(ctx: Ctx, user: AuthUser, companyId: string) {
  await approvedOwned(ctx, user, companyId);
  const rows = await many(ctx.db, `SELECT t.id, t.ref, t.pickup_address, t.dropoff_address, t.distance_m, t.fare_cents, t.scheduled_for, t.options, t.escort, t.pax, t.requested_at, u.full_name
    FROM trips t JOIN users u ON u.id = t.rider_id WHERE t.status = 'pending_provider' AND t.ride_class = 'escort' ORDER BY t.requested_at`);
  return rows.filter((t) => !(t.escort?.vip?.declinedBy ?? []).includes(companyId) && (!t.escort?.vip?.companyId || t.escort.vip.companyId === companyId)).map((t) => ({
    id: t.id, ref: t.ref, client: t.options.vip?.confidential ? 'Confidential client' : t.full_name,
    pickup: t.pickup_address, dropoff: t.dropoff_address, distanceM: t.distance_m, departure: t.scheduled_for,
    vip: t.options.vip, mode: t.escort?.vip?.mode, state: t.escort?.vip?.state, needsQuote: t.escort?.vip?.needsQuote ?? [], needsApproval: t.escort?.vip?.needsApproval ?? [],
    pricedCents: Number(t.fare_cents), quotedCents: t.escort?.vip?.quotedCents ?? null, quotedByUs: t.escort?.vip?.companyId === companyId,
  }));
}

async function release(ctx: Ctx, tripId: string, scheduledFor: Date | null) {
  const next = scheduledFor && scheduledFor.getTime() > ctx.now().getTime() + 15 * 60000 ? 'scheduled' : 'requested';
  assertTransition('pending_provider', next, 'system');
  await ctx.db.query(`UPDATE trips SET status = $2, requested_at = CASE WHEN $2 = 'requested' THEN now() ELSE requested_at END WHERE id = $1`, [tripId, next]);
  await ctx.db.query(`INSERT INTO trip_events (trip_id, type, data) VALUES ($1, $2, '{}')`, [tripId, next]);
  if (next === 'requested') await dispatchTrip(ctx, tripId);
  return next;
}

export async function decideVip(ctx: Ctx, user: AuthUser, companyId: string, tripId: string, b: { decision: 'approve' | 'decline'; quotedCents?: number; note?: string }) {
  const c = await approvedOwned(ctx, user, companyId);
  const t = await one(ctx.db, `SELECT * FROM trips WHERE id = $1 AND status = 'pending_provider' AND ride_class = 'escort' FOR UPDATE`, [tripId]);
  if (!t) throw notFound('Waiting VIP booking');
  const v = t.escort.vip;
  if (v.companyId && v.companyId !== companyId) throw conflict('vip_taken', 'Another security company has already taken this booking');
  if (b.decision === 'decline') {
    await ctx.db.query(`UPDATE trips SET escort = jsonb_set(escort, '{vip,declinedBy}', (coalesce(escort->'vip'->'declinedBy', '[]'::jsonb) || to_jsonb($2::text))) WHERE id = $1`, [tripId, companyId]);
    await audit(ctx.db, user, 'vip.declined', 'trip', tripId, { companyId, note: b.note });
    await notify(ctx.db, t.rider_id, { title: 'FUO VIP', body: 'One security provider could not take your booking. We are asking the others.', template: 'vip_declined', data: { tripId } });
    return { id: tripId, state: v.state };
  }
  const quote = v.mode === 'quote' || (v.needsQuote ?? []).length > 0;
  if (quote) {
    if (!b.quotedCents || b.quotedCents < Number(t.fare_cents)) throw badRequest('quote_amount', `Give the full price, at least the priced part (R${Number(t.fare_cents) / 100})`);
    const nv = { ...v, state: 'quoted', companyId, quotedCents: b.quotedCents, note: b.note ?? null };
    await ctx.db.query(`UPDATE trips SET escort = jsonb_set(escort, '{vip}', $2::jsonb) WHERE id = $1`, [tripId, nv]);
    await audit(ctx.db, user, 'vip.quoted', 'trip', tripId, { companyId, cents: b.quotedCents });
    await notify(ctx.db, t.rider_id, { title: 'Your FUO VIP quotation', body: `${c.name} quoted R${(b.quotedCents / 100).toFixed(2)}. Open FUO to accept it.`, template: 'vip_quoted', data: { tripId }, sms: 'always' });
    return { id: tripId, state: 'quoted', quotedCents: b.quotedCents };
  }
  const nv = { ...v, state: 'approved', companyId, note: b.note ?? null };
  await ctx.db.query(`UPDATE trips SET escort = jsonb_set(escort, '{vip}', $2::jsonb) WHERE id = $1`, [tripId, nv]);
  const status = await release(ctx, tripId, t.scheduled_for ? new Date(t.scheduled_for) : null);
  await audit(ctx.db, user, 'vip.approved', 'trip', tripId, { companyId });
  await notify(ctx.db, t.rider_id, { title: 'FUO VIP confirmed', body: `${c.name} approved your booking.`, template: 'vip_approved', data: { tripId } });
  return { id: tripId, state: 'approved', status };
}

/** The client accepts a provider's quotation: the booking is confirmed at that price and the team is sent. */
export async function acceptVipQuote(ctx: Ctx, user: AuthUser, tripId: string) {
  const t = await one(ctx.db, `SELECT * FROM trips WHERE id = $1 AND rider_id = $2`, [tripId, user.id]);
  if (!t) throw notFound('Trip');
  if (t.status !== 'pending_provider' || t.escort?.vip?.state !== 'quoted') throw conflict('no_quote', 'There is no quotation to accept yet');
  const nv = { ...t.escort.vip, state: 'approved' };
  await ctx.db.query(`UPDATE trips SET fare_cents = $2, escort = jsonb_set(escort, '{vip}', $3::jsonb) WHERE id = $1`, [tripId, t.escort.vip.quotedCents, nv]);
  const status = await release(ctx, tripId, t.scheduled_for ? new Date(t.scheduled_for) : null);
  await audit(ctx.db, user, 'vip.quote_accepted', 'trip', tripId, { cents: t.escort.vip.quotedCents });
  return { id: tripId, state: 'approved', status, fareCents: t.escort.vip.quotedCents };
}
