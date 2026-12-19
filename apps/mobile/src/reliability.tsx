/**
 * When things go wrong on a trip: no connection, a late driver, a rough GPS signal, a payment that did not go through.
 * Each card only shows when the server says so (fields on the trip), and every button calls a real endpoint.
 */
import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { api, onNetwork, Trip } from './api';
import { onConnection } from './realtime';
import { font, radius, useTheme } from './theme';
import { T, Button, Card, Alert, errMsg } from './ui';
import { R } from './money';

const mins = (s: number) => Math.max(1, Math.round(s / 60));

/** A thin bar while the live connection is down for more than a few seconds. The trip itself carries on. */
export function ConnectionBanner() {
  const { c } = useTheme();
  const [down, setDown] = useState(false);
  useEffect(() => {
    let ws = true, net = true;   // live connection (WebSocket) and ordinary requests
    let timer: ReturnType<typeof setTimeout> | null = null;
    const update = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (ws && net) setDown(false); else timer = setTimeout(() => setDown(true), 4000);   // ignore short blips
    };
    const offWs = onConnection((up) => { ws = up; update(); });
    const offNet = onNetwork((ok) => { net = ok; update(); });
    return () => { offWs(); offNet(); if (timer) clearTimeout(timer); };
  }, []);
  if (!down) return null;
  return (
    <View accessibilityRole="alert" accessibilityLabel="No connection. Reconnecting. Your trip carries on."
      style={{ flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: c.pan2, borderRadius: radius.md, borderLeftWidth: 3, borderLeftColor: c.warn, paddingVertical: 7, paddingHorizontal: 10 }}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.warn }} />
      <Text style={{ flex: 1, color: c.ink, fontFamily: font.medium, fontSize: 13 }}>No connection · reconnecting</Text>
      <Text style={{ color: c.mut, fontFamily: font.regular, fontSize: 12 }}>Your trip carries on</Text>
    </View>
  );
}

/** The driver is past their arrival time: say so, and once past the grace time offer another driver or a free cancel. */
export function LateDriverCard({ t, onDone }: { t: Trip; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const l = t.late;
  if (!l || t.status !== 'accepted' || l.lateByS < 60) return null;
  const swap = async () => {
    setBusy(true); setErr('');
    try { await api('POST', `/v1/trips/${t.id}/new-driver`); onDone(); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <Card>
      <T v="h3">{`Your driver is ${mins(l.lateByS)} min late`}</T>
      {l.canSwap ? (
        <>
          <T v="sm">We can find you another driver now. Your price stays the same, and cancelling is free.</T>
          <Button title="Find another driver" onPress={swap} busy={busy} />
        </>
      ) : <T v="sm">{`If they are more than ${mins(l.graceS)} min late you can ask for another driver or cancel free of charge.`}</T>}
      <T v="xs">{`After ${mins(l.autoS)} min late, FUO finds you another driver automatically.`}</T>
      {err ? <Alert tone="sos" title={err} /> : null}
    </Card>
  );
}

/** The driver's GPS is rough: the car on the map may be a little off. */
export function GpsNote({ t }: { t: Trip }) {
  if (!t.gpsPoor) return null;
  return <Alert tone="warn" title="Driver’s location is approximate"><T v="xs">Their phone has a weak GPS signal. FUO’s control room still sees the trip.</T></Alert>;
}

type Methods = { methods: { id: string; brand: string | null; last4: string | null; is_default: boolean }[]; walletCents: number };

/** The fare did not go through: pick another card or the wallet and pay again. */
export function PayAgainCard({ t, onDone }: { t: Trip; onDone: () => void }) {
  const { c } = useTheme();
  const [pm, setPm] = useState<Methods | null>(null);
  const [pick, setPick] = useState<string | null>(null);   // card id, or 'wallet'
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; pending?: boolean } | null>(null);
  const failed = t.status === 'completed' && t.payment?.status === 'failed';
  useEffect(() => { if (failed) api<Methods>('GET', '/v1/me/payment-methods').then(setPm).catch(() => {}); }, [failed]);
  if (!failed && !msg?.ok) return null;
  if (msg?.ok) return <Alert tone="ok" title="Paid. Thank you." />;
  const pay = async () => {
    if (!pick) return;
    setBusy(true); setMsg(null);
    try {
      const r = await api<{ status: string; reason: string | null }>('POST', `/v1/trips/${t.id}/pay`, pick === 'wallet' ? { useWallet: true } : { paymentMethodId: pick });
      if (r.status === 'succeeded') { setMsg({ ok: true, text: '' }); onDone(); }
      // The bank has not answered yet: FUO finishes it (the same payment is never taken twice), so do not pay again.
      else if (r.status === 'pending') setMsg({ ok: false, pending: true, text: 'Your bank is still confirming this payment. You don’t need to pay again: FUO lets you know when it is done.' });
      else setMsg({ ok: false, text: r.reason ?? 'That did not go through either. Try another card.' });
    } catch (e) { setMsg({ ok: false, text: errMsg(e) }); } finally { setBusy(false); }
  };
  const opt = (key: string, label: string, sub?: string) => (
    <Pressable key={key} onPress={() => setPick(key)} accessibilityRole="radio" accessibilityState={{ selected: pick === key }}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: c.line }}>
      <View style={{ width: 18, height: 18, borderRadius: 9, borderWidth: 2, borderColor: pick === key ? c.acc : c.line, alignItems: 'center', justifyContent: 'center' }}>
        {pick === key ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.acc }} /> : null}
      </View>
      <Text style={{ flex: 1, color: c.ink, fontFamily: font.medium, fontSize: 14 }}>{label}</Text>
      {sub ? <Text style={{ color: c.mut, fontFamily: font.regular, fontSize: 12 }}>{sub}</Text> : null}
    </Pressable>
  );
  return (
    <Card>
      <T v="h3">Payment didn’t go through</T>
      <T v="sm">{`${t.payment?.reason ?? 'The payment did not go through'}. Choose another card or your FUO Wallet to pay for this trip.`}</T>
      {pm?.methods.map((m) => opt(m.id, `${m.brand ?? 'Card'} •••• ${m.last4 ?? ''}`, m.id === t.payment?.failedMethodId ? 'Declined' : undefined))}
      {pm ? opt('wallet', 'FUO Wallet', R(pm.walletCents)) : <T v="xs">Loading your cards…</T>}
      <Button title="Pay now" onPress={pay} busy={busy} disabled={!pick} />
      {msg && !msg.ok ? <Alert tone={msg.pending ? 'info' : 'sos'} title={msg.text} /> : null}
      <T v="xs">You can book your next ride once this trip is paid.</T>
    </Card>
  );
}
