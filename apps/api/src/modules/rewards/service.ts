/**
 * FUO Founding Riders Rewards: promotional reward credit for the first verified riders.
 *
 *  1. A rider verifies their identity -> if a campaign is active and has room, they get the reward (R150 at launch),
 *     LOCKED, in the same transaction. The rider limit and the budget are enforced by the database (atomic counter
 *     with CHECK constraints) and there is one reward per person (keyed hash of the verified ID number).
 *  2. Every completed trip the rider pays in full is checked on the server: counted, or excluded with a reason
 *     (company trip, paid with promotions or below the minimum fare, too short, same driver too often, too many in a day,
 *     rider and driver the same person). Never counted twice (one row per reward and trip).
 *  3. The trip that reaches the required number (25 at launch) unlocks the credit in the same transaction, with a push.
 *  4. Unlocked credit pays for trips (fully, or with the card or wallet for the rest). FUO funds it: the driver is paid
 *     their normal share (ledger: Dr reward_credit, Cr driver_payable and platform_revenue). Refunds, disputes,
 *     cancellations and expiry are handled here too.
 *
 * Giving or unlocking a reward is an internal promotional ledger entry: no bank, card or gateway transaction.
 * Promotional credit cannot be withdrawn, transferred or exchanged for cash. The apps can only read it.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { ch } from '../../context.js';
import { one, many, tx, Q } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { notify } from '../../lib/notify.js';
import { audit } from '../../lib/audit.js';
import { lockScope, post } from '../payments/ledger.js';
import { getSetting } from '../../lib/settings.js';
import { stepUpForTotal } from '../../lib/stepup.js';

export const FOUNDING_KEY = 'founding_riders';
const TZ = 'Africa/Johannesburg';
const DAY = 86_400_000;
const STAFF = ['admin', 'security', 'support', 'analyst', 'corporate_admin'];

// ---------- Wording ----------
/** R150, or R150.50: whole rands without cents, as in FUO's wording. */
export const rand = (c: number) => `R${(c / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const thousands = (n: number) => n.toLocaleString('en-US');
const dateText = (d: Date | string) => new Date(d).toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', year: 'numeric', timeZone: TZ });
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const localDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

/** The welcome popup, exactly as FUO wrote it (numbers from the campaign settings). */
export function welcomeText(c: { max_participants: number; reward_cents: number; required_trips: number }) {
  return {
    title: 'Welcome to FUO!',
    lines: [`You’re one of our first ${thousands(c.max_participants)} Founding Riders.`,
      `We’ve added ${rand(c.reward_cents)} to your FUO Wallet. Complete your first ${c.required_trips} qualifying rides to unlock your reward.`],
    buttons: ['View My Reward', 'Continue to FUO'],
  };
}
/** The unlock popup and push, exactly as FUO wrote it. */
export function unlockText(cents: number) {
  return { title: `Congratulations! Your ${rand(cents)} reward is unlocked.`, body: `Your loyalty deserves a reward. You can now use your ${rand(cents)} towards your next FUO rides.` };
}

/** Terms and conditions, written from the campaign's own settings so they always match the rules the server applies. */
export function terms(c: any) {
  const km = c.min_distance_m >= 1000 ? `${+(c.min_distance_m / 1000).toFixed(1)} km` : `${c.min_distance_m} m`;
  const min = Math.max(1, Math.round(c.min_duration_s / 60));
  return [
    `Open to the first ${thousands(c.max_participants)} riders who verify their identity in the FUO app. One reward per person: the same ID number on another account does not get a second reward. FUO staff accounts can’t take part.`,
    `${rand(c.reward_cents)} promotional credit is added to your FUO Wallet. It stays locked until you complete ${c.required_trips} qualifying rides within ${c.qualify_days} days of joining. No deposit or payment is needed to join.`,
    `A qualifying ride is completed and paid, and you pay at least ${rand(c.min_fare_cents)} of it yourself by card or FUO Wallet (tips, promo discounts and reward credit don’t count). Cancelled, refunded, disputed, company-paid and fraudulent rides don’t count.`,
    `To keep it fair, at most ${c.max_trips_per_day} rides a day and ${c.max_trips_per_driver} rides with the same driver count, and rides shorter than ${km} or ${min} minute${min === 1 ? '' : 's'} don’t count.`,
    `Your credit unlocks automatically straight after your ${ordinal(c.required_trips)} qualifying ride. You can then use it on FUO rides for ${c.valid_days} days; credit not used by then expires.`,
    'Pay a ride fully with your credit, or use it together with your card or FUO Wallet. It can’t be used for tips, company rides, split fares, FUO VIP Escort, day hire or Getaway trips.',
    'Promotional credit cannot be withdrawn, transferred or exchanged for cash.',
    'Your driver is paid their normal earnings on every ride: FUO pays for the credit.',
    'FUO may pause or cancel a reward if it finds fraud, rider-driver collusion or more than one account per person.',
  ];
}

const REASON: Record<string, string> = {
  company_trip: 'Company-paid rides don’t count',
  below_minimum: 'Below the minimum qualifying fare',
  paid_with_promotions: 'Mostly paid with promotions: you paid less than the minimum yourself',
  too_short: 'Too short to count',
  same_driver_limit: 'You’ve reached the limit of rides with this driver',
  daily_limit: 'You’ve reached the daily limit of rides that count',
  same_person: 'Under review',
  account_blocked: 'Payments on your account are paused',
  after_deadline: 'After the qualification deadline',
  before_joining: 'Before you joined',
  refunded: 'Refunded',
  disputed: 'Payment disputed',
};
const TX_LABEL: Record<string, string> = {
  allocate: 'Founding Rider reward added (locked)', unlock: 'Reward unlocked', reserve: 'Set aside for a ride', release: 'Returned from a ride',
  redeem: 'Used on a ride', restore: 'Given back by FUO', expire: 'Expired', forfeit: 'Cancelled by FUO',
};
const STATUS_LABEL: Record<string, string> = { locked: 'Locked Reward', available: 'Available Reward', used: 'Reward used', expired: 'Reward expired', forfeited: 'Reward cancelled' };

// ---------- Ledger helpers ----------
type Bucket = 'locked' | 'available' | 'reserved' | 'redeemed' | 'expired' | 'forfeited';
const done = async (c: Q, key: string) => !!(await one(c, 'SELECT 1 FROM promo_reward_transactions WHERE idempotency_key = $1', [key]));
const lockReward = (c: Q, id: string) => one(c, 'SELECT * FROM promo_rewards WHERE id = $1 FOR UPDATE', [id]);

/** Record one movement of credit with the balances after it (r must be the row as updated). The key makes it happen once. */
async function record(c: Q, r: any, kind: string, cents: number, o: { key: string; tripId?: string | null; journalId?: string | null; actor?: string | null; note?: string | null; driverCents?: number }) {
  await c.query(`INSERT INTO promo_reward_transactions (reward_id, rider_id, kind, cents, trip_id, journal_id, driver_cents, idempotency_key, actor_id, note,
      locked_after, available_after, reserved_after, redeemed_after) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [r.id, r.rider_id, kind, cents, o.tripId ?? null, o.journalId ?? null, o.driverCents ?? 0, o.key, o.actor ?? null, o.note ?? null,
      r.locked_cents, r.available_cents, r.reserved_cents, r.redeemed_cents]);
}

