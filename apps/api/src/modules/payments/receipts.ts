/**
 * Digital receipts. One numbered document for every captured trip payment, extra payment, cancellation fee and refund.
 * Riders can view them (JSON), download them (PDF) and email them from their trip history.
 * VAT is shown only when an admin marks FUO as VAT-registered (platform setting vat_registered).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { receipt } from './service.js';
import PDFDocument from 'pdfkit';
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, Q } from '../../db/pool.js';
import { badRequest, forbidden, notFound, tooMany } from '../../lib/errors.js';
import { rands } from '../../lib/money.js';
import { getSetting } from '../../lib/settings.js';
import { audit } from '../../lib/audit.js';
import { drawLogo } from '../../lib/brand.js';

const KIND_TITLE: Record<string, string> = { trip: 'Trip receipt', additional_payment: 'Payment confirmation', refund: 'Refund confirmation', cancellation_fee: 'Cancellation fee receipt' };
const STATUS_TEXT: Record<string, string> = { succeeded: 'Paid', partially_paid: 'Part paid', refund_pending: 'Refund pending', refunded: 'Fully refunded', partially_refunded: 'Partially refunded', disputed: 'Disputed', chargeback: 'Chargeback', pending: 'Pending', failed: 'Failed' };

function mask(pm: any, gateway: string) {
  if (!pm) return gateway === 'wallet' ? 'FUO Wallet' : gateway === 'corporate' ? 'Company account' : 'Card';
  const w = pm.kind === 'apple_pay' ? 'Apple Pay · ' : pm.kind === 'google_pay' ? 'Google Pay · ' : '';
  return `${w}${pm.brand ?? 'Card'} •••• ${pm.last4 ?? '····'}`;
}

/**
 * Create the receipt (once per kind + payment). Must run inside the capture/refund transaction.
 * A trip paid with Founding Riders reward credit alone has no payment: its trip receipt uses the trip's own id as refId.
 */
