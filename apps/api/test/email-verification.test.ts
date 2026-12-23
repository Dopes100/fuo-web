/** "Verify your email": the email with the button, the link behind it and its page, and sending emails through the email service. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { setup } from './helpers.js';
import { loadConfig } from '../src/config.js';
import { createEmail, PostmarkEmail, ResendEmail, type EmailMessage, type EmailResult } from '../src/providers/email.js';
import { queueEmail, sendEmails } from '../src/modules/email/outbox.js';
import { greetingName, verificationEmail } from '../src/modules/email/verify.js';
import { emailTemplate } from '../src/modules/email/template.js';

let t: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { t = await setup(); });
afterAll(async () => { await t.close(); });

const pathOf = (url: string) => url.replace(/^https?:\/\/[^/]+/, '');
const open = (url: string) => t.app.inject({ method: 'GET', url: pathOf(url) });
/** Presses the button on the page the way a browser does: a form with no fields. */
const press = (url: string) => t.app.inject({ method: 'POST', url: pathOf(url), headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: '' });
const mails = async (to: string) => (await t.db.query('SELECT * FROM email_outbox WHERE to_email = $1 ORDER BY created_at', [to])).rows;
const verified = async (token: string) => (await t.call('GET', '/v1/me', token)).body.email_verified as boolean;

let n = 0;
async function rider(email: string, first = 'Naledi') {
  const r = await t.otpLogin(`+278255507${String(++n).padStart(2, '0')}`, { fullName: `${first} Khumalo` });
  expect((await t.call('PATCH', '/v1/me', r.accessToken, { email })).status).toBe(200);
  return { id: r.user.id, token: r.accessToken, email, link: (await mails(email)).at(-1)?.text_body.match(/https?:\/\/\S+\/verify-email\?token=[\w-]+/)![0] as string };
}

