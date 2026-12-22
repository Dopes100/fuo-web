/**
 * Double-entry ledger. Debit = positive, credit = negative; every journal sums to zero
 * (enforced again by a database trigger). Entries are append-only: corrections are new journals.
 *
 * Accounts
 *   gateway_clearing        asset      money collected by the card gateway, not yet settled
 *   bank                    asset      FUO's bank account
 *   corporate_receivable:X  asset      owed to FUO by organisation X (monthly invoice)
 *   split_receivable:T      asset      shares of split trip T that the other riders still owe
 *   rider_wallet:X          liability  wallet balance FUO holds for rider X
 *   driver_payable:X        liability  earnings FUO owes driver X
 *   platform_revenue        revenue    FUO's commission (the 20%)
 *   gateway_fees            expense    card fees, paid by FUO, never by the driver
 *   promotions              expense    vouchers / wallet credits given by FUO
 *   reward_credit           expense    Founding Riders reward credit used on trips (FUO pays the driver's full share)
 *   getaway_held:B          liability  FUO Getaway payments for booking B, held until the holiday is delivered
 */
import type { Q } from '../../db/pool.js';
import { splitFare, assertCents } from '../../lib/money.js';
import { badRequest } from '../../lib/errors.js';

/**
 * Serialise work on one thing (a wallet, a payment, a payout run) across every API copy. Transaction-scoped:
 * released at COMMIT or ROLLBACK, so call it inside tx(). Take several in a fixed order to avoid deadlocks.
 */
export async function lockScope(q: Q, key: string) {
  await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
}
/** One wallet at a time: every wallet debit takes this lock, then checks the balance. */
export const lockWallet = (q: Q, riderId: string) => lockScope(q, `wallet:rider_wallet:${riderId}`);

export type AccountKind = 'asset' | 'liability' | 'revenue' | 'expense';
const SYSTEM: Record<string, [AccountKind, string]> = {
  gateway_clearing: ['asset', 'Card gateway clearing'],
  bank: ['asset', 'FUO bank account'],
  platform_revenue: ['revenue', 'FUO platform fee (commission)'],
  gateway_fees: ['expense', 'Card gateway fees'],
  promotions: ['expense', 'Promotions and vouchers'],
  reward_credit: ['expense', 'Reward credit used on trips (Founding Riders): FUO pays the driver’s normal share'],
  chargebacks: ['expense', 'Chargebacks lost'],
  driver_adjustments: ['expense', 'Manual driver adjustments (bonuses, corrections)'],
};

export async function account(q: Q, code: string): Promise<string> {
  let kind: AccountKind, name: string, owner: string | null = null;
  if (SYSTEM[code]) [kind, name] = SYSTEM[code];
  else {
    const [prefix, id] = code.split(':');
    if (!id) throw new Error(`Unknown ledger account ${code}`);
    owner = prefix === 'corporate_receivable' || prefix === 'split_receivable' || prefix === 'getaway_held' ? null : id;
    if (prefix === 'rider_wallet') { kind = 'liability'; name = 'Rider wallet'; }
    else if (prefix === 'driver_payable') { kind = 'liability'; name = 'Driver earnings payable'; }
    else if (prefix === 'corporate_receivable') { kind = 'asset'; name = 'Corporate receivable'; }
    else if (prefix === 'split_receivable') { kind = 'asset'; name = 'Split fare shares still owed'; }
    else if (prefix === 'getaway_held') { kind = 'liability'; name = 'Getaway payments held until the holiday is delivered'; }
    else if (prefix === 'wallet_hold') { kind = 'liability'; name = 'Wallet money held for a trip in progress'; }
    else if (prefix === 'rider_receivable') { kind = 'asset'; name = 'Trip money a rider still owes'; }
    else throw new Error(`Unknown ledger account ${code}`);
  }
  const r = await q.query(
    `INSERT INTO ledger_accounts (code, kind, owner_id, name) VALUES ($1,$2,$3,$4)
     ON CONFLICT (code) DO UPDATE SET code = EXCLUDED.code RETURNING id`, [code, kind, owner, name]);
  return r.rows[0].id;
}

export interface Posting { account: string; cents: number }
export interface JournalInput { kind: string; refType?: string; refId?: string; memo?: string; idempotencyKey?: string; lines: Posting[] }

