import type { Q } from '../db/pool.js';
import { DEFAULT_RULES, PriceRules } from '../modules/pricing/rules.js';

export const DEFAULT_PLATFORM_FEE_BPS = 2000; // 20% platform / 80% driver

export async function getSetting<T>(q: Q, key: string, fallback: T): Promise<T> {
  const r = await q.query('SELECT value FROM platform_settings WHERE key = $1', [key]);
  return r.rows[0] ? (r.rows[0].value as T) : fallback;
}

export async function platformFeeBps(q: Q): Promise<number> {
  const v = Number(await getSetting(q, 'platform_fee_bps', DEFAULT_PLATFORM_FEE_BPS));
  if (!Number.isInteger(v) || v < 0 || v > 5000) throw new Error(`platform_fee_bps setting is invalid: ${v}`);
  return v;
}

export interface LaunchOffer { active: boolean; feeBps: number; rides: number }
export const DEFAULT_LAUNCH_OFFER: LaunchOffer = { active: true, feeBps: 1000, rides: 20 };

/** The launch offer for new drivers (default: 10% commission, so the driver keeps 90%, on their first 20 rides). */
export async function launchOffer(q: Q): Promise<LaunchOffer> {
  const v = { ...DEFAULT_LAUNCH_OFFER, ...(await getSetting<Partial<LaunchOffer>>(q, 'launch_offer', {})) };
  if (!Number.isInteger(v.feeBps) || v.feeBps < 0 || v.feeBps > 5000 || !Number.isInteger(v.rides) || v.rides < 0) throw new Error('launch_offer setting is invalid');
  return { active: !!v.active, feeBps: v.feeBps, rides: v.rides };
}

/** Where a driver stands on the launch offer. Rides count once accepted and not cancelled; a cancelled ride frees its place. */
export async function driverLaunchOffer(q: Q, driverId: string) {
  const o = await launchOffer(q);
  const r = await q.query(`SELECT count(*)::int AS used, count(*) FILTER (WHERE status = 'completed')::int AS completed FROM trips
    WHERE driver_id = $1 AND launch_offer AND status NOT IN ('cancelled','no_driver')`, [driverId]);
  const used = r.rows[0].used as number, completed = r.rows[0].completed as number;
  const left = Math.max(0, o.rides - used);
  return { active: o.active && left > 0, feeBps: o.feeBps, driverPercent: 100 - o.feeBps / 100, rides: o.rides, used, completed, left };
}

/** Pricing rules from price_rules('default'), merged over the prototype defaults. */
export async function priceRules(q: Q): Promise<PriceRules> {
  const r = await q.query(`SELECT value FROM price_rules WHERE key = 'default'`);
  const v = r.rows[0]?.value ?? {};
  return { ...DEFAULT_RULES, ...v, hire: { ...DEFAULT_RULES.hire, ...(v.hire ?? {}) }, maxPax: { ...DEFAULT_RULES.maxPax, ...(v.maxPax ?? {}) } };
}
