/**
 * "Tell us about yourself": every new rider completes this before the app opens (Apple and Google sign-in included;
 * what they shared is filled in to confirm or correct). The server enforces it (PUT /v1/me/profile, account state
 * profile_incomplete) and checks the minimum age; this screen explains why we ask.
 */
import { useState } from 'react';
import { Image, Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { api } from '../api';
import { useSession } from '../session';
import { T, Input, Button, Alert, Check, errMsg } from '../ui';
import { font, radius, space, useTheme } from '../theme';
import { COUNTRIES } from '../countries';
import { pickAndUpload } from '../upload';

const TERMS_VERSION = 'draft-2026';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const GENDERS: [string, string][] = [['female', 'Female'], ['male', 'Male'], ['non_binary', 'Non-binary'], ['self_describe', 'Prefer to self-describe'], ['undisclosed', 'Prefer not to say']];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const pad2 = (n: number) => String(n).padStart(2, '0');

/** A select menu: a field that opens a short list (no native picker needed, works on iPhone, Android and web). */
function Select({ label, value, placeholder, options, onChange, flex }: { label?: string; value: string; placeholder: string; options: [string, string][]; onChange: (v: string) => void; flex?: number }) {
  const { c } = useTheme();
  const [open, setOpen] = useState(false);
  const shown = options.find((o) => o[0] === value)?.[1];
  return (
    <View style={{ gap: 6, flex }}>
      {label ? <T v="ey">{label}</T> : null}
      <Pressable accessibilityRole="button" accessibilityLabel={`${label ?? placeholder}: ${shown ?? 'not chosen'}`} onPress={() => setOpen(true)}
        style={{ backgroundColor: c.pan, borderRadius: radius.md, borderWidth: 1, borderColor: c.line, paddingHorizontal: 14, paddingVertical: 13, flexDirection: 'row', alignItems: 'center' }}>
        <Text numberOfLines={1} style={{ flex: 1, fontFamily: font.regular, fontSize: 15.5, color: shown ? c.ink : c.mut }}>{shown ?? placeholder}</Text>
        <Text style={{ color: c.mut, fontSize: 12 }}>▾</Text>
      </Pressable>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <Pressable onPress={() => setOpen(false)} style={{ flex: 1, backgroundColor: '#0007', justifyContent: 'flex-end' }}>
          <Pressable onPress={() => {}} style={{ backgroundColor: c.bg, borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingTop: 10, paddingBottom: 30, maxHeight: '70%' }}>
            <View style={{ alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: c.line, marginBottom: 8 }} />
            <T v="h3" style={{ paddingHorizontal: 22, paddingBottom: 8 }}>{label ?? placeholder}</T>
            <ScrollView>
              {options.map(([k, name]) => (
                <Pressable key={k} accessibilityRole="radio" accessibilityState={{ selected: k === value }} onPress={() => { onChange(k); setOpen(false); }}
                  style={{ paddingVertical: 14, paddingHorizontal: 22, flexDirection: 'row', justifyContent: 'space-between', backgroundColor: k === value ? c.pan2 : 'transparent' }}>
                  <Text style={{ fontFamily: k === value ? font.semibold : font.regular, fontSize: 15.5, color: c.ink }}>{name}</Text>
                  {k === value ? <Text style={{ color: c.ok, fontSize: 15 }}>✓</Text> : null}
                </Pressable>
              ))}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

/** Progress: 1 mobile confirmed, 2 about you, 3 verify identity (before the first ride). */
export function Steps({ at }: { at: 1 | 2 | 3 }) {
  const { c } = useTheme();
  return (
    <View accessibilityLabel={`Step ${at} of 3`} style={{ flexDirection: 'row', gap: 6 }}>
      {[1, 2, 3].map((i) => <View key={i} style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: i <= at ? c.ink : c.line }} />)}
    </View>
  );
}

export default function AboutYou() {
  const { me, reload } = useSession();
  const { c } = useTheme();
  const inset = useSafeAreaInsets();
  const p = me?.profile;
  const [nameFirst = '', ...nameRest] = (me?.full_name ?? '').split(' ').filter(Boolean);
  const dob0 = p?.dateOfBirth?.split('-') ?? [];
  const dial = COUNTRIES.find((x) => me?.phone?.startsWith(x[1]))?.[0] ?? 'ZA';
  const [f, setF] = useState({
    first: p?.firstName ?? nameFirst, middle: p?.middleName ?? '', last: p?.lastName ?? nameRest.join(' '),
    y: dob0[0] ?? '', m: dob0[1] ? String(Number(dob0[1])) : '', d: dob0[2] ? String(Number(dob0[2])) : '',
    gender: p?.completedAt || (me?.gender && me.gender !== 'undisclosed') ? (me?.gender ?? '') : '', genderText: p?.genderDescription ?? '',
    country: p?.country ?? dial, email: me?.email ?? '', terms: false, privacy: false,
  });
  const [photo, setPhoto] = useState<string | null>(me?.photoUrl ?? null);
  const [why, setWhy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const set = (k: Partial<typeof f>) => { setErr(''); setF({ ...f, ...k }); };

  const minAge = me?.rules?.minAge ?? 18;
  const year = new Date().getFullYear();
  const years: [string, string][] = Array.from({ length: 100 }, (_, i) => String(year - minAge - i)).map((y) => [y, y]);
  const days = f.y && f.m ? new Date(Number(f.y), Number(f.m), 0).getDate() : 31;
  const dob = f.y && f.m && f.d && Number(f.d) <= days ? `${f.y}-${pad2(Number(f.m))}-${pad2(Number(f.d))}` : '';
  const ok = f.first.trim() && f.last.trim() && dob && f.gender && (f.gender !== 'self_describe' || f.genderText.trim()) && f.country && EMAIL.test(f.email.trim()) && f.terms && f.privacy;
  const missing = !f.first.trim() || !f.last.trim() ? 'your name' : !dob ? 'your date of birth' : !f.gender ? 'your gender' : !EMAIL.test(f.email.trim()) ? 'a valid email' : !f.terms || !f.privacy ? 'the two agreements' : '';

  const addPhoto = async () => {
    try {
      const key = await pickAndUpload('profile_photo', 'library');
      if (!key) return;
      const r = await api('PUT', '/v1/me/photo', { key });
      setPhoto(r.photoUrl);
    } catch (e) { setErr(errMsg(e)); }
  };
  const save = async () => {
    setBusy(true); setErr('');
    try {
      await api('PUT', '/v1/me/profile', {
        firstName: f.first.trim(), middleName: f.middle.trim() || null, lastName: f.last.trim(), dateOfBirth: dob,
        gender: f.gender, genderDescription: f.gender === 'self_describe' ? f.genderText.trim() : null,
        country: f.country, email: f.email.trim().toLowerCase(), acceptTerms: true, acknowledgePrivacy: true, termsVersion: TERMS_VERSION,
      });
      await reload();
      router.replace('/ride');
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };

  return (
    <ScrollView style={{ flex: 1, backgroundColor: c.bg }} keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingTop: inset.top + space(4), paddingBottom: inset.bottom + space(8), paddingHorizontal: space(5), gap: space(4) }}>
      <Steps at={2} />
      <View style={{ gap: space(2), marginTop: space(2) }}>
        <Text accessibilityRole="header" style={{ color: c.ink, fontFamily: font.bold, fontSize: 28, lineHeight: 33, letterSpacing: -0.8 }}>Tell us about yourself</Text>
        <T v="sm" style={{ fontSize: 14.5, lineHeight: 20 }}>Let’s personalise your FUO experience and help keep our community safe.</T>
      </View>
      {me?.full_name || me?.email ? <Alert tone="ok" title="We filled in what we already have">Check it and correct anything that’s wrong.</Alert> : null}

      <Pressable accessibilityRole="button" accessibilityLabel={photo ? 'Change profile photo' : 'Add a profile photo (optional)'} onPress={addPhoto}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
        <View style={{ width: 64, height: 64, borderRadius: 32, backgroundColor: c.pan2, borderWidth: 1, borderColor: c.line, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
          {photo ? <Image source={{ uri: photo }} style={{ width: 64, height: 64 }} accessibilityIgnoresInvertColors />
            : <Text style={{ color: c.mut, fontSize: 26, fontFamily: font.regular }}>+</Text>}
        </View>
        <View style={{ flex: 1 }}>
          <Text style={{ fontFamily: font.semibold, fontSize: 15, color: c.ink }}>{photo ? 'Profile photo added' : 'Add a profile photo'}</Text>
          <T v="xs">Optional. Your driver sees it, so they know who to look for.</T>
        </View>
      </Pressable>

      <Input label="First name" value={f.first} onChangeText={(x) => set({ first: x })} autoComplete="given-name" textContentType="givenName" />
      <Input label="Middle name (optional)" value={f.middle} onChangeText={(x) => set({ middle: x })} autoComplete="name-middle" textContentType="middleName" />
      <Input label="Last name" value={f.last} onChangeText={(x) => set({ last: x })} autoComplete="family-name" textContentType="familyName" />

      <View style={{ gap: 6 }}>
        <T v="ey">Date of birth</T>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Select placeholder="Day" value={f.d} flex={0.8} options={Array.from({ length: days }, (_, i) => [String(i + 1), String(i + 1)])} onChange={(v) => set({ d: v })} />
          <Select placeholder="Month" value={f.m} flex={1.4} options={MONTHS.map((n, i) => [String(i + 1), n])} onChange={(v) => set({ m: v })} />
          <Select placeholder="Year" value={f.y} flex={1} options={years} onChange={(v) => set({ y: v })} />
        </View>
      </View>
      <Select label="Gender" placeholder="Choose" value={f.gender} options={GENDERS} onChange={(v) => set({ gender: v })} />
      {f.gender === 'self_describe' ? <Input label="How do you describe your gender?" value={f.genderText} onChangeText={(x) => set({ genderText: x })} maxLength={40} /> : null}
      <Pressable accessibilityRole="button" onPress={() => setWhy(!why)}>
        <Text style={{ fontFamily: font.semibold, fontSize: 13.5, color: c.ink, textDecorationLine: 'underline' }}>Why do we ask for your date of birth and gender?</Text>
      </Pressable>
      {why ? (
        <Alert title="Why we ask">
          {`Your date of birth confirms you are ${minAge} or older, the age for your own FUO account. Your gender lets us offer FUO Women, where eligible women riders are matched with verified women drivers. `
            + 'Drivers never see your date of birth or gender. We never use your photo or face to guess your gender or anything else about you.'}
        </Alert>
      ) : null}
      <Select label="Country of residence" placeholder="Choose" value={f.country} options={COUNTRIES.map((x) => [x[0], x[2]])} onChange={(v) => set({ country: v })} />

      <View style={{ gap: 6 }}>
        <T v="ey">Mobile number</T>
        <View style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: c.pan2, borderRadius: radius.md, paddingHorizontal: 16, paddingVertical: 13 }}>
          <Text style={{ flex: 1, fontFamily: font.regular, fontSize: 15.5, color: c.ink }}>{me?.phone ?? ''}</Text>
          <Text style={{ fontFamily: font.semibold, fontSize: 13, color: c.ok }}>✓ Verified</Text>
          <Text accessibilityRole="link" onPress={() => router.push('/change-phone')} style={{ marginLeft: 12, fontFamily: font.semibold, fontSize: 13, color: c.ink, textDecorationLine: 'underline' }}>Change</Text>
        </View>
      </View>
      <Input label="Email address" value={f.email} onChangeText={(x) => set({ email: x })} autoCapitalize="none" keyboardType="email-address" autoComplete="email" textContentType="emailAddress" />

      <View style={{ gap: space(2) }}>
        <Check on={f.terms} onPress={() => set({ terms: !f.terms })}>I accept FUO’s Terms of Service.</Check>
        <Check on={f.privacy} onPress={() => set({ privacy: !f.privacy })}>I have read FUO’s Privacy Policy and understand how my information is used.</Check>
      </View>
      <View style={{ flexDirection: 'row', gap: 10, alignItems: 'flex-start', padding: 12, borderRadius: radius.md, backgroundColor: c.pan }}>
        <Text style={{ fontSize: 14 }}>🔒</Text>
        <T v="xs" style={{ flex: 1 }}>Your details are encrypted and protected under South Africa’s POPI Act. You can download or delete them at any time.</T>
      </View>
      {err ? <Alert tone="sos" title={err} /> : null}
      <Button title="Continue" onPress={save} busy={busy} disabled={!ok} />
      {!ok && missing ? <T v="xs" style={{ textAlign: 'center' }}>{`Add ${missing} to continue.`}</T> : null}
      <Text style={{ textAlign: 'center', fontFamily: font.medium, fontSize: 13, color: c.mut, letterSpacing: 0.2 }}>Easy to join. Secure to ride.</Text>
    </ScrollView>
  );
}
