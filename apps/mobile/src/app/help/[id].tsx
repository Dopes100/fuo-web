/** One help conversation, with the lost-item steps (driver confirms → rider picks Help Point or delivery). */
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { api } from '../../api';
import { useSession } from '../../session';
import { radius, useTheme } from '../../theme';
import { Screen, T, Button, Card, Row, Input, Alert, errMsg } from '../../ui';

const LOST: Record<string, string> = { reported: 'Waiting for the driver to check the car', found: 'The driver has it', not_found: 'The driver could not find it',
  return_arranged: 'Return arranged', returned: 'Returned to you', closed: 'Closed' };

export default function Ticket() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { me } = useSession();
  const { c } = useTheme();
  const [t, setT] = useState<any>(null);
  const [body, setBody] = useState(''); const [err, setErr] = useState('');
  const load = useCallback(() => api('GET', `/v1/support/tickets/${id}`).then(setT).catch((e) => setErr(errMsg(e))), [id]);
  useEffect(() => { load(); const i = setInterval(load, 10000); return () => clearInterval(i); }, [load]);
  const act = (p: Promise<unknown>) => p.then(load).catch((e) => setErr(errMsg(e)));
  if (!t) return <Screen><T v="h2">Loading…</T>{err ? <Alert tone="sos" title={err} /> : null}</Screen>;
  const l = t.lostItem;
  const isDriver = l && l.driver_id === me?.id, isRider = l && l.rider_id === me?.id;

  return (
    <Screen>
      <T v="ey">{t.ref}</T>
      <T v="h2">{t.subject}</T>
      {l ? (
        <Card>
          <T v="ey">Lost item</T>
          <T v="h3">{l.item}</T>
          <T v="sm">{LOST[l.status] ?? l.status}</T>
          {isDriver && l.status === 'reported' ? (
            <Row><Button style={{ flex: 1 }} title="I have it" onPress={() => act(api('POST', `/v1/lost-items/${l.id}/answer`, { found: true }))} />
              <Button style={{ flex: 1 }} kind="ghost" title="Not in my car" onPress={() => act(api('POST', `/v1/lost-items/${l.id}/answer`, { found: false }))} /></Row>
          ) : null}
          {isRider && l.status === 'found' ? (
            <>
              <Button title="Collect at a FUO Help Point (free)" onPress={() => act(api('POST', `/v1/lost-items/${l.id}/return`, { method: 'help_point' }))} />
              <Button title="Deliver it to me · R40 (all to the driver)" kind="ghost" onPress={() => act(api('POST', `/v1/lost-items/${l.id}/return`, { method: 'delivery' }))} />
            </>
          ) : null}
          {isDriver && l.status === 'return_arranged' ? <Button title="Item handed back" onPress={() => act(api('POST', `/v1/lost-items/${l.id}/returned`))} /> : null}
          {l.status === 'found' || l.status === 'return_arranged' ? <T v="xs">You can call each other through FUO from the trip while the item is being returned. Numbers stay hidden.</T> : null}
        </Card>
      ) : null}
      {t.messages.map((m: any) => {
        const mine = m.author_id === me?.id;
        return (
          <View key={m.id} style={{ alignSelf: mine ? 'flex-end' : 'flex-start', maxWidth: '85%', backgroundColor: mine ? c.ink : c.pan, borderRadius: radius.lg, padding: 12, borderWidth: mine ? 0 : 1, borderColor: c.line }}>
            {!mine ? <T v="xs">{m.from_staff ? 'FUO Support' : m.author ?? ''}</T> : null}
            <T color={mine ? c.bg : c.ink}>{m.body}</T>
          </View>
        );
      })}
      {t.status !== 'closed' ? (
        <>
          <Input placeholder="Reply" value={body} onChangeText={setBody} multiline />
          <Button title="Send" disabled={!body.trim()} onPress={() => act(api('POST', `/v1/support/tickets/${id}/messages`, { body }).then(() => setBody('')))} />
        </>
      ) : <T v="sm">This conversation is closed. Start a new one if you need more help.</T>}
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