/** Move credit between buckets; refused (null) if the source bucket does not hold enough. Buckets come from a fixed list. */
function move(c: Q, id: string, from: Bucket, to: Bucket, cents: number) {
  return one(c, `UPDATE promo_rewards SET ${from}_cents = ${from}_cents - $2, ${to}_cents = ${to}_cents + $2 WHERE id = $1 AND ${from}_cents >= $2 RETURNING *`, [id, cents]);
}

/** Once nothing is left to use, the reward is finished: used, expired or cancelled. */
async function finish(c: Q, id: string) {
  return one(c, `UPDATE promo_rewards SET status = CASE WHEN forfeited_cents > 0 THEN 'forfeited' WHEN expired_cents > 0 THEN 'expired' ELSE 'used' END
    WHERE id = $1 AND status = 'available' AND locked_cents = 0 AND available_cents = 0 AND reserved_cents = 0 RETURNING *`, [id]);
}

/** Where credit set aside for a trip goes back to: spendable while the reward is valid, otherwise expired (or cancelled). */
function backBucket(r: any, now: Date): Bucket {
  if (r.status === 'forfeited') return 'forfeited';
  if (r.status === 'expired' || (r.expires_at && new Date(r.expires_at) <= now)) return 'expired';
  return 'available';
}

// ---------- Joining ----------
export const activeCampaign = (q: Q) => one(q, `SELECT * FROM promo_campaigns WHERE status = 'active' LIMIT 1`);

/**
 * Give a newly verified rider their reward if they are eligible and there is room. Runs inside the verification
 * transaction, behind a savepoint: a problem here never stops someone being verified. Returns the reward or null.
 */
export async function enrol(c: Q, now: Date, userId: string) {
  const camp = await activeCampaign(c);
  if (!camp) return null;
  await c.query('SAVEPOINT reward_enrol');
  try {
    const r = await enrolIn(c, now, userId, camp);
    await c.query('RELEASE SAVEPOINT reward_enrol');
    return r;
  } catch (e) {
    await c.query('ROLLBACK TO SAVEPOINT reward_enrol');
    await audit(c, 'system', 'rewards.enrol_failed', 'user', userId, { campaign: camp.id, reason: (e as Error).message });
    return null;
  }
}

async function enrolIn(c: Q, now: Date, userId: string, camp: any) {
  const u = await one(c, `SELECT u.id, u.id_verified, u.identity_status, u.promo_hold, u.deleted_at,
      coalesce((SELECT array_agg(role) FROM user_roles WHERE user_id = u.id), '{}') AS roles,
      (SELECT d.number_hash FROM identity_documents d WHERE d.user_id = u.id AND d.status = 'passed' ORDER BY d.decided_at DESC NULLS LAST, d.created_at DESC LIMIT 1) AS hash
    FROM users u WHERE u.id = $1`, [userId]);
  if (!u || u.deleted_at || !u.id_verified || u.identity_status !== 'verified' || u.promo_hold || !u.hash) return null;
  if ((u.roles as string[]).some((r) => STAFF.includes(r))) return null;
  // One person, one reward: two accounts with the same ID number (or one account twice) are handled one at a time.
  await lockScope(c, `reward-person:${camp.id}:${u.hash}`);
  const mine = await one(c, 'SELECT * FROM promo_rewards WHERE campaign_id = $1 AND rider_id = $2', [camp.id, userId]);
  if (mine) return mine;
  const other = await one(c, 'SELECT rider_id FROM promo_rewards WHERE campaign_id = $1 AND identity_hash = $2', [camp.id, u.hash]);
  if (other) { await audit(c, 'system', 'rewards.duplicate_person', 'user', userId, { campaign: camp.id, rewardAccount: other.rider_id }); return null; }
  // Atomic allocation: the counter only moves while there is room, so the rider limit and the budget cannot be passed.
  const room = await one(c, `UPDATE promo_campaigns SET participants = participants + 1, allocated_cents = allocated_cents + reward_cents
    WHERE id = $1 AND status = 'active' AND participants < max_participants AND allocated_cents + reward_cents <= budget_cents RETURNING *`, [camp.id]);
  if (!room) return null;
  const r = await one(c, `INSERT INTO promo_rewards (campaign_id, rider_id, identity_hash, allocation_cents, locked_cents, required_trips, enrolled_at, qualify_by)
    VALUES ($1,$2,$3,$4,$4,$5,$6,$7) RETURNING *`, [camp.id, userId, u.hash, room.reward_cents, room.required_trips, now, new Date(now.getTime() + room.qualify_days * DAY)]);
  await record(c, r, 'allocate', Number(room.reward_cents), { key: `allocate:${r.id}`, note: `Founding Rider ${room.participants} of ${room.max_participants}` });
  await audit(c, 'system', 'rewards.enrolled', 'promo_reward', r.id, { campaign: camp.id, cents: Number(room.reward_cents), participant: room.participants });
  const w = welcomeText(room);
  await notify(c, userId, { template: 'reward.welcome', title: w.title, body: w.lines.join(' '), data: { screen: 'rewards' }, sms: 'never' });
  return r;
}

