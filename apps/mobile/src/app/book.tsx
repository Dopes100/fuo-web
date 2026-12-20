/**
 * Booking flow (prototype: search panel → map with the car list).
 *   1. "Set pickup location" (Current location first, search, or choose on the map)
 *   2. "Set destination"
 *   3. The map with a small back button and SOS on top, and the cars with prices below.
 * Opened from Home ("Let's go", the mic) or from Special services (?service=exec etc.), which shows only that service.
 * Quick options in step 1 and 2: Plan my trips, Courier my package, Trip for someone.
 */
import { PromoField } from '../promo';
import { useRewards, RewardCreditRow } from '../rewards';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Image, View, Pressable, Text, useWindowDimensions } from 'react-native';
import MapView, { Marker, Polyline } from 'react-native-maps';
import * as Location from 'expo-location';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { api, Quote, Stop } from '../api';
import type { RouteChoice } from '../api';
import { RoutePicker, RouteOption as RLOption } from '../routelock';
import { useSession } from '../session';
import { font, homeImages, listCarImages, PARCEL, radius, space, useTheme } from '../theme';
import { T, Input, Button, Card, Row, Chip, Alert, errMsg } from '../ui';
import { NavBar } from '../nav';
import { MapSheet, CentrePin, Snap } from '../mapsheet';
import { R, mins, km as kmText } from '../money';
import { useT } from '../i18n';
import { SosPill } from '../sos';
import { WomenOnlyNotice, isWoman } from '../women';
import { ParcelSheet, ParcelContact, parcelReady } from '../parcel';
import { VipPanel, VipOptions, VipQuote, defaultVip, cleanVip, ownCar } from '../vip';

const JHB = { lat: -26.1076, lng: 28.0567 };
const VEHICLE_SERVICES = ['dmc', 'exec', 'escort'];
const RIDES = ['saver', 'economy', 'premium'];
type Field = 'pickup' | 'dest' | 'stop';
type Found = Stop & { key: string; name: string; area: string; source: 'fuo' | 'map' };

