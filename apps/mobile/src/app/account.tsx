/** Account: wallet, cards, preferences, driver mode switch, sign out. */
import { ReferralCard } from '../promo';
import { useCallback, useEffect, useState } from 'react';
import { Image, Text, View } from 'react-native';
import { router } from 'expo-router';
import * as Crypto from 'expo-crypto';
import { api, refreshNow } from '../api';
import { useSession } from '../session';
import { font, useTheme } from '../theme';
import { Screen, T, Button, Card, Row, Chip, Alert, errMsg } from '../ui';
import { setAppearance, useAppearance } from '../appearance';
import { AppDownloadCard } from '../app-download';
import { NavBar } from '../nav';
import { R } from '../money';
import { CardList, HoldInfoSheet } from '../payments';
import { useRewards, RewardWalletPanel } from '../rewards';

export default function Account() {
  const { c } = useTheme();
  const { me, mode, setMode, signOut, reload } = useSession();
  const appearance = useAppearance();
  const [pay, setPay] = useState<any>(null);
  const [err, setErr] = useState('');
  const [info, setInfo] = useState(false);
  const [applying, setApplying] = useState(false);
  const rewards = useRewards();   // Founding Rider reward: its own section inside the FUO Wallet
  const isDriver = !!me?.roles.includes('driver');
  // Same account, no second sign-up: add the driver role, get tokens that carry it, then open the application.
  const applyToDrive = async () => {
    setApplying(true); setErr('');
    try { await api('POST', '/v1/me/drive'); await refreshNow(); await reload(); router.push('/driver-application'); }
    catch (e) { setErr(errMsg(e)); } finally { setApplying(false); }
  };
  const load = useCallback(() => api('GET', '/v1/me/payment-methods').then(setPay).catch((e) => setErr(errMsg(e))), []);
  useEffect(() => { load(); }, [load]);

  // TEST MODE ONLY. In production the card is collected by the payment gateway's own SDK / hosted form
  // (Peach or Paystack) and only the token it returns is sent here. See docs/STATUS.md.
  const addTestCard = () => api('POST', '/v1/me/payment-methods', { token: `tok_test_${Date.now().toString(36)}`, brand: 'Visa', last4: '4242', expMonth: 12, expYear: 2030 }).then(load).catch((e) => setErr(errMsg(e)));
  const topUp = () => api('POST', '/v1/me/wallet/top-up', { cents: 20000, idempotencyKey: Crypto.randomUUID() }).then(load).catch((e) => setErr(errMsg(e)));

  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <Screen>
        <T v="ey">Account</T>
        <T v="h1">{me?.full_name || 'Your account'}</T>
        <T v="sm">{me?.phone}</T>
        {me?.identity?.badge ? (
          <View accessibilityLabel="Identity Verified" style={{ flexDirection: 'row', alignSelf: 'flex-start', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 99, backgroundColor: c.ok + '1F' }}>
            <T v="sm" color={c.ok}>✓ Identity Verified</T>
          </View>
        ) : me?.accountState === 'pending_manual_review' ? <Alert tone="info" title="We’re checking your documents">A FUO agent usually replies within an hour.</Alert>
          : <Alert tone="warn" title={me?.accountState === 'reverification_required' ? 'Please verify your identity again' : 'Verify your identity'}>One quick check with a live selfie and your ID, needed before your first ride.</Alert>}
        {[
          ...(!me?.identity?.badge && me?.accountState !== 'pending_manual_review' ? [['/verify-identity', 'Verify your identity']] : []),
          ['/about-you', 'Personal details'], ['/change-phone', 'Change mobile number'],
          ...(me?.email && me.email_verified === false ? [['/confirm-email', 'Confirm your email']] : []),
          ...(me?.women && !me.women.eligible && me.women.reason !== 'market' ? [['/women-review', 'FUO Women: confidential review']] : []),
          ['/places', 'Saved places'], ['/favourites', 'Favourite drivers'], ['/splits', 'Split fares'], ['/help', 'Help and lost items'], ['/alerts', 'FUO alerts'],
          ...(me?.roles.includes('driver') ? [['/driver-setup', 'Vehicle, documents and payouts'], ['/network', 'FUO Network']] : []),
          ['/security-company', 'Security company (VIP Escort)'],
          ['/access', 'Translator and accessibility'],
          ['/privacy', 'Language and privacy'],
        ].map(([href, label]) => (
          <Card key={href} onPress={() => router.push(href as any)}><Row style={{ justifyContent: 'space-between' }}><T v="h3">{label}</T><T v="h3" color={c.mut}>›</T></Row></Card>
        ))}
        <Card>
          <Row style={{ gap: 12 }}>
            <Image source={require('../../assets/wheel.webp')} resizeMode="contain" style={{ width: 64, height: 66 }} accessibilityIgnoresInvertColors />
            <View style={{ flex: 1, gap: 4 }}>
              <T v="h3">Drive with FUO</T>
              <T v="sm">{isDriver ? 'Your driver application: documents, vehicle and payouts. Pick up where you stopped.' : 'Earn on your own schedule. Use this same account; you keep 80% of every fare and 100% of tips.'}</T>
            </View>
          </Row>
          <Button title={isDriver ? 'Open driver application' : 'Apply to drive'} kind="acc" busy={applying} onPress={isDriver ? () => router.push('/driver-application') : applyToDrive} />
        </Card>
        <Card>
          <T v="h3">Appearance</T>
          <T v="sm">Light, dark, or match your phone.</T>
          <Row>
            {([['light', 'Light'], ['dark', 'Dark'], ['system', 'Match phone']] as const).map(([v, label]) => (
              <Chip key={v} label={label} on={appearance === v} onPress={() => setAppearance(v)} />
            ))}
          </Row>
        </Card>
        <Card>
          <Row style={{ justifyContent: 'space-between' }}>
            <View><T v="h3">FUO Wallet</T>{rewards.data?.reward ? <T v="xs">Available balance</T> : null}</View>
            <T v="h2">{pay ? R(pay.walletCents) : '…'}</T>
          </Row>
          <Button title="Top up R200" kind="ghost" onPress={topUp} disabled={!pay?.methods?.length} />
          {pay && !pay.methods?.length ? <T v="xs">Add a card below to top up.</T> : null}
          <RewardWalletPanel data={rewards.data} />
        </Card>
        <ReferralCard />
        <T v="h3">Cards</T>
        {pay?.methods ? <CardList methods={pay.methods} onChange={load} /> : null}
        <View style={{ flexDirection: 'row', gap: 10, alignItems: 'flex-start', paddingTop: 4 }}>
          <Text style={{ color: c.mut, fontSize: 15, lineHeight: 19 }}>ⓘ</Text>
          <Text style={{ flex: 1, color: c.mut, fontSize: 13, lineHeight: 19, fontFamily: font.regular }}>
            {'When you book, your estimated fare may be temporarily reserved on this card. '}
            <Text onPress={() => setInfo(true)} accessibilityRole="link" style={{ color: c.ink, textDecorationLine: 'underline' }}>Learn more.</Text>
          </Text>
        </View>
        {/* Only when the server says it is in test mode: real riders never see a test card. */}
        {pay?.mode === 'sandbox' ? <Button title="Add a test card (test mode)" kind="ghost" onPress={addTestCard} /> : null}
        <T v="xs">FUO is cashless. Card numbers, CVV and PINs are entered only in the payment provider’s secure form and are never stored by FUO.</T>
        {info ? <HoldInfoSheet onClose={() => setInfo(false)} /> : null}
        {pay?.mode === 'sandbox' ? <T v="xs">Test mode: no real money is moved.</T> : null}
        {me?.roles.includes('driver') ? (
          <Button title={mode === 'driver' ? 'Switch to riding' : 'Switch to driving'} kind="acc" onPress={() => { const m = mode === 'driver' ? 'rider' : 'driver'; setMode(m); router.replace(m === 'driver' ? '/driver' : '/ride'); }} />
        ) : null}
        <Button title="Sign out" kind="ghost" onPress={() => signOut().then(() => router.replace('/sign-in'))} />
        <AppDownloadCard />
        {err ? <Alert tone="sos" title={err} /> : null}
      </Screen>
      <NavBar />
    </View>
  );
}