export async function issueReceipt(c: Q, tripId: string, kind: 'trip' | 'additional_payment' | 'refund' | 'cancellation_fee', refId: string) {
  const ex = await one(c, 'SELECT id, number FROM receipts WHERE kind = $1 AND ref_id = $2', [kind, refId]);
  if (ex) return ex;
  const t = await one(c, `SELECT t.*, r.full_name AS rider_name, d.full_name AS driver_name, v.plate, v.make_model, v.colour, rc.name AS class_name
    FROM trips t JOIN users r ON r.id = t.rider_id LEFT JOIN users d ON d.id = t.driver_id LEFT JOIN vehicles v ON v.id = t.vehicle_id
    LEFT JOIN ride_classes rc ON rc.key = t.ride_class WHERE t.id = $1`, [tripId]);
  const company = await getSetting<any>(c, 'company_details', { name: 'FUO (Pty) Ltd' });
  const vatOn = String(await getSetting(c, 'vat_registered', false)) === 'true';
  const vatBps = Number(await getSetting(c, 'vat_bps', 1500));
  let amount = 0, payRef = '', status = 'succeeded', method = '', userId = t.rider_id, refundOf: string | null = null;
  if (kind === 'refund') {
    const rf = await one(c, `SELECT rf.*, p.gateway, p.payment_method_id, p.user_id FROM refunds rf JOIN payment_intents p ON p.id = rf.payment_intent_id WHERE rf.id = $1`, [refId]);
    amount = Number(rf.amount_cents); payRef = rf.gateway_ref ?? rf.id; status = rf.status === 'succeeded' ? 'refunded' : 'refund_pending'; userId = rf.user_id; refundOf = rf.payment_intent_id;
    method = mask(rf.payment_method_id ? await one(c, 'SELECT * FROM payment_methods WHERE id = $1', [rf.payment_method_id]) : null, rf.gateway);
  } else if (kind === 'trip' && refId === tripId) {
    // Paid with reward credit alone: an internal FUO entry, no card or bank payment.
    amount = 0; payRef = `reward:${t.ref}`; status = t.payment_status === 'payment_successful' ? 'succeeded' : 'partially_paid'; method = 'FUO reward credit';
  } else {
    const pi = await one(c, 'SELECT * FROM payment_intents WHERE id = $1', [refId]);
    amount = Number(pi.amount_cents); payRef = pi.gateway_ref ?? pi.id; status = pi.status; userId = pi.user_id;
    method = mask(pi.payment_method_id ? await one(c, 'SELECT * FROM payment_methods WHERE id = $1', [pi.payment_method_id]) : null, pi.gateway);
  }
  const durationMin = t.started_at && t.completed_at ? Math.round((new Date(t.completed_at).getTime() - new Date(t.started_at).getTime()) / 60000) : null;
  const items = kind === 'trip' ? [
    { label: 'Trip fare (base, distance, stops and approved destination changes)', cents: Number(t.fare_cents) },
    ...(Number(t.duration_cents) ? [{ label: 'Extra trip time', cents: Number(t.duration_cents) }] : []),
    ...(Number(t.waiting_fee_cents) ? [{ label: 'Waiting time', cents: Number(t.waiting_fee_cents) }] : []),
    ...(Number(t.toll_cents) ? [{ label: 'Toll fees', cents: Number(t.toll_cents) }] : []),
    ...(Number(t.discount_cents) ? [{ label: `Discount${t.promo_code ? ` (${t.promo_code})` : ''}`, cents: -Number(t.discount_cents) }] : []),
  ] : [{ label: kind === 'refund' ? 'Refund' : kind === 'cancellation_fee' ? 'Cancellation fee' : 'Additional payment for this trip', cents: kind === 'refund' ? -amount : amount }];
  const finalCents = kind === 'trip' ? Number(t.final_cents ?? amount) : amount;
  const commission = Math.round((Number(t.fare_cents) * Number(t.platform_fee_bps)) / 10000);
  const vatCents = vatOn && kind === 'trip' ? Math.round((commission * vatBps) / (10000 + vatBps)) : 0;
  // Founding Riders reward credit that paid part of the fare (FUO pays it; the driver is paid on the full fare).
  const rewardCents = kind === 'trip' ? Number(t.reward_cents ?? 0) : 0;
  const split = kind === 'trip' && !!(await one(c, 'SELECT 1 FROM fare_splits WHERE trip_id = $1 LIMIT 1', [tripId]));
  const othersPaid = split ? Math.max(0, finalCents - amount - rewardCents) : 0;
  const year = new Date().getFullYear();
  const number = `FUO-R-${year}-${String((await one(c, `SELECT nextval('receipt_seq') AS n`))!.n).padStart(6, '0')}`;
  const data = {
    title: KIND_TITLE[kind], number, company: { name: company.name, registration: company.registration, vat: company.vat, address: company.address },
    tripRef: t.ref, customer: t.rider_name, driver: t.driver_name, vehicle: t.plate ? { registration: t.plate, description: `${t.colour ?? ''} ${t.make_model ?? ''}`.trim() } : null,
    category: t.class_name ?? t.ride_class, pickup: t.pickup_address, destination: t.dropoff_address,
    tripDate: (t.completed_at ?? t.cancelled_at ?? t.requested_at), distanceKm: t.distance_m != null ? +(Number(t.distance_m) / 1000).toFixed(1) : null, durationMin,
    items, discountCents: kind === 'trip' ? Number(t.discount_cents ?? 0) : 0, promoCode: kind === 'trip' ? t.promo_code ?? null : null,
    taxes: vatOn ? { label: `VAT ${vatBps / 100}% on FUO's service fee (included)`, cents: vatCents } : { label: 'VAT: not charged (FUO is not VAT-registered)', cents: 0 },
    ...(othersPaid ? { sharedWithOthersCents: othersPaid } : {}),
    ...(rewardCents ? { rewardCreditCents: rewardCents, rewardNote: 'Paid by FUO from your Founding Riders reward credit. Promotional credit cannot be withdrawn, transferred or exchanged for cash.' } : {}),
    totalCents: finalCents, amountPaidCents: amount, paymentMethod: method, paymentReference: payRef, paymentStatus: STATUS_TEXT[status] ?? status,
    ...(refundOf ? { refundOf, note: 'Your bank may take 3 to 10 working days to show the refund.' } : {}),
    ...(kind === 'trip' ? { breakdown: receipt(t, { method }).breakdown } : {}),
    support: { inApp: 'Help > Trips > this trip', email: company.supportEmail ?? 'help@fuo.co.za', phone: company.supportPhone },
    issuedAt: new Date().toISOString(),
  };
  const r = await one(c, `INSERT INTO receipts (number, trip_id, user_id, kind, ref_id, data) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, number`, [number, tripId, userId, kind, refId, data]);
  // Older screens read the trip receipt from invoices: keep it filled.
  if (kind === 'trip') await c.query('INSERT INTO invoices (trip_id, rider_id, data) VALUES ($1,$2,$3) ON CONFLICT (trip_id) DO UPDATE SET data = EXCLUDED.data', [tripId, t.rider_id, data]);
  return r;
}