function label(a?: Location.LocationGeocodedAddress | null) {
  if (!a) return '';
  const street = [a.streetNumber, a.street].filter(Boolean).join(' ');
  const parts = [a.name && a.name !== a.streetNumber && a.name !== street ? a.name : null, street || null, a.district ?? a.subregion ?? a.city];
  return [...new Set(parts.filter(Boolean) as string[])].slice(0, 3).join(', ');
}
function km(a: { lat: number; lng: number }, b: { latitude: number; longitude: number }) {
  const r = Math.PI / 180, dLat = (b.latitude - a.lat) * r, dLng = (b.longitude - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.latitude * r) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
async function addressOf(lat: number, lng: number, fallback = 'Pinned location') {
  try { return label((await Location.reverseGeocodeAsync({ latitude: lat, longitude: lng }))[0]) || fallback; }
  catch { return fallback; }
}
/** Arrival clock time for a trip of durationS from now, e.g. 21:31. */
function arrivalClock(durationS: number) {
  const d = new Date(Date.now() + durationS * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
/** Minutes from now until 08:00 tomorrow ("Plan my trips" starts on tomorrow, like the prototype). */
function tomorrowMorning() {
  const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(8, 0, 0, 0);
  return Math.round((d.getTime() - Date.now()) / 60000);
}

export default function Book() {
  const { me, reload } = useSession();
  const { c } = useTheme();
  const win = useWindowDimensions();
  const inset = useSafeAreaInsets();
  const tr = useT();
  const params = useLocalSearchParams<{ service?: string; voice?: string }>();
  const service = typeof params.service === 'string' ? params.service : '';
  const map = useRef<MapView>(null);
  const [mapW, setMapW] = useState(win.width);
  const [mapH, setMapH] = useState(win.height);

  const [pickup, setPickup] = useState<Stop | null>(null);
  const [here, setHere] = useState<Stop | null>(null);                 // the phone's location: offered first as "Current location"
  const [dest, setDest] = useState<Stop | null>(null);
  const [stops, setStops] = useState<Stop[]>([]);
  const [gps, setGps] = useState<'asking' | 'ok' | 'off'>('asking');
  const [snap, setSnap] = useState<Snap>('full');
  // Step 1 opens straight away. Voice skips to "where to": the pickup is where the phone is (changeable afterwards).
  const [editing, setEditing] = useState<Field | null>(params.voice ? 'dest' : 'pickup');
  const [picking, setPickingState] = useState<Field | null>(null);
  const pickingRef = useRef<Field | null>(null);
  const setPicking = (f: Field | null) => { pickingRef.current = f; setPickingState(f); };
  const [centre, setCentre] = useState<Stop | null>(null);
  const [say, setSay] = useState('');
  const [when, setWhen] = useState<number>(0);
  const [forWho, setForWho] = useState<{ name: string; phone: string } | null>(null);
  const [split, setSplit] = useState<string[] | null>(null);
  const [orgs, setOrgs] = useState<any[]>([]);
  const [orgId, setOrgId] = useState<string | null>(null);
  const [flight, setFlight] = useState('');
  const [dmc, setDmc] = useState({ car: '', registration: '', gearbox: 'automatic' as 'automatic' | 'manual' });
  const [escort, setEscort] = useState({ car: '', registration: '', vehicles: 1 });
  const [vip, setVip] = useState<VipOptions>(defaultVip());
  const [vipQuote, setVipQuote] = useState<(Quote & { vip?: VipQuote }) | null>(null);
  const [vipErr, setVipErr] = useState('');
  const [q, setQ] = useState('');
  const [promo, setPromo] = useState<string | null>(null);
  const [promoOff, setPromoOff] = useState(0);
  // Founding Rider reward credit, once unlocked: used for this ride unless the rider turns it off. The server decides
  // how much is set aside when the ride is booked; the card or FUO Wallet covers the rest.
  const rewards = useRewards();
  const [useCredit, setUseCredit] = useState(true);
  const nearRef = useRef<{ lat: number; lng: number } | null>(null);
  const [results, setResults] = useState<Found[]>([]);
  const [searching, setSearching] = useState(false);
  const [quotes, setQuotes] = useState<Quote[]>([]);
  const [sel, setSel] = useState(VEHICLE_SERVICES.includes(service) ? service : 'saver');
  const [parcel, setParcel] = useState(false);
  const [pc, setPc] = useState<ParcelContact | null>(null);   // the receiver (sending) or sender (receiving)
  const [pcOpen, setPcOpen] = useState(false);
  const [more, setMore] = useState(false);
  const [showOpts, setShowOpts] = useState(false);
  const [opt, setOpt] = useState({ womenOnly: service === 'women', childSeats: 0, pet: service === 'pets', assist: service === 'assist', waitUntilInside: true });
  const [noWomen, setNoWomen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [routeChoice, setRouteChoice] = useState<RouteChoice>('fastest');   // route lock: set to the recommended road once the roads load
  const [roads, setRoads] = useState<RLOption[]>([]);
  const [err, setErr] = useState('');
  const [heard, setHeard] = useState('');
  const [bookErr, setBookErr] = useState<{ code: string; msg: string; tripId?: string } | null>(null);   // shown right above the button
  const [pm, setPm] = useState<PayMethods>(null);   // the card or wallet shown on the payment line
  useFocusEffect(useCallback(() => { api<any>('GET', '/v1/me/payment-methods').then(setPm).catch(() => {}); }, []));
  useEffect(() => { setBookErr(null); }, [sel, when, opt]);

  useEffect(() => { api<any[]>('GET', '/v1/me/orgs').then(setOrgs).catch(() => {}); }, []);
  useEffect(() => { if (me) setOpt((o) => ({ ...o, waitUntilInside: me.wait_until_inside, womenOnly: service === 'women' || (me.women_only_pref && isWoman(me)) })); }, [me]); // eslint-disable-line react-hooks/exhaustive-deps
  // A man can't reach FUO Women by a link either.
  useEffect(() => { if (me && service === 'women' && !isWoman(me)) { setNoWomen(true); setOpt((o) => ({ ...o, womenOnly: false })); } }, [me, service]);

  const locateMe = useCallback(async () => {
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') { setGps('off'); return null; }
      const p = await Location.getCurrentPositionAsync({});
      const s = { lat: p.coords.latitude, lng: p.coords.longitude, address: await addressOf(p.coords.latitude, p.coords.longitude, 'Your current location') };
      setGps('ok'); setHere(s);
      if (!nearRef.current) nearRef.current = { lat: s.lat, lng: s.lng };
      return s;
    } catch { setGps('off'); return null; }
  }, []);
  useEffect(() => { locateMe(); }, [locateMe]);
  useEffect(() => { nearRef.current = (editing === 'pickup' ? null : pickup) ?? nearRef.current ?? here; }, [pickup, editing, here]);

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
          const ref = nearRef.current;
          const hits = (await Location.geocodeAsync(text)).sort((a, b) => (ref ? km(ref, a) - km(ref, b) : 0)).slice(0, 5);
          phone = await Promise.all(hits.map(async (h, i) => {
            const a = (await Location.reverseGeocodeAsync({ latitude: h.latitude, longitude: h.longitude }).catch(() => []))[0];
            const name = label(a) || text;
            return { key: `map-${i}-${h.latitude.toFixed(5)}`, name, area: [a?.city, a?.region, a?.country].filter(Boolean).join(', '), lat: h.latitude, lng: h.longitude, address: name, source: 'map' as const };
          }));
        } catch { /* no address search on this device (e.g. browser preview) */ }
      }
      const other = editing === 'pickup' ? dest : pickup;   // don't offer the other end of the trip again
      setResults([...fuo, ...phone.filter((p) => !fuo.some((f) => Math.abs(f.lat - p.lat) < 0.002 && Math.abs(f.lng - p.lng) < 0.002))]
        .filter((p) => !other || Math.abs(p.lat - other.lat) > 0.0005 || Math.abs(p.lng - other.lng) > 0.0005));
      setSearching(false);
    }, 250);
    return () => clearTimeout(id);
  }, [q, editing]); // eslint-disable-line react-hooks/exhaustive-deps

  // Upfront prices are valid for 2 minutes on the server: ask again quietly before they run out.
  const [priceRound, setPriceRound] = useState(0);
  useEffect(() => {
    if (!pickup || !dest) { setQuotes([]); return; }
    setErr('');
    api<Quote[]>('POST', '/v1/quotes/all', { stops: [pickup, ...stops, dest], options: { ...opt, escortVehicles: escort.vehicles }, deviceLocation: here ? { lat: here.lat, lng: here.lng } : null })
      .then(setQuotes).catch((e) => setErr(errMsg(e)));
  }, [pickup, dest, stops, opt, escort.vehicles, priceRound]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const exp = quotes[0]?.expiresAt ? Date.parse(quotes[0].expiresAt) : 0;
    if (!exp) return;
    const id = setTimeout(() => setPriceRound((n) => n + 1), Math.max(5000, exp - Date.now() - 15000));
    return () => clearTimeout(id);
  }, [quotes]);
  // FUO VIP: the server prices every choice in the panel (POST /v1/quotes with options.vip).
  useEffect(() => {
    if (sel !== 'escort' || !pickup || !dest) { setVipQuote(null); return; }
    setVipErr('');
    const id = setTimeout(() => {
      api<Quote & { vip?: VipQuote }>('POST', '/v1/quotes', { rideClass: 'escort', stops: [pickup, ...stops, dest], options: { ...opt, vip: cleanVip(vip) } })
        .then(setVipQuote).catch((e) => { setVipQuote(null); setVipErr(errMsg(e)); });
    }, 250);
    return () => clearTimeout(id);
  }, [sel, pickup, dest, stops, opt, vip]);

  const sheetShown = { peek: 190, half: Math.round(mapH * 0.55), full: mapH - 48 }[snap];
  useEffect(() => {
    if (picking) return;
    const pts = [pickup, ...stops, dest].filter(Boolean) as Stop[];
    if (pts.length >= 2) map.current?.fitToCoordinates(pts.map((p) => ({ latitude: p.lat, longitude: p.lng })),
      { edgePadding: { top: 100, right: 60, bottom: Math.min(sheetShown, mapH * 0.6) + 40, left: 60 }, animated: true });
    else if (pts.length === 1) map.current?.animateToRegion({ latitude: pts[0].lat, longitude: pts[0].lng, latitudeDelta: 0.03, longitudeDelta: 0.03 }, 400);
  }, [pickup, dest, stops]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Choosing a place moves the flow on: pickup → destination → cars. */
  const set = (f: Field, s: Stop) => {
    if (f === 'pickup') { setPickup(s); if (!dest) { startSearch('dest'); return; } }
    else if (f === 'dest') setDest(s);
    else setStops((l) => [...l, s].slice(0, 3));
    setEditing(null); setQ(''); setSnap('half');
  };
  function startSearch(f: Field) { setEditing(f); setPicking(null); setQ(''); setResults([]); setSnap('full'); }
  const closeSearch = () => {
    if (!pickup || !dest) { router.canGoBack() ? router.back() : router.replace('/ride'); return; }   // nothing booked yet: back where you came from
    setEditing(null); setSnap('half');
  };
  const chooseResult = (p: Found) => { if (editing) set(editing, { lat: p.lat, lng: p.lng, address: p.name }); };

  const startPicking = (f: Field) => {
    const from = (f === 'pickup' ? pickup : f === 'dest' ? dest : null) ?? dest ?? pickup ?? here ?? { ...JHB, address: '' };
    setEditing(null); setPicking(f); setCentre(null); setSnap('peek');
    const r = { latitude: from.lat, longitude: from.lng, latitudeDelta: 0.012, longitudeDelta: 0.012 };
    map.current?.animateToRegion(r, 350);
    setTimeout(() => { if (pickingRef.current === f) onMoved(r); }, 500);
  };
  const pinPoint = () => ({ x: mapW / 2, y: (mapH - 190) / 2 });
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
    const f = picking; setPicking(null); setCentre(null);
    set(f, { ...centre, address: centre.address || 'Pinned location' });
  };

  const understand = async () => {
    setErr(''); setHeard('');
    try {
      const r = await api('POST', '/v1/places/match', { text: say, near: (pickup ?? here) ? { lat: (pickup ?? here)!.lat, lng: (pickup ?? here)!.lng } : null });
      const top = (l: any[]) => (l?.[0] ? { lat: l[0].lat, lng: l[0].lng, address: l[0].name } : null);
      if (!r.destination?.length) {
        // Understood the place but it is not in our list: search for what was heard ("Ndoda kwenda kwa Harare" -> "Harare").
        if (r.parsed?.destination) { setQ(r.parsed.destination); setSay(''); setHeard(`We heard "${r.parsed.destination}". Choose it from the list below.`); return; }
        setErr('We did not catch the destination. Try the place name, e.g. "Sandton City", or search above.'); return;
      }
      if (r.pickup?.length) setPickup(top(r.pickup)); else if (!pickup && here) setPickup(here);
      setStops(r.stops.map(top).filter(Boolean).slice(0, 3));
      if (r.parsed?.rideClass) setSel(r.parsed.rideClass);
      setDest(top(r.destination)); setSay(''); setEditing(null); setSnap('half');
    } catch (e) { setErr(errMsg(e)); }
  };

  // ---------- quick options (prototype .wqo) ----------
  const planTrips = () => { setWhen(tomorrowMorning()); setShowOpts(true); };
  const courier = () => {
    if (parcel) { setParcel(false); setPc(null); setSel(VEHICLE_SERVICES.includes(service) ? service : 'saver'); }
    else setPcOpen(true);   // "Sending or receiving?" first
  };
  const forSomeone = () => { setForWho(forWho ? null : { name: '', phone: '' }); setShowOpts(true); };
  const toggleWomen = () => {
    if (!opt.womenOnly && !isWoman(me)) { setNoWomen(true); return; }
    setOpt({ ...opt, womenOnly: !opt.womenOnly });
  };

  // ---------- the car list ----------
  const atAirport = /airport|tambo/i.test(pickup?.address ?? '');
  const shown = useMemo(() => {
    const by = (keys: string[]) => keys.map((k) => quotes.find((x) => x.rideClass === k)).filter(Boolean) as Quote[];
    if (VEHICLE_SERVICES.includes(service) && !parcel) return by([service]);   // the shortcut shows only that service
    if (parcel) return by(PARCEL);
    if (service) return by(RIDES);                                          // FUO Women, Assist, Pets: a normal car, with the service on
    if (more) return quotes.filter((x) => !PARCEL.includes(x.rideClass));
    return by(RIDES.includes(sel) ? RIDES : [...RIDES, sel]);
  }, [quotes, service, parcel, more, sel]);
  const chosen = useMemo(() => (sel === 'escort' ? vipQuote ?? undefined : quotes.find((x) => x.rideClass === sel)), [quotes, sel, vipQuote]);
  const vipNeed = vipQuote?.vip ? (vipQuote.vip.needsQuote.length ? 'quote' : vipQuote.vip.needsApproval.length ? 'approve' : '') : '';
  const vipCarOk = !ownCar(vip) || (escort.car.length >= 2 && escort.registration.length >= 4);
  const cta = chosen ? `${when ? 'Schedule' : PARCEL.includes(sel) ? 'Choose' : "Let's go with"} ${chosen.name}` : '';
  // Reward credit is for rides the rider pays for themselves: not VIP Escort, day hire, company or split rides.
  const credit = rewards.data?.reward?.spendableCents ?? 0;
  const creditOk = credit > 0 && !!chosen && sel !== 'escort' && !(chosen as any)?.hire && !orgId && !split?.length;
  const payCents = chosen ? Math.max(0, chosen.totalCents - (promo ? promoOff : 0)) : 0;
  const creditUse = creditOk && useCredit ? Math.min(credit, payCents) : 0;
  const serviceName = { women: 'FUO Women · woman driver', assist: 'FUO Assist · help in and out', pets: 'FUO Pets · +R25' }[service as 'women'];

  const book = async (vipMode?: 'now' | 'scheduled' | 'quote') => {
    if (!chosen) return;
    if (vipMode === 'scheduled' && !when) { setShowOpts(true); setBookErr({ code: 'when', msg: 'Choose when you leave under Options, then tap Schedule for Later' }); return; }
    if (opt.womenOnly && !isWoman(me)) { setNoWomen(true); return; }
    // First ride: verify identity. The booking on this screen stays as it is; the rider comes back to it.
    if (me && me.canBook === false) {
      if (me.accountState === 'profile_incomplete') { router.push('/about-you'); return; }
      if (me.accountState === 'pending_manual_review') { setBookErr({ code: 'verification_pending', msg: 'A FUO agent is checking your documents. You can book as soon as you’re verified.' }); return; }
      if (me.accountState === 'account_suspended') { setBookErr({ code: 'account_blocked', msg: 'This account is suspended. Contact FUO Support.' }); return; }
      router.push('/verify-identity?from=book'); return;
    }
    const isParcel = PARCEL.includes(sel);
    if (isParcel && !parcelReady(pc)) { setPcOpen(true); return; }
    // A price that is about to run out is refreshed first: the rider confirms the price they see.
    if (chosen.expiresAt && Date.parse(chosen.expiresAt) - Date.now() < 5000) {
      setPriceRound((n) => n + 1);
      setBookErr({ code: 'quote_expired', msg: 'Prices were updated. Check the price and tap again.' });
      return;
    }
    setBusy(true); setErr(''); setBookErr(null);
    try {
      const scheduledFor = (vipMode === 'now' ? 0 : when) ? new Date(Math.ceil((Date.now() + when * 60000) / 300000) * 300000).toISOString() : null;
      const fl = flight.trim().replace(/\s/g, '').toUpperCase();
      const t = await api('POST', '/v1/trips', {
        quoteId: chosen.quoteId, scheduledFor, bookedFor: forWho?.name && forWho.phone ? forWho : null, orgId,
        splitWith: split?.filter((x) => x.replace(/\D/g, '').length >= 9), dmc: sel === 'dmc' ? dmc : null,
        escort: sel === 'escort' && ownCar(vip) ? { car: escort.car, registration: escort.registration } : null,
        ...(sel === 'escort' && vipMode ? { vipMode } : {}),
        flight: atAirport && fl ? { number: fl, date: new Date().toISOString().slice(0, 10) } : null,
        parcel: isParcel ? pc : null,
        routeChoice,
        ...(promo ? { promoCode: promo } : {}),
        ...(creditOk && useCredit ? { useReward: true } : {}),
      });
      router.replace(`/trip/${t.id}`);
    }
    catch (e) {
      const code = (e as any)?.code ?? 'error';
      if (code === 'quote_expired' || code === 'quote_invalid') setPriceRound((n) => n + 1);
      if (code === 'identity_required' || code === 'reverification_required') { reload().catch(() => {}); router.push('/verify-identity?from=book'); }
      setBookErr({ code, msg: code === 'quote_expired' || code === 'quote_invalid' ? 'Prices were updated. Check the price and tap again.' : errMsg(e), tripId: (e as any)?.details?.tripId });
    } finally { setBusy(false); }
  };

  const start = pickup ?? here ?? JHB;
  const fieldName = (f: Field) => (f === 'pickup' ? 'pickup' : f === 'dest' ? 'destination' : 'stop');

  // ---------- step 1 and 2: search ----------
  const row = (key: string, icon: string, title: string, sub: string | null, onPress: () => void, strong = false) => (
    <Pressable key={key} onPress={onPress} accessibilityRole="button"
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: space(3), paddingVertical: 11, borderBottomWidth: 1, borderBottomColor: c.line, opacity: pressed ? 0.7 : 1 })}>
      <View style={{ width: 34, height: 34, borderRadius: 17, backgroundColor: strong ? '#2f7cf622' : c.pan2, alignItems: 'center', justifyContent: 'center' }}>
        <Text style={{ color: strong ? '#2f7cf6' : c.mut, fontSize: 14 }}>{icon}</Text>
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 14 }} numberOfLines={1}>{title}</Text>
        {sub ? <Text style={{ color: c.mut, fontFamily: font.regular, fontSize: 12 }} numberOfLines={1}>{sub}</Text> : null}
      </View>
    </Pressable>
  );
  const quick = (key: string, img: number, text: string, on: boolean, onPress: () => void) => (
    <Pressable key={key} onPress={onPress} accessibilityRole="button" accessibilityState={{ selected: on }}
      style={({ pressed }) => ({ flex: 1, height: 42, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 8, borderRadius: radius.md,
        backgroundColor: on ? c.ink : c.pan, borderWidth: 1, borderColor: on ? c.ink : c.line, opacity: pressed ? 0.85 : 1 })}>
      <Image source={img} style={{ width: 24, height: 24 }} resizeMode="contain" />
      <Text style={{ flex: 1, color: on ? c.bg : c.ink, fontFamily: font.regular, fontSize: 11 }} numberOfLines={2}>{text}</Text>
    </Pressable>
  );
  const title = editing === 'pickup' ? 'Set pickup location' : editing === 'dest' ? 'Set destination' : 'Add a stop';
  const searchPanel = editing ? (
    <>
      <Row style={{ justifyContent: 'space-between' }}>
        <Pressable onPress={closeSearch} accessibilityRole="button" accessibilityLabel="Back"
          style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: c.pan2, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ color: c.ink, fontSize: 18 }}>‹</Text>
        </Pressable>
        <View style={{ flex: 1 }}>
          <T v="h3">{title}</T>
          {service && editing !== 'stop' ? <T v="xs" color={c.acc}>{[...VEHICLE_SERVICES].includes(service) ? { dmc: 'Drive My Car', exec: 'Executive Shuttle', escort: 'FUO VIP Escort' }[service as 'dmc'] : serviceName}</T> : null}
        </View>
      </Row>
      <Input placeholder={editing === 'pickup' ? 'Search pickup' : 'Search any place, street or city'} value={q} onChangeText={setQ} autoFocus={!params.voice} returnKeyType="search" />
      {editing === 'dest' && params.voice ? (
        <Card>
          <T v="xs">Say or type the whole trip, in any language. Tap the microphone on your keyboard to speak.</T>
          <Input placeholder='e.g. "Sandton City, stop at Rosebank first"' value={say} onChangeText={setSay} onSubmitEditing={understand} returnKeyType="go" autoFocus />
          {say.trim().length > 2 ? <Button title="Find it" kind="acc" onPress={understand} /> : null}
        </Card>
      ) : null}
      <View>
        {editing === 'pickup' && here ? row('here', '◉', 'Current location', here.address, () => set('pickup', here), true) : null}
        {editing === 'pickup' && gps === 'asking' ? row('asking', '◉', 'Finding your location…', null, () => {}) : null}
        {row('map', '⌖', 'Choose on the map', 'Move the map to drop a pin on the exact spot', () => startPicking(editing))}
      </View>
      {editing !== 'stop' && !service ? (
        <Row style={{ gap: 6 }}>
          {quick('plan', homeImages.plan, 'Plan my trips', !!when, planTrips)}
          {quick('courier', homeImages.courier, parcel ? 'Courier on' : 'Courier my package', parcel, courier)}
          {quick('who', homeImages.someone, forWho?.name ? `For ${forWho.name.split(' ')[0]}` : 'Trip for someone', !!forWho, forSomeone)}
        </Row>
      ) : null}
      {gps === 'off' && editing === 'pickup' ? <Alert tone="info" title="Location is off">Search for your pickup or choose it on the map.</Alert> : null}
      {heard ? <Alert tone="info" title={heard} /> : null}
      {searching && !results.length ? <T v="sm">Searching…</T> : null}
      <View>
        {results.map((p) => row(p.key, /airport/i.test(p.name) ? '✈' : p.source === 'map' ? '⌖' : '★', p.name, p.area || null, () => chooseResult(p)))}
      </View>
      {!searching && q.trim().length >= 3 && !results.length ? (
        <Alert tone="info" title="No match yet">Try a landmark, street, suburb or city, or tap “Choose on the map”.</Alert>
      ) : null}
    </>
  ) : null;

  const pickingHeader = picking ? (
    <>
      <T v="ey">{`Choose your ${fieldName(picking)}`}</T>
      <T v="h3" numberOfLines={2}>{centre ? centre.address || 'Finding the address…' : 'Move the map to put the pin on the spot'}</T>
      <Row>
        <Button title="Cancel" kind="ghost" onPress={() => { const f = picking; setPicking(null); startSearch(f); }} style={{ flex: 1 }} />
        <Button title={`Set ${fieldName(picking)}`} onPress={confirmPin} disabled={!centre} style={{ flex: 2 }} />
      </Row>
    </>
  ) : null;

  // ---------- step 3: cars ----------
  const rideRow = (x: Quote) => {
    const price = x.rideClass === 'escort' && sel === 'escort' && vipQuote ? vipQuote.totalCents : x.totalCents;
    const on = sel === x.rideClass;
    return (
      <Pressable key={x.rideClass} onPress={() => setSel(x.rideClass)} accessibilityRole="radio" accessibilityState={{ selected: on }}
        accessibilityLabel={`${x.name}, ${R(price)}, ${mins(x.durationS)} trip, arrives ${arrivalClock(x.durationS)}`}
        style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderRadius: 18, backgroundColor: c.pan,
          borderWidth: on ? 2 : 1, borderColor: on ? c.ink : c.line, opacity: pressed ? 0.85 : 1 })}>
        <Image source={listCarImages[x.rideClass]} style={{ width: 82, height: 46 }} resizeMode="contain" />
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 15 }}>{x.name}</Text>
          <Text style={{ color: c.mut, fontFamily: font.regular, fontSize: 12 }}>{`${mins(x.durationS)} trip · drop-off ${arrivalClock(x.durationS)} · ${x.pax} seats`}</Text>
        </View>
        <View style={{ alignItems: 'flex-end', gap: 4 }}>
          <Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 15 }}>{R(price)}</Text>
          {x.fixed ? <Text style={{ color: c.ok, fontFamily: font.medium, fontSize: 10, letterSpacing: 0.6 }}>FIXED</Text> : null}
        </View>
      </Pressable>
    );
  };
  const cars = (
    <>
      {serviceName && !parcel ? <T v="ey" color={c.acc}>{serviceName}</T> : null}
      {pickup && dest && !quotes.length && !err ? <T v="sm">Getting prices…</T> : null}
      {quotes.length && (quotes[0].pickupEtaS != null || quotes.some((x) => x.highDemand)) ? (
        <Text style={{ color: c.mut, fontFamily: font.regular, fontSize: 12, paddingHorizontal: 10 }}>
          {[quotes[0].pickupEtaS != null ? `Pickup in about ${Math.max(1, Math.round(quotes[0].pickupEtaS / 60))} min` : '', quotes.find((x) => x.demandNote)?.demandNote ?? ''].filter(Boolean).join(' · ')}
        </Text>
      ) : null}
      {shown.filter((x) => !PARCEL.includes(x.rideClass)).map(rideRow)}
      {shown.some((x) => PARCEL.includes(x.rideClass)) ? (
        <View style={{ gap: 8, marginTop: space(2) }}>
          <Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 15 }}>Deliveries &amp; Parcels</Text>
          {shown.filter((x) => PARCEL.includes(x.rideClass)).map(rideRow)}
        </View>
      ) : null}
      {!service && !parcel && quotes.length ? (
        <Pressable onPress={() => { if (!more) setSnap('full'); setMore(!more); }} accessibilityRole="button" style={{ alignSelf: 'center', padding: 6 }}>
          <T v="sm">{more ? 'Show fewer' : 'More rides'}</T>
        </Pressable>
      ) : null}
      {!service && !parcel && quotes.length ? (
        <SpecialStrip
          on={{ dmc: sel === 'dmc', exec: sel === 'exec', escort: sel === 'escort', women: opt.womenOnly, assist: opt.assist, pets: opt.pet }}
          onPick={(k) => {
            if (VEHICLE_SERVICES.includes(k)) { if (quotes.some((x) => x.rideClass === k)) { setSel(sel === k ? 'saver' : k); setMore(true); } else router.push(`/book?service=${k}`); }
            else if (k === 'women') toggleWomen();
            else if (k === 'assist') setOpt({ ...opt, assist: !opt.assist });
            else setOpt({ ...opt, pet: !opt.pet });
          }} />
      ) : null}
      {chosen && (chosen.safety.pickupZone !== 'green' || chosen.safety.routeCrossesHotspots.length) ? (
        <Alert tone="warn" title={chosen.safety.pickupZone === 'red' ? `Pickup is in a high-risk area: ${chosen.safety.pickupZoneLabel}` : 'Your route passes a reported hotspot'}>
          {chosen.safety.routeCrossesHotspots.join(', ') || chosen.safety.pickupZoneLabel}. FUO watches your trip and will reroute if needed.
        </Alert>
      ) : null}
      <Row style={{ flexWrap: 'wrap', gap: 6 }}>
        {stops.length < 3 ? <Chip label={`+ ${tr('ride.addStop')}`} onPress={() => startSearch('stop')} /> : null}
        <Chip label={when ? 'Scheduled' : 'Now'} on={!!when} onPress={() => setShowOpts(true)} />
        <Chip label="Woman driver" on={opt.womenOnly} onPress={toggleWomen} />
        <Chip label={showOpts ? 'Fewer options' : 'Options'} on={showOpts} onPress={() => setShowOpts(!showOpts)} />
      </Row>
      {chosen && sel !== 'escort' && !orgId && !split?.length ? <PromoField quoteId={chosen.quoteId} fareTotal={chosen.fareCents} onChange={(code, off) => { setPromo(code); setPromoOff(off); }} /> : null}
      {creditOk ? <RewardCreditRow creditCents={credit} priceCents={payCents} on={useCredit} onChange={setUseCredit} rest={pm?.methods?.length ? 'on your card' : 'from your FUO Wallet'} /> : null}
      {stops.map((s, i) => (
        <Row key={i} style={{ justifyContent: 'space-between' }}>
          <T v="sm" numberOfLines={1} style={{ flex: 1 }}>{`Stop ${i + 1}: ${s.address}`}</T>
          <Chip label="Remove" onPress={() => setStops(stops.filter((_, j) => j !== i))} />
        </Row>
      ))}
      {showOpts ? (
        <>
          <T v="ey">When</T>
          <Row style={{ flexWrap: 'wrap', gap: 6 }}>
            {[[0, 'Now'], [30, 'In 30 min'], [60, 'In 1 hour'], [tomorrowMorning(), 'Tomorrow 08:00']].map(([m, l]) => <Chip key={l} label={l as string} on={Math.abs(when - (m as number)) < 2} onPress={() => setWhen(m as number)} />)}
          </Row>
          <T v="ey">Options</T>
          <Row style={{ flexWrap: 'wrap', gap: 6 }}>
            <Chip label={opt.childSeats ? `${opt.childSeats} child seat${opt.childSeats > 1 ? 's' : ''}` : 'Child seat'} on={opt.childSeats > 0} onPress={() => setOpt({ ...opt, childSeats: (opt.childSeats + 1) % 3 })} />
            <Chip label="Pet" on={opt.pet} onPress={() => setOpt({ ...opt, pet: !opt.pet })} />
            <Chip label="Help in and out" on={opt.assist} onPress={() => setOpt({ ...opt, assist: !opt.assist })} />
            <Chip label="Wait until inside" on={opt.waitUntilInside} onPress={() => setOpt({ ...opt, waitUntilInside: !opt.waitUntilInside })} />
          </Row>
          <Row style={{ flexWrap: 'wrap', gap: 6 }}>
            <Chip label={tr('ride.forSomeone')} on={!!forWho} onPress={() => setForWho(forWho ? null : { name: '', phone: '' })} />
            <Chip label={tr('ride.split')} on={!!split} onPress={() => setSplit(split ? null : [''])} />
            {orgs.length ? <Chip label={orgId ? orgs.find((o) => o.id === orgId)?.name ?? tr('ride.company') : tr('ride.company')} on={!!orgId}
              onPress={() => { setOrgId(orgId ? null : orgs[0].id); setSplit(null); }} /> : null}
          </Row>
        </>
      ) : null}
      {parcel && pc ? (
        <Card>
          <T v="ey">{pc.role === 'sending' ? 'Sending to' : 'Receiving from'}</T>
          <Row style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <View style={{ flex: 1 }}>
              <T v="h3">{pc.name}</T>
              <T v="xs">{`${pc.phone} · driver details and tracking link go by ${pc.share.length === 2 ? 'SMS and WhatsApp' : pc.share[0] === 'sms' ? 'SMS' : 'WhatsApp'} when a driver accepts`}</T>
            </View>
            <Chip label="Change" onPress={() => setPcOpen(true)} />
          </Row>
        </Card>
      ) : null}
      {pickup && dest && !(chosen as any)?.hire ? <RoutePicker stops={[pickup, ...stops, dest]} value={routeChoice} onChange={setRouteChoice} onRoads={setRoads} /> : null}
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
        <VipPanel v={vip} set={setVip} car={escort} setCar={(x) => setEscort({ ...escort, ...x })} quote={vipQuote?.vip ?? null} err={vipErr} />
      ) : null}
    </>
  );

  const onCars = !editing && !picking && !!dest;
  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <View style={{ flex: 1 }} onLayout={(e) => { setMapW(e.nativeEvent.layout.width); setMapH(e.nativeEvent.layout.height); }}>
        <MapSheet
          snap={snap} onSnap={setSnap} peek={190}
          footer={onCars && chosen ? (
            <View style={{ gap: 8 }}>
            {bookErr ? (
              <View style={{ backgroundColor: c.pan2, borderRadius: radius.md, borderLeftWidth: 3, borderLeftColor: c.sos, padding: 10, gap: 6 }}>
                <T v="sm" color={c.ink}>{bookErr.msg}</T>
                {bookErr.code === 'no_payment_method' ? <Chip label="Add a card" onPress={() => router.push('/account')} /> : null}
                {bookErr.code === 'payment_not_authorised' ? <Chip label="Choose another card" onPress={() => router.push('/account')} /> : null}
                {bookErr.code === 'verify_first' || bookErr.code === 'identity_required' || bookErr.code === 'reverification_required' ? <Chip label="Verify my identity" onPress={() => router.push('/verify-identity?from=book')} /> : null}
                {bookErr.code === 'women_only' ? <Chip label="Ask for a review" onPress={() => router.push('/women-review')} /> : null}
                {bookErr.code === 'unpaid_trip' && bookErr.tripId ? <Chip label="Pay that trip" onPress={() => router.push(`/trip/${bookErr.tripId}`)} /> : null}
              </View>
            ) : null}
            <PayLine pm={pm} trip={chosen ? { distanceM: chosen.distanceM, durationS: chosen.durationS } : null} />
            {sel === 'escort' ? (
              <>
                {vipNeed === 'quote' ? null : <Button title={vipNeed === 'approve' ? 'Book Now · send for approval' : 'Book Now'} right={R(chosen.totalCents)} onPress={() => book('now')} busy={busy} disabled={!vipCarOk} />}
                {vipNeed === 'quote' ? null : <Button title="Schedule for Later" kind="ghost" onPress={() => book('scheduled')} busy={busy} disabled={!vipCarOk} />}
                <Button title="Request Custom Quotation" kind={vipNeed === 'quote' ? 'pri' : 'ghost'} onPress={() => book('quote')} busy={busy} disabled={!vipCarOk} />
              </>
            ) : (
            <Button title={cta} right={R(payCents - creditUse)} onPress={() => book()} busy={busy}
              disabled={sel === 'dmc' && (dmc.car.length < 2 || dmc.registration.length < 4)} />
            )}
            </View>
          ) : null}
          map={
            <MapView ref={map} style={{ flex: 1 }} showsUserLocation={gps === 'ok'} zoomEnabled scrollEnabled rotateEnabled={false} pitchEnabled={false}
              initialRegion={{ latitude: start.lat, longitude: start.lng, latitudeDelta: 0.05, longitudeDelta: 0.05 }}
              onRegionChangeComplete={onMoved}>
              {pickup && picking !== 'pickup' ? <Marker coordinate={{ latitude: pickup.lat, longitude: pickup.lng }} title="Pickup" description={pickup.address} pinColor={c.ink} /> : null}
              {stops.map((s, i) => <Marker key={i} coordinate={{ latitude: s.lat, longitude: s.lng }} title={`Stop ${i + 1}`} description={s.address} pinColor={c.mut} />)}
              {/* Route lock: the chosen road in green, the others in muted grey. */}
              {pickup && dest ? roads.filter((o) => o.choice !== routeChoice && o.line?.length).map((o) => <Polyline key={o.choice} coordinates={(o.line ?? []).map(([a, b]) => ({ latitude: a, longitude: b }))} strokeColor={c.mut + '73'} strokeWidth={4} />) : null}
              {pickup && dest ? roads.filter((o) => o.choice === routeChoice && o.line?.length).map((o) => <Polyline key={o.choice} coordinates={(o.line ?? []).map(([a, b]) => ({ latitude: a, longitude: b }))} strokeColor={c.route} strokeWidth={5} />) : null}
              {dest && picking !== 'dest' ? <Marker coordinate={{ latitude: dest.lat, longitude: dest.lng }} title="Destination" description={dest.address} pinColor={c.acc} /> : null}
            </MapView>
          }
          overlay={
            <>
              {picking ? <CentrePin color={picking === 'pickup' ? c.ink : c.acc} bottomInset={190} /> : null}
              {onCars ? (
                <View style={{ position: 'absolute', top: inset.top + space(2), left: space(3), right: space(3), flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                  <Pressable onPress={() => (router.canGoBack() ? router.back() : router.replace('/ride'))} accessibilityRole="button" accessibilityLabel="Back"
                    style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: c.pan, alignItems: 'center', justifyContent: 'center', shadowColor: '#000', shadowOpacity: 0.25, shadowRadius: 6, shadowOffset: { width: 0, height: 2 }, elevation: 3 }}>
                    <Text style={{ color: c.ink, fontSize: 18 }}>‹</Text>
                  </Pressable>
                  <SosPill />
                </View>
              ) : null}
            </>
          }
          header={picking ? pickingHeader : onCars && snap === 'full' ? <Text style={{ textAlign: 'center', color: c.ink, fontFamily: font.semibold, fontSize: 15 }}>Choose a ride</Text> : null}>
          {editing ? searchPanel : picking ? null : cars}
          {err ? <Alert tone="sos" title={err} /> : null}
        </MapSheet>
      </View>
      <NavBar />
      <ParcelSheet open={pcOpen} value={pc} onClose={() => setPcOpen(false)}
        onSave={(x) => { setPc(x); setParcel(true); setSel('parcel'); setPcOpen(false); setBookErr(null); }} />
      <WomenOnlyNotice open={noWomen} onClose={() => { setNoWomen(false); if (service === 'women' && !pickup) router.back(); }} name={me?.full_name?.split(' ')[0]} me={me} />
    </View>
  );
}

