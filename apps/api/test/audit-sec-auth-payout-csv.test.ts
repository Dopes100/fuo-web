/**
 * Audit (sec-auth): the bank bulk-payment file must not carry spreadsheet formulas typed by a driver.
 * The other two CSV exports (prelaunch/service.ts cell(), payments/admin.ts cell()) neutralise cells that start
 * with = + - @; payments/payouts.ts csvCell() only adds quotes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup, driverSeed } from './helpers.js';

let h: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { h = await setup(); });
afterAll(async () => { await h.close(); });

describe('payout bank file', () => {
  it('a bank-account holder name that starts with "=" is not written as a live formula', async () => {
    const admin = await h.staffLogin('admin@fuo.test');
    const driver = await h.otpLogin(driverSeed('d2').phone);
    const holder = '=HYPERLINK("https://example.invalid/?"&E2,"T Mokoena")';
    const saved = await h.call('PUT', '/v1/driver/bank-account', driver.accessToken, { accountHolder: holder, bankName: 'Capitec', branchCode: '470010', accountType: 'savings', accountNumber: '1234567890' });
    expect(saved.status).toBe(200);
    // Fixture: one payout already placed in a batch (the batch flow itself is covered by test/completion.test.ts).
    const batch = 'FUO-20261218-AUD1';
    await h.db.query(`INSERT INTO payouts (driver_id, amount_cents, status, period_end, batch_ref) VALUES ($1, 25000, 'processing', now(), $2)`, [driver.user.id, batch]);
    const file = await h.app.inject({ method: 'GET', url: `/v1/admin/payouts/batches/${batch}/file`, headers: { authorization: `Bearer ${admin.accessToken}` } });
    expect(file.statusCode).toBe(200);
    const row = file.body.split('\r\n')[1];
    console.log(`[audit] first data row of the bank file: ${row.slice(0, 110)}`);
    const firstCell = row.startsWith('"') ? row.slice(1) : row;
    expect(/^[=+\-@]/.test(firstCell)).toBe(false);
  });
});
