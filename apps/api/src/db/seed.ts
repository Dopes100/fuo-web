/**
 * Seed data taken from the FUO prototype (db/seed/prototype-data.json): ride classes and prices,
 * places, police stations, crime hotspots, response units, demo riders and drivers, staff accounts.
 * Safe to run twice. DEMO DATA ONLY: never run in production (blocked when NODE_ENV=production).
 */
import '../env.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, Db, one, tx } from './pool.js';
import { pointWkt, circleWkt } from '../lib/geo.js';
import { DEFAULT_RULES } from '../modules/pricing/rules.js';
import { DEFAULT_PLATFORM_FEE_BPS } from '../lib/settings.js';
import { hashPassword } from '../modules/auth/service.js';

const DATA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../db/seed/prototype-data.json');

export async function seed(db: Db, opts: { staffPassword?: string; log?: (s: string) => void } = {}) {
  const log = opts.log ?? (() => {});
  const d = JSON.parse(readFileSync(DATA, 'utf8'));
  const staffPassword = opts.staffPassword ?? process.env.SEED_STAFF_PASSWORD ?? 'Fuo#2026-ChangeMe';
  const pw = await hashPassword(staffPassword);

  await tx(db, async (c) => {
    const set = (k: string, v: unknown, desc: string) => c.query(`INSERT INTO platform_settings (key, value, description) VALUES ($1,$2,$3)
      ON CONFLICT (key) DO NOTHING`, [k, JSON.stringify(v), desc]);
    await set('platform_fee_bps', DEFAULT_PLATFORM_FEE_BPS, 'FUO commission in basis points (2000 = 20%). Driver keeps the rest of the fare.');
    await set('cancel_fee_cents', 3000, 'Late cancellation / no-show fee in cents (R30). The driver gets it less the platform fee.');
    await set('cancel_free_s', 120, 'Seconds after a driver accepts during which the rider can cancel for free.');
    await set('no_show_wait_s', 300, 'Seconds a driver waits at pickup before they can cancel as a no-show.');
    await set('favourite_extra_s', 300, 'Favourite drivers: a favourite is asked first if they would reach the pickup at most this many seconds after the driver who would be asked anyway.');
    await set('favourite_max_asks', 2, 'Favourite drivers: how many of the rider\'s favourites may be asked first for one trip, before the normal order.');
    await set('promo_min_charge_cents', 1000, 'With a promo code the rider still pays at least this (R10).');
    await set('referral_friend_cents', 5000, 'Refer-a-friend: off the friend\'s first trip (R50), paid by FUO.');
    await set('referral_reward_cents', 5000, 'Refer-a-friend: wallet credit for the rider who shared the code, after the friend\'s first paid trip (R50).');
    await c.query(`INSERT INTO promo_codes (code, description, pct_off, max_off_cents, first_trip_only) VALUES ('WELCOME', '20% off your first FUO trip (up to R40)', 20, 4000, true)
      ON CONFLICT (code) DO NOTHING`);
    await set('required_driver_documents', ['licence', 'pdp', 'vehicle_registration', 'bank_confirmation'], 'Documents that must be approved before a driver can go online');
    await c.query(`INSERT INTO price_rules (key, value, description) VALUES ('default', $1, 'Prototype pricing rules (cents)') ON CONFLICT (key) DO NOTHING`, [DEFAULT_RULES]);

    for (const k of d.rideClasses) {
      await c.query(`INSERT INTO ride_classes (key, name, grp, seats, bags, max_kg, base_cents, per_km_cents, description, example, sort)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (key) DO UPDATE SET base_cents = EXCLUDED.base_cents, per_km_cents = EXCLUDED.per_km_cents`,
        [k.key, k.name, k.group, k.seats, k.bags, k.maxKg, k.baseCents, k.perKmCents, k.description, k.example, k.sort]);
    }
    for (const p of d.places) {
      await c.query(`INSERT INTO places (key, name, area, keywords, featured, location) VALUES ($1,$2,$3,$4,$5,$6::geography) ON CONFLICT (key) DO NOTHING`,
        [p.key, p.name, p.area, p.keywords, p.featured, pointWkt(p)]);
    }
    const airport = d.places.find((p: any) => p.key === 'airport');
    await c.query(`INSERT INTO zones (key, name, kind, area) VALUES ('ort', 'OR Tambo International Airport', 'airport', $1::geography) ON CONFLICT (key) DO NOTHING`, [circleWkt(airport, 2500)]);
    // Other main airports: trips to or from them get the airport fixed fare too.
    for (const [key, place, name] of [['cpt', 'cpt_airport', 'Cape Town International Airport'], ['dur', 'dur_airport', 'King Shaka International Airport']]) {
      const ap = d.places.find((p: any) => p.key === place);
      if (ap) await c.query(`INSERT INTO zones (key, name, kind, area) VALUES ($1, $2, 'airport', $3::geography) ON CONFLICT (key) DO NOTHING`, [key, name, circleWkt(ap, 2500)]);
    }
    if (!(await one(c, 'SELECT 1 FROM safe_places LIMIT 1')))
      for (const s of d.safePlaces) await c.query('INSERT INTO safe_places (name, kind, location) VALUES ($1,$2,$3::geography)', [s.name, s.kind, pointWkt(s)]);
    for (const u of d.responseUnits)
      await c.query(`INSERT INTO response_units (callsign, kind, provider, location) VALUES ($1,'armed_response','Demo Security Co.',$2::geography) ON CONFLICT (callsign) DO NOTHING`, [u.callsign, pointWkt(u)]);

    if (!(await one(c, `SELECT 1 FROM zone_versions WHERE status = 'published'`))) {
      const v = await one(c, `INSERT INTO zone_versions (status, notes, published_at) VALUES ('published', 'Initial hotspots from prototype', now()) RETURNING id`);
      for (const h of d.hotspots)
        await c.query(`INSERT INTO risk_zones (version_id, key, label, kind, severity, area, report_count) VALUES ($1,$2,$3,'crime',4,$4::geography,$5)`,
          [v.id, h.key, h.label, circleWkt(h, h.radiusM), h.reports]);
    }

    const person = async (p: any, roles: string[]) => {
      // Demo people have a completed profile; approved ones are identity-verified (women with a verified ID are FUO Women eligible).
      const [first, ...rest] = String(p.name).split(' ');
      const u = await one(c, `INSERT INTO users (phone, email, full_name, gender, status, id_verified, gender_verified, rating,
          first_name, last_name, country, profile_completed_at, phone_verified_at, identity_status, identity_verified_at, women_eligibility, email_verified_at)
        VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,'ZA',now(),now(), CASE WHEN $6 THEN 'verified' ELSE 'unverified' END, CASE WHEN $6 THEN now() END,
          CASE WHEN $6 AND $4 = 'female' THEN 'eligible' ELSE 'none' END, CASE WHEN $2::citext IS NOT NULL THEN now() END)
        ON CONFLICT (phone) DO UPDATE SET full_name = EXCLUDED.full_name RETURNING id`,
        [p.phone, p.email ?? null, p.name, p.gender, p.status === 'pending' ? 'pending' : 'active', p.status !== 'pending', p.rating, first, rest.join(' ') || null]);
      for (const r of roles) await c.query('INSERT INTO user_roles (user_id, role) VALUES ($1,$2) ON CONFLICT DO NOTHING', [u.id, r]);
      await c.query('INSERT INTO rider_profiles (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [u.id]);
      return u.id as string;
    };
    for (const r of d.riders) await person(r, ['rider']);
    for (const dr of d.drivers) {
      const id = await person({ ...dr, email: null }, ['rider', 'driver']);
      const approved = dr.status !== 'pending';
      // Drive My Car demo drivers: an insurance reference (demo value) and d26 can drive manual cars.
      const dmc = dr.rideClass === 'dmc';
      await c.query(`INSERT INTO driver_profiles (user_id, approval_status, approved_at, support_partner, offers_child_seat, dmc_insurance_ref, drives_manual)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (user_id) DO NOTHING`, [id, approved ? 'approved' : 'pending', approved ? new Date() : null, dr.support, dr.rideClass === 'shuttle',
        dmc ? `DEMO-INS-${dr.key.toUpperCase()}` : null, dmc && dr.key === 'd26']);
      // An approved demo driver's vehicle counts as checked by FUO; a pending one is checked when the driver is approved.
      await c.query(`INSERT INTO vehicles (driver_id, ride_class, make_model, colour, plate, seats, checked_at) VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7 THEN now() END)
        ON CONFLICT (plate) DO NOTHING`, [id, dr.rideClass, dr.vehicle, dr.colour, dr.plate, dr.seats, approved]);
      // FUO Getaway: inspected shuttle-type vehicles (demo). Quantum → Executive Shuttle, V-Class → VIP, large SUVs → SUV / 4×4.
      const ga = /Quantum|Sprinter/.test(dr.vehicle) ? 'exec_shuttle' : /V-Class/.test(dr.vehicle) ? 'vip_vclass' : /Fortuner|Everest|Land Cruiser/.test(dr.vehicle) ? 'suv_4x4' : null;
      if (ga && approved) await c.query('UPDATE vehicles SET getaway_category = $2 WHERE plate = $1 AND getaway_category IS NULL', [dr.plate, ga]);
      if (!(await one(c, 'SELECT 1 FROM driver_documents WHERE driver_id = $1', [id]))) {
        const map: Record<string, string> = { licence: 'licence', pdp: 'pdp', vehicle: 'vehicle_registration', bank: 'bank_confirmation' };
        for (const [k, st] of Object.entries(dr.docs as Record<string, string>))
          await c.query(`INSERT INTO driver_documents (driver_id, kind, storage_key, status, expires_on) VALUES ($1,$2,$3,$4, current_date + 365)`,
            [id, map[k], `demo/${dr.key}/${map[k]}.pdf`, st === 'ok' ? 'approved' : 'pending']);
      }
      await c.query(`INSERT INTO driver_presence (driver_id, online, location) VALUES ($1, false, $2::geography) ON CONFLICT DO NOTHING`, [id, pointWkt(dr)]);
    }

    const staff = [
      { email: 'admin@fuo.test', name: 'FUO Admin', phone: '+27100000001', roles: ['admin'] },
      { email: 'analyst@fuo.test', name: 'FUO Risk Analyst', phone: '+27100000004', roles: ['analyst'] },
      { email: 'control@fuo.test', name: 'Control Room Operator', phone: '+27100000002', roles: ['security'] },
      { email: 'corporate@fuo.test', name: 'Acme Travel Manager', phone: '+27100000003', roles: ['corporate_admin', 'rider'] },
      { email: 'escortco@fuo.test', name: 'Demo Shield Security operations', phone: '+27100000005', roles: ['rider'] },
    ];
    for (const s of staff) {
      const u = await one(c, `INSERT INTO users (email, phone, full_name, status, email_verified_at) VALUES ($1,$2,$3,'active',now()) ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name RETURNING id`, [s.email, s.phone, s.name]);
      for (const r of s.roles) await c.query('INSERT INTO user_roles (user_id, role) VALUES ($1,$2) ON CONFLICT DO NOTHING', [u.id, r]);
      await c.query(`INSERT INTO credentials (user_id, password_hash) VALUES ($1,$2) ON CONFLICT (user_id) DO NOTHING`, [u.id, pw]);
    }
    // FUO VIP Escort demo: one APPROVED security company (demo PSIRA number, not a real registration) with the escort
    // drivers' vehicles in its fleet, the drivers confirmed by it and their PSIRA officer certificates approved.
    if (!(await one(c, 'SELECT 1 FROM security_companies LIMIT 1'))) {
      const owner = await one(c, `SELECT id FROM users WHERE email = 'escortco@fuo.test'`);
      const sc = await one(c, `INSERT INTO security_companies (owner_id, name, reg_no, psira_no, psira_expires_on, licence_key, phone, email, status, reviewed_at, note)
        VALUES ($1, 'Demo Shield Security (Pty) Ltd', 'DEMO-2020/000001/07', 'DEMO-PSIRA-0001', current_date + 365, 'demo/escortco/psira.pdf', '+27100000005', 'escortco@fuo.test', 'approved', now(), 'Demo company')
        RETURNING id`, [owner.id]);
      for (const dr of d.drivers.filter((x: any) => x.rideClass === 'escort')) {
        await c.query('INSERT INTO escort_fleet (company_id, plate, make_model, colour, seats) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (plate) DO NOTHING', [sc.id, dr.plate, dr.vehicle, dr.colour, dr.seats]);
        const u = await one(c, 'SELECT id FROM users WHERE phone = $1', [dr.phone]);
        await c.query(`UPDATE driver_profiles SET escort_company_id = $2, escort_status = 'approved', psira_officer_no = $3 WHERE user_id = $1`, [u.id, sc.id, `DEMO-SO-${dr.key.toUpperCase()}`]);
        await c.query(`INSERT INTO driver_documents (driver_id, kind, storage_key, status, expires_on) VALUES ($1, 'psira_officer', $2, 'approved', current_date + 365)`, [u.id, `demo/${dr.key}/psira_officer.pdf`]);
      }
    }
    if (!(await one(c, 'SELECT 1 FROM organisations LIMIT 1'))) {
      const o = await one(c, `INSERT INTO organisations (name, billing_email, credit_limit_cents) VALUES ('Acme Holdings (demo)', 'accounts@acme.example.com', 5000000) RETURNING id`);
      await c.query(`INSERT INTO travel_policies (org_id, allowed_classes, max_fare_cents) VALUES ($1, '{economy,premium,business,electric}', 60000)`, [o.id]);
      await c.query(`INSERT INTO org_members (org_id, user_id, role) SELECT $1, id, 'admin' FROM users WHERE email = 'corporate@fuo.test'`, [o.id]);
      await c.query(`INSERT INTO org_members (org_id, user_id, role) SELECT $1, id, 'member' FROM users WHERE phone = '+27825550101'`, [o.id]);
    }
  });
  // Vehicle library: demo photos (served from db/seed/vehicle-library). Staff add real ones in the console.
  // paintedFrom "white": this photo was painted from the white blueprint photo of the same make and model
  // (generated by scripts/paint-seed-blueprints.cjs with the same painter the console uses).
  for (const v of d.vehicleLibrary ?? []) {
    await db.query(`INSERT INTO vehicle_models (make, model, colour, aliases, ride_class, image_key, painted_from)
      SELECT $1,$2,$3,$4,$5,$6, CASE WHEN $7::boolean THEN (SELECT id FROM vehicle_models WHERE active AND lower(make) = lower($1) AND lower(model) = lower($2) AND colour = 'white') END
      WHERE NOT EXISTS (SELECT 1 FROM vehicle_models WHERE active AND lower(make) = lower($1) AND lower(model) = lower($2) AND colour = $3)`,
      [v.make, v.model, v.colour, v.aliases ?? [], v.rideClass ?? null, `seed:${v.file}`, v.paintedFrom === 'white']);
  }
  log(`seeded: ${d.rideClasses.length} ride classes, ${d.places.length} places, ${d.safePlaces.length} safe places, ${d.hotspots.length} hotspots, ${d.responseUnits.length} response units, ${d.riders.length} riders, ${d.drivers.length} drivers, 4 staff`);
  log(`staff sign-in: admin@fuo.test / analyst@fuo.test / control@fuo.test / corporate@fuo.test / escortco@fuo.test  password: ${opts.staffPassword ? '(as given)' : process.env.SEED_STAFF_PASSWORD ? '(SEED_STAFF_PASSWORD)' : staffPassword}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  if (process.env.NODE_ENV === 'production') { console.error('Refusing to load demo data in production'); process.exit(1); }
  const db = createPool(process.env.DATABASE_URL ?? 'postgres://fuo:fuo@localhost:5432/fuo');
  seed(db, { log: console.log }).then(() => db.end()).catch((e) => { console.error(e); process.exit(1); });
}
