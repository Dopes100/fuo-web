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

/** Pricing rules from price_rules('default'), merged over the prototype defaults. */
export async function priceRules(q: Q): Promise<PriceRules> {
  const r = await q.query(`SELECT value FROM price_rules WHERE key = 'default'`);
  const v = r.rows[0]?.value ?? {};
  return { ...DEFAULT_RULES, ...v, hire: { ...DEFAULT_RULES.hire, ...(v.hire ?? {}) }, maxPax: { ...DEFAULT_RULES.maxPax, ...(v.maxPax ?? {}) } };
}
