/**
 * Welcome, sign-in and sign-up (prototype: welcome scene, "Welcome to FUO", account type, create your account).
 *  1. Welcome: moving FUO cars on a road, "Your world. Your way.", one button.
 *  2. Sign in: Google, Apple (only when set up), or phone number / email. "New to FUO? Sign up".
 *  3. New accounts choose Ride or Drive, confirm a phone number by SMS code, then add their details.
 *     Riders land on the home screen; drivers continue to the 5-step driver application.
 * Always light; dark mode is a choice inside the app (Account > Appearance).
 */
import { useCallback, useEffect, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Image, Pressable, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { api, deviceInfo } from '../api';
import { useSession } from '../session';
import { T, Input, Button, Alert, Check, errMsg } from '../ui';
import { ForceLight, carImages, font, space, useTheme } from '../theme';
import { SocialButtons, type SocialResult } from '../social';
import { COUNTRIES } from '../countries';
import { AppDownloadCard } from '../app-download';

type Role = 'rider' | 'driver';
type Step = 'welcome' | 'home' | 'contact' | 'type' | 'code' | 'details';
type Profile = { fullName?: string; email?: string };

const WHEEL = require('../../assets/wheel.webp');
// Welcome-screen cars without the soft floor shadow.
const WELCOME_CARS = { economy: require('../../assets/cars/welcome_economy.webp'), premium: require('../../assets/cars/welcome_premium.webp') };
const TERMS_VERSION = 'draft-2026';
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export default function SignIn() {
  return <ForceLight.Provider value><StatusBar style="dark" /><SignInScreen /></ForceLight.Provider>;
}

/** Moving cars on a road with route dots and pins. Stays still when the phone asks for reduced motion. */
function WelcomeScene() {
  const { c } = useTheme();
  const [t] = useState(() => new Animated.Value(0));
  const [inA] = useState(() => new Animated.Value(0));
  useEffect(() => {
    let loop: Animated.CompositeAnimation | null = null;
    let live = true;
    AccessibilityInfo.isReduceMotionEnabled().catch(() => false).then((reduce) => {
      if (!live) return;
      if (reduce) { inA.setValue(1); return; }
      Animated.timing(inA, { toValue: 1, duration: 1100, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
      loop = Animated.loop(Animated.timing(t, { toValue: 1, duration: 2400, easing: Easing.linear, useNativeDriver: true }));
      loop.start();
    });
    return () => { live = false; loop?.stop(); };
  }, [t, inA]);
  const bob = t.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0, -3, 0] });
  const slideL = inA.interpolate({ inputRange: [0, 1], outputRange: [-120, 0] });
  const slideR = inA.interpolate({ inputRange: [0, 1], outputRange: [140, 0] });
  const pulse = t.interpolate({ inputRange: [0, 0.5, 1], outputRange: [1, 1.18, 1] });
  // Route pins: a small brown one at the left, a big dark one in the middle, a large brown-ringed one at the top right.
  const pins = [
    { l: '6%', tp: '31%', size: 30, ring: c.pan, dot: c.acc, pulse: false },
    { l: '52%', tp: '19%', size: 64, ring: c.line, dot: c.ink, pulse: true },
    { l: '83%', tp: '3%', size: 48, ring: c.brand2, dot: c.acc, pulse: true },
  ];
  // Dashed route: a few points along a curve (no SVG in the app).
  const route = Array.from({ length: 18 }, (_, i) => {
    const u = 1 - i / 17, v = i / 17;
    return [u ** 3 * 0.15 + 3 * u * u * v * 0.48 + 3 * u * v * v * 0.6 + v ** 3 * 0.85,
      u ** 3 * 0.27 + 3 * u * u * v * 0.33 + 3 * u * v * v * 0.15 + v ** 3 * 0.08] as const;
  });
  return (
    <View accessible accessibilityLabel="FUO cars driving on a road" style={{ flex: 1, overflow: 'hidden', backgroundColor: c.bg }}>
      {/* the road strip the cars sit on */}
      <View style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: '44%', backgroundColor: c.pan2 }} />
      <View style={{ position: 'absolute', left: '-10%', right: '-10%', bottom: '33%', height: 1.5, backgroundColor: c.line, transform: [{ rotate: '-3deg' }] }} />
      <View style={{ position: 'absolute', left: '-10%', right: '-10%', bottom: '3%', height: 1.5, backgroundColor: c.line, transform: [{ rotate: '-3deg' }] }} />
      {route.map(([x, y], i) => (
        <View key={i} style={{ position: 'absolute', left: `${Math.round(x * 1000) / 10}%`, top: `${Math.round(y * 1000) / 10}%`, width: 7, height: 3, borderRadius: 2, backgroundColor: c.mut, opacity: 0.5 }} />
      ))}
      {pins.map((p, i) => (
        <Animated.View key={i} style={{ position: 'absolute', left: p.l as any, top: p.tp as any, width: p.size, height: p.size, borderRadius: p.size / 2,
          backgroundColor: c.pan, borderWidth: Math.max(2, Math.round(p.size * 0.11)), borderColor: p.ring, alignItems: 'center', justifyContent: 'center',
          transform: [{ scale: p.pulse ? pulse : 1 }] }}>
          <View style={{ width: Math.round(p.size * 0.34), height: Math.round(p.size * 0.34), borderRadius: p.size, backgroundColor: p.dot }} />
        </Animated.View>
      ))}
      <Animated.Image source={WELCOME_CARS.premium} resizeMode="contain" style={{ position: 'absolute', right: '2%', top: '30%', width: '38%', height: 80, transform: [{ translateX: slideR }, { translateY: bob }] }} />
      <Animated.Image source={WELCOME_CARS.economy} resizeMode="contain" style={{ position: 'absolute', left: '13%', bottom: '6%', width: '74%', height: 160, transform: [{ translateX: slideL }, { translateY: bob }] }} />
    </View>
  );
}