type PayMethods = { methods: { id: string; brand: string | null; last4: string | null; is_default: boolean }[]; walletCents: number } | null;

/** One thin line above the main button: how this ride is paid (with the Visa mark), the trip distance and time, and Change. */
function PayLine({ pm, trip }: { pm: PayMethods; trip?: { distanceM: number; durationS: number } | null }) {
  const { c } = useTheme();
  const card = pm?.methods?.find((m) => m.is_default) ?? pm?.methods?.[0];
  const label = card?.last4 ? `•••• ${card.last4}` : pm && pm.walletCents > 0 ? `FUO Wallet · ${R(pm.walletCents)}` : 'Add a payment method';
  const isVisa = (card?.brand ?? '').toLowerCase() === 'visa';
  return (
    <View>
      <Pressable onPress={() => router.push('/account')} accessibilityRole="button"
        accessibilityLabel={`Payment: ${card ? `${card.brand ?? 'Card'} ending ${card.last4}` : label}. Change`}
        style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, paddingTop: 6, paddingBottom: 8, opacity: pressed ? 0.7 : 1 })}>
        {card && isVisa ? <Image source={homeImages.visa} style={{ width: 37, height: 16, borderRadius: 3 }} accessibilityIgnoresInvertColors />
          : card ? <View style={{ borderRadius: 3, paddingHorizontal: 5, height: 16, justifyContent: 'center', backgroundColor: c.pan2 }}><Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 10 }}>{card.brand ?? 'Card'}</Text></View>
          : null}
        <View style={{ flex: 1, gap: 3 }}>
          <Text numberOfLines={1} style={{ color: c.ink, fontFamily: font.medium, fontSize: 15 }}>{label}</Text>
          {trip ? <Text numberOfLines={1} style={{ color: c.mut, fontSize: 12.5, fontFamily: font.regular }}>{`${kmText(trip.distanceM)} · ${mins(trip.durationS)}`}</Text>
            : card ? <Text numberOfLines={1} style={{ color: c.mut, fontSize: 12.5, fontFamily: font.regular }}>Personal payment method</Text> : null}
        </View>
        <Text style={{ color: c.mut, fontFamily: font.medium, fontSize: 13 }}>Change</Text>
      </Pressable>
    </View>
  );
}

