/**
 * Saved payment methods. FUO stores only the gateway's TOKEN plus brand, last 4 digits and expiry -
 * never the card number, CVV, PIN or any banking password. The app collects card details in the gateway's own
 * SDK / hosted fields and sends FUO the resulting token.
 */
import type { Ctx, AuthUser } from '../../context.js';
import { one, many, tx } from '../../db/pool.js';
import { badRequest, conflict, notFound, tooMany } from '../../lib/errors.js';
import { getSetting } from '../../lib/settings.js';
import { audit } from '../../lib/audit.js';
import { walletBalance } from './service.js';

const NEW_CARDS_PER_DAY = 5;
const FLAG_AT = 3;

/** Anything that looks like a raw card number (or a CVV-sized field) is refused outright, never stored or logged. */
const luhn = (d: string) => {
  let sum = 0;
  for (let i = 0; i < d.length; i++) { let n = +d[d.length - 1 - i]; if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; }
  return sum % 10 === 0;
};
/** Anything that could be a card number: all digits (12 to 19), or a 13 to 19 digit run inside the token that passes
 *  the card checksum. Gateway tokens with other long numbers (ids, timestamps) are not refused. */
export function looksLikeCardData(token: string) {
  const t = token.replace(/[\s-]/g, '');
  if (/^\d{12,19}$/.test(t)) return true;
  return (t.match(/\d{13,}/g) ?? []).some((run) => run.length <= 19 && luhn(run));
}

export async function listMethods(ctx: Ctx, user: AuthUser) {
  const methods = await many(ctx.db, `SELECT id, kind, brand, last4, exp_month, exp_year, funding, is_default, sandbox,
      (make_date(exp_year, exp_month, 1) + interval '1 month' <= $2::date) AS expired
    FROM payment_methods WHERE user_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC, created_at`, [user.id, ctx.now()]);
  return {
    methods,
    walletCents: await walletBalance(ctx.db, user.id),
    cashAvailable: !!(await getSetting(ctx.db, 'cash_enabled', false)),
    mode: ctx.cfg.PAYMENT_MODE,
  };
}

export async function addMethod(ctx: Ctx, user: AuthUser, b: { token: string; kind: 'card' | 'apple_pay' | 'google_pay'; brand: string; last4: string; expMonth: number; expYear: number; funding?: 'credit' | 'debit' | 'prepaid' | 'unknown'; makeDefault: boolean }) {
  if (looksLikeCardData(b.token)) throw badRequest('raw_card_refused', 'Card details must be entered in the secure payment form, not sent to FUO.');
  const now = ctx.now();
  if (new Date(b.expYear, b.expMonth, 1) <= now) throw badRequest('card_expired', 'This card has expired.');
  const recent = Number((await one(ctx.db, `SELECT count(*)::int AS n FROM payment_methods WHERE user_id = $1 AND created_at > $2::timestamptz - interval '24 hours'`, [user.id, now]))!.n);
  if (recent >= NEW_CARDS_PER_DAY) throw tooMany('You have added several cards today. Try again tomorrow or contact FUO support.');
  if (await one(ctx.db, `SELECT 1 FROM payment_flags WHERE user_id = $1 AND status = 'blocked'`, [user.id])) throw badRequest('payments_paused', 'Payments on this account are paused. Contact FUO support.');
  if (await one(ctx.db, `SELECT 1 FROM payment_methods WHERE user_id = $1 AND token = $2 AND deleted_at IS NULL`, [user.id, b.token])) throw conflict('already_saved', 'This card is already saved.');
  return tx(ctx.db, async (c) => {
    if (b.makeDefault) await c.query('UPDATE payment_methods SET is_default = false WHERE user_id = $1', [user.id]);
    const pm = await one(c, `INSERT INTO payment_methods (user_id, kind, gateway, token, brand, last4, exp_month, exp_year, is_default, funding, sandbox)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, kind, brand, last4, exp_month, exp_year, funding, is_default, sandbox`,
      [user.id, b.kind, ctx.gateway.name, b.token, b.brand, b.last4, b.expMonth, b.expYear, b.makeDefault, b.funding ?? 'unknown', ctx.cfg.PAYMENT_MODE !== 'live']);
    if (recent + 1 >= FLAG_AT && !(await one(c, `SELECT 1 FROM payment_flags WHERE user_id = $1 AND kind = 'many_new_cards' AND created_at > $2::timestamptz - interval '24 hours'`, [user.id, now]))) {
      await c.query(`INSERT INTO payment_flags (user_id, kind, detail) VALUES ($1,'many_new_cards',$2)`, [user.id, { cardsIn24h: recent + 1 }]);
    }
    await audit(c, user, 'payment_method.added', 'payment_method', pm!.id, { kind: b.kind, brand: b.brand, last4: b.last4 });
    return pm;
  });
}

export async function setDefault(ctx: Ctx, user: AuthUser, id: string) {
  return tx(ctx.db, async (c) => {
    const pm = await one(c, 'SELECT id FROM payment_methods WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [id, user.id]);
    if (!pm) throw notFound('Payment method');
    await c.query('UPDATE payment_methods SET is_default = (id = $2) WHERE user_id = $1', [user.id, id]);
    return { id, isDefault: true };
  });
}

export async function removeMethod(ctx: Ctx, user: AuthUser, id: string) {
  const open = await one(ctx.db, `SELECT 1 FROM payment_holds WHERE payment_method_id = $1 AND status IN ('awaiting_authorisation','requires_action','authorised','capture_pending')`, [id]);
  if (open) throw conflict('method_in_use', 'This card has a payment in progress for a trip. You can remove it once the trip is paid.');
  if (await one(ctx.db, `SELECT 1 FROM payment_balances WHERE user_id = $1 AND status = 'open'`, [user.id])
      && Number((await one(ctx.db, `SELECT count(*)::int AS n FROM payment_methods WHERE user_id = $1 AND deleted_at IS NULL`, [user.id]))!.n) <= 1) {
    throw conflict('balance_open', 'Settle your outstanding balance before removing your only card.');
  }
  const r = await ctx.db.query('UPDATE payment_methods SET deleted_at = now(), is_default = false WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [id, user.id]);
  if (!r.rowCount) throw notFound('Payment method');
  await audit(ctx.db, user, 'payment_method.removed', 'payment_method', id, {});
}
