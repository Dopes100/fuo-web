/**
 * Phone number + 6-digit SMS code (prototype: sign-in/sign-up verification).
 * Layout matches the prototype sign-in: coastal photo header with the FUO wordmark and headline,
 * then a rounded sheet (light or dark, following the phone) with the form.
 */
import { useState } from 'react';
import { ImageBackground, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { api, device } from '../api';
import { useSession } from '../session';
import { T, Input, Button, Alert, Chip, Row, errMsg } from '../ui';
import { font, homeImages, space, useTheme } from '../theme';

/** Soft photo shading without a native gradient module: thin bands that fade out. */
function Shade({ edge, height, max }: { edge: 'top' | 'bottom'; height: number; max: number }) {
  const n = 40;
  return (
    <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, height, [edge]: 0, flexDirection: edge === 'top' ? 'column' : 'column-reverse' }}>
      {Array.from({ length: n }, (_, i) => (
        <View key={i} style={{ flex: 1, backgroundColor: `rgba(0,0,0,${(max * (1 - i / n) ** 1.6).toFixed(3)})` }} />
      ))}
    </View>
  );
}

export default function SignIn() {
  const { signIn, setMode } = useSession();
  const { c } = useTheme();
  const inset = useSafeAreaInsets();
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

  const drv = as === 'driver';
  return (
    <ScrollView style={{ flex: 1, backgroundColor: c.bg }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, paddingBottom: space(10) }}>
      <ImageBackground source={homeImages.hero} resizeMode="cover" style={{ height: 340 + inset.top }} imageStyle={{ width: '100%', height: '100%' }}>
        <Shade edge="top" height={150} max={0.45} />
        <Shade edge="bottom" height={220} max={0.7} />
        <View style={{ flex: 1, paddingTop: inset.top + space(3), paddingHorizontal: space(5), paddingBottom: space(10), justifyContent: 'space-between' }}>
          <Text style={{ color: '#fff', fontFamily: font.medium, fontSize: 30, letterSpacing: 1 }} accessibilityRole="header">FUO.</Text>
          <View>
            <T v="ey" color="#F3E3BE">{drv ? 'FUO Driver' : 'Welcome to FUO'}</T>
            <Text style={{ color: '#fff', fontFamily: font.bold, fontSize: 31, lineHeight: 34, letterSpacing: -0.8, marginTop: 6, textShadowColor: '#0007', textShadowRadius: 12 }}>
              {drv ? 'Drive fair.\nKeep 80%.' : 'Ride safe.\nArrive in style.'}
            </Text>
            <Text style={{ color: '#ffffffd9', fontFamily: font.regular, fontSize: 13, marginTop: 8 }}>
              {drv ? 'Plus 100% of tips · 90% on your first 20 rides' : 'Rides · Shuttles · Parcels · VIP'}
            </Text>
          </View>
        </View>
      </ImageBackground>
      <View style={{ flex: 1, marginTop: -24, backgroundColor: c.bg, borderTopLeftRadius: 26, borderTopRightRadius: 26, padding: space(5), gap: space(4) }}>
        <T v="h2">{challenge ? 'Check your phone' : drv ? 'Sign in to start driving' : 'Sign in or create an account'}</T>
        <T v="sm">{challenge ? `We sent a 6-digit code to ${phone}.` : 'Enter your phone number. We send you a 6-digit code.'}</T>
        {!challenge ? (
          <>
            <Row><Chip label="I want to ride" on={as === 'rider'} onPress={() => setAs('rider')} /><Chip label="I want to drive" on={as === 'driver'} onPress={() => setAs('driver')} /></Row>
            <Input label="Phone number" placeholder="e.g. 082 000 0000" keyboardType="phone-pad" value={phone} onChangeText={setPhone} autoComplete="tel" />
            <Input label="Your name (new accounts)" placeholder="First and last name" value={name} onChangeText={setName} autoComplete="name" />
            <Button title="Send code" right="→" onPress={send} busy={busy} disabled={phone.replace(/\D/g, '').length < 9} />
          </>
        ) : (
          <>
            <Input label="6-digit code" placeholder="••••••" keyboardType="number-pad" maxLength={6} value={code} onChangeText={setCode} autoComplete="sms-otp" textContentType="oneTimeCode" />
            {challenge.devCode ? <Alert title={`Test mode code: ${challenge.devCode}`}>The server is in development mode, so the code is shown here. Real phones get it by SMS.</Alert> : null}
            <Button title="Continue" right="→" onPress={verify} busy={busy} disabled={code.length !== 6} />
            <Button title="Use another number" kind="ghost" onPress={() => { setChallenge(null); setCode(''); }} />
          </>
        )}
        {err ? <Alert tone="sos" title={err} /> : null}
        <View style={{ alignItems: 'center', gap: 4, marginTop: space(2) }}>
          <T v="xs">🔒 FUO will never ask you for this code.</T>
          <T v="xs">{"By continuing you agree to FUO's Terms and Privacy Policy."}</T>
        </View>
      </View>
    </ScrollView>
  );
}
