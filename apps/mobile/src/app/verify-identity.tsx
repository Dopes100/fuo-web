/**
 * Identity verification, once, before the first ride: intro → live selfie in an oval guide → ID document → result.
 * Opened from booking with ?from=book: "Continue to my ride" goes back to the same booking (destination, category and
 * options are kept; an expired price is refreshed and the rider confirms it).
 *
 * What is real and what is not (see docs/STATUS.md):
 *  - The server decides (POST /v1/me/verification/session, POST /v1/me/verification). A live selfie alone is never
 *    accepted: an ID number and a photo of the document are always needed, and the provider matches face to document.
 *  - In test mode (no provider keys) liveness and face match are SIMULATED and the screen says so.
 *  - The selfie is taken with the phone's front camera. With Smile ID connected, their capture SDK (with liveness and
 *    anti-spoofing) replaces this step.
 *  - FUO never uses the face to infer gender, ethnicity or anything else.
 */
import { useEffect, useState } from 'react';
import { Animated, Easing, Pressable, ScrollView, Text, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { api } from '../api';
import { useSession } from '../session';
import { T, Input, Button, Alert, Chip, Row, errMsg } from '../ui';
import { font, radius, space, useTheme } from '../theme';
import { pickAndUpload } from '../upload';

type Stage = 'intro' | 'scan' | 'id' | 'passed' | 'review' | 'failed' | 'assisted';
interface Session { sessionId: string; testMode: boolean; note: string | null }

/** Oval face guide with a moving scan line and corner marks. */
function FaceScan({ size = 1, active = true }: { size?: number; active?: boolean }) {
  const { c } = useTheme();
  const [line] = useState(() => new Animated.Value(0));
  const [pulse] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!active) return;
    const a = Animated.loop(Animated.sequence([
      Animated.timing(line, { toValue: 1, duration: 1600, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
      Animated.timing(line, { toValue: 0, duration: 1600, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
    ]));
    const b = Animated.loop(Animated.timing(pulse, { toValue: 1, duration: 1800, easing: Easing.out(Easing.quad), useNativeDriver: true }));
    a.start(); b.start();
    return () => { a.stop(); b.stop(); };
  }, [active, line, pulse]);
  const w = 168 * size, h = 214 * size;
  const corner = (s: object) => <View style={[{ position: 'absolute', width: 26 * size, height: 26 * size, borderColor: c.ok }, s]} />;
  return (
    <View style={{ width: w + 44 * size, height: h + 44 * size, alignItems: 'center', justifyContent: 'center' }} accessibilityLabel="Face scan guide" accessible>
      <Animated.View style={{ position: 'absolute', width: w + 24 * size, height: h + 24 * size, borderRadius: (w + 24 * size) / 2, borderWidth: 2, borderColor: c.ok,
        opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.5, 0] }), transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1.08] }) }] }} />
      <View style={{ width: w, height: h, borderRadius: w / 2, borderWidth: 2.5, borderColor: c.line, backgroundColor: c.pan2, overflow: 'hidden', alignItems: 'center' }}>
        {/* a simple head-and-shoulders outline, not a photo of a person */}
        <View style={{ marginTop: h * 0.2, width: w * 0.42, height: w * 0.5, borderRadius: w * 0.25, backgroundColor: c.line }} />
        <View style={{ marginTop: h * 0.05, width: w * 0.9, height: h * 0.4, borderTopLeftRadius: w * 0.45, borderTopRightRadius: w * 0.45, backgroundColor: c.line }} />
        <Animated.View style={{ position: 'absolute', left: 0, right: 0, height: 3, backgroundColor: c.ok, opacity: 0.85,
          transform: [{ translateY: line.interpolate({ inputRange: [0, 1], outputRange: [h * 0.08, h * 0.9] }) }] }} />
      </View>
      {corner({ top: 4, left: 14 * size, borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 10 })}
      {corner({ top: 4, right: 14 * size, borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 10 })}
      {corner({ bottom: 4, left: 14 * size, borderBottomWidth: 3, borderLeftWidth: 3, borderBottomLeftRadius: 10 })}
      {corner({ bottom: 4, right: 14 * size, borderBottomWidth: 3, borderRightWidth: 3, borderBottomRightRadius: 10 })}
    </View>
  );
}

