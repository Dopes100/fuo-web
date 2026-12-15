/**
 * FUO VIP Escort & Protection (platform apps/api/src/modules/pricing/vip.ts):
 * progressive booking panel, the client's pending / quoted booking card, and a security company's request list.
 * Prices always come from the server quote (POST /v1/quotes with options.vip); nothing is priced on the phone.
 */
import { useCallback, useEffect, useState } from 'react';
import { Pressable, Switch, View } from 'react-native';
import { api } from './api';
import { font, radius, useTheme } from './theme';
import { T, Button, Card, Row, Chip, Input, Alert, errMsg } from './ui';
import { R } from './money';

export type VipService = 'vehicle_escort' | 'protection_officer' | 'chauffeur_protection' | 'executive_convoy';
export type VipBookingType = 'point_to_point' | 'return' | 'hourly' | 'half_day' | 'full_day' | 'multi_day';
export type VipReturnMode = 'immediate' | 'standby' | 'scheduled' | 'different_date';
export type VipExtra = 'discreet' | 'meet_greet' | 'standby' | 'overnight' | 'armoured' | 'luggage' | 'chauffeur';
export interface VipOptions {
  service: VipService; purpose: string; bookingType: VipBookingType; hours?: number; days?: number; returnMode?: VipReturnMode;
  waitHours?: number; officers: { unarmed: number; armed: number }; vehicles: number; extras: VipExtra[]; passengers?: number;
  specialRequirements?: string; confidential?: boolean; returnAt?: string;
}
export interface VipQuote { lines: { code: string; label: string; cents: number | null }[]; totalCents: number; vatCents: number; officers: number; needsQuote: string[]; needsApproval: string[] }

export const SERVICES: [VipService, string, string, [number, number]][] = [
  ['vehicle_escort', 'VIP Vehicle Escort', 'An escort vehicle follows your car', [1, 3]],
  ['protection_officer', 'Personal Protection Officer', 'An officer stays with you', [0, 3]],
  ['chauffeur_protection', 'VIP Chauffeur & Protection', 'A chauffeur and protection team', [0, 3]],
  ['executive_convoy', 'Executive Convoy', 'Two or three escort vehicles', [2, 3]],
];
const PURPOSES: [string, string][] = [['personal', 'Personal travel'], ['airport', 'Airport transfer'], ['business', 'Business meeting'], ['delegation', 'Corporate delegation'],
  ['event', 'Private event'], ['holiday', 'Holiday travel'], ['long_distance', 'Long-distance travel'], ['other', 'Other']];
const TYPES: [VipBookingType, string, string][] = [['point_to_point', 'Point-to-point', 'By distance · R2,000 booking base + R45/km per escort vehicle'], ['return', 'Return trip', 'Total return distance'],
  ['hourly', 'Hourly', 'R80 per officer per hour'], ['half_day', 'Half-day', 'R400 per officer'], ['full_day', 'Full-day', 'R780 per officer'], ['multi_day', 'Multi-day', 'R650 per officer per day, minimum 2 days']];
const RETURNS: [VipReturnMode, string][] = [['immediate', 'Return straight away'], ['standby', 'Team waits at the destination'], ['scheduled', 'Return at a set time'], ['different_date', 'Return on another day']];
const EXTRAS: [VipExtra, string][] = [['discreet', 'Discreet security presence'], ['meet_greet', 'Airport meet & greet'], ['standby', 'Standby at destination'], ['overnight', 'Overnight protection'],
  ['armoured', 'Armoured vehicle'], ['luggage', 'Luggage assistance'], ['chauffeur', 'VIP chauffeur service']];
const NEEDS: Record<string, string> = { armed_protection: 'Armed protection needs approval', executive_convoy: 'Executive Convoy needs approval', armoured_vehicle: 'Armoured vehicle needs approval',
  five_or_more_officers: '5 or more officers: custom quotation' };
export const needWord = (k: string) => NEEDS[k] ?? `${EXTRAS.find(([x]) => `extra_${x}` === k)?.[1] ?? k}: custom quotation`;

