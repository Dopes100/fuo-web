/** FUO alerts (last 48 hours): road closures, protests, load-shedding traffic, safety warnings. */
import { useEffect, useState } from 'react';
import { router } from 'expo-router';
import { api } from '../api';
import { Screen, T, Button, Alert, errMsg } from '../ui';

export default function Alerts() {
  const [list, setList] = useState<any[] | null>(null); const [err, setErr] = useState('');
  useEffect(() => { api('GET', '/v1/alerts').then(setList).catch((e) => setErr(errMsg(e))); }, []);
  return (
    <Screen>
      <T v="ey">Alerts</T>
      <T v="h1">What FUO wants you to know</T>
      {list?.length === 0 ? <T v="sm">No alerts in the last 48 hours.</T> : null}
      {list?.map((a) => <Alert key={a.id} tone="warn" title={a.title}>{`${a.body} · ${new Date(a.created_at).toLocaleString()}`}</Alert>)}
      <Button title="Done" kind="ghost" onPress={() => router.back()} />
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
