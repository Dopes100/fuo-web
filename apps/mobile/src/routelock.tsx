/**
 * Route lock (server: modules/trips/routelock.ts). The look is quiet; the safety logic all lives on the server.
 *  - RoutePicker: the recommended road (quickest, then shortest), its time and distance, "Route lock on",
 *    and the other roads folded away under "Other routes".
 *  - RouteLockCard: on the trip, one line ("Locked"); tap to change the road. A short note when the road changes.
 *  - RouteCheck: "Is everything OK?" with 20 seconds to enter the PIN, or Help. (Unchanged.)
 *  - useRiderPing: the rider's phone tells FUO it is still there, with its GPS, every 10 seconds. (Unchanged.)
 *  - DriverRouteNote: the driver sees the road and that leaving it alerts FUO security.
 */
import { ReactNode, useEffect, useRef, useState } from 'react';
import { Modal, Pressable, TextInput, Vibration, View } from 'react-native';
import * as Location from 'expo-location';
import { api, RouteChoice, RouteOption, Stop, Trip } from './api';
import { font, radius, useTheme } from './theme';
import { Alert, Button, Card, T, errMsg } from './ui';
import { say, useReadAloud } from './speech';

export type { RouteOption };
const mins = (s: number) => `${Math.max(1, Math.round(s / 60))} min`;
const kms = (m: number) => `${(m / 1000).toFixed(1)} km`;
const mk = (o: { durationS: number; distanceM: number }) => `${mins(o.durationS)} · ${kms(o.distanceM)}`;
/** Recommended: the quickest road by the provider's travel time (live traffic when the maps provider gives it), then the shortest. */
export const recommended = (o: RouteOption[]) => [...o].sort((a, b) => a.durationS - b.durationS || a.distanceM - b.distanceM)[0]?.choice;

const Bar = ({ color }: { color: string }) => <View style={{ width: 22, height: 4, borderRadius: 3, backgroundColor: color }} />;
function Lock({ text }: { text: string }) {
  const { c } = useTheme();
  return <T v="xs" color={c.mut} style={{ fontSize: 11 }}>{`🔒︎ ${text}`}</T>;
}

/** The other roads, folded: a grey line, time and distance. */
function Others({ options, value, rec, onPick, busy }: { options: RouteOption[]; value: RouteChoice | null; rec?: RouteChoice; onPick: (c: RouteChoice) => void; busy?: boolean }) {
  const { c } = useTheme();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Other routes">
      {options.filter((o) => o.choice !== value).map((o) => (
        <Pressable key={o.choice} accessibilityRole="radio" aria-checked={false} disabled={busy} onPress={() => onPick(o.choice)}
          accessibilityLabel={`${o.choice === rec ? 'Recommended route, ' : 'Route, '}${mins(o.durationS)}, ${kms(o.distanceM)}`}
          style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 9, opacity: pressed || busy ? 0.6 : 1 })}>
          <View style={{ opacity: 0.5 }}><Bar color={c.mut} /></View>
          <T v="sm" style={{ flex: 1 }}>{mk(o)}</T>
          {o.choice === rec ? <T v="xs" color={c.mut}>Recommended</T> : null}
        </Pressable>
      ))}
    </View>
  );
}

function Panel({ children }: { children: ReactNode }) {
  const { c } = useTheme();
  return <View style={{ backgroundColor: c.pan2, borderRadius: radius.md, paddingHorizontal: 12 }}>{children}</View>;
}

/** Booking: the recommended road is chosen for you. Other roads are one tap away. The fare does not change with the road. */
export function RoutePicker({ stops, value, onChange, onRoads }: { stops: Stop[]; value: RouteChoice; onChange: (c: RouteChoice) => void; onRoads?: (o: RouteOption[]) => void }) {
  const { c } = useTheme();
  const [options, setOptions] = useState<RouteOption[]>([]);
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState('');
  const key = JSON.stringify(stops.map((s) => [s.lat, s.lng]));
  useEffect(() => {
    if (stops.length < 2) return;
    setErr(''); setOpen(false);
    api<{ options: RouteOption[] }>('POST', '/v1/routes/options', { stops: stops.map((s) => ({ lat: s.lat, lng: s.lng })) })
      .then((r) => { setOptions(r.options); onRoads?.(r.options); const rec = recommended(r.options); if (rec) onChange(rec); })
      .catch((e) => setErr(errMsg(e)));
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!options.length && !err) return null;
  if (!options.length) return <T v="xs">{`Routes not available: ${err}`}</T>;
  const rec = recommended(options);
  const cur = options.find((o) => o.choice === value) ?? options[0];
  return (
    <Panel>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10 }}
        accessible accessibilityLabel={`${cur.choice === rec ? 'Recommended route' : 'Your route'}, ${mins(cur.durationS)}, ${kms(cur.distanceM)}. Route lock on.`}>
        <Bar color={c.route} />
        <View style={{ flex: 1 }}>
          <T v="sm" color={c.ink} style={{ fontFamily: font.medium }}>{cur.choice === rec ? 'Recommended route' : 'Your route'}</T>
          <T v="xs">{mk(cur)}</T>
        </View>
        <Lock text="Route lock on" />
      </View>
      {options.length > 1 ? (
        <Pressable onPress={() => setOpen(!open)} accessibilityRole="button" aria-expanded={open}
          style={{ borderTopWidth: 1, borderTopColor: c.line, paddingVertical: 8 }}>
          <T v="xs" color={c.mut}>{`Other routes (${options.length - 1}) ${open ? '▴' : '▾'}`}</T>
        </Pressable>
      ) : null}
      {open ? <Others options={options} value={cur.choice} rec={rec} onPick={(x) => { onChange(x); setOpen(false); }} /> : null}
      {options[0]?.approximate && open ? <T v="xs" style={{ paddingBottom: 8 }}>Roads are approximate until a maps provider is connected.</T> : null}
    </Panel>
  );
}