// ---------- What the rider sees ----------
export async function myRewards(ctx: Ctx, user: AuthUser) {
  const now = ctx.now();
  // A verified rider who signed up while the campaign was paused, or before it started, joins now if there is room.
  const camp = await activeCampaign(ctx.db);
  if (camp && !(await one(ctx.db, 'SELECT 1 FROM promo_rewards WHERE campaign_id = $1 AND rider_id = $2', [camp.id, user.id]))
    && (await one(ctx.db, `SELECT 1 FROM users WHERE id = $1 AND id_verified AND identity_status = 'verified'`, [user.id]))) {
    await tx(ctx.db, (c) => enrol(c, now, user.id));
  }
  const r = await one(ctx.db, `SELECT r.*, k.name, k.key, k.reward_cents, k.max_participants, k.min_fare_cents, k.qualify_days, k.valid_days,
      k.max_trips_per_day, k.max_trips_per_driver, k.min_distance_m, k.min_duration_s
    FROM promo_rewards r JOIN promo_campaigns k ON k.id = r.campaign_id WHERE r.rider_id = $1
    ORDER BY (r.status IN ('locked','available')) DESC, r.enrolled_at DESC LIMIT 1`, [user.id]);
  const wallet = await one(ctx.db, `SELECT coalesce(-sum(e.amount_cents),0)::bigint AS c FROM ledger_accounts a JOIN ledger_entries e ON e.account_id = a.id WHERE a.code = $1`, [`rider_wallet:${user.id}`]);
  const walletCents = Number(wallet?.c ?? 0);
  if (!r) return { reward: null, popup: null, terms: camp ? terms(camp) : [], walletCents };
  const tx_ = await many(ctx.db, `SELECT x.kind, x.cents, x.note, x.created_at, t.ref AS trip_ref FROM promo_reward_transactions x LEFT JOIN trips t ON t.id = x.trip_id
    WHERE x.reward_id = $1 AND x.kind <> 'reserve' AND NOT (x.kind = 'release' AND x.cents = 0) ORDER BY x.seq DESC LIMIT 50`, [r.id]);
  const checks = await many(ctx.db, `SELECT k.status, k.reason, k.paid_cents, k.created_at, t.ref AS trip_ref FROM promo_trip_checks k JOIN trips t ON t.id = k.trip_id
    WHERE k.reward_id = $1 ORDER BY k.created_at DESC LIMIT 50`, [r.id]);
  const remaining = Math.max(0, r.required_trips - r.qualifying_trips);
  const valid = r.status === 'available' && !r.on_hold && r.expires_at && new Date(r.expires_at) > now;
  const spendable = valid ? Number(r.available_cents) : 0;
  const shown = r.status === 'locked' ? Number(r.locked_cents) : r.status === 'available' ? Number(r.available_cents) + Number(r.reserved_cents) : Number(r.allocation_cents);
  const progress = `${Math.min(r.qualifying_trips, r.required_trips)}/${r.required_trips} rides completed.`;
  const next = r.status === 'locked'
    ? (remaining > 0 ? `Complete ${remaining} more ride${remaining === 1 ? '' : 's'} to unlock your ${rand(Number(r.allocation_cents))} reward.`
      : 'We’re checking your rides. Your reward unlocks as soon as the check is done.')
    : r.status === 'available' ? (r.on_hold ? 'Your reward is paused while we check some rides. We’ll let you know.' : `Use it on your next FUO rides by ${dateText(r.expires_at)}.`)
    : r.status === 'used' ? 'You’ve used all of your reward. Thank you for riding with FUO.'
    : r.status === 'expired' ? 'This reward has expired.' : 'This reward was cancelled. Contact FUO Support if you think this is a mistake.';
  // Each popup once, and only while it is still true: the welcome while the reward is locked, "unlocked" while it can be used.
  const popup = r.status === 'locked' && !r.welcome_seen_at ? { kind: 'welcome', ...welcomeText({ max_participants: r.max_participants, reward_cents: Number(r.allocation_cents), required_trips: r.required_trips }) }
    : r.status === 'available' && r.unlocked_at && !r.unlock_seen_at ? { kind: 'unlocked', ...unlockText(Number(r.allocation_cents)) }
    : null;
  return {
    reward: {
      id: r.id, campaign: { key: r.key, name: r.name, rewardCents: Number(r.reward_cents), minFareCents: Number(r.min_fare_cents), validDays: r.valid_days, qualifyDays: r.qualify_days },
      foundingRider: r.key === FOUNDING_KEY, status: r.status, statusLabel: STATUS_LABEL[r.status] ?? r.status, onHold: r.on_hold,
      amountCents: shown, allocationCents: Number(r.allocation_cents), lockedCents: Number(r.locked_cents), availableCents: Number(r.available_cents),
      reservedCents: Number(r.reserved_cents), redeemedCents: Number(r.redeemed_cents), expiredCents: Number(r.expired_cents), spendableCents: spendable,
      qualifyingTrips: Math.min(r.qualifying_trips, r.required_trips), requiredTrips: r.required_trips, remainingTrips: remaining,
      progressText: progress, nextText: next,
      enrolledAt: r.enrolled_at, qualifyBy: r.qualify_by, unlockedAt: r.unlocked_at, expiresAt: r.expires_at,
      history: tx_.map((x) => ({ kind: x.kind, label: TX_LABEL[x.kind] ?? x.kind, cents: Number(x.cents), tripRef: x.trip_ref, at: x.created_at })),
      trips: checks.map((k) => ({ tripRef: k.trip_ref, counted: k.status === 'counted', status: k.status, reason: k.reason ? REASON[k.reason] ?? k.reason : null, paidCents: Number(k.paid_cents), at: k.created_at })),
    },
    popup, terms: terms(r), walletCents,
  };
}