async function mine(ctx: Ctx, user: AuthUser, number: string) {
  const r = await one(ctx.db, `SELECT r.* FROM receipts r JOIN trips t ON t.id = r.trip_id WHERE r.number = $1 AND (r.user_id = $2 OR t.rider_id = $2 OR $3)`,
    [number, user.id, user.roles.includes('admin') || user.roles.includes('support')]);
  if (!r) throw notFound('Receipt');
  return r;
}

export const tripReceipts = (ctx: Ctx, user: AuthUser, tripId: string) =>
  many(ctx.db, `SELECT r.number, r.kind, r.data, r.created_at, r.emailed_at FROM receipts r JOIN trips t ON t.id = r.trip_id
    WHERE r.trip_id = $1 AND (r.user_id = $2 OR t.rider_id = $2 OR $3) ORDER BY r.created_at`, [tripId, user.id, user.roles.includes('admin') || user.roles.includes('support')]);

export const getReceipt = async (ctx: Ctx, user: AuthUser, number: string) => (await mine(ctx, user, number)).data;

const money = (c: number) => (c < 0 ? `−${rands(-c)}` : rands(c));

/** A 5-minute signed link to the PDF, so the app can open it in the phone's browser without sending its login token. */
export async function receiptLink(ctx: Ctx, user: AuthUser, number: string) {
  await mine(ctx, user, number);
  const exp = Math.floor(ctx.now().getTime() / 1000) + 300;
  const sig = createHmac('sha256', ctx.cfg.JWT_SECRET).update(`receipt:${number}:${exp}`).digest('hex');
  return { url: `${ctx.cfg.PUBLIC_URL}/v1/receipts/${number}/file?exp=${exp}&sig=${sig}`, expiresInS: 300 };
}

export async function receiptPdfBySignature(ctx: Ctx, number: string, exp: number, sig: string) {
  const want = createHmac('sha256', ctx.cfg.JWT_SECRET).update(`receipt:${number}:${exp}`).digest('hex');
  if (exp < Math.floor(ctx.now().getTime() / 1000) || sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) throw forbidden('This link has expired. Open the receipt again in the app.');
  const r = await one(ctx.db, 'SELECT * FROM receipts WHERE number = $1', [number]);
  if (!r) throw notFound('Receipt');
  return renderPdf(r.data, ctx.cfg.TIMEZONE);
}

export async function receiptPdf(ctx: Ctx, user: AuthUser, number: string): Promise<Buffer> {
  return renderPdf((await mine(ctx, user, number)).data, ctx.cfg.TIMEZONE);
}

