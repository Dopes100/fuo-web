/** Privacy (POPIA): language, consents, download my data, delete my account. */
import { useCallback, useEffect, useState } from 'react';
import { Share, Switch } from 'react-native';
import { router } from 'expo-router';
import { api } from '../api';
import { useSession } from '../session';
import { Screen, T, Button, Card, Row, Chip, Alert, errMsg } from '../ui';
import { LANGUAGES } from '../i18n';

const CONSENTS: [string, string][] = [['marketing', 'News and offers from FUO'], ['recording', 'Allow trip audio recording for my safety'], ['location', 'Share my location during trips']];
const VERSION = '2026-12';

export default function Privacy() {
  const { me, reload, signOut } = useSession();
  const [cons, setCons] = useState<any[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState(''); const [msg, setMsg] = useState('');
  const load = useCallback(() => api('GET', '/v1/me/consents').then(setCons).catch((e) => setErr(errMsg(e))), []);
  useEffect(() => { load(); }, [load]);
  const granted = (k: string) => cons.find((x) => x.kind === k)?.granted ?? false;

  return (
    <Screen>
      <T v="ey">Privacy</T>
      <T v="h1">Your information</T>
      <T v="h3">Language</T>
      <Row style={{ flexWrap: 'wrap' }}>{LANGUAGES.map((l) => <Chip key={l.code} label={l.name} on={(me?.locale ?? 'en') === l.code}
        onPress={() => api('PATCH', '/v1/me', { locale: l.code }).then(reload).catch((e) => setErr(errMsg(e)))} />)}</Row>
      <T v="xs">Translations other than English are being checked by native speakers.</T>
      <T v="h3">Your choices</T>
      <Card>
        {CONSENTS.map(([k, l]) => (
          <Row key={k} style={{ justifyContent: 'space-between' }}>
            <T v="sm" style={{ flex: 1 }}>{l}</T>
            <Switch value={granted(k)} onValueChange={(on) => api('POST', '/v1/me/consents', { kind: k, version: VERSION, granted: on }).then(setCons).catch((e) => setErr(errMsg(e)))} />
          </Row>
        ))}
      </Card>
      <Button title="Download my data" kind="ghost" onPress={() => api('GET', '/v1/me/export').then((d) => Share.share({ title: 'My FUO data', message: JSON.stringify(d, null, 2) })).catch((e) => setErr(errMsg(e)))} />
      {!confirm ? <Button title="Delete my account" kind="ghost" onPress={() => setConfirm(true)} /> : (
        <Card>
          <T v="h3">Delete your FUO account?</T>
          <T v="sm">Your name, phone number, saved places, contacts and cards are removed. Trip and payment records are kept without your name, as the law requires. This cannot be undone.</T>
          <Button title="Yes, delete my account" kind="sos" onPress={() => api('DELETE', '/v1/me').then(() => signOut()).then(() => router.replace('/sign-in')).catch((e) => setErr(errMsg(e)))} />
          <Button title="Keep my account" kind="ghost" onPress={() => setConfirm(false)} />
        </Card>
      )}
      <Button title="Done" kind="ghost" onPress={() => router.back()} />
      {msg ? <Alert tone="ok" title={msg} /> : null}
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
