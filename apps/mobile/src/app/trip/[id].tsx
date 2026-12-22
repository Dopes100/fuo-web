/** Live trip (prototype trip sheet): status, driver and plate, PIN, live map, SOS, then receipt, tip and rating. */
import { BankCheckCard, TripMoneyCard } from '../../payments';
import { ChangeDestination } from '../../promo';
import { RiderCancel } from '../../cancel';
import { RouteSummary, ReferralStrip, RideDetailsSheet, TripPassButton } from '../../ridedetails';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Easing, Pressable, View, useWindowDimensions } from 'react-native';
import MapView, { Marker, Polyline } from 'react-native-maps';
import { router, useLocalSearchParams } from 'expo-router';
import { api, Trip } from '../../api';
import { subscribe } from '../../realtime';
import { radius, useTheme } from '../../theme';
import { CarDot } from '../../cardot';
import { Screen, T, Button, Card, Row, Chip, Alert, errMsg } from '../../ui';
import { SosButton, SosNote } from '../../sos';
import { TripChat } from '../../chat';
import { R } from '../../money';
import { MapSheet, MapButton, Snap } from '../../mapsheet';
import { TripContactCard, ParcelCheckCard } from '../../parcel';
import { VipTripCard } from '../../vip';
import { say, useReadAloud } from '../../speech';
import { DriverCard } from '../../vehiclephoto';
import { RouteCheck, RouteLockCard, useRiderPing } from '../../routelock';
import { ConnectionBanner, LateDriverCard, GpsNote, PayAgainCard } from '../../reliability';
import { useRewards, RewardPopup } from '../../rewards';

/** Plates and PINs read one character at a time: "HX 42 KL GP" -> "H X 4 2 K L G P". */
const spell = (s: string) => s.replace(/\s+/g, '').split('').join(' ');
/** What is said aloud for riders who use read-aloud (blind or low vision). */
function spoken(t: Trip, withPin = false): string {
  const d = t.driver;
  const car = d ? `${d.colour} ${d.vehicle}, number plate ${spell(d.plate)}` : '';
  switch (t.status) {
    case 'requested': case 'offered': return 'Looking for a driver near you.';
    case 'accepted': return `${d?.name ?? 'Your driver'} is on the way in a ${car}.${t.riderNeeds?.blind ? ' Your driver knows to come to you and say their name.' : ''}`;
    case 'arrived': return `${d?.name ?? 'Your driver'} has arrived. ${car}.${withPin && t.pin ? ` Your PIN is ${spell(t.pin)}. Tell it to the driver only after they say your name.` : ''}`;
    case 'in_progress': return `Your trip has started${t.dropoff.address ? `, going to ${t.dropoff.address}` : ''}.`;
    case 'completed': return 'You have arrived. Your trip is complete.';
    case 'cancelled': return 'This trip was cancelled.';
    default: return '';
  }
}

const HEAD: Record<string, [string, string]> = {
  pending_provider: ['Waiting for a security company', 'An approved security company must confirm your FUO VIP booking.'],
  scheduled: ['Ride scheduled', 'We match your driver 15 minutes before pickup.'],
  requested: ['Finding your driver…', ''],
  offered: ['Finding your driver…', ''],
  accepted: ['Your driver is on the way', 'Check the number plate before you get in.'],
  arrived: ['Your driver is here', 'Check the plate, then show your PIN.'],
  in_progress: ['On your way', 'Your trip is shared with FUO’s control room.'],
  completed: ['You have arrived', 'Thank you for riding with FUO.'],
  cancelled: ['Trip cancelled', ''],
  no_driver: ['No driver available', 'No verified driver could take this trip. Please try again or choose another ride.'],
};

const RIDE_NAME: Record<string, string> = { saver: 'FUO Saver', economy: 'FUO Economy', premium: 'FUO Premium', business: 'FUO Business', exec: 'Executive Shuttle', shuttle: 'FUO Shuttle', electric: 'FUO Electric', dmc: 'Drive My Car', escort: 'FUO VIP Escort', parcel: 'FUO Courier' };

