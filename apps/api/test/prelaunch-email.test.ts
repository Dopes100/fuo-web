/** Website pre-registration: everybody verifies their email address with the link FUO emails them. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setup, T } from './helpers.js';
import { applyRetention } from '../src/jobs.js';
import { DRAW_CLOSE, rulesAnswer } from '../src/modules/website/service.js';

let t: T;
let admin = '';
beforeAll(async () => { t = await setup(); admin = (await t.staffLogin('admin@fuo.test')).accessToken; });
afterAll(async () => { await t?.close(); });
beforeEach(async () => { const k = await t.redis.keys('rl-http:*'); if (k.length) await t.redis.del(...k); });   // the form's limit per address on the internet

let n = 0;
const phone = () => `+2782555${String(2000 + ++n)}`;
const form = (over: Record<string, unknown> = {}) => ({
  role: 'rider', firstName: 'Thandi', lastName: 'Nkosi', phone: phone(), email: `thandi${n}@example.com`, country: 'ZA', city: 'Johannesburg',
  consent: true, marketing: true, rider: { services: [], business: false }, ...over,
});
const send = (f: object) => t.call('POST', '/v1/prelaunch/signups', null, f);
/** Fills in the form. Returns what was typed, the server's answer and the link in the email. */
async function signUp(over: Record<string, unknown> = {}) {
  const f = form(over), r = await send(f);
  expect(r.status).toBe(200);
  return { ...f, answer: r.body, ref: r.body.verification.ref as string, link: (await mails(String(f.email))).at(-1)!.text_body.match(/https?:\/\/\S+\/verify-signup\?token=[\w-]+/)![0] as string };
}
const pathOf = (url: string) => url.replace(/^https?:\/\/[^/]+/, '');
const open = (url: string) => t.app.inject({ method: 'GET', url: pathOf(url) });
const press = (url: string) => t.app.inject({ method: 'POST', url: pathOf(url), headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: '' });
const mails = async (to: string) => (await t.db.query('SELECT * FROM email_outbox WHERE lower(to_email) = lower($1) ORDER BY created_at', [to])).rows;
const saved = async (p: string) => (await t.db.query('SELECT * FROM prelaunch_signups WHERE phone = $1', [p])).rows;
const asked = async (...refs: string[]) => (await t.call('GET', `/v1/prelaunch/verification?refs=${refs}`)).body.verified as boolean;

