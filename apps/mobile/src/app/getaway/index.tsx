/**
 * FUO Getaway: plan a holiday with a private driver, compare the four arrangements, book it,
 * and see my holidays. Prices come only from the server (POST /v1/getaway/quote):
 * nothing is priced on the phone.
 */
import { useCallback, useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { api } from '../../api';
import { font, radius, space, useTheme } from '../../theme';
import { Alert, Button, Card, Chip, Input, Row, Screen, T, errMsg } from '../../ui';
import { R } from '../../money';

type Place = { name: string; area?: string; lat: number; lng: number };
type Tab = 'plan' | 'mine';

const pad = (n: number) => String(n).padStart(2, '0');
const dstr = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const inDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return dstr(d); };
const isoAt = (date: string, time: string) => { const d = new Date(`${date}T${time}`); return isNaN(d.getTime()) ? null : d.toISOString(); };
const day = (ts: string | null) => ts ? new Date(ts).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' }) : '-';
const placeText = (p: Place) => `${p.name}${p.area ? `, ${p.area}` : ''}`;
const placeBody = (p: Place) => ({ lat: p.lat, lng: p.lng, address: placeText(p) });
const STATUS: Record<string, string> = { pending: 'Waiting for payment', confirmed: 'Confirmed', replacing: 'Finding a new driver', in_progress: 'On the road', completed: 'Completed', cancelled: 'Cancelled' };

function Pill({ label, tone }: { label: string; tone?: 'ok' | 'warn' | 'bad' }) {
  const { c } = useTheme();
  const col = tone === 'ok' ? c.ok : tone === 'warn' ? c.warn : tone === 'bad' ? c.sos : c.mut;
  return <View style={{ alignSelf: 'flex-start', borderRadius: radius.pill, borderWidth: 1, borderColor: col, paddingHorizontal: 10, paddingVertical: 3 }}>
    <T v="xs" color={col}>{label}</T></View>;
}

function Counter({ label, sub, value, min, max, onChange }: { label: string; sub?: string; value: number; min: number; max: number; onChange: (n: number) => void }) {
  const { c } = useTheme();
  const b = (d: number, s: string) => (
    <Pressable accessibilityRole="button" accessibilityLabel={`${d < 0 ? 'Fewer' : 'More'} ${label.toLowerCase()}`} disabled={d < 0 ? value <= min : value >= max} onPress={() => onChange(value + d)}
      style={{ width: 34, height: 34, borderRadius: 17, borderWidth: 1, borderColor: c.line, alignItems: 'center', justifyContent: 'center', opacity: (d < 0 ? value <= min : value >= max) ? 0.35 : 1 }}>
      <T color={c.ink}>{s}</T>
    </Pressable>
  );
  return (
    <Row style={{ justifyContent: 'space-between' }}>
      <View style={{ flex: 1 }}><T v="sm" color={c.ink}>{label}</T>{sub ? <T v="xs">{sub}</T> : null}</View>
      <Row style={{ gap: 10 }}>{b(-1, '−')}<T v="h3">{value}</T>{b(1, '+')}</Row>
    </Row>
  );
}

/** A searchable place field: type, tap a result. The chosen place is what the server receives. */
function PlacePick({ label, value, onPick }: { label: string; value: Place | null; onPick: (p: Place | null) => void }) {
  const { c } = useTheme();
  const [text, setText] = useState(value ? placeText(value) : '');
  const [list, setList] = useState<any[]>([]);
  useEffect(() => {
    const q = text.trim();
    if (q.length < 2) return;   // the render hides old results until the text is long enough
    const t = setTimeout(() => { api<any[]>('GET', `/v1/places/search?q=${encodeURIComponent(q)}`).then(setList).catch(() => setList([])); }, 300);
    return () => clearTimeout(t);
  }, [text]);
  return (
    <View style={{ gap: 6 }}>
      <Input label={label} value={text} placeholder="Search a place, e.g. Sandton City" autoCorrect={false}
        onChangeText={(x) => { setText(x); if (value) onPick(null); }} />
      {text.trim().length >= 2 && list.length ? (
        <View style={{ borderRadius: radius.md, borderWidth: 1, borderColor: c.line, backgroundColor: c.pan, overflow: 'hidden' }}>
          {list.map((p, i) => (
            <Pressable key={p.key ?? i} accessibilityRole="button" onPress={() => { onPick(p); setText(p.name); setList([]); }}
              style={({ pressed }) => ({ padding: 12, borderTopWidth: i ? 1 : 0, borderTopColor: c.line, backgroundColor: pressed ? c.pan2 : 'transparent' })}>
              <T v="sm" color={c.ink}>{p.name}</T>
              {p.area ? <T v="xs">{p.area}</T> : null}
            </Pressable>
          ))}
        </View>
      ) : null}
      {value ? <T v="xs" color={c.ok}>Chosen: {placeText(value)}</T> : null}
    </View>
  );
}

