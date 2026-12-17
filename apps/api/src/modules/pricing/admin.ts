/**
 * Admin: dynamic pricing. Rule versions (draft -> publish by a different person -> roll back), emergency surge
 * suspension and manual demand levels (always with a reason and an end time), live monitoring and a price preview.
 * Every change is written to the audit log. Changing a city's commission also needs the admin's step-up code.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../../context.js';
import { route, IdParam, LatLng } from '../../http/route.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, forbidden, notFound } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { STEP_UP_HEADER, requireStepUp } from '../../lib/stepup.js';
import { CityRulesSchema, TIERS, priceCore, resolveRules, type Tier } from './dynamic.js';
import { cellOf, cellGeometry, cityAt, cityCommissionBps, demandTick, liveRules, zoneLevel } from './engine.js';

const CityKey = z.string().regex(/^[a-z0-9_-]{2,20}$/);

/** A clear message for an invalid rules document (which field, what is wrong). */
function validate(rules: unknown) {
  try { return resolveRules(rules); }
  catch (e: any) {
    const issues = (e?.issues ?? []).slice(0, 5).map((i: any) => `${(i.path ?? []).join('.') || 'rules'}: ${i.message}`);
    throw badRequest('pricing_rules_invalid', `These pricing rules are not valid. ${issues.join('; ')}`, { issues });
  }
}

