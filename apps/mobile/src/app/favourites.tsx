/**
 * Favourite drivers: saved with the heart after a trip. When one is free and close by, the rider's trip goes to them
 * first; if they can't take it, FUO finds the next driver as usual. Riders never see where a driver is or whether
 * they are online.
 */
import { useCallback, useEffect, useState } from 'react';
import { Switch, View } from 'react-native';
import { router } from 'expo-router';
import { api } from '../api';
import { Screen, T, Button, Card, Row, Chip, Alert, errMsg } from '../ui';
import { DriverFace } from '../vehiclephoto';

type Favourite = {
  driverId: string; name: string; rating: number | null; vehicle: string | null; colour: string | null; avatarUrl: string | null;
  tripsTogether: number; savedAt: string; available: boolean;
};

export default function Favourites() {
  const [data, setData] = useState<{ first: boolean; max: number; drivers: Favourite[] } | null>(null);
  const [err, setErr] = useState('');
  const load = useCallback(() => api<{ first: boolean; max: number; drivers: Favourite[] }>('GET', '/v1/me/favourite-drivers').then(setData).catch((e) => setErr(errMsg(e))), []);
  useEffect(() => { load(); }, [load]);
  const setFirst = (on: boolean) => {
    setData((d) => (d ? { ...d, first: on } : d));
    api('PATCH', '/v1/me', { favouritesFirst: on }).catch((e) => { setErr(errMsg(e)); load(); });
  };
  const remove = (id: string) => api('DELETE', `/v1/me/favourite-drivers/${id}`).then(load).catch((e) => setErr(errMsg(e)));

  return (
    <Screen>
      <T v="ey">Your account</T>
      <T v="h1">Favourite drivers</T>
      <T v="sm">When a favourite driver is free and close by, your trip goes to them first. If they can’t take it, FUO finds the next driver as usual.</T>
      {data ? (
        <>
          <Card>
            <Row style={{ justifyContent: 'space-between' }}>
              <T v="sm" style={{ flex: 1 }}>Offer my trips to my favourite drivers first</T>
              <Switch value={data.first} onValueChange={setFirst} accessibilityLabel="Offer my trips to my favourite drivers first" />
            </Row>
          </Card>
          {data.drivers.length === 0 ? (
            <Card>
              <T v="h3">No favourite drivers yet</T>
              <T v="sm">After a trip, tap the heart to save your driver.</T>
            </Card>
          ) : null}
          {data.drivers.map((d) => {
            const car = [d.colour, d.vehicle].filter(Boolean).join(' ');
            return (
              <Card key={d.driverId}>
                <Row style={{ gap: 12, alignItems: 'center' }}>
                  <DriverFace url={d.avatarUrl} name={d.name} size={48} approved={d.available} />
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <T v="h3" numberOfLines={1}>{d.name}</T>
                    <T v="sm" numberOfLines={1}>{[d.rating ? `★ ${Number(d.rating).toFixed(2)}` : 'New driver', car].filter(Boolean).join(' · ')}</T>
                    <T v="xs">{d.available ? `${d.tripsTogether} ${d.tripsTogether === 1 ? 'trip' : 'trips'} together` : 'Not driving with FUO at the moment'}</T>
                  </View>
                  <Chip label="Remove" onPress={() => remove(d.driverId)} />
                </Row>
              </Card>
            );
          })}
          <T v="xs">{`You can save up to ${data.max} drivers. FUO never shows you where a driver is.`}</T>
        </>
      ) : <T v="sm">Loading…</T>}
      <Button title="Done" kind="ghost" onPress={() => router.back()} />
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
