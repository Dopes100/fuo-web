/**
 * Paying drivers.
 *  1. Driver saves bank details once (account number stored encrypted; FUO staff see the last 4 digits).
 *  2. Finance runs the weekly payout (POST /v1/admin/payouts/run): one payout per driver owed >= R100.
 *  3a. PAYOUT_PROVIDER=manual: finance downloads a bulk-payment CSV, uploads it to the bank, then marks
 *      the batch paid with the bank's reference. 3b. paystack: each payout is sent as a transfer.
 * The ledger moves the amount from driver_payable to bank only when a payout is marked paid.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { one, many } from '../../db/pool.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { encrypt, decrypt } from '../../lib/crypto.js';
import { audit } from '../../lib/audit.js';
import { notify } from '../../lib/notify.js';
import { rands } from '../../lib/money.js';
import { createPayouts as createPayoutRows, markPayoutPaid } from './service.js';
import { payoutBlock } from './earnings.js';

export interface BankDetails { accountHolder: string; bankName: string; branchCode: string; accountType: 'cheque' | 'savings' | 'transmission'; accountNumber: string }

export async function saveBank(ctx: Ctx, user: AuthUser, b: BankDetails) {
  const acct = b.accountNumber.replace(/\s/g, '');
  if (!/^\d{6,16}$/.test(acct)) throw badRequest('account_number', 'Enter the account number (digits only)');
  if (!/^\d{6}$/.test(b.branchCode)) throw badRequest('branch_code', 'Enter the 6-digit branch code');
  await ctx.db.query(`INSERT INTO driver_bank_accounts (driver_id, account_holder, bank_name, branch_code, account_type, account_enc, account_last4)
    VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (driver_id) DO UPDATE SET account_holder = EXCLUDED.account_holder, bank_name = EXCLUDED.bank_name, branch_code = EXCLUDED.branch_code,
      account_type = EXCLUDED.account_type, account_enc = EXCLUDED.account_enc, account_last4 = EXCLUDED.account_last4,
      provider_recipient_ref = NULL, verified = false, updated_at = now()`,
    [user.id, b.accountHolder, b.bankName, b.branchCode, b.accountType, encrypt(ctx.cfg.DATA_ENCRYPTION_KEY, acct), acct.slice(-4)]);
  await audit(ctx.db, user, 'driver.bank_changed', 'user', user.id, { last4: acct.slice(-4) });
  // Changing bank details is a classic fraud move: tell the driver on every channel.
  await notify(ctx.db, user.id, { template: 'bank_changed', title: 'Bank details changed', body: `Your payout account was changed to one ending ${acct.slice(-4)}. If this was not you, call FUO now.`, sms: 'always' });
  return myBank(ctx, user);
}

export const myBank = (ctx: Ctx, user: AuthUser) =>
  one(ctx.db, `SELECT account_holder, bank_name, branch_code, account_type, '••••' || account_last4 AS account, verified, updated_at FROM driver_bank_accounts WHERE driver_id = $1`, [user.id]);

/** Create the payout rows, then send them with the payout provider. */
export async function runPayouts(ctx: Ctx, admin: AuthUser, minCents = 10000, stepUpToken?: string | string[]) {
  const created = await createPayoutRows(ctx, admin, minCents, stepUpToken);
  const batch = `FUO-${ctx.now().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const out = [];
  for (const p of created) {
    const block = await payoutBlock(ctx.db, p.driver_id);
    if (block) {
      await ctx.db.query(`UPDATE payouts SET status = 'failed', failure_reason = $3, batch_ref = $2 WHERE id = $1`, [p.id, batch, block]);
      await notify(ctx.db, p.driver_id, block === 'no_bank_details'
        ? { template: 'payout_no_bank', title: 'Add your bank details', body: `FUO owes you ${rands(Number(p.amount_cents))}. Add your bank details in the app to get paid.` }
        : { template: 'payout_held', title: 'Payout on hold', body: block === 'bank_not_verified' ? `FUO owes you ${rands(Number(p.amount_cents))}. We are verifying your bank account; you will be paid once it is confirmed.` : 'Your payout is on hold until your driver account is approved.' });
      out.push({ id: p.id, status: 'failed', reason: block });
      continue;
    }
    const bank = await one(ctx.db, 'SELECT * FROM driver_bank_accounts WHERE driver_id = $1', [p.driver_id]);
    const r = await ctx.payouts.pay({ holder: bank.account_holder, bankName: bank.bank_name, branchCode: bank.branch_code,
      accountNumber: decrypt(ctx.cfg.DATA_ENCRYPTION_KEY, bank.account_enc), accountType: bank.account_type, recipientRef: bank.provider_recipient_ref },
      Number(p.amount_cents), `payout-${p.id}`);
    if (r.recipientRef) await ctx.db.query('UPDATE driver_bank_accounts SET provider_recipient_ref = $2 WHERE driver_id = $1', [p.driver_id, r.recipientRef]);
    if (r.status === 'paid') { await markPayoutPaid(ctx, admin, p.id, r.ref ?? batch); out.push({ id: p.id, status: 'paid' }); continue; }
    await ctx.db.query(`UPDATE payouts SET status = $2, provider_ref = $3, failure_reason = $4, batch_ref = $5 WHERE id = $1`,
      [p.id, r.status, r.ref ?? null, r.error ?? null, batch]);
    out.push({ id: p.id, status: r.status, reason: r.error });
  }
  await audit(ctx.db, admin, 'payouts.run', 'payouts', undefined, { batch, count: out.length, provider: ctx.payouts.name });
  return { batch, provider: ctx.payouts.name, payouts: out };
}

// A cell starting with = + - @ (or tab / CR) would run as a formula in a spreadsheet: prefix it with '.
const csvCell = (v: unknown) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

/**
 * Bulk-payment file for the bank (one row per payout in the batch). Columns follow the common South African
 * "beneficiary payment import" layout; check the exact column order your bank's business portal expects.
 */
export async function batchCsv(ctx: Ctx, admin: AuthUser, batch: string) {
  const rows = await many(ctx.db, `SELECT p.id, p.amount_cents, b.account_holder, b.bank_name, b.branch_code, b.account_type, b.account_enc, u.phone
    FROM payouts p JOIN driver_bank_accounts b ON b.driver_id = p.driver_id JOIN users u ON u.id = p.driver_id
    WHERE p.batch_ref = $1 AND p.status = 'processing' ORDER BY p.created_at`, [batch]);
  if (!rows.length) throw notFound('Batch');
  await audit(ctx.db, admin, 'payouts.file_downloaded', 'payouts', undefined, { batch, rows: rows.length });
  const head = ['Beneficiary name', 'Bank', 'Branch code', 'Account type', 'Account number', 'Amount (ZAR)', 'Their reference', 'Our reference', 'Payout ID'];
  const lines = rows.map((r) => [r.account_holder, r.bank_name, r.branch_code, r.account_type, decrypt(ctx.cfg.DATA_ENCRYPTION_KEY, r.account_enc),
    (Number(r.amount_cents) / 100).toFixed(2), 'FUO EARNINGS', batch, r.id].map(csvCell).join(','));
  return [head.join(','), ...lines].join('\r\n') + '\r\n';
}

/** After the bank confirms the batch: mark every payout in it paid (moves the ledger). */
export async function markBatchPaid(ctx: Ctx, admin: AuthUser, batch: string, bankRef: string) {
  const rows = await many(ctx.db, `SELECT id, driver_id, amount_cents FROM payouts WHERE batch_ref = $1 AND status = 'processing'`, [batch]);
  for (const p of rows) {
    await markPayoutPaid(ctx, admin, p.id, bankRef);
    await notify(ctx.db, p.driver_id, { template: 'payout_paid', title: 'You have been paid', body: `${rands(Number(p.amount_cents))} is on its way to your bank account.` });
  }
  return { batch, paid: rows.length };
}

export const listPayouts = (ctx: Ctx) => many(ctx.db, `SELECT p.id, p.amount_cents, p.status, p.batch_ref, p.failure_reason, p.created_at, p.paid_at, u.full_name
  FROM payouts p JOIN users u ON u.id = p.driver_id ORDER BY p.created_at DESC LIMIT 200`);