export default function Getaway() {
  const { c } = useTheme();
  const [tab, setTab] = useState<Tab>('plan');
  const [pickup, setPickup] = useState<Place | null>(null);
  const [dest, setDest] = useState<Place | null>(null);
  const [departDate, setDepartDate] = useState(inDays(5));
  const [departTime, setDepartTime] = useState('08:00');
  const [returnDate, setReturnDate] = useState(inDays(7));
  const [returnTime, setReturnTime] = useState('18:00');
  const [adults, setAdults] = useState(2);
  const [children, setChildren] = useState(0);
  const [bags, setBags] = useState(2);
  const [childSeats, setChildSeats] = useState(0);
  const [instructions, setInstructions] = useState('');
  const [serviceStart, setServiceStart] = useState('08:00');
  const [serviceEnd, setServiceEnd] = useState('18:00');
  const [accommodation, setAccommodation] = useState<'included' | 'customer'>('included');
  const [quote, setQuote] = useState<any | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [booked, setBooked] = useState<any | null>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [mine, setMine] = useState<any[] | null>(null);

  const loadMine = useCallback(() => {
    api<any[]>('GET', '/v1/getaway/bookings').then(setMine).catch((e) => { setMine([]); setErr(errMsg(e)); });
  }, []);
  useFocusEffect(useCallback(() => { if (tab === 'mine') loadMine(); }, [tab, loadMine]));

  const planBody = (departAt: string, returnAt: string | null) => ({
    pickup: placeBody(pickup!), destination: placeBody(dest!), stops: [], departAt, returnAt,
    adults, children, bags, childSeats, instructions: instructions.trim() || undefined,
  });

  async function getQuote() {
    setErr(''); setBooked(null);
    const departAt = isoAt(departDate, departTime), returnAt = isoAt(returnDate, returnTime);
    if (!pickup || !dest) return setErr('Choose where you leave from and where you are going.');
    if (!departAt) return setErr('Enter the departure date (YYYY-MM-DD) and time (HH:MM).');
    if (returnAt && returnAt <= departAt) return setErr('The return must be after the departure.');
    setBusy('quote');
    try {
      const q = await api<any>('POST', '/v1/getaway/quote', { ...planBody(departAt, returnAt), category: category ?? undefined, accommodation });
      setQuote(q);
      setCategory(q.category);
      setPicked(null);
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(''); }
  }

  async function requote(cat: string | null, acc: 'included' | 'customer' = accommodation) {
    const departAt = isoAt(departDate, departTime), returnAt = isoAt(returnDate, returnTime);
    if (!departAt || !pickup || !dest) return;
    try {
      const q = await api<any>('POST', '/v1/getaway/quote', { ...planBody(departAt, returnAt), category: cat ?? undefined, accommodation: acc });
      setQuote(q); setCategory(q.category); setPicked(null);
    } catch (e) { setErr(errMsg(e)); }
  }
  function pickCategory(k: string) { setCategory(k); requote(k); }
  function pickAccommodation(a: 'included' | 'customer') { setAccommodation(a); if (quote) requote(category, a); }

  async function book(arrangement: string) {
    const departAt = isoAt(departDate, departTime), returnAt = isoAt(returnDate, returnTime);
    if (!departAt || !category) return;
    setErr(''); setBusy(arrangement);
    try {
      const r = await api<any>('POST', '/v1/getaway/bookings', {
        ...planBody(departAt, returnAt), category, arrangement, accommodation,
        serviceHours: arrangement === 'dedicated' ? { start: serviceStart, end: serviceEnd } : null,
      });
      setBooked(r); setQuote(null); setMine(null);
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(''); }
  }

  const tabs = (
    <View style={{ flexDirection: 'row', gap: 8 }}>
      <Chip label="Plan a holiday" on={tab === 'plan'} onPress={() => setTab('plan')} />
      <Chip label="My Getaways" on={tab === 'mine'} onPress={() => setTab('mine')} />
    </View>
  );

  if (tab === 'mine') {
    return (
      <Screen>
        <View style={{ marginTop: space(3) }}>
          <T v="ey">FUO Getaway</T>
          <T v="h1">My Getaways</T>
          <T v="sm" style={{ marginTop: 6 }}>Your holiday bookings, past and upcoming.</T>
        </View>
        {tabs}
        {err ? <Alert tone="warn" title="Something went wrong">{err}</Alert> : null}
        {!mine ? <Card><T v="sm">Loading your holidays…</T></Card>
          : mine.length === 0 ? <Card><T v="sm">No holidays yet. Plan one and it will appear here.</T></Card>
          : mine.map((b) => (
            <Card key={b.id} onPress={() => router.push(`/getaway/${b.id}`)}>
              <Row style={{ justifyContent: 'space-between' }}>
                <T v="h3">{b.destination_address}</T><Pill label={STATUS[b.status] ?? b.status} tone={b.status === 'confirmed' || b.status === 'in_progress' ? 'ok' : b.status === 'cancelled' ? 'bad' : 'warn'} />
              </Row>
              <T v="xs">{b.ref} · {day(b.depart_at)}{b.return_at ? ` → ${day(b.return_at)}` : ''}</T>
              <Row style={{ justifyContent: 'space-between' }}>
                <T v="xs">{b.category?.replace(/_/g, ' ')} · {b.arrangement}</T><T v="sm" color={c.ink}>{R(Number(b.total_cents))}</T>
              </Row>
            </Card>
          ))}
      </Screen>
    );
  }

  return (
    <Screen>
      <View style={{ marginTop: space(3) }}>
        <T v="ey">FUO Getaway</T>
        <T v="h1">Holiday travel</T>
        <T v="sm" style={{ marginTop: 6 }}>A private driver for your holiday: shuttle and 4×4 vehicles only, priced per kilometre and per driver day.</T>
      </View>
      {tabs}
      {err ? <Alert tone="warn" title="Check this">{err}</Alert> : null}

      {booked ? (
        <Card>
          <Pill label="Booked · waiting for a driver" tone="warn" />
          <T v="h2" style={{ marginTop: 8 }}>You&apos;re booked, {booked.payments?.people?.[0]?.name?.split(' ')[0] ?? ''}.</T>
          <T v="sm">Booking {booked.ref}. We have offered it to {booked.offeredTo ?? 0} available driver{(booked.offeredTo ?? 0) === 1 ? '' : 's'}.</T>
          <Row style={{ justifyContent: 'space-between', marginTop: 6 }}><T v="sm">Total</T><T v="h3">{R(booked.price?.totalCents ?? 0)}</T></Row>
          <T v="xs">It is confirmed once it is fully paid and a driver has accepted. You can pay now or split the fare with your group.</T>
          <Button title="Open my getaway" onPress={() => router.push(`/getaway/${booked.id}`)} />
          <Button kind="ghost" title="Plan another holiday" onPress={() => setBooked(null)} />
        </Card>
      ) : (
        <Card>
          <T v="ey">Where and when</T>
          <PlacePick label="Leaving from" value={pickup} onPick={setPickup} />
          <PlacePick label="Going to" value={dest} onPick={setDest} />
          <Row style={{ gap: 8 }}>
            <View style={{ flex: 1 }}><Input label="Departure date" value={departDate} onChangeText={setDepartDate} placeholder="YYYY-MM-DD" autoCorrect={false} /></View>
            <View style={{ width: 92 }}><Input label="Time" value={departTime} onChangeText={setDepartTime} placeholder="08:00" autoCorrect={false} /></View>
          </Row>
          <Row style={{ gap: 8 }}>
            <View style={{ flex: 1 }}><Input label="Return date" value={returnDate} onChangeText={setReturnDate} placeholder="YYYY-MM-DD" autoCorrect={false} /></View>
            <View style={{ width: 92 }}><Input label="Time" value={returnTime} onChangeText={setReturnTime} placeholder="18:00" autoCorrect={false} /></View>
          </Row>
          <T v="xs">At least 5 days before departure. Leave the return date empty for a one-way transfer.</T>
          <Counter label="Adults" value={adults} min={1} max={30} onChange={setAdults} />
          <Counter label="Children" value={children} min={0} max={30} onChange={setChildren} />
          <Counter label="Bags" value={bags} min={0} max={40} onChange={setBags} />
          <Counter label="Child seats" sub="Extra charge per seat" value={childSeats} min={0} max={10} onChange={setChildSeats} />
          <Input label="Anything the driver should know? (optional)" value={instructions} onChangeText={setInstructions} placeholder="e.g. collect us at the airport entrance" multiline />
          <Button title="See prices" busy={busy === 'quote'} onPress={getQuote} />
        </Card>
      )}

      {quote ? (
        <Card>
          <T v="ey">Choose a vehicle</T>
          <T v="xs">{quote.distance?.outboundKm} km out{quote.distance?.returnKm ? `, ${quote.distance.returnKm} km back` : ''}{quote.nights != null ? ` · ${quote.nights} night${quote.nights === 1 ? '' : 's'}, ${quote.days} days` : ''} · {quote.passengers} travelling</T>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
            {quote.vehicles.map((v: any) => (
              <Pressable key={v.key} accessibilityRole="button" accessibilityState={{ selected: category === v.key, disabled: !v.fits }} disabled={!v.fits}
                onPress={() => pickCategory(v.key)}
                style={{ width: '48%', padding: 10, borderRadius: radius.md, borderWidth: 1, borderColor: category === v.key ? c.ink : c.line, backgroundColor: category === v.key ? c.pan2 : c.pan, opacity: v.fits ? 1 : 0.4 }}>
                <T v="sm" color={c.ink} style={{ fontFamily: font.medium }}>{v.name}</T>
                <T v="xs">{v.passengers} seats · {v.bags} bags</T>
                <T v="xs">{v.fits ? (v.estimate != null ? `From ${R(v.estimate)}` : '') : 'Too small for this group'}</T>
              </Pressable>
            ))}
          </View>

          <T v="ey" style={{ marginTop: 10 }}>How your driver works</T>
          <Row style={{ flexWrap: 'wrap', gap: 6 }}>
            <Chip label="Driver accommodation included" on={accommodation === 'included'} onPress={() => pickAccommodation('included')} />
            <Chip label="We provide the room" on={accommodation === 'customer'} onPress={() => pickAccommodation('customer')} />
          </Row>

          {quote.arrangements.map((a: any) => (
            <Pressable key={a.arrangement} onPress={() => setPicked(a.arrangement)} accessibilityRole="button" accessibilityState={{ selected: picked === a.arrangement, disabled: !a.available }} disabled={!a.available}
              style={{ borderRadius: radius.lg, borderWidth: picked === a.arrangement ? 2 : 1, borderColor: picked === a.arrangement ? c.ink : c.line, padding: 12, gap: 4, backgroundColor: c.pan, opacity: a.available ? 1 : 0.55 }}>
              <Row style={{ justifyContent: 'space-between' }}>
                <T v="h3">{a.letter} · {a.name}</T>
                <T v="h3">{a.available ? R(a.totalCents) : 'Not possible'}</T>
              </Row>
              <T v="xs">{a.summary}</T>
              {a.available ? <T v="xs">{a.serviceDays} driver day{a.serviceDays === 1 ? '' : 's'} · {a.accommodationNights} night{a.accommodationNights === 1 ? '' : 's'} paid to the driver</T>
                : <T v="xs" color={c.warn}>{a.unavailableReason}</T>}
              {a.notes?.length ? <T v="xs">{a.notes.join(' ')}</T> : null}
            </Pressable>
          ))}

          {picked === 'dedicated' ? (
            <View style={{ gap: 6 }}>
              <T v="ey">Your chauffeur&apos;s day</T>
              <Row style={{ gap: 8 }}>
                <View style={{ flex: 1 }}><Input label="From" value={serviceStart} onChangeText={setServiceStart} placeholder="08:00" /></View>
                <View style={{ flex: 1 }}><Input label="To" value={serviceEnd} onChangeText={setServiceEnd} placeholder="18:00" /></View>
              </Row>
              <T v="xs">At most 10 hours a day, with breaks. Drivers do not work around the clock.</T>
            </View>
          ) : null}

          <Button title={picked ? `Book · ${R(quote.arrangements.find((a: any) => a.arrangement === picked)?.totalCents ?? 0)}` : 'Choose how your driver works'} disabled={!picked} busy={!!picked && busy === picked} onPress={() => picked && book(picked)} />
          <T v="xs">You are not charged yet. FUO confirms the holiday once it is fully paid and a driver has accepted.</T>
        </Card>
      ) : null}
    </Screen>
  );
}
