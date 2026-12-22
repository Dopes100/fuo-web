/** Driver mode (prototype "Drive" tab): go-online checklist, offers with countdown, pickup → PIN → drop-off, earnings. */
import { EarningsStages } from '../payments';
import { HeadingHome } from '../promo';
import { RiderNeedsCard } from '../needs';
import { NavMap } from '../navmap';
import { DriverRouteNote } from '../routelock';
import { DriverCancel } from '../cancel';
import { useCallback, useEffect, useRef, useState } from 'react';
import { View, Switch, Text, Image, AppState, Linking, Platform } from 'react-native';
import * as Location from 'expo-location';
import { api, store, Offer, Trip, type RiderCard } from '../api';
import { subscribe } from '../realtime';
import { askBackgroundPermission, backgroundAllowed, backgroundAvailable, sendFix, startBackgroundLocation, stopBackgroundLocation, toFix } from '../bglocation';
import { BackgroundLocationSheet } from '../bgsheet';
import { font, useTheme } from '../theme';
import { Screen, T, Button, Card, Row, Input, Alert, Chip, errMsg } from '../ui';
import { SosButton } from '../sos';
import { TripChat } from '../chat';
import { pickAndUpload } from '../upload';
import { router } from 'expo-router';
import { NavBar } from '../nav';
import { TripContactCard, DriverParcelCard } from '../parcel';
import { R, km } from '../money';

const driverShare = (fare: number, bps: number) => Math.floor((fare * (10000 - bps) + 5000) / 10000);
const MISSING: Record<string, string> = { awaiting_fuo_approval: 'FUO is reviewing your application', no_vehicle: 'Add your vehicle', vehicle_awaiting_fuo_check: 'FUO is checking your vehicle', account_not_active: 'Your account is not active' };
const label = (m: string) => MISSING[m] ?? m.replace(/^document_/, '').replace(/_/g, ' ').replace(/ (missing|pending|rejected|expired)$/, ': $1');
const BG_SNOOZE = 'fuo.bgloc.snooze';   // "Not now" on the background-location explanation: ask again after a day

