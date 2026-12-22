/**
 * Promotions and Rewards (staff console): campaigns, participants, suspicious activity and the money involved.
 *
 * Reading: admin and analyst. Changing: admin only. Activating a campaign, or changing one that is live, needs an
 * SMS code (step-up 'campaign'). Every change is written to the audit log. Pausing needs no code: stopping new
 * rewards must always be quick. Riders who already joined keep their progress and credit when a campaign is paused.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, tx, Q } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { requireStepUp } from '../../lib/stepup.js';
import { balance } from '../payments/ledger.js';
import { forfeit, unlockIfDue, terms, welcomeText, publishReward } from './service.js';

const n = (x: unknown) => Number(x ?? 0);

export interface CampaignInput {
  name?: string; rewardCents?: number; requiredTrips?: number; maxParticipants?: number; budgetCents?: number; minFareCents?: number;
  qualifyDays?: number; validDays?: number; maxTripsPerDay?: number; maxTripsPerDriver?: number; minDistanceM?: number; minDurationS?: number;
}
const COLS: Record<keyof CampaignInput, string> = {
  name: 'name', rewardCents: 'reward_cents', requiredTrips: 'required_trips', maxParticipants: 'max_participants', budgetCents: 'budget_cents',
  minFareCents: 'min_fare_cents', qualifyDays: 'qualify_days', validDays: 'valid_days', maxTripsPerDay: 'max_trips_per_day',
  maxTripsPerDriver: 'max_trips_per_driver', minDistanceM: 'min_distance_m', minDurationS: 'min_duration_s',
};
/** Changing these once riders have joined would change the deal they signed up for: start a new campaign instead. */
const FIXED_ONCE_JOINED: (keyof CampaignInput)[] = ['rewardCents', 'requiredTrips', 'qualifyDays'];

export const FLAG_LABEL: Record<string, string> = {
  same_person: 'Driver and rider are the same person (same verified ID number)',
  same_driver_often: 'Same driver again and again',
  short_trip: 'Very short trip',
  refund_after_unlock: 'Trip refunded after the reward unlocked',
  dispute_after_unlock: 'Bank dispute after the reward unlocked',
  staff_hold: 'Paused by staff',
};

function view(k: any) {
  const reward = n(k.reward_cents);
  return {
    id: k.id, key: k.key, name: k.name, status: k.status,
    rewardCents: reward, requiredTrips: k.required_trips, maxParticipants: k.max_participants, budgetCents: n(k.budget_cents),
    minFareCents: n(k.min_fare_cents), qualifyDays: k.qualify_days, validDays: k.valid_days,
    maxTripsPerDay: k.max_trips_per_day, maxTripsPerDriver: k.max_trips_per_driver, minDistanceM: k.min_distance_m, minDurationS: k.min_duration_s,
    participants: k.participants, placesLeft: Math.max(0, k.max_participants - k.participants),
    allocatedCents: n(k.allocated_cents), budgetLeftCents: n(k.budget_cents) - n(k.allocated_cents),
    /** How many riders the budget can reward in total (the lower of the rider limit and budget ÷ reward). */
    capacity: Math.min(k.max_participants, Math.floor(n(k.budget_cents) / reward)),
    /** Settings that can no longer change because riders have joined. */
    fixedFields: k.participants > 0 ? FIXED_ONCE_JOINED : [],
    activatedAt: k.activated_at, createdAt: k.created_at, updatedAt: k.updated_at,
  };
}