export async function markSeen(ctx: Ctx, user: AuthUser, popup: 'welcome' | 'unlocked') {
  const col = popup === 'welcome' ? 'welcome_seen_at' : 'unlock_seen_at';
  await ctx.db.query(`UPDATE promo_rewards SET ${col} = coalesce(${col}, $2) WHERE rider_id = $1`, [user.id, ctx.now()]);
  return { ok: true };
}

/** Credit the rider can spend now (booking screen), from the reward that expires first. */
export async function spendableCredit(q: Q, riderId: string, now: Date) {
  const r = await one(q, `SELECT id, available_cents, expires_at FROM promo_rewards WHERE rider_id = $1 AND status = 'available' AND NOT on_hold
    AND available_cents > 0 AND expires_at > $2 ORDER BY expires_at LIMIT 1`, [riderId, now]);
  return r ? { rewardId: r.id as string, cents: Number(r.available_cents), expiresAt: r.expires_at } : null;
}

// ---------- Paying for a trip with credit ----------
/**
 * Set aside credit for a trip when its payment hold is placed (idempotent: placeHold may run again). The card or wallet
 * hold is then only for the rest. Returns the cents set aside.
 */
export async function reserveForTrip(ctx: Ctx, tripId: string, wantCents: number): Promise<number> {
  return tx(ctx.db, async (c) => {
    const t = await one(c, 'SELECT id, rider_id, org_id, use_reward, reward_reserved_cents FROM trips WHERE id = $1 FOR UPDATE', [tripId]);
    if (!t?.use_reward || t.org_id || wantCents <= 0) return 0;
    if (await done(c, `reserve:${tripId}`)) return Number(t.reward_reserved_cents);
    if (await done(c, `release:${tripId}`)) return 0;
    const r = await one(c, `SELECT * FROM promo_rewards WHERE rider_id = $1 AND status = 'available' AND NOT on_hold AND available_cents > 0 AND expires_at > $2
      ORDER BY expires_at LIMIT 1 FOR UPDATE`, [t.rider_id, ctx.now()]);
    if (!r) return 0;
    const cents = Math.min(Number(r.available_cents), wantCents);
    const r2 = await move(c, r.id, 'available', 'reserved', cents);
    if (!r2) return 0;
    await record(c, r2, 'reserve', cents, { key: `reserve:${tripId}`, tripId });
    await c.query('UPDATE trips SET reward_id = $2, reward_reserved_cents = $3 WHERE id = $1', [tripId, r.id, cents]);
    return cents;
  });
}

/** The trip's journal shares: what the driver and FUO got from everything paid for it (card, wallet, credit). */
async function journalShare(c: Q, tripId: string, driverId: string) {
  const s = await one(c, `SELECT coalesce(sum(-e.amount_cents) FILTER (WHERE a.code = $2), 0)::bigint AS driver,
      coalesce(sum(-e.amount_cents) FILTER (WHERE a.code = 'platform_revenue'), 0)::bigint AS fuo,
      coalesce(sum(e.amount_cents) FILTER (WHERE a.code = 'promotions'), 0)::bigint AS promo
    FROM ledger_journals j JOIN ledger_entries e ON e.journal_id = j.id JOIN ledger_accounts a ON a.id = e.account_id
    WHERE j.kind = 'trip_payment' AND j.ref_id = $1`, [tripId, `driver_payable:${driverId}`]);
  return { driver: Number(s.driver), total: Number(s.driver) + Number(s.fuo) - Number(s.promo) };
}

/**
 * At settlement, in the same transaction as the trip payment journal: the credit that paid (cents) moves from
 * "set aside" to "used", and whatever was set aside but not needed goes back. Safe to call twice.
 */
