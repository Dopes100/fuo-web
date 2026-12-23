/** Verify the account's email with the button in the email FUO sends. Only a verified email can be used to sign in. */
import { useEffect, useState } from 'react';
import { Linking } from 'react-native';
import { router } from 'expo-router';
import { api } from '../api';
import { useSession } from '../session';
import { Screen, T, Button, Alert, errMsg } from '../ui';

export default function ConfirmEmail() {
  const { me, reload } = useSession();   // the session looks again by itself once the button in the email has been pressed
  const [sent, setSent] = useState<{ devUrl?: string } | null>(null);
  const [wait, setWait] = useState(0);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  useEffect(() => { if (wait <= 0) return; const tm = setTimeout(() => setWait((w) => w - 1), 1000); return () => clearTimeout(tm); }, [wait]);
  const send = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api<{ alreadyVerified?: boolean; devUrl?: string }>('POST', '/v1/me/email/verification');
      if (r.alreadyVerified) await reload(); else { setSent(r); setWait(60); }
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  if (me?.email_verified) return (
    <Screen>
      <T v="h1">Email verified</T>
      <Alert tone="ok" title={me.email ?? 'Your email is verified'}>You can now also sign in with this email.</Alert>
      <Button title="Done" onPress={() => router.back()} />
    </Screen>
  );
  return (
    <Screen>
      <T v="h1">Verify your email</T>
      <T v="sm">{`We send an email to ${me?.email ?? 'your address'}. Tap “Verify my email” in it and this screen updates by itself. The button works for 30 minutes.`}</T>
      {sent ? <Alert tone="ok" title="Email sent">Not there after a minute or two? Look in your spam folder.</Alert> : null}
      {sent?.devUrl ? <Button title="Open the link (test mode)" onPress={() => { Linking.openURL(sent.devUrl!).catch((e) => setErr(errMsg(e))); }} /> : null}
      <Button title={!sent ? 'Send the email' : wait > 0 ? `Send again in ${wait} s` : 'Send again'} kind={sent ? 'ghost' : 'pri'} onPress={send} busy={busy} disabled={wait > 0} />
      <T v="xs">To use a different email, change it in Personal details.</T>
      {err ? <Alert tone="sos" title={err} /> : null}
    </Screen>
  );
}
