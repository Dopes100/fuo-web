/** Public website: "Contact us" messages and the FUO Assistant. */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T } from './helpers.js';
import { rulesAnswer, FACTS } from '../src/modules/website/service.js';

let t: T;
let admin = '', rider = '';
beforeAll(async () => {
  t = await setup();
  admin = (await t.staffLogin('admin@fuo.test')).accessToken;
  rider = (await t.otpLogin('+27715550191')).accessToken;
});
afterAll(async () => { await t?.close(); });

describe('website contact form', () => {
  let id = '';
  it('anyone can send a message with an email or a phone number', async () => {
    const r = await t.call('POST', '/v1/website/contact', null, { name: 'Thandi Mokoena', email: 'thandi@example.com', topic: 'rider', message: 'When do you launch in Pretoria?' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true });
    const p = await t.call('POST', '/v1/website/contact', null, { name: 'Tendai M', phone: '+263 77 555 0101', topic: 'driver', message: 'I want to drive in Harare.' });
    expect(p.status).toBe(200);
    const row = (await t.db.query("SELECT * FROM website_messages WHERE phone = '+263775550101'")).rows[0];
    expect(row).toMatchObject({ name: 'Tendai M', topic: 'driver', status: 'new' });
  });
  it('needs a way to reply, a real topic and a message', async () => {
    expect((await t.call('POST', '/v1/website/contact', null, { name: 'No Reply', topic: 'rider', message: 'Hello there' })).status).toBe(400);
    expect((await t.call('POST', '/v1/website/contact', null, { name: 'Bad Topic', email: 'x@example.com', topic: 'spam', message: 'Hello there' })).status).toBe(400);
    expect((await t.call('POST', '/v1/website/contact', null, { name: 'Short', email: 'x@example.com', topic: 'other', message: 'hi' })).status).toBe(400);
  });
  it('bots that fill the hidden field get a normal answer and nothing is stored', async () => {
    const before = Number((await t.db.query('SELECT count(*) FROM website_messages')).rows[0].count);
    const r = await t.call('POST', '/v1/website/contact', null, { name: 'Bot Bot', email: 'bot@example.com', topic: 'other', message: 'Buy now', website: 'http://spam' });
    expect(r.body).toEqual({ ok: true });
    expect(Number((await t.db.query('SELECT count(*) FROM website_messages')).rows[0].count)).toBe(before);
  });
  it('staff list messages and close them; riders cannot', async () => {
    expect((await t.call('GET', '/v1/admin/website/messages', rider)).status).toBe(403);
    const r = await t.call('GET', '/v1/admin/website/messages?status=new', admin);
    expect(r.status).toBe(200);
    expect(r.body.total).toBeGreaterThanOrEqual(2);
    id = r.body.items[0].id;
    expect((await t.call('POST', `/v1/admin/website/messages/${id}/status`, admin, { status: 'answered' })).status).toBe(200);
    expect((await t.db.query('SELECT status FROM website_messages WHERE id = $1', [id])).rows[0].status).toBe('answered');
    const a = await t.db.query("SELECT count(*) FROM audit_log WHERE action LIKE 'website.messages.%'");
    expect(Number(a.rows[0].count)).toBeGreaterThanOrEqual(2);
  });
});

describe('FUO Assistant', () => {
  it('answers from FUO facts without AI switched on, and counts use without storing the chat', async () => {
    const r = await t.call('POST', '/v1/website/assistant', null, { messages: [{ role: 'user', text: 'Can I pay with cash?' }] });
    expect(r.status).toBe(200);
    expect(r.body.source).toBe('rules');
    expect(r.body.reply).toMatch(/cashless/i);
    const u = await t.db.query("SELECT count FROM website_assistant_usage WHERE day = current_date AND source = 'rules'");
    expect(u.rows[0].count).toBeGreaterThanOrEqual(1);
  });
  it('built-in answers cover the main topics and send everything else to Contact us', () => {
    expect(rulesAnswer('how much do drivers keep?')).toMatch(/90%/);
    expect(rulesAnswer('Is FUO Women only for ladies?')).toMatch(/women drivers/);
    expect(rulesAnswer('when do you launch in Zimbabwe')).toMatch(/South Africa and Zimbabwe/);
    expect(rulesAnswer('what is the meaning of life')).toMatch(/Contact us/);
    expect(rulesAnswer('How does the R150 reward work?')).toMatch(/25 paid rides of R50 or more/);
    expect(rulesAnswer('is the founding riders wallet credit cash?')).toMatch(/no cash value/);
    expect(rulesAnswer('do drivers get rewards?')).toMatch(/90%/);
    expect(FACTS.join(' ')).toMatch(/registered in 2024/);
    expect(FACTS.join(' ')).toMatch(/first 1,000 riders who verify their ID/);
  });
  it('talks about the iPhone 18 Pro draw only while it is open', () => {
    const open = new Date('2027-01-15T12:00:00+02:00'), closed = new Date('2027-02-01T00:00:01+02:00');
    expect(rulesAnswer('How do I win an iPhone 18 Pro?', open)).toMatch(/31 January 2027/);
    expect(rulesAnswer('is there a prize draw for drivers?', open)).toMatch(/one to a driver/);
    expect(rulesAnswer('Will the app be on iPhone?', open)).toMatch(/App Store/);
    expect(rulesAnswer('can I withdraw my R150?', open)).toMatch(/no cash value/);
    expect(rulesAnswer('is the window open?', open)).not.toMatch(/iPhone 18 Pro/);
    expect(rulesAnswer('How do I win an iPhone 18 Pro?', closed)).not.toMatch(/draw/);
  });
  it('rejects empty or oversized conversations', async () => {
    expect((await t.call('POST', '/v1/website/assistant', null, { messages: [] })).status).toBe(400);
    expect((await t.call('POST', '/v1/website/assistant', null, { messages: [{ role: 'user', text: 'x'.repeat(900) }] })).status).toBe(400);
  });
});