describe('the email', () => {
  it('goes out when an address is added: first name, button, link, both versions, FUO pictures', async () => {
    const r = await rider('button@example.com');
    const [m, ...more] = await mails(r.email);
    expect(more).toHaveLength(0);
    expect(m.subject).toBe('Verify your email for FUO');
    expect(r.link).toMatch(/^http:\/\/localhost:8080\/verify-email\?token=[\w-]{43}$/);
    for (const part of [m.html, m.text_body]) {
      expect(part).toContain('Hi Naledi,');
      expect(part).toContain('expires in 30 minutes');
      expect(part).toContain(`${new Date(t.clock.t).getFullYear()} FUO Technologies`);
      expect(part).toContain('https://www.myfuo.com/#privacy');
      expect(part).toContain('https://www.myfuo.com/#terms');
      expect(part).not.toMatch(/\{\{|\}\}/);
      expect(part).not.toMatch(/\b\d{6}\b/);   // the button replaced the 6-digit code
    }
    expect(m.html.match(new RegExp(`href="${r.link.replace(/[?.]/g, '\\$&')}"`, 'g'))).toHaveLength(3);   // button, Outlook's button, the written-out link
    expect(m.html).toContain('src="http://localhost:8080/email/fuo-logo.png"');
    // Half an hour later the link is dead, so the email is not worth sending any more.
    expect(new Date(m.send_before).getTime() - new Date(m.created_at).getTime()).toBe(1800_000);
  });

  it('every picture in it is served, also to webmail on other sites', async () => {
    const { html } = verificationEmail({ ...t.ctx.cfg, SOCIAL_INSTAGRAM_URL: 'https://a.example', SOCIAL_FACEBOOK_URL: 'https://b.example', SOCIAL_TIKTOK_URL: 'https://c.example', SOCIAL_X_URL: 'https://d.example' }, 'Naledi', 'https://x.example', t.ctx.now());
    const pictures = [...html.matchAll(/src="([^"]+)"/g)].map((m) => m[1]!);
    expect(pictures).toHaveLength(6);
    for (const p of pictures) {
      const r = await open(p);
      expect(r.statusCode, p).toBe(200);
      expect(r.headers['content-type']).toBe(p.endsWith('.png') ? 'image/png' : 'image/jpeg');
      expect(r.headers['cross-origin-resource-policy']).toBe('cross-origin');
    }
    for (const bad of ['/email/nope.png', '/email/..%2Fverify-email.html', '/email/constructor']) expect((await open(bad)).statusCode, bad).toBe(404);
  });

  it('shows a social icon only when FUO has given its address', () => {
    const none = verificationEmail(t.ctx.cfg, 'Naledi', 'https://x.example', t.ctx.now());
    expect(none.html).not.toMatch(/alt="(Instagram|Facebook|TikTok|X)"/);
    expect(none.text).not.toContain('Follow FUO');
    const one = verificationEmail({ ...t.ctx.cfg, SOCIAL_INSTAGRAM_URL: 'https://www.instagram.com/example' }, 'Naledi', 'https://x.example', t.ctx.now());
    expect(one.html.match(/alt="(Instagram|Facebook|TikTok|X)"/g)).toEqual(['alt="Instagram"']);
    expect(one.text).toContain('Instagram: https://www.instagram.com/example');
  });

  it('greets by a real name only, so nobody can put an advert in an email from FUO', () => {
    for (const ok of ['Naledi', "O'Brien", 'Anne-Marie', 'Zoë', 'J. R.', 'Nomvula Grace', '李', 'محمد']) expect(greetingName(ok)).toBe(ok);
    for (const no of [null, '', '   ', 'Win R5000 at evil.co.za', 'evil.co', 'www.evil.com', 'http://evil', 'a@b.co', '<b>Hi</b>', 'x'.repeat(41)]) expect(greetingName(no)).toBe('');
    expect(greetingName(' Naledi\r\nBcc:\tx ')).toBe('');
    const m = verificationEmail(t.ctx.cfg, "O'Brien", 'https://x.example/?a=1&b=2', t.ctx.now());
    expect(m.html).toContain('Hi O&#39;Brien,');
    expect(m.html).toContain('href="https://x.example/?a=1&amp;b=2"');
    expect(m.text).toContain("Hi O'Brien,");
    expect(m.text).toContain('https://x.example/?a=1&b=2');
    expect(verificationEmail(t.ctx.cfg, null, 'https://x.example', t.ctx.now()).html).toContain('Hi there,');
  });

  it('is never sent half filled in', () => {
    expect(() => emailTemplate('verify-email')({ first_name: 'Naledi' })).toThrow(/no value for/);
  });
});

