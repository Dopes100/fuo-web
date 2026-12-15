/** Live trip (prototype trip sheet): status, driver and plate, PIN, live map, SOS, then receipt, tip and rating. */
import { BankCheckCard, TripMoneyCard } from '../../payments';
import { ChangeDestination } from '../../promo';
import { RiderCancel } from '../../cancel';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Image, Pressable, Text, View } from 'react-native';
import MapView, { Marker, Polyline } from 'react-native-maps';
import { router, useLocalSearchParams } from 'expo-router';
import { api, Trip } from '../../api';
import { subscribe } from '../../realtime';
import { carRear, font, radius, useTheme } from '../../theme';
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
  requested: ['Finding your driver', 'Checking verified drivers near you.'],
  offered: ['Finding your driver', 'A nearby driver is looking at your request.'],
  accepted: ['Your driver is on the way', 'Check the number plate before you get in.'],
  arrived: ['Your driver is here', 'Check the plate, then show your PIN.'],
  in_progress: ['On your way', 'Your trip is shared with FUO’s control room.'],
  completed: ['You have arrived', 'Thank you for riding with FUO.'],
  cancelled: ['Trip cancelled', ''],
  no_driver: ['No driver available', 'No verified driver could take this trip. Please try again or choose another ride.'],
};

/** Compass bearing (degrees) from a to b, to point the 3D map the way the car is driving. */
function bearing(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const r = Math.PI / 180, y = Math.sin((b.lng - a.lng) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - a.lng) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}

