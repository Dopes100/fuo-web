/** Driver setup: vehicle, documents (photo upload), ride preferences and payout bank account. */
import { useCallback, useEffect, useState } from 'react';
import { Switch, View } from 'react-native';
import { router } from 'expo-router';
import { api } from '../api';
import { useTheme } from '../theme';
import { Screen, T, Button, Card, Row, Chip, Input, Alert, errMsg } from '../ui';
import { pickAndUpload } from '../upload';
import { DriverEscortCard, checklistWord } from '../escort';
import { CarThumb, DriverFace, Plate } from '../vehiclephoto';

const COLOURS = ['white', 'black', 'silver', 'grey', 'red', 'blue', 'green', 'yellow', 'orange', 'brown', 'beige', 'gold', 'maroon'];
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const DOCS: [string, string][] = [['licence', 'Driving licence'], ['pdp', 'Professional driving permit (PrDP)'], ['vehicle_registration', 'Vehicle registration'],
  ['roadworthy', 'Roadworthy certificate'], ['insurance', 'Insurance'], ['bank_confirmation', 'Bank confirmation letter'], ['police_clearance', 'Police clearance']];
const PREFS: [string, string][] = [['womenRidersOnly', 'Women riders only (women drivers)'], ['avoidRedZonesAtNight', 'Avoid high-risk pickups at night'],
  ['offersChildSeat', 'I have a child seat'], ['acceptsPets', 'I accept pets'], ['wheelchairAccessible', 'Wheelchair accessible'], ['drivesManual', 'I can drive manual cars (Drive My Car)']];
const KEY: Record<string, string> = { womenRidersOnly: 'women_riders_only', avoidRedZonesAtNight: 'avoid_red_zones_at_night', offersChildSeat: 'offers_child_seat',
  acceptsPets: 'accepts_pets', wheelchairAccessible: 'wheelchair_accessible', drivesManual: 'drives_manual' };

const CLASS_NAME: Record<string, string> = { saver: 'Saver', economy: 'Economy', premium: 'Premium', business: 'Business', exec: 'Executive Shuttle', shuttle: 'Shuttle', electric: 'Electric', dmc: 'Drive My Car', escort: 'VIP Escort' };