export const defaultVip = (): VipOptions => ({ service: 'vehicle_escort', purpose: 'personal', bookingType: 'point_to_point', officers: { unarmed: 1, armed: 0 }, vehicles: 1, extras: [], passengers: 1 });
export const ownCar = (v: VipOptions) => v.service === 'vehicle_escort' || v.service === 'executive_convoy';
const waits = (v: VipOptions) => (v.bookingType === 'return' && (v.returnMode === 'standby' || v.returnMode === 'scheduled')) || v.extras.includes('standby');
/** What the server expects: only the fields that apply to the chosen booking type. */
export function cleanVip(v: VipOptions): VipOptions {
  const o: VipOptions = { ...v, hours: undefined, days: undefined, returnMode: undefined, waitHours: undefined, returnAt: undefined };
  if (v.bookingType === 'hourly') o.hours = v.hours ?? 4;
  if (v.bookingType === 'multi_day') o.days = v.days ?? 2;
  if (v.bookingType === 'return') { o.returnMode = v.returnMode ?? 'immediate'; if (o.returnMode === 'scheduled' || o.returnMode === 'different_date') o.returnAt = v.returnAt; }
  if (waits(o)) o.waitHours = v.waitHours ?? 2;
  if (!o.specialRequirements) delete o.specialRequirements;
  return o;
}

function Step({ n, title }: { n: number; title: string }) {
  const { c } = useTheme();
  return (
    <Row style={{ gap: 8, marginTop: 10 }}>
      <View style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: c.pan2, alignItems: 'center', justifyContent: 'center' }}><T v="xs" color={c.ink}>{n}</T></View>
      <T v="ey">{title}</T>
    </Row>
  );
}
function Counter({ label, sub, value, min, max, onChange }: { label: string; sub: string; value: number; min: number; max: number; onChange: (n: number) => void }) {
  const { c } = useTheme();
  const b = (d: number, s: string) => (
    <Pressable accessibilityRole="button" accessibilityLabel={`${d < 0 ? 'Fewer' : 'More'} ${label.toLowerCase()}`} disabled={d < 0 ? value <= min : value >= max} onPress={() => onChange(value + d)}
      style={{ width: 34, height: 34, borderRadius: 17, borderWidth: 1, borderColor: c.line, alignItems: 'center', justifyContent: 'center', opacity: (d < 0 ? value <= min : value >= max) ? 0.35 : 1 }}>
      <T color={c.ink}>{s}</T>
    </Pressable>
  );
  return (
    <Row style={{ justifyContent: 'space-between' }}>
      <View style={{ flex: 1 }}><T v="sm" color={c.ink}>{label}</T><T v="xs">{sub}</T></View>
      <Row style={{ gap: 10 }}>{b(-1, '−')}<T v="h3">{value}</T>{b(1, '+')}</Row>
    </Row>
  );
}

