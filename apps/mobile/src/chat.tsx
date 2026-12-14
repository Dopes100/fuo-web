/** In-trip chat (masked, no phone numbers): messages, one-tap replies, and a call through FUO's number. */
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { api } from './api';
import { subscribe } from './realtime';
import { useSession } from './session';
import { radius, useTheme } from './theme';
import { T, Button, Card, Row, Chip, Input, errMsg } from './ui';
import { useT } from './i18n';

export function TripChat({ tripId, live }: { tripId: string; live: boolean }) {
  const { me } = useSession();
  const { c } = useTheme();
  const tr = useT();
  const [msgs, setMsgs] = useState<any[]>([]);
  const [quick, setQuick] = useState<string[]>([]);
  const [body, setBody] = useState('');
  const [note, setNote] = useState('');
  const load = useCallback(() => api('GET', `/v1/trips/${tripId}/messages`).then(setMsgs).catch(() => {}), [tripId]);
  useEffect(() => { load(); api('GET', `/v1/trips/${tripId}/quick-replies`).then(setQuick).catch(() => {}); }, [load, tripId]);
  useEffect(() => subscribe((ev) => { if (ev.type === 'message' && ev.tripId === tripId) load(); }), [tripId, load]);
  const send = (text: string, viaVoice = false) => api('POST', `/v1/trips/${tripId}/messages`, { body: text, viaVoice }).then(() => { setBody(''); return load(); }).catch((e) => setNote(errMsg(e)));
  const call = () => api('POST', `/v1/trips/${tripId}/call`).then((r) => setNote(r.message)).catch((e) => setNote(errMsg(e)));

  return (
    <Card>
      <Row style={{ justifyContent: 'space-between' }}>
        <T v="h3">Messages</T>
        <Chip label={tr('call.driver')} onPress={call} />
      </Row>
      {msgs.slice(-8).map((m) => {
        const mine = m.from === me?.id;
        return (
          <View key={m.id} style={{ alignSelf: mine ? 'flex-end' : 'flex-start', maxWidth: '85%', backgroundColor: mine ? c.ink : c.pan2, borderRadius: radius.lg, paddingVertical: 8, paddingHorizontal: 12 }}>
            <T color={mine ? c.bg : c.ink}>{m.body}</T>
            {m.original && m.original !== m.body ? <T v="xs" color={mine ? c.bg : undefined}>{`Translated · original: ${m.original}`}</T> : null}
          </View>
        );
      })}
      {live ? (
        <>
          <Row style={{ flexWrap: 'wrap' }}>{quick.slice(0, 4).map((q) => <Chip key={q} label={q} onPress={() => send(q)} />)}</Row>
          <Input placeholder={tr('chat.placeholder')} value={body} onChangeText={setBody} onSubmitEditing={() => body.trim() && send(body.trim())} returnKeyType="send" />
          {body.trim() ? <Button title="Send" onPress={() => send(body.trim())} /> : null}
          <T v="xs">Tap the microphone on your keyboard to speak instead of typing. Numbers stay hidden on both sides.</T>
        </>
      ) : null}
      {note ? <T v="sm">{note}</T> : null}
    </Card>
  );
}
