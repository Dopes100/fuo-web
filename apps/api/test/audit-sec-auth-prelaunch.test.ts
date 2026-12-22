/**
 * Audit (sec-auth): the public pre-registration form.
 * src/modules/prelaunch/service.ts withdraw(): "same answer either way, so nobody can test which numbers signed up",
 * and removal "needs the phone number and the referral code we showed after signing up".
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

let h: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { h = await setup(); });
afterAll(async () => { await h.close(); });

const PHONE = '+27825553001';
const form = (over: Record<string, unknown> = {}) => ({
  role: 'rider', firstName: 'Thandi', lastName: 'Nkosi', phone: PHONE, email: 'thandi@example.com', country: 'ZA', city: 'Johannesburg',
  consent: true, marketing: false, rider: { services: ['rides'], business: false }, ...over,
});

describe('pre-registration', () => {
  it('a second form with only the same phone number does not reveal or change the first person\'s sign-up', async () => {
    const mine = await h.call('POST', '/v1/prelaunch/signups', null, form());
    expect(mine.status).toBe(200);
    const other = await h.call('POST', '/v1/prelaunch/signups', null, form({ firstName: 'Someone', lastName: 'Else', email: 'someone.else@example.net', city: 'Elsewhere', marketing: true }));
    const row = (await h.db.query('SELECT first_name, email, city, marketing_opt_in FROM prelaunch_signups WHERE phone = $1', [PHONE])).rows[0];
    console.log(`[audit] second form, same phone: status ${other.status}, already=${other.body?.already}, same referral code returned=${other.body?.referralCode === mine.body.referralCode}; stored row now ${JSON.stringify(row)}`);
    expect(other.body?.referralCode).not.toBe(mine.body.referralCode);
    expect(row.email).toBe('thandi@example.com');
    expect(row.marketing_opt_in).toBe(false);
  });

  it('...and cannot then remove it', async () => {
    const again = await h.call('POST', '/v1/prelaunch/signups', null, form({ firstName: 'Someone', lastName: 'Else' }));
    await h.call('POST', '/v1/prelaunch/withdraw', null, { phone: PHONE, referralCode: again.body.referralCode });
    const n = (await h.db.query('SELECT count(*)::int AS n FROM prelaunch_signups WHERE phone = $1', [PHONE])).rows[0].n;
    console.log(`[audit] rows left for that phone after a withdraw sent by the second person: ${n}`);
    expect(n).toBe(1);
  });
});
