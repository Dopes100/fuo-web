/**
 * Push notifications, WhatsApp and masked calls.
 *
 * Push
 *  console - logs the message (development/tests). Tested.
 *  expo    - Expo push service, which delivers to Firebase (Android) and Apple (iOS) with the credentials
 *            FUO uploads to EAS once. Not yet run live (needs FUO's Expo project and the store credentials).
 * WhatsApp
 *  none    - not sent.
 *  meta    - WhatsApp Cloud API. Business-started messages must use a template approved by Meta: create
 *            "fuo_safety_alert" with one body parameter. Not yet run live.
 * Calls (rider <-> driver, neither sees the other's number)
 *  console - records the call request only (development/tests). Tested.
 *  twilio  - Twilio rings the caller from FUO's number, then connects them to the other person.
 *            Needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_VOICE_FROM. Not yet run live.
 */
import type { Config } from '../config.js';

export interface PushMessage { to: string; title: string; body: string; data?: Record<string, unknown> }
export interface PushResult { ok: boolean; ref?: string; error?: string; deviceGone?: boolean }
export interface PushSender { name: string; send(m: PushMessage): Promise<PushResult> }

export class ConsolePush implements PushSender {
  name = 'console';
  sent: PushMessage[] = [];
  /** Tokens to treat as uninstalled apps (tests use this to check dead tokens are removed). */
  gone = new Set<string>();
  constructor(private log: (m: string) => void = () => {}) {}
  async send(m: PushMessage) {
    if (this.gone.has(m.to)) return { ok: false, error: 'DeviceNotRegistered', deviceGone: true };
    this.sent.push(m); this.log(`[push:console] ${m.to}: ${m.title} - ${m.body}`); return { ok: true, ref: `console_${this.sent.length}` }; }
}

export class ExpoPush implements PushSender {
  name = 'expo';
  constructor(private token?: string) {}
  async send(m: PushMessage) {
    const res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}) },
      body: JSON.stringify([{ to: m.to, title: m.title, body: m.body, data: m.data ?? {}, sound: 'default', priority: 'high' }]),
    });
    const j = (await res.json().catch(() => ({}))) as any;
    const t = j?.data?.[0];
    if (res.ok && t?.status === 'ok') return { ok: true, ref: t.id };
    return { ok: false, error: t?.message ?? `HTTP ${res.status}`, deviceGone: t?.details?.error === 'DeviceNotRegistered' };
  }
}

export interface WhatsAppSender { name: string; sendTemplate(to: string, template: string, params: string[]): Promise<{ ok: boolean; ref?: string; error?: string }> }

export class MetaWhatsApp implements WhatsAppSender {
  name = 'meta';
  constructor(private token: string, private phoneNumberId: string) {}
  async sendTemplate(to: string, template: string, params: string[]) {
    const res = await fetch(`https://graph.facebook.com/v21.0/${this.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: to.replace('+', ''), type: 'template',
        template: { name: template, language: { code: 'en' }, components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }] } }),
    });
    const j = (await res.json().catch(() => ({}))) as any;
    return res.ok ? { ok: true, ref: j?.messages?.[0]?.id } : { ok: false, error: j?.error?.message ?? `HTTP ${res.status}` };
  }
}

export interface CallBridge {
  name: string;
  /** Ring the caller and join them to another person, reading out who is calling. */
  connect(callerPhone: string, calleePhone: string, announce: string): Promise<{ status: string; ref?: string }>;
  /** Ring one number and read a message out. Nobody else is on the line. */
  say(toPhone: string, message: string): Promise<{ status: string; ref?: string }>;
}

export class ConsoleCalls implements CallBridge {
  name = 'console';
  calls: { from: string; to: string }[] = [];
  said: { to: string; message: string }[] = [];
  async connect(from: string, to: string) { this.calls.push({ from, to }); return { status: 'simulated', ref: `console_call_${this.calls.length}` }; }
  async say(to: string, message: string) { this.said.push({ to, message }); return { status: 'simulated', ref: `console_say_${this.said.length}` }; }
}

const xml = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);

export class TwilioCalls implements CallBridge {
  name = 'twilio';
  constructor(private sid: string, private token: string, private from: string) {}
  private async place(to: string, twiml: string) {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.sid}/Calls.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(`${this.sid}:${this.token}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: to, From: this.from, Twiml: twiml }),
    });
    const j = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(j.message ?? `Twilio HTTP ${res.status}`);
    return { status: 'ringing', ref: j.sid as string };
  }
  async connect(callerPhone: string, calleePhone: string, announce: string) {
    return this.place(callerPhone, `<Response><Say>${xml(announce)}</Say><Dial callerId="${xml(this.from)}" timeLimit="900">${xml(calleePhone)}</Dial></Response>`);
  }
  async say(toPhone: string, message: string) {
    return this.place(toPhone, `<Response><Say voice="alice">${xml(message)}</Say><Hangup/></Response>`);
  }
}

export function createPush(cfg: Config, log?: (m: string) => void): PushSender {
  return cfg.PUSH_PROVIDER === 'expo' ? new ExpoPush(cfg.EXPO_ACCESS_TOKEN) : new ConsolePush(log);
}
export function createWhatsApp(cfg: Config): WhatsAppSender | null {
  if (cfg.WHATSAPP_PROVIDER !== 'meta') return null;
  if (!cfg.META_WA_TOKEN || !cfg.META_WA_PHONE_NUMBER_ID) throw new Error('META_WA_TOKEN and META_WA_PHONE_NUMBER_ID are required');
  return new MetaWhatsApp(cfg.META_WA_TOKEN, cfg.META_WA_PHONE_NUMBER_ID);
}
export function createCalls(cfg: Config): CallBridge {
  if (cfg.CALL_PROVIDER === 'twilio') {
    if (!cfg.TWILIO_ACCOUNT_SID || !cfg.TWILIO_AUTH_TOKEN || !cfg.TWILIO_VOICE_FROM) throw new Error('Twilio voice credentials are required');
    return new TwilioCalls(cfg.TWILIO_ACCOUNT_SID, cfg.TWILIO_AUTH_TOKEN, cfg.TWILIO_VOICE_FROM);
  }
  return new ConsoleCalls();
}
