/** Saved places (Home, Work …): pick from search, give it a name. Used for one-tap booking and voice ("take me home"). */
import { useCallback, useEffect, useState } from 'react';
import { router } from 'expo-router';
import { api } from '../api';
import { Screen, T, Button, Card, Row, Chip, Input, Alert, errMsg } from '../ui';
import { useT } from '../i18n';

export default function Places() {
  const tr = useT();
  const [list, setList] = useState<any[]>([]);
  const [q, setQ] = useState(''); const [results, setResults] = useState<any[]>([]);
  const [label, setLabel] = useState('Home'); const [err, setErr] = useState('');
  const load = useCallback(() => api('GET', '/v1/me/places').then(setList).catch((e) => setErr(errMsg(e))), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (q.trim().length < 2) { setResults([]); return; }
    const id = setTimeout(() => api('GET', `/v1/places/search?q=${encodeURIComponent(q)}`).then(setResults).catch(() => {}), 250);
    return () => clearTimeout(id);
  }, [q]);
  const save = (p: any) => api('POST', '/v1/me/places', { label: label.trim() || p.name, address: p.name, lat: p.lat, lng: p.lng }).then(() => { setQ(''); return load(); }).catch((e) => setErr(errMsg(e)));

  return (
    <Screen>
      <T v="ey">{tr('places.title')}</T>
      <T v="h1">Your places</T>
      {list.map((p) => (
        <Card key={p.id}>
          <Row style={{ justifyContent: 'space-between' }}>
            <T v="h3">{p.label}</T>
            <Chip label="Remove" onPress={() => api('DELETE', `/v1/me/places/${p.id}`).then(load).catch((e) => setErr(errMsg(e)))} />
          </Row>
          <T v="sm">{p.address}</T>
        </Card>
      ))}
      <T v="h3">Add a place</T>
      <Row style={{ flexWrap: 'wrap' }}>{['Home', 'Work', 'Gym', 'School'].map((l) => <Chip key={l} label={l} on={label === l} onPress={() => setLabel(l)} />)}</Row>
      <Input label="Name" value={label} onChangeText={setLabel} maxLength={40} />
      <Input label="Search" placeholder="Search a place" value={q} onChangeText={setQ} />
      {results.map((p) => <Card key={p.key} onPress={() => save(p)}><T v="h3">{p.name}</T><T v="sm">{p.area}</T></Card>)}
      <Button title={tr('common.done')} kind="ghost" onPress={() => router.back()} />
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