function GreenCheck() {
  const { c } = useTheme();
  const [s] = useState(() => new Animated.Value(0));
  useEffect(() => { Animated.spring(s, { toValue: 1, friction: 5, tension: 70, useNativeDriver: true }).start(); }, [s]);
  return (
    <Animated.View style={{ width: 96, height: 96, borderRadius: 48, backgroundColor: c.ok, alignItems: 'center', justifyContent: 'center', transform: [{ scale: s }], opacity: s }}>
      <Text style={{ color: '#fff', fontSize: 46, fontFamily: font.bold, marginTop: -2 }}>✓</Text>
    </Animated.View>
  );
}

const Bullet = ({ title, body }: { title: string; body: string }) => {
  const { c } = useTheme();
  return (
    <View style={{ flexDirection: 'row', gap: 12, alignItems: 'flex-start' }}>
      <View style={{ width: 26, height: 26, borderRadius: 13, backgroundColor: c.ok + '22', alignItems: 'center', justifyContent: 'center', marginTop: 1 }}>
        <Text style={{ color: c.ok, fontSize: 14, fontFamily: font.bold }}>✓</Text>
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{ fontFamily: font.semibold, fontSize: 15, color: c.ink }}>{title}</Text>
        <T v="xs">{body}</T>
      </View>
    </View>
  );
};

