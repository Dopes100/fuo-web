/**
 * Payment gateway adapters. Card numbers never reach FUO servers: the mobile app collects
 * the card in the gateway's own hosted form / SDK and FUO stores only the returned token.
 *
 *  mock     - works offline; token 'tok_fail' declines. Used for development and tests.
 *  peach    - Peach Payments (South Africa). Needs PEACH_ENTITY_ID + PEACH_ACCESS_TOKEN.
 *  paystack - Paystack (South Africa). Needs PAYSTACK_SECRET_KEY.
 * STATUS: mock is tested. Peach and Paystack follow their public APIs but have NOT been
 * run against a live merchant account (FUO has none yet). Test them in sandbox first.
 */
import type { Config } from '../config.js';

export interface ChargeRequest { amountCents: number; token: string; reference: string; idempotencyKey: string; email?: string }
export interface ChargeResult { status: 'succeeded' | 'failed'; gatewayRef: string; feeCents: number; failureReason?: string }
export interface PaymentGateway {
  name: 'mock' | 'peach' | 'paystack';
  charge(r: ChargeRequest): Promise<ChargeResult>;
  refund(gatewayRef: string, amountCents: number): Promise<{ status: 'succeeded' | 'failed'; refundRef: string }>;
}

export class MockGateway implements PaymentGateway {
  name = 'mock' as const;
  /** Indicative card fee for testing the "FUO pays the card fee" rule: 2.9% + R1. */
  static fee = (c: number) => Math.round(c * 0.029) + 100;
  async charge(r: ChargeRequest): Promise<ChargeResult> {
    if (r.token === 'tok_fail') return { status: 'failed', gatewayRef: `mock_${r.idempotencyKey}`, feeCents: 0, failureReason: 'card_declined' };
    return { status: 'succeeded', gatewayRef: `mock_${r.idempotencyKey}`, feeCents: MockGateway.fee(r.amountCents) };
  }
  async refund(ref: string) { return { status: 'succeeded' as const, refundRef: `${ref}_refund` }; }
}

const zar = (c: number) => (c / 100).toFixed(2);

export class PeachGateway implements PaymentGateway {
  name = 'peach' as const;
  constructor(private cfg: Config) {
    if (!cfg.PEACH_ENTITY_ID || !cfg.PEACH_ACCESS_TOKEN) throw new Error('PEACH_ENTITY_ID and PEACH_ACCESS_TOKEN are required');
  }
  private async post(path: string, form: Record<string, string>) {
    const res = await fetch(`${this.cfg.PEACH_BASE_URL}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.cfg.PEACH_ACCESS_TOKEN}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ entityId: this.cfg.PEACH_ENTITY_ID!, ...form }),
    });
    return (await res.json()) as any;
  }
  async charge(r: ChargeRequest): Promise<ChargeResult> {
    // Merchant-initiated debit against a stored registration (token).
    const j = await this.post(`/v1/registrations/${encodeURIComponent(r.token)}/payments`, {
      amount: zar(r.amountCents), currency: 'ZAR', paymentType: 'DB', merchantTransactionId: r.reference,
      'standingInstruction.mode': 'REPEATED', 'standingInstruction.source': 'MIT', 'standingInstruction.type': 'UNSCHEDULED',
    });
    const ok = /^(000\.000\.|000\.100\.1|000\.[36])/.test(j?.result?.code ?? '');
    // Fees arrive in Peach settlement reports; reconcile them with a gateway_fee journal.
    return { status: ok ? 'succeeded' : 'failed', gatewayRef: j?.id ?? '', feeCents: 0, failureReason: ok ? undefined : j?.result?.description };
  }
  async refund(ref: string, amountCents: number) {
    const j = await this.post(`/v1/payments/${encodeURIComponent(ref)}`, { amount: zar(amountCents), currency: 'ZAR', paymentType: 'RF' });
    const ok = /^(000\.000\.|000\.100\.1|000\.[36])/.test(j?.result?.code ?? '');
    return { status: ok ? ('succeeded' as const) : ('failed' as const), refundRef: j?.id ?? '' };
  }
}

export class PaystackGateway implements PaymentGateway {
  name = 'paystack' as const;
  constructor(private cfg: Config) {
    if (!cfg.PAYSTACK_SECRET_KEY) throw new Error('PAYSTACK_SECRET_KEY is required');
  }
  private async post(path: string, body: unknown) {
    const res = await fetch(`https://api.paystack.co${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.cfg.PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (await res.json()) as any;
  }
  async charge(r: ChargeRequest): Promise<ChargeResult> {
    const j = await this.post('/transaction/charge_authorization', {
      authorization_code: r.token, email: r.email ?? 'rider@fuo.invalid', amount: r.amountCents, currency: 'ZAR', reference: r.reference,
    });
    const ok = j?.status === true && j?.data?.status === 'success';
    return { status: ok ? 'succeeded' : 'failed', gatewayRef: j?.data?.reference ?? r.reference, feeCents: Number(j?.data?.fees ?? 0), failureReason: ok ? undefined : j?.message };
  }
  async refund(ref: string, amountCents: number) {
    const j = await this.post('/refund', { transaction: ref, amount: amountCents });
    return { status: j?.status ? ('succeeded' as const) : ('failed' as const), refundRef: String(j?.data?.id ?? '') };
  }
}

export function createGateway(cfg: Config): PaymentGateway {
  if (cfg.PAYMENT_PROVIDER === 'peach') return new PeachGateway(cfg);
  if (cfg.PAYMENT_PROVIDER === 'paystack') return new PaystackGateway(cfg);
  return new MockGateway();
}
