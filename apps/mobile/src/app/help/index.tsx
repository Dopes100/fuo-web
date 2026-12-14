/** Help desk (prototype "Help"): my conversations with FUO Support, and a way to start a new one. */
import { useCallback, useState } from 'react';
import { View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { api } from '../../api';
import { useTheme } from '../../theme';
import { Screen, T, Button, Card, Row, Alert, errMsg } from '../../ui';
import { useT } from '../../i18n';

const STATUS: Record<string, string> = { open: 'Waiting for FUO', waiting_on_user: 'FUO replied', resolved: 'Resolved', closed: 'Closed' };

export default function Help() {
  const { c } = useTheme();
  const tr = useT();
  const [list, setList] = useState<any[] | null>(null);
  const [err, setErr] = useState('');
  useFocusEffect(useCallback(() => { api('GET', '/v1/support/tickets').then(setList).catch((e) => setErr(errMsg(e))); }, []));
  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <Screen>
        <T v="ey">{tr('help.title')}</T>
        <T v="h1">How can we help?</T>
        <Button title={tr('lost.title')} onPress={() => router.push('/help/new?category=lost')} />
        <Button title={tr('help.new')} kind="ghost" onPress={() => router.push('/help/new')} />
        <T v="h3">Your conversations</T>
        {list?.length === 0 ? <T v="sm">No conversations yet.</T> : null}
        {list?.map((x) => (
          <Card key={x.id} onPress={() => router.push(`/help/${x.id}`)}>
            <Row style={{ justifyContent: 'space-between' }}><T v="h3" numberOfLines={1} style={{ flex: 1 }}>{x.subject}</T><T v="xs">{x.ref}</T></Row>
            <T v="sm" color={x.status === 'waiting_on_user' ? c.acc : undefined}>{STATUS[x.status] ?? x.status}</T>
          </Card>
        ))}
        <Button title={tr('common.done')} kind="ghost" onPress={() => router.back()} />
        {err ? <Alert tone="sos" title={err} /> : null}
      </Screen>
    </View>
  );
}