/** While the server searches: a slow pulse spreading from the pickup (the map is centred on it). Shows no drivers of its own. */
function Radar({ bottom }: { bottom: number }) {
  const { c } = useTheme();
  const [rings] = useState(() => [0, 1, 2].map(() => new Animated.Value(0)));
  useEffect(() => {
    const loops = rings.map((v, i) => Animated.loop(Animated.sequence([
      Animated.delay(i * 900),
      Animated.timing(v, { toValue: 1, duration: 2700, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
      Animated.timing(v, { toValue: 0, duration: 0, useNativeDriver: true }),
      Animated.delay((2 - i) * 900),
    ])));
    loops.forEach((l) => l.start());
    return () => loops.forEach((l) => l.stop());
  }, [rings]);
  return (
    <View pointerEvents="none" accessible accessibilityLabel="Finding your driver" style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom, alignItems: 'center', justifyContent: 'center' }}>
      {rings.map((v, i) => (
        <Animated.View key={i} style={{ position: 'absolute', width: 240, height: 240, borderRadius: 120, borderWidth: 1.5, borderColor: c.route, backgroundColor: c.route + '29',
          opacity: v.interpolate({ inputRange: [0, 0.8, 1], outputRange: [0.75, 0.08, 0] }), transform: [{ scale: v.interpolate({ inputRange: [0, 1], outputRange: [0.06, 1] }) }] }} />
      ))}
      <View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: c.route, borderWidth: 3, borderColor: '#fff' }} />
    </View>
  );
}

/** Compass bearing (degrees) from a to b, to point the car marker the way it is driving. */
function bearing(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const r = Math.PI / 180, y = Math.sin((b.lng - a.lng) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - a.lng) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}

