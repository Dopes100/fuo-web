/**
 * The Claude connection behind FUO's other languages (a destination said in any language, chat translation), checked
 * without the network: the real Anthropic SDK builds every request and parses every answer, and a stand-in for
 * api.anthropic.com records the request and replies the way the API does. This proves FUO sends a request the API
 * accepts and reads its answers, and that every failure (a decline, a cut-off answer, an error, no answer in time) falls
 * back to the built-in rules. It does not prove what the live model answers: on a server with a real key, run
 * `node apps/api/dist/tools/check-ai.js` for that.
 */
import { describe, it, expect } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { ClaudeAi, RulesAi, AI_TIMEOUT_MS } from '../src/providers/ai.js';
import { loadConfig } from '../src/config.js';

type Sent = { url: string; headers: Record<string, string>; body: any };
type Reply = { status?: number; json: unknown };

/** A stand-in for api.anthropic.com: records each request and answers with `reply(body)`. */
function fakeApi(reply: (body: any) => Reply) {
  const sent: Sent[] = [];
  const fetch = async (url: unknown, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const body = JSON.parse(String(init?.body ?? '{}'));
    sent.push({ url: String(url), headers, body });
    const r = reply(body);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { 'content-type': 'application/json', 'request-id': 'req_test' } });
  };
  const client = new Anthropic({ apiKey: 'sk-ant-stand-in', fetch: fetch as any, maxRetries: 0 });
  return { client, sent };
}

/** An answer shaped like the API's: an empty thinking block (thinking is on and hidden for this model), then the text. */
const message = (text: string, stop_reason = 'end_turn', extra: Record<string, unknown> = {}) => ({
  json: {
    id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
    content: [{ type: 'thinking', thinking: '', signature: 'sig' }, { type: 'text', text }],
    stop_reason, stop_sequence: null, usage: { input_tokens: 120, output_tokens: 40 }, ...extra,
  },
});
const parsed = (p: Record<string, unknown>) => message(JSON.stringify({
  destination: null, pickup: null, stops: [], whenKind: 'now', day: null, time: null, rideClass: null, passengers: null, language: 'en', ...p,
}));
const apiError = (status: number, type: string) => ({ status, json: { type: 'error', error: { type, message: type } } });

const classes = [{ key: 'saver', name: 'FUO Saver' }, { key: 'premium', name: 'Premium' }];