/** Participation, money and fraud figures for one campaign. */
async function stats(q: Q, campaignId: string) {
  const r = await one(q, `SELECT
      count(*) FILTER (WHERE status = 'locked')::int AS locked_n, coalesce(sum(locked_cents),0)::bigint AS locked_c,
      count(*) FILTER (WHERE unlocked_at IS NOT NULL)::int AS unlocked_n,
      count(*) FILTER (WHERE status = 'available')::int AS available_n,
      coalesce(sum(available_cents),0)::bigint AS available_c, coalesce(sum(reserved_cents),0)::bigint AS reserved_c,
      count(*) FILTER (WHERE status = 'used')::int AS used_n, coalesce(sum(redeemed_cents),0)::bigint AS redeemed_c,
      count(*) FILTER (WHERE status = 'expired')::int AS expired_n, coalesce(sum(expired_cents),0)::bigint AS expired_c,
      count(*) FILTER (WHERE status = 'forfeited')::int AS forfeited_n, coalesce(sum(forfeited_cents),0)::bigint AS forfeited_c,
      count(*) FILTER (WHERE on_hold AND status IN ('locked','available'))::int AS on_hold_n,
      coalesce(avg(qualifying_trips) FILTER (WHERE status = 'locked'), 0)::float AS avg_trips
    FROM promo_rewards WHERE campaign_id = $1`, [campaignId]);
  const m = await one(q, `SELECT coalesce(sum(x.driver_cents) FILTER (WHERE x.kind = 'redeem'),0)::bigint AS driver_paid,
      coalesce(sum(x.driver_cents) FILTER (WHERE x.kind = 'restore'),0)::bigint AS driver_back,
      count(DISTINCT x.trip_id) FILTER (WHERE x.kind = 'redeem')::int AS trips_paid
    FROM promo_reward_transactions x JOIN promo_rewards r ON r.id = x.reward_id WHERE r.campaign_id = $1`, [campaignId]);
  const t = await one(q, `SELECT count(*) FILTER (WHERE k.status = 'counted')::int AS counted, count(*) FILTER (WHERE k.status = 'excluded')::int AS excluded,
      count(*) FILTER (WHERE k.status = 'reversed')::int AS reversed, coalesce(sum(k.paid_cents) FILTER (WHERE k.status = 'counted'),0)::bigint AS counted_paid
    FROM promo_trip_checks k JOIN promo_rewards r ON r.id = k.reward_id WHERE r.campaign_id = $1`, [campaignId]);
  const reasons = await many(q, `SELECT coalesce(k.reason, k.status) AS reason, count(*)::int AS n FROM promo_trip_checks k JOIN promo_rewards r ON r.id = k.reward_id
    WHERE r.campaign_id = $1 AND k.status <> 'counted' GROUP BY 1 ORDER BY n DESC`, [campaignId]);
  const f = await one(q, `SELECT count(*) FILTER (WHERE f.status = 'open')::int AS open, count(*) FILTER (WHERE f.status = 'open' AND f.severity = 'high')::int AS high
    FROM promo_flags f JOIN promo_rewards r ON r.id = f.reward_id WHERE r.campaign_id = $1`, [campaignId]);
  const participants = n(r.locked_n) + n(r.available_n) + n(r.used_n) + n(r.expired_n) + n(r.forfeited_n);
  const driverCents = n(m.driver_paid) - n(m.driver_back), spent = n(r.redeemed_c);
  return {
    rewards: {
      locked: { count: r.locked_n, cents: n(r.locked_c) },
      unlocked: { count: r.unlocked_n },
      available: { count: r.available_n, cents: n(r.available_c) + n(r.reserved_c), reservedForTripsCents: n(r.reserved_c) },
      used: { count: r.used_n },
      expired: { count: r.expired_n, cents: n(r.expired_c) },
      forfeited: { count: r.forfeited_n, cents: n(r.forfeited_c) },
      onHold: r.on_hold_n,
    },
    money: {
      /** Reward credit riders have used on trips (promotional spend). */
      redeemedCents: spent,
      /** Drivers' normal earnings on those trips, which FUO pays from company funds through the usual payouts. */
      driverSettlementCents: driverCents,
      /** FUO's own commission on credit-paid trips, which it does not collect. */
      commissionForgoneCents: spent - driverCents,
      /** Credit riders can still spend (unlocked) and credit that may still unlock (locked). */
      outstandingAvailableCents: n(r.available_c) + n(r.reserved_c),
      outstandingLockedCents: n(r.locked_c),
      tripsPaidWithCredit: m.trips_paid,
    },
    performance: {
      participants,
      unlockRate: participants ? +(n(r.unlocked_n) / participants).toFixed(3) : 0,
      averageTripsWhileLocked: +Number(r.avg_trips).toFixed(1),
      qualifyingTrips: t.counted, excludedTrips: t.excluded, reversedTrips: t.reversed,
      /** What participants paid themselves (card or FUO Wallet) for the trips that counted. */
      riderPaidOnQualifyingTripsCents: n(t.counted_paid),
      excludedByReason: reasons.map((x) => ({ reason: x.reason, count: x.n })),
    },
    flags: { open: f.open, highOpen: f.high },
  };
}

export async function listCampaigns(ctx: Ctx) {
  const rows = await many(ctx.db, `SELECT * FROM promo_campaigns ORDER BY (status = 'active') DESC, created_at DESC`);
  const out = [];
  for (const k of rows) out.push({ ...view(k), stats: await stats(ctx.db, k.id) });
  return out;
}

