/**
 * Payment pieces shared by the booking, trip, account and driver screens:
 *  - HoldConfirmBar:  after "Let's go", the hold wording with a 10-second countdown, Confirm and Cancel
 *  - BankCheckCard:   3-D Secure - open the bank's page, then FUO asks the gateway how it ended
 *  - TripMoneyCard:   payment status for the trip and every receipt (view items, open PDF, email)
 *  - CardList:        saved cards: make default, remove
 *  - EarningsStages:  driver earnings from pending to paid, with adjustments
 * All amounts and statuses come from the server; the app never decides that money was received.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Linking, View } from 'react-native';
import { api } from './api';
import { useTheme } from './theme';
import { T, Button, Card, Row, Alert, Chip, errMsg } from './ui';
import { R } from './money';

const STATUS_TEXT: Record<string, string> = {
  awaiting_authorisation: 'Waiting for your bank', authorised: 'Hold placed on your card', authorisation_failed: 'Payment not authorised',
  trip_in_progress: 'Trip in progress', capture_pending: 'Taking payment…', payment_successful: 'Paid', payment_failed: 'Payment unsuccessful',
  authorisation_released: 'Hold released', refund_pending: 'Refund on its way', partially_refunded: 'Partly refunded', fully_refunded: 'Refunded',
  disputed: 'Under review with your bank', chargeback: 'Reversed by your bank',
};
export const paymentStatusText = (s?: string | null) => (s ? STATUS_TEXT[s] ?? s : '');

/** After "Let's go": the hold wording with a 10-second countdown. Confirm (or letting it run out) books the ride and
 *  the hold is placed; Cancel books nothing and places no hold. */
export function HoldConfirmBar({ notice, onConfirm, onCancel, seconds = 10 }: { notice: string; onConfirm: () => void; onCancel: () => void; seconds?: number }) {
  const { c } = useTheme();
  const [left, setLeft] = useState(seconds);
  const [bar] = useState(() => new Animated.Value(1));
  const [rise] = useState(() => new Animated.Value(0));
  const done = useRef(false);
  const finish = useCallback((ok: boolean) => { if (done.current) return; done.current = true; if (ok) onConfirm(); else onCancel(); }, [onConfirm, onCancel]);
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(`${notice} Confirm within ${seconds} seconds.`);
    Animated.timing(rise, { toValue: 1, duration: 260, useNativeDriver: true }).start();
    Animated.timing(bar, { toValue: 0, duration: seconds * 1000, easing: Easing.linear, useNativeDriver: false }).start();
    const end = Date.now() + seconds * 1000;
    const t = setInterval(() => {
      const n = Math.max(0, Math.ceil((end - Date.now()) / 1000));
      setLeft(n);
      if (n <= 0) { clearInterval(t); finish(true); }
    }, 200);
    return () => { clearInterval(t); bar.stopAnimation(); };
  }, [notice, seconds, bar, rise, finish]);
  return (
    <Animated.View accessibilityRole="alert" style={{ gap: 8, opacity: rise, transform: [{ translateY: rise.interpolate({ inputRange: [0, 1], outputRange: [20, 0] }) }] }}>
      <Row style={{ justifyContent: 'space-between' }}>
        <T v="h3">Confirm payment hold</T>
        <T v="sm" color={c.mut} style={{ fontVariant: ['tabular-nums'] }}>{left}s</T>
      </Row>
      <T v="sm" color={c.mut}>{notice}</T>
      <View style={{ height: 4, borderRadius: 4, backgroundColor: c.line, overflow: 'hidden' }}>
        <Animated.View style={{ height: 4, backgroundColor: c.acc, width: bar.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }) }} />
      </View>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Button title="Cancel" kind="ghost" onPress={() => finish(false)} style={{ paddingHorizontal: 18 }} />
        <Button title="Confirm" onPress={() => finish(true)} style={{ flex: 1 }} />
      </View>
    </Animated.View>
  );
}

