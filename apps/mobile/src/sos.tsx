/** Hold-to-send SOS (1.5 s hold so it is never sent by accident). The alert is saved on the server before it answers. */
import { useRef, useState } from 'react';
import { Animated, Linking, Pressable, Text, View } from 'react-native';
import * as Location from 'expo-location';
import * as Haptics from 'expo-haptics';
import * as Crypto from 'expo-crypto';
import { api } from './api';
import { font, radius, useTheme } from './theme';
import { T } from './ui';

// Trusted contacts, cached while online so the SMS fallback works with no data.
let cachedContacts: string | null = null;
export function cacheContacts(list: unknown[]) { cachedContacts = JSON.stringify(list); }

export function SosButton({ tripId, compact }: { tripId?: string; compact?: boolean }) {
  const { c } = useTheme();
  const fill = useRef(new Animated.Value(0)).current;
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  const [info, setInfo] = useState('');
  const ref = useRef(Crypto.randomUUID());

  const fire = async () => {
    setState('sending');
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
    let location: { lat: number; lng: number } | null = null, accuracyM: number | undefined;
    try {
      const p = await Location.getLastKnownPositionAsync() ?? await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
      if (p) { location = { lat: p.coords.latitude, lng: p.coords.longitude }; accuracyM = p.coords.accuracy ?? undefined; }
    } catch {}
    // Retry up to 5 times with the SAME clientRef: the server makes it one incident, never five.
    for (let i = 0; i < 5; i++) {
      try {
        const r = await api('POST', '/v1/safety/sos', { kind: 'sos', tripId, location, accuracyM, clientRef: ref.current });
        setState('sent');
        setInfo(r.unit ? `${r.unit.unit} is on the way · about ${r.unit.etaMin} min` : 'The control room is calling you now');
        return;
      } catch { await new Promise((res) => setTimeout(res, 1500 * (i + 1))); }
    }
    setState('failed'); setInfo('No data connection. Send the SMS that just opened, or call 10111 / 112 now.');
    // Offline fallback: open an SMS to the trusted contacts with the location (works without mobile data).
    try {
      const contacts: { phone: string; notify_on_sos: boolean }[] = JSON.parse(cachedContacts ?? '[]');
      const to = contacts.filter((x) => x.notify_on_sos).map((x) => x.phone).join(',');
      const where = location ? ` I am here: https://maps.google.com/?q=${location.lat.toFixed(5)},${location.lng.toFixed(5)}` : '';
      if (to) await Linking.openURL(`sms:${to}?body=${encodeURIComponent(`FUO SOS: I need help now.${where}`)}`);
    } catch {}
  };

  const start = () => { Animated.timing(fill, { toValue: 1, duration: 1500, useNativeDriver: false }).start(({ finished }) => finished && fire()); };
  const cancel = () => { if (state === 'idle') { fill.stopAnimation(); Animated.timing(fill, { toValue: 0, duration: 150, useNativeDriver: false }).start(); } };

  if (state === 'sent' || state === 'failed') {
    return (
      <View style={{ backgroundColor: state === 'sent' ? c.sos : c.warn, borderRadius: radius.xl, padding: 16, gap: 4 }}>
        <Text style={{ color: '#fff', fontFamily: font.bold, fontSize: 18 }}>{state === 'sent' ? 'Help is coming' : 'Could not reach FUO'}</Text>
        <Text style={{ color: '#fff', fontFamily: font.regular, fontSize: 14 }}>{info}</Text>
      </View>
    );
  }
  return (
    <Pressable onPressIn={start} onPressOut={cancel} accessibilityRole="button" accessibilityLabel="Hold for SOS"
      style={{ borderRadius: radius.pill, overflow: 'hidden', backgroundColor: c.pan, borderWidth: 2, borderColor: c.sos, height: compact ? 48 : 64, justifyContent: 'center' }}>
      <Animated.View style={{ position: 'absolute', left: 0, top: 0, bottom: 0, backgroundColor: c.sos, width: fill.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] }) }} />
      <Text style={{ textAlign: 'center', color: c.ink, fontFamily: font.black, fontSize: compact ? 16 : 20, letterSpacing: 1 }}>{state === 'sending' ? 'SENDING…' : 'HOLD FOR SOS'}</Text>
    </Pressable>
  );
}
export function SosNote() { return <T v="xs">Hold for 1.5 seconds. FUO's control room gets your live location and sends armed response.</T>; }