describe('the link and its page', () => {
  it('opening the link changes nothing; the button on the page verifies, and the app is told', async () => {
    const r = await rider('press@example.com');
    const page = await open(r.link);
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.headers['content-security-policy']).toContain(`default-src 'none'`);
    expect(page.body).toContain('press@example.com');
    expect(page.body).toMatch(/phone number ending in <b>\d{3}<\/b>/);
    expect(page.body).toContain('Verify my email');
    await open(r.link);
    expect(await verified(r.token)).toBe(false);

    const sent = await press(r.link);
    expect(sent.statusCode).toBe(303);
    expect(new URL(String(sent.headers.location), r.link).href).toBe(r.link);
    expect((await open(r.link)).body).toContain('Your email is verified');
    expect(await verified(r.token)).toBe(true);
    expect(t.events).toContainEqual({ channel: `user:${r.id}`, event: { type: 'email_verified' } });

    // A second press, or opening the email again, says the same and changes nothing.
    expect((await press(r.link)).statusCode).toBe(303);
    const log = await t.db.query(`SELECT 1 FROM audit_log WHERE action = 'account.email_confirmed' AND entity_id = $1`, [r.id]);
    expect(log.rowCount).toBe(1);
    // A verified address is a way to sign in.
    const code = (await t.call('POST', '/v1/auth/otp/request', null, { email: r.email })).body;
    expect((await t.call('POST', '/v1/auth/otp/verify', null, { challengeId: code.challengeId, code: code.devCode })).body.user.id).toBe(r.id);
    // Asking again sends nothing.
    const before = (await mails(r.email)).length;
    expect((await t.call('POST', '/v1/me/email/verification', r.token)).body).toEqual({ alreadyVerified: true });
    expect(await mails(r.email)).toHaveLength(before);
  });

  it('keeps only a hash of the link, for 30 minutes; then the page says how to get a new one', async () => {
    const r = await rider('late@example.com');
    const token = r.link.split('token=')[1]!;
    const keys = await t.redis.keys('email:link:*');
    expect(keys.join()).not.toContain(token);
    const ttls = await Promise.all(keys.map((k) => t.redis.ttl(k)));
    for (const ttl of ttls) { expect(ttl).toBeGreaterThan(0); expect(ttl).toBeLessThanOrEqual(1800); }
    for (const k of keys) await t.redis.del(k);   // 30 minutes pass
    for (const res of [await open(r.link), await press(r.link)]) {
      expect(res.statusCode).toBe(410);
      expect(res.body).toContain('This link no longer works');
    }
    expect(await verified(r.token)).toBe(false);
  });

  it('refuses made-up links', async () => {
    for (const q of ['', '?token=', '?token=abc', `?token=${'a'.repeat(43)}`, `?token=${'a'.repeat(43)}&token=b`, '?token=%3Cscript%3E']) {
      for (const res of [await open(`/verify-email${q}`), await press(`/verify-email${q}`)]) {
        expect(res.statusCode, q).toBe(410);
        expect(res.body).not.toContain('<script');
      }
    }
  });

  it('an old link does not verify the address that replaced it, or work for the person the address moved to', async () => {
    const a = await rider('first@example.com');
    await t.call('PATCH', '/v1/me', a.token, { email: 'second@example.com' });
    expect((await press(a.link)).statusCode).toBe(410);
    expect(await verified(a.token)).toBe(false);
    // Somebody typed another person's address into their account; then the real owner added it to theirs.
    const stranger = await rider('owner@example.com', 'Stranger');
    const owner = await rider('owner@example.com', 'Owner');
    expect((await press(stranger.link)).statusCode).toBe(410);
    expect(await verified(owner.token)).toBe(false);
    expect((await press(owner.link)).statusCode).toBe(303);
    expect(await verified(owner.token)).toBe(true);
  });

  it('can be sent again: both links work, up to 5 emails an hour', async () => {
    const r = await rider('again@example.com');
    const again = await t.call('POST', '/v1/me/email/verification', r.token);
    expect(again.body).toMatchObject({ sentTo: 'email', expiresInS: 1800 });
    expect(again.body.devUrl).not.toBe(r.link);
    expect((await open(r.link)).statusCode).toBe(200);
    for (let i = 0; i < 3; i++) expect((await t.call('POST', '/v1/me/email/verification', r.token)).status).toBe(200);
    const sixth = await t.call('POST', '/v1/me/email/verification', r.token);
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe('rate_limited');
    // Changing the address does not get around the limit, and the change itself is still saved.
    expect((await t.call('PATCH', '/v1/me', r.token, { email: 'victim@example.com' })).status).toBe(200);
    expect(await mails('victim@example.com')).toHaveLength(0);
    // Nor do several accounts together: one address gets at most 5.
    for (let i = 0; i < 7; i++) await rider('crowd@example.com');
    expect(await mails('crowd@example.com')).toHaveLength(5);
    expect((await press(again.body.devUrl)).statusCode).toBe(410);   // the address changed
  });

  it('only its own page accepts a web form, never the rest of the API', async () => {
    const r = await t.app.inject({ method: 'POST', url: '/v1/auth/otp/request', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'phone=%2B27825550101' });
    expect(r.statusCode).toBe(415);
  });
});

