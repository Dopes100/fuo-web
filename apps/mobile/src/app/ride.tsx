/**
 * Booking (prototype passenger "Ride" tab): full-screen map with a sheet on top.
 * Pickup and destination can each be set by search, by "my location", or by moving the map under a pin,
 * so a rider can check prices anywhere (for example in Cape Town while standing in Johannesburg).
 * Then: class list with prices → options → book.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Image, View, Pressable, useWindowDimensions } from 'react-native';
import MapView, { Marker } from 'react-native-maps';
import * as Location from 'expo-location';
import { router, useFocusEffect } from 'expo-router';
import { api, Quote, Stop } from '../api';
import { useSession } from '../session';
import { carImages, font, radius, space, useTheme } from '../theme';
import { T, Input, Button, Card, Row, Chip, Alert, errMsg } from '../ui';
import { NavBar } from '../nav';
import { MapSheet, MapButton, CentrePin, Snap } from '../mapsheet';
import { R, mins } from '../money';
import { useT } from '../i18n';

const JHB = { lat: -26.1076, lng: 28.0567 };
type Field = 'pickup' | 'dest' | 'stop';
type Found = Stop & { key: string; name: string; area: string; source: 'fuo' | 'map' };

/** "Shop 4, Main Road, Claremont" from the phone's address lookup. */
function label(a?: Location.LocationGeocodedAddress | null) {
  if (!a) return '';
  const street = [a.streetNumber, a.street].filter(Boolean).join(' ');
  const parts = [a.name && a.name !== a.streetNumber && a.name !== street ? a.name : null, street || null, a.district ?? a.subregion ?? a.city];
  return [...new Set(parts.filter(Boolean) as string[])].slice(0, 3).join(', ');
}
/** Straight-line distance in km (to list search results nearest first). */
function km(a: { lat: number; lng: number }, b: { latitude: number; longitude: number }) {
  const r = Math.PI / 180, dLat = (b.latitude - a.lat) * r, dLng = (b.longitude - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.latitude * r) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
async function addressOf(lat: number, lng: number, fallback = 'Pinned location') {
  try { return label((await Location.reverseGeocodeAsync({ latitude: lat, longitude: lng }))[0]) || fallback; }
  catch { return fallback; }   // e.g. the browser preview, which has no address lookup
}

export default function Ride() {
  const { me } = useSession();
  const { c } = useTheme();
  const win = useWindowDimensions();
  const tr = useT();
  const map = useRef<MapView>(null);
  const [mapW, setMapW] = useState(win.width);
  const [mapH, setMapH] = useState(win.height);

  const [pickup, setPickup] = useState<Stop | null>(null);
  const [dest, setDest] = useState<Stop | null>(null);
  const [stops, setStops] = useState<Stop[]>([]);          // up to 3 stops between pickup and destination
  const [gps, setGps] = useState<'asking' | 'ok' | 'off'>('asking');
  const [snap, setSnap] = useState<Snap>('half');
  const [editing, setEditing] = useState<Field | null>(null);        // searching for this field
  const [picking, setPickingState] = useState<Field | null>(null);   // choosing this field by moving the map
  const pickingRef = useRef<Field | null>(null);
  const setPicking = (f: Field | null) => { pickingRef.current = f; setPickingState(f); };
  const [centre, setCentre] = useState<Stop | null>(null);           // what is under the pin while picking
  const [say, setSay] = useState('');
  const [when, setWhen] = useState<number>(0);              // minutes from now; 0 = now
  const [forWho, setForWho] = useState<{ name: string; phone: string } | null>(null);
  const [split, setSplit] = useState<string[] | null>(null);
  const [orgs, setOrgs] = useState<any[]>([]);
  const [orgId, setOrgId] = useState<string | null>(null);
  const [flight, setFlight] = useState('');
  const [dmc, setDmc] = useState({ car: '', registration: '', gearbox: 'automatic' as 'automatic' | 'manual' });
  const [escort, setEscort] = useState({ car: '', registration: '', vehicles: 1 });   // FUO VIP Escort: R2,000 base + R45/km per escort vehicle
  const [q, setQ] = useState('');
  const nearRef = useRef<{ lat: number; lng: number } | null>(null);   // search results nearest to this point first
  const [results, setResults] = useState<Found[]>([]);
  const [searching, setSearching] = useState(false);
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

  /** Pickup = where the phone is. Only a starting point: the rider can change it. */
  const locateMe = useCallback(async (andSet = true) => {
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') { setGps('off'); return null; }
      const p = await Location.getCurrentPositionAsync({});
      const s = { lat: p.coords.latitude, lng: p.coords.longitude, address: await addressOf(p.coords.latitude, p.coords.longitude, 'Your current location') };
      setGps('ok');
      if (!nearRef.current) nearRef.current = { lat: s.lat, lng: s.lng };
      if (andSet) setPickup(s);
      return s;
    } catch { setGps('off'); return null; }
  }, []);
  useEffect(() => { locateMe(); }, [locateMe]);
  useEffect(() => { nearRef.current = (editing === 'pickup' ? null : pickup) ?? nearRef.current ?? pickup; }, [pickup, editing]);

  // Search: FUO's own places first (with landmarks and airports), then the phone's map search for any address.
  useEffect(() => {
    if (!editing) return;
    const text = q.trim();
    const id = setTimeout(async () => {
      setSearching(true);
      const fuo: Found[] = await api<any[]>('GET', `/v1/places?q=${encodeURIComponent(text)}`)
        .then((r) => r.map((p) => ({ key: p.key, name: p.name, area: p.area, lat: p.lat, lng: p.lng, address: p.name, source: 'fuo' as const }))).catch(() => []);
      let phone: Found[] = [];
      if (text.length >= 3 && fuo.length < 4) {
        try {
          // The whole world map: no country is added to the search. Places closest to the rider come first.
          const ref = nearRef.current;
          const hits = (await Location.geocodeAsync(text))
            .sort((a, b) => (ref ? km(ref, a) - km(ref, b) : 0)).slice(0, 5);
          phone = await Promise.all(hits.map(async (h, i) => {
            const a = (await Location.reverseGeocodeAsync({ latitude: h.latitude, longitude: h.longitude }).catch(() => []))[0];
            const name = label(a) || text;
            return { key: `map-${i}-${h.latitude.toFixed(5)}`, name, area: [a?.city, a?.region, a?.country].filter(Boolean).join(', '), lat: h.latitude, lng: h.longitude, address: name, source: 'map' as const };
          }));
        } catch { /* no address search on this device (e.g. browser preview) */ }
      }
      setResults([...fuo, ...phone.filter((p) => !fuo.some((f) => Math.abs(f.lat - p.lat) < 0.002 && Math.abs(f.lng - p.lng) < 0.002))]);
      setSearching(false);
    }, 300);
    return () => clearTimeout(id);
  }, [q, editing]);

  useEffect(() => {
    if (!pickup || !dest) { setQuotes([]); return; }
    setErr('');
    api<Quote[]>('POST', '/v1/quotes/all', { stops: [pickup, ...stops, dest], options: { ...opt, escortVehicles: escort.vehicles } }).then(setQuotes).catch((e) => setErr(errMsg(e)));
  }, [pickup, dest, stops, opt, escort.vehicles]);

  // Keep the whole route in view above the sheet. The rider can still pan and pinch freely afterwards.
  const sheetShown = { peek: 190, half: Math.round(mapH * 0.52), full: mapH - 48 }[snap];
  useEffect(() => {
    if (picking) return;
    const pts = [pickup, ...stops, dest].filter(Boolean) as Stop[];
    if (pts.length >= 2) map.current?.fitToCoordinates(pts.map((p) => ({ latitude: p.lat, longitude: p.lng })),
      { edgePadding: { top: 90, right: 60, bottom: Math.min(sheetShown, mapH * 0.6) + 40, left: 60 }, animated: true });
    else if (pts.length === 1) map.current?.animateToRegion({ latitude: pts[0].lat, longitude: pts[0].lng, latitudeDelta: 0.03, longitudeDelta: 0.03 }, 400);
  }, [pickup, dest, stops]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (f: Field, s: Stop) => {
    if (f === 'pickup') setPickup(s);
    else if (f === 'dest') setDest(s);
    else setStops((l) => [...l, s].slice(0, 3));
  };
  const startSearch = (f: Field) => { setEditing(f); setPicking(null); setQ(''); setResults([]); setSnap('full'); };
  const chooseResult = (p: Found) => { if (editing) set(editing, { lat: p.lat, lng: p.lng, address: p.name }); setEditing(null); setQ(''); setSnap('half'); };

  /** Choose on the map: lower the sheet, show a pin in the middle, the rider moves the map under it. */
  const startPicking = (f: Field) => {
    const from = (f === 'pickup' ? pickup : f === 'dest' ? dest : null) ?? dest ?? pickup ?? { ...JHB, address: '' };
    setEditing(null); setPicking(f); setCentre(null); setSnap('peek');
    const r = { latitude: from.lat, longitude: from.lng, latitudeDelta: 0.012, longitudeDelta: 0.012 };
    map.current?.animateToRegion(r, 350);
    setTimeout(() => { if (pickingRef.current === f) onMoved(r); }, 500);   // in case the map was already there and reports no move
  };
  const pinPoint = () => ({ x: mapW / 2, y: (mapH - 190) / 2 });   // middle of the map area above the lowered sheet
  const lookup = useRef(0);
  const onMoved = async (r: { latitude: number; longitude: number }) => {
    if (!pickingRef.current) return;
    const n = ++lookup.current;
    let at = { latitude: r.latitude, longitude: r.longitude };
    try { at = (await map.current?.coordinateForPoint(pinPoint())) ?? at; } catch { /* keep the map centre */ }
    setCentre({ lat: at.latitude, lng: at.longitude, address: '' });
    const address = await addressOf(at.latitude, at.longitude);
    if (n === lookup.current) setCentre({ lat: at.latitude, lng: at.longitude, address });
  };
  const confirmPin = () => {
    if (!picking || !centre) return;
    set(picking, { ...centre, address: centre.address || 'Pinned location' });
    setPicking(null); setCentre(null); setSnap('half');
  };

  // Voice or typed request ("Sandton City via Rosebank, premium"). On phones the keyboard's microphone dictates into this box.
  const understand = async () => {
    setErr('');
    try {
      const r = await api('POST', '/v1/places/match', { text: say, near: pickup ? { lat: pickup.lat, lng: pickup.lng } : null });
      const top = (l: any[]) => (l?.[0] ? { lat: l[0].lat, lng: l[0].lng, address: l[0].name } : null);
      if (!r.destination?.length) { setErr('We did not catch the destination. Try the place name, e.g. "Sandton City", or search below.'); return; }
      setDest(top(r.destination)); setStops(r.stops.map(top).filter(Boolean).slice(0, 3));
      if (r.pickup?.length) setPickup(top(r.pickup));
      if (r.parsed?.rideClass) setSel(r.parsed.rideClass);
      setSay('');
    } catch (e) { setErr(errMsg(e)); }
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
        escort: sel === 'escort' ? { car: escort.car, registration: escort.registration } : null,
        flight: atAirport && fl ? { number: fl, date: new Date().toISOString().slice(0, 10) } : null,
      });
      router.push(`/trip/${t.id}`);
    }
    catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };

  const fieldName = (f: Field) => (f === 'pickup' ? 'pickup' : f === 'dest' ? 'destination' : 'stop');
  const start = pickup ?? JHB;

  // ---------- pieces of the sheet ----------
  const dot = (kind: Field) => (
    <View style={{ width: 22, alignItems: 'center' }}>
      <View style={kind === 'pickup' ? { width: 12, height: 12, borderRadius: 6, borderWidth: 3, borderColor: c.ink }
        : kind === 'dest' ? { width: 12, height: 12, borderRadius: 3, backgroundColor: c.acc } : { width: 8, height: 8, borderRadius: 4, backgroundColor: c.mut }} />
    </View>
  );
  const line = (kind: Field, title: string, value: string | null, placeholder: string, onPress: () => void, extra?: ReactNode) => (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={`${title}: ${value ?? placeholder}. Tap to change.`}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: space(2), paddingVertical: 10, opacity: pressed ? 0.7 : 1 })}>
      {dot(kind)}
      <View style={{ flex: 1 }}>
        <T v="xs">{title}</T>
        <T v="h3" numberOfLines={1} color={value ? c.ink : c.mut}>{value ?? placeholder}</T>
      </View>
      {extra ?? <T v="sm" color={c.acc} style={{ fontFamily: font.semibold }}>{value ? 'Change' : 'Set'}</T>}
    </Pressable>
  );

  const routeCard = (
    <View style={{ backgroundColor: c.pan, borderRadius: radius.xl, borderWidth: 1, borderColor: c.line, paddingHorizontal: space(3), paddingVertical: space(1) }}>
      {line('pickup', 'Pickup', pickup?.address ?? null, gps === 'asking' ? 'Finding your location…' : 'Set your pickup', () => startSearch('pickup'))}
      {stops.map((s, i) => (
        <View key={i}>
          <View style={{ height: 1, backgroundColor: c.line, marginLeft: 30 }} />
          {line('stop', `Stop ${i + 1}`, s.address, '', () => {}, <Chip label="Remove" onPress={() => setStops(stops.filter((_, j) => j !== i))} />)}
        </View>
      ))}
      <View style={{ height: 1, backgroundColor: c.line, marginLeft: 30 }} />
      {line('dest', 'Destination', dest?.address ?? null, tr('ride.whereTo'), () => startSearch('dest'))}
    </View>
  );

  const pickingHeader = picking ? (
    <>
      <T v="ey">{`Choose your ${fieldName(picking)}`}</T>
      <Row style={{ gap: space(2) }}>
        {dot(picking)}
        <View style={{ flex: 1 }}>
          <T v="h3" numberOfLines={2}>{centre ? centre.address || 'Finding the address…' : 'Move the map to put the pin on the spot'}</T>
          <T v="xs">Drag the map to move it, pinch to zoom in.</T>
        </View>
      </Row>
      <Row>
        <Button title="Cancel" kind="ghost" onPress={() => { setPicking(null); setSnap('half'); }} style={{ flex: 1 }} />
        <Button title={`Set ${fieldName(picking)}`} onPress={confirmPin} disabled={!centre} style={{ flex: 2 }} />
      </Row>
    </>
  ) : null;

  const searchPanel = editing ? (
    <>
      <Row style={{ justifyContent: 'space-between' }}>
        <T v="h2">{editing === 'pickup' ? 'Where should we pick you up?' : editing === 'dest' ? tr('ride.whereTo') : 'Add a stop'}</T>
        <Chip label="Close" onPress={() => { setEditing(null); setSnap('half'); }} />
      </Row>
      <Input placeholder="Search any place, street or city" value={q} onChangeText={setQ} autoFocus returnKeyType="search" />
      <Row style={{ flexWrap: 'wrap' }}>
        {editing === 'pickup' ? <Chip label="◎  Use my current location" onPress={async () => { const s = await locateMe(false); if (s) { setPickup(s); setEditing(null); setSnap('half'); } else setErr('Location is off. Turn it on in Settings, or search or choose on the map.'); }} /> : null}
        <Chip label="📍  Choose on the map" onPress={() => startPicking(editing)} />
      </Row>
      {searching ? <T v="sm">Searching…</T> : null}
      {results.map((p) => (
        <Pressable key={p.key} onPress={() => chooseResult(p)} accessibilityRole="button"
          style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: space(3), paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: c.line, opacity: pressed ? 0.7 : 1 })}>
          <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: c.pan2, alignItems: 'center', justifyContent: 'center' }}>
            <T v="sm">{/airport/i.test(p.name) ? '✈' : p.source === 'map' ? '⌖' : '★'}</T>
          </View>
          <View style={{ flex: 1 }}><T v="h3" numberOfLines={1}>{p.name}</T>{p.area ? <T v="sm" numberOfLines={1}>{p.area}</T> : null}</View>
        </Pressable>
      ))}
      {!searching && q.trim().length >= 3 && !results.length ? (
        <Alert tone="info" title="No match yet">Try a landmark, street, suburb or city (add the country if it is far away), or tap “Choose on the map” and move the pin.</Alert>
      ) : null}
    </>
  ) : null;

  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <View style={{ flex: 1 }} onLayout={(e) => { setMapW(e.nativeEvent.layout.width); setMapH(e.nativeEvent.layout.height); }}>
        <MapSheet
          snap={snap} onSnap={setSnap} peek={190}
          footer={!editing && !picking && dest && chosen ? (
            <Button title={`${when ? 'Schedule' : 'Choose'} ${chosen.name}`} right={R(chosen.totalCents)} onPress={book} busy={busy}
              disabled={(sel === 'dmc' && (dmc.car.length < 2 || dmc.registration.length < 4)) || (sel === 'escort' && (escort.car.length < 2 || escort.registration.length < 4))} />
          ) : null}
          map={
            <MapView ref={map} style={{ flex: 1 }} showsUserLocation={gps === 'ok'} zoomEnabled scrollEnabled rotateEnabled={false} pitchEnabled={false}
              initialRegion={{ latitude: start.lat, longitude: start.lng, latitudeDelta: 0.05, longitudeDelta: 0.05 }}
              onRegionChangeComplete={onMoved}>
              {pickup && picking !== 'pickup' ? <Marker coordinate={{ latitude: pickup.lat, longitude: pickup.lng }} title="Pickup" description={pickup.address} pinColor={c.ink} /> : null}
              {stops.map((s, i) => <Marker key={i} coordinate={{ latitude: s.lat, longitude: s.lng }} title={`Stop ${i + 1}`} description={s.address} pinColor={c.mut} />)}
              {dest && picking !== 'dest' ? <Marker coordinate={{ latitude: dest.lat, longitude: dest.lng }} title="Destination" description={dest.address} pinColor={c.acc} /> : null}
            </MapView>
          }
          overlay={
            <>
              {picking ? <CentrePin color={picking === 'pickup' ? c.ink : c.acc} bottomInset={190} /> : null}
              <MapButton label="Go to my location" style={{ position: 'absolute', right: space(4), top: space(12) }}
                onPress={async () => { const s = await locateMe(false); if (s) map.current?.animateToRegion({ latitude: s.lat, longitude: s.lng, latitudeDelta: 0.012, longitudeDelta: 0.012 }, 400); }}>
                <View style={{ width: 18, height: 18, borderRadius: 9, borderWidth: 2, borderColor: c.ink, alignItems: 'center', justifyContent: 'center' }}>
                  <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.ink }} />
                </View>
              </MapButton>
            </>
          }
          header={picking ? pickingHeader : editing ? null : (
            <>
              <T v="h2">{me?.full_name ? `Hello, ${me.full_name.split(' ')[0]}` : tr('ride.whereTo')}</T>
              {routeCard}
            </>
          )}>
          {editing ? searchPanel : picking ? null : (
            <>
              {gps === 'off' && !pickup ? (
                <Alert tone="info" title="Set your pickup">Location is off, so we can't see where you are. Search for your pickup or choose it on the map. You can also check prices for anywhere on the map this way.</Alert>
              ) : null}
              {!dest ? (
                <Card>
                  <T v="xs">Or say or type the whole trip</T>
                  <Input placeholder='e.g. "Sandton City, stop at Rosebank first"' value={say} onChangeText={setSay} onSubmitEditing={understand} returnKeyType="go" />
                  {say.trim().length > 2 ? <Button title="Find it" kind="acc" onPress={understand} /> : null}
                </Card>
              ) : null}
              {dest && stops.length < 3 ? <Row><Chip label={`+ ${tr('ride.addStop')}`} onPress={() => startSearch('stop')} /></Row> : null}

              {dest && pickup && !quotes.length && !err ? <T v="sm">Getting prices…</T> : null}
              {dest && quotes.length ? (
                <>
                  <T v="ey">Choose a ride</T>
                  {quotes.map((x) => (
                    <Pressable key={x.rideClass} onPress={() => setSel(x.rideClass)} accessibilityRole="radio" accessibilityState={{ selected: sel === x.rideClass }}
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderRadius: radius.xl, backgroundColor: c.pan, borderWidth: sel === x.rideClass ? 2 : 1, borderColor: sel === x.rideClass ? c.ink : c.line }}>
                      <Image source={carImages[x.rideClass]} style={{ width: 72, height: 44 }} resizeMode="contain" />
                      <View style={{ flex: 1 }}><T v="h3">{x.name}</T><T v="xs">{mins(x.durationS)} trip{x.fixed ? ' · Fixed airport fare' : ''}</T></View>
                      <T v="h3">{R(x.totalCents)}</T>
                    </Pressable>
                  ))}
                  {chosen && (chosen.safety.pickupZone !== 'green' || chosen.safety.routeCrossesHotspots.length) ? (
                    <Alert tone="warn" title={chosen.safety.pickupZone === 'red' ? `Pickup is in a high-risk area: ${chosen.safety.pickupZoneLabel}` : 'Your route passes a reported hotspot'}>
                      {chosen.safety.routeCrossesHotspots.join(', ') || chosen.safety.pickupZoneLabel}. FUO watches your trip and will reroute if needed.
                    </Alert>
                  ) : null}
                  <T v="ey">Options</T>
                  <Row style={{ flexWrap: 'wrap' }}>
                    <Chip label="Woman driver" on={opt.womenOnly} onPress={() => setOpt({ ...opt, womenOnly: !opt.womenOnly })} />
                    <Chip label={opt.childSeats ? `${opt.childSeats} child seat${opt.childSeats > 1 ? 's' : ''}` : 'Child seat'} on={opt.childSeats > 0} onPress={() => setOpt({ ...opt, childSeats: (opt.childSeats + 1) % 3 })} />
                    <Chip label="Pet" on={opt.pet} onPress={() => setOpt({ ...opt, pet: !opt.pet })} />
                    <Chip label="Wait until inside" on={opt.waitUntilInside} onPress={() => setOpt({ ...opt, waitUntilInside: !opt.waitUntilInside })} />
                  </Row>
                  <T v="ey">When</T>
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
                  {sel === 'escort' ? (
                    <Card>
                      <T v="h3">FUO VIP Escort</T>
                      <T v="xs">You travel in your own car. A FUO escort vehicle follows close behind, from pickup to your door. R2,000 base per booking plus R45/km for each escort vehicle.</T>
                      <Row>{[1, 2, 3].map((n) => <Chip key={n} label={`${n} escort${n > 1 ? 's' : ''}`} on={escort.vehicles === n} onPress={() => setEscort({ ...escort, vehicles: n })} />)}</Row>
                      <Input placeholder="Car we are escorting (make and model)" value={escort.car} onChangeText={(x) => setEscort({ ...escort, car: x })} />
                      <Input placeholder="Registration" autoCapitalize="characters" value={escort.registration} onChangeText={(x) => setEscort({ ...escort, registration: x })} />
                    </Card>
                  ) : null}
                  {chosen ? <T v="xs">{`Price is locked for 10 minutes. FUO keeps ${chosen.commission.platformFeeBps / 100}% of the fare; your driver gets ${R(chosen.commission.driverCents)}.`}</T> : null}
                </>
              ) : null}
            </>
          )}
          {err ? <Alert tone="sos" title={err} /> : null}
        </MapSheet>
      </View>
      <NavBar />
    </View>
  );
}
