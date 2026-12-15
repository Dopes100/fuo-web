/** Split-fare requests: pay or decline my share; see who still owes on trips I booked. */
import { useCallback, useEffect, useState } from 'react';
import { router } from 'expo-router';
import { api } from '../api';
import { Screen, T, Button, Card, Row, Alert, errMsg } from '../ui';
import { R } from '../money';

const ST: Record<string, string> = { pending: 'Waiting', paid: 'Paid', declined: 'Declined', booker_charged: 'You paid it', failed: 'Card failed' };

export default function Splits() {
  const [d, setD] = useState<{ requests: any[]; sent: any[] } | null>(null);
  const [err, setErr] = useState(''); const [msg, setMsg] = useState('');
  const load = useCallback(() => api('GET', '/v1/me/splits').then(setD).catch((e) => setErr(errMsg(e))), []);
  useEffect(() => { load(); }, [load]);
  const act = (id: string, a: 'pay' | 'decline') => api('POST', `/v1/splits/${id}/${a}`).then(() => { setMsg(a === 'pay' ? 'Paid. Thank you!' : 'Declined. The person who booked pays it.'); return load(); }).catch((e) => setErr(errMsg(e)));
  return (
    <Screen>
      <T v="ey">Split fares</T>
      <T v="h1">Shared trips</T>
      <T v="h3">Asked of you</T>
      {d?.requests.length === 0 ? <T v="sm">Nothing to pay.</T> : null}
      {d?.requests.map((s) => (
        <Card key={s.id}>
          <Row style={{ justifyContent: 'space-between' }}><T v="h3">{`${(s.booker || 'A friend').split(' ')[0]} · ${s.ref}`}</T><T v="h3">{R(Number(s.share_cents))}</T></Row>
          <T v="sm">{`${s.pickup_address} → ${s.dropoff_address}`}</T>
          {s.status === 'pending' && s.requested_at ? (
            <Row><Button style={{ flex: 1 }} title="Pay my share" onPress={() => act(s.id, 'pay')} /><Button style={{ flex: 1 }} kind="ghost" title="Decline" onPress={() => act(s.id, 'decline')} /></Row>
          ) : <T v="xs">{s.requested_at ? ST[s.status] : 'You can pay once the trip ends'}</T>}
        </Card>
      ))}
      <T v="h3">Trips you split</T>
      {d && !d.sent.length ? <T v="sm">None yet. Tap "Split the fare" when you book.</T> : null}
      {d?.sent.map((s) => (
        <Card key={s.id}><Row style={{ justifyContent: 'space-between' }}><T v="sm">{`${s.ref} · ${s.payer_phone}`}</T><T v="sm">{`${R(Number(s.share_cents))} · ${ST[s.status]}`}</T></Row></Card>
      ))}
      <Button title="Done" kind="ghost" onPress={() => router.back()} />
      {msg ? <Alert tone="ok" title={msg} /> : null}
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