describe('from the form to the list', () => {
  it('sends the email, waits for the button, then says "You’re on the list" on the page and on the website', async () => {
    const s = await signUp({ email: 'journey@example.com' });
    expect(s.answer).toMatchObject({ ok: true, already: false, verification: { expiresInS: 86_400 } });
    const [m, ...more] = await mails(s.email);
    expect(more).toHaveLength(0);
    expect(m).toMatchObject({ user_id: null, subject: 'Verify your email for FUO' });
    expect(s.link).toMatch(/^http:\/\/localhost:8080\/verify-signup\?token=[\w-]{43}$/);
    for (const part of [m.html, m.text_body]) {
      expect(part).toContain('Hi Thandi,');
      expect(part).toContain('Thank you for pre-registering with FUO');
      expect(part).toContain('expires in 24 hours');
      expect(part).not.toContain('trip receipts');      // that is the app's version
      expect(part).not.toMatch(/\{\{|\}\}/);
    }
    expect(new Date(m.send_before).getTime() - new Date(m.created_at).getTime()).toBe(86_400_000);

    // Opening the link changes nothing: mail scanners open links by themselves.
    const page = await open(s.link);
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-security-policy']).toContain(`default-src 'none'`);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.body).toContain('journey@example.com');
    expect(page.body).toContain(`phone number ending in <b>${s.phone.slice(-3)}</b>`);
    expect(page.body).toContain('Verify my email');
    expect((await saved(s.phone))[0]).toMatchObject({ email: s.email, email_verified_at: null });
    expect(await asked(s.ref)).toBe(false);

    const sent = await press(s.link);
    expect(sent.statusCode).toBe(303);
    expect(new URL(String(sent.headers.location), s.link).href).toBe(s.link);
    const done = (await open(s.link)).body;
    expect(done).toContain('You’re on the list');
    expect(done).toMatch(/To enter the <b>iPhone 18 Pro draw<\/b>, do the other four steps.*follow.*like.*MY FUO.*tag at least 5 friends/);
    expect(done).not.toContain('<form');
    expect(await asked(s.ref)).toBe(true);
    const [row, ...others] = await saved(s.phone);
    expect(others).toHaveLength(0);
    expect(row).toMatchObject({ first_name: 'Thandi', city: 'Johannesburg', marketing_opt_in: true, referral_code: s.answer.referralCode });
    expect(row.email_verified_at).toBeInstanceOf(Date);

    // Pressing again changes nothing.
    expect((await press(s.link)).statusCode).toBe(303);
    expect((await saved(s.phone))[0].email_verified_at).toEqual(row.email_verified_at);
    expect((await t.db.query(`SELECT 1 FROM audit_log WHERE action = 'prelaunch.email_verified' AND entity_id = $1`, [row.id])).rowCount).toBe(1);
  });

  it('needs an email address', async () => {
    for (const email of [undefined, null, '', 'thandi', 'thandi@', 'a b@example.com']) {
      const f = form({ email });
      expect((await send(f)).status, String(email)).toBe(400);
      expect(await saved(f.phone)).toHaveLength(0);
    }
  });

  it('"Send it again": both links work, and using either one tells the website', async () => {
    const a = await signUp({ email: 'again@example.com' });
    const b = await signUp({ email: a.email, phone: a.phone });
    expect(b.link).not.toBe(a.link);
    expect(await mails(a.email)).toHaveLength(2);
    expect(await saved(a.phone)).toHaveLength(1);
    expect((await press(a.link)).statusCode).toBe(303);
    expect(await asked(a.ref, b.ref)).toBe(true);
    expect((await open(b.link)).body).toContain('You’re on the list');
  });

  it('a typing mistake in the address can be put right, and the wrong inbox can no longer change anything', async () => {
    const wrong = await signUp({ email: 'typo@exmaple.com', city: 'Durban' });
    const right = await signUp({ email: 'typo@example.com', phone: wrong.phone, city: 'Cape Town' });
    expect((await saved(wrong.phone))[0]).toMatchObject({ email: 'typo@exmaple.com', city: 'Durban' });   // nothing changes until somebody verifies
    await press(right.link);
    const row = (await saved(wrong.phone))[0];
    expect(row).toMatchObject({ email: 'typo@example.com', city: 'Cape Town', referral_code: right.answer.referralCode });
    await press(wrong.link);
    expect((await saved(wrong.phone))[0]).toEqual(row);
  });

  it('a rider can also pre-register as a driver: two sign-ups, each verified', async () => {
    const r = await signUp({ email: 'both@example.com' });
    const d = await signUp({ email: 'both@example.com', phone: r.phone, role: 'driver', rider: undefined, driver: { vehicle: 'own', prdp: 'yes', services: [] } });
    await press(d.link);
    const rows = await saved(r.phone);
    expect(rows.map((x) => [x.role, !!x.email_verified_at]).sort()).toEqual([['driver', true], ['rider', false]]);
    expect(rows.find((x) => x.role === 'driver').details).toMatchObject({ vehicle: 'own', prdp: 'yes' });
  });

  it('keeps who referred them, but nobody can refer themselves', async () => {
    const friend = await signUp();
    const s = await signUp({ referralCode: friend.answer.referralCode.toLowerCase() });
    await press(s.link);
    const [f] = await saved(friend.phone);
    expect((await saved(s.phone))[0].referred_by).toBe(f.id);
    const self = await signUp({ phone: friend.phone, referralCode: friend.answer.referralCode });
    await press(self.link);
    expect((await saved(friend.phone))[0]).toMatchObject({ id: f.id, referred_by: null });
  });
});

