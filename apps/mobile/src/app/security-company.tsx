/**
 * Security company account for FUO VIP Escort: register with the PSIRA licence, see FUO's decision,
 * load escort vehicles into the fleet and confirm (or remove) the company's escort drivers.
 */
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import { api } from '../api';
import { useTheme } from '../theme';
import { Screen, T, Button, Card, Row, Input, Alert, errMsg } from '../ui';
import { pickAndUpload } from '../upload';
import { VipRequests } from '../vip';

const STATUS: Record<string, string> = { pending: 'FUO is checking your PSIRA licence', approved: 'Approved for FUO VIP Escort', rejected: 'Not approved', suspended: 'Suspended: no escort trips' };
const DRIVER: Record<string, string> = { requested: 'Wants to join', approved: 'Confirmed', rejected: 'Refused', removed: 'Removed' };
const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);

export default function SecurityCompany() {
  const { c } = useTheme();
  const [co, setCo] = useState<any>(undefined);
  const [f, setF] = useState({ name: '', regNo: '', psiraNo: '', psiraExpiresOn: '', phone: '', email: '' });
  const [lic, setLic] = useState<string | null>(null);
  const [veh, setVeh] = useState({ plate: '', makeModel: '', colour: '', seats: '4' });
  const [err, setErr] = useState(''); const [msg, setMsg] = useState('');
  const load = useCallback(async () => {
    try { const l = await api<any[]>('GET', '/v1/security-companies/mine'); setCo(l[0] ?? null); } catch (e) { setErr(errMsg(e)); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const ok = (m: string) => () => { setMsg(m); setErr(''); return load(); };
  const fail = (e: unknown) => { setErr(errMsg(e)); setMsg(''); };
  const certificate = () => pickAndUpload('company_document', 'library').then((k) => { if (k) { setLic(k); setMsg('Certificate attached'); } }).catch(fail);

  return (
    <Screen>
      <T v="ey">FUO VIP Escort</T>
      <T v="h1">Security company</T>
      <T v="sm">Only PSIRA-licensed security companies can offer VIP Escort. FUO checks your licence before your drivers get escort trips.</T>

      {co === null ? (
        <Card>
          <T v="h3">Register your company</T>
          <Input placeholder="Company name" value={f.name} onChangeText={(x) => setF({ ...f, name: x })} />
          <Input placeholder="Company registration (CIPC) number" value={f.regNo} onChangeText={(x) => setF({ ...f, regNo: x })} />
          <Input placeholder="PSIRA registration number" autoCapitalize="characters" value={f.psiraNo} onChangeText={(x) => setF({ ...f, psiraNo: x })} />
          <Input label="PSIRA licence valid until" placeholder="YYYY-MM-DD" value={f.psiraExpiresOn} onChangeText={(x) => setF({ ...f, psiraExpiresOn: x })} />
          <Row><View style={{ flex: 1 }}><Input placeholder="Phone" keyboardType="phone-pad" value={f.phone} onChangeText={(x) => setF({ ...f, phone: x })} /></View>
            <View style={{ flex: 1 }}><Input placeholder="Email" keyboardType="email-address" autoCapitalize="none" value={f.email} onChangeText={(x) => setF({ ...f, email: x })} /></View></Row>
          <Button kind="ghost" title={lic ? 'PSIRA certificate attached ✓' : 'Attach PSIRA certificate'} onPress={certificate} />
          <Button title="Send to FUO for checking" disabled={!f.name || f.regNo.length < 4 || f.psiraNo.length < 4 || !isDay(f.psiraExpiresOn) || !lic}
            onPress={() => api('POST', '/v1/security-companies', { ...f, phone: f.phone || undefined, email: f.email || undefined, licenceKey: lic }).then(ok('Sent. FUO will check your PSIRA licence.')).catch(fail)} />
        </Card>
      ) : co ? (
        <>
          <Card>
            <T v="h3">{co.name}</T>
            <T v="xs">{`PSIRA ${co.psiraNo} · valid until ${String(co.psiraExpiresOn).slice(0, 10)}`}</T>
            <Alert tone={co.status === 'approved' ? 'ok' : co.status === 'pending' ? 'info' : 'sos'} title={STATUS[co.status] ?? co.status}>{co.note ?? undefined}</Alert>
            <Input label="Renewed licence valid until" placeholder="YYYY-MM-DD" value={f.psiraExpiresOn} onChangeText={(x) => setF({ ...f, psiraExpiresOn: x })} />
            <Row>
              <Button style={{ flex: 1 }} kind="ghost" title={lic ? 'Attached ✓' : 'New certificate'} onPress={certificate} />
              <Button style={{ flex: 1 }} kind="ghost" title="Renew licence" disabled={!isDay(f.psiraExpiresOn) || !lic}
                onPress={() => api('PUT', `/v1/security-companies/${co.id}/licence`, { psiraExpiresOn: f.psiraExpiresOn, licenceKey: lic }).then(ok('Renewal sent to FUO')).catch(fail)} />
            </Row>
          </Card>
          {co.status === 'approved' ? <VipRequests companyId={co.id} /> : null}

          <T v="h3">Escort vehicles</T>
          {co.fleet.filter((v: any) => v.active).map((v: any) => (
            <Card key={v.id}><Row style={{ justifyContent: 'space-between' }}>
              <View style={{ flex: 1 }}><T v="h3">{`${v.colour} ${v.makeModel}`}</T><T v="xs">{`${v.plate} · ${v.seats} seats`}</T></View>
              <Button kind="ghost" title="Remove" onPress={() => api('DELETE', `/v1/security-companies/${co.id}/vehicles/${v.id}`).then(ok('Vehicle removed from the fleet')).catch(fail)} />
            </Row></Card>
          ))}
          <Card>
            <Row><View style={{ flex: 1 }}><Input placeholder="Plate" autoCapitalize="characters" value={veh.plate} onChangeText={(x) => setVeh({ ...veh, plate: x })} /></View>
              <View style={{ flex: 1 }}><Input placeholder="Colour" value={veh.colour} onChangeText={(x) => setVeh({ ...veh, colour: x })} /></View></Row>
            <Row><View style={{ flex: 2 }}><Input placeholder="Make and model" value={veh.makeModel} onChangeText={(x) => setVeh({ ...veh, makeModel: x })} /></View>
              <View style={{ flex: 1 }}><Input placeholder="Seats" keyboardType="number-pad" value={veh.seats} onChangeText={(x) => setVeh({ ...veh, seats: x })} /></View></Row>
            <Button title="Add to fleet" disabled={veh.plate.length < 4 || veh.makeModel.length < 2 || veh.colour.length < 2}
              onPress={() => api('POST', `/v1/security-companies/${co.id}/vehicles`, { ...veh, seats: Number(veh.seats) || 4 }).then(() => { setVeh({ plate: '', makeModel: '', colour: '', seats: '4' }); return ok('Vehicle added')(); }).catch(fail)} />
          </Card>

          <T v="h3">Escort drivers</T>
          {!co.drivers.length ? <T v="xs" color={c.mut}>Your drivers choose your company in FUO (Driver setup › VIP Escort). They appear here for you to confirm.</T> : null}
          {co.drivers.map((d: any) => (
            <Card key={d.id}>
              <Row style={{ justifyContent: 'space-between' }}><T v="h3" style={{ flex: 1 }}>{d.name}</T><T v="xs" color={d.status === 'approved' ? c.ok : undefined}>{DRIVER[d.status] ?? d.status}</T></Row>
              <T v="xs">{`PSIRA officer ${d.psiraOfficerNo ?? '–'} · ${d.plate ?? 'no vehicle yet'} · ${d.phone}`}</T>
              <Row>
                {d.status !== 'approved' ? <Button style={{ flex: 1 }} title="Confirm" onPress={() => api('POST', `/v1/security-companies/${co.id}/drivers/${d.id}`, { decision: 'approved' }).then(ok('Driver confirmed')).catch(fail)} /> : null}
                {d.status === 'requested' ? <Button style={{ flex: 1 }} kind="ghost" title="Refuse" onPress={() => api('POST', `/v1/security-companies/${co.id}/drivers/${d.id}`, { decision: 'rejected' }).then(ok('Refused')).catch(fail)} /> : null}
                {d.status === 'approved' ? <Button style={{ flex: 1 }} kind="ghost" title="Remove" onPress={() => api('POST', `/v1/security-companies/${co.id}/drivers/${d.id}`, { decision: 'removed' }).then(ok('Driver removed')).catch(fail)} /> : null}
              </Row>
            </Card>
          ))}
        </>
      ) : null}
      <Button title="Done" kind="ghost" onPress={() => router.back()} />
      {msg ? <Alert tone="ok" title={msg} /> : null}
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