export async function getCampaign(ctx: Ctx, id: string) {
  const k = await one(ctx.db, 'SELECT * FROM promo_campaigns WHERE id = $1', [id]);
  if (!k) throw notFound('Campaign');
  return {
    ...view(k), stats: await stats(ctx.db, id),
    // What riders see, generated from these settings: the popup and the terms and conditions.
    preview: { welcome: welcomeText(k), terms: terms(k) },
    // Reconciliation: the main ledger's reward_credit expense (all campaigns) must equal the credit used on trips.
    ledgerRewardCreditCents: await balance(ctx.db, 'reward_credit'),
  };
}

const keyOf = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);

export async function createCampaign(ctx: Ctx, admin: AuthUser, b: Required<CampaignInput> & { key?: string }) {
  const key = keyOf(b.key ?? b.name);
  if (!key) throw badRequest('bad_key', 'Give the campaign a name with letters or numbers');
  if (b.budgetCents < b.rewardCents) throw badRequest('budget_too_small', 'The budget must cover at least one reward');
  const k = await one(ctx.db, `INSERT INTO promo_campaigns (key, name, status, reward_cents, required_trips, max_participants, budget_cents, min_fare_cents, qualify_days, valid_days,
      max_trips_per_day, max_trips_per_driver, min_distance_m, min_duration_s, created_by)
    VALUES ($1,$2,'draft',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (key) DO NOTHING RETURNING *`,
  [key, b.name, b.rewardCents, b.requiredTrips, b.maxParticipants, b.budgetCents, b.minFareCents, b.qualifyDays, b.validDays,
    b.maxTripsPerDay, b.maxTripsPerDriver, b.minDistanceM, b.minDurationS, admin.id]);
  if (!k) throw conflict('campaign_exists', 'A campaign with this name already exists');
  await audit(ctx.db, admin, 'rewards.campaign_created', 'promo_campaign', k.id, { key, ...b });
  return view(k);
}

/**
 * Change a campaign's settings. The reward, the number of rides and the qualification period are fixed once riders
 * have joined; the rider limit and budget can't go below what is already given. Changes to a live campaign need a code.
 * Rule changes apply from now on: rides already checked stay as they are, and credit already unlocked keeps its date.
 */