function Back({ onPress }: { onPress: () => void }) {
  const { c } = useTheme();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={onPress} hitSlop={12} style={{ alignSelf: 'flex-start', paddingVertical: 6 }}>
      <Text style={{ fontFamily: font.medium, fontSize: 15, color: c.ink }}>‹  Back</Text>
    </Pressable>
  );
}

function TypeCard({ on, title, body, img, onPress }: { on: boolean; title: string; body: string; img: number; onPress: () => void }) {
  const { c } = useTheme();
  return (
    <Pressable accessibilityRole="radio" accessibilityState={{ selected: on }} accessibilityLabel={title} onPress={onPress}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 14, padding: 14, borderRadius: 20, backgroundColor: c.pan, borderWidth: on ? 2 : 1, borderColor: on ? c.ink : c.line }}>
      <Image source={img} resizeMode="contain" style={{ width: 92, height: 72 }} />
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={{ fontFamily: font.bold, fontSize: 16, color: c.ink }}>{title}</Text>
        <T v="sm">{body}</T>
      </View>
      <View style={{ width: 22, height: 22, borderRadius: 11, borderWidth: on ? 7 : 1.5, borderColor: on ? c.ink : c.line, alignSelf: 'flex-start' }} />
    </Pressable>
  );
}

function SignInScreen() {
  const { signIn, setMode } = useSession();
  const { c } = useTheme();
  const inset = useSafeAreaInsets();
  const [step, setStep] = useState<Step>('welcome');
  const [signup, setSignup] = useState(false);
  const [as, setAs] = useState<Role | null>(null);
  const [cc, setCc] = useState(COUNTRIES[0]);
  const [ccOpen, setCcOpen] = useState(false);
  const [id, setId] = useState('');
  const [challenge, setChallenge] = useState<{ challengeId: string; devCode?: string; to: string; newDevice?: boolean } | null>(null);
  // "Send a new code" waits 60 seconds after each code (the server also limits codes per number).
  const [wait, setWait] = useState(0);
  useEffect(() => { if (wait <= 0) return; const tm = setTimeout(() => setWait((w) => w - 1), 1000); return () => clearTimeout(tm); }, [wait]);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [show, setShow] = useState({ apple: false, google: false });
  const [link, setLink] = useState<{ token: string; provider: 'apple' | 'google'; profile: Profile } | null>(null);
  const [d, setD] = useState({ first: '', last: '', email: '', terms: false });
  const [legal, setLegal] = useState<'terms' | 'privacy' | null>(null);
  useEffect(() => { api('GET', '/v1/auth/providers').then(setShow).catch(() => {}); }, []);

  const go = (s: Step) => { setErr(''); setStep(s); };
  const isEmail = id.includes('@');
  const digits = id.replace(/\D/g, '').replace(/^0/, '');
  const phoneOnly = signup || !!link;
  const contactOk = isEmail ? !phoneOnly && EMAIL.test(id.trim()) : cc[0] === 'ZA' ? digits.length === 9 : digits.length >= 6 && digits.length <= 12;

  const land = useCallback((role: Role) => { setMode(role); router.replace(role === 'driver' ? '/driver' : '/ride'); }, [setMode]);

  const onSocial = useCallback(async (s: SocialResult) => {
    setBusy(true); setErr('');
    try {
      const r = await api('POST', '/v1/auth/social', { ...s, signUpAs: 'rider', device: await deviceInfo() });
      if (r.needsCode) {
        // Known Apple/Google account on a phone it has not used before: the code goes to the account's number.
        setLink(null); setSignup(false); setChallenge({ challengeId: r.challengeId, devCode: r.devCode, to: r.phoneHint, newDevice: true }); setCode(''); setWait(60); go('code');
      } else if (r.needsPhone) {
        // A new Google/Apple sign-in. Accounts are never joined on a matching email: the person confirms a phone by SMS code.
        setLink({ token: r.linkToken, provider: s.provider, profile: r.profile ?? {} });
        setSignup(true); setAs(null); setStep('type');
      } else { await signIn(r.accessToken, r.refreshToken); router.replace('/'); }   // "/" opens "Tell us about yourself" if it is not done
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  }, [signIn]);

  const send = async () => {
    setBusy(true); setErr('');
    try {
      const to = isEmail ? id.trim().toLowerCase() : `${cc[1]}${digits}`;
      const r = await api('POST', '/v1/auth/otp/request', isEmail ? { email: to } : { phone: to });
      setChallenge({ ...r, to }); setCode(''); setWait(60); go('code');
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const verify = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api('POST', '/v1/auth/otp/verify', { challengeId: challenge!.challengeId, code, signUpAs: as ?? 'rider', device: await deviceInfo(), linkToken: link?.token });
      await signIn(r.accessToken, r.refreshToken);
      if (r.isNew && as !== 'driver') { setMode('rider'); router.replace('/about-you'); }   // riders: "Tell us about yourself" (prefilled from Apple/Google)
      else if (r.isNew) {
        const [first = '', ...rest] = (link?.profile.fullName ?? '').split(' ');
        setD({ first, last: rest.join(' '), email: link?.profile.email ?? '', terms: false });
        go('details');
      } else router.replace('/'); // an existing account: open it where it was last used (riding or driving)
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  const saveDetails = async () => {
    setBusy(true); setErr('');
    try {
      const fullName = `${d.first.trim()} ${d.last.trim()}`.trim();
      await api('PATCH', '/v1/me', { fullName, ...(d.email.trim() ? { email: d.email.trim().toLowerCase() } : {}) });
      await api('POST', '/v1/me/consents', { kind: 'terms', version: TERMS_VERSION, granted: true });
      await api('POST', '/v1/me/consents', { kind: 'privacy', version: TERMS_VERSION, granted: true });
      if (as === 'driver') { setMode('rider'); router.replace('/driver-application'); } else land('rider');
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };

  const pad = { paddingHorizontal: space(5) };
  const head = (t: string, s?: string) => (
    <View style={{ gap: space(2), marginTop: space(4) }}>
      <Text accessibilityRole="header" style={{ color: c.ink, fontFamily: font.bold, fontSize: 28, lineHeight: 33, letterSpacing: -0.8 }}>{t}</Text>
      {s ? <T v="sm" style={{ fontSize: 14.5, lineHeight: 20 }}>{s}</T> : null}
    </View>
  );
  const linkText = (label: string, onPress: () => void) => (
    <Text accessibilityRole="link" onPress={onPress} style={{ fontFamily: font.semibold, color: c.ink, textDecorationLine: 'underline' }}>{label}</Text>
  );

  if (step === 'welcome') return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <View style={{ height: '54%' }}><WelcomeScene /></View>
      <View style={{ flex: 1, ...pad, paddingTop: space(7), paddingBottom: inset.bottom + space(6) }}>
        <Text style={{ color: c.brand2, fontFamily: font.medium, fontSize: 25, letterSpacing: 1, marginBottom: space(6) }}>FUO.</Text>
        <Text accessibilityRole="header" style={{ color: c.ink, fontFamily: font.bold, fontSize: 38, lineHeight: 41, letterSpacing: -1.5 }}>{'Your world.\nYour way.'}</Text>
        <T v="sm" style={{ marginTop: space(3), fontSize: 14.5, lineHeight: 20 }}>Safe rides. Seamless journeys. Endless possibilities.</T>
        <View style={{ flex: 1 }} />
        <Button title="Let’s start your journey with FUO" onPress={() => go('home')} />
      </View>
    </View>
  );

  let body: React.ReactNode = null;
  if (step === 'home') body = (
    <>
      <Text style={{ color: c.brand2, fontFamily: font.medium, fontSize: 24, letterSpacing: 1 }}>FUO.</Text>
      <View style={{ marginTop: space(8) }}>{head('Welcome to FUO', 'Your next journey starts here.')}</View>
      <View style={{ marginTop: space(4), gap: space(3) }}>
        {show.apple || show.google ? <SocialButtons show={show} onToken={onSocial} onError={setErr} busy={busy} /> : null}
        <Pressable accessibilityRole="button" onPress={() => { setSignup(false); setLink(null); go('contact'); }}
          style={({ pressed }) => ({ minHeight: 54, borderRadius: 99, alignItems: 'center', justifyContent: 'center', backgroundColor: c.pan, borderWidth: 1, borderColor: c.line, opacity: pressed ? 0.85 : 1 })}>
          <Text style={{ fontFamily: font.semibold, fontSize: 15, color: c.ink }}>Continue with phone number or email</Text>
        </Pressable>
        <Text style={{ textAlign: 'center', fontFamily: font.regular, fontSize: 14, color: c.mut, marginTop: space(2) }}>
          {'New to FUO? '}{linkText('Sign up', () => { setSignup(true); setLink(null); setAs(null); go('type'); })}
        </Text>
      </View>
    </>
  );
  else if (step === 'type') body = (
    <>
      <Back onPress={() => go('home')} />
      {head('How would you like to use FUO?', 'Choose how you want to experience FUO.')}
      {link ? <Alert title={`Signed in with ${link.provider === 'apple' ? 'Apple' : 'Google'}`}>Already have a FUO account? Choose either and use the mobile number on that account: we link it after the SMS code.</Alert> : null}
      <View accessibilityRole="radiogroup" style={{ gap: space(3), marginTop: space(2) }}>
        <TypeCard on={as === 'rider'} title="Ride with FUO" body="Request rides, explore destinations and access FUO mobility services." img={carImages.economy} onPress={() => setAs('rider')} />
        <TypeCard on={as === 'driver'} title="Drive with FUO" body="Earn on your own schedule and connect with passengers through FUO." img={WHEEL} onPress={() => setAs('driver')} />
      </View>
      <View style={{ height: space(4) }} />
      <Button title="Continue" disabled={!as} onPress={() => go('contact')} />
    </>
  );
  else if (step === 'contact') body = (
    <>
      <Back onPress={() => go(signup ? 'type' : 'home')} />
      {head(link ? 'Add your mobile number' : phoneOnly ? 'Your mobile number' : 'Your phone number or email',
        phoneOnly ? 'We send a 6-digit code to confirm it. Your driver or rider and the FUO safety team reach you on this number.' : 'Use the one on your FUO account. We send you a 6-digit code.')}
      {link ? (
        // Apple/Google already gave us the name and email: show them as confirmed, not as boxes to fill in (they can be changed on the next screen).
        <View accessibilityLabel={`From ${link.provider === 'apple' ? 'Apple' : 'Google'}: ${link.profile.fullName ?? ''} ${link.profile.email ?? ''}`}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderRadius: 16, backgroundColor: c.pan, borderWidth: 1, borderColor: c.line }}>
          <Text style={{ fontFamily: font.bold, fontSize: 18, color: c.ink }}>{link.provider === 'apple' ? '' : 'G'}</Text>
          <View style={{ flex: 1, gap: 2 }}>
            {link.profile.fullName ? <Text style={{ fontFamily: font.semibold, fontSize: 15, color: c.ink }}>{link.profile.fullName}</Text> : null}
            {link.profile.email ? <T v="xs">{`${link.profile.email}${/privaterelay\.appleid\.com$/i.test(link.profile.email) ? ' · private Apple email' : ''}`}</T> : null}
            <Text style={{ fontFamily: font.semibold, fontSize: 12, color: c.ok }}>{`✓ From ${link.provider === 'apple' ? 'Apple' : 'Google'}`}</Text>
          </View>
        </View>
      ) : null}
      <View style={{ flexDirection: 'row', gap: 8, marginTop: space(2), alignItems: 'flex-end' }}>
        {!isEmail ? (
          <Pressable accessibilityRole="button" accessibilityLabel={`Country code, ${cc[2]} ${cc[1]}`} onPress={() => setCcOpen(!ccOpen)}
            style={{ height: 50, borderRadius: 14, borderWidth: 1, borderColor: c.line, backgroundColor: c.pan, paddingHorizontal: 14, justifyContent: 'center' }}>
            <Text style={{ fontFamily: font.medium, fontSize: 15, color: c.ink }}>{`${cc[0]} ${cc[1]}  ▾`}</Text>
          </Pressable>
        ) : null}
        <View style={{ flex: 1 }}>
          <Input placeholder={phoneOnly ? '82 000 0000' : 'Phone number or email'} value={id} onChangeText={setId} autoCapitalize="none" autoCorrect={false}
            keyboardType={phoneOnly ? 'phone-pad' : 'email-address'} autoComplete={phoneOnly ? 'tel' : 'username'} accessibilityLabel={phoneOnly ? 'Mobile number' : 'Phone number or email'} />
        </View>
      </View>
      {ccOpen ? (
        <View style={{ borderRadius: 14, borderWidth: 1, borderColor: c.line, backgroundColor: c.pan, overflow: 'hidden' }}>
          {COUNTRIES.map((x) => (
            <Pressable key={x[0]} accessibilityRole="button" onPress={() => { setCc(x); setCcOpen(false); }}
              style={{ paddingVertical: 12, paddingHorizontal: 16, flexDirection: 'row', justifyContent: 'space-between', backgroundColor: x[0] === cc[0] ? c.pan2 : c.pan }}>
              <Text style={{ fontFamily: font.regular, fontSize: 14.5, color: c.ink }}>{x[2]}</Text>
              <Text style={{ fontFamily: font.medium, fontSize: 14.5, color: c.mut }}>{x[1]}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {isEmail && phoneOnly ? <T v="xs" color={c.sos}>Use a mobile number here. You add your email on the next screen.</T> : null}
      <Button title="Continue" onPress={send} busy={busy} disabled={!contactOk} style={{ marginTop: space(2) }} />
      {!phoneOnly ? (
        <Text style={{ textAlign: 'center', fontFamily: font.regular, fontSize: 14, color: c.mut }}>
          {'New to FUO? '}{linkText('Create a new account', () => { setSignup(true); setAs(null); go('type'); })}
        </Text>
      ) : null}
    </>
  );
  else if (step === 'code' && challenge) {
    const mail = challenge.to.includes('@');
    body = (
      <>
        <Back onPress={() => go(challenge.newDevice ? 'home' : 'contact')} />
        {head(mail ? 'Check your email' : 'Check your phone', mail ? `If ${challenge.to} is on a FUO account, we sent it a 6-digit code.` : `We sent a 6-digit code to ${challenge.to}.`)}
        {challenge.newDevice ? <Alert tone="info" title="New phone, quick check">{`For your security, confirm it's you with the code we sent to your number ending ${challenge.to.replace(/\D/g, '')}.`}</Alert> : null}
        {/* Android and iPhone offer the code from the SMS automatically (sms-otp / oneTimeCode). */}
        <Input placeholder="••••••" keyboardType="number-pad" maxLength={6} value={code} onChangeText={(x) => { setCode(x.replace(/\D/g, '')); if (x.replace(/\D/g, '').length === 6) setErr(''); }}
          autoComplete="sms-otp" textContentType="oneTimeCode" autoFocus accessibilityLabel="6-digit code" />
        {challenge.devCode ? <Alert title={`Test mode code: ${challenge.devCode}`}>The server is in development mode, so the code is shown here. Real phones get it by SMS.</Alert> : null}
        <Button title="Continue" onPress={verify} busy={busy} disabled={code.length !== 6} />
        {challenge.newDevice ? null : <Button title={wait > 0 ? `Send a new code in 0:${String(wait).padStart(2, '0')}` : 'Send a new code'} kind="ghost" onPress={send} disabled={busy || wait > 0} />}
        {mail || challenge.newDevice ? null : <Text style={{ textAlign: 'center', fontFamily: font.regular, fontSize: 14, color: c.mut }}>{'Wrong number? '}{linkText('Change number', () => { setCode(''); go('contact'); })}</Text>}
      </>
    );
  } else if (step === 'details') {
    const emailOk = as === 'driver' ? EMAIL.test(d.email.trim()) : !d.email.trim() || EMAIL.test(d.email.trim());
    body = (
      <>
        {head('Create your account', as === 'driver' ? 'Your name and email first. The driver application comes next, and you can finish it later.' : 'It takes a minute. You add a card later, when you book.')}
        {link ? <Alert tone="ok" title={`We filled in what ${link.provider === 'apple' ? 'Apple' : 'Google'} shared`}>Check it and change anything you need.</Alert> : null}
        <Input label="First name" value={d.first} onChangeText={(x) => setD({ ...d, first: x })} autoComplete="given-name" />
        <Input label="Last name" value={d.last} onChangeText={(x) => setD({ ...d, last: x })} autoComplete="family-name" />
        <Input label={as === 'driver' ? 'Email address' : 'Email address (optional)'} value={d.email} onChangeText={(x) => setD({ ...d, email: x })} autoCapitalize="none" keyboardType="email-address" autoComplete="email" />
        <Check on={d.terms} onPress={() => setD({ ...d, terms: !d.terms })}>{'I agree to FUO’s Terms of Service and Privacy Policy.'}</Check>
        <Button title={as === 'driver' ? 'Continue to driver application' : 'Create account'} onPress={saveDetails} busy={busy}
          disabled={!d.first.trim() || !d.last.trim() || !d.terms || !emailOk} />
      </>
    );
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: c.bg }} keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ flexGrow: 1, paddingTop: inset.top + space(4), paddingBottom: inset.bottom + space(6), ...pad, gap: space(4) }}>
      {body}
      {err ? <Alert tone="sos" title={err} /> : null}
      {legal ? (
        <Alert title={legal === 'terms' ? 'Terms of Service' : 'Privacy Policy'}>
          {legal === 'terms' ? 'FUO publishes its final Terms of Service before launch. They will cover bookings, payments, cancellations, safety and driver conduct.'
            : 'FUO publishes its final Privacy Policy before launch. Your phone number, trips and payments are handled under South Africa’s POPI Act; you can download or delete your data from Account > Language and privacy.'}
        </Alert>
      ) : null}
      {legal ? <Button title="Close" kind="ghost" onPress={() => setLegal(null)} /> : null}
      <View style={{ flex: 1, minHeight: space(6) }} />
      {step === 'home' ? (
        <Text style={{ textAlign: 'center', fontFamily: font.regular, fontSize: 12, lineHeight: 17, color: c.mut }}>
          {'By continuing you agree to FUO’s '}
          <Text accessibilityRole="link" onPress={() => setLegal('terms')} style={{ color: c.ink, textDecorationLine: 'underline' }}>Terms of Service</Text>
          {' and '}
          <Text accessibilityRole="link" onPress={() => setLegal('privacy')} style={{ color: c.ink, textDecorationLine: 'underline' }}>Privacy Policy</Text>.
        </Text>
      ) : null}
      {step === 'home' ? <AppDownloadCard /> : null}
    </ScrollView>
  );
}
