/**
 * Driver application in 5 steps (prototype: driver wizard): Personal, Documents, Vehicle, Payment, Review.
 * Every step saves to the server, so the driver can stop and carry on later from the same place.
 * Submitting sends it to FUO for review; it does not approve. Trips stay blocked until FUO approves.
 */
import { useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { api } from '../api';
import { font, space, useTheme } from '../theme';
import { Screen, T, Button, Card, Row, Chip, Input, Alert, errMsg } from '../ui';
import { pickAndUpload } from '../upload';
import { COUNTRIES } from '../countries';
import { useSession } from '../session';

const STEPS = ['Personal', 'Documents', 'Vehicle', 'Payment', 'Review'];
const KEYS = ['personal', 'documents', 'vehicle', 'payment'];
const WORD: Record<string, string> = {
  full_name: 'Full name', email: 'Email', date_of_birth: 'Date of birth', country: 'Country', city: 'City',
  id_document: 'ID or passport', licence: 'Driving licence', pdp: 'Professional Driving Permit (PrDP)', profile_photo: 'Profile photo',
  vehicle_details: 'Vehicle details', vehicle_year: 'Vehicle year', vehicle_ownership: 'Ownership', vehicle_registration: 'Registration papers',
  insurance: 'Insurance', roadworthy: 'Roadworthy certificate', bank_account: 'Bank account', payout_method: 'Payout method',
  bank_confirmation: 'Bank confirmation letter',
};
const OWN: [string, string][] = [['own', 'I own it'], ['financed', 'Financed'], ['family', 'Family car'], ['fleet_owner', 'Fleet owner’s car'], ['rental', 'Rental']];
const COLOURS = ['White', 'Black', 'Silver', 'Grey', 'Red', 'Blue', 'Brown', 'Beige'];

type App = { stages: { key: string; done: boolean; missing: string[] }[]; readyToSubmit: boolean; submittedAt: string | null; approvalStatus: string;
  personal: { fullName: string; email: string | null; phone: string; dateOfBirth: string | null; country: string | null; city: string | null };
  vehicle: { make_model: string; colour: string; plate: string; year: number | null; ownership: string | null } | null; payoutMethod: string | null };

export default function DriverApplication() {
  const { c } = useTheme();
  const { setMode } = useSession();
  const [app, setApp] = useState<App | null>(null);
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [p, setP] = useState({ fullName: '', email: '', dob: '', country: 'ZA', city: '' });
  const [v, setV] = useState({ makeModel: '', colour: '', plate: '', year: '', seats: '4', own: '' });
  const [b, setB] = useState({ accountHolder: '', bankName: '', branchCode: '', accountType: 'cheque', accountNumber: '', payout: 'bank_weekly' });

  const load = useCallback(async (first = false) => {
    try {
      const a = await api<App>('GET', '/v1/driver/application');
      setApp(a);
      if (first) {
        setP({ fullName: a.personal.fullName ?? '', email: a.personal.email ?? '', dob: a.personal.dateOfBirth?.slice(0, 10) ?? '', country: a.personal.country ?? 'ZA', city: a.personal.city ?? '' });
        if (a.vehicle) setV((x) => ({ ...x, makeModel: a.vehicle!.make_model, colour: a.vehicle!.colour, plate: a.vehicle!.plate, year: a.vehicle!.year ? String(a.vehicle!.year) : '', own: a.vehicle!.ownership ?? '' }));
        if (a.payoutMethod) setB((x) => ({ ...x, payout: a.payoutMethod! }));
        // Pick up where they stopped: the first step that is not finished.
        const i = a.stages.findIndex((s) => !s.done);
        setStep(a.submittedAt ? 5 : i < 0 ? 4 : i);
      }
    } catch (e) { setErr(errMsg(e)); }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the server once; state is set after the request returns
  useEffect(() => { load(true); }, [load]);

  const missing = (i: number) => app?.stages.find((s) => s.key === KEYS[i])?.missing ?? [];
  const run = async (f: () => Promise<unknown>, next?: number) => {
    setBusy(true); setErr('');
    try { await f(); await load(); if (next !== undefined) setStep(next); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const upload = (kind: string) => run(async () => {
    const key = await pickAndUpload('driver_document', 'library');
    if (key) await api('POST', '/v1/driver/documents', { kind, storageKey: key });
  });
  const photo = () => run(async () => { const key = await pickAndUpload('profile_photo', 'camera', true); if (key) await api('PUT', '/v1/me/photo', { key }); });

  const savePersonal = () => run(async () => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(p.dob)) throw new Error('Enter your date of birth as YYYY-MM-DD, e.g. 1990-05-20.');
    await api('PATCH', '/v1/me', { fullName: p.fullName.trim(), email: p.email.trim().toLowerCase() });
    await api('PATCH', '/v1/driver/application', { dateOfBirth: p.dob, country: p.country, city: p.city.trim() });
  }, 1);
  const saveVehicle = () => run(async () => {
    const year = Number(v.year);
    if (!(year >= 1995 && year <= new Date().getFullYear() + 1)) throw new Error('Enter the year the car was made, e.g. 2020.');
    await api('PUT', '/v1/driver/vehicle', { rideClass: 'economy', makeModel: v.makeModel.trim(), colour: v.colour, plate: v.plate.trim().toUpperCase(), year, seats: Number(v.seats) || 4 });
    if (v.own) await api('PATCH', '/v1/driver/application', { vehicleOwnership: v.own });
  });
  const savePayment = () => run(async () => {
    if (b.accountNumber) await api('PUT', '/v1/driver/bank-account', { accountHolder: b.accountHolder, bankName: b.bankName, branchCode: b.branchCode, accountType: b.accountType, accountNumber: b.accountNumber });
    await api('PATCH', '/v1/driver/application', { payoutMethod: b.payout });
  }, 4);
  const submit = () => run(() => api('POST', '/v1/driver/application/submit'), 5);

  const docRow = (k: string, label: string, onPress: () => void) => {
    const todo = missing(1).includes(k) || missing(2).includes(k) || missing(3).includes(k);
    return (
      <Card key={k}>
        <Row style={{ justifyContent: 'space-between' }}>
          <T v="h3" style={{ flex: 1 }}>{label}</T>
          <T v="xs" color={todo ? undefined : c.ok}>{todo ? 'Not added' : 'Added'}</T>
        </Row>
        <Button kind="ghost" title={todo ? 'Add a photo' : 'Replace'} onPress={onPress} disabled={busy} />
      </Card>
    );
  };

  if (!app) return <Screen><T v="ey">Driver application</T>{err ? <Alert tone="sos" title={err} /> : <T v="sm">Loading…</T>}</Screen>;

  if (step === 5) return (
    <Screen>
      <View style={{ height: space(10) }} />
      <T v="h1">{'You’re one step closer to driving with FUO.'}</T>
      <T v="body">Your application has been submitted for verification. We will notify you once your account has been reviewed.</T>
      <Alert tone="warn" title="You can’t accept trips yet">{`Status: ${app.approvalStatus}. FUO checks your documents, vehicle and background first.`}</Alert>
      {/* The driver screen shows what FUO is still checking, and turns on the moment FUO approves. */}
      <Button title="Done" onPress={() => { setMode('driver'); router.replace('/driver'); }} />
    </Screen>
  );

  const ZA = p.country === 'ZA';
  return (
    <Screen>
      <Row style={{ justifyContent: 'space-between' }}>
        <Pressable accessibilityRole="button" accessibilityLabel="Back" hitSlop={12} onPress={() => (step > 0 ? setStep(step - 1) : router.back())}>
          <Text style={{ fontFamily: font.medium, fontSize: 15, color: c.ink }}>‹  Back</Text>
        </Pressable>
        <Pressable accessibilityRole="button" hitSlop={12} onPress={() => router.replace('/')}>
          <Text style={{ fontFamily: font.medium, fontSize: 13.5, color: c.ink, textDecorationLine: 'underline' }}>Save and finish later</Text>
        </Pressable>
      </Row>
      <View accessible accessibilityLabel={`Step ${step + 1} of 5, ${STEPS[step]}`} style={{ gap: 6 }}>
        <Row style={{ gap: 4 }}>{STEPS.map((s, i) => <View key={s} style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: i <= step ? c.ink : c.line }} />)}</Row>
        <Row style={{ justifyContent: 'space-between' }}>{STEPS.map((s, i) => <Text key={s} style={{ fontFamily: i === step ? font.semibold : font.regular, fontSize: 11, color: i === step ? c.ink : c.mut }}>{s}</Text>)}</Row>
      </View>

      {step === 0 ? (
        <>
          <T v="h1">Personal information</T>
          <Input label="Full name" value={p.fullName} onChangeText={(x) => setP({ ...p, fullName: x })} autoComplete="name" />
          <Input label="Email address" value={p.email} onChangeText={(x) => setP({ ...p, email: x })} autoCapitalize="none" keyboardType="email-address" />
          <Input label="Mobile number" value={app.personal.phone} editable={false} />
          <Input label="Date of birth" placeholder="YYYY-MM-DD" value={p.dob} onChangeText={(x) => setP({ ...p, dob: x })} keyboardType="numbers-and-punctuation" maxLength={10} />
          <T v="ey">Country</T>
          <Row style={{ flexWrap: 'wrap' }}>{COUNTRIES.slice(0, 9).map(([k, , n]) => <Chip key={k} label={n} on={p.country === k} onPress={() => setP({ ...p, country: k })} />)}</Row>
          <Input label="City you will drive in" placeholder="e.g. Johannesburg" value={p.city} onChangeText={(x) => setP({ ...p, city: x })} />
          <T v="xs">You must be 21 or older to drive with FUO.</T>
          <Button title="Continue" busy={busy} onPress={savePersonal} disabled={p.fullName.trim().length < 2 || !p.email.includes('@') || p.city.trim().length < 2} />
        </>
      ) : step === 1 ? (
        <>
          <T v="h1">Driver documents</T>
          <T v="sm">Clear photos, all four corners showing. FUO staff check each one.</T>
          {docRow('id_document', 'ID or passport', () => upload('id_document'))}
          {docRow('licence', 'Driving licence', () => upload('licence'))}
          {ZA ? docRow('pdp', 'Professional Driving Permit (PrDP)', () => upload('pdp')) : null}
          {docRow('profile_photo', 'Profile photo (a clear selfie)', photo)}
          <Card><Row style={{ justifyContent: 'space-between' }}><T v="h3" style={{ flex: 1 }}>Police clearance (if you have one)</T></Row>
            <Button kind="ghost" title="Add a photo" onPress={() => upload('police_clearance')} disabled={busy} /></Card>
          <Button title="Continue" onPress={() => setStep(2)} />
          {missing(1).length ? <T v="xs">{`Still needed before you submit: ${missing(1).map((m) => WORD[m] ?? m).join(', ')}. You can add them later.`}</T> : null}
        </>
      ) : step === 2 ? (
        <>
          <T v="h1">Vehicle information</T>
          <Input label="Make and model" placeholder="e.g. Toyota Corolla" value={v.makeModel} onChangeText={(x) => setV({ ...v, makeModel: x })} />
          <Row>
            <View style={{ flex: 1 }}><Input label="Year" placeholder="2020" keyboardType="number-pad" maxLength={4} value={v.year} onChangeText={(x) => setV({ ...v, year: x })} /></View>
            <View style={{ flex: 1 }}><Input label="Seats" keyboardType="number-pad" maxLength={2} value={v.seats} onChangeText={(x) => setV({ ...v, seats: x })} /></View>
          </Row>
          <T v="ey">Colour</T>
          <Row style={{ flexWrap: 'wrap' }}>{COLOURS.map((k) => <Chip key={k} label={k} on={v.colour === k} onPress={() => setV({ ...v, colour: k })} />)}</Row>
          <Input label="Registration number" autoCapitalize="characters" value={v.plate} onChangeText={(x) => setV({ ...v, plate: x })} />
          <T v="ey">Ownership</T>
          <Row style={{ flexWrap: 'wrap' }}>{OWN.map(([k, l]) => <Chip key={k} label={l} on={v.own === k} onPress={() => setV({ ...v, own: k })} />)}</Row>
          <Button title="Save vehicle" kind="acc" busy={busy} onPress={saveVehicle} disabled={v.makeModel.trim().length < 2 || !v.colour || v.plate.trim().length < 4 || !v.year || !v.own} />
          {docRow('vehicle_registration', 'Registration papers', () => upload('vehicle_registration'))}
          {docRow('insurance', 'Insurance certificate', () => upload('insurance'))}
          {ZA ? docRow('roadworthy', 'Roadworthy certificate', () => upload('roadworthy')) : null}
          <Button title="Continue" onPress={() => setStep(3)} />
          {missing(2).length ? <T v="xs">{`Still needed before you submit: ${missing(2).map((m) => WORD[m] ?? m).join(', ')}.`}</T> : null}
        </>
      ) : step === 3 ? (
        <>
          <T v="h1">Payment information</T>
          <T v="sm">Where FUO pays your earnings. You keep 80% of every fare and 100% of tips.</T>
          {!missing(3).includes('bank_account') ? <Alert tone="ok" title="Bank account saved">Enter new details below only if you want to change it.</Alert> : null}
          <Input label="Account holder" value={b.accountHolder} onChangeText={(x) => setB({ ...b, accountHolder: x })} />
          <Input label="Bank" placeholder="e.g. Capitec" value={b.bankName} onChangeText={(x) => setB({ ...b, bankName: x })} />
          <Row>
            <View style={{ flex: 1 }}><Input label="Branch code" keyboardType="number-pad" maxLength={6} value={b.branchCode} onChangeText={(x) => setB({ ...b, branchCode: x })} /></View>
            <View style={{ flex: 1 }}><Input label="Account number" keyboardType="number-pad" value={b.accountNumber} onChangeText={(x) => setB({ ...b, accountNumber: x })} /></View>
          </Row>
          <Row>{['cheque', 'savings', 'transmission'].map((k) => <Chip key={k} label={k[0].toUpperCase() + k.slice(1)} on={b.accountType === k} onPress={() => setB({ ...b, accountType: k })} />)}</Row>
          <T v="ey">Payout method</T>
          <Row style={{ flexWrap: 'wrap' }}>
            <Chip label="Weekly bank payout" on={b.payout === 'bank_weekly'} onPress={() => setB({ ...b, payout: 'bank_weekly' })} />
            <Chip label="Instant payout (fee applies)" on={b.payout === 'bank_instant'} onPress={() => setB({ ...b, payout: 'bank_instant' })} />
          </Row>
          <T v="xs">Stored encrypted. You get an SMS every time it changes.</T>
          {docRow('bank_confirmation', 'Bank confirmation letter', () => upload('bank_confirmation'))}
          <Button title="Continue" busy={busy} onPress={savePayment}
            disabled={missing(3).includes('bank_account') && (!b.accountHolder || !b.bankName || b.branchCode.length !== 6 || b.accountNumber.length < 6)} />
        </>
      ) : (
        <>
          <T v="h1">Review your application</T>
          <T v="sm">Check everything before you submit. Tap a step to change it.</T>
          {app.stages.map((s, i) => (
            <Card key={s.key} onPress={() => setStep(i)}>
              <Row style={{ justifyContent: 'space-between' }}><T v="h3">{STEPS[i]}</T><T v="xs" color={s.done ? c.ok : c.warn}>{s.done ? 'Complete' : 'Needs attention'}</T></Row>
              {s.missing.length ? <T v="sm">{s.missing.map((m) => WORD[m] ?? m).join(', ')}</T> : null}
            </Card>
          ))}
          <Button title="Submit application" busy={busy} disabled={!app.readyToSubmit} onPress={submit} />
          <T v="xs">FUO reviews every application. You can’t accept trips until it is approved.</T>
        </>
      )}
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
