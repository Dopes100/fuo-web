/** Safety centre (prototype "Safety" tab): SOS, nearest safe places, trusted contacts, report danger. */
import { useCallback, useEffect, useState } from 'react';
import { View, Linking } from 'react-native';
import * as Location from 'expo-location';
import { api } from '../api';
import { useTheme } from '../theme';
import { Screen, T, Button, Card, Row, Input, Alert, Chip, errMsg } from '../ui';
import { SosButton, SosNote, cacheContacts } from '../sos';
import { NavBar } from '../nav';

export default function Safety() {
  const { c } = useTheme();
  const [places, setPlaces] = useState<any[]>([]);
  const [zone, setZone] = useState<any>(null);
  const [contacts, setContacts] = useState<any[]>([]);
  const [name, setName] = useState(''); const [phone, setPhone] = useState('');
  const [msg, setMsg] = useState(''); const [err, setErr] = useState('');

  const load = useCallback(async () => {
    const list = await api('GET', '/v1/me/contacts');
    setContacts(list); cacheContacts(list);
    const p = await Location.getLastKnownPositionAsync().catch(() => null);
    if (p) {
      const q = `lat=${p.coords.latitude}&lng=${p.coords.longitude}`;
      setPlaces(await api('GET', `/v1/safety/safe-places?${q}`));
      setZone(await api('GET', `/v1/safety/zone?${q}`));
    }
  }, []);
  useEffect(() => { load().catch((e) => setErr(errMsg(e))); }, [load]);

  const report = async (category: string) => {
    const p = await Location.getLastKnownPositionAsync().catch(() => null);
    if (!p) return setErr('Location needed to report');
    await api('POST', '/v1/safety/reports', { category, location: { lat: p.coords.latitude, lng: p.coords.longitude } });
    setMsg('Thank you. FUO’s risk team will review it.');
  };

  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <Screen>
        <T v="ey">Safety</T>
        <T v="h1">You are never alone on FUO.</T>
        <SosButton /><SosNote />
        {zone ? <Alert tone={zone.zone === 'red' ? 'sos' : zone.zone === 'amber' ? 'warn' : 'ok'} title={zone.zone === 'green' ? 'Safe zone' : zone.zone === 'red' ? `High-risk area: ${zone.label}` : `Near ${zone.label}`}>
          {zone.zone === 'green' ? 'No recent reports where you are.' : 'Stay alert. Keep doors locked and phones out of sight.'}</Alert> : null}

        <T v="h3">Nearest safe places</T>
        {!places.length ? <T v="sm">Turn on location to see police stations and 24-hour places near you.</T> : null}
        {places.map((p) => (
          <Card key={p.id} onPress={() => Linking.openURL(`https://maps.google.com/?q=${p.lat},${p.lng}`)}>
            <Row style={{ justifyContent: 'space-between' }}><T v="h3">{p.name}</T><T v="sm">{`${(p.distance_m / 1000).toFixed(1)} km`}</T></Row>
            <T v="xs">{p.kind === 'police' ? 'Police station' : 'Open 24 hours'}</T>
          </Card>
        ))}

        <T v="h3">Trusted contacts</T>
        <T v="sm">They get an SMS with your location when you press SOS.</T>
        {contacts.map((x) => (
          <Card key={x.id}>
            <Row style={{ justifyContent: 'space-between' }}><T v="h3">{x.name}</T><T v="sm">{x.phone}</T></Row>
            <Chip label="Remove" onPress={() => api('DELETE', `/v1/me/contacts/${x.id}`).then(load).catch((e) => setErr(errMsg(e)))} />
          </Card>
        ))}
        {contacts.length < 5 ? (
          <Card>
            <Input placeholder="Name" value={name} onChangeText={setName} />
            <Input placeholder="Phone number" keyboardType="phone-pad" value={phone} onChangeText={setPhone} />
            <Button title="Add contact" disabled={!name || phone.length < 9} onPress={() => api('POST', '/v1/me/contacts', { name, phone }).then(() => { setName(''); setPhone(''); return load(); }).catch((e) => setErr(errMsg(e)))} />
          </Card>
        ) : null}

        <T v="h3">Report danger</T>
        <Row style={{ flexWrap: 'wrap' }}>
          {[['smash_and_grab', 'Smash-and-grab'], ['hijacking', 'Hijacking'], ['robbery', 'Robbery'], ['roadblock', 'Roadblock'], ['unsafe_area', 'Unsafe area']].map(([k, l]) =>
            <Chip key={k} label={l} onPress={() => report(k).catch((e) => setErr(errMsg(e)))} />)}
        </Row>
        <Button title="Call SAPS 10111" kind="ghost" onPress={() => Linking.openURL('tel:10111')} />
        {msg ? <Alert tone="ok" title={msg} /> : null}
        {err ? <Alert tone="sos" title={err} /> : null}
      </Screen>
      <NavBar />
    </View>
  );
}