async function renderPdf(d: any, tz: string): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `${d.title} ${d.number}`, Author: d.company.name } });
  const chunks: Buffer[] = [];
  doc.on('data', (b) => chunks.push(b));
  const done = new Promise<Buffer>((res) => doc.on('end', () => res(Buffer.concat(chunks))));
  const ink = '#1c1a16', mut = '#78725A';
  drawLogo(doc, 48, 52, 22);
  doc.font('Helvetica').fontSize(9).fillColor(mut).text('RIDE SAFE. DRIVE FAIR.', 48, 84, { characterSpacing: 1.5 });
  doc.fontSize(9).fillColor(ink).text([d.company.name, d.company.address, d.company.registration ? `Reg. ${d.company.registration}` : '', d.company.vat ? `VAT ${d.company.vat}` : ''].filter(Boolean).join('\n'), 330, 50, { width: 217, align: 'right' });
  doc.moveDown(3).font('Helvetica-Bold').fontSize(16).fillColor(ink).text(d.title, 48, 130);
  const row = (k: string, v: string) => { const y = doc.y; doc.font('Helvetica').fontSize(10).fillColor(mut).text(k, 48, y, { width: 150 }); doc.fillColor(ink).text(v ?? '—', 200, y, { width: 347 }); doc.moveDown(0.35); };
  doc.moveDown(0.6);
  row('Receipt number', d.number); row('Trip reference', d.tripRef); row('Customer', d.customer); row('Driver', d.driver ?? '—');
  row('Vehicle', d.vehicle ? `${d.vehicle.registration} · ${d.vehicle.description}` : '—'); row('Category', d.category);
  row('Pickup', d.pickup); row('Destination', d.destination); row('Date and time', new Date(d.tripDate).toLocaleString('en-ZA', { timeZone: tz }));
  row('Distance', d.distanceKm != null ? `${d.distanceKm} km` : '—'); row('Duration', d.durationMin != null ? `${d.durationMin} min` : '—');
  doc.moveDown(0.8).moveTo(48, doc.y).lineTo(547, doc.y).strokeColor('#d8d3c4').stroke().moveDown(0.6);
  for (const it of d.items) { const y = doc.y; doc.font('Helvetica').fontSize(10).fillColor(ink).text(it.label, 48, y, { width: 380 }); doc.text(money(it.cents), 430, y, { width: 117, align: 'right' }); doc.moveDown(0.35); }
  { const y = doc.y; doc.fillColor(mut).text(d.taxes.label, 48, y, { width: 380 }); doc.text(d.taxes.cents ? rands(d.taxes.cents) : '—', 430, y, { width: 117, align: 'right' }); doc.moveDown(0.6); }
  if (d.sharedWithOthersCents) { const y = doc.y; doc.fillColor(mut).text('Paid by the people you split with', 48, y); doc.text(money(-d.sharedWithOthersCents), 430, y, { width: 117, align: 'right' }); doc.moveDown(0.4); }
  if (d.rewardCreditCents) { const y = doc.y; doc.fillColor(mut).text('Paid with FUO reward credit', 48, y); doc.text(money(-d.rewardCreditCents), 430, y, { width: 117, align: 'right' }); doc.moveDown(0.4); }
  doc.moveTo(48, doc.y).lineTo(547, doc.y).strokeColor('#d8d3c4').stroke().moveDown(0.5);
  { const y = doc.y; doc.font('Helvetica-Bold').fontSize(13).fillColor(ink).text(d.title === 'Refund confirmation' ? 'Amount refunded' : 'Amount paid', 48, y); doc.text(rands(d.amountPaidCents), 400, y, { width: 147, align: 'right' }); doc.moveDown(1); }
  row('Payment method', d.paymentMethod); row('Payment reference', d.paymentReference); row('Payment status', d.paymentStatus);
  if (d.note) row('Note', d.note);
  doc.moveDown(1).font('Helvetica').fontSize(9).fillColor(mut).text(`Questions about this trip? In the app: ${d.support.inApp}. Email ${d.support.email}${d.support.phone && !String(d.support.phone).startsWith('[') ? ` · ${d.support.phone}` : ''}.`, 48, doc.y, { width: 499 });
  doc.end();
  return done;
}