export async function redeemForTrip(c: Q, t: any, cents: number, journalId: string | null, now: Date) {
  const tr = await one(c, 'SELECT reward_id, reward_reserved_cents, driver_id FROM trips WHERE id = $1', [t.id]);
  if (!tr?.reward_id || !Number(tr.reward_reserved_cents)) return 0;
  if (await done(c, `redeem:${t.id}`) || await done(c, `release:${t.id}`)) return Number((await one(c, 'SELECT reward_cents FROM trips WHERE id = $1', [t.id]))!.reward_cents);
  const r = await lockReward(c, tr.reward_id);
  const set = Number(tr.reward_reserved_cents), use = Math.max(0, Math.min(cents, set));
  const share = use && tr.driver_id ? await journalShare(c, t.id, tr.driver_id) : { driver: 0, total: 0 };
  const driverCents = share.total > 0 ? Math.round((use * share.driver) / share.total) : 0;
  let cur = r;
  if (use > 0) {
    cur = await move(c, r.id, 'reserved', 'redeemed', use);
    if (!cur) throw new Error(`reward ${r.id}: not enough credit set aside for trip ${t.id}`);
    await record(c, cur, 'redeem', use, { key: `redeem:${t.id}`, tripId: t.id, journalId, driverCents });
  }
  const rest = set - use;
  if (rest > 0) {
    cur = await move(c, r.id, 'reserved', backBucket(cur, now), rest);
    await record(c, cur, 'release', rest, { key: `release:${t.id}`, tripId: t.id, note: 'Not needed: the final fare was lower' });
  }
  await c.query('UPDATE trips SET reward_cents = $2 WHERE id = $1', [t.id, use]);
  await finish(c, r.id);
  return use;
}

/** The trip ended without being paid (cancelled, no driver, payment not authorised): the credit set aside goes back. */
export async function releaseForTrip(ctx: Ctx, tripId: string, why: string) {
  const t = await one(ctx.db, 'SELECT reward_id, reward_reserved_cents FROM trips WHERE id = $1', [tripId]);
  if (!t?.reward_id || !Number(t.reward_reserved_cents)) return 0;
  return tx(ctx.db, async (c) => {
    const r = await lockReward(c, t.reward_id);
    if (await done(c, `release:${tripId}`) || await done(c, `redeem:${tripId}`)) return 0;
    const cents = Number(t.reward_reserved_cents);
    const r2 = await move(c, r.id, 'reserved', backBucket(r, ctx.now()), cents);
    if (!r2) return 0;
    await record(c, r2, 'release', cents, { key: `release:${tripId}`, tripId, note: why });
    await finish(c, r.id);
    return cents;
  });
}

// ---------- Qualifying trips ----------
/** What the rider paid for a trip themselves (card or FUO Wallet, trip and balance payments), less refunds. Tips and credit are not included. */
export async function riderPaid(c: Q, tripId: string, riderId: string) {
  const r = await one(c, `SELECT coalesce(sum(p.amount_cents),0)::bigint AS paid,
      coalesce((SELECT sum(rf.amount_cents) FROM refunds rf JOIN payment_intents p2 ON p2.id = rf.payment_intent_id
        WHERE p2.trip_id = $1 AND p2.user_id = $2 AND p2.purpose IN ('trip','balance') AND rf.status = 'succeeded'),0)::bigint AS refunded
    FROM payment_intents p WHERE p.trip_id = $1 AND p.user_id = $2 AND p.purpose IN ('trip','balance')
      AND p.status IN ('succeeded','partially_refunded','refunded','refund_pending','disputed','chargeback')`, [tripId, riderId]);
  return Number(r.paid) - Number(r.refunded);
}

async function flag(c: Q, r: any, f: { kind: string; severity: 'review' | 'high'; tripId?: string | null; driverId?: string | null; detail?: Record<string, unknown>; dedupe: string; hold?: boolean }) {
  const x = await one(c, `INSERT INTO promo_flags (reward_id, rider_id, trip_id, driver_id, kind, severity, detail, dedupe_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`, [r.id, r.rider_id, f.tripId ?? null, f.driverId ?? null, f.kind, f.severity, f.detail ?? {}, f.dedupe]);
  if (f.hold) await c.query('UPDATE promo_rewards SET on_hold = true WHERE id = $1', [r.id]);
  if (x) await audit(c, 'system', `rewards.flag.${f.kind}`, 'promo_reward', r.id, { tripId: f.tripId ?? null, driverId: f.driverId ?? null, ...(f.detail ?? {}) });
}

/**
 * A trip is now paid in full: check it against each of the rider's locked rewards, count it or record why not,
 * and unlock a reward that reaches its number. Runs inside the payment transaction. Returns what changed.
 */
