/**
 * Driver navigation map: a tilted 3D view that follows the car heading-up (pitch 60°, buildings on),
 * with the pickup or drop-off marked, and one tap to hand the route to Waze or Google Maps for spoken turn-by-turn.
 * Uses react-native-maps' camera API on Android and iOS; the web preview shows the placeholder map.
 */
import { useEffect, useRef, useState } from 'react';
import { Image, Linking, Platform, View } from 'react-native';
import MapView, { Marker, Polyline } from 'react-native-maps';
import * as Location from 'expo-location';
import { Trip } from './api';
import { carRear, useTheme, radius } from './theme';
import { T, Button, Row } from './ui';

type Fix = { lat: number; lng: number; heading: number; speedKmh: number };

export function NavMap({ trip }: { trip: Trip }) {
  const { c } = useTheme();
  const map = useRef<MapView>(null);
  const [fix, setFix] = useState<Fix | null>(null);
  const [tilt, setTilt] = useState(true);
  const toPickup = trip.status !== 'in_progress';
  // Route lock: on the trip the driver follows the road the rider chose, not the one a navigation app picks.
  const locked = !toPickup && trip.routeLock?.line?.length ? trip.routeLock.line : null;
  const target = toPickup ? trip.pickup : trip.dropoff.lat != null ? { lat: trip.dropoff.lat!, lng: trip.dropoff.lng!, address: trip.dropoff.address ?? '' } : null;

  useEffect(() => {
    let sub: Location.LocationSubscription | null = null;
    Location.watchPositionAsync({ accuracy: Location.Accuracy.BestForNavigation, timeInterval: 2000, distanceInterval: 5 }, (p) =>
      setFix({ lat: p.coords.latitude, lng: p.coords.longitude, heading: p.coords.heading && p.coords.heading >= 0 ? p.coords.heading : 0, speedKmh: Math.max(0, Math.round((p.coords.speed ?? 0) * 3.6)) }))
      .then((s) => { sub = s; }).catch(() => {});
    return () => sub?.remove();
  }, []);

  useEffect(() => {
    if (!fix) return;
    map.current?.animateCamera?.({ center: { latitude: fix.lat, longitude: fix.lng }, pitch: tilt ? 60 : 0, heading: tilt ? fix.heading : 0, zoom: tilt ? 17.5 : 15 }, { duration: 900 });
  }, [fix, tilt]);

  const open = (app: 'waze' | 'google') => {
    if (!target) return;
    const { lat, lng } = target;
    if (locked && app === 'google') {
      // Up to 3 points along the chosen road as waypoints, so Google Maps keeps to it.
      const via = [0.25, 0.5, 0.75].map((f) => locked[Math.floor(f * (locked.length - 1))]).map(([a, b]) => `${a},${b}`).join('|');
      Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&waypoints=${encodeURIComponent(via)}&travelmode=driving`).catch(() => {});
      return;
    }
    const url = app === 'waze' ? `https://waze.com/ul?ll=${lat},${lng}&navigate=yes`
      : Platform.OS === 'ios' ? `comgooglemaps://?daddr=${lat},${lng}&directionsmode=driving` : `google.navigation:q=${lat},${lng}`;
    Linking.openURL(url).catch(() => Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`));
  };

  return (
    <View style={{ gap: 8 }}>
      <View style={{ height: 300, borderRadius: radius.lg, overflow: 'hidden', backgroundColor: c.pan2 }}>
        <MapView ref={map} style={{ flex: 1 }} showsUserLocation={!(tilt && fix)} showsBuildings showsTraffic pitchEnabled rotateEnabled showsCompass={false}
          initialCamera={{ center: { latitude: trip.pickup.lat, longitude: trip.pickup.lng }, pitch: 60, heading: 0, zoom: 16, altitude: 600 }}>
          {target ? <Marker coordinate={{ latitude: target.lat, longitude: target.lng }} title={toPickup ? 'Pickup' : 'Drop-off'} description={target.address} pinColor={toPickup ? c.ink : c.acc} /> : null}
          {locked ? <Polyline coordinates={locked.map(([a, b]) => ({ latitude: a, longitude: b }))} strokeColor={c.acc} strokeWidth={5} /> : null}
          {fix && target && !locked ? <Polyline coordinates={[{ latitude: fix.lat, longitude: fix.lng }, { latitude: target.lat, longitude: target.lng }]} strokeColor={c.acc} strokeWidth={4} lineDashPattern={[6, 6]} /> : null}
          {fix && tilt ? <Marker coordinate={{ latitude: fix.lat, longitude: fix.lng }} anchor={{ x: 0.5, y: 0.62 }} flat={false} tracksViewChanges={false}><Image source={carRear} style={{ width: 56, height: 49 }} resizeMode="contain" /></Marker> : null}
        </MapView>
        <View style={{ position: 'absolute', left: 10, top: 10, right: 10, backgroundColor: '#111a2bee', borderRadius: radius.md, padding: 10 }}>
          <T v="sm" color="#fff">{toPickup ? `To pickup · ${trip.pickup.address}` : trip.dropoff.address ? `To drop-off · ${trip.dropoff.address}` : 'Destination shown after the PIN'}</T>
          {fix ? <T v="xs" color="#ffffffbb">{`${fix.speedKmh} km/h`}</T> : <T v="xs" color="#ffffffbb">Waiting for GPS…</T>}
        </View>
      </View>
      <Row>
        <Button title="Waze" kind="ghost" style={{ flex: 1, paddingHorizontal: 8 }} disabled={!target} onPress={() => open('waze')} />
        <Button title="Google Maps" kind="ghost" style={{ flex: 1.7, paddingHorizontal: 8 }} disabled={!target} onPress={() => open('google')} />
        <Button title={tilt ? '2D' : '3D'} kind="ghost" style={{ flex: 0.8, paddingHorizontal: 8 }} onPress={() => setTilt(!tilt)} />
      </Row>
      {locked ? <T v="xs">Google Maps gets the rider's route. Waze picks its own road: if you use it, keep to the line on this map.</T> : null}
    </View>
  );
}