/** The progressive VIP panel. `quote` is the server's answer for the current choices. */
export function VipPanel({ v, set, car, setCar, quote, err }: {
  v: VipOptions; set: (v: VipOptions) => void; car: { car: string; registration: string }; setCar: (x: { car: string; registration: string }) => void;
  quote: VipQuote | null; err: string;
}) {
  const { c } = useTheme();
  const svc = SERVICES.find(([k]) => k === v.service)!;
  const [vlo, vhi] = svc[3];
  const off = v.officers.unarmed + v.officers.armed;
  const up = (p: Partial<VipOptions>) => set({ ...v, ...p });
  return (
    <Card>
      <T v="ey">FUO VIP Escort &amp; Protection</T>
      <T v="h3">Your journey. Your security.</T>
      <T v="xs">Protection teams and escort vehicles come only from PSIRA-licensed security companies that FUO has checked.</T>

      <Step n={1} title="Service" />
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {SERVICES.map(([k, n, d, [lo, hi]]) => (
          <Pressable key={k} accessibilityRole="button" accessibilityState={{ selected: v.service === k }} onPress={() => up({ service: k, vehicles: Math.min(hi, Math.max(lo, v.vehicles)) })}
            style={{ width: '48%', padding: 10, borderRadius: radius.md, borderWidth: 1, borderColor: v.service === k ? c.ink : c.line, backgroundColor: c.pan }}>
            <T v="sm" color={c.ink} style={{ fontFamily: font.medium }}>{n}</T><T v="xs">{d}</T>
          </Pressable>
        ))}
      </View>

      <Step n={2} title="Purpose of the trip" />
      <Row style={{ flexWrap: 'wrap', gap: 6 }}>{PURPOSES.map(([k, n]) => <Chip key={k} label={n} on={v.purpose === k} onPress={() => up({ purpose: k })} />)}</Row>

      <Step n={3} title="Booking type" />
      <Row style={{ flexWrap: 'wrap', gap: 6 }}>{TYPES.map(([k, n]) => <Chip key={k} label={n} on={v.bookingType === k} onPress={() => up({ bookingType: k })} />)}</Row>
      <T v="xs">{TYPES.find(([k]) => k === v.bookingType)![2]}</T>
      {v.bookingType === 'hourly' ? <Counter label="Protection hours" sub="1 to 24 hours" value={v.hours ?? 4} min={1} max={24} onChange={(n) => up({ hours: n })} /> : null}
      {v.bookingType === 'multi_day' ? <Counter label="Number of days" sub="Minimum 2 days" value={v.days ?? 2} min={2} max={30} onChange={(n) => up({ days: n })} /> : null}
      {v.bookingType === 'return' ? <Row style={{ flexWrap: 'wrap', gap: 6 }}>{RETURNS.map(([k, n]) => <Chip key={k} label={n} on={(v.returnMode ?? 'immediate') === k} onPress={() => up({ returnMode: k })} />)}</Row> : null}
      {v.bookingType === 'return' && (v.returnMode === 'scheduled' || v.returnMode === 'different_date')
        ? <Input label="Return date and time (YYYY-MM-DD HH:MM)" value={v.returnAt ? v.returnAt.slice(0, 16).replace('T', ' ') : ''} placeholder="2027-01-20 18:00"
            onChangeText={(x) => { const d = new Date(x.trim().replace(' ', 'T')); up({ returnAt: isNaN(d.getTime()) ? undefined : d.toISOString() }); }} />
        : null}
      {waits(v) ? <Counter label="Waiting time" sub="R80 per officer per hour, charged separately" value={v.waitHours ?? 2} min={1} max={24} onChange={(n) => up({ waitHours: n })} /> : null}

      <Step n={4} title="Protection" />
      <Counter label="Standard protection officers" sub="Unarmed · included in the package" value={v.officers.unarmed} min={v.officers.armed ? 0 : 1} max={20} onChange={(n) => up({ officers: { ...v.officers, unarmed: n } })} />
      <Counter label="Armed protection officers" sub="+R900 each per booking period" value={v.officers.armed} min={v.officers.unarmed ? 0 : 1} max={20} onChange={(n) => up({ officers: { ...v.officers, armed: n } })} />
      {v.officers.armed ? <Alert tone="warn" title="Armed protection is not guaranteed">It is subject to approval by the security provider. Your booking stays pending until they confirm.</Alert> : null}
      {off > 4 ? <Alert tone="warn" title="5 or more officers">The security provider sends you a custom quotation.</Alert> : null}

      <Step n={5} title="Escort vehicles" />
      <Counter label="Escort vehicles" sub={`R45/km each · ${vlo === vhi ? vlo : `${vlo} to ${vhi}`} for this service`} value={v.vehicles} min={vlo} max={vhi} onChange={(n) => up({ vehicles: n })} />

      <Step n={6} title="Journey details" />
      {ownCar(v) ? (
        <>
          <Input placeholder="Car we are escorting (make and model)" value={car.car} onChangeText={(x) => setCar({ ...car, car: x })} />
          <Input placeholder="Registration" autoCapitalize="characters" value={car.registration} onChangeText={(x) => setCar({ ...car, registration: x })} />
        </>
      ) : null}
      <Counter label="Passengers" sub="People travelling" value={v.passengers ?? 1} min={1} max={12} onChange={(n) => up({ passengers: n })} />
      <Input placeholder="Special requirements (optional)" maxLength={300} value={v.specialRequirements ?? ''} onChangeText={(x) => up({ specialRequirements: x })} />
      <Row style={{ justifyContent: 'space-between' }}>
        <View style={{ flex: 1 }}><T v="sm" color={c.ink}>Confidential booking</T><T v="xs">The team sees "Confidential client", not your name</T></View>
        <Switch value={!!v.confidential} onValueChange={(x) => up({ confidential: x })} />
      </Row>

      <Step n={7} title="Additional services" />
      <Row style={{ flexWrap: 'wrap', gap: 6 }}>{EXTRAS.map(([k, n]) => <Chip key={k} label={n} on={v.extras.includes(k)} onPress={() => up({ extras: v.extras.includes(k) ? v.extras.filter((x) => x !== k) : [...v.extras, k] })} />)}</Row>
      <T v="xs">Standby is charged as waiting time. Other services are priced by the security provider.</T>

      <Step n={8} title="Price summary" />
      {err ? <Alert tone="sos" title={err} /> : null}
      {quote ? (
        <View style={{ gap: 6 }}>
          {quote.lines.filter((l) => l.code !== 'vat').map((l) => (
            <Row key={l.code} style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <T v="xs" style={{ flex: 1 }}>{l.label}</T><T v="sm" color={c.ink}>{l.cents === null ? 'Quote' : l.cents ? R(l.cents) : 'Included'}</T>
            </Row>
          ))}
          <Row style={{ justifyContent: 'space-between' }}><T v="xs">Taxes</T><T v="xs">VAT 15% included · {R(quote.vatCents)}</T></Row>
          <Row style={{ justifyContent: 'space-between', borderTopWidth: 1, borderTopColor: c.line, paddingTop: 6 }}><T v="h3">Total{quote.needsQuote.length ? ' + quoted items' : ''}</T><T v="h3">{R(quote.totalCents)}</T></Row>
          {quote.needsQuote.length || quote.needsApproval.length
            ? <Alert tone="warn" title="Needs a security provider">{[...quote.needsApproval, ...quote.needsQuote].map(needWord).join('\n')}{'\n'}Your booking stays pending until an approved security company confirms it.</Alert>
            : null}
        </View>
      ) : <T v="xs">Working out your price…</T>}
      <T v="xs" style={{ textAlign: 'center', marginTop: 6 }}>FUO VIP — Your Journey. Your Security. Your Peace of Mind.</T>
    </Card>
  );
}

