/**
 * Audit (sec-auth): the "max 5 wrong codes per challenge" rule must hold when verify requests arrive together.
 * Each test states the behaviour the code promises (db/migrations/002_identity.sql: "Max 5 attempts").
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

let h: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { h = await setup(); });
afterAll(async () => { await h.close(); });

const wrongCodes = (right: string, n: number) => {
  const out: string[] = [];
  for (let i = 0; out.length < n; i++) { const c = String(100000 + i * 7919).slice(0, 6); if (c !== right) out.push(c); }
  return out;
};

describe('sign-in code: wrong-code limit', () => {
  it('one after another: the 6th wrong code is refused (baseline, passes)', async () => {
    const a = await h.call('POST', '/v1/auth/otp/request', null, { phone: '+27825557001' });
    const codes = wrongCodes(a.body.devCode, 6);
    const statuses: number[] = [];
    for (const code of codes) statuses.push((await h.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code })).status);
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
  });

  it('sent together: no more than 5 wrong codes are checked for one challenge', async () => {
    const a = await h.call('POST', '/v1/auth/otp/request', null, { phone: '+27825557002' });
    const codes = wrongCodes(a.body.devCode, 40);
    const res = await Promise.all(codes.map((code) => h.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code })));
    const checked = res.filter((r) => r.body?.error?.code === 'otp_wrong').length;
    const refused = res.filter((r) => r.status === 429).length;
    const row = (await h.db.query('SELECT attempts, max_attempts FROM otp_challenges WHERE id = $1', [a.body.challengeId])).rows[0];
    console.log(`[audit] 40 wrong codes sent together: ${checked} were checked, ${refused} refused; attempts column = ${row.attempts} (max ${row.max_attempts})`);
    expect(checked).toBeLessThanOrEqual(5);
  });

  it('sent together: the right code is not accepted after more than 5 wrong ones', async () => {
    const a = await h.call('POST', '/v1/auth/otp/request', null, { phone: '+27825557003' });
    const codes = [...wrongCodes(a.body.devCode, 30), a.body.devCode];
    const res = await Promise.all(codes.map((code) => h.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code })));
    const wrongChecked = res.slice(0, 30).filter((r) => r.body?.error?.code === 'otp_wrong').length;
    const last = res[30];
    console.log(`[audit] 30 wrong codes then the right one, sent together: ${wrongChecked} wrong codes checked, right code answered ${last.status}`);
    expect(wrongChecked > 5 && last.status === 200).toBe(false);
  });
  it('sent together, larger batch: still no more than 5 wrong codes are checked', async () => {
    const a = await h.call('POST', '/v1/auth/otp/request', null, { phone: '+27825557004' });
    const codes = wrongCodes(a.body.devCode, 150);
    const res = await Promise.all(codes.map((code) => h.call('POST', '/v1/auth/otp/verify', null, { challengeId: a.body.challengeId, code })));
    const checked = res.filter((r) => r.body?.error?.code === 'otp_wrong').length;
    console.log(`[audit] 150 wrong codes sent together: ${checked} were checked, ${res.filter((r) => r.status === 429).length} refused`);
    expect(checked).toBeLessThanOrEqual(5);
  });
});
