/**
 * In-trip chat (masked, no phone numbers): messages, one-tap replies, and a call through FUO's number.
 * Messages are translated into each reader's chat language by the server (when a translation service is connected);
 * either side can have a message read aloud, and riders who use read-aloud hear new messages as they arrive.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { say, useReadAloud } from './speech';
import { api } from './api';
import { subscribe } from './realtime';
import { useSession } from './session';
import { font, radius, useTheme } from './theme';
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
  const [names, setNames] = useState<Record<string, string>>({});
  const readAloud = useReadAloud();
  const myLang = me?.chat_lang ?? me?.locale ?? 'en';
  const heard = useRef<Set<number> | null>(null);
  const load = useCallback(() => api('GET', `/v1/trips/${tripId}/messages`).then(setMsgs).catch(() => {}), [tripId]);
  useEffect(() => { api('GET', '/v1/languages').then((r) => setNames(Object.fromEntries(r.languages.map((l: any) => [l.code, l.name])))).catch(() => {}); }, []);
  // Read new messages from the other person aloud (not the ones already there when the chat opened).
  useEffect(() => {
    if (!heard.current) { heard.current = new Set(msgs.map((m) => m.id)); return; }
    for (const m of msgs) {
      if (heard.current.has(m.id)) continue;
      heard.current.add(m.id);
      if (readAloud && m.from !== me?.id) say(m.body, m.original ? myLang : (m.lang ?? myLang));
    }
  }, [msgs, readAloud, me?.id, myLang]);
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
            {m.original && m.original !== m.body ? <T v="xs" color={mine ? c.bg : undefined}>{`${mine ? 'You wrote' : `Translated from ${names[m.lang] ?? 'their language'}`}: ${m.original}`}</T> : null}
            {!mine ? (
              <Pressable onPress={() => say(m.body, m.original ? myLang : (m.lang ?? myLang))} accessibilityRole="button" accessibilityLabel="Read this message aloud" hitSlop={8}>
                <Text style={{ color: c.acc, fontFamily: font.regular, fontSize: 11, marginTop: 2 }}>Listen</Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
      {live ? (
        <>
          <Row style={{ flexWrap: 'wrap' }}>{quick.slice(0, 4).map((q) => <Chip key={q} label={q} onPress={() => send(q)} />)}</Row>
          <Input placeholder={tr('chat.placeholder')} value={body} onChangeText={setBody} onSubmitEditing={() => body.trim() && send(body.trim())} returnKeyType="send" />
          {body.trim() ? <Button title="Send" onPress={() => send(body.trim())} /> : null}
          <T v="xs">{`Write or speak in any language: tap the microphone on your keyboard. Messages are translated for the reader${names[myLang] ? `; you read them in ${names[myLang]}` : ''}. Numbers stay hidden on both sides.`}</T>
          <Pressable onPress={() => router.push('/access')} accessibilityRole="button" hitSlop={6}>
            <Text style={{ color: c.acc, fontFamily: font.regular, fontSize: 11 }}>Change my chat language</Text>
          </Pressable>
        </>
      ) : null}
      {note ? <T v="sm">{note}</T> : null}
    </Card>
  );
}
