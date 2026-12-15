/**
 * Help (a bottom tab, always one tap away): quick answers, help with a recent trip (message the driver for 24 hours,
 * lost items, fare questions), talk to a person at FUO, and every conversation with FUO Support.
 */
import { useCallback, useState } from 'react';
import { Pressable, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { api } from '../../api';
import { useTheme, radius } from '../../theme';
import { useSession } from '../../session';
import { Screen, T, Button, Card, Row, Alert, errMsg } from '../../ui';
import { NavBar } from '../../nav';
import { useT } from '../../i18n';
import { R } from '../../money';
import { FAQ_RIDER, FAQ_DRIVER } from '../../faq';

const STATUS: Record<string, string> = { open: 'Waiting for FUO', waiting_on_user: 'FUO replied', resolved: 'Resolved', closed: 'Closed' };

export default function Help() {
  const { c } = useTheme();
  const tr = useT();
  const { mode } = useSession();
  const [list, setList] = useState<any[] | null>(null);
  const [trips, setTrips] = useState<any[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const [err, setErr] = useState('');
  useFocusEffect(useCallback(() => {
    api('GET', '/v1/support/tickets').then(setList).catch((e) => setErr(errMsg(e)));
    api<any[]>('GET', '/v1/trips').then((l) => setTrips(l.filter((x) => ['completed', 'cancelled'].includes(x.status)).slice(0, 3))).catch(() => {});
  }, []));
  const faq = mode === 'driver' ? FAQ_DRIVER : FAQ_RIDER;
  const recent = (x: any) => x.status === 'completed' && x.completed_at && Date.now() - Date.parse(x.completed_at) < 24 * 3600_000;
  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <Screen>
        <T v="ey">{tr('help.title')}</T>
        <T v="h1">How can we help?</T>
        <T v="sm">A real person at FUO replies in the app, day and night. In danger right now? Hold SOS on the Safety tab.</T>

        {trips.length ? <T v="h3">Your recent trips</T> : null}
        {trips.map((x) => (
          <Card key={x.id}>
            <Row style={{ justifyContent: 'space-between' }}><T v="h3" numberOfLines={1} style={{ flex: 1 }}>{x.dropoff_address ?? x.ref}</T><T v="sm">{x.status === 'cancelled' ? 'Cancelled' : R(Number(x.total_cents))}</T></Row>
            <T v="xs">{`${x.ref} · ${new Date(x.requested_at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`}</T>
            <Row style={{ flexWrap: 'wrap' }}>
              {recent(x) ? <Button title="Message" kind="ghost" style={{ flex: 1, paddingHorizontal: 8, paddingVertical: 12 }} onPress={() => router.push(`/trip/${x.id}`)} /> : null}
              {x.status === 'completed' ? <Button title={mode === 'driver' ? 'Found item' : 'Lost item'} kind="ghost" style={{ flex: 1, paddingHorizontal: 8, paddingVertical: 12 }} onPress={() => router.push(`/help/new?category=${mode === 'driver' ? 'found' : 'lost'}&tripId=${x.id}`)} /> : null}
              <Button title={x.status === 'cancelled' ? 'Question about a fee' : 'Fare'} kind="ghost" style={{ flex: 1, paddingHorizontal: 8, paddingVertical: 12 }} onPress={() => router.push(`/help/new?category=${mode === 'driver' ? 'dispute' : 'fare'}&tripId=${x.id}`)} />
            </Row>
          </Card>
        ))}

        <Button title="Talk to FUO Support" onPress={() => router.push('/help/new')} />
        {mode !== 'driver' ? <Button title={tr('lost.title')} kind="ghost" onPress={() => router.push('/help/new?category=lost')} /> : null}

        <T v="h3">Quick answers</T>
        {faq.map(([q, a], i) => (
          <Pressable key={q} accessibilityRole="button" accessibilityState={{ expanded: open === i }} onPress={() => setOpen(open === i ? null : i)}
            style={{ backgroundColor: c.pan, borderRadius: radius.md, borderWidth: 1, borderColor: c.line, padding: 12, gap: 6 }}>
            <Row style={{ justifyContent: 'space-between' }}><T v="sm" color={c.ink} style={{ flex: 1 }}>{q}</T><T v="sm" color={c.mut}>{open === i ? '−' : '+'}</T></Row>
            {open === i ? <T v="sm">{a}</T> : null}
          </Pressable>
        ))}

        <T v="h3">Your conversations</T>
        {list?.length === 0 ? <T v="sm">No conversations yet.</T> : null}
        {list?.map((x) => (
          <Card key={x.id} onPress={() => router.push(`/help/${x.id}`)}>
            <Row style={{ justifyContent: 'space-between' }}><T v="h3" numberOfLines={1} style={{ flex: 1 }}>{x.subject}</T><T v="xs">{x.ref}</T></Row>
            <T v="sm" color={x.status === 'waiting_on_user' ? c.acc : undefined}>{STATUS[x.status] ?? x.status}</T>
          </Card>
        ))}
        {err ? <Alert tone="sos" title={err} /> : null}
      </Screen>
      <NavBar />
    </View>
  );
}
