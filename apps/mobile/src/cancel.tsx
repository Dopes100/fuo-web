/**
 * Cancelling a trip, with the fee rules the server applies (trips/service.ts cancel()):
 * free for 2 minutes after a driver accepts; after that, or once the driver is at pickup, a fee (R30 by default);
 * a driver may mark a no-show after waiting 5 minutes at pickup (the rider pays the same fee);
 * a driver who drops the trip for any other reason sends it back to matching, at no cost to the rider.
 * The driver gets the fee less FUO's 20%.
 */
import { useEffect, useState } from 'react';
import { api, Trip } from './api';
import { T, Button, Alert, Row, Chip } from './ui';
import { R } from './money';

export type CancelPolicy = { feeCents: number; freeUntil: string | null; noShowAfter: string | null };

function useNow(on: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!on) return; const i = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(i); }, [on]);
  return now;
}
const mmss = (ms: number) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

/** Why the rider is cancelling (the server accepts exactly these codes). The last two never cost a fee. */
export const CANCEL_REASONS: [string, string][] = [
  ['mistake', 'Requested by mistake'], ['too_long', 'Driver is taking too long'], ['wrong_pickup', 'Wrong pickup location'],
  ['plans_changed', 'My plans changed'], ['other_ride', 'Found another ride'], ['other', 'Other'],
  ['driver_asked', 'Driver asked me to cancel'], ['safety', 'I felt unsafe'],
];
const NO_FEE = ['driver_asked', 'safety'];

/** The rider's cancel button: pick a reason, see whether it costs anything, then confirm. */
export function RiderCancel({ t, onDone, onError, startOpen }: { t: Trip; onDone: () => void; onError: (m: string) => void; startOpen?: boolean }) {
  const p = t.cancelPolicy;
  const now = useNow(!!p);
  const [open, setOpen] = useState(!!startOpen);
  const [why, setWhy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const freeLeft = p?.freeUntil && t.status === 'accepted' ? Date.parse(p.freeUntil) - now : 0;
  const due = p && (t.status === 'arrived' || (t.status === 'accepted' && freeLeft <= 0)) ? p.feeCents : 0;
  const fee = why && NO_FEE.includes(why) ? 0 : due;
  const go = () => {
    setBusy(true);
    api('POST', `/v1/trips/${t.id}/cancel`, { reasonCode: why ?? 'other' }).then(onDone).catch((e) => onError(e?.message ?? 'Could not cancel')).finally(() => setBusy(false));
  };
  if (!open) return (
    <>
      {p && freeLeft > 0 ? <T v="xs">{`Free to cancel for ${mmss(freeLeft)}. After that a ${R(p.feeCents)} fee goes to your driver for their time.`}</T> : null}
      {due ? <T v="xs">{`Cancelling now costs ${R(due)}: your driver is ${t.status === 'arrived' ? 'waiting at pickup' : 'already on the way'}.`}</T> : null}
      <Button title="Cancel trip" kind="ghost" onPress={() => setOpen(true)} />
    </>
  );
  return (
    <Alert tone="warn" title="Why are you cancelling?">
      <Row style={{ flexWrap: 'wrap' }}>{CANCEL_REASONS.map(([k, l]) => <Chip key={k} label={l} on={why === k} onPress={() => setWhy(k)} />)}</Row>
      {why === 'driver_asked' ? <T v="xs">No fee. Drivers must not ask riders to cancel; our team will check this driver.</T> : null}
      {why === 'safety' ? <T v="xs">No fee. Our safety team will contact you. In danger right now? Hold SOS.</T> : null}
      {why && !NO_FEE.includes(why) ? <T v="xs">{fee ? `This costs ${R(fee)}: ${R(Math.round(fee * (1 - t.platformFeeBps / 10000)))} goes to your driver for their time.` : 'No fee.'}</T> : null}
      <Row><Button title="Keep my ride" kind="ghost" style={{ flex: 1 }} onPress={() => { setOpen(false); setWhy(null); }} />
        <Button title={fee ? `Cancel · ${R(fee)}` : 'Cancel trip'} kind="sos" style={{ flex: 1 }} busy={busy} disabled={!why} onPress={go} /></Row>
    </Alert>
  );
}

/** The driver's options before the trip starts: hand the trip back (re-matched, no fee) or, after waiting 5 minutes at pickup, mark a no-show. */
export function DriverCancel({ t, act }: { t: Trip; act: (f: () => Promise<unknown>) => () => void }) {
  const p = t.cancelPolicy;
  const now = useNow(t.status === 'arrived');
  const wait = p?.noShowAfter ? Date.parse(p.noShowAfter) - now : Infinity;
  const [sure, setSure] = useState(false);
  if (!['accepted', 'arrived'].includes(t.status)) return null;
  return (
    <>
      {t.status === 'arrived' && p ? (wait > 0
        ? <T v="xs">{`If the rider doesn't come, you can mark a no-show in ${mmss(wait)} and get ${R(Math.round(p.feeCents * (1 - t.platformFeeBps / 10000)))}.`}</T>
        : <Button title={`Rider didn't show · you get ${R(Math.round(p.feeCents * (1 - t.platformFeeBps / 10000)))}`} kind="ghost" onPress={act(() => api('POST', `/v1/trips/${t.id}/cancel`, { reason: 'no_show' }))} />) : null}
      {sure ? (
        <Alert tone="warn" title="Hand this trip back?">
          <T v="xs">The rider is matched with another driver straight away. Handing back trips often lowers your acceptance score.</T>
          <Row><Button title="Keep it" kind="ghost" style={{ flex: 1 }} onPress={() => setSure(false)} /><Button title="Hand back" kind="sos" style={{ flex: 1 }} onPress={act(() => api('POST', `/v1/trips/${t.id}/cancel`, { reason: 'driver_cannot_make_it' }).then(() => setSure(false)))} /></Row>
        </Alert>
      ) : <Button title="I can't make this trip" kind="ghost" onPress={() => setSure(true)} />}
    </>
  );
}
