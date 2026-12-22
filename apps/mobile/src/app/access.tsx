/** Translator and accessibility: the language chat is translated into, reading aloud, and what the driver is told before pickup. */
import { useEffect, useMemo, useState } from 'react';
import { Switch, Text, View } from 'react-native';
import { router } from 'expo-router';
import { api } from '../api';
import { useSession } from '../session';
import { Screen, T, Button, Card, Row, Chip, Input, Alert, Logo, errMsg } from '../ui';
import { say, hasVoice, setReadAloud, useReadAloud } from '../speech';
import { font } from '../theme';

type Lang = { code: string; name: string };
const SAMPLE: Record<string, string> = { en: 'Your driver has arrived.', zh: '您的司机已到达。', pt: 'O seu motorista chegou.', fr: 'Votre chauffeur est arrivé.', af: 'Jou bestuurder is hier.', zu: 'Umshayeli wakho usefikile.', sn: 'Mutyairi wenyu asvika.' };

// The language card is always dark, like the design, whatever the app theme: its own fixed colours.
const HERO = { bg: '#26221A', cream: '#F4F1E8', gold: '#C9B98F', goldBubble: '#A98A4E', muted: '#B7B09B', ink: '#25221B', sub: '#6A6555' };

function Bubble({ side, lang, text, gold }: { side: 'left' | 'right'; lang: string; text: string; gold?: boolean }) {
  return (
    <View style={{ alignSelf: side === 'left' ? 'flex-start' : 'flex-end', maxWidth: '88%', backgroundColor: gold ? HERO.goldBubble : HERO.cream,
      borderRadius: 14, borderTopLeftRadius: side === 'left' ? 4 : 14, borderTopRightRadius: side === 'right' ? 4 : 14, paddingVertical: 8, paddingHorizontal: 12, gap: 1 }}>
      <Text style={{ color: gold ? 'rgba(255,255,255,0.8)' : '#8A7A55', fontFamily: font.medium, fontSize: 8.5, letterSpacing: 1 }}>{lang}</Text>
      <Text style={{ color: gold ? '#FFFFFF' : HERO.ink, fontFamily: font.regular, fontSize: 13 }}>{text}</Text>
    </View>
  );
}

/** "Speak your language · FUO understands": the feature card from the design, with chat bubbles and a found destination. */
function LanguageHero() {
  return (
    <View style={{ backgroundColor: HERO.bg, borderRadius: 24, padding: 20, gap: 12 }}>
      <Row style={{ justifyContent: 'space-between' }}>
        {/* The client's logo, never typed text: the brighter olive made for dark backgrounds. */}
        <Logo height={19} onPhoto />
        <View style={{ borderWidth: 1, borderColor: HERO.gold, borderRadius: 99, paddingVertical: 5, paddingHorizontal: 11 }}>
          <Text style={{ color: HERO.gold, fontFamily: font.medium, fontSize: 9.5, letterSpacing: 1 }}>40 LANGUAGES</Text>
        </View>
      </Row>
      <View style={{ gap: 4 }}>
        <Text style={{ color: HERO.gold, fontFamily: font.medium, fontSize: 10.5, letterSpacing: 1.4 }}>DID YOU KNOW?</Text>
        <Text accessibilityRole="header" style={{ color: HERO.cream, fontFamily: font.bold, fontSize: 25, lineHeight: 29, letterSpacing: -0.4 }}>
          {'Speak your language.\n'}<Text style={{ color: HERO.gold }}>FUO understands.</Text>
        </Text>
        <Text style={{ color: HERO.muted, fontFamily: font.regular, fontSize: 13, lineHeight: 18, marginTop: 4 }}>
          {"Say where you're going in your own words, in the language you're most comfortable with. Chat with your driver too, translated as you type."}
        </Text>
      </View>
      <Bubble side="left" lang="ISIZULU" text="Ngicela ungiyise esikhumulweni sezindiza." />
      <Bubble side="right" lang="中文 · CHINESE" text="请带我去机场。" />
      <Bubble side="right" gold lang="ENGLISH" text="Take me to the airport, please." />
      <View style={{ backgroundColor: '#FFFFFF', borderRadius: 16, padding: 12, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View style={{ width: 34, height: 34, borderRadius: 10, backgroundColor: '#F1EFEA', alignItems: 'center', justifyContent: 'center' }}>
          <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: '#D4553F' }} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={{ color: HERO.ink, fontFamily: font.medium, fontSize: 13.5 }}>O.R. Tambo International Airport</Text>
          <Text style={{ color: HERO.sub, fontFamily: font.regular, fontSize: 11 }}>Destination found · one trip, ten languages</Text>
        </View>
        <View style={{ backgroundColor: '#E4F0E8', borderRadius: 99, paddingVertical: 4, paddingHorizontal: 9 }}>
          <Text style={{ color: '#0E7A54', fontFamily: font.medium, fontSize: 10.5 }}>✓ Understood</Text>
        </View>
      </View>
      <Text style={{ color: HERO.muted, fontFamily: font.regular, fontSize: 11 }}>Say it · Chat it · Hear it read aloud</Text>
    </View>
  );
}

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
      <LanguageHero />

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
