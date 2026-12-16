/**
 * Payment pieces shared by the booking, trip, account and driver screens:
 *  - HoldConfirmBar:  after "Let's go", a ride summary with the hold and a 10-second countdown (Confirm / Go back)
 *  - BankCheckCard:   3-D Secure - open the bank's page, then FUO asks the gateway how it ended
 *  - TripMoneyCard:   payment status for the trip and every receipt (view items, open PDF, email)
 *  - CardList:        saved cards: make default, remove
 *  - EarningsStages:  driver earnings from pending to paid, with adjustments
 * All amounts and statuses come from the server; the app never decides that money was received.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Linking, Modal, Pressable, View } from 'react-native';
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

export interface RideSummary { from: string; to: string; stops: number; ride: string; pay: string; near?: { count: number; nearestMin: number | null } | null }

/** After "Let's go": a sheet that sums up the ride (route, ride and nearest drivers, card and hold) with a 10-second
 *  countdown in the Confirm button. Confirm, or the countdown ending, books the ride and sends it to the nearest
 *  verified drivers; Go back books nothing and places no hold. */
export function HoldConfirmBar({ notice, holdCents, summary, onConfirm, onCancel, seconds = 10 }: {
  notice: string; holdCents?: number; summary: RideSummary; onConfirm: () => void; onCancel: () => void; seconds?: number;
}) {
  const { c } = useTheme();
  const [left, setLeft] = useState(seconds);
  const [fill] = useState(() => new Animated.Value(0));
  const [rise] = useState(() => new Animated.Value(0));
  const done = useRef(false);
  const finish = useCallback((ok: boolean) => { if (done.current) return; done.current = true; if (ok) onConfirm(); else onCancel(); }, [onConfirm, onCancel]);
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(`Confirm your ride. ${notice} Confirming in ${seconds} seconds.`);
    Animated.timing(rise, { toValue: 1, duration: 280, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
    Animated.timing(fill, { toValue: 1, duration: seconds * 1000, easing: Easing.linear, useNativeDriver: false }).start();
    const end = Date.now() + seconds * 1000;
    const t = setInterval(() => {
      const n = Math.max(0, Math.ceil((end - Date.now()) / 1000));
      setLeft(n);
      if (n <= 0) { clearInterval(t); finish(true); }
    }, 200);
    return () => { clearInterval(t); fill.stopAnimation(); };
  }, [notice, seconds, fill, rise, finish]);
  const near = summary.near;
  const driverLine = !near ? 'Checking for drivers near you…'
    : near.count === 0 ? 'No driver free nearby right now. We will keep looking when you confirm.'
    : `Nearest verified driver about ${near.nearestMin} min away · ${near.count} nearby`;
  const line = (label: string, main: string, sub: string, last = false) => (
    <View style={{ paddingVertical: 11, borderBottomWidth: last ? 0 : 1, borderBottomColor: c.line, gap: 2 }}>
      <T v="ey" color={c.mut}>{label}</T>
      <T v="body" style={{ fontWeight: '600' }}>{main}</T>
      <T v="xs" color={c.mut}>{sub}</T>
    </View>
  );
  return (
    <Modal transparent visible animationType="none" onRequestClose={() => finish(false)} statusBarTranslucent>
      <Animated.View style={{ flex: 1, backgroundColor: '#000a', justifyContent: 'flex-end', opacity: rise }}>
        <Animated.View accessibilityViewIsModal accessibilityRole="alert"
          style={{ backgroundColor: c.pan, borderTopLeftRadius: 28, borderTopRightRadius: 28, paddingHorizontal: 20, paddingTop: 12, paddingBottom: 30,
            transform: [{ translateY: rise.interpolate({ inputRange: [0, 1], outputRange: [60, 0] }) }] }}>
          <View style={{ alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: c.line, marginBottom: 12 }} />
          <T v="h2">Confirm your ride</T>
          {line('Trip', `${summary.from} → ${summary.to}`, summary.stops ? `${summary.stops} stop${summary.stops > 1 ? 's' : ''} on the way` : 'Your driver meets you at the pickup pin')}
          {line('Ride', summary.ride, driverLine)}
          {line('Payment', summary.pay, holdCents ? `Temporary hold ${R(holdCents)} · final fare charged when the trip ends` : 'Final fare charged when the trip ends', true)}
          <T v="xs" color={c.mut} style={{ marginTop: 6, marginBottom: 14 }}>{notice} When you confirm, your request goes straight to the nearest verified drivers.</T>
          <Pressable onPress={() => finish(true)} accessibilityRole="button" accessibilityLabel={`Confirm ride, ${left} seconds`}
            style={({ pressed }) => ({ height: 54, borderRadius: 999, backgroundColor: c.ink, overflow: 'hidden', justifyContent: 'center', alignItems: 'center', opacity: pressed ? 0.9 : 1 })}>
            <Animated.View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: '#ffffff26', width: fill.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }) }} />
            <T v="body" color={c.pan} style={{ fontWeight: '600' }}>{`Confirm ride (${left}s)`}</T>
          </Pressable>
          <Button title="Go back" kind="ghost" onPress={() => finish(false)} style={{ marginTop: 8 }} />
        </Animated.View>
      </Animated.View>
    </Modal>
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
