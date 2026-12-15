/**
 * Payment gateway adapters. Card numbers never reach FUO servers: the app collects the card (or Apple Pay /
 * Google Pay) in the gateway's own hosted form / SDK and FUO stores only the returned token and last 4 digits.
 *
 * Rides use a hold (pre-authorisation) when requested and capture the final fare when the trip ends:
 *   authorise -> [confirmAction after 3-D Secure] -> capture(final) + release(rest) | increment | release(all)
 *
 *  mock  - offline, used for development and tests. Special tokens: tok_fail (declined), tok_nofunds (insufficient
 *          funds), tok_3ds (3-D Secure needed), tok_noinc (no incremental holds), tok_expired (hold already expired).
 *  peach - Peach Payments (South Africa): PA / CP / RV / RF on a stored registration. Webhooks AES-256-GCM.
 *  adyen - Adyen Checkout API v71: manual capture, captures, cancels, amountUpdates. Webhooks HMAC-SHA256.
 *  paystack - kept for charges/refunds and payouts only: Paystack cannot hold card funds.
 * STATUS: mock is tested. Peach and Adyen follow their public API documentation but have NOT been run against a
 * merchant account (FUO has none yet). Run them in sandbox and confirm every capability before going live.
 */
import { createHmac, createDecipheriv, timingSafeEqual } from 'node:crypto';
import type { Config } from '../config.js';

export interface ChargeRequest { amountCents: number; token: string; reference: string; idempotencyKey: string; email?: string }
export interface ChargeResult { status: 'succeeded' | 'failed'; gatewayRef: string; feeCents: number; failureReason?: string }
export interface HoldRequest { amountCents: number; token: string; reference: string; idempotencyKey: string; returnUrl?: string }
export interface HoldResult { status: 'authorised' | 'failed' | 'requires_action'; gatewayRef: string; actionUrl?: string; expiresAt?: Date; failureReason?: string }
export interface CaptureResult { status: 'captured' | 'pending' | 'failed'; feeCents: number; captureRef?: string; failureReason?: string }
export interface Capabilities { preauth: boolean; partialCapture: boolean; incremental: boolean; reversal: boolean; threeDS: boolean; asyncCapture: boolean }
/** A webhook the gateway signed, normalised. kind tells FUO what happened to which gateway reference. */
export interface GatewayEvent {
  id: string; kind: 'authorised' | 'authorisation_failed' | 'captured' | 'capture_failed' | 'released' | 'refunded' | 'refund_failed' | 'dispute' | 'chargeback' | 'other';
  gatewayRef: string; cents?: number; raw: unknown;
}

export interface PaymentGateway {
  name: 'mock' | 'peach' | 'adyen' | 'paystack';
  caps: Capabilities;
  charge(r: ChargeRequest): Promise<ChargeResult>;
  refund(gatewayRef: string, amountCents: number, idempotencyKey?: string): Promise<{ status: 'succeeded' | 'pending' | 'failed'; refundRef: string }>;
  authorise(r: HoldRequest): Promise<HoldResult>;
  /** After the rider finished 3-D Secure: ask the gateway how the hold ended. */
  confirmAction(gatewayRef: string): Promise<HoldResult>;
  capture(gatewayRef: string, amountCents: number, idempotencyKey: string): Promise<CaptureResult>;
  release(gatewayRef: string, idempotencyKey: string): Promise<{ status: 'released' | 'failed'; failureReason?: string }>;
  /** Raise an existing hold to newTotalCents (only when caps.incremental). */
  increment(gatewayRef: string, newTotalCents: number, idempotencyKey: string): Promise<HoldResult>;
  /** Check the signature and turn the body into events. Returns null when the signature is wrong. */
  verifyWebhook(rawBody: string, headers: Record<string, string | undefined>): GatewayEvent[] | null;
}