/** Trip (rider): one line while all is well. Tap to change the road; a short note says when it changed. */
export function RouteLockCard({ t, onChange }: { t: Trip; onChange: () => void }) {
  const { c } = useTheme();
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<RouteOption[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const seen = useRef<string | null>(null);
  const rl = t.routeLock;
  const lineKey = rl ? `${rl.choice}:${rl.line?.length ?? 0}:${rl.line?.[0]?.join(',') ?? ''}` : null;
  useEffect(() => {
    // The road changed (by the rider, or moved by FUO): say so quietly for 20 seconds.
    if (!lineKey) return;
    if (seen.current && seen.current !== lineKey) { setNote('Route updated · your driver has been told'); const i = setTimeout(() => setNote(''), 20000); seen.current = lineKey; return () => clearTimeout(i); }
    seen.current = lineKey;
  }, [lineKey]);
  if (!rl || !['requested', 'offered', 'accepted', 'arrived', 'in_progress'].includes(t.status)) return null;
  const state = rl.watch?.state ?? 'ok';
  if (state === 'sos') return (
    <Alert tone="sos" title="FUO is sending help">The car left your route. Our control room has your location and is sending help. Your trusted contacts have been told. Stay calm.</Alert>
  );
  const show = () => {
    setOpen(!open); setErr('');
    if (!open) api<{ options: RouteOption[] }>('GET', `/v1/trips/${t.id}/routes`).then((r) => setOptions(r.options)).catch((e) => setErr(errMsg(e)));
  };
  const pick = async (choice: RouteChoice) => {
    setBusy(true); setErr('');
    try { await api('POST', `/v1/trips/${t.id}/route`, { choice }); setOpen(false); onChange(); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const rec = rl.options?.length ? recommended(rl.options as RouteOption[]) : rl.choice;
  return (
    <Panel>
      <Pressable onPress={show} accessibilityRole="button" aria-expanded={open}
        accessibilityLabel={`${rl.choice === rec ? 'Recommended route' : 'Your route'}${rl.durationS ? `, ${mins(rl.durationS)}` : ''}. Route locked. Change route`}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10 }}>
        <Bar color={c.route} />
        <View style={{ flex: 1 }}>
          <T v="sm" color={c.ink} style={{ fontFamily: font.medium }}>{rl.choice === rec ? 'Recommended route' : 'Your route'}</T>
          {rl.durationS && rl.distanceM ? <T v="xs">{mk({ durationS: rl.durationS, distanceM: rl.distanceM })}</T> : null}
        </View>
        <Lock text="Locked" />
        <T v="xs" color={c.mut}>{open ? '▴' : '▾'}</T>
      </Pressable>
      {note ? <T v="xs" style={{ paddingLeft: 32, paddingBottom: 9, marginTop: -4 }}>{note}</T> : null}
      {open && options.length ? <Others options={options} value={rl.choice} rec={recommended(options)} onPick={pick} busy={busy} /> : null}
      {open && options.length ? <T v="xs" style={{ paddingBottom: 8 }}>From where the car is now. Your driver is told at once.</T> : null}
      {err ? <T v="xs" style={{ paddingBottom: 8 }}>{err}</T> : null}
    </Panel>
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
            keyboardType="number-pad" maxLength={4} autoFocus secureTextEntry accessibilityLabel="Your trip PIN" placeholder="PIN" placeholderTextColor={c.ph}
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
        // With its accuracy: FUO counts a rough fix only as "the phone is still here", never as the car leaving the road.
        const acc = p.coords.accuracy;
        const r = await api<{ state?: string }>('POST', `/v1/trips/${id}/ping`, { lat: p.coords.latitude, lng: p.coords.longitude, ...(acc != null && acc >= 0 ? { accuracyM: acc } : {}) });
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
      {rl.durationS && rl.distanceM ? <T v="h3">{mk({ durationS: rl.durationS, distanceM: rl.distanceM })}</T> : null}
      <T v="xs">{rl.warning}</T>
    </Card>
  );
}
