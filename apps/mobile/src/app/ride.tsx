/** Booking (prototype passenger "Ride" tab): where to → class list with prices → options → book. */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Image, View, Pressable } from 'react-native';
import MapView, { Marker } from 'react-native-maps';
import * as Location from 'expo-location';
import { router, useFocusEffect } from 'expo-router';
import { api, Quote, Stop } from '../api';
import { useSession } from '../session';
import { carImages, radius, useTheme } from '../theme';
import { Screen, T, Input, Button, Card, Row, Chip, Alert, errMsg } from '../ui';
import { NavBar } from '../nav';
import { R, mins } from '../money';
import { useT } from '../i18n';

const JHB = { lat: -26.1076, lng: 28.0567 };

export default function Ride() {
  const { me } = useSession();
  const { c } = useTheme();
  const [pickup, setPickup] = useState<Stop | null>(null);
  const [dest, setDest] = useState<Stop | null>(null);
  const [stops, setStops] = useState<Stop[]>([]);          // up to 3 stops between pickup and destination
  const [adding, setAdding] = useState(false);
  const [say, setSay] = useState('');
  const [when, setWhen] = useState<number>(0);              // minutes from now; 0 = now
  const [forWho, setForWho] = useState<{ name: string; phone: string } | null>(null);
  const [split, setSplit] = useState<string[] | null>(null);
  const [orgs, setOrgs] = useState<any[]>([]);
  const [orgId, setOrgId] = useState<string | null>(null);
  const [flight, setFlight] = useState('');
  const [dmc, setDmc] = useState({ car: '', registration: '', gearbox: 'automatic' as 'automatic' | 'manual' });
  const tr = useT();
  const [q, setQ] = useState('');
  const [results, setResults] = useState<(Stop & { name: string; key: string; area: string })[]>([]);
  const [quotes, setQuotes] = useState<Quote[]>([]);
  const [sel, setSel] = useState('saver');
  const [opt, setOpt] = useState({ womenOnly: false, childSeats: 0, pet: false, waitUntilInside: true });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => { api<any[]>('GET', '/v1/me/orgs').then(setOrgs).catch(() => {}); }, []);
  useEffect(() => { if (me) setOpt((o) => ({ ...o, waitUntilInside: me.wait_until_inside, womenOnly: me.women_only_pref })); }, [me]);

  // Resume a live trip if there is one.
  useFocusEffect(useCallback(() => {
    api<any[]>('GET', '/v1/trips').then((l) => {
      const live = l.find((t) => ['requested', 'offered', 'accepted', 'arrived', 'in_progress'].includes(t.status) && t.ride_class);
      if (live) router.push(`/trip/${live.id}`);
    }).catch(() => {});
  }, []));

  useEffect(() => {
    (async () => {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') return;
      const p = await Location.getCurrentPositionAsync({});
      const [a] = await Location.reverseGeocodeAsync({ latitude: p.coords.latitude, longitude: p.coords.longitude }).catch(() => [] as any[]);
      setPickup({ lat: p.coords.latitude, lng: p.coords.longitude, address: a ? [a.name, a.district ?? a.city].filter(Boolean).join(', ') : 'Current location' });
    })().catch(() => {});
  }, []);

  useEffect(() => {
    const id = setTimeout(() => api('GET', `/v1/places?q=${encodeURIComponent(q)}`).then((r) => setResults(r.map((p: any) => ({ ...p, address: p.name })))).catch(() => {}), 200);
    return () => clearTimeout(id);
  }, [q]);

  useEffect(() => {
    if (!pickup || !dest) { setQuotes([]); return; }
    setErr('');
    api<Quote[]>('POST', '/v1/quotes/all', { stops: [pickup, ...stops, dest], options: opt }).then(setQuotes).catch((e) => setErr(errMsg(e)));
  }, [pickup, dest, stops, opt]);

  // Voice or typed request ("Sandton City via Rosebank, premium"). On phones the keyboard's microphone dictates into this box.
  const understand = async () => {
    setErr('');
    try {
      const r = await api('POST', '/v1/places/match', { text: say, near: pickup ? { lat: pickup.lat, lng: pickup.lng } : null });
      const top = (l: any[]) => (l?.[0] ? { lat: l[0].lat, lng: l[0].lng, address: l[0].name } : null);
      if (!r.destination?.length) { setErr('We did not catch the destination. Try the place name, e.g. "Sandton City".'); return; }
      setDest(top(r.destination)); setStops(r.stops.map(top).filter(Boolean).slice(0, 3));
      if (r.pickup?.length) setPickup(top(r.pickup));
      if (r.parsed?.rideClass) setSel(r.parsed.rideClass);
      setSay('');
    } catch (e) { setErr(errMsg(e)); }
  };
  const pick = (p: Stop & { name: string }) => {
    const s = { lat: p.lat, lng: p.lng, address: p.name };
    if (adding) { setStops((l) => [...l, s].slice(0, 3)); setAdding(false); setQ(''); return; }
    setDest(s); if (!pickup) setPickup({ ...JHB, address: 'Sandton City' });
  };
  const atAirport = /airport|tambo/i.test(pickup?.address ?? '');

  const chosen = useMemo(() => quotes.find((x) => x.rideClass === sel), [quotes, sel]);

  const book = async () => {
    if (!chosen) return;
    setBusy(true); setErr('');
    try {
      const scheduledFor = when ? new Date(Math.ceil((Date.now() + when * 60000) / 300000) * 300000).toISOString() : null;
      const fl = flight.trim().replace(/\s/g, '').toUpperCase();
      const t = await api('POST', '/v1/trips', {
        quoteId: chosen.quoteId, scheduledFor, bookedFor: forWho?.name && forWho.phone ? forWho : null, orgId,
        splitWith: split?.filter((x) => x.replace(/\D/g, '').length >= 9), dmc: sel === 'dmc' ? dmc : null,
        flight: atAirport && fl ? { number: fl, date: new Date().toISOString().slice(0, 10) } : null,
      });
      router.push(`/trip/${t.id}`);
    }
    catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };

  const center = pickup ?? JHB;
  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <MapView style={{ height: 260 }} initialRegion={{ latitude: center.lat, longitude: center.lng, latitudeDelta: 0.08, longitudeDelta: 0.08 }}
        region={dest && pickup ? { latitude: (pickup.lat + dest.lat) / 2, longitude: (pickup.lng + dest.lng) / 2, latitudeDelta: Math.abs(pickup.lat - dest.lat) * 1.8 + 0.02, longitudeDelta: Math.abs(pickup.lng - dest.lng) * 1.8 + 0.02 } : undefined}>
        {pickup ? <Marker coordinate={{ latitude: pickup.lat, longitude: pickup.lng }} title="Pickup" pinColor={c.ink} /> : null}
        {dest ? <Marker coordinate={{ latitude: dest.lat, longitude: dest.lng }} title={dest.address} pinColor={c.acc} /> : null}
      </MapView>
      <Screen>
        <T v="ey">{me?.full_name ? `Hello, ${me.full_name.split(' ')[0]}` : 'Hello'}</T>
        <T v="h2">{tr('ride.whereTo')}</T>
        {!dest ? (
          <Card>
            <T v="xs">Say or type where you are going</T>
            <Input placeholder='e.g. "Sandton City, stop at Rosebank first"' value={say} onChangeText={setSay} onSubmitEditing={understand} returnKeyType="go" />
            {say.trim().length > 2 ? <Button title="Find it" kind="acc" onPress={understand} /> : null}
          </Card>
        ) : null}
        <Card>
          <T v="xs">Pickup</T>
          <T v="h3">{pickup?.address ?? 'Finding your location…'}</T>
          <View style={{ height: 1, backgroundColor: c.line }} />
          <T v="xs">Destination</T>
          {stops.map((s, i) => (
            <Row key={i} style={{ justifyContent: 'space-between' }}><T v="sm" style={{ flex: 1 }}>{`Stop ${i + 1}: ${s.address}`}</T><Chip label="Remove" onPress={() => setStops(stops.filter((_, j) => j !== i))} /></Row>
          ))}
          {dest ? <Row style={{ justifyContent: 'space-between' }}><T v="h3" style={{ flex: 1 }}>{dest.address}</T><Chip label="Change" onPress={() => { setDest(null); setStops([]); setQ(''); }} /></Row>
            : <Input placeholder="Search a place" value={q} onChangeText={setQ} />}
          {dest && stops.length < 3 && !adding ? <Chip label={`+ ${tr('ride.addStop')}`} onPress={() => { setAdding(true); setQ(''); }} /> : null}
          {adding ? <Input placeholder="Search the stop" value={q} onChangeText={setQ} autoFocus /> : null}
        </Card>
        {!dest || adding ? results.map((p) => (
          <Card key={p.key} onPress={() => pick(p)}>
            <T v="h3">{p.name}</T><T v="sm">{p.area}</T>
          </Card>
        )) : null}

        {dest && quotes.length ? (
          <>
            <Row style={{ flexWrap: 'wrap' }}>
              <Chip label="Woman driver" on={opt.womenOnly} onPress={() => setOpt({ ...opt, womenOnly: !opt.womenOnly })} />
              <Chip label={opt.childSeats ? `${opt.childSeats} child seat${opt.childSeats > 1 ? 's' : ''}` : 'Child seat'} on={opt.childSeats > 0} onPress={() => setOpt({ ...opt, childSeats: (opt.childSeats + 1) % 3 })} />
              <Chip label="Pet" on={opt.pet} onPress={() => setOpt({ ...opt, pet: !opt.pet })} />
              <Chip label="Wait until inside" on={opt.waitUntilInside} onPress={() => setOpt({ ...opt, waitUntilInside: !opt.waitUntilInside })} />
            </Row>
            {chosen && (chosen.safety.pickupZone !== 'green' || chosen.safety.routeCrossesHotspots.length) ? (
              <Alert tone="warn" title={chosen.safety.pickupZone === 'red' ? `Pickup is in a high-risk area: ${chosen.safety.pickupZoneLabel}` : 'Your route passes a reported hotspot'}>
                {chosen.safety.routeCrossesHotspots.join(', ') || chosen.safety.pickupZoneLabel}. FUO watches your trip and will reroute if needed.
              </Alert>
            ) : null}
            {quotes.map((x) => (
              <Pressable key={x.rideClass} onPress={() => setSel(x.rideClass)}
                style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderRadius: radius.xl, backgroundColor: c.pan, borderWidth: sel === x.rideClass ? 2 : 1, borderColor: sel === x.rideClass ? c.ink : c.line }}>
                <Image source={carImages[x.rideClass]} style={{ width: 72, height: 44 }} resizeMode="contain" />
                <View style={{ flex: 1 }}><T v="h3">{x.name}</T><T v="xs">{mins(x.durationS)} trip{x.fixed ? ' · Fixed airport fare' : ''}</T></View>
                <T v="h3">{R(x.totalCents)}</T>
              </Pressable>
            ))}
            <Row style={{ flexWrap: 'wrap' }}>
              {[[0, 'Now'], [30, 'In 30 min'], [60, 'In 1 hour'], [120, 'In 2 hours']].map(([m, l]) => <Chip key={m} label={l as string} on={when === m} onPress={() => setWhen(m as number)} />)}
            </Row>
            <Row style={{ flexWrap: 'wrap' }}>
              <Chip label={tr('ride.forSomeone')} on={!!forWho} onPress={() => setForWho(forWho ? null : { name: '', phone: '' })} />
              <Chip label={tr('ride.split')} on={!!split} onPress={() => setSplit(split ? null : [''])} />
              {orgs.length ? <Chip label={orgId ? orgs.find((o) => o.id === orgId)?.name ?? tr('ride.company') : tr('ride.company')} on={!!orgId}
                onPress={() => { setOrgId(orgId ? null : orgs[0].id); setSplit(null); }} /> : null}
            </Row>
            {forWho ? (
              <Card>
                <T v="xs">Who is riding? They get the driver details and PIN by SMS.</T>
                <Input placeholder="Their name" value={forWho.name} onChangeText={(x) => setForWho({ ...forWho, name: x })} />
                <Input placeholder="Their phone number" keyboardType="phone-pad" value={forWho.phone} onChangeText={(x) => setForWho({ ...forWho, phone: x })} />
              </Card>
            ) : null}
            {split ? (
              <Card>
                <T v="xs">Each person gets an SMS to pay their share after the trip. You pay only yours.</T>
                {split.map((ph, i) => <Input key={i} placeholder={`Friend ${i + 1} phone number`} keyboardType="phone-pad" value={ph} onChangeText={(x) => setSplit(split.map((y, j) => (j === i ? x : y)))} />)}
                {split.length < 4 ? <Chip label="+ Another person" onPress={() => setSplit([...split, ''])} /> : null}
                {chosen ? <T v="sm">{`About ${R(Math.round(chosen.totalCents / (split.filter(Boolean).length + 1)))} each`}</T> : null}
              </Card>
            ) : null}
            {atAirport ? <Input label="Flight number (we track it and wait if it is late)" placeholder="e.g. FA 205" autoCapitalize="characters" value={flight} onChangeText={setFlight} /> : null}
            {sel === 'dmc' ? (
              <Card>
                <T v="h3">Your car</T>
                <T v="xs">A vetted FUO driver drives your car; a support partner follows to take them back.</T>
                <Input placeholder="Make and model" value={dmc.car} onChangeText={(x) => setDmc({ ...dmc, car: x })} />
                <Input placeholder="Registration" autoCapitalize="characters" value={dmc.registration} onChangeText={(x) => setDmc({ ...dmc, registration: x })} />
                <Row><Chip label="Automatic" on={dmc.gearbox === 'automatic'} onPress={() => setDmc({ ...dmc, gearbox: 'automatic' })} /><Chip label="Manual" on={dmc.gearbox === 'manual'} onPress={() => setDmc({ ...dmc, gearbox: 'manual' })} /></Row>
              </Card>
            ) : null}
            {chosen ? <T v="xs">{`Price is locked for 10 minutes. FUO keeps ${chosen.commission.platformFeeBps / 100}% of the fare; your driver gets ${R(chosen.commission.driverCents)}.`}</T> : null}
            <Button title={`${when ? 'Schedule' : 'Choose'} ${chosen?.name ?? ''}`} right={chosen ? R(chosen.totalCents) : undefined} onPress={book} busy={busy}
              disabled={!chosen || (sel === 'dmc' && (dmc.car.length < 2 || dmc.registration.length < 4))} />
          </>
        ) : null}
        {err ? <Alert tone="sos" title={err} /> : null}
      </Screen>
      <NavBar />
    </View>
  );
}