/** Trip screen: a VIP booking waiting for a security company, or a quotation to accept. */
export function VipTripCard({ trip, onChange }: { trip: any; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const v = trip.vip;
  if (!v) return null;
  const quoted = v.state === 'quoted';
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setErr(''); try { await fn(); onChange(); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); } };
  return (
    <Card>
      <T v="ey">FUO VIP · {SERVICES.find(([k]) => k === v.service)?.[1] ?? 'VIP Escort'}</T>
      {trip.status === 'pending_provider'
        ? <T v="sm">{quoted ? `${v.company?.name ?? 'The security company'} quoted ${R(v.quotedCents)}.` : 'Waiting for an approved security company.'}</T>
        : v.company ? <T v="sm">{`Your team is from ${v.company.name} (PSIRA ${v.company.psiraNo}).`}</T> : null}
      {trip.status === 'pending_provider' ? (v.needsApproval ?? []).concat(v.needsQuote ?? []).map((k: string) => <T key={k} v="xs">{needWord(k)}</T>) : null}
      <T v="xs">{`${v.officers?.unarmed ?? 0} standard and ${v.officers?.armed ?? 0} armed officer${(v.officers?.armed ?? 0) === 1 ? '' : 's'}${v.confidential ? ' · confidential booking' : ''}`}</T>
      {err ? <Alert tone="sos" title={err} /> : null}
      {trip.status === 'pending_provider' && quoted ? <Button title={`Accept ${R(v.quotedCents)}`} busy={busy} onPress={() => act(() => api('POST', `/v1/trips/${trip.id}/vip/accept-quote`))} /> : null}
      {trip.status === 'pending_provider' ? <Button title="Cancel request" kind="ghost" busy={busy} onPress={() => act(() => api('POST', `/v1/trips/${trip.id}/cancel`, { reason: 'VIP request cancelled' }))} /> : null}
    </Card>
  );
}