describe('sending', () => {
  /** An email service that answers what the test wants, and remembers what it was given. */
  function service(answer: (m: EmailMessage) => EmailResult | Promise<EmailResult> = () => ({ ok: true, ref: 'ref-1' })) {
    const got: EmailMessage[] = [];
    t.ctx.email = { name: 'fake', send: async (m) => { got.push(m); return answer(m); } };
    return got;
  }
  const queue = (to: string, more = {}) => queueEmail(t.db, { userId: null as any, to, subject: 'Hello', html: '<p>Hello</p>', text: 'Hello', ...more });
  const row = async (id: string) => (await t.db.query('SELECT * FROM email_outbox WHERE id = $1', [id])).rows[0];
  const retryNow = () => t.db.query('UPDATE email_outbox SET retry_at = now() WHERE retry_at IS NOT NULL');
  beforeAll(async () => { await t.db.query('DELETE FROM email_outbox'); });
  afterEach(async () => { t.ctx.email = null; vi.unstubAllGlobals(); await t.db.query('DELETE FROM email_outbox'); });

  it('without an email service nothing is sent and the emails stay in the table', async () => {
    const id = await queue('kept@example.com');
    expect(await sendEmails(t.ctx)).toBe(0);
    expect((await row(id)).status).toBe('queued');
  });

  it('sends the HTML and the plain text once, also when two servers send at the same time', async () => {
    const ids = []; for (let i = 0; i < 6; i++) ids.push(await queue(`p${i}@example.com`));
    const got = service(async () => { await new Promise((r) => setTimeout(r, 30)); return { ok: true, ref: 'ref-9' }; });
    const [a, b] = await Promise.all([sendEmails(t.ctx), sendEmails(t.ctx)]);
    expect(a! + b!).toBe(6);
    expect(got.map((m) => m.to).sort()).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5'].map((p) => `${p}@example.com`));
    expect(got[0]).toMatchObject({ subject: 'Hello', html: '<p>Hello</p>', text: 'Hello' });
    expect(await row(ids[0]!)).toMatchObject({ status: 'sent', provider_ref: 'ref-9', attempts: 1, error: null });
  });

  it('tries again after a short outage, but not for an address that cannot get email', async () => {
    let down = true;
    const got = service((m) => (m.to === 'gone@example.com' ? { ok: false, error: 'Inactive recipient', permanent: true } : down ? { ok: false, error: 'HTTP 503' } : { ok: true }));
    const wait = await queue('wait@example.com'), gone = await queue('gone@example.com');
    expect(await sendEmails(t.ctx)).toBe(0);
    expect(await row(wait)).toMatchObject({ status: 'queued', attempts: 1, error: 'HTTP 503' });
    expect(await row(gone)).toMatchObject({ status: 'failed', attempts: 1, error: 'Inactive recipient' });
    expect(await sendEmails(t.ctx)).toBe(0);
    expect(got).toHaveLength(2);   // not before the waiting time is over
    down = false; await retryNow();
    expect(await sendEmails(t.ctx)).toBe(1);
    expect(await row(wait)).toMatchObject({ status: 'sent', attempts: 2, error: null });
  });

  it('gives up after five tries, and never sends an email whose link or code has expired', async () => {
    const got = service(() => { throw new Error('connection refused'); });
    const never = await queue('never@example.com'), late = await queue('late2@example.com', { validForS: -1 });
    for (let i = 0; i < 7; i++) { await sendEmails(t.ctx); await retryNow(); }
    expect(got.map((m) => m.to)).toEqual(Array(5).fill('never@example.com'));
    expect(await row(never)).toMatchObject({ status: 'failed', attempts: 5, error: 'connection refused' });
    expect(await row(late)).toMatchObject({ status: 'failed', attempts: 0, error: 'Too late to send' });
  });

  it('sends through Resend using the verified FUO sender', async () => {
    const calls: { url: string; init: any }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: any) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: 're-1' }), { status: 200 });
    });
    const resend = createEmail(loadConfig({ EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'test-resend-key' }))!;
    expect(resend).toBeInstanceOf(ResendEmail);
    expect(await resend.send({ to: 'a@example.com', subject: 'S', html: '<p>H</p>', text: 'T' })).toEqual({ ok: true, ref: 're-1' });
    expect(calls[0]!.url).toBe('https://api.resend.com/emails');
    expect(calls[0]!.init.headers.Authorization).toBe('Bearer test-resend-key');
    expect(JSON.parse(calls[0]!.init.body)).toEqual({ from: 'FUO <no-reply@myfuo.com>', to: ['a@example.com'], subject: 'S', html: '<p>H</p>', text: 'T' });
  });

  it('gives Postmark both versions, FUO as the sender, and no tracking of links', async () => {
    const calls: { url: string; init: any }[] = [];
    const answers = [new Response(JSON.stringify({ MessageID: 'pm-1' }), { status: 200 }), new Response(JSON.stringify({ Message: 'Inactive recipient' }), { status: 422 }), new Response('busy', { status: 503 })];
    vi.stubGlobal('fetch', async (url: string, init: any) => { calls.push({ url, init }); return answers[calls.length - 1]!; });
    const pm = createEmail(loadConfig({ EMAIL_PROVIDER: 'postmark', POSTMARK_TOKEN: 'test-token' }))!;
    expect(pm).toBeInstanceOf(PostmarkEmail);
    const m = { to: 'a@example.com', subject: 'S', html: '<p>H</p>', text: 'T' };
    expect(await pm.send(m)).toEqual({ ok: true, ref: 'pm-1' });
    expect(calls[0]!.url).toBe('https://api.postmarkapp.com/email');
    expect(calls[0]!.init.headers['X-Postmark-Server-Token']).toBe('test-token');
    expect(JSON.parse(calls[0]!.init.body)).toEqual({ From: 'FUO <no-reply@myfuo.com>', To: 'a@example.com', Subject: 'S', HtmlBody: '<p>H</p>', TextBody: 'T', MessageStream: 'outbound', TrackOpens: false, TrackLinks: 'None' });
    expect(await pm.send(m)).toMatchObject({ ok: false, error: 'Inactive recipient', permanent: true });
    expect(await pm.send(m)).toMatchObject({ ok: false, error: 'HTTP 503', permanent: false });
  });
});

