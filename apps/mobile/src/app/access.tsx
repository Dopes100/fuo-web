/** Translator and accessibility: the language chat is translated into, reading aloud, and what the driver is told before pickup. */
import { useEffect, useMemo, useState } from 'react';
import { Switch, View } from 'react-native';
import { router } from 'expo-router';
import { api } from '../api';
import { useSession } from '../session';
import { Screen, T, Button, Card, Row, Chip, Input, Alert, errMsg } from '../ui';
import { say, hasVoice, setReadAloud, useReadAloud } from '../speech';

type Lang = { code: string; name: string };
const SAMPLE: Record<string, string> = { en: 'Your driver has arrived.', zh: '您的司机已到达。', pt: 'O seu motorista chegou.', fr: 'Votre chauffeur est arrivé.', af: 'Jou bestuurder is hier.', zu: 'Umshayeli wakho usefikile.', sn: 'Mutyairi wenyu asvika.' };

export default function Access() {
  const { me, reload } = useSession();
  const readAloud = useReadAloud();
  const [langs, setLangs] = useState<Lang[]>([]);
  const [translation, setTranslation] = useState<boolean | null>(null);
  const [q, setQ] = useState('');
  const [voice, setVoice] = useState<boolean | null>(null);
  const [err, setErr] = useState(''); const [msg, setMsg] = useState('');
  useEffect(() => { api<{ translation: boolean; languages: Lang[] }>('GET', '/v1/languages').then((r) => { setLangs(r.languages); setTranslation(r.translation); }).catch((e) => setErr(errMsg(e))); }, []);
  const mine = me?.chat_lang ?? me?.locale ?? 'en';
  const mineName = langs.find((l) => l.code === mine)?.name ?? 'English';
  useEffect(() => { hasVoice(mine).then(setVoice); }, [mine]);
  const shown = useMemo(() => {
    const f = q.trim().toLowerCase();
    return f ? langs.filter((l) => l.name.toLowerCase().includes(f) || l.code === f) : langs.slice(0, 16);
  }, [q, langs]);
  const needs = me?.access_needs ?? {};
  const save = (body: object, done = 'Saved') => api('PATCH', '/v1/me', body).then(reload).then(() => { setMsg(done); setErr(''); }).catch((e) => setErr(errMsg(e)));
  const setNeed = (k: 'blind' | 'guideDog' | 'hearing', on: boolean) => save({ access: { ...needs, [k]: on } }, on ? 'Your driver will be told' : 'Saved');

  return (
    <Screen>
      <T v="ey">Translator and accessibility</T>
      <T v="h1">Talk to any driver</T>

      <T v="h3">Chat translator</T>
      <Card>
        <T v="sm">{`Messages from your driver are translated into ${mineName}. What you write or say is translated into your driver's language.`}</T>
        <Input label="Find your language" placeholder="e.g. Shona, Chinese, Portuguese" value={q} onChangeText={setQ} returnKeyType="search" />
        <Row style={{ flexWrap: 'wrap' }}>
          {shown.map((l) => <Chip key={l.code} label={l.name} on={mine === l.code} onPress={() => save({ chatLang: l.code }, `Chat language: ${l.name}`)} />)}
        </Row>
        {!q && langs.length > 16 ? <T v="xs">{`Search to see all ${langs.length} languages.`}</T> : null}
        {translation === false ? <Alert tone="info" title="Translation is not switched on yet">This server has no translation service connected, so messages arrive as they were written. Your choice is saved for when it is.</Alert> : null}
        <T v="xs">To speak instead of typing, tap the microphone on your keyboard. Your phone must offer voice typing in your language; for some languages (often Shona) it does not, so type instead.</T>
      </Card>

      <T v="h3">Read aloud</T>
      <Card>
        <Row style={{ justifyContent: 'space-between' }}>
          <T v="sm" style={{ flex: 1 }}>Read new messages and trip updates aloud</T>
          <Switch value={readAloud} disabled={!!needs.blind} onValueChange={(on) => setReadAloud(on)} accessibilityLabel="Read new messages and trip updates aloud" />
        </Row>
        {needs.blind ? <T v="xs">On because you told us you are blind or have low vision.</T> : null}
        <Button title="Test the voice" kind="ghost" onPress={() => say(SAMPLE[mine] ?? SAMPLE.en, SAMPLE[mine] ? mine : 'en')} />
        {voice === false ? <T v="xs">{`This phone has no ${mineName} voice, so messages are read in English or shown only. You can add voices in your phone's settings.`}</T> : null}
      </Card>

      <T v="h3">Tell my driver</T>
      <Card>
        {([['blind', 'I am blind or have low vision'], ['guideDog', 'I travel with a guide dog'], ['hearing', 'I am deaf or hard of hearing']] as const).map(([k, l]) => (
          <Row key={k} style={{ justifyContent: 'space-between' }}>
            <T v="sm" style={{ flex: 1 }}>{l}</T>
            <Switch value={!!needs[k]} onValueChange={(on) => setNeed(k, on)} accessibilityLabel={l} />
          </Row>
        ))}
        <View>
          <T v="xs">Your driver sees this before accepting, with what to do: come to the door, say their name and "FUO", guide you to the car, read the PIN check aloud with you. Guide dogs are always accepted and never charged as pets.</T>
        </View>
      </Card>

      <Button title="Done" kind="ghost" onPress={() => router.back()} />
      {msg ? <Alert tone="ok" title={msg} /> : null}
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
