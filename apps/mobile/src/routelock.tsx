/**
 * Route lock (server: modules/trips/routelock.ts).
 *  - RoutePicker: fastest / medium / slowest at booking.
 *  - RouteLockCard: the chosen road on the trip, "On the way: change route", and the SOS notice.
 *  - RouteCheck: "Is everything OK?" with 20 seconds to enter the PIN, or Help.
 *  - useRiderPing: the rider's phone tells FUO it is still there, with its GPS, every 10 seconds.
 *  - DriverRouteNote: the driver sees the road and that leaving it alerts FUO security.
 */
import { useEffect, useRef, useState } from 'react';
import { Modal, Pressable, TextInput, Vibration, View } from 'react-native';
import * as Location from 'expo-location';
import { api, RouteChoice, RouteOption, Stop, Trip } from './api';
import { font, radius, useTheme } from './theme';
import { Alert, Button, Card, T, errMsg } from './ui';
import { say, useReadAloud } from './speech';

const mins = (s: number) => `${Math.max(1, Math.round(s / 60))} min`;
const kms = (m: number) => `${(m / 1000).toFixed(1)} km`;

function Options({ options, value, onPick, busy }: { options: RouteOption[]; value: RouteChoice | null; onPick: (c: RouteChoice) => void; busy?: boolean }) {
  const { c } = useTheme();
  return (
    <View style={{ flexDirection: 'row', gap: 8 }}>
      {options.map((o) => {
        const on = o.choice === value;
        return (
          <Pressable key={o.choice} accessibilityRole="radio" aria-checked={on} aria-disabled={!!busy} disabled={busy}
            accessibilityLabel={`${o.label} route, ${mins(o.durationS)}, ${kms(o.distanceM)}`} onPress={() => onPick(o.choice)}
            style={{ flex: 1, paddingVertical: 10, paddingHorizontal: 8, borderRadius: radius.md, borderWidth: 1, borderColor: on ? c.acc : c.line, backgroundColor: on ? c.pan2 : c.pan, alignItems: 'center', gap: 2 }}>
            <T v="sm" color={on ? c.ink : c.mut} style={{ fontFamily: on ? font.medium : font.regular }}>{o.label}</T>
            <T v="xs">{`${mins(o.durationS)} · ${kms(o.distanceM)}`}</T>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Booking: choose the road. The fare does not change with the road. */
export function RoutePicker({ stops, value, onChange }: { stops: Stop[]; value: RouteChoice; onChange: (c: RouteChoice) => void }) {
  const [options, setOptions] = useState<RouteOption[]>([]);
  const [err, setErr] = useState('');
  const key = JSON.stringify(stops.map((s) => [s.lat, s.lng]));
  useEffect(() => {
    if (stops.length < 2) return;
    setErr('');
    api<{ options: RouteOption[] }>('POST', '/v1/routes/options', { stops: stops.map((s) => ({ lat: s.lat, lng: s.lng })) })
      .then((r) => { setOptions(r.options); if (!r.options.some((o) => o.choice === value)) onChange('fastest'); })
      .catch((e) => setErr(errMsg(e)));
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!options.length && !err) return null;
  return (
    <Card>
      <T v="ey">Route lock</T>
      {options.length ? <Options options={options} value={value} onPick={onChange} /> : null}
      <T v="xs">Your driver must keep to this road. If the car leaves it, FUO checks on you and sends help if you don't answer. The price stays the same.</T>
      {options[0]?.approximate ? <T v="xs">Roads shown are approximate until a maps provider is connected.</T> : null}
      {err ? <T v="xs">{`Routes not available: ${err}`}</T> : null}
    </Card>
  );
}

/** Trip (rider): the locked road, change it on the way, and what happens if the car leaves it. */
export function RouteLockCard({ t, onChange }: { t: Trip; onChange: () => void }) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<RouteOption[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const rl = t.routeLock;
  if (!rl || !['requested', 'offered', 'accepted', 'arrived', 'in_progress'].includes(t.status)) return null;
  const state = rl.watch?.state ?? 'ok';
  const show = () => {
    setOpen(!open); setErr('');
    if (!open) api<{ options: RouteOption[] }>('GET', `/v1/trips/${t.id}/routes`).then((r) => setOptions(r.options)).catch((e) => setErr(errMsg(e)));
  };
  const pick = async (choice: RouteChoice) => {
    setBusy(true); setErr('');
    try { await api('POST', `/v1/trips/${t.id}/route`, { choice }); setOpen(false); onChange(); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <>
      {state === 'sos' ? (
        <Alert tone="sos" title="FUO is sending help">The car left your route. Our control room has your location and is sending help. Your trusted contacts have been told. Stay calm.</Alert>
      ) : null}
      <Card>
        <T v="ey">Route lock</T>
        <T v="h3">{`${rl.label} route${rl.durationS ? ` · ${mins(rl.durationS)}` : ''}`}</T>
        <T v="xs">Your driver must keep to it. FUO watches the trip and checks on you if the car leaves it.</T>
        {state !== 'sos' ? <Button title={open ? 'Keep this route' : 'On the way: change route'} kind="ghost" onPress={show} /> : null}
        {open && options.length ? <Options options={options} value={rl.choice} onPick={pick} busy={busy} /> : null}
        {open && options.length ? <T v="xs">From where the car is now. Your driver is told at once.</T> : null}
        {err ? <T v="xs">{err}</T> : null}
      </Card>
    </>
  );
}

/** "Is everything OK?": 20 seconds to enter the PIN, or press Help. No answer means FUO sends help. */
export function RouteCheck({ t, onDone }: { t: Trip; onDone: () => void }) {
  const { c } = useTheme();
  const readAloud = useReadAloud();
  const w = t.routeLock?.watch;
  const open = w?.state === 'checking' && !!w.expiresAt;
  const [left, setLeft] = useState(20);
  const [pin, setPin] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const spoke = useRef<string | null>(null);
  useEffect(() => {
    if (!open) return;
    const tick = () => setLeft(Math.max(0, Math.ceil((Date.parse(w!.expiresAt!) - Date.now()) / 1000)));
    tick();
    if (spoke.current !== w!.expiresAt) {
      spoke.current = w!.expiresAt;
      setPin(''); setErr('');
      Vibration.vibrate([0, 400, 200, 400]);
      if (readAloud) say('Is everything OK? Your car has left your route. Say nothing. Enter your PIN, or press Help.');
    }
    const i = setInterval(tick, 500);
    return () => clearInterval(i);
  }, [open, w?.expiresAt]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!open) return null;
  const answer = async (body: { pin?: string; help?: boolean }) => {
    setBusy(true); setErr('');
    try { await api('POST', `/v1/trips/${t.id}/route-check`, body); onDone(); } catch (e) { setErr(errMsg(e)); setPin(''); } finally { setBusy(false); }
  };
  return (
    <Modal transparent animationType="fade" visible onRequestClose={() => {}}>
      <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', justifyContent: 'center', padding: 20 }}>
        <View accessibilityViewIsModal style={{ backgroundColor: c.bg, borderRadius: radius.xl, padding: 20, gap: 12 }}>
          <T v="ey">Route lock</T>
          <T v="h2">Is everything OK?</T>
          <T v="sm">{`Your car has left the route you chose. Enter your trip PIN within ${left} seconds, or FUO sends help.`}</T>
          <TextInput value={pin} onChangeText={(x) => { const v = x.replace(/\D/g, '').slice(0, 4); setPin(v); if (v.length === 4) answer({ pin: v }); }}
            keyboardType="number-pad" maxLength={4} autoFocus secureTextEntry accessibilityLabel="Your trip PIN" placeholder="PIN" placeholderTextColor={c.mut}
            style={{ borderWidth: 1, borderColor: c.line, borderRadius: radius.md, paddingVertical: 12, textAlign: 'center', fontSize: 28, letterSpacing: 12, color: c.ink, fontFamily: font.medium, backgroundColor: c.pan }} />
          <T v="xs">The PIN you showed your driver at pickup.</T>
          {err ? <T v="xs" color={c.sos}>{err}</T> : null}
          <Button title="I need help" kind="sos" onPress={() => answer({ help: true })} busy={busy} />
        </View>
      </View>
    </Modal>
  );
}

/** Rider's phone: "still here" with its GPS every 10 s during the trip, so FUO notices if a phone goes silent. */
export function useRiderPing(t: Trip | null, onState: (s: string) => void) {
  const live = t?.status === 'in_progress' && !!t.routeLock;
  const id = t?.id;
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (!live || !id) return;
    let stop = false;
    const ping = async () => {
      try {
        const perm = await Location.getForegroundPermissionsAsync();
        if (!perm.granted || stop) return;
        const p = (await Location.getLastKnownPositionAsync({ maxAge: 15000 })) ?? (await Location.getCurrentPositionAsync({}));
        const r = await api<{ state?: string }>('POST', `/v1/trips/${id}/ping`, { lat: p.coords.latitude, lng: p.coords.longitude });
        if (r.state && r.state !== last.current) { last.current = r.state; onState(r.state); }
      } catch { /* the server notices the silence; nothing to show here */ }
    };
    ping();
    const i = setInterval(ping, 10000);
    return () => { stop = true; clearInterval(i); };
  }, [live, id]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Driver: the rider's road and the warning. */
export function DriverRouteNote({ t }: { t: Trip }) {
  const rl = t.routeLock;
  if (!rl?.warning || !['accepted', 'arrived', 'in_progress'].includes(t.status)) return null;
  return (
    <Card>
      <T v="ey">Rider's route</T>
      <T v="h3">{`${rl.label}${rl.durationS ? ` · ${mins(rl.durationS)}` : ''}${rl.distanceM ? ` · ${kms(rl.distanceM)}` : ''}`}</T>
      <T v="xs">{rl.warning}</T>
    </Card>
  );
}
