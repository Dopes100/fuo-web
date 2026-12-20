/**
 * Payment pieces shared by the booking, trip, account and driver screens:
 *  - HoldInfoSheet:   "Learn more" about card reservations (pre-authorisation), opened from the booking screen
 *  - BankCheckCard:   3-D Secure - open the bank's page, then FUO asks the gateway how it ended
 *  - TripMoneyCard:   payment status for the trip and every receipt (view items, open PDF, email)
 *  - CardList:        saved cards: make default, remove
 *  - EarningsStages:  driver earnings from pending to paid, with adjustments
 * All amounts and statuses come from the server; the app never decides that money was received.
 */
import { useCallback, useEffect, useState } from 'react';
import { Linking, Modal, Pressable, View } from 'react-native';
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
/** Paid with reward credit alone: no card hold, so the hold wording becomes the credit's. */
const CREDIT_TEXT: Record<string, string> = { authorised: 'Reward credit set aside', authorisation_released: 'Reward credit returned', trip_in_progress: 'Trip in progress' };
export const paymentStatusText = (s?: string | null, creditOnly = false) => (s ? (creditOnly ? CREDIT_TEXT[s] : undefined) ?? STATUS_TEXT[s] ?? s : '');

/** "Learn more" under the card on the booking screen: what a card reservation (pre-authorisation) is. */
export function HoldInfoSheet({ onClose }: { onClose: () => void }) {
  const { c } = useTheme();
  const item = (title: string, body: string) => (
    <View style={{ paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: c.line, gap: 3 }}>
      <T v="body" style={{ fontWeight: '600' }}>{title}</T>
      <T v="sm" color={c.mut}>{body}</T>
    </View>
  );
  return (
    <Modal transparent visible animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <Pressable onPress={onClose} accessibilityLabel="Close" style={{ flex: 1, backgroundColor: '#0008' }} />
      <View accessibilityViewIsModal style={{ backgroundColor: c.pan, borderTopLeftRadius: 26, borderTopRightRadius: 26, paddingHorizontal: 20, paddingTop: 12, paddingBottom: 30 }}>
        <View style={{ alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: c.line, marginBottom: 12 }} />
        <T v="h3">About card reservations</T>
        {item('A temporary reservation', 'When you request a ride, your bank reserves the estimated fare on your card. It is not a charge, and FUO only finds a driver once your bank approves it.')}
        {item('You pay the final fare', 'When the trip ends, only the final fare is taken from the reservation. Any amount left over is released.')}
        {item('Cancelling', 'Cancel within the free window and the full reservation is released. If a cancellation fee applies, only that fee is taken.')}
        {item('When your bank releases it', 'Most banks show a released amount within 3 to 10 working days; some take longer. FUO releases it straight away.')}
        <Button title="Got it" onPress={onClose} style={{ marginTop: 14 }} />
      </View>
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

export function TripMoneyCard({ tripId, status, creditOnly }: { tripId: string; status?: string | null; creditOnly?: boolean }) {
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
      <Row style={{ justifyContent: 'space-between' }}><T v="h3">Payment</T><T v="sm" color={c.mut}>{paymentStatusText(status, creditOnly)}</T></Row>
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
