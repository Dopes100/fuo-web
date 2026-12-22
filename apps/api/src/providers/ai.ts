/**
 * Language features for chat and voice booking.
 *  none      - built-in rules: understands simple spoken requests ("take me to the airport at 6pm, stop at
 *              Rosebank first") and leaves chat messages untranslated. Tested.
 *  anthropic - Claude (Anthropic API) translates chat messages into the reader's language (any language in
 *              LANGUAGES, e.g. Shona, Chinese, Portuguese) and reads free-form spoken requests in any language. Needs ANTHROPIC_API_KEY. Falls back to the rules on
 *              any error, so a provider problem never blocks a booking or a message. Not yet run live.
 *
 * Speech-to-text and reading aloud happen on the phone (the operating system's dictation and voices), so no
 * audio is sent here. Phones do not offer dictation for every language (Shona, for example, is often missing);
 * a cloud speech service for those is not built yet.
 */
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import type { Config } from '../config.js';

export interface ParsedRequest {
  destination: string | null;     // what to search for, e.g. "OR Tambo airport"
  pickup: string | null;          // "from Sandton" when said; otherwise the phone's location is used
  stops: string[];                // in order
  when: { kind: 'now' } | { kind: 'at'; day: 'today' | 'tomorrow'; time: string };   // time HH:MM, 24h
  rideClass: string | null;       // e.g. "premium" when the rider names a class
  passengers: number | null;
  source: string;
  lang?: string;                  // language it was said in, when not English
}
export interface Translation { text: string; lang: string | null; translated: boolean; provider: string }

export interface AiProvider {
  name: string;
  parseRequest(text: string, classes: { key: string; name: string }[]): Promise<ParsedRequest>;
  /** Translate a chat message into the reader's language (`to` is a code from LANGUAGES, e.g. zu, sn, zh). */
  translate(text: string, to: string): Promise<Translation>;
  /** Short free-text answer for the website assistant; null when no AI is switched on or the model declines. */
  chat(system: string, messages: { role: 'user' | 'assistant'; text: string }[]): Promise<string | null>;
}

/** Languages a person can choose for chat. Translation needs the AI provider; the app's own text is in en, zu, af, st, xh. */
export const LANGUAGES: Record<string, string> = {
  en: 'English', zu: 'isiZulu', xh: 'isiXhosa', af: 'Afrikaans', st: 'Sesotho', tn: 'Setswana', nso: 'Sepedi', ts: 'Xitsonga',
  ve: 'Tshivenda', ss: 'siSwati', nr: 'isiNdebele (South)', sn: 'Shona', nd: 'isiNdebele (Zimbabwe)', ny: 'Chichewa', sw: 'Kiswahili',
  pt: 'Portuguese', fr: 'French', zh: 'Chinese (Mandarin)', ar: 'Arabic', hi: 'Hindi', ur: 'Urdu', bn: 'Bengali', so: 'Somali',
  am: 'Amharic', yo: 'Yoruba', ig: 'Igbo', ha: 'Hausa', ln: 'Lingala', rw: 'Kinyarwanda', es: 'Spanish', de: 'German', it: 'Italian',
  nl: 'Dutch', ru: 'Russian', tr: 'Turkish', ja: 'Japanese', ko: 'Korean', vi: 'Vietnamese', th: 'Thai', id: 'Indonesian',
};
export const langName = (code: string | null | undefined) => (code ? LANGUAGES[code] ?? LANGUAGES[code.split('-')[0]] ?? code : 'English');

// ---------- Built-in rules ----------
/**
 * "Where are you going" in other languages, turned into "to X" so the rules below can read it.
 * Only the opening phrase is translated: the place name is kept as said ("Ndoda kwenda kwa Harare" -> "to Harare").
 */