/** The special-services shortcut, also on the ride list: all six in a 3 x 2 grid, each the same picture size. */
const SPECIAL: [string, string][] = [['dmc', 'Drive My Car'], ['exec', 'Exec Shuttle'], ['escort', 'VIP Escort'], ['women', 'FUO Women'], ['assist', 'FUO Assist'], ['pets', 'FUO Pets']];
function SpecialStrip({ on, onPick }: { on: Record<string, boolean>; onPick: (k: string) => void }) {
  const { c } = useTheme();
  return (
    <View style={{ gap: 6 }}>
      <T v="ey">Special services</T>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {SPECIAL.map(([k, n]) => (
          <Pressable key={k} onPress={() => onPick(k)} accessibilityRole="button" accessibilityState={{ selected: on[k] }}
            accessibilityLabel={k === 'exec' ? 'Executive Shuttle' : n}
            style={({ pressed }) => ({ width: '31.5%', backgroundColor: c.pan, borderRadius: 14, borderWidth: 1.5, borderColor: on[k] ? c.acc : 'transparent', padding: 6, opacity: pressed ? 0.85 : 1 })}>
            <Image source={homeImages[k as 'dmc']} style={{ width: '100%', height: 62 }} resizeMode="contain" />
            <Text numberOfLines={1} style={{ color: c.ink, fontFamily: font.medium, fontSize: 12, marginTop: 2 }}>{n}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}
