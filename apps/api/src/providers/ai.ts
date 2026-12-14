/**
 * Language features for chat and voice booking.
 *  none      - built-in rules: understands simple spoken requests ("take me to the airport at 6pm, stop at
 *              Rosebank first") and leaves chat messages untranslated. Tested.
 *  anthropic - Claude (Anthropic API) translates chat messages between South African languages and English
 *              and reads free-form spoken requests. Needs ANTHROPIC_API_KEY. Falls back to the rules on
 *              any error, so a provider problem never blocks a booking or a message. Not yet run live.
 *
 * Speech-to-text itself happens on the phone (the operating system's dictation), so no audio is sent here.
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
}
export interface Translation { text: string; lang: string | null; translated: boolean; provider: string }

export interface AiProvider {
  name: string;
  parseRequest(text: string, classes: { key: string; name: string }[]): Promise<ParsedRequest>;
  /** Translate a chat message into the reader's language (`to` is a language code: en, zu, af, st, xh). */
  translate(text: string, to: string): Promise<Translation>;
}

// ---------- Built-in rules ----------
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
  let t = ` ${text.trim().replace(/[.!?]+$/, '')} `;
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
    passengers: pax ? (NUM[pax[1]] ?? Number(pax[1])) : null, source: 'rules',
  };
}

export class RulesAi implements AiProvider {
  name = 'none';
  async parseRequest(text: string, classes: { key: string; name: string }[]) { return parseRequestRules(text, classes); }
  async translate(text: string): Promise<Translation> { return { text, lang: null, translated: false, provider: 'none' }; }
}

// ---------- Claude ----------
const LANGS: Record<string, string> = { en: 'English', zu: 'isiZulu', af: 'Afrikaans', st: 'Sesotho', xh: 'isiXhosa' };

const ParsedSchema = z.object({
  destination: z.string().nullable(),
  pickup: z.string().nullable(),
  stops: z.array(z.string()),
  whenKind: z.enum(['now', 'at']),
  day: z.enum(['today', 'tomorrow']).nullable(),
  time: z.string().nullable().describe('24-hour HH:MM when whenKind is "at"'),
  rideClass: z.string().nullable(),
  passengers: z.number().int().nullable(),
});
const TranslationSchema = z.object({
  language: z.string().describe('ISO 639-1 code of the original message, e.g. zu, af, st, xh, en'),
  translation: z.string().describe('The message in the target language; unchanged if it already is'),
});

export class ClaudeAi implements AiProvider {
  name = 'anthropic';
  private client = new Anthropic();
  constructor(private model: string, private rules = new RulesAi()) {}

  private async ask<T extends z.ZodType>(schema: T, system: string, user: string): Promise<z.infer<T> | null> {
    const res = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 1024,
      // Short, simple tasks: low effort keeps replies fast for people waiting in the car.
      output_config: { effort: 'low', format: betaZodOutputFormat(schema) },
      // If the model declines, the API retries on a fallback model in the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system,
      messages: [{ role: 'user', content: user }],
    } as any);
    if (res.stop_reason === 'refusal') return null;
    return (res.parsed_output as z.infer<T>) ?? null;
  }

  async parseRequest(text: string, classes: { key: string; name: string }[]): Promise<ParsedRequest> {
    try {
      const r = await this.ask(ParsedSchema,
        `You turn what a rider of FUO, a Johannesburg ride service, said into a booking request. ` +
        `Ride classes (use the key): ${classes.map((c) => `${c.key} = ${c.name}`).join(', ')}. ` +
        `Use null when something was not said. Keep place names as the rider said them. Times are South African time.`,
        text);
      if (!r) return this.rules.parseRequest(text, classes);
      return {
        destination: r.destination, pickup: r.pickup, stops: r.stops,
        when: r.whenKind === 'at' && r.time && /^\d{2}:\d{2}$/.test(r.time) ? { kind: 'at', day: r.day ?? 'today', time: r.time } : { kind: 'now' },
        rideClass: classes.some((c) => c.key === r.rideClass) ? r.rideClass : null, passengers: r.passengers, source: 'anthropic',
      };
    } catch {
      return this.rules.parseRequest(text, classes);
    }
  }

  async translate(text: string, to: string): Promise<Translation> {
    try {
      const r = await this.ask(TranslationSchema,
        `You translate short messages between a rider and a driver during a FUO ride in South Africa into ${LANGS[to] ?? 'English'}. ` +
        `Keep it short and natural. Keep names, addresses, plate numbers and numbers exactly as written.`,
        text);
      if (!r) return { text, lang: null, translated: false, provider: this.name };
      const lang = r.language.toLowerCase().slice(0, 2);
      return lang === to ? { text, lang, translated: false, provider: this.name } : { text: r.translation, lang, translated: true, provider: this.name };
    } catch {
      return { text, lang: null, translated: false, provider: 'none' };
    }
  }
}

export function createAi(cfg: Config): AiProvider {
  return cfg.AI_PROVIDER === 'anthropic' ? new ClaudeAi(cfg.AI_MODEL) : new RulesAi();
}