describe('what a stranger can do with the form', () => {
  it('a number that is on the list stays as it is, and the answer does not show that it was there', async () => {
    const mine = await signUp({ email: 'mine@example.com' });
    await press(mine.link);
    const before = (await saved(mine.phone))[0];
    const theirs = await signUp({ email: 'stranger@example.net', phone: mine.phone, firstName: 'Someone', city: 'Elsewhere' });
    expect(Object.keys(theirs.answer).sort()).toEqual(Object.keys(mine.answer).sort());
    expect(Object.keys(theirs.answer.verification).sort()).toEqual(Object.keys(mine.answer.verification).sort());
    expect(await asked(theirs.ref)).toBe(false);
    expect((await press(theirs.link)).statusCode).toBe(303);
    expect((await open(theirs.link)).body).toContain('You’re on the list');
    expect(await asked(theirs.ref)).toBe(true);
    expect((await saved(mine.phone))[0]).toEqual(before);
    await t.call('POST', '/v1/prelaunch/withdraw', null, { phone: mine.phone, referralCode: theirs.answer.referralCode });
    expect(await saved(mine.phone)).toHaveLength(1);
  });

  it('sending the form with somebody’s number and address does not show whether they verified', async () => {
    const mine = await signUp({ email: 'private@example.com' });
    await press(mine.link);
    const copy = await signUp({ email: mine.email, phone: mine.phone });
    expect(await asked(copy.ref)).toBe(false);
  });

  it('one address gets at most 5 emails an hour and 10 a day, however it is written', async () => {
    const to = ['victim@example.com', 'Victim@example.com', 'VICTIM@EXAMPLE.COM'];
    for (let i = 0; i < 5; i++) await signUp({ email: to[i % 3] });
    const f = form({ email: 'vIctim@example.com' }), sixth = await send(f);
    expect(sixth.status).toBe(429);
    expect(sixth.body.error).toMatchObject({ code: 'rate_limited', message: expect.stringContaining('spam') });
    expect(await saved(f.phone)).toHaveLength(0);
    const hour = await t.redis.keys('rl:verifyemail:to:*');
    await t.redis.del(...hour);                              // an hour later
    for (let i = 0; i < 4; i++) await signUp({ email: to[0] });   // the refused one counts as well
    await t.redis.del(...hour);
    expect((await send(form({ email: to[0] }))).status).toBe(429);
    expect(await mails(to[0]!)).toHaveLength(9);
  });

  it('a bot that fills the hidden field gets the same kind of answer, and no email goes out', async () => {
    const person = await signUp();
    const bot = await send(form({ email: 'bot@example.com', website: 'http://spam.example' }));
    expect(bot.status).toBe(200);
    expect(Object.keys(bot.body)).toEqual(Object.keys(person.answer));
    expect(bot.body.verification.ref).toMatch(/^[0-9a-f]{64}$/);
    expect(await mails('bot@example.com')).toHaveLength(0);
    expect(await asked(bot.body.verification.ref)).toBe(false);
  });

  it('what the website is given cannot verify, and made-up links are refused', async () => {
    const s = await signUp();
    const token = s.link.split('token=')[1]!;
    const keys = await t.redis.keys('signup:link:*');
    expect(keys).toContain(`signup:link:${s.ref}`);
    expect(keys.join()).not.toContain(token);
    for (const q of ['', '?token=', `?token=${s.ref}`, `?token=${'a'.repeat(43)}`, `?token=${token}&token=b`, '?token=%3Cscript%3E'])
      for (const res of [await open(`/verify-signup${q}`), await press(`/verify-signup${q}`)]) {
        expect(res.statusCode, q).toBe(410);
        expect(res.body).not.toContain('<script');
      }
    // The two kinds of link do not mix.
    expect((await press(`/verify-email?token=${token}`)).statusCode).toBe(410);
    expect((await saved(s.phone))[0].email_verified_at).toBeNull();
    for (const refs of ['', 'abc', token, `${s.ref},`, Array(11).fill(s.ref).join()]) expect((await t.call('GET', `/v1/prelaunch/verification?refs=${refs}`)).status, refs).toBe(400);
    expect(await asked('0'.repeat(64))).toBe(false);
  });

  it('names cannot carry an advert into the email', async () => {
    const s = await signUp({ firstName: 'Win R5000 at evil.co.za', email: 'advert@example.com' });
    const [m] = await mails(s.email);
    expect(m.html + m.text_body).not.toContain('evil');
    expect(m.text_body).toContain('Hi there,');
  });
});

describe('the link', () => {
  it('works for 24 hours; then the page says how to get a new one', async () => {
    const s = await signUp();
    const ttl = await t.redis.ttl(`signup:link:${s.ref}`);
    expect(ttl).toBeGreaterThan(86_000); expect(ttl).toBeLessThanOrEqual(86_400);
    await press(s.link);
    expect(await t.redis.ttl(`signup:link:${s.ref}`)).toBeGreaterThan(86_000);   // using it does not make it last for ever, or end it
    await t.redis.del(`signup:link:${s.ref}`);
    for (const res of [await open(s.link), await press(s.link)]) {
      expect(res.statusCode).toBe(410);
      expect(res.body).toContain('pre-register again at <b>www.myfuo.com</b>');
    }
    expect((await saved(s.phone))[0].email_verified_at).toBeInstanceOf(Date);
  });

  it('mentions the iPhone draw only to people who can be in it, and only while it is open', async () => {
    const done = async (over: Record<string, unknown>) => { const s = await signUp(over); await press(s.link); return (await open(s.link)).body; };
    const zw = await done({ phone: '+263775550101', country: 'ZW' });
    expect(zw).toContain('iPhone 18 Pro draw');
    for (const over of [{ phone: '+2348035550199', country: 'NG' }, { role: 'partner', partner: { type: 'fleet', company: 'Sample Fleet' } }]) {
      const page = await done(over);
      expect(page).toContain('You’re on the list');
      expect(page).not.toContain('iPhone');
    }
    const now = t.clock.t;
    try { t.clock.t = DRAW_CLOSE.getTime() + 1000; expect(await done({})).not.toContain('iPhone'); } finally { t.clock.t = now; }
    expect(rulesAnswer('how do I win the iphone 18')).toContain('verify your email');
  });
});

