/** Confirm the account's email with a 6-digit code sent to it. Only a confirmed email can be used to sign in. */
import { useEffect, useState } from 'react';
import { router } from 'expo-router';
import { api } from '../api';
import { useSession } from '../session';
import { Screen, T, Input, Button, Alert, errMsg } from '../ui';

export default function ConfirmEmail() {
  const { me, reload } = useSession();
  const [sent, setSent] = useState<{ devCode?: string } | null>(null);
  const [code, setCode] = useState('');
  const [wait, setWait] = useState(0);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState(''); const [done, setDone] = useState(false);
  useEffect(() => { if (wait <= 0) return; const tm = setTimeout(() => setWait((w) => w - 1), 1000); return () => clearTimeout(tm); }, [wait]);
  const send = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api<{ alreadyConfirmed?: boolean; devCode?: string }>('POST', '/v1/me/email/code');
      if (r.alreadyConfirmed) { await reload(); setDone(true); } else { setSent(r); setCode(''); setWait(60); }
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const confirm = async () => {
    setBusy(true); setErr('');
    try { await api('POST', '/v1/me/email/verify', { code }); await reload(); setDone(true); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  if (done) return (
    <Screen>
      <T v="h1">Email confirmed</T>
      <Alert tone="ok" title={me?.email ?? 'Your email is confirmed'}>You can now also sign in with this email.</Alert>
      <Button title="Done" onPress={() => router.back()} />
    </Screen>
  );
  return (
    <Screen>
      <T v="h1">Confirm your email</T>
      <T v="sm">{`We send a 6-digit code to ${me?.email ?? 'your email'}. Once it is confirmed, you can also sign in with it.`}</T>
      {sent ? (
        <>
          <Input label="6-digit code" value={code} onChangeText={(x) => setCode(x.replace(/\D/g, ''))} keyboardType="number-pad" maxLength={6} textContentType="oneTimeCode" />
          {sent.devCode ? <Alert title={`Test mode code: ${sent.devCode}`}>Real accounts get it by email.</Alert> : null}
          <Button title="Confirm email" onPress={confirm} busy={busy} disabled={code.length !== 6} />
          <Button title={wait > 0 ? `Send a new code in 0:${String(wait).padStart(2, '0')}` : 'Send a new code'} kind="ghost" onPress={send} disabled={busy || wait > 0} />
        </>
      ) : <Button title="Send code" onPress={send} busy={busy} />}
      <T v="xs">To use a different email, change it in Personal details.</T>
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
