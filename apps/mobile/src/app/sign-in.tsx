/**
 * Phone number + 6-digit SMS code (prototype: sign-in/sign-up verification).
 * Clean layout matching the prototype sign-in: FUO wordmark, welcome line, a ride/drive switch,
 * one field and one button. Light or dark, following the phone.
 */
import { useCallback, useEffect, useState } from 'react';
import { Image, Pressable, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { api, device } from '../api';
import { useSession } from '../session';
import { T, Input, Button, Alert, errMsg } from '../ui';
import { StatusBar } from 'expo-status-bar';
import { ForceLight, font, homeImages, space, useTheme } from '../theme';
import { SocialButtons, type SocialResult } from '../social';

type Role = 'rider' | 'driver';

function RoleSwitch({ value, onChange }: { value: Role; onChange: (r: Role) => void }) {
  const { c } = useTheme();
  const opts: [Role, string][] = [['rider', 'Ride'], ['driver', 'Drive']];
  return (
    <View style={{ gap: space(2) }}>
      <T v="sm">I want to</T>
      <View accessibilityRole="radiogroup" style={{ flexDirection: 'row', gap: 10 }}>
        {opts.map(([v, label]) => {
          const on = value === v;
          return (
            <Pressable key={v} accessibilityRole="radio" accessibilityState={{ selected: on }} accessibilityLabel={`I want to ${label.toLowerCase()}`} onPress={() => onChange(v)}
              style={{ flex: 1, minHeight: 58, borderRadius: 16, borderWidth: 1.5, borderColor: on ? c.ink : c.line, backgroundColor: c.pan,
                flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16 }}>
              <Text style={{ flex: 1, fontFamily: font.semibold, fontSize: 15, color: c.ink }}>{label}</Text>
              <View style={{ width: 20, height: 20, borderRadius: 10, borderWidth: on ? 6 : 1.5, borderColor: on ? c.ink : c.line }} />
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/** Sign-in is always light; dark mode is a choice inside the app (Account > Appearance). */
export default function SignIn() {
  return <ForceLight.Provider value><StatusBar style="dark" /><SignInScreen /></ForceLight.Provider>;
}

function SignInScreen() {
  const { signIn, setMode } = useSession();
  const { c } = useTheme();
  const inset = useSafeAreaInsets();
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [as, setAs] = useState<Role>('rider');
  const [isNew, setIsNew] = useState(false);
  const [challenge, setChallenge] = useState<{ challengeId: string; devCode?: string } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [started, setStarted] = useState(false);
  const [show, setShow] = useState({ apple: false, google: false });
  const [link, setLink] = useState<{ token: string; provider: 'apple' | 'google' } | null>(null);
  useEffect(() => { api('GET', '/v1/auth/providers').then(setShow).catch(() => {}); }, []);

  const finish = useCallback(async (r: { accessToken: string; refreshToken: string }) => {
    await signIn(r.accessToken, r.refreshToken);
    setMode(as);
    router.replace(as === 'driver' ? '/driver' : '/ride');
  }, [signIn, setMode, as]);

  const onSocial = useCallback(async (s: SocialResult) => {
    setBusy(true); setErr('');
    try {
      const r = await api('POST', '/v1/auth/social', { ...s, signUpAs: as, device });
      if (r.needsPhone) { setLink({ token: r.linkToken, provider: s.provider }); setIsNew(false); }
      else await finish(r);
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  }, [as, finish]);

  const send = async () => {
    setBusy(true); setErr('');
    try { setChallenge(await api('POST', '/v1/auth/otp/request', { phone })); } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const verify = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api('POST', '/v1/auth/otp/verify', { challengeId: challenge!.challengeId, code, fullName: (isNew && name) || undefined, signUpAs: as, device, linkToken: link?.token });
      await finish(r);
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };

  const drv = as === 'driver';
  if (!started) return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <Image source={homeImages.hero} resizeMode="cover" accessibilityIgnoresInvertColors
        style={{ width: '100%', height: '52%', borderBottomLeftRadius: 30, borderBottomRightRadius: 30 }} />
      <View style={{ flex: 1, paddingHorizontal: space(5), paddingTop: space(6), paddingBottom: inset.bottom + space(6) }}>
        <Text style={{ color: c.brand2, fontFamily: font.medium, fontSize: 22, letterSpacing: 1 }}>FUO.</Text>
        <Text accessibilityRole="header" style={{ color: c.ink, fontFamily: font.bold, fontSize: 28, lineHeight: 32, letterSpacing: -0.8, marginTop: space(4) }}>
          {"Let's start your journey with FUO"}
        </Text>
        <T v="sm" style={{ marginTop: space(2) }}>Rides, shuttles, parcels and VIP, all in one app.</T>
        <View style={{ flex: 1 }} />
        <Button title="Get started" onPress={() => setStarted(true)} />
      </View>
    </View>
  );
  const linkName = link ? (link.provider === 'apple' ? 'Apple' : 'Google') : '';
  return (
    <ScrollView style={{ flex: 1, backgroundColor: c.bg }} keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ flexGrow: 1, paddingTop: inset.top + space(6), paddingBottom: inset.bottom + space(6), paddingHorizontal: space(5) }}>
      <Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 28, letterSpacing: 1 }} accessibilityRole="header">FUO.</Text>

      <View style={{ marginTop: space(10), gap: space(2) }}>
        <Text style={{ color: c.ink, fontFamily: font.bold, fontSize: 30, letterSpacing: -0.8 }}>
          {challenge ? 'Check your phone' : link ? 'Confirm your phone number' : isNew ? 'Create your account' : 'Welcome back'}
        </Text>
        <T v="sm">
          {challenge ? `We sent a 6-digit code to ${phone}.`
            : link ? `You only do this once. Every FUO account has a verified phone number so ${drv ? 'riders' : 'drivers'} and our safety team can reach you. Next time, ${linkName} signs you straight in.`
            : drv ? 'Sign in to start driving.' : 'Sign in to continue your journey.'}
        </T>
      </View>

      <View style={{ marginTop: space(6), gap: space(4) }}>
        {!challenge ? (
          <>
            {!link ? <RoleSwitch value={as} onChange={setAs} /> : null}
            {!link && (show.apple || show.google) ? (
              <>
                <SocialButtons show={show} onToken={onSocial} onError={setErr} busy={busy} />
                <T v="xs" style={{ textAlign: 'center' }}>or use your phone number</T>
              </>
            ) : null}
            <Input label="Phone number" placeholder="e.g. 082 000 0000" keyboardType="phone-pad" value={phone} onChangeText={setPhone} autoComplete="tel" />
            {isNew ? <Input label="Your name" placeholder="First and last name" value={name} onChangeText={setName} autoComplete="name" /> : null}
            <Button title="Continue" onPress={send} busy={busy} disabled={phone.replace(/\D/g, '').length < 9 || (isNew && name.trim().length < 2)} />
            {link ? <Button title="Back" kind="ghost" onPress={() => setLink(null)} /> : null}
            {!link ? <Text style={{ textAlign: 'center', fontFamily: font.regular, fontSize: 14, color: c.mut }}>
              {isNew ? 'Already have an account? ' : drv ? 'Not driving with FUO yet? ' : "Don't have an account? "}
              <Text accessibilityRole="link" onPress={() => setIsNew(!isNew)} style={{ fontFamily: font.semibold, color: c.ink, textDecorationLine: 'underline' }}>
                {isNew ? 'Sign in' : drv ? 'Apply to drive' : 'Sign up'}
              </Text>
            </Text> : null}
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
      </View>

      <View style={{ flex: 1, minHeight: space(8) }} />
      <T v="xs" style={{ textAlign: 'center' }}>{"By continuing you agree to FUO's Terms and Privacy Policy."}</T>
    </ScrollView>
  );
}
