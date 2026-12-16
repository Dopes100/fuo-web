/** Phone number + 6-digit SMS code (prototype: sign-in/sign-up verification). */
import { useState } from 'react';
import { View } from 'react-native';
import { router } from 'expo-router';
import { api, device } from '../api';
import { useSession } from '../session';
import { Screen, T, Input, Button, Alert, Chip, Row, errMsg } from '../ui';
import { AppDownloadCard } from '../app-download';
import { useTheme } from '../theme';

export default function SignIn() {
  const { signIn, setMode } = useSession();
  const { c } = useTheme();
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [as, setAs] = useState<'rider' | 'driver'>('rider');
  const [challenge, setChallenge] = useState<{ challengeId: string; devCode?: string } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const send = async () => {
    setBusy(true); setErr('');
    try { setChallenge(await api('POST', '/v1/auth/otp/request', { phone })); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const verify = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api('POST', '/v1/auth/otp/verify', { challengeId: challenge!.challengeId, code, fullName: name || undefined, signUpAs: as, device });
      await signIn(r.accessToken, r.refreshToken);
      setMode(as);
      router.replace(as === 'driver' ? '/driver' : '/ride');
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };

  return (
    <Screen>
      <View style={{ height: 40 }} />
      <T v="ey" color={c.acc}>FUO</T>
      <T v="h1">Safe rides,{'\n'}every time.</T>
      <T v="sm">Sign in with your phone number. We send you a 6-digit code.</T>
      {!challenge ? (
        <>
          <Input label="Phone number" placeholder="082 555 0101" keyboardType="phone-pad" value={phone} onChangeText={setPhone} autoComplete="tel" />
          <Input label="Your name (new accounts)" placeholder="Amahle Zulu" value={name} onChangeText={setName} autoComplete="name" />
          <Row><Chip label="I want to ride" on={as === 'rider'} onPress={() => setAs('rider')} /><Chip label="I want to drive" on={as === 'driver'} onPress={() => setAs('driver')} /></Row>
          <Button title="Send code" onPress={send} busy={busy} disabled={phone.replace(/\D/g, '').length < 9} />
        </>
      ) : (
        <>
          <Input label="6-digit code" placeholder="••••••" keyboardType="number-pad" maxLength={6} value={code} onChangeText={setCode} autoComplete="sms-otp" textContentType="oneTimeCode" />
          {challenge.devCode ? <Alert title={`Test mode code: ${challenge.devCode}`}>The server is in development mode, so the code is shown here. Real phones get it by SMS.</Alert> : null}
          <Button title="Continue" onPress={verify} busy={busy} disabled={code.length !== 6} />
          <Button title="Use another number" kind="ghost" onPress={() => { setChallenge(null); setCode(''); }} />
        </>
      )}
      {err ? <Alert tone="sos" title={err} /> : null}
      <T v="xs">FUO will never ask you for this code.</T>
      <AppDownloadCard />
    </Screen>
  );
}