const GOING: { lang: string; re: RegExp }[] = [
  { lang: 'sn', re: /\b(?:ndoda|ndinoda|tinoda)\s+(?:ku)?(?:enda|kwenda|kuenda)\s+/i },
  { lang: 'sn', re: /\b(?:ndiendesei|ndisvitsei|tiendesei)\s+/i },
  { lang: 'zu', re: /\b(?:ngifuna|sifuna)\s+ukuya\s+/i },
  { lang: 'zu', re: /\b(?:ngiyise|ngiyisa|sise)\s+/i },
  { lang: 'xh', re: /\b(?:ndifuna|sifuna)\s+ukuya\s+/i },
  { lang: 'st', re: /\b(?:ke batla|re batla)\s+(?:ho|go)\s+ya\s+/i },
  { lang: 'af', re: /\b(?:neem|vat|bring)\s+my\s+na\s+/i },
  { lang: 'af', re: /\bek\s+wil\s+(?:gaan\s+)?na\s+/i },
  { lang: 'sw', re: /\b(?:nataka|tunataka)\s+kwenda\s+/i },
  { lang: 'pt', re: /\b(?:quero|queria)\s+ir\s+(?:para|pra|ao|à|a)\s+(?:o\s+|a\s+)?/i },
  { lang: 'pt', re: /\b(?:leve-me|leva-me|me leve)\s+(?:para|ao|à|a)\s+(?:o\s+|a\s+)?/i },
  { lang: 'fr', re: /\b(?:je veux|je voudrais)\s+aller\s+(?:à|a|au|aux|chez)\s+(?:la\s+|l')?/i },
  { lang: 'fr', re: /\b(?:emmenez-moi|emmène-moi|amenez-moi)\s+(?:à|a|au|aux|chez)\s+(?:la\s+|l')?/i },
  { lang: 'es', re: /\b(?:quiero ir|llévame|lléveme|llevame)\s+(?:a|al|hasta)\s+(?:la\s+)?/i },
  { lang: 'zh', re: /(?:我(?:想|要)?去|带我去|請?送我去|请?送我到|去)\s*/ },
];
/** Words in front of a place name that mean "to/at": Shona kwa/ku/kuna, Zulu/Xhosa e-/ku-, Sotho ho/kwa, Swahili kwa/hadi. */
function dropLocative(s: string): string {
  return s.replace(/^(?:kwa|ku|kuna|kuma|ho|ko|hadi|mpaka)\s+/i, '')
    .replace(/^(?:e|ku|kwa)-?(?=[A-Z])/, '')      // eSandton, kuHarare, e-Rosebank (capital letter after: "Eastgate" stays)
    .replace(/^e-/i, '');
}
/** Common destinations said in other languages. Claude handles everything else; this keeps the rules useful without it. */
const WORDS: [RegExp, string][] = [
  [/\b(?:die\s+)?lughawe\b|\baeroporto\b|\baéroport\b|\baeropuerto\b|\bnhandare(?:\s+yendege)?\b|\bisikhumulo(?:\s+sezindiza)?\b|\bboemafofane\b|\buwanja wa ndege\b|机场|機場/gi, 'airport'],
  [/\b(?:die\s+)?hospitaal\b|\bchipatara\b|\besibhedlela\b|\bsibhedlela\b|\bsepetlele\b|\bhospitali\b|\bhôpital\b|\bhospital\b|医院/gi, 'hospital'],
  [/\b(?:die\s+)?stasie\b|\bchiteshi\b|\besiteshini\b|\bgare\b|\bestação\b|火车站|车站/gi, 'station'],
];
export function normaliseSpoken(text: string): { text: string; lang: string | null } {
  for (const g of GOING) {
    const m = text.match(g.re);
    if (m) {
      let rest = dropLocative(text.slice(m.index! + m[0].length).replace(/[。，！？]/g, ' ').trim());
      for (const [re, w] of WORDS) rest = rest.replace(re, w);
      return { text: `${text.slice(0, m.index).trim()} to ${rest}`.trim(), lang: g.lang };
    }
  }
  return { text, lang: null };
}

const NUM: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };

export function parseTime(s: string): { day: 'today' | 'tomorrow'; time: string } | null {
  const l = s.toLowerCase();
  const day = /\btomorrow\b|\bmore\b(?= morning)/.test(l) ? 'tomorrow' : 'today';
  let m = l.match(/\b(?:at|by|for)\s+(\d{1,2})(?:[:h.](\d{2}))?\s*(am|pm|in the morning|in the evening|tonight)?\b/);
  if (!m) m = l.match(/\b(\d{1,2})(?:[:h](\d{2}))\b/);
  if (!m) {
    const w = l.match(/\b(?:at|by)\s+(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(am|pm|o'clock)?/);
    if (w) m = [w[0], String(NUM[w[1]]), undefined, w[2]] as unknown as RegExpMatchArray;
  }
  if (!m) return /\btonight\b/.test(l) ? { day, time: '19:00' } : /\btomorrow morning\b/.test(l) ? { day: 'tomorrow', time: '07:00' } : null;
  let h = Number(m[1]); const min = Number(m[2] ?? 0);
  const ampm = m[3] ?? '';
  if (/pm|evening|tonight/.test(ampm) && h < 12) h += 12;
  if (/am|morning/.test(ampm) && h === 12) h = 0;
  // "at 5" usually means 17:00; "at 05:30" (leading zero) means early morning.
  if (!ampm && h >= 1 && h <= 6 && !m[1].startsWith('0')) h += 12;
  if (h > 23 || min > 59) return null;
  return { day, time: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}` };
}

export function parseRequestRules(text: string, classes: { key: string; name: string }[]): ParsedRequest {
  const said = normaliseSpoken(text);
  let t = ` ${said.text.trim().replace(/[.!?]+$/, '')} `;
  const l = t.toLowerCase();
  const when = parseTime(l);
  const rideClass = classes.find((c) => l.includes(c.name.toLowerCase()) || new RegExp(`\\b${c.key}\\b`).test(l))?.key ?? null;
  const pax = l.match(/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:people|passengers|of us|persons)\b/);
  // Remove time phrases so they do not end up in place names.
  t = t.replace(/\b(?:at|by|for)\s+\d{1,2}(?:[:h.]\d{2})?\s*(?:am|pm|in the morning|in the evening|tonight)?\b/gi, ' ')
    .replace(/\b(?:at|by)\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*(?:am|pm|o'clock)?/gi, ' ')
    .replace(/\b(?:today|tomorrow(?: morning)?|tonight|now|please|asap|right now)\b/gi, ' ')
    .replace(/\b(?:in|with)\s+(?:a|an|the)?\s*[a-z ]*?\b(?:class|car)\b/gi, ' ')
    .replace(/\bfor\s+(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:people|passengers|of us|persons)\b/gi, ' ');
  // "... and then X": X is where the trip ends; what came before becomes a stop.
  let finalDest: string | null = null;
  t = t.replace(/\band then\s+(?:to\s+)?([^,]+?)\s*$/i, (_, p) => { finalDest = p.trim(); return ' '; });
  const stops: string[] = [];
  t = t.replace(/\b(?:stop(?:ping)?|via|pass(?:ing)? by)\s+(?:at\s+|in\s+|by\s+)?([^,]+?)(?:\s+first|\s+on the way)?(?=,|\band\b|$)/gi, (_, p) => { stops.push(p.trim().replace(/\s+(?:first|on the way)$/i, '')); return ' '; });
  const from = t.match(/\bfrom\s+(.+?)(?=\s+to\b|,|$)/i);
  const to = t.match(/\b(?:to|take me to|go to|drive me to|get me to|going to|ride to)\s+(?:the\s+)?(.+?)(?=\s+from\b|,|\s+and\b|$)/i);
  const clean = (s?: string) => (s ?? '').replace(/\s+/g, ' ').replace(/^(the|a)\s+/i, '').trim() || null;
  let destination = clean(to?.[1]);
  if (!destination) {
    const rest = clean(t.replace(/\bfrom\s+.+?(?=,|$)/i, '').replace(/\b(i want|i need|a ride|ride|take me|book|get me|go|please)\b/gi, ' '));
    destination = rest && rest.length > 1 ? rest : null;
  }
  if (finalDest) { if (destination) stops.push(destination); destination = clean(finalDest); }
  return {
    destination, pickup: clean(from?.[1]), stops: stops.map((s) => clean(s)!).filter(Boolean),
    when: when ? { kind: 'at', ...when } : { kind: 'now' }, rideClass,
    passengers: pax ? (NUM[pax[1]] ?? Number(pax[1])) : null, source: 'rules', ...(said.lang ? { lang: said.lang } : {}),
  };
}

export class RulesAi implements AiProvider {
  async chat(): Promise<string | null> { return null; }
  name = 'none';
  async parseRequest(text: string, classes: { key: string; name: string }[]) { return parseRequestRules(text, classes); }
  async translate(text: string): Promise<Translation> { return { text, lang: null, translated: false, provider: 'none' }; }
}

// ---------- Claude ----------

const ParsedSchema = z.object({
  destination: z.string().nullable(),
  pickup: z.string().nullable(),
  stops: z.array(z.string()),
  whenKind: z.enum(['now', 'at']),
  day: z.enum(['today', 'tomorrow']).nullable(),
  time: z.string().nullable().describe('24-hour HH:MM when whenKind is "at"'),
  rideClass: z.string().nullable(),
  passengers: z.number().int().nullable(),
  language: z.string().describe('ISO 639 code of the language the rider spoke, e.g. en, sn, zu, zh'),
});
const TranslationSchema = z.object({
  language: z.string().describe('ISO 639 code of the original message, e.g. zu, sn, zh, af, en'),
  translation: z.string().describe('The message in the target language; unchanged if it already is'),
});

/**
 * People wait on these calls (a rider at the roadside, a chat message mid-trip), so a slow answer gives up after
 * 20 seconds with one retry, and the caller falls back to the rules. The SDK default is 10 minutes and 2 retries.
 */
export const AI_TIMEOUT_MS = 20_000;

export class ClaudeAi implements AiProvider {
  name = 'anthropic';
  constructor(private model: string, private rules = new RulesAi(),
    private client: Anthropic = new Anthropic({ timeout: AI_TIMEOUT_MS, maxRetries: 1 })) {}

  async chat(system: string, messages: { role: 'user' | 'assistant'; text: string }[]): Promise<string | null> {
    try {
      const res = await this.client.beta.messages.create({
        model: this.model,
        // Room for the model's brief thinking (always on for this model) as well as the short answer.
        max_tokens: 2048,
        output_config: { effort: 'low' },
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system,
        messages: messages.map((m) => ({ role: m.role, content: m.text })),
      });
      // Declined by every model in the chain, or cut off: no answer rather than half of one.
      if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') return null;
      const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim();
      return text || null;
    } catch {
      return null;
    }
  }

  private async ask<T extends z.ZodType>(schema: T, system: string, user: string): Promise<z.infer<T> | null> {
    const res = await this.client.beta.messages.parse({
      model: this.model,
      // Room for the model's brief thinking (always on for this model) as well as the small JSON answer.
      max_tokens: 8192,
      // Short, simple tasks: low effort keeps replies fast for people waiting in the car.
      output_config: { effort: 'low', format: betaZodOutputFormat(schema) },
      // If the model declines, the API retries on a fallback model in the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system,
      messages: [{ role: 'user', content: user }],
    });
    // Declined by every model in the chain, or cut off before the answer was complete: the caller uses the rules.
    if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') return null;
    return (res.parsed_output as z.infer<T>) ?? null;
  }

  async parseRequest(text: string, classes: { key: string; name: string }[]): Promise<ParsedRequest> {
    try {
      const r = await this.ask(ParsedSchema,
        `You turn what a rider of FUO, a Johannesburg ride service, said into a booking request. ` +
        `Ride classes (use the key): ${classes.map((c) => `${c.key} = ${c.name}`).join(', ')}. ` +
        `The rider may speak any language (for example Shona, isiZulu, Chinese or Portuguese): understand it, but write place names ` +
        `the way they appear on a map (drop words like "kwa", "ku", "e-" in front of a name; "kwa Harare" is "Harare"). ` +
        `Use null when something was not said. Times are South African time.`,
        text);
      if (!r) return this.rules.parseRequest(text, classes);
      return {
        destination: r.destination, pickup: r.pickup, stops: r.stops,
        when: r.whenKind === 'at' && r.time && /^\d{2}:\d{2}$/.test(r.time) ? { kind: 'at', day: r.day ?? 'today', time: r.time } : { kind: 'now' },
        rideClass: classes.some((c) => c.key === r.rideClass) ? r.rideClass : null, passengers: r.passengers, source: 'anthropic',
        ...(r.language && !/^en/i.test(r.language) ? { lang: r.language.toLowerCase() } : {}),
      };
    } catch {
      return this.rules.parseRequest(text, classes);
    }
  }

  async translate(text: string, to: string): Promise<Translation> {
    try {
      const r = await this.ask(TranslationSchema,
        `You translate short messages between a rider and a driver during a FUO ride in South Africa into ${langName(to)}. ` +
        `The message may be in any language. ` +
        `Keep it short and natural. Keep names, addresses, plate numbers and numbers exactly as written.`,
        text);
      if (!r) return { text, lang: null, translated: false, provider: this.name };
      const lang = r.language.toLowerCase();
      return lang.split('-')[0] === to.split('-')[0] ? { text, lang, translated: false, provider: this.name } : { text: r.translation, lang, translated: true, provider: this.name };
    } catch {
      return { text, lang: null, translated: false, provider: 'none' };
    }
  }
}

export function createAi(cfg: Config): AiProvider {
  return cfg.AI_PROVIDER === 'anthropic' ? new ClaudeAi(cfg.AI_MODEL) : new RulesAi();
}