export function pricingAdminRoutes(app: FastifyInstance, ctx: Ctx) {
  const tags = ['Pricing'], admin = ['admin' as const], staff = ['admin' as const, 'analyst' as const];

  route(app, ctx, { method: 'GET', url: '/v1/admin/pricing/cities', tags, roles: staff, summary: 'Cities with currency, time zone and the live rule version' },
    () => many(ctx.db, `SELECT c.key, c.name, c.country, c.currency, c.timezone, c.radius_m, c.active, ST_Y(c.center::geometry) AS lat, ST_X(c.center::geometry) AS lng,
        v.version AS live_version, v.published_at, (v.city_key IS NULL) AS uses_default
      FROM pricing_cities c LEFT JOIN pricing_rule_versions v ON v.city_key = c.key AND v.status = 'published' ORDER BY c.key = 'default' DESC, c.name`));

  route(app, ctx, { method: 'PUT', url: '/v1/admin/pricing/cities/:key', tags, roles: admin, summary: 'Add or change a city (country, currency, time zone, area)',
    params: z.object({ key: CityKey }),
    body: z.object({ name: z.string().trim().min(2).max(80), country: z.string().regex(/^[A-Z]{2}$/), currency: z.string().regex(/^[A-Z]{3}$/),
      timezone: z.string().refine((tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }, 'Unknown time zone'),
      center: LatLng, radiusM: z.number().int().min(1000).max(200000), active: z.boolean().default(true) }) },
  async ({ user, params, body }) => {
    if (params.key === 'default') throw badRequest('city_default', 'The default city has no area');
    const r = await one(ctx.db, `INSERT INTO pricing_cities (key, name, country, currency, timezone, center, radius_m, active) VALUES ($1,$2,$3,$4,$5,$6::geography,$7,$8)
      ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, country = EXCLUDED.country, currency = EXCLUDED.currency, timezone = EXCLUDED.timezone,
        center = EXCLUDED.center, radius_m = EXCLUDED.radius_m, active = EXCLUDED.active RETURNING key`,
      [params.key, body.name, body.country, body.currency, body.timezone, `SRID=4326;POINT(${body.center.lng} ${body.center.lat})`, body.radiusM, body.active]);
    await audit(ctx.db, user, 'pricing.city_saved', 'pricing_city', r.key, body);
    return r;
  });

  route(app, ctx, { method: 'GET', url: '/v1/admin/pricing/rules', tags, roles: staff, summary: 'Rule versions of a city (live, drafts, history) and the live rules with defaults filled in',
    query: z.object({ city: CityKey.default('default') }) },
  async ({ query }) => {
    const city = await one(ctx.db, 'SELECT key, name, country, currency, timezone FROM pricing_cities WHERE key = $1', [query.city]);
    if (!city) throw notFound('City');
    const live = await liveRules(ctx.db, city);
    const versions = await many(ctx.db, `SELECT v.id, v.version, v.status, v.notes, v.rules, v.based_on, v.created_at, v.published_at, cu.full_name AS created_by, pu.full_name AS published_by
      FROM pricing_rule_versions v LEFT JOIN users cu ON cu.id = v.created_by LEFT JOIN users pu ON pu.id = v.published_by WHERE v.city_key = $1 ORDER BY v.version DESC LIMIT 50`, [query.city]);
    return { city, live: { versionId: live.versionId, version: live.version, inheritedFromDefault: !versions.some((v) => v.status === 'published'), rules: live.rules }, versions };
  });

  route(app, ctx, { method: 'POST', url: '/v1/admin/pricing/rules/drafts', tags, roles: staff, summary: 'Save a draft (checked now; a different person publishes it)',
    body: z.object({ city: CityKey, rules: z.record(z.string(), z.unknown()), notes: z.string().trim().min(3).max(300) }) },
  async ({ user, body }) => tx(ctx.db, async (c) => {
    if (!(await one(c, 'SELECT 1 FROM pricing_cities WHERE key = $1', [body.city]))) throw notFound('City');
    validate(body.rules);
    await c.query('SELECT pg_advisory_xact_lock(727101, hashtext($1))', [body.city]);
    const n = (await one(c, 'SELECT coalesce(max(version), 0) + 1 AS n FROM pricing_rule_versions WHERE city_key = $1', [body.city])).n;
    const live = await one(c, `SELECT id FROM pricing_rule_versions WHERE city_key = $1 AND status = 'published'`, [body.city]);
    const v = await one(c, `INSERT INTO pricing_rule_versions (city_key, version, rules, notes, based_on, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, city_key, version, status`,
      [body.city, n, body.rules, body.notes, live?.id ?? null, user.id]);
    await audit(c, user, 'pricing.draft_saved', 'pricing_rule_version', String(v.id), { city: body.city, version: n, notes: body.notes });
    return v;
  }));

  route(app, ctx, { method: 'POST', url: '/v1/admin/pricing/rules/:id/publish', tags, roles: admin,
    summary: 'Publish a draft: applies to NEW quotes only (booked trips keep their price). Must be a different person; a commission change also needs step-up',
    params: z.object({ id: z.coerce.number().int() }), body: z.object({ reason: z.string().trim().min(5).max(300) }) },
  async ({ user, params, body, req }) => {
    const draft = await one(ctx.db, 'SELECT * FROM pricing_rule_versions WHERE id = $1', [params.id]);
    if (!draft) throw notFound('Rule version');
    if (draft.status !== 'draft') throw badRequest('not_draft', 'Only a draft can be published');
    if (draft.created_by === user.id) throw forbidden('A different person must publish pricing rules (four-eyes rule)');
    const next = validate(draft.rules);
    const city = await one(ctx.db, 'SELECT key, name, country, currency, timezone FROM pricing_cities WHERE key = $1', [draft.city_key]);
    const before = await liveRules(ctx.db, city);
    if (next.commissionBps !== before.rules.commissionBps) await requireStepUp(ctx, user, 'commission', req.headers[STEP_UP_HEADER]);
    return tx(ctx.db, async (c) => {
      const v = await one(c, 'SELECT status FROM pricing_rule_versions WHERE id = $1 FOR UPDATE', [params.id]);
      if (v.status !== 'draft') throw badRequest('not_draft', 'Only a draft can be published');
      await c.query(`UPDATE pricing_rule_versions SET status = 'retired' WHERE city_key = $1 AND status = 'published'`, [draft.city_key]);
      await c.query(`UPDATE pricing_rule_versions SET status = 'published', published_by = $2, published_at = now() WHERE id = $1`, [params.id, user.id]);
      await audit(c, user, 'pricing.published', 'pricing_rule_version', String(params.id), { city: draft.city_key, version: draft.version, previousVersion: before.version, reason: body.reason,
        commission: { from: before.rules.commissionBps, to: next.commissionBps } });
      return { published: params.id, city: draft.city_key, version: draft.version, previousVersion: before.version };
    });
  });

  route(app, ctx, { method: 'POST', url: '/v1/admin/pricing/rules/rollback', tags, roles: admin,
    summary: 'Roll back: publish a copy of an earlier version as a new version at once (emergency; audited)',
    body: z.object({ city: CityKey, toVersion: z.number().int().min(1), reason: z.string().trim().min(5).max(300) }) },
  async ({ user, body, req }) => {
    const old = await one(ctx.db, 'SELECT * FROM pricing_rule_versions WHERE city_key = $1 AND version = $2', [body.city, body.toVersion]);
    if (!old) throw notFound('Rule version');
    if (old.status === 'draft') throw badRequest('rollback_draft', 'Roll back to a version that was published before');
    const city = await one(ctx.db, 'SELECT key, name, country, currency, timezone FROM pricing_cities WHERE key = $1', [body.city]);
    const before = await liveRules(ctx.db, city);
    const next = validate(old.rules);
    if (next.commissionBps !== before.rules.commissionBps) await requireStepUp(ctx, user, 'commission', req.headers[STEP_UP_HEADER]);
    return tx(ctx.db, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(727101, hashtext($1))', [body.city]);
      const n = (await one(c, 'SELECT coalesce(max(version), 0) + 1 AS n FROM pricing_rule_versions WHERE city_key = $1', [body.city])).n;
      await c.query(`UPDATE pricing_rule_versions SET status = 'retired' WHERE city_key = $1 AND status = 'published'`, [body.city]);
      const v = await one(c, `INSERT INTO pricing_rule_versions (city_key, version, status, rules, notes, based_on, created_by, published_by, published_at)
        VALUES ($1,$2,'published',$3,$4,$5,$6,$6,now()) RETURNING id, version`, [body.city, n, old.rules, `Rollback to version ${body.toVersion}: ${body.reason}`, old.id, user.id]);
      await audit(c, user, 'pricing.rolled_back', 'pricing_rule_version', String(v.id), { city: body.city, toVersion: body.toVersion, newVersion: n, previousVersion: before.version, reason: body.reason });
      return { published: v.id, version: n, copyOf: body.toVersion };
    });
  });

  // ---- Overrides ------------------------------------------------------------------------------------------------
  route(app, ctx, { method: 'GET', url: '/v1/admin/pricing/overrides', tags, roles: staff, summary: 'Active and recent surge suspensions and manual demand levels' },
    () => many(ctx.db, `SELECT o.*, u.full_name AS created_by_name, (o.cancelled_at IS NULL AND o.starts_at <= now() AND o.ends_at > now()) AS active
      FROM pricing_overrides o JOIN users u ON u.id = o.created_by ORDER BY o.created_at DESC LIMIT 100`));

  route(app, ctx, { method: 'POST', url: '/v1/admin/pricing/overrides', tags, roles: admin,
    summary: 'Emergency: suspend higher demand prices, or set a demand level, everywhere, in a city or in one zone. Always ends; audited',
    body: z.object({
      scope: z.enum(['all', 'city', 'zone']), city: CityKey.optional(), at: LatLng.optional(),
      action: z.enum(['suspend_surge', 'set_tier']), tier: z.enum(TIERS).optional(),
      minutes: z.number().int().min(5).max(7 * 24 * 60), reason: z.string().trim().min(5).max(300),
    }) },
  async ({ user, body }) => {
    if (body.scope === 'city' && !body.city) throw badRequest('override_city', 'Choose the city');
    if (body.scope === 'zone' && !body.at) throw badRequest('override_zone', 'Choose a place in the zone');
    if (body.action === 'set_tier' && !body.tier) throw badRequest('override_tier', 'Choose the demand level');
    const now = ctx.now();
    let cell: string | null = null;
    if (body.scope === 'zone') { const pr = await liveRules(ctx.db, await cityAt(ctx.db, body.at!)); cell = cellOf(body.at!, pr.rules.demand.h3Res); }
    const o = await one(ctx.db, `INSERT INTO pricing_overrides (scope, city_key, cell, action, tier, reason, starts_at, ends_at, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$7::timestamptz + $8 * interval '1 minute',$9) RETURNING *`,
      [body.scope, body.scope === 'city' ? body.city : null, cell, body.action, body.action === 'set_tier' ? body.tier : null, body.reason, now, body.minutes, user.id]);
    await audit(ctx.db, user, `pricing.${body.action}`, 'pricing_override', o.id, { scope: body.scope, city: o.city_key, cell, tier: o.tier, minutes: body.minutes, reason: body.reason });
    return o;
  });

  route(app, ctx, { method: 'POST', url: '/v1/admin/pricing/overrides/:id/end', tags, roles: admin, summary: 'End an override now (audited)', params: IdParam,
    body: z.object({ reason: z.string().trim().min(3).max(300) }) },
  async ({ user, params, body }) => {
    const o = await one(ctx.db, `UPDATE pricing_overrides SET cancelled_at = $2, cancelled_by = $3 WHERE id = $1 AND cancelled_at IS NULL RETURNING *`, [params.id, ctx.now(), user.id]);
    if (!o) throw notFound('Active override');
    await audit(ctx.db, user, 'pricing.override_ended', 'pricing_override', o.id, { reason: body.reason });
    return o;
  });

  // ---- Monitoring -----------------------------------------------------------------------------------------------
  route(app, ctx, { method: 'GET', url: '/v1/admin/pricing/monitor', tags, roles: staff,
    summary: 'Live pricing: demand heat map, free drivers, average fare per km, revenue, commission, driver earnings, competitor benchmarks, cancelled and unfulfilled trips, profitability per category and zone',
    query: z.object({ city: CityKey.optional(), hours: z.coerce.number().int().min(1).max(720).default(24) }) },
  ({ query }) => monitor(ctx, query.city ?? null, query.hours));

  route(app, ctx, { method: 'POST', url: '/v1/admin/pricing/recalculate', tags, roles: admin, summary: 'Run the demand job now (it also runs every 60 seconds)' },
    async ({ user }) => { const r = await demandTick(ctx); await audit(ctx.db, user, 'pricing.recalculated', 'pricing', 'demand', r); return r; });

  route(app, ctx, { method: 'POST', url: '/v1/admin/pricing/preview', tags, roles: staff,
    summary: 'What a trip would cost under a city\'s live rules (or a draft) at each demand level, with the driver\'s earnings and the competitor target',
    body: z.object({ city: CityKey.default('default'), draftId: z.number().int().optional(), rideClass: z.string(), distanceKm: z.number().min(0.1).max(500), minutes: z.number().min(1).max(600), pax: z.number().int().min(1).max(13).default(1) }) },
  async ({ body }) => {
    const city = await one(ctx.db, 'SELECT key, name, country, currency, timezone FROM pricing_cities WHERE key = $1', [body.city]);
    if (!city) throw notFound('City');
    const rules = body.draftId ? validate((await one(ctx.db, 'SELECT rules FROM pricing_rule_versions WHERE id = $1 AND city_key = $2', [body.draftId, body.city]))?.rules ?? {}) : (await liveRules(ctx.db, city)).rules;
    const cls = await one(ctx.db, 'SELECT * FROM ride_classes WHERE key = $1', [body.rideClass]);
    if (!cls) throw badRequest('ride_class', 'Unknown ride class');
    const fee = await cityCommissionBps(ctx.db, rules);
    return {
      city: city.key, currency: city.currency, commissionBps: fee,
      levels: TIERS.map((tier) => {
        const core = priceCore({ cls, rules, distanceM: body.distanceKm * 1000, durationS: body.minutes * 60, pax: body.pax, multiplier: rules.demand.multipliers[tier as Tier], commissionBps: fee });
        const commission = Math.round((core.cents * fee) / 10000);
        return { tier, multiplier: core.multiplierApplied, fareCents: core.cents, driverCents: core.cents - commission, commissionCents: commission, perKmCents: Math.round(core.cents / body.distanceKm), detail: core.detail };
      }),
    };
  });

  route(app, ctx, { method: 'GET', url: '/v1/admin/pricing/zone', tags, roles: staff, summary: 'Demand level of the zone at a point (as a quote would see it)',
    query: z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) }) },
    async ({ query }) => { const pr = await liveRules(ctx.db, await cityAt(ctx.db, query)); const lvl = await zoneLevel(ctx.db, pr, query, ctx.now());
      const z = await one(ctx.db, 'SELECT * FROM demand_zones WHERE cell = $1', [lvl.cell]); return { city: pr.city.key, ruleVersion: pr.version, ...lvl, state: z, ...cellGeometry(lvl.cell) }; });
}