export default function Driver() {
  const { c } = useTheme();
  const [me, setMe] = useState<any>(null);
  const [online, setOnline] = useState(false);
  const [offer, setOffer] = useState<Offer | null>(null);
  const [left, setLeft] = useState(0);
  const [trip, setTrip] = useState<Trip | null>(null);
  const [pin, setPin] = useState('');
  const [dcode, setDcode] = useState('');   // parcel drop-off code from the receiver
  const [waited, setWaited] = useState(true);
  const [earn, setEarn] = useState<any>(null);
  const [err, setErr] = useState('');
  const [synced, setSynced] = useState(false);       // the server's online state has been read
  const [bg, setBg] = useState(false);               // the background sender is running
  const [bgPossible, setBgPossible] = useState(false);
  const [askBg, setAskBg] = useState(false);
  const [pinFirst, setPinFirst] = useState<string | null>(null);   // trip id: GPS refused "arrived", so the rider's PIN starts it
  const lastFix = useRef(0);

  const loadTrip = useCallback(async () => {
    const l = await api<any[]>('GET', '/v1/trips');
    const live = l.find((x) => ['accepted', 'arrived', 'in_progress'].includes(x.status));
    setTrip(live ? await api<Trip>('GET', `/v1/trips/${live.id}`) : null);
  }, []);
  const load = useCallback(async () => {
    try {
      const m = await api('GET', '/v1/driver/me'); setMe(m); setOnline(m.online); setSynced(true);
      setOffer(await api('GET', '/v1/driver/offer'));
      setEarn(await api('GET', '/v1/driver/earnings'));
      await loadTrip();
    } catch (e) { setErr(errMsg(e)); }
  }, [loadTrip]);
  useEffect(() => { load(); const i = setInterval(() => api('GET', '/v1/driver/offer').then(setOffer).catch(() => {}), 4000); return () => clearInterval(i); }, [load]);
  // Until FUO approves the driver, check again every 10 s, so the approval shows without reopening the app.
  const waiting = !!me && !me.readiness?.ready;
  useEffect(() => {
    if (!waiting) return;
    const i = setInterval(() => api('GET', '/v1/driver/me').then((m) => { setMe(m); setOnline(m.online); }).catch(() => {}), 10000);
    return () => clearInterval(i);
  }, [waiting]);
  useEffect(() => subscribe((ev) => { if (ev.type === 'offer') api('GET', '/v1/driver/offer').then(setOffer); if (['trip_status', 'tip', 'still_ok', 'parcel_checked', 'route_changed', 'destination_changed'].includes(ev.type)) load(); }), [load]);
  useEffect(() => {
    if (!offer) return;
    const tick = () => setLeft(Math.max(0, Math.round((new Date(offer.expires_at).getTime() - Date.now()) / 1000)));
    tick(); const i = setInterval(tick, 500); return () => clearInterval(i);
  }, [offer]);

  // GPS while online. The background sender (bglocation.ts) keeps it going behind other apps, for example while
  // the driver navigates with Google Maps. Without "Allow all the time", this screen sends it while FUO is open.
  // Either way about every 5 s, also while parked, over the WebSocket with HTTP as a fallback.
  useEffect(() => { backgroundAvailable().then(setBgPossible); }, []);
  useEffect(() => {
    if (!synced) return;
    let live = true;
    (online ? startBackgroundLocation() : stopBackgroundLocation().then(() => false)).then((ok) => { if (live) setBg(ok); });
    return () => { live = false; };
  }, [online, synced]);
  useEffect(() => {   // back from the phone's settings: "Allow all the time" may have been switched on
    const s = AppState.addEventListener('change', (st) => { if (st === 'active' && online) startBackgroundLocation().then(setBg); });
    return () => s.remove();
  }, [online]);
  useEffect(() => {
    if (!online || bg) return;
    let sub: Location.LocationSubscription | null = null;
    let dead = false;
    Location.watchPositionAsync({ accuracy: Location.Accuracy.High, timeInterval: 5000, distanceInterval: 0 }, (p) => {
      if (Date.now() - lastFix.current < 4000) return;   // an iPhone can report every second
      lastFix.current = Date.now();
      sendFix(toFix(p)).catch(() => {});
    }).then((s) => { if (dead) s.remove(); else sub = s; }).catch(() => {});
    return () => { dead = true; sub?.remove(); };
  }, [online, bg]);

  const goOnline = async (wantBackground: boolean) => {
    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status !== 'granted') throw new Error('Allow location to go online');
    if (wantBackground) await askBackgroundPermission();   // the phone's own question: "Allow all the time"
    const p = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
    await api('POST', '/v1/driver/online', { lat: p.coords.latitude, lng: p.coords.longitude });
    setOnline(true);
  };
  /** FUO checks "arrived" and "complete" against the car's last position, so send a fresh one first. */
  const freshFix = async () => {
    const p = await Promise.race([Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }), new Promise<null>((r) => setTimeout(() => r(null), 8000))]).catch(() => null);
    if (p) await api('POST', '/v1/driver/location', toFix(p)).catch(() => {});
  };
  const arrived = (id: string) => async () => {
    setErr('');
    try { await freshFix(); await api('POST', `/v1/trips/${id}/arrived`); await load(); }
    catch (e) { if ((e as { code?: string })?.code === 'not_at_pickup') setPinFirst(id); setErr(errMsg(e)); }
  };
  const run = (f: () => Promise<void>) => { setErr(''); f().catch((e) => setErr(errMsg(e))); };
  const toggle = async (v: boolean) => {
    setErr('');
    try {
      if (v) {
        // FUO explains first, then the phone asks (Android and Google Play require this order).
        const snoozed = Number((await store.get(BG_SNOOZE).catch(() => null)) ?? 0) > Date.now();
        if (bgPossible && !snoozed && !(await backgroundAllowed())) { setAskBg(true); return; }
        await goOnline(false);
      } else {
        await api('POST', '/v1/driver/offline');
        setOnline(false);
      }
    } catch (e) { setErr(errMsg(e)); }
  };
  const act = (f: () => Promise<any>) => async () => { setErr(''); try { await f(); await load(); setPin(''); } catch (e) { setErr(errMsg(e)); } };

  if (!me) return <Screen><T v="h2">Loading…</T>{err ? <Alert tone="sos" title={err} /> : null}</Screen>;
  const ready = me.readiness.ready;
  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <Screen>
        <Row style={{ justifyContent: 'space-between' }}>
          <View><T v="ey">FUO Driver</T><T v="h2">{online ? 'You are online' : 'You are offline'}</T></View>
          <Switch value={online} onValueChange={toggle} disabled={!ready || !!trip} trackColor={{ true: c.ok, false: c.line }} />
        </Row>
        {online && bgPossible && !bg ? (
          <View style={{ gap: 6 }}>
            <Alert tone="warn" title="Location only while FUO is open">
              {`To stay findable while you use Google Maps, allow location “${Platform.OS === 'ios' ? 'Always' : 'All the time'}” for FUO in your phone’s settings.`}
            </Alert>
            <Button title="Open settings" kind="ghost" onPress={() => { Linking.openSettings().catch(() => {}); }} />
          </View>
        ) : null}
        {askBg ? (
          <BackgroundLocationSheet
            onAllow={() => { setAskBg(false); run(() => goOnline(true)); }}
            onNotNow={() => { setAskBg(false); store.set(BG_SNOOZE, String(Date.now() + 86400000)).catch(() => {}); run(() => goOnline(false)); }} />
        ) : null}
        {me.launchOffer?.active ? <LaunchOfferCard o={me.launchOffer} /> : null}
        {!ready ? (
          <Card>
            <T v="h3">Before you can drive</T>
            {me.readiness.missing.map((m: string) => <T key={m} v="sm">{`•  ${label(m)}`}</T>)}
            <T v="xs">Add any missing document in Setup, below.</T>
          </Card>
        ) : null}

        {offer && !trip ? (
          <Card selected>
            <Row style={{ justifyContent: 'space-between' }}><T v="ey">New trip · {offer.ride_class}</T><T v="h3" color={left < 6 ? c.sos : c.ink}>{left}s</T></Row>
            <T v="h2">{`You earn ${R(offer.earnings?.estimatedCents ?? driverShare(offer.fare_cents, offer.platform_fee_bps) + offer.waiting_fee_cents)}`}</T>
            {offer.launchOffer ? <T v="sm" color={c.ok}>{`Launch ride ${offer.launchOffer.rideNumber} of ${offer.launchOffer.rides} · you keep ${100 - offer.launchOffer.feeBps / 100}%`}</T> : null}
            <T v="sm">{`Fare ${R(offer.fare_cents)} · FUO fee ${offer.platform_fee_bps / 100}%${offer.waiting_fee_cents ? ` · +${R(offer.waiting_fee_cents)} waiting fee (all yours)` : ''}`}</T>
            {offer.rider ? <RiderLine r={offer.rider} /> : null}
            {offer.favourite ? <T v="sm" color={c.acc}>♥ This rider saved you as a favourite driver</T> : null}
            <T v="h3">{offer.pickup_address}</T>
            <T v="sm">{`${km(offer.distance_m)} away · ${offer.pax} ${offer.pax > 1 ? 'people' : 'person'}`}</T>
            <RiderNeedsCard needs={offer.riderNeeds} />
            <Row>
              <Button title="Decline" kind="ghost" style={{ flex: 1 }} onPress={act(() => api('POST', `/v1/offers/${offer.id}/decline`).then(() => setOffer(null)))} />
              <Button title="Accept" style={{ flex: 2 }} onPress={act(() => api('POST', `/v1/offers/${offer.id}/accept`).then(() => setOffer(null)))} />
            </Row>
          </Card>
        ) : null}

        {trip ? (
          <Card>
            <T v="ey">{`${trip.ref} · ${trip.rider?.name ?? 'Rider'}`}</T>
            <T v="h3">{trip.status === 'in_progress' ? (trip.dropoff.address ?? '') : trip.pickup.address}</T>
            {trip.status !== 'in_progress' ? <T v="sm">{`Destination area: ${trip.dropoff.area ?? '…'} (full address after the PIN)`}</T> : null}
            {['accepted', 'arrived', 'in_progress'].includes(trip.status) ? <RiderNeedsCard needs={trip.riderNeeds} languages={trip.languages} /> : null}
            <DriverRouteNote t={trip} />
            {['accepted', 'arrived', 'in_progress'].includes(trip.status) ? <NavMap trip={trip} /> : null}
            <TripContactCard t={trip} as="driver" />
            <DriverParcelCard t={trip} code={dcode} setCode={setDcode}
              takePhoto={(stage) => act(async () => { const k = await pickAndUpload('parcel_photo', 'camera'); if (k) await api('POST', `/v1/trips/${trip.id}/photos`, { stage, uploadKey: k }); })()}
              onStillOk={(note) => act(() => api('POST', `/v1/trips/${trip.id}/still-ok`, { note }))()} />
            {trip.status === 'accepted' ? <Button title="I have arrived" onPress={arrived(trip.id)} /> : null}
            {(trip as any).dmc && ['accepted', 'arrived', 'in_progress'].includes(trip.status) ? (
              <Card>
                <T v="ey">Drive My Car</T>
                <T v="h3">{`${(trip as any).dmc.car} · ${(trip as any).dmc.registration} · ${(trip as any).dmc.gearbox}`}</T>
                <T v="xs">Photograph all four sides of the client's car before you start and again at drop-off. The trip cannot start or finish without them.</T>
                <Button kind="ghost" title={trip.status === 'in_progress' ? 'Add "after" photo' : 'Add "before" photo'}
                  onPress={act(async () => { const k = await pickAndUpload('dmc_photo', 'camera'); if (k) await api('POST', `/v1/trips/${trip.id}/photos`, { stage: trip.status === 'in_progress' ? 'after' : 'before', uploadKey: k }); })} />
              </Card>
            ) : null}
            {trip.status === 'arrived' || (trip.status === 'accepted' && pinFirst === trip.id) ? (
              <>
                {trip.status === 'accepted' ? <T v="sm">FUO’s GPS does not show you at the pickup yet. When you meet the rider, their PIN starts the trip.</T> : null}
                <Input label="Rider's PIN" keyboardType="number-pad" maxLength={4} value={pin} onChangeText={setPin} placeholder="••••" />
                <T v="xs">If you are in danger, type the PIN backwards. The trip starts as normal and FUO's control room is alerted silently.</T>
                <Button title="Start trip" disabled={pin.length !== 4} onPress={act(async () => {
                  const p = await Location.getLastKnownPositionAsync().catch(() => null);
                  await api('POST', `/v1/trips/${trip.id}/start`, { pin, location: p ? { lat: p.coords.latitude, lng: p.coords.longitude } : undefined });
                })} />
              </>
            ) : null}
            {trip.status === 'in_progress' ? (
              <>
                {trip.waitingFeeCents ? <Row><Chip label={waited ? '✓ I waited until they were inside' : 'I waited until they were inside'} on={waited} onPress={() => setWaited(!waited)} /></Row> : null}
                <Button title={trip.parcel ? 'Parcel delivered' : 'Complete trip'} disabled={!!trip.parcel && dcode.length !== 4}
                  onPress={act(async () => { await freshFix(); await api('POST', `/v1/trips/${trip.id}/complete`, { waitedUntilInside: waited, ...(trip.parcel ? { deliveryCode: dcode } : {}) }); setDcode(''); })} />
              </>
            ) : null}
            <DriverCancel t={trip} act={act} />
            <SosButton tripId={trip.id} compact />
          </Card>
        ) : null}
        {trip ? <TripChat tripId={trip.id} live /> : <HeadingHome />}
        <Row><Button style={{ flex: 1 }} kind="ghost" title="Setup" onPress={() => router.push('/driver-setup')} /><Button style={{ flex: 1 }} kind="ghost" title="Network" onPress={() => router.push('/network')} /></Row>

        {earn ? (
          <Card>
            <T v="ey">Earnings</T>
            <Row style={{ justifyContent: 'space-between' }}><T v="sm">Owed to you</T><T v="h2">{R(earn.owedCents)}</T></Row>
            <T v="sm">{`Today: ${earn.today.trips} ${earn.today.trips === 1 ? "trip" : "trips"} · ${R(Number(earn.today.fares))} in fares · ${R(Number(earn.today.extras))} tips and waiting fees`}</T>
            <T v="xs">You keep 80% of every fare plus 100% of tips and waiting fees. Card fees are paid by FUO.</T>
            <EarningsStages e={earn} />
          </Card>
        ) : null}
        {err ? <Alert tone="sos" title={err} /> : null}
      </Screen>
      <NavBar />
    </View>
  );
}