describe('other languages: the Claude connection', () => {
  it('understands a destination said in isiZulu, and the request is one the API accepts', async () => {
    const { client, sent } = fakeApi(() => parsed({ destination: 'OR Tambo International Airport', language: 'zu' }));
    const ai = new ClaudeAi('claude-opus-5-5', new RulesAi(), client);
    const r = await ai.parseRequest('Ngicela ungiyise esikhumulweni sezindiza', classes);
    expect(r).toMatchObject({ destination: 'OR Tambo International Airport', source: 'anthropic', lang: 'zu', when: { kind: 'now' }, stops: [] });

    expect(sent).toHaveLength(1);
    const { url, headers, body } = sent[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(headers.authorization).toBe('Bearer sk-ant-stand-in');
    expect(headers['anthropic-version']).toBeTruthy();
    expect(headers['anthropic-beta']).toContain('server-side-fallback-2026-07-01');
    expect(body).toMatchObject({ model: 'claude-opus-5-5', max_tokens: 8192, fallbacks: 'default', output_config: { effort: 'low' } });
    expect(body.output_config.format.type).toBe('json_schema');
    expect(Object.keys(body.output_config.format.schema.properties)).toEqual(expect.arrayContaining(['destination', 'pickup', 'stops', 'whenKind', 'rideClass', 'language']));
    expect(body.messages).toEqual([{ role: 'user', content: 'Ngicela ungiyise esikhumulweni sezindiza' }]);
    expect(body.system).toContain('any language');
    expect(body.system).toContain('saver = FUO Saver');
    // Not sent: settings this model refuses (thinking off or a token budget, a forced tool), and the beta list (it is the header).
    expect(body.thinking).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    expect(body.betas).toBeUndefined();
  });

  it('keeps a time, a ride class and the language from a request said in Shona; a class FUO does not have is dropped', async () => {
    let answer: Record<string, unknown> = { destination: 'Sandton City', whenKind: 'at', day: 'tomorrow', time: '08:00', rideClass: 'premium', language: 'sn' };
    const { client } = fakeApi(() => parsed(answer));
    const ai = new ClaudeAi('claude-opus-5-5', new RulesAi(), client);
    expect(await ai.parseRequest('Ndoda kuenda kuSandton City mangwana na8 mangwanani nePremium', classes)).toMatchObject({
      destination: 'Sandton City', when: { kind: 'at', day: 'tomorrow', time: '08:00' }, rideClass: 'premium', lang: 'sn', source: 'anthropic',
    });
    answer = { destination: 'Sandton City', rideClass: 'helicopter', time: '8am', whenKind: 'at', language: 'sn' };
    const r = await ai.parseRequest('Ndoda kuenda kuSandton City nehelicopter', classes);
    expect(r.rideClass).toBeNull();
    expect(r.when).toEqual({ kind: 'now' });       // a time not written as HH:MM is not guessed at
  });

  it('translates a chat message from Shona to English, and leaves a message already in the reader\'s language as it is', async () => {
    let answer = { language: 'sn', translation: 'I am at the gate, wearing a red shirt.' };
    const { client, sent } = fakeApi(() => message(JSON.stringify(answer)));
    const ai = new ClaudeAi('claude-opus-5-5', new RulesAi(), client);
    expect(await ai.translate('Ndiri pagedhi, ndakapfeka hembe tsvuku', 'en')).toEqual({
      text: 'I am at the gate, wearing a red shirt.', lang: 'sn', translated: true, provider: 'anthropic',
    });
    expect(sent[0].body.system).toContain('into English');
    expect(Object.keys(sent[0].body.output_config.format.schema.properties)).toEqual(expect.arrayContaining(['language', 'translation']));

    answer = { language: 'en', translation: 'I am outside.' };
    expect(await ai.translate('I am outside.', 'en')).toEqual({ text: 'I am outside.', lang: 'en', translated: false, provider: 'anthropic' });
  });

  it('falls back to the built-in rules when the model declines, the answer is cut off, the key is wrong or the API is busy', async () => {
    const replies: Reply[] = [
      message('', 'refusal', { stop_details: { type: 'refusal', category: null, explanation: null } }),
      message('{"destination": "Rose', 'max_tokens'),
      apiError(401, 'authentication_error'),
      apiError(529, 'overloaded_error'),
      apiError(500, 'api_error'),
    ];
    for (const reply of replies) {
      const { client } = fakeApi(() => reply);
      const ai = new ClaudeAi('claude-opus-5-5', new RulesAi(), client);
      const r = await ai.parseRequest('take me to Rosebank Mall', classes);
      expect(r.source).toBe('rules');
      expect(r.destination).toMatch(/rosebank mall/i);
      const t = await ai.translate('Ndiri pagedhi', 'en');
      expect(t).toMatchObject({ text: 'Ndiri pagedhi', translated: false });
    }
  });

  it('gives up waiting after the time limit and uses the rules, so a rider is never left waiting on the AI', async () => {
    expect(AI_TIMEOUT_MS).toBe(20_000);
    const real = new ClaudeAi('claude-opus-5-5') as unknown as { client: Anthropic };
    expect(real.client.timeout).toBe(AI_TIMEOUT_MS);
    expect(real.client.maxRetries).toBe(1);

    // An API that never answers: the request is abandoned when the client's time limit (shortened here) runs out.
    const hanging = (_url: unknown, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
    });
    const client = new Anthropic({ apiKey: 'sk-ant-stand-in', fetch: hanging as any, timeout: 50, maxRetries: 0 });
    const ai = new ClaudeAi('claude-opus-5-5', new RulesAi(), client);
    const t0 = Date.now();
    const r = await ai.parseRequest('take me to Melrose Arch', classes);
    expect(r).toMatchObject({ source: 'rules' });
    expect(r.destination).toMatch(/melrose arch/i);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it('website assistant: answers with the text, and with nothing when declined or cut off', async () => {
    let reply: Reply = message('FUO is cashless: pay by card or FUO Wallet.');
    const { client, sent } = fakeApi(() => reply);
    const ai = new ClaudeAi('claude-opus-5-5', new RulesAi(), client);
    expect(await ai.chat('You answer questions about FUO.', [{ role: 'user', text: 'Can I pay cash?' }])).toBe('FUO is cashless: pay by card or FUO Wallet.');
    expect(sent[0].body).toMatchObject({ model: 'claude-opus-5-5', max_tokens: 2048, fallbacks: 'default', output_config: { effort: 'low' }, system: 'You answer questions about FUO.' });
    expect(sent[0].body.messages).toEqual([{ role: 'user', content: 'Can I pay cash?' }]);
    reply = message('', 'refusal');
    expect(await ai.chat('s', [{ role: 'user', text: 'x' }])).toBeNull();
    reply = message('FUO is', 'max_tokens');
    expect(await ai.chat('s', [{ role: 'user', text: 'x' }])).toBeNull();
  });

  it('the server will not start with the languages switched on but no key, instead of quietly understanding English only', () => {
    expect(() => loadConfig({ AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: '' } as any)).toThrow(/ANTHROPIC_API_KEY/);
    expect(loadConfig({ AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'sk-ant-stand-in' } as any).AI_PROVIDER).toBe('anthropic');
    expect(loadConfig({ AI_PROVIDER: 'none' }).AI_PROVIDER).toBe('none');
  });
});
