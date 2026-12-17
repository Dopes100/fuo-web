/**
 * One FUO Getaway holiday: the itinerary, what it costs and what is paid, the driver,
 * and the customer's actions (pay my share, pay the balance, cancel).
 */
import { useCallback, useState } from 'react';
import { Pressable, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { api } from '../../api';
import { radius, space, useTheme } from '../../theme';
import { Alert, Button, Card, Input, Row, Screen, T, errMsg } from '../../ui';
import { R } from '../../money';

const STATUS: Record<string, [string, 'ok' | 'warn' | 'bad' | undefined]> = {
  pending: ['Waiting for payment', 'warn'], confirmed: ['Confirmed', 'ok'], replacing: ['Finding a new driver', 'warn'],
  in_progress: ['On the road', 'ok'], completed: ['Completed', 'ok'], cancelled: ['Cancelled', 'bad'],
};
const day = (ts: string | null) => ts ? new Date(ts).toLocaleDateString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : '-';
const time = (ts: string | null) => ts ? new Date(ts).toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit' }) : '';

export default function GetawayDashboard() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { c } = useTheme();
  const [b, setB] = useState<any | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [reason, setReason] = useState('');

  const load = useCallback(async () => {
    try { setB(await api<any>('GET', `/v1/getaway/bookings/${id}`)); setErr(''); } catch (e) { setErr(errMsg(e)); }
  }, [id]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  async function act(kind: 'pay' | 'cover' | 'cancel') {
    setErr(''); setBusy(kind);
    try {
      if (kind === 'cancel') await api('POST', `/v1/getaway/bookings/${id}/cancel`, { reason: reason.trim() || 'Cancelled by the customer' });
      else await api('POST', `/v1/getaway/bookings/${id}/${kind}`);
      setConfirmCancel(false);
      await load();
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(''); }
  }

  if (!b) {
    return <Screen>
      <Pressable onPress={() => router.back()} accessibilityRole="button" style={{ marginTop: space(4) }}><T v="sm">‹ Back</T></Pressable>
      {err ? <Alert tone="warn" title="Could not load this holiday">{err}</Alert> : <Card><T v="sm">Loading your holiday…</T></Card>}
    </Screen>;
  }

  const [label, tone] = STATUS[b.status] ?? [b.status, undefined];
  const pct = Math.round((b.payments?.progressBps ?? 0) / 100);
  const myShare = (b.payments?.people ?? []).find((p: any) => p.status === 'pending' && !p.is_organiser);
  const lines: any[] = b.price?.quote?.lines ?? [];

  return (
    <Screen>
      <Pressable onPress={() => router.back()} accessibilityRole="button" style={{ marginTop: space(4) }}><T v="sm">‹ Back</T></Pressable>
      <View>
        <T v="ey">FUO Getaway · {b.ref}</T>
        <T v="h1">{b.itinerary?.destination}</T>
        <View style={{ alignSelf: 'flex-start', marginTop: 8, borderRadius: radius.pill, borderWidth: 1, borderColor: tone === 'ok' ? c.ok : tone === 'bad' ? c.sos : tone === 'warn' ? c.warn : c.mut, paddingHorizontal: 10, paddingVertical: 3 }}>
          <T v="xs" color={tone === 'ok' ? c.ok : tone === 'bad' ? c.sos : tone === 'warn' ? c.warn : c.mut}>{label}</T>
        </View>
      </View>
      {err ? <Alert tone="warn" title="Check this">{err}</Alert> : null}
      {b.waitingFor?.length ? <Alert tone="info" title="Still needed">{b.waitingFor.map((w: string) => w === 'payment' ? 'Payment of the balance' : 'A driver to accept').join(' and ')}. It is confirmed once both are done.</Alert> : null}

      <Card>
        <T v="ey">The holiday</T>
        <T v="h3">{b.itinerary?.pickup}</T>
        <T v="h3">→ {b.itinerary?.destination}</T>
        <T v="sm">{day(b.itinerary?.departAt)} {time(b.itinerary?.departAt)}{b.itinerary?.returnAt ? ` → ${day(b.itinerary.returnAt)} ${time(b.itinerary.returnAt)}` : ' (one way)'}</T>
        <T v="xs">{b.category?.name} · {b.arrangement?.name}</T>
        <T v="xs">{b.group?.adults} adult{b.group?.adults === 1 ? '' : 's'}{b.group?.children ? `, ${b.group.children} children` : ''} · {b.group?.bags} bag{b.group?.bags === 1 ? '' : 's'}{b.group?.childSeats ? ` · ${b.group.childSeats} child seats` : ''}</T>
        {b.group?.instructions ? <T v="xs">Note for the driver: {b.group.instructions}</T> : null}
        {b.countdownSeconds > 0 ? <T v="xs">Departure in {Math.floor(b.countdownSeconds / 86400)} days.</T> : null}
      </Card>

      <Card>
        <T v="ey">Price</T>
        <Row style={{ justifyContent: 'space-between' }}><T v="sm">Total</T><T v="h3">{R(b.price?.totalCents ?? 0)}</T></Row>
        <Row style={{ justifyContent: 'space-between' }}><T v="sm">Paid</T><T v="sm">{R(b.payments?.paidCents ?? 0)}</T></Row>
        <Row style={{ justifyContent: 'space-between' }}><T v="sm">Still to pay</T><T v="sm">{R(b.payments?.outstandingCents ?? 0)}</T></Row>
        <View style={{ height: 8, borderRadius: 99, backgroundColor: c.pan2, overflow: 'hidden' }}><View style={{ height: 8, width: `${pct}%`, backgroundColor: c.acc }} /></View>
        <T v="xs">{pct}% paid · pay by {day(b.payments?.deadline)}</T>
        {lines.length ? <View style={{ gap: 4, marginTop: 4 }}>
          {lines.map((l: any) => <Row key={l.key} style={{ justifyContent: 'space-between' }}><T v="xs">{l.label}{l.qty > 1 ? ` × ${l.qty}` : ''}</T><T v="xs">{R(l.cents)}</T></Row>)}
        </View> : null}
        {b.payments?.people?.length ? <View style={{ gap: 4, marginTop: 4 }}>
          <T v="ey">Who pays</T>
          {b.payments.people.map((p: any) => <Row key={p.id} style={{ justifyContent: 'space-between' }}>
            <T v="xs">{p.name}{p.is_organiser ? ' (organiser)' : ''}</T>
            <T v="xs" color={p.status === 'paid' ? c.ok : p.status === 'pending' ? c.warn : c.mut}>{p.status === 'paid' ? `${R(p.paid_cents)} paid` : `${R(p.share_cents)} ${p.status}`}</T>
          </Row>)}
        </View> : null}
      </Card>

      {b.driver ? <Card>
        <T v="ey">Your driver</T>
        <T v="h3">{b.driver.name}{b.driver.rating ? ` · ★ ${b.driver.rating}` : ''}</T>
        <T v="sm">{b.driver.vehicle?.makeModel} · {b.driver.vehicle?.colour} · {b.driver.vehicle?.plate}</T>
      </Card> : null}

      {(b.payments?.outstandingCents > 0 || b.status === 'pending' || b.status === 'confirmed') ? <Card>
        <T v="ey">What you can do</T>
        {myShare ? <Button title={`Pay my share · ${R(myShare.share_cents - myShare.paid_cents)}`} busy={busy === 'pay'} onPress={() => act('pay')} /> : null}
        {b.payments?.outstandingCents > 0 && b.payments?.people ? <Button kind="ghost" title={`Pay the balance · ${R(b.payments.outstandingCents)}`} busy={busy === 'cover'} onPress={() => act('cover')} /> : null}
        {b.status === 'pending' || b.status === 'confirmed' ? (confirmCancel ? <View style={{ gap: 8 }}>
          <Input label="Why? (optional)" value={reason} onChangeText={setReason} placeholder="e.g. dates changed" />
          <T v="xs">Cancelling may keep part of what you paid, depending on how long before departure: 7 or more days before is a full refund, then 75%, then 50%.</T>
          <Button kind="sos" title="Yes, cancel this holiday" busy={busy === 'cancel'} onPress={() => act('cancel')} />
          <Button kind="ghost" title="Keep it" onPress={() => setConfirmCancel(false)} />
        </View> : <Button kind="softSos" title="Cancel this holiday" onPress={() => setConfirmCancel(true)} />) : null}
      </Card> : null}
    </Screen>
  );
}
