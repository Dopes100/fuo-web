/** Chat in any language, saying where you are going in other languages, and rider access needs (blind, guide dog, deaf). */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { parseRequestRules, RulesAi, type AiProvider, type Translation } from '../src/providers/ai.js';

let t: T;
const tok: Record<string, string> = {}, ids: Record<string, string> = {};
const at = (k: string) => { const d = driverSeed(k); return { lat: d.lat, lng: d.lng }; };
const classes = [{ key: 'saver', name: 'Saver' }, { key: 'premium', name: 'Premium' }];

/** Stands in for the AI provider so the test can see which language each message is translated into. */
class FakeTranslator extends RulesAi implements AiProvider {
  name = 'fake';
  calls: { text: string; to: string }[] = [];
  async translate(text: string, to: string): Promise<Translation> {
    this.calls.push({ text, to });
    return to === 'en' && /^Ndiri/.test(text) ? { text: 'I am at the gate', lang: 'sn', translated: true, provider: 'fake' }
      : to === 'sn' ? { text: 'Ndasvika', lang: 'en', translated: true, provider: 'fake' }
      : { text, lang: to, translated: false, provider: 'fake' };
  }
}

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ rider: '+27715550281', thabo: '+27795550111' })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  await t.call('POST', '/v1/me/payment-methods', tok.rider, { token: 'tok_visa_4242', brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2029 });
});
afterAll(async () => { await t?.close(); });

async function accepted() {
  await t.call('POST', '/v1/driver/online', tok.thabo, at('d1'));
  const q = (await t.call('POST', '/v1/quotes', tok.rider, { rideClass: 'saver', stops: [place('sandton'), place('rosebank')] })).body;
  const id = (await t.call('POST', '/v1/trips', tok.rider, { quoteId: q.quoteId })).body.id as string;
  const o = await t.call('GET', '/v1/driver/offer', tok.thabo);
  await t.call('POST', `/v1/offers/${o.body.id}/accept`, tok.thabo);
  return { id, offer: o.body };
}

describe('saying where you are going in other languages (built-in rules, no AI needed)', () => {
  it.each([
    ['Ndoda kwenda kwa Harare', 'Harare', 'sn'],
    ['ndoda kuenda kuSandton City', 'Sandton City', 'sn'],
    ['Ngifuna ukuya eSandton City', 'Sandton City', 'zu'],
    ['Ngifuna ukuya Eastgate', 'Eastgate', 'zu'],
    ['Ndifuna ukuya eRosebank', 'Rosebank', 'xh'],
    ['Ke batla ho ya Maponya Mall', 'Maponya Mall', 'st'],
    ['Neem my na die lughawe', 'airport', 'af'],
    ['Quero ir para o aeroporto', 'airport', 'pt'],
    ['Je veux aller à Sandton City', 'Sandton City', 'fr'],
    ['Nataka kwenda kwa Rosebank', 'Rosebank', 'sw'],
    ['我要去机场', 'airport', 'zh'],
  ])('%s -> %s', (said, dest, lang) => {
    const p = parseRequestRules(said, classes);
    expect(p.destination).toBe(dest);
    expect(p.lang).toBe(lang);
  });
  it('English still works and is not marked with a language', () => {
    const p = parseRequestRules('Take me to Rosebank at 6pm', classes);
    expect(p).toMatchObject({ destination: 'Rosebank', when: { kind: 'at', time: '18:00' } });
    expect(p.lang).toBeUndefined();
  });
  it('the voice match finds the place from a Shona or isiZulu sentence', async () => {
    for (const said of ['Ndoda kwenda kuSandton City', 'Ngifuna ukuya eSandton City']) {
      const r = await t.call('POST', '/v1/places/match', tok.rider, { text: said });
      expect(r.status).toBe(200);
      expect(r.body.destination[0].name).toBe('Sandton City');
      expect(r.body.confident).toBe(true);
    }
    const air = await t.call('POST', '/v1/places/match', tok.rider, { text: 'Neem my na die lughawe' });
    expect(air.body.destination[0].name).toMatch(/Airport/);
  });
});

