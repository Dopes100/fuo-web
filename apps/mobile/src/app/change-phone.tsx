/** Change the account's mobile number: a code to the new number. A verified rider confirms their identity again afterwards. */
import { useEffect, useState } from 'react';
import { router } from 'expo-router';
import { api } from '../api';
import { useSession } from '../session';
import { Screen, T, Input, Button, Alert, errMsg } from '../ui';

export default function ChangePhone() {
  const { me, reload } = useSession();
  const [phone, setPhone] = useState('+27');
  const [ch, setCh] = useState<{ challengeId: string; devCode?: string } | null>(null);
  const [code, setCode] = useState('');
  const [wait, setWait] = useState(0);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState(''); const [done, setDone] = useState<null | { reverificationRequired: boolean }>(null);
  useEffect(() => { if (wait <= 0) return; const tm = setTimeout(() => setWait((w) => w - 1), 1000); return () => clearTimeout(tm); }, [wait]);
  const send = async () => {
    setBusy(true); setErr('');
    try { setCh(await api('POST', '/v1/me/phone', { phone: phone.replace(/[\s-]/g, '') })); setWait(60); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const confirm = async () => {
    setBusy(true); setErr('');
    try { setDone(await api('POST', '/v1/me/phone/verify', { challengeId: ch!.challengeId, code })); await reload(); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  if (done) return (
    <Screen>
      <T v="h1">Number changed</T>
      <Alert tone="ok" title={`Your number is now ${me?.phone ?? ''}`}>Other phones signed in to your account were signed out.</Alert>
      {done.reverificationRequired ? <Alert tone="warn" title="Please verify your identity again">For your safety, confirm it’s you before your next ride.</Alert> : null}
      {done.reverificationRequired ? <Button title="Verify my identity" onPress={() => router.replace('/verify-identity')} /> : null}
      <Button title="Done" kind={done.reverificationRequired ? 'ghost' : 'pri'} onPress={() => router.back()} />
    </Screen>
  );
  return (
    <Screen>
      <T v="h1">Change your mobile number</T>
      <T v="sm">{`Current number: ${me?.phone ?? ''}. We send a 6-digit code to the new number.`}</T>
      <Input label="New mobile number" value={phone} onChangeText={setPhone} keyboardType="phone-pad" autoComplete="tel" editable={!ch} />
      {ch ? (
        <>
          <Input label="6-digit code" value={code} onChangeText={(x) => setCode(x.replace(/\D/g, ''))} keyboardType="number-pad" maxLength={6} autoComplete="sms-otp" textContentType="oneTimeCode" />
          {ch.devCode ? <Alert title={`Test mode code: ${ch.devCode}`}>Real phones get it by SMS.</Alert> : null}
          <Button title="Confirm new number" onPress={confirm} busy={busy} disabled={code.length !== 6} />
          <Button title={wait > 0 ? `Send a new code in 0:${String(wait).padStart(2, '0')}` : 'Send a new code'} kind="ghost" onPress={send} disabled={busy || wait > 0} />
          <Button title="Use a different number" kind="ghost" onPress={() => { setCh(null); setCode(''); }} />
        </>
      ) : <Button title="Send code" onPress={send} busy={busy} disabled={phone.replace(/\D/g, '').length < 9} />}
      {me?.identity?.verified ? <T v="xs">Because you are verified, you will confirm your identity again after changing your number.</T> : null}
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