/** Launch offer for new drivers: a lower FUO fee on their first rides. Numbers come from GET /v1/driver/me. */
function LaunchOfferCard({ o }: { o: { driverPercent: number; rides: number; used: number; left: number } }) {
  return (
    <View accessibilityLabel={`Launch offer: keep ${o.driverPercent}% on your first ${o.rides} rides. ${o.left} left.`}
      style={{ backgroundColor: '#201E19', borderRadius: 18, padding: 16, gap: 10 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <Text style={{ color: '#D9BE86', fontSize: 11, letterSpacing: 1.4, fontFamily: font.bold }}>LAUNCH OFFER</Text>
        <Text style={{ color: '#ffffffb3', fontSize: 12.5, fontFamily: font.regular }}>{`${o.left} of ${o.rides} rides left`}</Text>
      </View>
      <Text style={{ color: '#fff', fontSize: 22, fontFamily: font.bold }}>{`Keep ${o.driverPercent}%`}<Text style={{ color: '#ffffffb3', fontSize: 15, fontFamily: font.medium }}>{` on your first ${o.rides} rides`}</Text></Text>
      <View style={{ height: 6, borderRadius: 3, backgroundColor: '#ffffff26', overflow: 'hidden' }}>
        <View style={{ width: `${Math.min(100, (o.used / o.rides) * 100)}%`, height: 6, backgroundColor: '#D9BE86' }} />
      </View>
      <Text style={{ color: '#ffffff99', fontSize: 12, fontFamily: font.regular }}>{'Then the standard FUO fee of 20% applies. Tips and waiting fees are always 100% yours.'}</Text>
    </View>
  );
}

/** The rider, as drivers see them: first name, photo, rating, completed rides and the Identity Verified badge only. */
function RiderLine({ r }: { r: RiderCard }) {
  const { c } = useTheme();
  return (
    <Row style={{ gap: 10, alignItems: 'center' }}>
      <View style={{ width: 40, height: 40, borderRadius: 20, overflow: 'hidden', backgroundColor: c.pan2, alignItems: 'center', justifyContent: 'center' }}>
        {r.photoUrl ? <Image source={{ uri: r.photoUrl }} style={{ width: 40, height: 40 }} accessibilityIgnoresInvertColors /> : <T v="h3" color={c.mut}>{r.firstName.slice(0, 1)}</T>}
      </View>
      <View style={{ flex: 1 }}>
        <T v="h3">{r.firstName}</T>
        <T v="xs">{`${r.rating != null ? `★ ${r.rating.toFixed(1)} · ` : 'New rider · '}${r.completedRides} ${r.completedRides === 1 ? 'ride' : 'rides'}`}</T>
      </View>
      {r.identityVerified ? <T v="xs" color={c.ok}>✓ Identity Verified</T> : null}
    </Row>
  );
}