describe('chat language and access needs on my account', () => {
  it('lists languages, including Shona and Chinese, and says translation is off without AI', async () => {
    const r = await t.call('GET', '/v1/languages', tok.rider);
    expect(r.body.translation).toBe(false);
    const codes = r.body.languages.map((l: any) => l.code);
    expect(codes).toEqual(expect.arrayContaining(['en', 'zu', 'sn', 'zh', 'pt', 'nd']));
  });
  it('saves a chat language and needs; refuses unknown languages and unknown needs', async () => {
    expect((await t.call('PATCH', '/v1/me', tok.rider, { chatLang: 'sn', access: { blind: true, guideDog: true, hearing: false } })).status).toBe(200);
    const me = (await t.call('GET', '/v1/me', tok.rider)).body;
    expect(me.chat_lang).toBe('sn');
    expect(me.access_needs).toEqual({ blind: true, guideDog: true });
    expect((await t.call('PATCH', '/v1/me', tok.rider, { chatLang: 'klingon' })).status).toBe(400);
    expect((await t.call('PATCH', '/v1/me', tok.rider, { access: { wheelchair2: true } })).status).toBe(400);
  });
});

describe('the driver is told before pickup', () => {
  it('offer and trip carry what to do; both sides see each other\'s chat language', async () => {
    const { id, offer } = await accepted();
    expect(offer.riderNeeds).toBeTruthy();
    const ev = t.events.find((e) => e.event.type === 'offer' && e.event.tripId === id);
    expect(ev?.event.riderNeeds).toMatchObject({ blind: true, guideDog: true });
    expect(ev?.event.riderNeeds.tips.join(' ')).toMatch(/Go to the door.*guide dog/s);
    const asDriver = (await t.call('GET', `/v1/trips/${id}`, tok.thabo)).body;
    expect(asDriver.riderNeeds.tips).toHaveLength(3);
    expect(asDriver.languages).toEqual({ rider: 'Shona', driver: 'English' });
    await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reasonCode: 'mistake' });
  });
  it('no needs set: nothing is shown', async () => {
    await t.call('PATCH', '/v1/me', tok.rider, { access: {} });
    const { id } = await accepted();
    expect((await t.call('GET', `/v1/trips/${id}`, tok.thabo)).body.riderNeeds).toBeNull();
    await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reasonCode: 'mistake' });
  });
});

describe('chat is translated into the reader\'s chosen language', () => {
  it('rider writes Shona, driver reads English; driver replies, rider reads Shona', async () => {
    const fake = new FakeTranslator();
    const real = t.ctx.ai; t.ctx.ai = fake;
    try {
      const { id } = await accepted();
      const a = await t.call('POST', `/v1/trips/${id}/messages`, tok.rider, { body: 'Ndiri pagedhi', viaVoice: true });
      expect(a.body).toMatchObject({ body: 'I am at the gate', original: 'Ndiri pagedhi', lang: 'sn', viaVoice: true });
      const b = await t.call('POST', `/v1/trips/${id}/messages`, tok.thabo, { body: 'I have arrived' });
      expect(b.body).toMatchObject({ body: 'Ndasvika', original: 'I have arrived' });
      expect(fake.calls.map((c) => c.to)).toEqual(['en', 'sn']);
      await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reasonCode: 'mistake' });
    } finally { t.ctx.ai = real; }
  });
  it('clearing the chat language goes back to the app language', async () => {
    await t.call('PATCH', '/v1/me', tok.rider, { chatLang: null, locale: 'zu' });
    const fake = new FakeTranslator();
    const real = t.ctx.ai; t.ctx.ai = fake;
    try {
      const { id } = await accepted();
      await t.call('POST', `/v1/trips/${id}/messages`, tok.thabo, { body: 'Hello' });
      expect(fake.calls.at(-1)?.to).toBe('zu');
      await t.call('POST', `/v1/trips/${id}/cancel`, tok.rider, { reasonCode: 'mistake' });
    } finally { t.ctx.ai = real; await t.call('PATCH', '/v1/me', tok.rider, { locale: 'en' }); }
  });
});