describe('settings', () => {
  it('a wrong email set-up stops the server at start-up instead of losing emails', () => {
    expect(() => createEmail(loadConfig({ EMAIL_PROVIDER: 'postmark' }))).toThrow(/POSTMARK_TOKEN/);
    expect(() => createEmail(loadConfig({ EMAIL_PROVIDER: 'resend' }))).toThrow(/RESEND_API_KEY/);
    expect(createEmail(loadConfig())).toBeNull();
    expect(() => loadConfig({ SOCIAL_INSTAGRAM_URL: 'javascript:alert(1)' })).toThrow(/https/);
    expect(loadConfig({ PUBLIC_URL: 'https://api.example.com/' }).PUBLIC_URL).toBe('https://api.example.com');
    const live = { NODE_ENV: 'production', OTP_DEV_ECHO: false, JWT_SECRET: 'j'.repeat(40), OTP_PEPPER: 'p'.repeat(20), DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), PAYMENT_PROVIDER: 'peach', SMS_PROVIDER: 'twilio', KYC_PROVIDER: 'smileid', EMAIL_PROVIDER: 'postmark', POSTMARK_TOKEN: 'x' };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => loadConfig(live)).toThrow(/PUBLIC_URL/);
    expect(loadConfig({ ...live, PUBLIC_URL: 'https://api.example.com' }).EMAIL_PROVIDER).toBe('postmark');
    warn.mockRestore();
  });
});