const HOLD_DAYS = 7;   // card holds usually last 5-7 days; FUO re-authorises or charges anew past this
const inDays = (d: number) => new Date(Date.now() + d * 86400000);
const safeEq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export class MockGateway implements PaymentGateway {
  name = 'mock' as const;
  caps: Capabilities = { preauth: true, partialCapture: true, incremental: true, reversal: true, threeDS: true, asyncCapture: false };
  /** Indicative card fee for testing the "FUO pays the card fee" rule: 2.9% + R1. */
  static fee = (c: number) => Math.round(c * 0.029) + 100;
  /** Test switches: make the next N captures fail as a network error would. */
  failCaptures = 0;
  calls: { op: string; ref: string; cents?: number }[] = [];
  private holds = new Map<string, { cents: number; token: string; state: 'authorised' | 'action' | 'captured' | 'released' }>();
  constructor(private secret = 'dev-only-mock-webhook-secret') {}

  async charge(r: ChargeRequest): Promise<ChargeResult> {
    this.calls.push({ op: 'charge', ref: r.idempotencyKey, cents: r.amountCents });
    if (r.token === 'tok_fail' || r.token === 'tok_nofunds') return { status: 'failed', gatewayRef: `mock_${r.idempotencyKey}`, feeCents: 0, failureReason: r.token === 'tok_nofunds' ? 'insufficient_funds' : 'card_declined' };
    return { status: 'succeeded', gatewayRef: `mock_${r.idempotencyKey}`, feeCents: MockGateway.fee(r.amountCents) };
  }
  async refund(ref: string, cents: number) { this.calls.push({ op: 'refund', ref, cents }); return { status: 'succeeded' as const, refundRef: `${ref}_refund` }; }
  async authorise(r: HoldRequest): Promise<HoldResult> {
    const ref = `mock_pa_${r.idempotencyKey}`;
    this.calls.push({ op: 'authorise', ref, cents: r.amountCents });
    if (r.token === 'tok_fail') return { status: 'failed', gatewayRef: ref, failureReason: 'card_declined' };
    if (r.token === 'tok_nofunds') return { status: 'failed', gatewayRef: ref, failureReason: 'insufficient_funds' };
    if (r.token === 'tok_3ds') { this.holds.set(ref, { cents: r.amountCents, token: r.token, state: 'action' }); return { status: 'requires_action', gatewayRef: ref, actionUrl: `https://sandbox.fuo.invalid/3ds/${encodeURIComponent(ref)}` }; }
    this.holds.set(ref, { cents: r.amountCents, token: r.token, state: 'authorised' });
    return { status: 'authorised', gatewayRef: ref, expiresAt: r.token === 'tok_expired' ? new Date(Date.now() - 1000) : inDays(HOLD_DAYS) };
  }
  async confirmAction(ref: string): Promise<HoldResult> {
    const h = this.holds.get(ref);
    if (!h) return { status: 'failed', gatewayRef: ref, failureReason: 'unknown_authorisation' };
    h.state = 'authorised';
    return { status: 'authorised', gatewayRef: ref, expiresAt: inDays(HOLD_DAYS) };
  }
  async capture(ref: string, cents: number, key: string): Promise<CaptureResult> {
    this.calls.push({ op: 'capture', ref, cents });
    if (this.failCaptures > 0) { this.failCaptures--; return { status: 'failed', feeCents: 0, failureReason: 'gateway_unreachable' }; }
    const h = this.holds.get(ref);
    if (h && cents > h.cents) return { status: 'failed', feeCents: 0, failureReason: 'amount_exceeds_authorisation' };
    if (h) h.state = 'captured';
    return { status: 'captured', feeCents: MockGateway.fee(cents), captureRef: `${ref}_cp_${key.slice(-6)}` };
  }
  async release(ref: string) { this.calls.push({ op: 'release', ref }); const h = this.holds.get(ref); if (h) h.state = 'released'; return { status: 'released' as const }; }
  async increment(ref: string, total: number): Promise<HoldResult> {
    this.calls.push({ op: 'increment', ref, cents: total });
    const h = this.holds.get(ref);
    if (!h || h.token === 'tok_noinc') return { status: 'failed', gatewayRef: ref, failureReason: 'incremental_declined' };
    h.cents = total;
    return { status: 'authorised', gatewayRef: ref, expiresAt: inDays(HOLD_DAYS) };
  }
  /** Signature: hex HMAC-SHA256 of the raw body, header x-fuo-mock-signature. Body: { id, kind, gatewayRef, cents }. */
  sign(raw: string) { return createHmac('sha256', this.secret).update(raw).digest('hex'); }
  verifyWebhook(raw: string, h: Record<string, string | undefined>) {
    const sig = h['x-fuo-mock-signature'];
    if (!sig || !safeEq(sig, this.sign(raw))) return null;
    const b = JSON.parse(raw);
    return [{ id: String(b.id), kind: b.kind, gatewayRef: String(b.gatewayRef), cents: b.cents, raw: b }];
  }
}