export async function onTripPaid(c: Q, tripId: string, now: Date) {
  const t = await one(c, 'SELECT * FROM trips WHERE id = $1', [tripId]);
  const out = { counted: 0, unlocked: [] as string[] };
  if (!t || t.status !== 'completed' || t.payment_status !== 'payment_successful') return out;
  const rewards = await many(c, `SELECT r.*, k.min_fare_cents, k.max_trips_per_day, k.max_trips_per_driver, k.min_distance_m, k.min_duration_s
    FROM promo_rewards r JOIN promo_campaigns k ON k.id = r.campaign_id WHERE r.rider_id = $1 AND r.status = 'locked' ORDER BY r.enrolled_at FOR UPDATE OF r`, [t.rider_id]);
  for (const r of rewards) {
    if (await one(c, 'SELECT 1 FROM promo_trip_checks WHERE reward_id = $1 AND trip_id = $2', [r.id, t.id])) continue;   // never counted twice
    // The day and the deadline are those of the payment (at the end of the ride, or when an owed balance was paid).
    const day = localDay(now);
    const paid = await riderPaid(c, t.id, t.rider_id);
    const durS = t.started_at && t.completed_at ? (new Date(t.completed_at).getTime() - new Date(t.started_at).getTime()) / 1000 : 0;
    let reason: string | null = null;
    if (t.completed_at && new Date(t.completed_at) < new Date(r.enrolled_at)) reason = 'before_joining';
    else if (now > new Date(r.qualify_by)) reason = 'after_deadline';
    else if (t.org_id) reason = 'company_trip';
    // Full fare before promo codes and credit: a R61 ride paid mostly with a promo is "paid with promotions", a R44 ride is "below the minimum".
    else if (paid < Number(r.min_fare_cents)) reason = Number(t.final_cents ?? 0) + Number(t.discount_cents ?? 0) >= Number(r.min_fare_cents) ? 'paid_with_promotions' : 'below_minimum';
    else if (t.driver_id === t.rider_id || (t.driver_id && await one(c, `SELECT 1 FROM identity_documents WHERE user_id = $1 AND status = 'passed' AND number_hash = $2`, [t.driver_id, r.identity_hash]))) {
      reason = 'same_person';
      await flag(c, r, { kind: 'same_person', severity: 'high', tripId: t.id, driverId: t.driver_id, detail: { note: 'The driver’s verified ID number is the rider’s own' }, dedupe: `same_person:${r.id}:${t.driver_id}`, hold: true });
    } else if (Number(t.distance_m ?? 0) < r.min_distance_m || durS < r.min_duration_s) {
      reason = 'too_short';
      await flag(c, r, { kind: 'short_trip', severity: 'review', tripId: t.id, driverId: t.driver_id, detail: { distanceM: Number(t.distance_m ?? 0), durationS: Math.round(durS) }, dedupe: `short:${t.id}` });
    } else if (Number((await one(c, `SELECT count(*) AS n FROM promo_trip_checks WHERE reward_id = $1 AND driver_id = $2 AND status = 'counted'`, [r.id, t.driver_id]))!.n) >= r.max_trips_per_driver) {
      reason = 'same_driver_limit';
      await flag(c, r, { kind: 'same_driver_often', severity: 'review', tripId: t.id, driverId: t.driver_id, detail: { limit: r.max_trips_per_driver }, dedupe: `same_driver:${r.id}:${t.driver_id}` });
    } else if (Number((await one(c, `SELECT count(*) AS n FROM promo_trip_checks WHERE reward_id = $1 AND local_day = $2 AND status = 'counted'`, [r.id, day]))!.n) >= r.max_trips_per_day) {
      reason = 'daily_limit';
    } else if (await one(c, `SELECT 1 FROM payment_flags WHERE user_id = $1 AND status = 'blocked'`, [t.rider_id])) reason = 'account_blocked';
    await c.query(`INSERT INTO promo_trip_checks (reward_id, trip_id, driver_id, status, reason, paid_cents, local_day) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [r.id, t.id, t.driver_id, reason ? 'excluded' : 'counted', reason, paid, day]);
    if (reason) continue;
    const r2 = await one(c, 'UPDATE promo_rewards SET qualifying_trips = qualifying_trips + 1 WHERE id = $1 RETURNING *', [r.id]);
    out.counted++;
    if (await unlock(c, r2, now)) out.unlocked.push(r.id);
  }
  return out;
}

/** Locked -> available once the rider has the required qualifying trips, before the deadline and not under review. */
async function unlock(c: Q, r: any, now: Date) {
  if (r.status !== 'locked' || r.on_hold || r.qualifying_trips < r.required_trips || now > new Date(r.qualify_by)) return false;
  const camp = await one(c, 'SELECT valid_days FROM promo_campaigns WHERE id = $1', [r.campaign_id]);
  const cents = Number(r.locked_cents);
  const u = await one(c, `UPDATE promo_rewards SET available_cents = available_cents + locked_cents, locked_cents = 0, status = 'available',
      unlocked_at = $2, expires_at = $3, unlock_seen_at = NULL WHERE id = $1 AND status = 'locked' RETURNING *`, [r.id, now, new Date(now.getTime() + camp.valid_days * DAY)]);
  if (!u) return false;
  await record(c, u, 'unlock', cents, { key: `unlock:${r.id}`, note: `${u.qualifying_trips} qualifying rides` });
  await audit(c, 'system', 'rewards.unlocked', 'promo_reward', r.id, { cents, trips: u.qualifying_trips });
  const m = unlockText(cents);
  await notify(c, r.rider_id, { template: 'reward.unlocked', title: m.title, body: m.body, data: { screen: 'rewards' }, sms: 'never' });
  return true;
}

/** A counted trip that was refunded or disputed: it stops counting while the reward is locked; after unlock staff review it. */
async function reverse(c: Q, k: any, why: 'refunded' | 'disputed') {
  const r = await lockReward(c, k.reward_id);
  await c.query(`UPDATE promo_trip_checks SET status = 'reversed', reason = $2 WHERE id = $1`, [k.id, why]);
  if (r.status === 'locked') {
    await c.query('UPDATE promo_rewards SET qualifying_trips = greatest(qualifying_trips - 1, 0) WHERE id = $1', [r.id]);
    await audit(c, 'system', 'rewards.trip_reversed', 'promo_reward', r.id, { tripId: k.trip_id, why });
    return;
  }
  // Already unlocked: no automatic claw-back. A refund is reviewed; a dispute also pauses the credit until staff decide.
  await flag(c, r, { kind: why === 'disputed' ? 'dispute_after_unlock' : 'refund_after_unlock', severity: why === 'disputed' ? 'high' : 'review',
    tripId: k.trip_id, detail: { status: r.status }, dedupe: `${why}:${r.id}:${k.trip_id}`, hold: why === 'disputed' && r.status === 'available' });
}

/** After a refund of a trip payment: if the rider no longer paid the minimum themselves, the trip stops counting. */
export async function onTripRefunded(c: Q, tripId: string) {
  const ks = await many(c, `SELECT k.*, r.rider_id, cp.min_fare_cents FROM promo_trip_checks k JOIN promo_rewards r ON r.id = k.reward_id
    JOIN promo_campaigns cp ON cp.id = r.campaign_id WHERE k.trip_id = $1 AND k.status = 'counted'`, [tripId]);
  for (const k of ks) if ((await riderPaid(c, tripId, k.rider_id)) < Number(k.min_fare_cents)) await reverse(c, k, 'refunded');
}

/** The rider's bank disputed a trip payment (or charged it back): the trip stops counting. */
export async function onTripDisputed(c: Q, tripId: string) {
  const ks = await many(c, `SELECT * FROM promo_trip_checks WHERE trip_id = $1 AND status = 'counted'`, [tripId]);
  for (const k of ks) await reverse(c, k, 'disputed');
}

/** FUO won the dispute (the bank returned the money): the trip counts again, and may unlock the reward. */
export async function onDisputeWon(c: Q, tripId: string, now: Date) {
  const ks = await many(c, `SELECT * FROM promo_trip_checks WHERE trip_id = $1 AND status = 'reversed' AND reason = 'disputed'`, [tripId]);
  for (const k of ks) {
    const r = await lockReward(c, k.reward_id);
    await c.query(`UPDATE promo_trip_checks SET status = 'counted', reason = NULL WHERE id = $1`, [k.id]);
    if (r.status !== 'locked') continue;
    const r2 = await one(c, 'UPDATE promo_rewards SET qualifying_trips = qualifying_trips + 1 WHERE id = $1 RETURNING *', [r.id]);
    await unlock(c, r2, now);
  }
}

// ---------- Staff actions shared with the admin module ----------
/** Cancel a reward (fraud, or the account was deleted): what is left moves to "forfeited". Credit set aside for a ride under way settles first. */
export async function forfeit(c: Q, rewardId: string, actor: AuthUser | null, note: string) {
  const r = await lockReward(c, rewardId);
  if (!r) throw notFound('Reward');
  if (!['locked', 'available'].includes(r.status)) return r;
  const cents = Number(r.locked_cents) + Number(r.available_cents);
  const u = await one(c, `UPDATE promo_rewards SET forfeited_cents = forfeited_cents + locked_cents + available_cents, locked_cents = 0, available_cents = 0,
    status = 'forfeited', on_hold = false WHERE id = $1 RETURNING *`, [rewardId]);
  await record(c, u, 'forfeit', cents, { key: `forfeit:${rewardId}`, actor: actor?.id ?? null, note });
  await c.query(`UPDATE promo_flags SET status = 'forfeited', resolved_by = $2, resolved_at = now(), note = coalesce(note, $3) WHERE reward_id = $1 AND status = 'open'`, [rewardId, actor?.id ?? null, note]);
  await audit(c, actor ?? 'system', 'rewards.forfeited', 'promo_reward', rewardId, { cents, note });
  return u;
}

/** "Delete my account": unused promotional credit can't be cashed out or moved, so it is cancelled. */
export async function forfeitForDeletedAccount(c: Q, userId: string) {
  for (const r of await many(c, `SELECT id FROM promo_rewards WHERE rider_id = $1 AND status IN ('locked','available')`, [userId])) await forfeit(c, r.id, null, 'Account deleted');
}

/** After a hold is lifted: a locked reward that already has its trips unlocks now. */
export async function unlockIfDue(c: Q, rewardId: string, now: Date) {
  const r = await lockReward(c, rewardId);
  return r ? unlock(c, r, now) : false;
}

/**
 * Give back the reward credit used on a trip (staff, e.g. after a complaint). Like a refund, FUO and the driver each
 * give back their share of what the credit paid; the credit returns to the rider's reward if it can still be used.
 */
export async function restoreTripCredit(ctx: Ctx, admin: AuthUser, tripId: string, reason: string, stepUpToken?: string | string[]) {
  const now = ctx.now();
  const limit = Number(await getSetting(ctx.db, 'refund_step_up_cents', 100000));
  const out = await tx(ctx.db, async (c) => {
    const t = await one(c, 'SELECT id, ref, rider_id, driver_id, reward_id FROM trips WHERE id = $1 FOR UPDATE', [tripId]);
    if (!t) throw notFound('Trip');
    const red = await one(c, `SELECT * FROM promo_reward_transactions WHERE trip_id = $1 AND kind = 'redeem'`, [tripId]);
    if (!red || !Number(red.cents)) throw badRequest('no_reward_credit', 'No reward credit was used on this trip');
    if (await done(c, `restore:${tripId}`)) throw conflict('already_restored', 'The reward credit for this trip was already given back');
    const r = await lockReward(c, red.reward_id);
    if (r.status === 'forfeited' || r.status === 'expired' || !r.expires_at || new Date(r.expires_at) <= now)
      throw badRequest('reward_not_valid', 'This reward has expired or was cancelled, so the credit can’t be given back.');
    const cents = Number(red.cents), driverCents = Math.min(cents, Number(red.driver_cents));
    // Like a refund: above the daily limit (counted over this person's last 24 hours) an SMS code is needed.
    const stepUp = await stepUpForTotal(ctx, c, admin, { action: 'campaign', kind: 'rewards.credit_restored', cents, limit, token: stepUpToken });
    const j = await post(c, { kind: 'reward_restore', refType: 'trip', refId: tripId, idempotencyKey: `reward-restore:${tripId}`, memo: reason, lines: [
      { account: 'reward_credit', cents: -cents },
      ...(driverCents && t.driver_id ? [{ account: `driver_payable:${t.driver_id}`, cents: driverCents }] : []),
      { account: 'platform_revenue', cents: cents - (t.driver_id ? driverCents : 0) },
    ] });
    const u = await one(c, `UPDATE promo_rewards SET redeemed_cents = redeemed_cents - $2, available_cents = available_cents + $2, status = 'available'
      WHERE id = $1 AND redeemed_cents >= $2 RETURNING *`, [r.id, cents]);
    if (!u) throw conflict('restore_failed', 'This credit can’t be given back');
    await record(c, u, 'restore', cents, { key: `restore:${tripId}`, tripId, journalId: j.journalId, actor: admin.id, note: reason, driverCents: t.driver_id ? driverCents : 0 });
    await audit(c, admin, 'rewards.credit_restored', 'trip', tripId, { cents, driverPartCents: driverCents, reason, stepUp });
    await notify(c, t.rider_id, { template: 'reward.restored', title: 'Reward credit returned', data: { screen: 'rewards' }, sms: 'never',
      body: `We’ve put ${rand(cents)} reward credit back in your FUO Wallet for trip ${t.ref}. Use it on FUO rides by ${dateText(u.expires_at)}.` });
    return { riderId: t.rider_id as string, cents, driverPartCents: t.driver_id ? driverCents : 0, platformPartCents: cents - (t.driver_id ? driverCents : 0), availableCents: Number(u.available_cents) };
  });
  await publishReward(ctx, out.riderId, 'restored');
  const { riderId: _r, ...res } = out;
  return res;
}

// ---------- Background job ----------
/** Every minute: expire rewards past their dates, remind riders a week before credit expires, return credit left on ended trips. */
export async function rewardJobs(ctx: Ctx) {
  const now = ctx.now();
  let expired = 0, reminded = 0, released = 0;
  const late = await many(ctx.db, `SELECT id FROM promo_rewards WHERE status = 'locked' AND qualify_by < $1 LIMIT 200`, [now]);
  for (const x of late) {
    await tx(ctx.db, async (c) => {
      const r = await lockReward(c, x.id);
      if (r.status !== 'locked' || new Date(r.qualify_by) >= now) return;
      const cents = Number(r.locked_cents);
      const u = await one(c, `UPDATE promo_rewards SET expired_cents = expired_cents + locked_cents, locked_cents = 0, status = 'expired' WHERE id = $1 RETURNING *`, [r.id]);
      await record(c, u, 'expire', cents, { key: `expire:${r.id}:locked`, note: `${r.qualifying_trips} of ${r.required_trips} qualifying rides by the deadline` });
      await audit(c, 'system', 'rewards.expired', 'promo_reward', r.id, { cents, stage: 'locked', trips: r.qualifying_trips });
      await notify(c, r.rider_id, { template: 'reward.expired', title: 'Your Founding Rider reward has ended', data: { screen: 'rewards' }, sms: 'never',
        body: `You completed ${r.qualifying_trips} of ${r.required_trips} qualifying rides before the deadline, so the ${rand(cents)} reward has expired. Thank you for riding with FUO.` });
      expired++;
    });
  }
  const old = await many(ctx.db, `SELECT id FROM promo_rewards WHERE status = 'available' AND available_cents > 0 AND expires_at < $1 LIMIT 200`, [now]);
  for (const x of old) {
    await tx(ctx.db, async (c) => {
      const r = await lockReward(c, x.id);
      if (r.status !== 'available' || !Number(r.available_cents) || new Date(r.expires_at) >= now) return;
      const cents = Number(r.available_cents);
      const u = await one(c, `UPDATE promo_rewards SET expired_cents = expired_cents + available_cents, available_cents = 0,
        status = CASE WHEN reserved_cents > 0 THEN status ELSE 'expired' END WHERE id = $1 RETURNING *`, [r.id]);
      await record(c, u, 'expire', cents, { key: `expire:${r.id}:available`, note: 'Not used in time' });
      await audit(c, 'system', 'rewards.expired', 'promo_reward', r.id, { cents, stage: 'available' });
      expired++;
    });
  }
  const soon = await many(ctx.db, `SELECT id, rider_id, available_cents, expires_at FROM promo_rewards WHERE status = 'available' AND NOT on_hold
    AND available_cents > 0 AND expiry_warned_at IS NULL AND expires_at > $1 AND expires_at <= $1::timestamptz + interval '7 days' LIMIT 200`, [now]);
  for (const r of soon) {
    const ok = await ctx.db.query('UPDATE promo_rewards SET expiry_warned_at = $2 WHERE id = $1 AND expiry_warned_at IS NULL', [r.id, now]);
    if (!ok.rowCount) continue;
    await notify(ctx.db, r.rider_id, { template: 'reward.expiring', title: 'Your FUO reward expires soon', data: { screen: 'rewards' }, sms: 'never',
      body: `You have ${rand(Number(r.available_cents))} reward credit left. Use it on FUO rides by ${dateText(r.expires_at)}.` });
    reminded++;
  }
  // Safety net: credit set aside for a trip that ended without being settled goes back (normally done at cancel time).
  const ended = await many(ctx.db, `SELECT t.id FROM trips t WHERE t.reward_reserved_cents > 0 AND t.status IN ('cancelled','no_driver')
    AND NOT EXISTS (SELECT 1 FROM promo_reward_transactions x WHERE x.trip_id = t.id AND x.kind IN ('release','redeem')) LIMIT 100`);
  for (const t of ended) released += await releaseForTrip(ctx, t.id, 'Trip ended');
  return { expired, reminded, released };
}

/** Tell the rider's app that their reward changed (after the transaction that changed it has committed). */
export async function publishReward(ctx: Ctx, riderId: string, what: string) {
  await ctx.publish(ch.user(riderId), { type: 'reward', what });
}