function receiptHtml(d: any, publicUrl: string) {
  const e = (s: unknown) => String(s ?? '—').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
  const tr = (k: string, v: unknown) => `<tr><td style="color:#78725A;padding:3px 12px 3px 0">${e(k)}</td><td style="padding:3px 0">${e(v)}</td></tr>`;
  return `<div style="font-family:Helvetica,Arial,sans-serif;color:#1c1a16;max-width:560px">
<img src="${e(publicUrl)}/brand/fuo-logo.png" width="86" height="24" alt="FUO." style="display:block;border:0;color:#78725A;font:700 22px Helvetica,Arial,sans-serif"><h2 style="font-weight:600">${e(d.title)}</h2>
<table>${tr('Receipt number', d.number)}${tr('Trip reference', d.tripRef)}${tr('Driver', d.driver)}${tr('Vehicle', d.vehicle?.registration)}${tr('From', d.pickup)}${tr('To', d.destination)}
${d.items.map((i: any) => tr(i.label, money(i.cents))).join('')}${tr(d.taxes.label, d.taxes.cents ? rands(d.taxes.cents) : '—')}${d.rewardCreditCents ? tr('Paid with FUO reward credit', money(-d.rewardCreditCents)) : ''}${tr('Amount paid', rands(d.amountPaidCents))}${tr('Paid with', d.paymentMethod)}${tr('Status', d.paymentStatus)}</table>
<p style="color:#78725A;font-size:12px">The PDF receipt is in the FUO app under Trips. Help: ${e(d.support.email)}</p></div>`;
}

/** Email a receipt to the rider's verified email address (never to an address typed in the request). */
export async function emailReceipt(ctx: Ctx, user: AuthUser, number: string) {
  const r = await mine(ctx, user, number);
  const u = await one(ctx.db, 'SELECT email FROM users WHERE id = $1', [user.id]);
  if (!u?.email) throw badRequest('no_email', 'Add an email address to your profile first');
  const n = Number((await one(ctx.db, `SELECT count(*) n FROM email_outbox WHERE user_id = $1 AND created_at > now() - interval '1 hour'`, [user.id]))!.n);
  if (n >= 10) throw tooMany('You can email up to 10 receipts an hour');
  const row = await one(ctx.db, `INSERT INTO email_outbox (user_id, to_email, subject, html) VALUES ($1,$2,$3,$4) RETURNING id`,
    [user.id, u.email, `${r.data.title} ${r.data.number}`, receiptHtml(r.data, ctx.cfg.PUBLIC_URL)]);
  await ctx.db.query('UPDATE receipts SET emailed_at = now() WHERE id = $1', [r.id]);
  await audit(ctx.db, user, 'receipt.emailed', 'receipt', r.id, {});
  return { queued: true, to: u.email.replace(/^(.).*(@.*)$/, '$1•••$2'), outboxId: row!.id };
}

/** Email worker: postmark sends; 'outbox' leaves mail queued (development: read it in email_outbox). */
export async function sendEmails(ctx: Ctx) {
  if (ctx.cfg.EMAIL_PROVIDER !== 'postmark' || !ctx.cfg.POSTMARK_TOKEN) return 0;
  const rows = await many(ctx.db, `SELECT * FROM email_outbox WHERE status = 'queued' ORDER BY created_at LIMIT 20`);
  for (const m of rows) {
    try {
      const res = await fetch('https://api.postmarkapp.com/email', { method: 'POST', headers: { 'X-Postmark-Server-Token': ctx.cfg.POSTMARK_TOKEN, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ From: ctx.cfg.EMAIL_FROM, To: m.to_email, Subject: m.subject, HtmlBody: m.html, MessageStream: 'outbound' }) });
      const j: any = await res.json();
      await ctx.db.query(`UPDATE email_outbox SET status = $2, provider_ref = $3, error = $4, sent_at = CASE WHEN $2 = 'sent' THEN now() END WHERE id = $1`,
        [m.id, res.ok ? 'sent' : 'failed', j?.MessageID ?? null, res.ok ? null : j?.Message ?? `HTTP ${res.status}`]);
    } catch (e) { await ctx.db.query(`UPDATE email_outbox SET status = 'failed', error = $2 WHERE id = $1`, [m.id, (e as Error).message]); }
  }
  return rows.length;
}
