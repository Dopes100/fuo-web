/** Identity check (prototype "Verify your identity"): ID number + photo of the ID + selfie. Unlocks women-only rides. */
import { useEffect, useState } from 'react';
import { router } from 'expo-router';
import { api } from '../api';
import { useSession } from '../session';
import { Screen, T, Button, Card, Row, Chip, Input, Alert, errMsg } from '../ui';
import { pickAndUpload } from '../upload';
import { useT } from '../i18n';

export default function Verify() {
  const { reload } = useSession();
  const tr = useT();
  const [status, setStatus] = useState<any>(null);
  const [idType, setIdType] = useState<'sa_id' | 'passport'>('sa_id');
  const [idNumber, setIdNumber] = useState('');
  const [gender, setGender] = useState<'female' | 'male' | null>(null);
  const [doc, setDoc] = useState<string | null>(null);
  const [selfie, setSelfie] = useState<string | null>(null);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState(''); const [msg, setMsg] = useState('');
  useEffect(() => { api('GET', '/v1/me/verification').then(setStatus).catch(() => {}); }, []);

  const submit = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api('POST', '/v1/me/verification', { idType, idNumber: idNumber.replace(/\s/g, ''), documentKey: doc, selfieKey: selfie, gender: idType === 'passport' ? gender ?? undefined : undefined });
      setMsg(r.message); await reload(); setStatus(await api('GET', '/v1/me/verification'));
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };

  if (status?.verified) return (
    <Screen>
      <T v="ey">{tr('verify.title')}</T>
      <T v="h1">You are verified.</T>
      <Alert tone="ok" title="Thank you for keeping FUO safe">{status.genderVerified ? 'Women-only rides are available to you if you are a woman.' : 'Your identity is confirmed.'}</Alert>
      <Button title={tr('common.done')} onPress={() => router.back()} />
    </Screen>
  );
  const inReview = status?.latest && ['pending', 'review'].includes(status.latest.status);
  return (
    <Screen>
      <T v="ey">{tr('verify.title')}</T>
      <T v="h1">One check, then you are set.</T>
      <T v="sm">FUO checks every rider and driver once. Your ID number is encrypted; staff only see the last 3 digits.</T>
      {inReview ? <Alert tone="info" title="We are checking your documents">A FUO agent usually replies within an hour.</Alert> : null}
      {status?.latest?.status === 'failed' ? <Alert tone="warn" title="Your last check was not approved">{status.latest.reason ?? 'Please try again with clear photos.'}</Alert> : null}
      {!inReview ? (
        <>
          <Row><Chip label="South African ID" on={idType === 'sa_id'} onPress={() => setIdType('sa_id')} /><Chip label="Passport" on={idType === 'passport'} onPress={() => setIdType('passport')} /></Row>
          <Input label={idType === 'sa_id' ? 'ID number (13 digits)' : 'Passport number'} keyboardType={idType === 'sa_id' ? 'number-pad' : 'default'} autoCapitalize="characters" value={idNumber} onChangeText={setIdNumber} maxLength={idType === 'sa_id' ? 13 : 12} />
          {idType === 'passport' ? <Row><Chip label="Woman" on={gender === 'female'} onPress={() => setGender('female')} /><Chip label="Man" on={gender === 'male'} onPress={() => setGender('male')} /></Row> : null}
          <Card>
            <T v="h3">{doc ? 'ID photo added ✓' : 'Photo of your ID'}</T>
            <Row><Button style={{ flex: 1 }} kind="ghost" title="Take photo" onPress={() => pickAndUpload('id_document', 'camera').then((k) => k && setDoc(k)).catch((e) => setErr(errMsg(e)))} />
              <Button style={{ flex: 1 }} kind="ghost" title="Choose" onPress={() => pickAndUpload('id_document').then((k) => k && setDoc(k)).catch((e) => setErr(errMsg(e)))} /></Row>
          </Card>
          <Card>
            <T v="h3">{selfie ? 'Selfie added ✓' : 'A selfie'}</T>
            <T v="xs">Face the camera in good light. No hat or sunglasses.</T>
            <Button kind="ghost" title="Take selfie" onPress={() => pickAndUpload('selfie', 'camera', true).then((k) => k && setSelfie(k)).catch((e) => setErr(errMsg(e)))} />
          </Card>
          <Button title="Verify me" busy={busy} disabled={!doc || !selfie || idNumber.length < 6 || (idType === 'passport' && !gender)} onPress={submit} />
        </>
      ) : null}
      {msg ? <Alert tone="ok" title={msg} /> : null}
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