export default function TripScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { c } = useTheme();
  const [t, setT] = useState<Trip | null>(null);
  const [car, setCar] = useState<{ lat: number; lng: number } | null>(null);
  const [zone, setZone] = useState<{ zone: string; label?: string } | null>(null);
  const [receipt, setReceipt] = useState<any>(null);
  const [rated, setRated] = useState(false);
  const [tipped, setTipped] = useState(0);
  const [err, setErr] = useState('');
  const [snap, setSnap] = useState<Snap>('half');
  const [follow, setFollow] = useState(true);            // keep the car in view until the rider moves the map
  const [tilt, setTilt] = useState(true);                // 3D: tilted, heading-up, buildings on, following the car
  const heading = useRef(0);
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
      setCar((prev) => { if (typeof ev.heading === 'number') heading.current = ev.heading; else if (prev) heading.current = bearing(prev, ev); return { lat: ev.lat, lng: ev.lng }; }); if (ev.zone) setZone({ zone: ev.zone, label: ev.zoneLabel }); }
  }), [id, load]);
  useEffect(() => {
    const at = car ?? t?.pickup;
    if (!follow || !at) return;
    moving.current = true;
    if (car && tilt && map.current?.animateCamera) map.current.animateCamera({ center: { latitude: at.lat, longitude: at.lng }, pitch: 55, heading: heading.current, zoom: 16.5 }, { duration: 800 });
    else map.current?.animateToRegion({ latitude: at.lat, longitude: at.lng, latitudeDelta: 0.03, longitudeDelta: 0.03 }, 500);
    setTimeout(() => { moving.current = false; }, 700);
  }, [car, t?.pickup?.lat, follow, tilt]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (t?.status === 'completed' && !receipt) api('GET', `/v1/me/receipts/${id}`).then(setReceipt).catch(() => {}); }, [t?.status, id, receipt]);

  if (!t) return <Screen><T v="h2">Loading trip…</T>{err ? <Alert tone="sos" title={err} /> : null}</Screen>;
  const [h, sub] = HEAD[t.status];
  const live = ['accepted', 'arrived', 'in_progress'].includes(t.status);
  const searching = ['requested', 'offered'].includes(t.status);

  const header = (
    <>
      <ConnectionBanner />
      <T v="ey">{t.ref}</T>
      <T v="h1">{h}</T>
      {sub ? <T v="sm">{sub}</T> : null}
      {t.driver && live ? <T v="sm" numberOfLines={1}>{`${t.driver.name} · ${t.driver.colour} ${t.driver.vehicle} · ${t.driver.plate}`}</T> : null}
      {/* SOS stays in the always-visible part of the sheet, even when it is lowered to see the map. */}
      {live || searching ? <SosButton tripId={t.id} compact /> : null}
      {readAloud ? <Button title="Hear trip status" kind="ghost" onPress={() => say(spoken(t, true))} /> : null}
    </>
  );
  const body = (
    <>
      <BankCheckCard action={t.paymentAction} onDone={load} />
      <PayAgainCard t={t} onDone={load} />
      <LateDriverCard t={t} onDone={load} />
      <GpsNote t={t} />
      <RouteCheck t={t} onDone={load} />
      {t.vip ? <VipTripCard trip={t} onChange={load} /> : null}
      <RouteLockCard t={t} onChange={load} />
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
          <RiderCancel t={t} onDone={load} onError={setErr} />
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
            {receipt.data.breakdown?.note ? <T v="xs">{receipt.data.breakdown.note}</T> : null}
          </Card>
        ) : null}
        {['completed', 'cancelled'].includes(t.status) ? <TripMoneyCard tripId={t.id} status={t.paymentStatus} /> : null}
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
        {t.status === 'completed' ? <Button title="Left something behind? Get help" kind="ghost" onPress={() => router.push(`/help/new?category=lost&tripId=${t.id}`)} /> : null}
        {t.status === 'completed' && t.chatOpen ? <T v="xs">You can message your driver here for 24 hours after the trip. Your numbers stay hidden.</T> : null}
        {['completed', 'cancelled'].includes(t.status) ? <Button title="Get help with this trip" kind="ghost" onPress={() => router.push(`/help/new?tripId=${t.id}`)} /> : null}
        {t.status === 'cancelled' && t.cancelReason ? <T v="sm">{`Cancelled: ${({ no_show: 'the driver waited 5 minutes at pickup (no-show)', mistake: 'requested by mistake', too_long: 'driver taking too long', driver_asked: 'driver asked you to cancel', plans_changed: 'plans changed', wrong_pickup: 'wrong pickup', other_ride: 'found another ride', safety: 'you felt unsafe', other: 'other' } as Record<string, string>)[t.cancelReason] ?? t.cancelReason}`}</T> : null}
        {t.status === 'cancelled' && t.cancelFeeCents ? <Alert tone="warn" title={`Cancellation fee ${R(t.cancelFeeCents)}`}><T v="xs">Charged to your payment method and paid to your driver for their time. Think it was unfair? Get help below.</T></Alert> : null}
        {t.status === 'cancelled' && t.cancelFeeCents ? <Button title="Dispute this fee" kind="ghost" onPress={() => router.push(`/help/new?category=fare&tripId=${t.id}`)} /> : null}
        {['completed', 'cancelled', 'no_driver'].includes(t.status) ? <Button title="Done" onPress={() => router.replace('/ride')} /> : null}
        {err ? <Alert tone="sos" title={err} /> : null}
    </>
  );

  // After the trip there is nothing to watch on the map: show the receipt, tip and rating as a normal page.
  if (t.status === 'completed') return <Screen>{header}{body}</Screen>;
  const start = car ?? t.pickup;
  return (
    <MapSheet snap={snap} onSnap={setSnap} peek={live || searching ? 290 : 200} header={header}
      map={
        <MapView ref={map} style={{ flex: 1 }} zoomEnabled scrollEnabled rotateEnabled={tilt} pitchEnabled={tilt} showsBuildings
          initialRegion={{ latitude: start.lat, longitude: start.lng, latitudeDelta: 0.03, longitudeDelta: 0.03 }}
          onPanDrag={() => { if (!moving.current) setFollow(false); }}>
          {t.routeLock?.line?.length ? <Polyline coordinates={t.routeLock.line.map(([a, b]) => ({ latitude: a, longitude: b }))} strokeColor={c.acc} strokeWidth={4} /> : null}
          <Marker coordinate={{ latitude: t.pickup.lat, longitude: t.pickup.lng }} title="Pickup" description={t.pickup.address} pinColor={c.ink} />
          {t.dropoff.lat != null ? <Marker coordinate={{ latitude: t.dropoff.lat!, longitude: t.dropoff.lng! }} title="Destination" description={t.dropoff.address} pinColor={c.acc} /> : null}
          {car && tilt ? (
            <Marker coordinate={{ latitude: car.lat, longitude: car.lng }} title={t.driver?.plate} description={t.driver ? `${t.driver.colour} ${t.driver.vehicle}` : undefined}
              anchor={{ x: 0.5, y: 0.62 }} flat={false} tracksViewChanges={false}><Image source={carRear} style={{ width: 56, height: 49 }} resizeMode="contain" /></Marker>
          ) : car ? <Marker coordinate={{ latitude: car.lat, longitude: car.lng }} title={t.driver?.plate} description={t.driver ? `${t.driver.colour} ${t.driver.vehicle}` : undefined} pinColor={c.ok} /> : null}
        </MapView>
      }
      overlay={<>{!follow ? (
        <MapButton label={car ? 'Follow the car again' : 'Back to the pickup'} onPress={() => setFollow(true)} style={{ position: 'absolute', right: 16, top: 48 }}>
          <View style={{ width: 18, height: 18, borderRadius: 9, borderWidth: 2, borderColor: c.ink, alignItems: 'center', justifyContent: 'center' }}>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.ink }} />
          </View>
        </MapButton>
      ) : null}
      {car ? (
        <MapButton label={tilt ? 'Flat map' : '3D map'} onPress={() => setTilt(!tilt)} style={{ position: 'absolute', right: 16, top: follow ? 48 : 104 }}>
          <Text style={{ fontFamily: font.bold, fontSize: 12, color: c.ink }}>{tilt ? '2D' : '3D'}</Text>
        </MapButton>
      ) : null}</>}>
      {body}
    </MapSheet>
  );
}