describe('staff', () => {
  it('see who has verified, can list and export only them, and get the counts', async () => {
    const yes = await signUp({ city: 'Verifiedville' }), no = await signUp({ city: 'Verifiedville' });
    await press(yes.link);
    const list = async (q: string) => (await t.call('GET', `/v1/admin/prelaunch/signups?city=verifiedville${q}`, admin)).body.rows.map((r: any) => [r.phone, !!r.emailVerifiedAt]);
    expect((await list('')).sort()).toEqual([[yes.phone, true], [no.phone, false]].sort());
    expect(await list('&verified=true')).toEqual([[yes.phone, true]]);
    expect(await list('&verified=false')).toEqual([[no.phone, false]]);
    const csv = (await t.app.inject({ method: 'GET', url: '/v1/admin/prelaunch/export.csv?city=verifiedville&verified=true', headers: { authorization: `Bearer ${admin}` } })).body.trim().split('\r\n');
    expect(csv).toHaveLength(2);
    expect(csv[1]!.split(',')[csv[0]!.split(',').indexOf('emailVerifiedAt')]).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    const sm = (await t.call('GET', '/v1/admin/prelaunch/summary', admin)).body;
    const all = (await t.db.query('SELECT count(*)::int AS n, count(email_verified_at)::int AS v FROM prelaunch_signups')).rows[0];
    expect(sm).toMatchObject({ total: all.n, verified: all.v });
    expect(sm.byRole.reduce((x: number, r: any) => x + r.verified, 0)).toBe(all.v);
  });

  it('the emails go when the sign-up is withdrawn or deleted, and after 30 days; emails to accounts stay', async () => {
    const a = await signUp(), b = await signUp();
    await t.call('POST', '/v1/prelaunch/withdraw', null, { phone: a.phone, referralCode: a.answer.referralCode });
    expect(await saved(a.phone)).toHaveLength(0);
    expect(await mails(a.email)).toHaveLength(0);
    await t.call('DELETE', `/v1/admin/prelaunch/signups/${(await saved(b.phone))[0].id}`, admin);
    expect(await mails(b.email)).toHaveLength(0);

    const old = await signUp(), fresh = await signUp();
    const user = await t.otpLogin('+27825558801');
    await t.call('PATCH', '/v1/me', user.accessToken, { email: 'account@example.com' });
    await t.db.query(`UPDATE email_outbox SET created_at = now() - interval '31 days' WHERE to_email = ANY($1)`, [[old.email, 'account@example.com']]);
    await applyRetention(t.ctx);
    expect(await mails(old.email)).toHaveLength(0);
    expect(await mails(fresh.email)).toHaveLength(1);
    expect(await mails('account@example.com')).toHaveLength(1);
    expect(await saved(old.phone)).toHaveLength(1);   // only the email is deleted
  });
});

describe('without an email service', () => {
  afterEach(() => { t.ctx.cfg.OTP_DEV_ECHO = true; t.ctx.email = null; });
  it('the form says it is not open yet, instead of promising an email that never comes', async () => {
    t.ctx.cfg.OTP_DEV_ECHO = false;                            // as on the real server
    const error = t.ctx.log.error; let logged = 0;
    t.ctx.log.error = () => { logged++; };
    try {
      const f = form(), r = await send(f);
      expect(r.status).toBe(503);
      expect(r.body.error).toMatchObject({ code: 'email_off', message: expect.stringContaining('isn’t open yet') });
      expect(await saved(f.phone)).toHaveLength(0);
      expect(logged).toBe(1);
    } finally { t.ctx.log.error = error; }
    t.ctx.email = { name: 'fake', send: async () => ({ ok: true }) };
    const s = await signUp();
    expect(s.answer.verification.devUrl).toBeUndefined();      // the link is only in the email
    expect(JSON.stringify(s.answer)).not.toContain(s.link.split('token=')[1]);
  });
});
