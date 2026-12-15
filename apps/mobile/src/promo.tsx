/**
 * Small panels for features riders and drivers expect from other apps:
 * promo codes (book), refer-a-friend (account), change destination (live trip) and heading home (driver).
 * Each calls the real API; nothing here is simulated.
 */
import { useEffect, useState } from 'react';
import { Pressable, Share, View } from 'react-native';
import { api } from './api';
import { useTheme, radius } from './theme';
import { T, Button, Card, Row, Chip, Input, Alert, errMsg } from './ui';
import { R } from './money';

type Place = { key: string; name: string; area?: string; lat: number; lng: number };

/** A FUO place search (the same list as booking). */
export function PlacePicker({ label, onPick }: { label: string; onPick: (p: { lat: number; lng: number; address: string }) => void }) {
  const { c } = useTheme();
  const [q, setQ] = useState('');
  const [list, setList] = useState<Place[]>([]);
  useEffect(() => {
    const text = q.trim();
    if (text.length < 2) { setList([]); return; }
    const id = setTimeout(() => api<Place[]>('GET', `/v1/places?q=${encodeURIComponent(text)}`).then((r) => setList(r.slice(0, 5))).catch(() => setList([])), 250);
    return () => clearTimeout(id);
  }, [q]);
  return (
    <View style={{ gap: 6 }}>
      <Input label={label} value={q} onChangeText={setQ} placeholder="Search a place" autoCapitalize="words" />
      {list.map((p) => (
        <Pressable key={p.key} accessibilityRole="button" onPress={() => { onPick({ lat: p.lat, lng: p.lng, address: p.name }); setQ(''); setList([]); }}
          style={{ paddingVertical: 10, paddingHorizontal: 12, borderRadius: radius.md, backgroundColor: c.pan2 }}>
          <T v="sm" color={c.ink}>{p.name}</T>{p.area ? <T v="xs">{p.area}</T> : null}
        </Pressable>
      ))}
    </View>
  );
}

/** Booking: add a promo or friend's code. Checked against the quote by the server before booking. */
export function PromoField({ quoteId, fareTotal, onChange }: { quoteId: string; fareTotal: number; onChange: (code: string | null, centsOff: number) => void }) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [ok, setOk] = useState<{ code: string; centsOff: number; description: string; youPayCents: number } | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { setOk(null); onChange(null, 0); }, [quoteId]);    // a new quote needs checking again
  const apply = async () => {
    setBusy(true); setErr('');
    try { const r = await api<any>('POST', '/v1/promos/check', { code, quoteId }); setOk(r); onChange(r.code, r.centsOff); }
    catch (e) { setErr(errMsg(e)); onChange(null, 0); } finally { setBusy(false); }
  };
  if (ok) return (
    <Row style={{ justifyContent: 'space-between', alignItems: 'center' }}>
      <T v="sm">{`${ok.code} · −${R(ok.centsOff)} · you pay ${R(ok.youPayCents)}`}</T>
      <Chip label="Remove" onPress={() => { setOk(null); setCode(''); onChange(null, 0); }} />
    </Row>
  );
  if (!open) return <Chip label="Add a promo code" onPress={() => setOpen(true)} />;
  return (
    <View style={{ gap: 6 }}>
      <Row style={{ alignItems: 'flex-end' }}>
        <View style={{ flex: 2 }}><Input label="Promo or friend's code" value={code} onChangeText={(v) => setCode(v.toUpperCase())} autoCapitalize="characters" maxLength={24} /></View>
        <Button title="Apply" kind="ghost" style={{ flex: 1 }} busy={busy} disabled={code.trim().length < 4} onPress={apply} />
      </Row>
      {err ? <T v="xs">{err}</T> : <T v="xs">{`FUO pays the discount. Your driver still gets their full share of ${R(fareTotal)}.`}</T>}
    </View>
  );
}

/** Account: my refer-a-friend code. */
export function ReferralCard() {
  const [r, setR] = useState<any>(null);
  useEffect(() => { api('GET', '/v1/me/referral').then(setR).catch(() => {}); }, []);
  if (!r) return null;
  return (
    <Card>
      <T v="ey">Invite friends</T>
      <T v="h3">{`Give ${R(r.friendGetsCents)}, get ${R(r.youGetCents)}`}</T>
      <T v="sm">{`Friends get ${R(r.friendGetsCents)} off their first trip with your code. You get ${R(r.youGetCents)} in your FUO Wallet when they ride.`}</T>
      <Row style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <T v="h2">{r.code}</T>
        <Button title="Share" kind="ghost" onPress={() => Share.share({ message: r.shareText }).catch(() => {})} />
      </Row>
      <T v="xs">{`${r.friendsJoined} joined · ${r.friendsRode} rode · ${R(r.earnedCents)} earned`}</T>
    </Card>
  );
}

/** Live trip (rider): change the drop-off. The server prices it again and tells the driver. */
export function ChangeDestination({ tripId, onDone }: { tripId: string; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'sos'; text: string } | null>(null);
  if (!open) return (
    <>
      {msg ? <Alert tone={msg.tone} title={msg.text} /> : null}
      <Button title="Change destination" kind="ghost" onPress={() => { setOpen(true); setMsg(null); }} />
    </>
  );
  return (
    <Card>
      <PlacePicker label="New destination" onPick={(p) => api<any>('POST', `/v1/trips/${tripId}/destination`, p)
        .then((r) => { setMsg({ tone: 'ok', text: `Going to ${r.dropoff}. New price ${R(r.fareCents)} (was ${R(r.oldFareCents)}). Your driver has been told.` }); setOpen(false); onDone(); })
        .catch((e) => setMsg({ tone: 'sos', text: errMsg(e) }))} />
      {msg ? <T v="xs">{msg.text}</T> : <T v="xs">The price is worked out again with the same rates. Deliveries, VIP and day hire can't be changed here.</T>}
      <Button title="Keep my destination" kind="ghost" onPress={() => setOpen(false)} />
    </Card>
  );
}

/** Driver: Heading home (only trips that end closer to home; twice a day). */
export function HeadingHome() {
  const [on, setOn] = useState<{ address: string; usesLeftToday: number } | null>(null);
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState('');
  return (
    <Card>
      <T v="ey">Heading home</T>
      {on ? (
        <>
          <T v="sm">{`Only trips that end closer to ${on.address}. ${on.usesLeftToday} more today.`}</T>
          <Button title="Turn off" kind="ghost" onPress={() => api('DELETE', '/v1/driver/heading-home').then(() => setOn(null)).catch((e) => setErr(errMsg(e)))} />
        </>
      ) : open ? (
        <PlacePicker label="Where are you going?" onPick={(p) => api<any>('PUT', '/v1/driver/heading-home', p).then((r) => { setOn(r); setOpen(false); setErr(''); }).catch((e) => setErr(errMsg(e)))} />
      ) : (
        <>
          <T v="sm">Finishing for the day? Get only trips going your way. Twice a day.</T>
          <Button title="Set where I'm going" kind="ghost" onPress={() => setOpen(true)} />
        </>
      )}
      {err ? <T v="xs">{err}</T> : null}
    </Card>
  );
}