/** The bank asked for 3-D Secure. Open its page; when the rider is back, FUO checks with the gateway. */
export function BankCheckCard({ action, onDone }: { action: { holdId: string; url: string | null } | null | undefined; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  if (!action) return null;
  const check = async () => {
    setBusy(true); setMsg('');
    try {
      const r = await api<{ state: string }>('POST', `/v1/payments/holds/${action.holdId}/complete-action`);
      if (r.state === 'authorised') setMsg('Your payment method has been verified. We’re finding your FUO driver.');
      else if (r.state === 'requires_action') setMsg('Your bank has not confirmed yet. Finish the check in your bank’s page, then try again.');
      onDone();
    } catch (e) { setMsg(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <Card>
      <T v="h3">Confirm with your bank</T>
      <T v="sm">Your bank needs you to approve this hold (3-D Secure). No driver is asked until it is approved.</T>
      {action.url ? <Button title="Open my bank’s page" onPress={() => Linking.openURL(action.url!)} /> : null}
      <Button title="I’ve approved it" kind="ghost" onPress={check} busy={busy} />
      {msg ? <T v="sm">{msg}</T> : null}
    </Card>
  );
}

type Receipt = { number: string; kind: string; data: any; created_at: string; emailed_at: string | null };
const KIND: Record<string, string> = { trip: 'Trip receipt', additional_payment: 'Additional payment', refund: 'Refund', cancellation_fee: 'Cancellation fee' };

export function TripMoneyCard({ tripId, status }: { tripId: string; status?: string | null }) {
  const { c } = useTheme();
  const [list, setList] = useState<Receipt[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const load = useCallback(() => api<Receipt[]>('GET', `/v1/trips/${tripId}/receipts`).then(setList).catch(() => setList([])), [tripId]);
  useEffect(() => { load(); }, [load, status]);
  const pdf = async (n: string) => { try { const r = await api<{ url: string }>('POST', `/v1/receipts/${n}/link`); await Linking.openURL(r.url); } catch (e) { setMsg(errMsg(e)); } };
  const email = async (n: string) => { try { const r = await api<{ to: string }>('POST', `/v1/receipts/${n}/email`); setMsg(`Sent to ${r.to}`); load(); } catch (e) { setMsg(errMsg(e)); } };
  if (!status && !list?.length) return null;
  return (
    <Card>
      <Row style={{ justifyContent: 'space-between' }}><T v="h3">Payment</T><T v="sm" color={c.mut}>{paymentStatusText(status)}</T></Row>
      {list?.map((r) => (
        <View key={r.number} style={{ gap: 4, paddingTop: 6 }}>
          <Row style={{ justifyContent: 'space-between' }}>
            <T v="sm">{`${KIND[r.kind] ?? r.kind} · ${r.number}`}</T>
            <T v="h3">{r.kind === 'refund' ? `−${R(r.data.amountPaidCents)}` : R(r.data.amountPaidCents ?? r.data.totalCents)}</T>
          </Row>
          {open === r.number ? (
            <View style={{ gap: 2 }}>
              {r.data.items?.map((i: any, k: number) => <Row key={k} style={{ justifyContent: 'space-between' }}><T v="xs">{i.label}</T><T v="xs">{i.cents < 0 ? `−${R(-i.cents)}` : R(i.cents)}</T></Row>)}
              <T v="xs">{r.data.taxes?.label}</T>
              {r.data.sharedWithOthersCents ? <T v="xs">{`Paid by others in your split: ${R(r.data.sharedWithOthersCents)}`}</T> : null}
              <T v="xs">{`${r.data.paymentMethod} · ${r.data.paymentStatus} · ref ${r.data.paymentReference}`}</T>
              {r.data.breakdown?.note ? <T v="xs" color={c.mut}>{r.data.breakdown.note}</T> : null}
              {r.data.note ? <T v="xs" color={c.mut}>{r.data.note}</T> : null}
            </View>
          ) : null}
          <Row style={{ gap: 6, flexWrap: 'wrap' }}>
            <Chip label={open === r.number ? 'Hide' : 'View'} on={open === r.number} onPress={() => setOpen(open === r.number ? null : r.number)} />
            <Chip label="PDF" onPress={() => pdf(r.number)} />
            <Chip label={r.emailed_at ? 'Email again' : 'Email'} onPress={() => email(r.number)} />
          </Row>
        </View>
      ))}
      {msg ? <T v="xs">{msg}</T> : null}
    </Card>
  );
}

export type Method = { id: string; kind: string; brand: string | null; last4: string | null; exp_month: number | null; exp_year: number | null; is_default: boolean; expired?: boolean };

export function CardList({ methods, onChange }: { methods: Method[]; onChange: () => void }) {
  const { c } = useTheme();
  const [err, setErr] = useState('');
  const act = (p: Promise<unknown>) => p.then(() => { setErr(''); onChange(); }).catch((e) => setErr(errMsg(e)));
  const label = (m: Method) => (m.kind === 'apple_pay' ? 'Apple Pay' : m.kind === 'google_pay' ? 'Google Pay' : `${m.brand ?? 'Card'} •••• ${m.last4}`);
  return (
    <>
      {methods.map((m) => (
        <Card key={m.id}>
          <Row style={{ justifyContent: 'space-between' }}>
            <T v="h3">{label(m)}</T>
            <T v="sm" color={m.expired ? c.sos : c.mut}>{m.expired ? 'Expired' : m.is_default ? 'Default' : m.exp_month ? `${String(m.exp_month).padStart(2, '0')}/${String(m.exp_year).slice(-2)}` : ''}</T>
          </Row>
          <Row style={{ gap: 6 }}>
            {!m.is_default ? <Chip label="Make default" onPress={() => act(api('POST', `/v1/me/payment-methods/${m.id}/default`))} /> : null}
            <Chip label="Remove" onPress={() => act(api('DELETE', `/v1/me/payment-methods/${m.id}`))} />
          </Row>
        </Card>
      ))}
      {err ? <Alert tone="warn" title={err} /> : null}
    </>
  );
}

export function EarningsStages({ e }: { e: any }) {
  const { c } = useTheme();
  if (!e?.stages) return null;
  const s = e.stages;
  const rows: [string, number, string][] = [
    ['Pending', s.pendingCents, 'Trip done, rider’s payment not confirmed yet'],
    ['Confirmed', s.confirmedCents, `Paid by the rider, clearing for ${e.clearingHours} h`],
    ['Available', s.availableCents, 'Goes in the next payout'],
    ['Processing', s.processingCents, 'Sent to your bank'],
    ['Paid out', s.completedCents, 'Confirmed by the bank'],
  ];
  return (
    <View style={{ gap: 4 }}>
      {rows.map(([k, v, sub]) => (
        <Row key={k} style={{ justifyContent: 'space-between' }}>
          <View style={{ flex: 1 }}><T v="sm">{k}</T><T v="xs" color={c.mut}>{sub}</T></View>
          <T v="h3">{R(Number(v))}</T>
        </Row>
      ))}
      {e.adjustments?.length ? (
        <View style={{ gap: 2, paddingTop: 4 }}>
          <T v="sm">Adjustments</T>
          {e.adjustments.slice(0, 5).map((a: any, i: number) => (
            <Row key={i} style={{ justifyContent: 'space-between' }}><T v="xs">{a.memo ?? a.kind}</T><T v="xs">{a.cents < 0 ? `−${R(-a.cents)}` : R(a.cents)}</T></Row>
          ))}
        </View>
      ) : null}
      {e.payoutReady && (!e.payoutReady.bankOnFile || !e.payoutReady.bankVerified) ? (
        <Alert tone="warn" title={!e.payoutReady.bankOnFile ? 'Add your bank account to get paid' : 'We are verifying your bank account'}>Payouts go only to a verified account in your name.</Alert>
      ) : null}
      <T v="xs" color={c.mut}>{e.note}</T>
    </View>
  );
}
