/** New help request. "Lost item" needs the trip it was left on; the driver is asked straight away. */
import { useEffect, useState } from 'react';
import { router, useLocalSearchParams } from 'expo-router';
import { api } from '../../api';
import { useSession } from '../../session';
import { Screen, T, Button, Card, Row, Chip, Input, Alert, errMsg } from '../../ui';
import { pickAndUpload } from '../../upload';
import { R } from '../../money';

const RIDER: [string, string][] = [['lost', 'Lost an item'], ['fare', 'Fare or payment'], ['safety', 'Safety issue'], ['driver', 'Driver behaviour'], ['acct', 'Account and login'], ['privacy', 'My personal information'], ['other', 'Something else']];
const DRIVER: [string, string][] = [['found', 'Rider left an item'], ['dispute', 'Fare dispute'], ['damage', 'Rider damaged my car'], ['safety', 'Safety issue'], ['rider', 'Rider behaviour'], ['payout', 'Payouts'], ['acct', 'Account and login'], ['other', 'Something else']];

export default function NewTicket() {
  const { mode } = useSession();
  const params = useLocalSearchParams<{ category?: string; tripId?: string }>();
  const cats = mode === 'driver' ? DRIVER : RIDER;
  const [category, setCategory] = useState(params.category ?? '');
  const [trips, setTrips] = useState<any[]>([]);
  const [tripId, setTripId] = useState<string | null>(params.tripId ?? null);
  const [item, setItem] = useState(''); const [message, setMessage] = useState('');
  const [photo, setPhoto] = useState<string | null>(null);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  useEffect(() => { api<any[]>('GET', '/v1/trips').then((l) => setTrips(l.filter((x) => x.status === 'completed' || x.status === 'cancelled').slice(0, 8))).catch(() => {}); }, []);
  const needsTrip = ['lost', 'found', 'fare', 'dispute', 'damage', 'driver', 'rider'].includes(category);

  const send = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api('POST', '/v1/support/tickets', { asRole: mode, category, tripId, message, item: item || undefined, attachmentKey: photo ?? undefined });
      router.replace(`/help/${r.ticketId}`);
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };

  return (
    <Screen>
      <T v="ey">Help</T>
      <T v="h1">{category === 'lost' ? 'Left something behind?' : 'Tell us what happened'}</T>
      <Row style={{ flexWrap: 'wrap' }}>{cats.map(([k, l]) => <Chip key={k} label={l} on={category === k} onPress={() => setCategory(k)} />)}</Row>
      {needsTrip ? (
        <>
          <T v="h3">Which trip?</T>
          {trips.length === 0 ? <T v="sm">No finished trips yet.</T> : null}
          {trips.map((x) => (
            <Card key={x.id} selected={tripId === x.id} onPress={() => setTripId(x.id)}>
              <Row style={{ justifyContent: 'space-between' }}><T v="h3" numberOfLines={1} style={{ flex: 1 }}>{x.dropoff_address ?? x.ref}</T><T v="sm">{x.status === 'cancelled' ? 'Cancelled' : R(Number(x.total_cents))}</T></Row>
              <T v="xs">{`${x.ref} · ${new Date(x.requested_at).toLocaleDateString()}`}</T>
            </Card>
          ))}
        </>
      ) : null}
      {category === 'lost' || category === 'found' ? <Input label="What was left?" placeholder="e.g. Black backpack" value={item} onChangeText={setItem} /> : null}
      <Input label="Message" placeholder="A few words help us sort it out quickly" value={message} onChangeText={setMessage} multiline style={{ minHeight: 100, textAlignVertical: 'top' }} />
      <Button title={photo ? 'Photo added ✓' : 'Add a photo (optional)'} kind="ghost"
        onPress={() => pickAndUpload(category === 'lost' || category === 'found' ? 'lost_item_photo' : 'ticket_attachment').then((k) => k && setPhoto(k)).catch((e) => setErr(errMsg(e)))} />
      {category === 'safety' ? <Alert tone="warn" title="In danger right now?">Use the SOS button instead. This form is for things that already happened.</Alert> : null}
      <Button title="Send" busy={busy} disabled={!category || message.trim().length < 2 || (needsTrip && !tripId)} onPress={send} />
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