/** Post a balanced journal. Must be called inside a transaction. Idempotent by idempotencyKey. */
export async function post(q: Q, j: JournalInput): Promise<{ journalId: string; duplicate: boolean }> {
  const lines = j.lines.filter((l) => l.cents !== 0);
  lines.forEach((l) => assertCents(l.cents, l.account));
  const sum = lines.reduce((s, l) => s + l.cents, 0);
  if (sum !== 0) throw new Error(`Journal ${j.kind} does not balance (off by ${sum} cents)`);
  if (j.idempotencyKey) {
    const ex = await q.query('SELECT id FROM ledger_journals WHERE idempotency_key = $1', [j.idempotencyKey]);
    if (ex.rows[0]) return { journalId: ex.rows[0].id, duplicate: true };
  }
  // A FUO Wallet never goes below zero: lock each wallet this journal takes money from, then check what is left.
  const net = new Map<string, number>();
  for (const l of lines) if (l.account.startsWith('rider_wallet:')) net.set(l.account, (net.get(l.account) ?? 0) + l.cents);
  for (const [code, cents] of [...net].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (cents <= 0) continue;
    await lockScope(q, `wallet:${code}`);
    if ((await owed(q, code)) < cents) throw badRequest('insufficient_wallet_balance', 'There is not enough money in the FUO Wallet for this');
  }
  const jr = await q.query(
    'INSERT INTO ledger_journals (kind, ref_type, ref_id, memo, idempotency_key) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [j.kind, j.refType ?? null, j.refId ?? null, j.memo ?? null, j.idempotencyKey ?? null]);
  const journalId = jr.rows[0].id;
  for (const l of lines) {
    await q.query('INSERT INTO ledger_entries (journal_id, account_id, amount_cents) VALUES ($1,$2,$3)', [journalId, await account(q, l.account), l.cents]);
  }
  return { journalId, duplicate: false };
}

export async function balance(q: Q, code: string): Promise<number> {
  const r = await q.query(
    `SELECT coalesce(sum(e.amount_cents),0)::bigint AS b FROM ledger_accounts a
     LEFT JOIN ledger_entries e ON e.account_id = a.id WHERE a.code = $1`, [code]);
  return Number(r.rows[0]?.b ?? 0);
}
/** Liabilities are stored as credits (negative); this returns what FUO owes as a positive number. */
export const owed = async (q: Q, code: string) => { const b = await balance(q, code); return b === 0 ? 0 : -b; };

export type FundingSource = { kind: 'card'; gatewayFeeCents: number } | { kind: 'wallet'; riderId: string } | { kind: 'corporate'; orgId: string };

/**
 * Lines for a completed trip:
 *   Dr source            fare + waiting fee
 *   Cr driver_payable    80% of fare + 100% waiting fee
 *   Cr platform_revenue  20% of fare
 * and, for cards, FUO's gateway fee: Dr gateway_fees / Cr gateway_clearing.
 */
export function tripPaymentLines(p: { fareCents: number; waitingFeeCents: number; platformFeeBps: number; driverId: string; source: FundingSource;
  /** Split fares: the part other riders still owe, booked to split_receivable:<tripId>. */
  split?: { tripId: string; othersCents: number };
  /** Promo code: FUO pays this part of the fare (Dr promotions); the driver's share is still on the full fare. */
  discountCents?: number;
  /** Part of the fare the rider could not pay yet (booked to rider_receivable:<rider>, settled by "Pay now"). */
  owed?: { riderId: string; cents: number };
  /** Reward credit (Founding Riders): FUO pays this part (Dr reward_credit); the driver's share is still on the full fare. */
  rewardCents?: number }): Posting[] {
  const s = splitFare(p.fareCents, p.platformFeeBps, p.waitingFeeCents);
  const total = p.fareCents + p.waitingFeeCents;
  const src = p.source.kind === 'card' ? 'gateway_clearing' : p.source.kind === 'wallet' ? `rider_wallet:${p.source.riderId}` : `corporate_receivable:${p.source.orgId}`;
  const others = p.split?.othersCents ?? 0, disc = p.discountCents ?? 0, owe = p.owed?.cents ?? 0, rw = p.rewardCents ?? 0;
  const lines: Posting[] = [
    { account: src, cents: total - others - disc - owe - rw },
    ...(owe ? [{ account: `rider_receivable:${p.owed!.riderId}`, cents: owe }] : []),
    ...(disc ? [{ account: 'promotions', cents: disc }] : []),
    ...(rw ? [{ account: 'reward_credit', cents: rw }] : []),
    ...(others ? [{ account: `split_receivable:${p.split!.tripId}`, cents: others }] : []),
    { account: `driver_payable:${p.driverId}`, cents: -s.driverTotal },
    { account: 'platform_revenue', cents: -s.platformFee },
  ];
  if (p.source.kind === 'card' && p.source.gatewayFeeCents > 0) {
    lines.push({ account: 'gateway_fees', cents: p.source.gatewayFeeCents }, { account: 'gateway_clearing', cents: -p.source.gatewayFeeCents });
  }
  return lines;
}