export async function updateCampaign(ctx: Ctx, admin: AuthUser, id: string, b: CampaignInput, stepUpToken?: string | string[]) {
  return tx(ctx.db, async (c) => {
    const k = await one(c, 'SELECT * FROM promo_campaigns WHERE id = $1 FOR UPDATE', [id]);
    if (!k) throw notFound('Campaign');
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const [f, col] of Object.entries(COLS) as [keyof CampaignInput, string][]) {
      const v = b[f];
      if (v === undefined || String(v) === String(k[col])) continue;
      if (k.participants > 0 && FIXED_ONCE_JOINED.includes(f))
        throw badRequest('campaign_started', 'The reward amount, the number of rides and the time to complete them can’t change once riders have joined. Create a new campaign instead.');
      changes[col] = { from: k[col], to: v };
    }
    if (!Object.keys(changes).length) return view(k);
    const next = (col: string) => n(changes[col] ? changes[col].to : k[col]);
    if (next('max_participants') < k.participants) throw badRequest('below_participants', `${k.participants} riders have already joined: the rider limit can’t be lower.`);
    if (next('budget_cents') < n(k.allocated_cents)) throw badRequest('below_allocated', 'The budget can’t be lower than the rewards already given.');
    if (next('budget_cents') < next('reward_cents')) throw badRequest('budget_too_small', 'The budget must cover at least one reward');
    if (k.status === 'active') await requireStepUp(ctx, admin, 'campaign', stepUpToken);
    const cols = Object.keys(changes);
    const u = await one(c, `UPDATE promo_campaigns SET ${cols.map((col, i) => `${col} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`,
      [id, ...cols.map((col) => changes[col].to)]);
    await audit(c, admin, 'rewards.campaign_updated', 'promo_campaign', id, { changes, live: k.status === 'active' });
    return view(u);
  });
}

/** Activate (needs a code; one campaign at a time) or pause (no code; riders who joined keep their progress and credit). */
export async function setCampaignStatus(ctx: Ctx, admin: AuthUser, id: string, status: 'active' | 'paused', stepUpToken?: string | string[]) {
  try {
    return await tx(ctx.db, async (c) => {
      const k = await one(c, 'SELECT * FROM promo_campaigns WHERE id = $1 FOR UPDATE', [id]);
      if (!k) throw notFound('Campaign');
      if (k.status === status) return view(k);
      if (status === 'active') {
        const other = await one(c, `SELECT name FROM promo_campaigns WHERE status = 'active' AND id <> $1`, [id]);
        if (other) throw conflict('other_campaign_active', `Pause “${other.name}” first: one campaign runs at a time.`);
        if (k.participants >= k.max_participants || n(k.allocated_cents) + n(k.reward_cents) > n(k.budget_cents))
          throw badRequest('campaign_full', 'This campaign is full: raise the rider limit or the budget first.');
        await requireStepUp(ctx, admin, 'campaign', stepUpToken);
      }
      const u = await one(c, `UPDATE promo_campaigns SET status = $2, activated_at = CASE WHEN $2 = 'active' THEN coalesce(activated_at, $3) ELSE activated_at END
        WHERE id = $1 RETURNING *`, [id, status, ctx.now()]);
      await audit(c, admin, status === 'active' ? 'rewards.campaign_activated' : 'rewards.campaign_paused', 'promo_campaign', id, { from: k.status });
      return view(u);
    });
  } catch (e: any) {
    // Two campaigns activated at the same moment: the database lets only one be active.
    if (e?.code === '23505') throw conflict('other_campaign_active', 'Another campaign is active: pause it first.');
    throw e;
  }
}

const RSTATUS = ['locked', 'available', 'used', 'expired', 'forfeited'];

export async function participants(ctx: Ctx, campaignId: string, o: { status?: string; q?: string; onHold?: boolean; limit: number; offset: number }) {
  if (o.status && !RSTATUS.includes(o.status)) throw badRequest('bad_status', 'Unknown status');
  const where = `r.campaign_id = $1 AND ($2::text IS NULL OR r.status = $2) AND ($3::boolean IS NULL OR r.on_hold = $3)
    AND ($4::text IS NULL OR u.full_name ILIKE '%' || $4 || '%' OR u.phone LIKE '%' || $4)`;
  const args = [campaignId, o.status ?? null, o.onHold ?? null, o.q?.trim() || null];
  const total = n((await one(ctx.db, `SELECT count(*) AS n FROM promo_rewards r JOIN users u ON u.id = r.rider_id WHERE ${where}`, args))!.n);
  const rows = await many(ctx.db, `SELECT r.*, u.full_name, right(u.phone, 3) AS phone_end, u.deleted_at,
      (SELECT count(*) FROM promo_flags f WHERE f.reward_id = r.id AND f.status = 'open')::int AS open_flags
    FROM promo_rewards r JOIN users u ON u.id = r.rider_id WHERE ${where} ORDER BY r.enrolled_at DESC LIMIT $5 OFFSET $6`, [...args, o.limit, o.offset]);
  return { total, rows: rows.map(row) };
}

function row(r: any) {
  return {
    id: r.id, riderId: r.rider_id, rider: r.deleted_at ? 'Deleted account' : r.full_name ?? 'Rider', phoneEnd: r.deleted_at ? null : r.phone_end,
    status: r.status, onHold: r.on_hold, openFlags: r.open_flags ?? 0,
    qualifyingTrips: r.qualifying_trips, requiredTrips: r.required_trips,
    allocationCents: n(r.allocation_cents), lockedCents: n(r.locked_cents), availableCents: n(r.available_cents), reservedCents: n(r.reserved_cents),
    redeemedCents: n(r.redeemed_cents), expiredCents: n(r.expired_cents), forfeitedCents: n(r.forfeited_cents),
    enrolledAt: r.enrolled_at, qualifyBy: r.qualify_by, unlockedAt: r.unlocked_at, expiresAt: r.expires_at,
  };
}

/** One rider's reward: every movement of credit (with balances after it), every trip checked, and its flags. */
export async function rewardDetail(ctx: Ctx, id: string) {
  const r = await one(ctx.db, `SELECT r.*, u.full_name, right(u.phone, 3) AS phone_end, u.deleted_at, k.name AS campaign_name
    FROM promo_rewards r JOIN users u ON u.id = r.rider_id JOIN promo_campaigns k ON k.id = r.campaign_id WHERE r.id = $1`, [id]);
  if (!r) throw notFound('Reward');
  const history = await many(ctx.db, `SELECT x.kind, x.cents, x.driver_cents, x.note, x.created_at, x.locked_after, x.available_after, x.reserved_after, x.redeemed_after,
      x.trip_id, t.ref AS trip_ref, a.full_name AS actor
    FROM promo_reward_transactions x LEFT JOIN trips t ON t.id = x.trip_id LEFT JOIN users a ON a.id = x.actor_id WHERE x.reward_id = $1 ORDER BY x.seq`, [id]);
  const trips = await many(ctx.db, `SELECT k.status, k.reason, k.paid_cents, k.local_day, k.created_at, t.id AS trip_id, t.ref, t.final_cents, t.distance_m, d.full_name AS driver
    FROM promo_trip_checks k JOIN trips t ON t.id = k.trip_id LEFT JOIN users d ON d.id = k.driver_id WHERE k.reward_id = $1 ORDER BY k.created_at DESC`, [id]);
  const flags = await many(ctx.db, `SELECT f.id, f.kind, f.severity, f.status, f.detail, f.note, f.created_at, f.resolved_at, t.ref AS trip_ref, d.full_name AS driver
    FROM promo_flags f LEFT JOIN trips t ON t.id = f.trip_id LEFT JOIN users d ON d.id = f.driver_id WHERE f.reward_id = $1 ORDER BY f.created_at DESC`, [id]);
  return {
    ...row(r), campaign: r.campaign_name,
    history: history.map((x) => ({ kind: x.kind, cents: n(x.cents), driverCents: n(x.driver_cents), note: x.note, at: x.created_at, tripId: x.trip_id, tripRef: x.trip_ref, by: x.actor,
      after: { locked: n(x.locked_after), available: n(x.available_after), reserved: n(x.reserved_after), redeemed: n(x.redeemed_after) } })),
    trips: trips.map((k) => ({ tripId: k.trip_id, tripRef: k.ref, status: k.status, reason: k.reason, paidCents: n(k.paid_cents), fareCents: n(k.final_cents),
      distanceM: k.distance_m == null ? null : n(k.distance_m), driver: k.driver, day: k.local_day, at: k.created_at })),
    flags: flags.map((f) => ({ id: f.id, kind: f.kind, label: FLAG_LABEL[f.kind] ?? f.kind, severity: f.severity, status: f.status, detail: f.detail, note: f.note,
      tripRef: f.trip_ref, driver: f.driver, at: f.created_at, resolvedAt: f.resolved_at })),
  };
}

/** Pause a reward for review (it can't unlock or be spent), or lift a pause staff put on it. */
export async function setHold(ctx: Ctx, admin: AuthUser, id: string, hold: boolean, note: string) {
  const out = await tx(ctx.db, async (c) => {
    const r = await one(c, 'SELECT * FROM promo_rewards WHERE id = $1 FOR UPDATE', [id]);
    if (!r) throw notFound('Reward');
    if (!['locked', 'available'].includes(r.status)) throw badRequest('reward_closed', 'This reward has ended: there is nothing to pause.');
    let unlocked = false;
    if (hold) {
      await c.query('UPDATE promo_rewards SET on_hold = true WHERE id = $1', [id]);
      await c.query(`INSERT INTO promo_flags (reward_id, rider_id, kind, severity, detail, note) VALUES ($1,$2,'staff_hold','high',$3,$4)`, [id, r.rider_id, { by: admin.id }, note]);
    } else {
      await c.query(`UPDATE promo_flags SET status = 'cleared', resolved_by = $2, resolved_at = now(), note = $3 WHERE reward_id = $1 AND status = 'open' AND kind = 'staff_hold'`, [id, admin.id, note]);
      const left = n((await one(c, `SELECT count(*) AS n FROM promo_flags WHERE reward_id = $1 AND status = 'open' AND severity = 'high'`, [id]))!.n);
      if (left) throw conflict('open_flags', 'This reward has other high-risk flags open. Review them in Suspicious activity first.');
      await c.query('UPDATE promo_rewards SET on_hold = false WHERE id = $1', [id]);
      unlocked = await unlockIfDue(c, id, ctx.now());
    }
    await audit(c, admin, hold ? 'rewards.held' : 'rewards.hold_lifted', 'promo_reward', id, { note, unlocked });
    return { riderId: r.rider_id as string, onHold: hold, unlocked };
  });
  await publishReward(ctx, out.riderId, 'updated');
  return { id, onHold: out.onHold, unlocked: out.unlocked };
}

export async function listFlags(ctx: Ctx, o: { status: 'open' | 'cleared' | 'forfeited' | 'all'; campaignId?: string; limit: number; offset: number }) {
  const where = `($1::text = 'all' OR f.status = $1) AND ($2::uuid IS NULL OR r.campaign_id = $2)`;
  const args = [o.status, o.campaignId ?? null];
  const total = n((await one(ctx.db, `SELECT count(*) AS n FROM promo_flags f JOIN promo_rewards r ON r.id = f.reward_id WHERE ${where}`, args))!.n);
  const rows = await many(ctx.db, `SELECT f.*, r.status AS reward_status, r.on_hold, r.qualifying_trips, r.required_trips, k.name AS campaign,
      u.full_name AS rider, u.deleted_at, d.full_name AS driver, t.ref AS trip_ref, s.full_name AS resolved_by_name
    FROM promo_flags f JOIN promo_rewards r ON r.id = f.reward_id JOIN promo_campaigns k ON k.id = r.campaign_id JOIN users u ON u.id = f.rider_id
      LEFT JOIN users d ON d.id = f.driver_id LEFT JOIN trips t ON t.id = f.trip_id LEFT JOIN users s ON s.id = f.resolved_by
    WHERE ${where} ORDER BY (f.status = 'open') DESC, (f.severity = 'high') DESC, f.created_at DESC LIMIT $3 OFFSET $4`, [...args, o.limit, o.offset]);
  return {
    total,
    rows: rows.map((f) => ({ id: f.id, rewardId: f.reward_id, kind: f.kind, label: FLAG_LABEL[f.kind] ?? f.kind, severity: f.severity, status: f.status,
      detail: f.detail, note: f.note, campaign: f.campaign, rider: f.deleted_at ? 'Deleted account' : f.rider, driver: f.driver, tripRef: f.trip_ref,
      reward: { status: f.reward_status, onHold: f.on_hold, qualifyingTrips: f.qualifying_trips, requiredTrips: f.required_trips },
      at: f.created_at, resolvedAt: f.resolved_at, resolvedBy: f.resolved_by_name })),
  };
}

/**
 * Resolve a flag. Clear: nothing wrong (the trip's own result does not change); once no high-risk flag is left open the
 * pause is lifted and a reward that already has its rides unlocks. Cancel reward: what is left is forfeited.
 */
export async function resolveFlag(ctx: Ctx, admin: AuthUser, flagId: string, action: 'clear' | 'forfeit', note: string) {
  const out = await tx(ctx.db, async (c) => {
    const f = await one(c, 'SELECT * FROM promo_flags WHERE id = $1 FOR UPDATE', [flagId]);
    if (!f) throw notFound('Flag');
    if (f.status !== 'open') throw conflict('flag_closed', 'This flag is already resolved');
    if (action === 'forfeit') {
      await c.query(`UPDATE promo_flags SET status = 'forfeited', note = $2, resolved_by = $3, resolved_at = now() WHERE id = $1`, [flagId, note, admin.id]);
      const r = await forfeit(c, f.reward_id, admin, note);
      return { riderId: f.rider_id as string, status: 'forfeited', reward: r.status as string, onHold: false, unlocked: false };
    }
    await c.query(`UPDATE promo_flags SET status = 'cleared', note = $2, resolved_by = $3, resolved_at = now() WHERE id = $1`, [flagId, note, admin.id]);
    const left = n((await one(c, `SELECT count(*) AS n FROM promo_flags WHERE reward_id = $1 AND status = 'open' AND severity = 'high'`, [f.reward_id]))!.n);
    let unlocked = false;
    if (!left) {
      await c.query('UPDATE promo_rewards SET on_hold = false WHERE id = $1', [f.reward_id]);
      unlocked = await unlockIfDue(c, f.reward_id, ctx.now());
    }
    await audit(c, admin, 'rewards.flag_cleared', 'promo_flag', flagId, { rewardId: f.reward_id, kind: f.kind, note, unlocked });
    const r = await one(c, 'SELECT status FROM promo_rewards WHERE id = $1', [f.reward_id]);
    return { riderId: f.rider_id as string, status: 'cleared', reward: r.status as string, onHold: left > 0, unlocked };
  });
  await publishReward(ctx, out.riderId, 'updated');
  return { id: flagId, status: out.status, rewardStatus: out.reward, onHold: out.onHold, unlocked: out.unlocked };
}

/** Cancel a reward directly (e.g. fraud found outside a flag). Credit already used is not taken back. */
export async function forfeitReward(ctx: Ctx, admin: AuthUser, id: string, note: string) {
  const r = await tx(ctx.db, (c) => forfeit(c, id, admin, note));
  await publishReward(ctx, r.rider_id, 'updated');
  return row(r);
}
