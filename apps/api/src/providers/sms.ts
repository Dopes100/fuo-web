/**
 * SMS adapters for OTP codes and SOS messages to trusted contacts.
 *  console    - prints to the server log (development/tests). Tested.
 *  clickatell - Clickatell Platform API (SA). Needs CLICKATELL_API_KEY. Not run against a live account.
 *  twilio     - Twilio Messaging. Needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM. Not run live.
 */
import type { Config } from '../config.js';

export interface SmsSender { name: string; send(to: string, body: string): Promise<{ ok: boolean; ref?: string; error?: string }> }

export class ConsoleSms implements SmsSender {
  name = 'console';
  sent: { to: string; body: string }[] = [];
  constructor(private log: (m: string) => void = (m) => console.log(m)) {}
  async send(to: string, body: string) {
    this.sent.push({ to, body });
    this.log(`[sms:console] to ${to}: ${body}`);
    return { ok: true, ref: `console_${this.sent.length}` };
  }
}

export class ClickatellSms implements SmsSender {
  name = 'clickatell';
  constructor(private key: string) {}
  async send(to: string, body: string) {
    const res = await fetch('https://platform.clickatell.com/v1/message', {
      method: 'POST',
      headers: { Authorization: this.key, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ messages: [{ channel: 'sms', to: to.replace('+', ''), content: body }] }),
    });
    const j = (await res.json().catch(() => ({}))) as any;
    const m = j?.messages?.[0];
    return res.ok && m?.accepted !== false ? { ok: true, ref: m?.apiMessageId } : { ok: false, error: j?.error?.description ?? `HTTP ${res.status}` };
  }
}

export class TwilioSms implements SmsSender {
  name = 'twilio';
  constructor(private sid: string, private token: string, private from: string) {}
  async send(to: string, body: string) {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${this.sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(`${this.sid}:${this.token}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: to, From: this.from, Body: body }),
    });
    const j = (await res.json().catch(() => ({}))) as any;
    return res.ok ? { ok: true, ref: j.sid } : { ok: false, error: j.message ?? `HTTP ${res.status}` };
  }
}

export function createSms(cfg: Config, log?: (m: string) => void): SmsSender {
  if (cfg.SMS_PROVIDER === 'clickatell') {
    if (!cfg.CLICKATELL_API_KEY) throw new Error('CLICKATELL_API_KEY is required');
    return new ClickatellSms(cfg.CLICKATELL_API_KEY);
  }
  if (cfg.SMS_PROVIDER === 'twilio') {
    if (!cfg.TWILIO_ACCOUNT_SID || !cfg.TWILIO_AUTH_TOKEN || !cfg.TWILIO_FROM) throw new Error('Twilio credentials are required');
    return new TwilioSms(cfg.TWILIO_ACCOUNT_SID, cfg.TWILIO_AUTH_TOKEN, cfg.TWILIO_FROM);
  }
  return new ConsoleSms(log);
}
