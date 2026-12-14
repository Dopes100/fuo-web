/** Driver network (prototype "FUO Network"): warnings and news from other drivers and FUO Safety. */
import { useCallback, useEffect, useState } from 'react';
import { router } from 'expo-router';
import * as Location from 'expo-location';
import { api } from '../api';
import { Screen, T, Button, Card, Row, Chip, Input, Alert, errMsg } from '../ui';

const KIND: Record<string, string> = { danger: 'Danger', police: 'Police', news: 'News', help: 'Needs help' };

export default function Network() {
  const [posts, setPosts] = useState<any[]>([]);
  const [kind, setKind] = useState('danger'); const [body, setBody] = useState('');
  const [err, setErr] = useState('');
  const load = useCallback(() => api('GET', '/v1/network/posts').then(setPosts).catch((e) => setErr(errMsg(e))), []);
  useEffect(() => { load(); }, [load]);
  const post = async () => {
    const p = await Location.getLastKnownPositionAsync().catch(() => null);
    await api('POST', '/v1/network/posts', { kind, body, location: p ? { lat: p.coords.latitude, lng: p.coords.longitude } : undefined });
    setBody(''); await load();
  };
  return (
    <Screen>
      <T v="ey">FUO Network</T>
      <T v="h1">Drivers looking out for drivers</T>
      <Card>
        <Row style={{ flexWrap: 'wrap' }}>{Object.entries(KIND).map(([k, l]) => <Chip key={k} label={l} on={kind === k} onPress={() => setKind(k)} />)}</Row>
        <Input placeholder="What should other drivers know?" value={body} onChangeText={setBody} maxLength={500} multiline />
        <Button title="Post" disabled={body.trim().length < 3} onPress={() => post().catch((e) => setErr(errMsg(e)))} />
        <T v="xs">Never post while driving. Posts are moderated by FUO.</T>
      </Card>
      {posts.map((p) => (
        <Card key={p.id}>
          <Row style={{ justifyContent: 'space-between' }}><T v="ey">{KIND[p.kind] ?? p.kind}</T><T v="xs">{new Date(p.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</T></Row>
          <T>{p.body}</T>
          <Row style={{ justifyContent: 'space-between' }}><T v="xs">{p.author ?? ''}</T>
            <Chip label={`Helpful${p.helpful_count ? ` · ${p.helpful_count}` : ''}`} onPress={() => api('POST', `/v1/network/posts/${p.id}/helpful`).then(load).catch((e) => setErr(errMsg(e)))} /></Row>
        </Card>
      ))}
      <Button title="Done" kind="ghost" onPress={() => router.back()} />
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