const zar = (c: number) => (c / 100).toFixed(2);
const cents = (s: string | number | undefined) => Math.round(Number(s ?? 0) * 100);
const peachOk = (code: string) => /^(000\.000\.|000\.100\.1|000\.[36])/.test(code ?? '');
const peachPending = (code: string) => /^(000\.200)/.test(code ?? '');

export class PeachGateway implements PaymentGateway {
  name = 'peach' as const;
  // Peach supports PA/CP/RV/RF. Incremental authorisation is not a standard Peach operation: FUO takes the extra
  // amount as a separate merchant-initiated payment instead (caps.incremental = false).
  caps: Capabilities = { preauth: true, partialCapture: true, incremental: false, reversal: true, threeDS: true, asyncCapture: false };
  constructor(private cfg: Config) {
    if (!cfg.PEACH_ENTITY_ID || !cfg.PEACH_ACCESS_TOKEN) throw new Error('PEACH_ENTITY_ID and PEACH_ACCESS_TOKEN are required');
  }
  private async call(method: 'GET' | 'POST', path: string, form: Record<string, string> = {}) {
    const q = new URLSearchParams({ entityId: this.cfg.PEACH_ENTITY_ID!, ...form });
    const res = await fetch(`${this.cfg.PEACH_BASE_URL}${path}${method === 'GET' ? `?${q}` : ''}`, {
      method, headers: { Authorization: `Bearer ${this.cfg.PEACH_ACCESS_TOKEN}`, ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body: method === 'POST' ? q : undefined,
    });
    return (await res.json()) as any;
  }
  private mit = { 'standingInstruction.mode': 'REPEATED', 'standingInstruction.source': 'MIT', 'standingInstruction.type': 'UNSCHEDULED' };
  async charge(r: ChargeRequest): Promise<ChargeResult> {
    const j = await this.call('POST', `/v1/registrations/${encodeURIComponent(r.token)}/payments`, {
      amount: zar(r.amountCents), currency: 'ZAR', paymentType: 'DB', merchantTransactionId: r.reference, ...this.mit });
    const ok = peachOk(j?.result?.code);
    // Fees arrive in Peach settlement reports; reconcile them with a gateway_fee journal.
    return { status: ok ? 'succeeded' : 'failed', gatewayRef: j?.id ?? '', feeCents: 0, failureReason: ok ? undefined : j?.result?.description };
  }
  async refund(ref: string, amountCents: number) {
    const j = await this.call('POST', `/v1/payments/${encodeURIComponent(ref)}`, { amount: zar(amountCents), currency: 'ZAR', paymentType: 'RF' });
    return { status: peachOk(j?.result?.code) ? ('succeeded' as const) : peachPending(j?.result?.code) ? ('pending' as const) : ('failed' as const), refundRef: j?.id ?? '' };
  }
  private holdResult(j: any): HoldResult {
    const code = j?.result?.code ?? '';
    if (peachOk(code)) return { status: 'authorised', gatewayRef: j.id, expiresAt: inDays(HOLD_DAYS) };
    if (peachPending(code) && j?.redirect?.url) return { status: 'requires_action', gatewayRef: j.id, actionUrl: j.redirect.url };
    return { status: 'failed', gatewayRef: j?.id ?? '', failureReason: j?.result?.description ?? 'declined' };
  }
  async authorise(r: HoldRequest) {
    return this.holdResult(await this.call('POST', `/v1/registrations/${encodeURIComponent(r.token)}/payments`, {
      amount: zar(r.amountCents), currency: 'ZAR', paymentType: 'PA', merchantTransactionId: r.reference, ...this.mit,
      ...(r.returnUrl ? { shopperResultUrl: r.returnUrl } : {}) }));
  }
  async confirmAction(ref: string) { return this.holdResult(await this.call('GET', `/v1/payments/${encodeURIComponent(ref)}`)); }
  async capture(ref: string, amountCents: number): Promise<CaptureResult> {
    const j = await this.call('POST', `/v1/payments/${encodeURIComponent(ref)}`, { amount: zar(amountCents), currency: 'ZAR', paymentType: 'CP' });
    return peachOk(j?.result?.code) ? { status: 'captured', feeCents: 0, captureRef: j.id } : { status: 'failed', feeCents: 0, failureReason: j?.result?.description };
  }
  async release(ref: string) {
    const j = await this.call('POST', `/v1/payments/${encodeURIComponent(ref)}`, { paymentType: 'RV' });
    return peachOk(j?.result?.code) ? { status: 'released' as const } : { status: 'failed' as const, failureReason: j?.result?.description };
  }
  async increment(ref: string): Promise<HoldResult> { return { status: 'failed', gatewayRef: ref, failureReason: 'incremental_not_supported' }; }
  /** Peach encrypts webhooks with AES-256-GCM: body is hex ciphertext, IV and tag in headers, key from the dashboard. */
  verifyWebhook(raw: string, h: Record<string, string | undefined>) {
    if (!this.cfg.PEACH_WEBHOOK_KEY) return null;
    try {
      const iv = Buffer.from(h['x-initialization-vector'] ?? '', 'hex'), tag = Buffer.from(h['x-authentication-tag'] ?? '', 'hex');
      const d = createDecipheriv('aes-256-gcm', Buffer.from(this.cfg.PEACH_WEBHOOK_KEY, 'hex'), iv);
      d.setAuthTag(tag);
      const p = JSON.parse(Buffer.concat([d.update(Buffer.from(raw.trim(), 'hex')), d.final()]).toString('utf8'));
      const pl = p.payload ?? {}, code = pl.result?.code ?? '', ok = peachOk(code);
      const kind: GatewayEvent['kind'] = pl.paymentType === 'PA' ? (ok ? 'authorised' : 'authorisation_failed') : pl.paymentType === 'CP' ? (ok ? 'captured' : 'capture_failed')
        : pl.paymentType === 'RV' ? 'released' : pl.paymentType === 'RF' ? (ok ? 'refunded' : 'refund_failed') : pl.paymentType === 'CB' ? 'chargeback' : 'other';
      return [{ id: String(pl.id ?? pl.ndc ?? ''), kind, gatewayRef: String(pl.referencedId ?? pl.id ?? ''), cents: cents(pl.amount), raw: p }];
    } catch { return null; }
  }
}

export class AdyenGateway implements PaymentGateway {
  name = 'adyen' as const;
  // Adyen confirms captures, cancels and refunds by webhook (asyncCapture): FUO marks them done only then.
  caps: Capabilities = { preauth: true, partialCapture: true, incremental: true, reversal: true, threeDS: true, asyncCapture: true };
  constructor(private cfg: Config) {
    if (!cfg.ADYEN_API_KEY || !cfg.ADYEN_MERCHANT_ACCOUNT) throw new Error('ADYEN_API_KEY and ADYEN_MERCHANT_ACCOUNT are required');
  }
  private async post(path: string, body: Record<string, unknown>, key?: string) {
    const res = await fetch(`${this.cfg.ADYEN_BASE_URL}/v71${path}`, {
      method: 'POST', headers: { 'X-API-Key': this.cfg.ADYEN_API_KEY!, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
      body: JSON.stringify({ merchantAccount: this.cfg.ADYEN_MERCHANT_ACCOUNT, ...body }),
    });
    return (await res.json()) as any;
  }
  private amt = (c: number) => ({ currency: 'ZAR', value: c });
  private holdResult(j: any): HoldResult {
    if (j?.resultCode === 'Authorised') return { status: 'authorised', gatewayRef: j.pspReference, expiresAt: inDays(HOLD_DAYS) };
    if (['RedirectShopper', 'IdentifyShopper', 'ChallengeShopper'].includes(j?.resultCode)) return { status: 'requires_action', gatewayRef: j.pspReference ?? '', actionUrl: j.action?.url };
    return { status: 'failed', gatewayRef: j?.pspReference ?? '', failureReason: j?.refusalReason ?? j?.message ?? 'declined' };
  }
  async authorise(r: HoldRequest) {
    return this.holdResult(await this.post('/payments', {
      amount: this.amt(r.amountCents), reference: r.reference, paymentMethod: { type: 'scheme', storedPaymentMethodId: r.token },
      shopperInteraction: 'ContAuth', recurringProcessingModel: 'UnscheduledCardOnFile', returnUrl: r.returnUrl,
      additionalData: { manualCapture: 'true', authorisationType: 'PreAuth' } }, r.idempotencyKey));
  }
  async confirmAction(ref: string): Promise<HoldResult> {
    // The final result of a 3-D Secure redirect comes back through /payments/details from the app, then by webhook.
    return { status: 'requires_action', gatewayRef: ref };
  }
  async charge(r: ChargeRequest): Promise<ChargeResult> {
    const j = await this.post('/payments', { amount: this.amt(r.amountCents), reference: r.reference, paymentMethod: { type: 'scheme', storedPaymentMethodId: r.token },
      shopperInteraction: 'ContAuth', recurringProcessingModel: 'UnscheduledCardOnFile' }, r.idempotencyKey);
    return j?.resultCode === 'Authorised' ? { status: 'succeeded', gatewayRef: j.pspReference, feeCents: 0 } : { status: 'failed', gatewayRef: j?.pspReference ?? '', feeCents: 0, failureReason: j?.refusalReason };
  }
  async capture(ref: string, c: number, key: string): Promise<CaptureResult> {
    const j = await this.post(`/payments/${encodeURIComponent(ref)}/captures`, { amount: this.amt(c) }, key);
    return j?.status === 'received' ? { status: 'pending', feeCents: 0, captureRef: j.pspReference } : { status: 'failed', feeCents: 0, failureReason: j?.message };
  }
  async release(ref: string, key: string) {
    const j = await this.post(`/payments/${encodeURIComponent(ref)}/cancels`, {}, key);
    return j?.status === 'received' ? { status: 'released' as const } : { status: 'failed' as const, failureReason: j?.message };
  }
  async increment(ref: string, total: number, key: string): Promise<HoldResult> {
    const j = await this.post(`/payments/${encodeURIComponent(ref)}/amountUpdates`, { amount: this.amt(total), industryUsage: 'delayedCharge' }, key);
    return j?.status === 'received' ? { status: 'authorised', gatewayRef: ref, expiresAt: inDays(HOLD_DAYS) } : { status: 'failed', gatewayRef: ref, failureReason: j?.message };
  }
  async refund(ref: string, c: number, key?: string) {
    const j = await this.post(`/payments/${encodeURIComponent(ref)}/refunds`, { amount: this.amt(c) }, key);
    return { status: j?.status === 'received' ? ('pending' as const) : ('failed' as const), refundRef: j?.pspReference ?? '' };
  }
  /** Standard webhooks: each item carries additionalData.hmacSignature over its key fields (HMAC-SHA256, hex key, base64). */
  verifyWebhook(raw: string) {
    if (!this.cfg.ADYEN_HMAC_KEY) return null;
    const b = JSON.parse(raw), out: GatewayEvent[] = [];
    for (const w of b.notificationItems ?? []) {
      const n = w.NotificationRequestItem ?? {};
      const data = [n.pspReference, n.originalReference ?? '', n.merchantAccountCode, n.merchantReference, n.amount?.value, n.amount?.currency, n.eventCode, n.success].join(':');
      const sig = createHmac('sha256', Buffer.from(this.cfg.ADYEN_HMAC_KEY, 'hex')).update(data).digest('base64');
      if (!safeEq(sig, n.additionalData?.hmacSignature ?? '')) return null;
      const ok = n.success === 'true';
      const map: Record<string, GatewayEvent['kind']> = { AUTHORISATION: ok ? 'authorised' : 'authorisation_failed', CAPTURE: ok ? 'captured' : 'capture_failed', CAPTURE_FAILED: 'capture_failed',
        CANCELLATION: 'released', REFUND: ok ? 'refunded' : 'refund_failed', REFUND_FAILED: 'refund_failed', NOTIFICATION_OF_CHARGEBACK: 'dispute', CHARGEBACK: 'chargeback' };
      out.push({ id: `${n.pspReference}:${n.eventCode}`, kind: map[n.eventCode] ?? 'other', gatewayRef: n.originalReference || n.pspReference, cents: n.amount?.value, raw: n });
    }
    return out;
  }
}

export class PaystackGateway implements PaymentGateway {
  name = 'paystack' as const;
  caps: Capabilities = { preauth: false, partialCapture: false, incremental: false, reversal: false, threeDS: true, asyncCapture: false };
  constructor(private cfg: Config) {
    if (!cfg.PAYSTACK_SECRET_KEY) throw new Error('PAYSTACK_SECRET_KEY is required');
  }
  private async post(path: string, body: unknown) {
    const res = await fetch(`https://api.paystack.co${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${this.cfg.PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return (await res.json()) as any;
  }
  async charge(r: ChargeRequest): Promise<ChargeResult> {
    const j = await this.post('/transaction/charge_authorization', {
      authorization_code: r.token, email: r.email ?? 'rider@fuo.invalid', amount: r.amountCents, currency: 'ZAR', reference: r.reference });
    const ok = j?.status === true && j?.data?.status === 'success';
    return { status: ok ? 'succeeded' : 'failed', gatewayRef: j?.data?.reference ?? r.reference, feeCents: Number(j?.data?.fees ?? 0), failureReason: ok ? undefined : j?.message };
  }
  async refund(ref: string, amountCents: number) {
    const j = await this.post('/refund', { transaction: ref, amount: amountCents });
    return { status: j?.status ? ('succeeded' as const) : ('failed' as const), refundRef: String(j?.data?.id ?? '') };
  }
  private no = 'Paystack cannot place card holds';
  async authorise(r: HoldRequest): Promise<HoldResult> { return { status: 'failed', gatewayRef: r.reference, failureReason: this.no }; }
  async confirmAction(ref: string): Promise<HoldResult> { return { status: 'failed', gatewayRef: ref, failureReason: this.no }; }
  async capture(): Promise<CaptureResult> { return { status: 'failed', feeCents: 0, failureReason: this.no }; }
  async release() { return { status: 'failed' as const, failureReason: this.no }; }
  async increment(ref: string): Promise<HoldResult> { return { status: 'failed', gatewayRef: ref, failureReason: this.no }; }
  /** x-paystack-signature: hex HMAC-SHA512 of the raw body with the secret key. */
  verifyWebhook(raw: string, h: Record<string, string | undefined>) {
    const sig = createHmac('sha512', this.cfg.PAYSTACK_SECRET_KEY!).update(raw).digest('hex');
    if (!safeEq(sig, h['x-paystack-signature'] ?? '')) return null;
    const b = JSON.parse(raw), d = b.data ?? {};
    const kind: GatewayEvent['kind'] = b.event === 'charge.success' ? 'captured' : b.event === 'refund.processed' ? 'refunded' : b.event === 'refund.failed' ? 'refund_failed' : b.event?.startsWith('charge.dispute') ? 'dispute' : 'other';
    return [{ id: `${b.event}:${d.id ?? d.reference}`, kind, gatewayRef: String(d.reference ?? d.transaction_reference ?? ''), cents: d.amount, raw: b }];
  }
}

export function createGateway(cfg: Config): PaymentGateway {
  if (cfg.PAYMENT_PROVIDER === 'peach') return new PeachGateway(cfg);
  if (cfg.PAYMENT_PROVIDER === 'adyen') return new AdyenGateway(cfg);
  if (cfg.PAYMENT_PROVIDER === 'paystack') return new PaystackGateway(cfg);
  return new MockGateway(cfg.MOCK_WEBHOOK_SECRET);
}
