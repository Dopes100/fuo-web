/**
 * Email.
 *  outbox   - emails are kept in the email_outbox table and not sent (development, tests, the private test server). Tested.
 *  postmark - Postmark (postmarkapp.com). Needs POSTMARK_TOKEN, and EMAIL_FROM on a domain verified there.
 *  resend   - Resend (resend.com). Needs RESEND_API_KEY and EMAIL_FROM on a domain verified there.
 * To use another email service, add a class with the same send() and return it from createEmail().
 */
import type { Config } from '../config.js';

export interface EmailMessage { to: string; subject: string; html: string; text?: string | null }
/** permanent: trying again cannot help (a wrong address, or one the email service has stopped sending to). */
export interface EmailResult { ok: boolean; ref?: string; error?: string; permanent?: boolean }
export interface EmailSender { name: string; send(m: EmailMessage): Promise<EmailResult> }

export class PostmarkEmail implements EmailSender {
  name = 'postmark';
  constructor(private token: string, private from: string) {}
  async send(m: EmailMessage): Promise<EmailResult> {
    const res = await fetch('https://api.postmarkapp.com/email', {
      method: 'POST',
      headers: { 'X-Postmark-Server-Token': this.token, 'Content-Type': 'application/json', Accept: 'application/json' },
      // Links are never rewritten or tracked, so a verification link does not pass through (or stay with) anyone else.
      body: JSON.stringify({ From: this.from, To: m.to, Subject: m.subject, HtmlBody: m.html, ...(m.text ? { TextBody: m.text } : {}),
        MessageStream: 'outbound', TrackOpens: false, TrackLinks: 'None' }),
    });
    const j = (await res.json().catch(() => ({}))) as any;
    // 422 is about this one email. Everything else (busy, down, a wrong token being fixed) is worth another try.
    return res.ok ? { ok: true, ref: j.MessageID } : { ok: false, error: j.Message ?? `HTTP ${res.status}`, permanent: res.status === 422 };
  }
}

export class ResendEmail implements EmailSender {
  name = 'resend';
  constructor(private token: string, private from: string) {}
  async send(m: EmailMessage): Promise<EmailResult> {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ from: this.from, to: [m.to], subject: m.subject, html: m.html, ...(m.text ? { text: m.text } : {}) }),
    });
    const j = (await res.json().catch(() => ({}))) as any;
    return res.ok ? { ok: true, ref: j.id } : { ok: false, error: j.message ?? j.name ?? `HTTP ${res.status}`, permanent: res.status === 422 };
  }
}

/** null = EMAIL_PROVIDER=outbox: nothing is sent. */
export function createEmail(cfg: Config): EmailSender | null {
  if (cfg.EMAIL_PROVIDER === 'postmark') {
    if (!cfg.POSTMARK_TOKEN) throw new Error('EMAIL_PROVIDER=postmark needs POSTMARK_TOKEN (Postmark > your server > API Tokens)');
    return new PostmarkEmail(cfg.POSTMARK_TOKEN, cfg.EMAIL_FROM);
  }
  if (cfg.EMAIL_PROVIDER === 'resend') {
    if (!cfg.RESEND_API_KEY) throw new Error('EMAIL_PROVIDER=resend needs RESEND_API_KEY (Resend > API Keys)');
    return new ResendEmail(cfg.RESEND_API_KEY, cfg.EMAIL_FROM);
  }
  return null;
}