async function monitor(ctx: Ctx, cityKey: string | null, hours: number) {
  const now = ctx.now();
  const zones = await many(ctx.db, `SELECT cell, city_key, requests, drivers, unfulfilled, pickup_eta_s, pressure_avg::float AS pressure, tier, multiplier::float AS multiplier, tier_changed_at, guards, forecast, updated_at
    FROM demand_zones WHERE ($1::text IS NULL OR city_key = $1) AND updated_at > $2::timestamptz - interval '30 minutes' ORDER BY pressure_avg DESC LIMIT 1000`, [cityKey, now]);
  const tr = `FROM trips t WHERE t.requested_at > $2::timestamptz - $3 * interval '1 hour' AND ($1::text IS NULL OR t.city_key = $1)`;
  const totals = await one(ctx.db, `SELECT count(*) FILTER (WHERE status = 'completed')::int AS completed, count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
      count(*) FILTER (WHERE status = 'no_driver')::int AS unfulfilled, count(*)::int AS requested,
      coalesce(sum(fare_cents) FILTER (WHERE status = 'completed'), 0)::bigint AS fare_cents,
      coalesce(sum(round(fare_cents * platform_fee_bps / 10000.0)) FILTER (WHERE status = 'completed'), 0)::bigint AS commission_cents,
      coalesce(sum(fare_cents - round(fare_cents * platform_fee_bps / 10000.0) + waiting_fee_cents + tip_cents + coalesce(toll_cents, 0)) FILTER (WHERE status = 'completed'), 0)::bigint AS driver_cents,
      coalesce(sum(coalesce(discount_cents, 0)) FILTER (WHERE status = 'completed'), 0)::bigint AS discounts_cents,
      coalesce(sum(distance_m) FILTER (WHERE status = 'completed'), 0)::bigint AS distance_m,
      count(*) FILTER (WHERE status = 'completed' AND demand_multiplier > 1)::int AS completed_high_demand ${tr}`, [cityKey, now, hours]);
  const byClass = await many(ctx.db, `SELECT ride_class, count(*) FILTER (WHERE status = 'completed')::int AS trips, coalesce(sum(fare_cents) FILTER (WHERE status = 'completed'), 0)::bigint AS fare_cents,
      coalesce(sum(round(fare_cents * platform_fee_bps / 10000.0)) FILTER (WHERE status = 'completed'), 0)::bigint AS commission_cents,
      coalesce(sum(coalesce(discount_cents, 0)) FILTER (WHERE status = 'completed'), 0)::bigint AS discounts_cents,
      coalesce(sum(distance_m) FILTER (WHERE status = 'completed'), 0)::bigint AS distance_m,
      count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled, count(*) FILTER (WHERE status = 'no_driver')::int AS unfulfilled ${tr} GROUP BY ride_class ORDER BY 3 DESC`, [cityKey, now, hours]);
  const byZone = await many(ctx.db, `SELECT h3_cell AS cell, count(*) FILTER (WHERE status = 'completed')::int AS trips, coalesce(sum(fare_cents) FILTER (WHERE status = 'completed'), 0)::bigint AS fare_cents,
      coalesce(sum(round(fare_cents * platform_fee_bps / 10000.0)) FILTER (WHERE status = 'completed'), 0)::bigint AS commission_cents,
      coalesce(sum(coalesce(discount_cents, 0)) FILTER (WHERE status = 'completed'), 0)::bigint AS discounts_cents,
      count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled, count(*) FILTER (WHERE status = 'no_driver')::int AS unfulfilled ${tr} AND h3_cell IS NOT NULL GROUP BY h3_cell ORDER BY 3 DESC LIMIT 200`, [cityKey, now, hours]);
  // Operating cost per trip from the live rules: an estimate, labelled as such.
  const pr = await liveRules(ctx.db, (await one(ctx.db, `SELECT key, name, country, currency, timezone FROM pricing_cities WHERE key = $1`, [cityKey ?? 'default']))!);
  const cost = pr.rules.floors.operatingCostPerTripCents;
  const profit = (r: any) => Number(r.commission_cents) - Number(r.discounts_cents) - cost * Number(r.trips ?? r.completed);
  // Competitor comparison for a typical 10 km / 20 min trip, only where FUO entered a benchmark.
  const classes = await many(ctx.db, 'SELECT * FROM ride_classes WHERE active ORDER BY sort');
  const fee = await cityCommissionBps(ctx.db, pr.rules);
  const benchmarks = classes.filter((c) => pr.rules.competitor.benchmarks[c.key]).map((c) => {
    const core = priceCore({ cls: c, rules: pr.rules, distanceM: 10000, durationS: 1200, pax: 1, multiplier: 1, commissionBps: fee });
    return { rideClass: c.key, sampleTrip: '10 km, 20 min', fuoCents: core.cents, ...core.detail.competitor };
  });
  const stats = await ctx.redis.hgetall('dz:stats');
  return {
    generatedAt: now, city: cityKey ?? 'all', hours, currency: pr.city.currency, ruleVersion: pr.version,
    heatmap: zones.map((z) => ({ ...z, ...cellGeometry(z.cell) })),
    drivers: { freeNow: await freeDriversNow(ctx), zonesHigherDemand: zones.filter((z) => z.multiplier > 1).length },
    trips: { ...totals, averageFarePerKmCents: Number(totals.distance_m) ? Math.round(Number(totals.fare_cents) / (Number(totals.distance_m) / 1000)) : null },
    profitability: {
      note: `Estimated: FUO commission minus promo discounts minus an operating cost of ${cost} cents per trip (from the pricing rules).`,
      total: { commissionCents: Number(totals.commission_cents), discountsCents: Number(totals.discounts_cents), estimatedProfitCents: profit(totals) },
      byCategory: byClass.map((r) => ({ ...r, averageFarePerKmCents: Number(r.distance_m) ? Math.round(Number(r.fare_cents) / (Number(r.distance_m) / 1000)) : null, estimatedProfitCents: profit(r) })),
      byZone: byZone.map((r) => ({ ...r, estimatedProfitCents: profit(r), ...cellGeometry(r.cell) })),
    },
    competitorBenchmarks: benchmarks,
    protections: { gpsSuspectSignals: Number(stats.gps_suspect ?? 0) },
  };
}

async function freeDriversNow(ctx: Ctx) {
  const ids = await ctx.redis.zrange('drivers:geo', 0, -1);
  if (!ids.length) return 0;
  const busy = await one(ctx.db, `SELECT count(DISTINCT driver_id)::int AS n FROM (SELECT driver_id FROM trips WHERE driver_id = ANY($1::uuid[]) AND status IN ('accepted','arrived','in_progress')
    UNION SELECT driver_id FROM trip_offers WHERE driver_id = ANY($1::uuid[]) AND status = 'pending') x`, [ids]);
  return ids.length - busy.n;
}