export default function TripScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { c } = useTheme();
  const [t, setT] = useState<Trip | null>(null);
  const [car, setCar] = useState<{ lat: number; lng: number; heading: number } | null>(null);
  const [zone, setZone] = useState<{ zone: string; label?: string } | null>(null);
  const [receipt, setReceipt] = useState<any>(null);
  const [rated, setRated] = useState(false);
  const [tipped, setTipped] = useState(0);
  const [favBusy, setFavBusy] = useState(false);
  const [err, setErr] = useState('');
  const [details, setDetails] = useState(false);
  const [cxKey, setCxKey] = useState(0);   // > 0: "Cancel ride" in Ride details opened the cancel step
  const [snap, setSnap] = useState<Snap>('half');
  const [follow, setFollow] = useState(true);
  const { height: winH } = useWindowDimensions();
  const SEARCH_PEEK = 480;   // while searching the sheet sits low, so the pulse round the pickup shows above it            // keep the car in view until the rider moves the map
  // A driver accepted: the driver details slide in instead of jumping.
  const [enter] = useState(() => new Animated.Value(1));
  const wasSearching = useRef(false);
  const status = t?.status;
  useEffect(() => {
    const s = status === 'requested' || status === 'offered';
    if (s && !wasSearching.current) setSnap('peek');
    if (wasSearching.current && !s) { enter.setValue(0); Animated.timing(enter, { toValue: 1, duration: 420, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start(); }
    wasSearching.current = s;
  }, [status, enter]);
  const map = useRef<MapView>(null);
  const moving = useRef(false);

  // While offline the banner says so; the last known trip stays on screen and the next poll catches up.
  const load = useCallback(() => api<Trip>('GET', `/v1/trips/${id}`).then(setT).catch((e) => { if ((e as any)?.code !== 'offline') setErr(errMsg(e)); }), [id]);
  const readAloud = useReadAloud();
  const said = useRef<string | null>(null);
  // Read-aloud riders hear each change of status once (driver on the way, arrived, started, done).
  useEffect(() => {
    if (!t || !readAloud || said.current === t.status) return;
    said.current = t.status;
    const line = spoken(t);
    if (line) say(line);
  }, [t, readAloud]);
  useEffect(() => { load(); const i = setInterval(load, 8000); return () => clearInterval(i); }, [load]);
  // Route lock: this phone reports in every 10 s; a change in the watch (e.g. "Is everything OK?") reloads the trip.
  useRiderPing(t, () => load());
  useEffect(() => subscribe((ev) => {
    if (ev.type === 'reconnected') { load(); return; }   // back online: catch up on anything missed
    if (ev.tripId !== id) return;
    if (['trip_status', 'payment', 'gps_poor', 'gps_ok', 'parcel_photo', 'route_check', 'route_sos', 'route_changed', 'destination_changed'].includes(ev.type)) load();
    if (ev.type === 'driver_location') {
      setCar((prev) => ({ lat: ev.lat, lng: ev.lng, heading: typeof ev.heading === 'number' ? ev.heading : prev ? bearing(prev, ev) : 0 })); if (ev.zone) setZone({ zone: ev.zone, label: ev.zoneLabel }); }
  }), [id, load]);
  useEffect(() => {
    const at = car ?? t?.pickup;
    const searchingNow = !car && (t?.status === 'requested' || t?.status === 'offered');
    if (!follow || !at) return;
    moving.current = true;
    // While searching, the pickup sits in the middle of the map above the lowered sheet, under the pulse.
    map.current?.animateToRegion({ latitude: at.lat - (searchingNow ? 0.03 * (SEARCH_PEEK / 2) / Math.max(winH, 1) : 0), longitude: at.lng, latitudeDelta: 0.03, longitudeDelta: 0.03 }, 500);
    setTimeout(() => { moving.current = false; }, 700);
  }, [car, t?.pickup?.lat, t?.status, follow]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (t?.status === 'completed' && !receipt) api('GET', `/v1/me/receipts/${id}`).then(setReceipt).catch(() => {}); }, [t?.status, id, receipt]);
  // Founding Rider: the ride that reaches the target unlocks the reward, and its popup opens here straight away.
  const rewards = useRewards(t?.status === 'completed');

  if (!t) return <Screen><T v="h2">Loading trip…</T>{err ? <Alert tone="sos" title={err} /> : null}</Screen>;
  const [h, sub] = HEAD[t.status];
  const live = ['accepted', 'arrived', 'in_progress'].includes(t.status);
  const searching = ['requested', 'offered'].includes(t.status);

  // Favourite driver: saved from this trip, removed by driver. The trip view says whether they already are one.
  const favName = t.driver?.name.split(' ')[0] ?? 'your driver';
  const toggleFav = async () => {
    const d = t.driver;
    if (!d || favBusy) return;
    setFavBusy(true);
    try {
      if (d.favourite) await api('DELETE', `/v1/me/favourite-drivers/${d.id}`); else await api('POST', '/v1/me/favourite-drivers', { tripId: t.id });
      setT((x) => (x?.driver ? { ...x, driver: { ...x.driver, favourite: !d.favourite } } : x));
    } catch (e) { setErr(errMsg(e)); } finally { setFavBusy(false); }
  };
  const header = (
    <>
      <ConnectionBanner />
      <T v="ey">{t.ref}</T>
      <Animated.View style={{ opacity: enter, transform: [{ translateY: enter.interpolate({ inputRange: [0, 1], outputRange: [16, 0] }) }] }}>
      <T v="h1">{h}</T>
      {searching ? <T v="sm">{`${RIDE_NAME[t.rideClass] ?? t.rideClass} · ${R(t.fareCents + (t.waitingFeeCents ?? 0) - (t.discountCents ?? 0))}`}</T> : sub ? <T v="sm">{sub}</T> : null}
      {t.driver && live ? <T v="sm" numberOfLines={1}>{`${t.driver.name} · ${t.driver.colour} ${t.driver.vehicle} · ${t.driver.plate}`}</T> : null}
      {/* SOS stays in the always-visible part of the sheet, even when it is lowered to see the map. */}
      </Animated.View>
      {live || searching ? <SosButton tripId={t.id} compact /> : null}
      {readAloud ? <Button title="Hear trip status" kind="ghost" onPress={() => say(spoken(t, true))} /> : null}
    </>
  );
  const body = searching ? (
    <>
      <BankCheckCard action={t.paymentAction} onDone={load} />
      <PayAgainCard t={t} onDone={load} />
      {t.vip ? <VipTripCard trip={t} onChange={load} /> : null}
      <ParcelCheckCard t={t} onChange={load} />
      <RouteSummary t={t} onOpen={() => setDetails(true)} />
      <ReferralStrip />
      <RiderCancel key={cxKey} t={t} onDone={load} onError={setErr} startOpen={cxKey > 0} />
      {err ? <Alert tone="sos" title={err} /> : null}
      {details ? <RideDetailsSheet t={t} rideName={RIDE_NAME[t.rideClass] ?? t.rideClass} onClose={() => setDetails(false)} onCancel={() => { setDetails(false); setCxKey((k) => k + 1); }} /> : null}
    </>
  ) : (
    <>
      <BankCheckCard action={t.paymentAction} onDone={load} />
      <PayAgainCard t={t} onDone={load} />
      <LateDriverCard t={t} onDone={load} />
      <GpsNote t={t} />
      <RouteCheck t={t} onDone={load} />
      {t.vip ? <VipTripCard trip={t} onChange={load} /> : null}
      <RouteLockCard t={t} onChange={load} />
      {['accepted', 'arrived', 'in_progress'].includes(t.status) ? <TripPassButton t={t} onOpen={() => setDetails(true)} /> : null}
      {details && !searching ? <RideDetailsSheet t={t} rideName={RIDE_NAME[t.rideClass] ?? t.rideClass} onClose={() => setDetails(false)} onCancel={() => { setDetails(false); setCxKey((k) => k + 1); }} /> : null}
        {zone && zone.zone !== 'green' && t.status === 'in_progress' ? (
          <Alert tone={zone.zone === 'red' ? 'sos' : 'warn'} title={zone.zone === 'red' ? `High-risk zone: ${zone.label}` : `Approaching ${zone.label}`}>Doors locked, phones out of sight. FUO is watching this trip.</Alert>
        ) : null}

        {t.driver && t.status !== 'completed' ? (
          <Card>
            {/* Who is coming: the car (cut-out photo of that make, model and colour), the number plate, then the driver's photo. */}
            <DriverCard d={t.driver} rideClass={t.rideClass} />
          </Card>
        ) : null}

        {t.status !== 'completed' ? <TripContactCard t={t} as="rider" /> : null}
        <ParcelCheckCard t={t} onChange={load} />

        {t.pin ? (
          <Card style={{ alignItems: 'center' }}>
            <T v="ey">Your trip PIN</T>
            <T v="h1" style={{ fontSize: 44, letterSpacing: 12 }}>{t.pin}</T>
            <T v="xs">Show it only once you have checked the plate. Never get in if the driver does not ask for it.</T>
          </Card>
        ) : null}

        {(t as any).flight ? (
          <Card>
            <T v="ey">{`Flight ${(t as any).flight.number}`}</T>
            <T v="h3">{(t as any).flight.status ?? 'Tracking'}</T>
            {(t as any).flight.estimatedArrival ? <T v="sm">{`Lands ${new Date((t as any).flight.estimatedArrival).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${(t as any).flight.terminal ?? ''}`}</T> : null}
            <T v="xs">If the flight is late we move your pickup and the driver waits. You get a notification.</T>
          </Card>
        ) : null}
        {(t as any).dmc ? (
          <Card>
            <T v="ey">Drive My Car</T>
            <T v="h3">{`${(t as any).dmc.car} · ${(t as any).dmc.registration}`}</T>
            {(t as any).dmc.supportPartner ? <T v="sm">{`Support partner: ${(t as any).dmc.supportPartner.n} · ${(t as any).dmc.supportPartner.car} ${(t as any).dmc.supportPartner.plate}`}</T> : null}
            <T v="xs">{`Photos of your car: ${(t as any).dmc.photos?.length ?? 0} (before pickup and after drop-off)`}</T>
          </Card>
        ) : null}
        {t.driver && (live || t.status === 'completed') ? <TripChat tripId={t.id} live={live || !!t.chatOpen} /> : null}
        {live || searching ? <SosNote /> : null}
        {searching || t.status === 'accepted' || t.status === 'arrived' ? (
          <RiderCancel key={'a' + cxKey} t={t} onDone={load} onError={setErr} startOpen={cxKey > 0} />
        ) : null}
        {['accepted', 'arrived', 'in_progress'].includes(t.status) && !t.parcel && t.rideClass !== 'escort' ? (
          <ChangeDestination tripId={t.id} onDone={load} />
        ) : null}

        {t.status === 'completed' && receipt ? (
          <Card>
            <Row style={{ justifyContent: 'space-between' }}><T v="h3">Total paid</T><T v="h2">{R(receipt.data.amountPaidCents ?? receipt.data.totalCents)}</T></Row>
            <T v="sm">{receipt.data.paidWith ?? receipt.data.paymentMethod} · {receipt.data.number ?? receipt.number}</T>
            <View style={{ height: 1, backgroundColor: c.line }} />
            {receipt.data.items ? receipt.data.items.map((i: any, k: number) => (
              <Row key={k} style={{ justifyContent: 'space-between' }}><T v="sm">{i.label}</T><T v="sm">{i.cents < 0 ? `−${R(-i.cents)}` : R(i.cents)}</T></Row>
            )) : (
              <>
                <Row style={{ justifyContent: 'space-between' }}><T v="sm">Fare</T><T v="sm">{R(receipt.data.fareCents)}</T></Row>
                {receipt.data.waitingFeeCents ? <Row style={{ justifyContent: 'space-between' }}><T v="sm">Waited until you were inside</T><T v="sm">{R(receipt.data.waitingFeeCents)}</T></Row> : null}
                {receipt.data.discountCents ? <Row style={{ justifyContent: 'space-between' }}><T v="sm">{`Promo ${receipt.data.promoCode ?? ''} (paid by FUO)`}</T><T v="sm">{`−${R(receipt.data.discountCents)}`}</T></Row> : null}
              </>
            )}
            {receipt.data.tipCents ? <Row style={{ justifyContent: 'space-between' }}><T v="sm">Tip</T><T v="sm">{R(receipt.data.tipCents)}</T></Row> : null}
            {receipt.data.rewardCreditCents ? <Row style={{ justifyContent: 'space-between' }}><T v="sm">Paid with FUO reward credit</T><T v="sm">{`−${R(receipt.data.rewardCreditCents)}`}</T></Row> : null}
            {receipt.data.breakdown?.note ? <T v="xs">{receipt.data.breakdown.note}</T> : null}
          </Card>
        ) : null}
        {['completed', 'cancelled'].includes(t.status) ? <TripMoneyCard tripId={t.id} status={t.paymentStatus} creditOnly={!!t.reward && !t.holdCents} /> : null}
        {t.status === 'completed' ? <RewardPopup data={rewards.data} kinds={['unlocked']} onClosed={rewards.load} /> : null}
        {t.status === 'completed' && !tipped ? (
          <Card>
            <T v="h3">Add a tip? 100% goes to your driver.</T>
            <Row>{[1000, 2000, 5000].map((v) => <Chip key={v} label={R(v)} onPress={() => api('POST', `/v1/trips/${t.id}/tip`, { cents: v }).then(() => { setTipped(v); setReceipt(null); }).catch((e) => setErr(errMsg(e)))} />)}</Row>
          </Card>
        ) : null}
        {t.status === 'completed' && !rated ? (
          <Card>
            <T v="h3">How was your trip?</T>
            <Row style={{ gap: 6 }}>{[1, 2, 3, 4, 5].map((s) => (
              <Pressable key={s} accessibilityRole="button" accessibilityLabel={`${s} star${s > 1 ? 's' : ''}`} onPress={() => api('POST', `/v1/trips/${t.id}/rating`, { stars: s }).then(() => setRated(true)).catch((e) => setErr(errMsg(e)))}
                style={{ width: 52, height: 52, borderRadius: radius.pill, borderWidth: 1, borderColor: c.line, alignItems: 'center', justifyContent: 'center', backgroundColor: c.pan }}>
                <T v="h2" color={c.acc}>★</T>
              </Pressable>
            ))}</Row>
            <T v="xs">Tap a star: 1 is poor, 5 is excellent.</T>
          </Card>
        ) : null}
        {t.status === 'completed' && t.driver ? (
          <Card>
            <Row style={{ justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <T v="h3">{t.driver.favourite ? `${favName} is a favourite driver` : `Ride with ${favName} again?`}</T>
                <T v="xs">{t.driver.favourite ? 'Your trips go to them first when they’re free and close by.' : 'Tap the heart to save them as a favourite. Your trips go to them first when they’re free and close by.'}</T>
              </View>
              <Pressable accessibilityRole="button" accessibilityState={{ selected: !!t.driver.favourite, busy: favBusy }}
                accessibilityLabel={t.driver.favourite ? `Remove ${favName} from your favourite drivers` : `Save ${favName} as a favourite driver`} onPress={toggleFav}
                style={{ width: 52, height: 52, borderRadius: radius.pill, borderWidth: 1, borderColor: t.driver.favourite ? c.acc : c.line, alignItems: 'center', justifyContent: 'center', backgroundColor: c.pan, opacity: favBusy ? 0.6 : 1 }}>
                <T v="h2" color={t.driver.favourite ? c.acc : c.mut}>{t.driver.favourite ? '♥' : '♡'}</T>
              </Pressable>
            </Row>
          </Card>
        ) : null}
        {t.status === 'completed' ? <Button title="Left something behind? Get help" kind="ghost" onPress={() => router.push(`/help/new?category=lost&tripId=${t.id}`)} /> : null}
        {t.status === 'completed' && t.chatOpen ? <T v="xs">You can message your driver here for 24 hours after the trip. Your numbers stay hidden.</T> : null}
        {['completed', 'cancelled'].includes(t.status) ? <Button title="Get help with this trip" kind="ghost" onPress={() => router.push(`/help/new?tripId=${t.id}`)} /> : null}
        {t.status === 'cancelled' && t.cancelReason ? <T v="sm">{`Cancelled: ${({ no_show: 'the driver waited 5 minutes at pickup (no-show)', mistake: 'requested by mistake', too_long: 'driver taking too long', driver_asked: 'driver asked you to cancel', plans_changed: 'plans changed', wrong_pickup: 'wrong pickup', other_ride: 'found another ride', safety: 'you felt unsafe', other: 'other' } as Record<string, string>)[t.cancelReason] ?? t.cancelReason}`}</T> : null}
        {t.status === 'cancelled' && t.cancelFeeCents ? <Alert tone="warn" title={`Cancellation fee ${R(t.cancelFeeCents)}`}><T v="xs">Charged to your payment method and paid to your driver for their time. Think it was unfair? Get help below.</T></Alert> : null}
        {t.status === 'cancelled' && t.cancelFeeCents ? <Button title="Dispute this fee" kind="ghost" onPress={() => router.push(`/help/new?category=fare&tripId=${t.id}`)} /> : null}
        {['completed', 'cancelled', 'no_driver'].includes(t.status) ? <Button title={t.status === 'completed' ? 'Done' : 'Back to home'} onPress={() => router.replace('/ride')} /> : null}
        {err ? <Alert tone="sos" title={err} /> : null}
    </>
  );

  // After the trip there is nothing to watch on the map: show the receipt, tip and rating as a normal page.
  if (t.status === 'completed') return <Screen>{header}{body}</Screen>;
  const start = car ?? t.pickup;
  return (
    <MapSheet snap={snap} onSnap={setSnap} peek={searching ? SEARCH_PEEK : live ? 290 : 200} header={header}
      map={
        <MapView ref={map} style={{ flex: 1 }} zoomEnabled scrollEnabled rotateEnabled={false} pitchEnabled={false} showsBuildings={false}
          initialRegion={{ latitude: start.lat, longitude: start.lng, latitudeDelta: 0.03, longitudeDelta: 0.03 }}
          onPanDrag={() => { if (!moving.current) setFollow(false); }}>
          {!searching && t.routeLock?.line?.length ? <Polyline coordinates={t.routeLock.line.map(([a, b]) => ({ latitude: a, longitude: b }))} strokeColor={c.route} strokeWidth={5} /> : null}
          <Marker coordinate={{ latitude: t.pickup.lat, longitude: t.pickup.lng }} title="Pickup" description={t.pickup.address} pinColor={c.ink} />
          {t.dropoff.lat != null ? <Marker coordinate={{ latitude: t.dropoff.lat!, longitude: t.dropoff.lng! }} title="Destination" description={t.dropoff.address} pinColor={c.acc} /> : null}
          {car ? (
            <Marker coordinate={{ latitude: car.lat, longitude: car.lng }} title={t.driver?.plate} description={t.driver ? `${t.driver.colour} ${t.driver.vehicle}` : undefined}
              anchor={{ x: 0.5, y: 0.5 }} flat rotation={car.heading} tracksViewChanges={false}><CarDot /></Marker>
          ) : null}
        </MapView>
      }
      overlay={<>{searching ? <Radar bottom={SEARCH_PEEK} /> : null}{!follow ? (
        <MapButton label={car ? 'Follow the car again' : 'Back to the pickup'} onPress={() => setFollow(true)} style={{ position: 'absolute', right: 16, top: 48 }}>
          <View style={{ width: 18, height: 18, borderRadius: 9, borderWidth: 2, borderColor: c.ink, alignItems: 'center', justifyContent: 'center' }}>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.ink }} />
          </View>
        </MapButton>
      ) : null}
      </>}>
      {body}
    </MapSheet>
  );
}