/** Security company: VIP bookings waiting for a provider. Approve, send a quotation or decline. */
export function VipRequests({ companyId }: { companyId: string }) {
  const { c } = useTheme();
  const [list, setList] = useState<any[] | null>(null);
  const [amt, setAmt] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');
  const load = useCallback(() => api<any[]>('GET', `/v1/security-companies/${companyId}/vip-requests`).then(setList).catch((e) => setErr(errMsg(e))), [companyId]);
  useEffect(() => { load(); }, [load]);
  const decide = async (r: any, decision: 'approve' | 'decline') => {
    setErr('');
    const quote = r.mode === 'quote' || r.needsQuote.length > 0;
    const rands = Number((amt[r.id] ?? '').replace(/[^\d.]/g, ''));
    if (decision === 'approve' && quote && !(rands * 100 >= r.pricedCents)) { setErr(`Quote at least ${R(r.pricedCents)}, the priced part`); return; }
    try { await api('POST', `/v1/security-companies/${companyId}/vip-requests/${r.id}`, { decision, ...(decision === 'approve' && quote ? { quotedCents: Math.round(rands * 100) } : {}) }); load(); }
    catch (e) { setErr(errMsg(e)); }
  };
  return (
    <Card>
      <T v="h3">VIP requests</T>
      <T v="xs">Armed protection, Executive Convoy, armoured vehicles and custom quotations wait here until you decide.</T>
      {err ? <Alert tone="sos" title={err} /> : null}
      {list === null ? <T v="xs">Loading…</T> : list.length === 0 ? <T v="xs">No VIP requests waiting.</T> : list.map((r) => {
        const quote = r.mode === 'quote' || r.needsQuote.length > 0;
        return (
          <View key={r.id} style={{ borderTopWidth: 1, borderTopColor: c.line, paddingTop: 8, gap: 4 }}>
            <T v="sm" color={c.ink}>{`${r.ref} · ${r.client}`}</T>
            <T v="xs">{`${r.pickup} → ${r.dropoff}`}</T>
            <T v="xs">{`${SERVICES.find(([k]) => k === r.vip?.service)?.[1] ?? ''} · ${r.vip?.officers?.unarmed ?? 0} standard, ${r.vip?.officers?.armed ?? 0} armed`}</T>
            {r.vip?.specialRequirements ? <T v="xs">{`Needs: ${r.vip.specialRequirements}`}</T> : null}
            {[...r.needsApproval, ...r.needsQuote].map((k: string) => <T key={k} v="xs">{needWord(k)}</T>)}
            <T v="xs">{`Priced part ${R(r.pricedCents)}`}</T>
            {r.state === 'quoted' ? <T v="xs" color={c.ink}>{`You quoted ${R(r.quotedCents)}. Waiting for the client.`}</T> : (
              <>
                {quote ? <Input label="Full quoted price (R)" keyboardType="numeric" value={amt[r.id] ?? ''} onChangeText={(x) => setAmt({ ...amt, [r.id]: x })} /> : null}
                <Row><Button title="Decline" kind="ghost" style={{ flex: 1 }} onPress={() => decide(r, 'decline')} /><Button title={quote ? 'Send quotation' : 'Approve'} style={{ flex: 1 }} onPress={() => decide(r, 'approve')} /></Row>
              </>
            )}
          </View>
        );
      })}
    </Card>
  );
}
