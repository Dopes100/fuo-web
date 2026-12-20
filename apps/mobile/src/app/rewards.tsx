/**
 * FUO Wallet → Founding Rider reward, in full: status, the locked or available credit, ride progress, balances, dates,
 * which rides counted (and why not), the credit's history and the terms. Read-only: every figure comes from the server
 * and changes there alone (after each paid ride, at the unlock, when credit is used or returned).
 */
import { View } from 'react-native';
import { router } from 'expo-router';
import { useSession } from '../session';
import { useTheme } from '../theme';
import { Screen, T, Button, Card, Row } from '../ui';
import { useRewards, RewardProgress, FoundingTag, R2, longDate, rewardDateLine } from '../rewards';

const OUT = ['redeem', 'expire', 'forfeit'];   // credit that left the reward (shown with a minus)
const shortDate = (d: string) => new Date(d).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' });

export default function RewardsScreen() {
  const { c } = useTheme();
  const { me } = useSession();
  const { data } = useRewards();
  const r = data?.reward;
  const line = (label: string, value: string, strong = false) => (
    <Row key={label} style={{ justifyContent: 'space-between' }}>
      <T v="sm" color={strong ? c.ink : undefined}>{label}</T>
      <T v={strong ? 'h3' : 'sm'} color={c.ink}>{value}</T>
    </Row>
  );
  const done = () => (router.canGoBack() ? router.back() : router.replace('/account'));

  return (
    <Screen>
      <T v="ey">FUO Wallet</T>
      <T v="h1">{r?.campaign.name ?? 'FUO Founding Riders Rewards'}</T>
      {!data ? <T v="sm">Loading…</T> : !r ? (
        <Card>
          {data.terms.length && me?.accountState !== 'identity_verified' ? (
            <>
              <T v="h3">Verify your identity to join</T>
              <T v="sm">Founding Rider rewards are for riders who have verified their identity in the FUO app.</T>
              <Button title="Verify my identity" onPress={() => router.push('/verify-identity')} />
            </>
          ) : (
            <>
              <T v="h3">No reward on this account</T>
              <T v="sm">{data.terms.length ? 'This account is not part of FUO Founding Riders Rewards.' : 'There are no rewards running right now.'}</T>
            </>
          )}
        </Card>
      ) : (
        <>
          <Card>
            <Row style={{ justifyContent: 'space-between' }}>
              {r.foundingRider ? <FoundingTag /> : <T v="ey">{r.campaign.name}</T>}
              <T v="sm" color={r.status === 'available' && !r.onHold ? c.ok : r.status === 'locked' ? c.acc : c.mut}>
                {r.onHold && r.status === 'available' ? 'Paused' : r.statusLabel}
              </T>
            </Row>
            <T v="h2" style={{ fontSize: 24, marginTop: 2 }}>{`${R2(r.amountCents)} — ${r.statusLabel}`}</T>
            {r.status === 'locked' || r.status === 'available' ? <RewardProgress value={r.qualifyingTrips} max={r.requiredTrips} done={r.status === 'available'} height={10} /> : null}
            <T v="body">{r.progressText}</T>
            <T v="sm">{r.nextText}</T>
            {rewardDateLine(r) && !(r.status === 'available' && !r.onHold) ? <T v="xs">{rewardDateLine(r)}</T> : null}
          </Card>

          <Card>
            <T v="h3">Balances</T>
            {line('Available wallet balance', R2(data.walletCents), true)}
            {line('Locked reward', R2(r.lockedCents))}
            {line(r.onHold && r.availableCents ? 'Available reward (paused)' : 'Available reward', R2(r.availableCents))}
            {r.reservedCents ? line('Set aside for a ride', R2(r.reservedCents)) : null}
            {line('Used on rides', R2(r.redeemedCents))}
            {r.expiredCents ? line('Expired', R2(r.expiredCents)) : null}
            <T v="xs">Promotional credit cannot be withdrawn, transferred or exchanged for cash.</T>
          </Card>

          <Card>
            <T v="h3">Dates</T>
            {line('Joined', longDate(r.enrolledAt))}
            {!r.unlockedAt && r.qualifyBy ? line('Unlock by', longDate(r.qualifyBy)) : null}
            {r.unlockedAt ? line('Unlocked', longDate(r.unlockedAt)) : null}
            {r.expiresAt ? line(r.status === 'expired' ? 'Expired' : 'Reward expires', longDate(r.expiresAt)) : null}
          </Card>

          <Card>
            <T v="h3">Your rides</T>
            {r.trips.length ? r.trips.map((x) => (
              <View key={x.tripRef + x.at} style={{ gap: 1, paddingTop: 4 }}>
                <Row style={{ justifyContent: 'space-between' }}>
                  <T v="sm" color={c.ink}>{`${x.tripRef} · ${shortDate(x.at)}`}</T>
                  <T v="sm" color={x.counted ? c.ok : c.mut}>{x.counted ? '✓ Counted' : 'Not counted'}</T>
                </Row>
                {!x.counted && x.reason ? <T v="xs">{x.reason}</T> : null}
              </View>
            )) : <T v="sm">Your completed, paid rides show here. Each one is checked as soon as it is paid.</T>}
          </Card>

          <Card>
            <T v="h3">History</T>
            {r.history.map((x, i) => (
              <Row key={i} style={{ justifyContent: 'space-between', alignItems: 'flex-start', paddingTop: 4 }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <T v="sm" color={c.ink}>{x.label}</T>
                  <T v="xs">{[x.tripRef, shortDate(x.at)].filter(Boolean).join(' · ')}</T>
                </View>
                <T v="sm" color={c.ink}>{OUT.includes(x.kind) ? `−${R2(x.cents)}` : R2(x.cents)}</T>
              </Row>
            ))}
          </Card>
        </>
      )}

      {data?.terms.length ? (
        <Card>
          <T v="h3">Terms and conditions</T>
          {data.terms.map((t, i) => (
            <Row key={i} style={{ alignItems: 'flex-start', gap: 8 }}>
              <T v="sm" style={{ width: 16 }}>{`${i + 1}.`}</T>
              <T v="sm" style={{ flex: 1 }}>{t}</T>
            </Row>
          ))}
        </Card>
      ) : null}
      <Button title="Done" kind="ghost" onPress={done} />
    </Screen>
  );
}