export default function VerifyIdentity() {
  const { me, reload } = useSession();
  const { c } = useTheme();
  const inset = useSafeAreaInsets();
  const { from } = useLocalSearchParams<{ from?: string }>();
  const fromBook = from === 'book';
  const already = me?.accountState === 'identity_verified';
  const waiting = me?.accountState === 'pending_manual_review';
  const [stage, setStage] = useState<Stage>(already ? 'passed' : waiting ? 'review' : 'intro');
  const [sess, setSess] = useState<Session | null>(null);
  const [selfie, setSelfie] = useState<string | null>(null);
  const [idType, setIdType] = useState<'sa_id' | 'passport'>('sa_id');
  const [idNumber, setIdNumber] = useState('');
  const [pgender, setPgender] = useState<'female' | 'male' | null>(null);
  const [doc, setDoc] = useState<string | null>(null);
  const [ticket, setTicket] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');

  const leave = () => (router.canGoBack() ? router.back() : router.replace('/ride'));
  const later = async () => { await api('DELETE', '/v1/me/verification/session').catch(() => {}); await reload(); leave(); };
  const start = async () => {
    setBusy(true); setErr('');
    try { setSess(await api('POST', '/v1/me/verification/session')); setSelfie(null); setDoc(null); setStage('scan'); }
    catch (e) {
      const code = (e as any)?.code;
      if (code === 'profile_incomplete') router.replace('/about-you');
      else if (code === 'in_review') setStage('review');
      else setErr(errMsg(e));
    } finally { setBusy(false); }
  };
  const takeSelfie = async () => {
    setErr('');
    try { const k = await pickAndUpload('selfie', 'camera', true); if (k) { setSelfie(k); setStage('id'); } } catch (e) { setErr(errMsg(e)); }
  };
  const addDoc = async (src: 'camera' | 'library') => {
    setErr('');
    try { const k = await pickAndUpload('id_document', src); if (k) setDoc(k); } catch (e) { setErr(errMsg(e)); }
  };
  const submit = async () => {
    setBusy(true); setErr('');
    try {
      const r = await api('POST', '/v1/me/verification', { idType, idNumber: idNumber.replace(/\s/g, ''), documentKey: doc, selfieKey: selfie, sessionId: sess?.sessionId,
        gender: idType === 'passport' ? pgender ?? undefined : undefined });
      setMsg(r.message); await reload();
      setStage(r.status === 'passed' ? 'passed' : r.status === 'review' ? 'review' : 'failed');
    } catch (e) {
      if ((e as any)?.code === 'session_expired') { setSess(null); setStage('intro'); }
      setErr(errMsg(e));
    } finally { setBusy(false); }
  };
  const assisted = async (reason: string) => {
    setBusy(true); setErr('');
    try { const r = await api('POST', '/v1/me/verification/assisted', { reason }); setTicket(r.ticketRef); setMsg(r.message); }
    catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };

  const wrap = (children: React.ReactNode, center = false) => (
    <ScrollView style={{ flex: 1, backgroundColor: c.bg }} keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ flexGrow: 1, paddingTop: inset.top + space(4), paddingBottom: inset.bottom + space(8), paddingHorizontal: space(5), gap: space(4), ...(center ? { alignItems: 'stretch' } : {}) }}>
      {children}
      {err ? <Alert tone="sos" title={err} /> : null}
    </ScrollView>
  );
  const header = (n: number) => (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={() => (stage === 'intro' ? later() : setStage(stage === 'id' ? 'scan' : 'intro'))} hitSlop={12}>
        <Text style={{ fontSize: 22, color: c.ink }}>‹</Text>
      </Pressable>
      <View style={{ flex: 1, flexDirection: 'row', gap: 6 }}>{[1, 2, 3].map((i) => <View key={i} style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: i <= n ? c.ok : c.line }} />)}</View>
    </View>
  );
  const h1 = (t: string) => <Text accessibilityRole="header" style={{ color: c.ink, fontFamily: font.bold, fontSize: 27, lineHeight: 32, letterSpacing: -0.7, textAlign: 'center' }}>{t}</Text>;

  if (stage === 'intro') return wrap(
    <>
      {header(1)}
      <View style={{ alignItems: 'center', marginTop: space(2) }}><FaceScan size={0.82} /></View>
      {h1('Safer rides start with trust.')}
      <T v="sm" style={{ textAlign: 'center', fontSize: 15, lineHeight: 21 }}>We verify our riders and drivers to help create a safer experience for everyone.</T>
      <View style={{ gap: space(3), padding: space(4), borderRadius: radius.xl, backgroundColor: c.pan, borderWidth: 1, borderColor: c.line }}>
        <Bullet title="One-time identity verification" body="A live selfie and your ID. You do it once." />
        <Bullet title="Secure and private processing" body="Encrypted. Photos are deleted once the check is done. Drivers never see your ID." />
        <Bullet title="Quick and easy verification" body="Usually about a minute." />
      </View>
      {fromBook ? <Alert tone="info" title="Your ride is saved">Your destination and ride choice are kept. You come straight back to them.</Alert> : null}
      <View style={{ flex: 1 }} />
      <Button title="Verify my identity" onPress={start} busy={busy} />
      <Button title="Do this later" kind="ghost" onPress={later} />
      <Text accessibilityRole="link" onPress={() => setStage('assisted')} style={{ textAlign: 'center', fontFamily: font.regular, fontSize: 13.5, color: c.mut, textDecorationLine: 'underline' }}>Can’t use the camera? Get help verifying</Text>
    </>,
  );

  if (stage === 'scan') return wrap(
    <>
      {header(2)}
      {h1('Position your face in the frame')}
      <View style={{ alignItems: 'center' }}><FaceScan /></View>
      <View style={{ gap: 8 }}>
        {['Position your face inside the frame.', 'Make sure your face is clearly visible: no hat, mask or sunglasses.', 'Find a well-lit place.', 'Follow the on-screen instructions.'].map((x, i) => (
          <View key={i} style={{ flexDirection: 'row', gap: 10 }}><Text style={{ color: c.ok, fontFamily: font.bold }}>{i + 1}</Text><T v="sm" style={{ flex: 1 }}>{x}</T></View>
        ))}
      </View>
      {sess?.testMode ? <Alert tone="warn" title="Test mode">{'Liveness and face match are simulated until a verification provider is connected.'}</Alert> : null}
      <Button title="Open camera" onPress={takeSelfie} />
      <T v="xs" style={{ textAlign: 'center' }}>FUO will ask to use your camera. Your selfie is only compared with your ID photo, never used to guess anything about you.</T>
    </>,
  );

  if (stage === 'id') return wrap(
    <>
      {header(3)}
      {h1('Now your ID')}
      <T v="sm" style={{ textAlign: 'center' }}>A selfie alone is not proof of identity, so we match it with your South African ID or passport.</T>
      <Alert tone="ok" title="Selfie captured" />
      <Row><Chip label="South African ID" on={idType === 'sa_id'} onPress={() => setIdType('sa_id')} /><Chip label="Passport" on={idType === 'passport'} onPress={() => setIdType('passport')} /></Row>
      <Input label={idType === 'sa_id' ? 'ID number (13 digits)' : 'Passport number'} keyboardType={idType === 'sa_id' ? 'number-pad' : 'default'} autoCapitalize="characters"
        value={idNumber} onChangeText={setIdNumber} maxLength={idType === 'sa_id' ? 13 : 12} />
      {idType === 'passport' ? (
        <View style={{ gap: 6 }}>
          <T v="ey">Sex as printed on the passport</T>
          <Row><Chip label="F" on={pgender === 'female'} onPress={() => setPgender('female')} /><Chip label="M" on={pgender === 'male'} onPress={() => setPgender('male')} /></Row>
        </View>
      ) : null}
      <View style={{ gap: 8, padding: space(4), borderRadius: radius.xl, backgroundColor: c.pan, borderWidth: 1, borderColor: doc ? c.ok : c.line }}>
        <Text style={{ fontFamily: font.semibold, fontSize: 15, color: c.ink }}>{doc ? 'ID photo added ✓' : 'Photo of your ID'}</Text>
        <T v="xs">Lay it flat, all four corners in view, no glare.</T>
        <Row><Button style={{ flex: 1 }} kind="ghost" title="Take photo" onPress={() => addDoc('camera')} /><Button style={{ flex: 1 }} kind="ghost" title="Choose" onPress={() => addDoc('library')} /></Row>
      </View>
      <View style={{ flex: 1 }} />
      <Button title="Verify" onPress={submit} busy={busy} disabled={!doc || !selfie || idNumber.replace(/\s/g, '').length < 6 || (idType === 'passport' && !pgender)} />
      <T v="xs" style={{ textAlign: 'center' }}>🔒 Your ID number is encrypted. FUO staff only ever see the last 3 digits.</T>
    </>,
  );

  if (stage === 'passed') return wrap(
    <>
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: space(4), paddingTop: space(16) }}>
        <GreenCheck />
        {h1('You’re verified!')}
        <T v="sm" style={{ textAlign: 'center', fontSize: 15, lineHeight: 21 }}>Your identity has been successfully verified. You’re ready to ride with FUO.</T>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: c.ok + '1F' }}>
          <Text style={{ color: c.ok, fontFamily: font.bold }}>✓</Text><Text style={{ color: c.ok, fontFamily: font.semibold, fontSize: 13 }}>Identity Verified</Text>
        </View>
        {sess?.testMode ? <T v="xs" style={{ textAlign: 'center' }}>Test mode: the provider check was simulated.</T> : null}
      </View>
      <Button title={fromBook ? 'Continue to my ride' : 'Done'} onPress={leave} />
    </>,
  );

  if (stage === 'review') return wrap(
    <>
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: space(4), paddingTop: space(16) }}>
        <FaceScan size={0.6} active={false} />
        {h1('Thanks, we’re checking')}
        <T v="sm" style={{ textAlign: 'center' }}>{msg || 'A FUO agent is checking your documents, usually within an hour. We’ll let you know, and you can book as soon as you’re verified.'}</T>
      </View>
      <Button title="OK" onPress={leave} />
    </>,
  );

  if (stage === 'failed') return wrap(
    <>
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: space(4), paddingTop: space(16) }}>
        {h1('We couldn’t verify you')}
        <T v="sm" style={{ textAlign: 'center' }}>{msg || 'Check that your selfie is clear and your ID details are correct, then try again.'}</T>
      </View>
      <Button title="Try again" onPress={start} busy={busy} />
      <Button title="Get help verifying" kind="ghost" onPress={() => setStage('assisted')} />
    </>,
  );

  // assisted
  return wrap(
    <>
      {header(1)}
      {h1('Verify with a FUO agent')}
      <T v="sm" style={{ textAlign: 'center' }}>If the camera check doesn’t work for you, a FUO agent helps you verify another way.</T>
      {ticket ? (
        <>
          <Alert tone="ok" title={`Request ${ticket} received`}>{msg}</Alert>
          <Button title="Done" onPress={leave} />
        </>
      ) : (
        <View style={{ gap: space(2) }}>
          {([['no_camera', 'My camera doesn’t work'], ['document_problem', 'A problem with my ID document'], ['accessibility', 'I need help because of a disability'], ['scan_failed', 'The scan keeps failing'], ['other', 'Something else']] as const).map(([k, label]) => (
            <Button key={k} title={label} kind="ghost" onPress={() => assisted(k)} disabled={busy} />
          ))}
          <Button title="Back" kind="ghost" onPress={() => setStage('intro')} />
        </View>
      )}
    </>,
  );
}