export default function DriverSetup() {
  const { c } = useTheme();
  const [me, setMe] = useState<any>(null);
  const [bank, setBank] = useState<any>(null);
  const [v, setV] = useState({ rideClass: 'saver', makeModel: '', colour: '', plate: '', seats: '4' });
  // Makes and models that have photos in the vehicle library: tap one so the spelling matches.
  const [lib, setLib] = useState<{ make: string; model: string; colours: string[] }[]>([]);
  useEffect(() => { api<any>('GET', '/v1/vehicle-library/options').then((r) => setLib(r.models ?? [])).catch(() => {}); }, []);
  const typed = v.makeModel.trim().toLowerCase();
  const suggest = typed.length < 2 ? [] : lib.map((m) => `${m.make} ${m.model}`).filter((n) => n.toLowerCase().includes(typed) && n.toLowerCase() !== typed).slice(0, 4);
  const [b, setB] = useState({ accountHolder: '', bankName: '', branchCode: '', accountType: 'cheque', accountNumber: '' });
  const [err, setErr] = useState(''); const [msg, setMsg] = useState('');
  const [face, setFace] = useState<{ name: string; url: string | null } | null>(null);
  const load = useCallback(async () => {
    try {
      setMe(await api('GET', '/v1/driver/me')); setBank(await api('GET', '/v1/driver/bank-account'));
      const u = await api<any>('GET', '/v1/me'); setFace({ name: u.full_name ?? '', url: u.photoUrl ?? null });
    } catch (e) { setErr(errMsg(e)); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const ok = (m: string) => () => { setMsg(m); setErr(''); return load(); };
  const fail = (e: unknown) => { setErr(errMsg(e)); setMsg(''); };

  // Profile photo: riders see it with the car and plate when this driver accepts their trip.
  const setPhoto = (source: 'camera' | 'library') => pickAndUpload('profile_photo', source, true)
    .then((key) => key ? api('PUT', '/v1/me/photo', { key }).then(ok('Photo saved. Riders see it when you accept their trip.')) : undefined).catch(fail);

  const upload = (kind: string) => pickAndUpload('driver_document', 'camera')
    .then((key) => key ? api('POST', '/v1/driver/documents', { kind, storageKey: key }).then(ok('Document sent. FUO will review it.')) : undefined).catch(fail);

  return (
    <Screen>
      <T v="ey">Driver setup</T>
      <T v="h1">Get ready to drive</T>
      {me?.readiness?.missing?.length ? <Alert tone="warn" title="Before you can go online">{me.readiness.missing.map(checklistWord).join(' · ')}</Alert>
        : me ? <Alert tone="ok" title="Everything is in order" /> : null}

      <T v="h3">Your photo</T>
      <Card>
        <Row style={{ gap: 14, alignItems: 'center' }}>
          <DriverFace url={face?.url} name={face?.name || 'Driver'} size={64} />
          <T v="sm" style={{ flex: 1 }}>{face?.url ? 'Riders see this photo, your car and your number plate when you accept their trip.'
            : 'Add a clear photo of your face. Riders see it, with your car and number plate, when you accept their trip, so they know it is you.'}</T>
        </Row>
        <Row style={{ gap: 8, flexWrap: 'wrap' }}>
          <Button title={face?.url ? 'Take a new photo' : 'Take a photo'} kind="acc" onPress={() => setPhoto('camera')} />
          <Button title="Choose a photo" kind="ghost" onPress={() => setPhoto('library')} />
        </Row>
        <T v="xs">Face the camera in good light. No sunglasses, hat or filters.</T>
      </Card>

      <T v="h3">Vehicle</T>
      {me?.readiness?.vehicle ? (
        <Card>
          <Row style={{ gap: 12, alignItems: 'center' }}>
            {me.readiness.vehicle.photo ? <CarThumb url={me.readiness.vehicle.photo.url} label={`${me.readiness.vehicle.colour} ${me.readiness.vehicle.make_model}`} painted={me.readiness.vehicle.photo.painted} width={132} /> : null}
            <View style={{ flex: 1, gap: 6, alignItems: 'flex-start' }}>
              <T v="h3">{`${me.readiness.vehicle.colour ?? ''} ${me.readiness.vehicle.make_model ?? ''}`}</T>
              {me.readiness.vehicle.plate ? <Plate plate={me.readiness.vehicle.plate} small /> : null}
            </View>
          </Row>
          <T v="xs">{me.readiness.vehicle.photo ? (me.readiness.vehicle.photo.painted ? 'Riders see this photo with your plate when you accept a trip. Its colour was painted by computer from a white car of the same model, so it is marked as a colour preview.' : 'Riders see this photo with your plate when you accept a trip.')
            : 'No photo for this make, model and colour yet. Riders see your car’s colour, make and plate. FUO adds photos to the library over time.'}</T>
        </Card>
      ) : null}
      <Card>
        <Row style={{ flexWrap: 'wrap' }}>{['saver', 'economy', 'premium', 'business', 'exec', 'shuttle', 'electric', 'dmc', 'escort'].map((k) => <Chip key={k} label={CLASS_NAME[k] ?? k} on={v.rideClass === k} onPress={() => setV({ ...v, rideClass: k })} />)}</Row>
        {v.rideClass === 'escort' ? <T v="xs">VIP Escort: use a vehicle your security company loaded into its fleet (same plate).</T> : null}
        <Input placeholder="Make and model, e.g. VW Polo Vivo" value={v.makeModel} onChangeText={(x) => setV({ ...v, makeModel: x })} />
        {suggest.length ? <Row style={{ flexWrap: 'wrap' }}>{suggest.map((m) => <Chip key={m} label={m} on={v.makeModel === m} onPress={() => setV({ ...v, makeModel: m })} />)}</Row> : null}
        <T v="sm">Colour</T>
        <Row style={{ flexWrap: 'wrap' }}>{COLOURS.map((k) => <Chip key={k} label={cap(k)} on={v.colour.toLowerCase() === k} onPress={() => setV({ ...v, colour: cap(k) })} />)}</Row>
        <Input placeholder="Plate" autoCapitalize="characters" value={v.plate} onChangeText={(x) => setV({ ...v, plate: x })} />
        <Input label="Passenger seats" placeholder="Seats" keyboardType="number-pad" value={v.seats} onChangeText={(x) => setV({ ...v, seats: x })} />
        <Button title="Save vehicle" disabled={!v.makeModel || !v.colour || v.plate.length < 4} onPress={() => api('PUT', '/v1/driver/vehicle', { ...v, seats: Number(v.seats) || 4 }).then(ok('Vehicle saved')).catch(fail)} />
      </Card>

      <T v="h3">VIP Escort</T>
      <DriverEscortCard onChange={load} />

      <T v="h3">Documents</T>
      {DOCS.map(([k, l]) => {
        const d = me?.readiness?.documents?.find((x: any) => x.kind === k);
        return (
          <Card key={k}>
            <Row style={{ justifyContent: 'space-between' }}><T v="h3" style={{ flex: 1 }}>{l}</T><T v="xs" color={d?.status === 'approved' ? c.ok : d?.status === 'rejected' ? c.sos : undefined}>{d?.status ?? 'Not sent'}</T></Row>
            {d?.status !== 'approved' ? <Button kind="ghost" title={d ? 'Send again' : 'Take a photo'} onPress={() => upload(k)} /> : null}
          </Card>
        );
      })}

      <T v="h3">Ride preferences</T>
      <Card>
        {PREFS.map(([k, l]) => (
          <Row key={k} style={{ justifyContent: 'space-between' }}>
            <T v="sm" style={{ flex: 1 }}>{l}</T>
            <Switch value={!!me?.[KEY[k]]} onValueChange={(on) => api('PATCH', '/v1/driver/preferences', { [k]: on }).then(ok('Saved')).catch(fail)} />
          </Row>
        ))}
      </Card>

      <T v="h3">Payout account</T>
      {bank ? <Card><T v="h3">{`${bank.bank_name} ${bank.account}`}</T><T v="sm">{bank.account_holder}</T></Card> : null}
      <Card>
        <Input placeholder="Account holder" value={b.accountHolder} onChangeText={(x) => setB({ ...b, accountHolder: x })} />
        <Input placeholder="Bank, e.g. Capitec" value={b.bankName} onChangeText={(x) => setB({ ...b, bankName: x })} />
        <Row><View style={{ flex: 1 }}><Input placeholder="Branch code" keyboardType="number-pad" maxLength={6} value={b.branchCode} onChangeText={(x) => setB({ ...b, branchCode: x })} /></View>
          <View style={{ flex: 1 }}><Input placeholder="Account number" keyboardType="number-pad" value={b.accountNumber} onChangeText={(x) => setB({ ...b, accountNumber: x })} /></View></Row>
        <Row>{['cheque', 'savings', 'transmission'].map((k) => <Chip key={k} label={k[0].toUpperCase() + k.slice(1)} on={b.accountType === k} onPress={() => setB({ ...b, accountType: k })} />)}</Row>
        <Button title={bank ? 'Change payout account' : 'Save payout account'} disabled={!b.accountHolder || b.branchCode.length !== 6 || b.accountNumber.length < 6}
          onPress={() => api('PUT', '/v1/driver/bank-account', b).then(() => { setB({ ...b, accountNumber: '' }); return ok('Saved. We sent you an SMS to confirm the change.')(); }).catch(fail)} />
        <T v="xs">Stored encrypted. You get an SMS every time it changes.</T>
      </Card>
      <Button title="Done" kind="ghost" onPress={() => router.back()} />
      {msg ? <Alert tone="ok" title={msg} /> : null}
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
