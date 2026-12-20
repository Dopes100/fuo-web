/**
 * FUO Founding Riders Rewards in the app. Everything here comes from the server (GET /v1/me/rewards): the app never
 * works out a balance, a ride count or an unlock, and a rider cannot change their reward (the server only lets the
 * app read it and dismiss its popups).
 *  - useRewards:        the rider's reward, loaded when the screen opens and again whenever the server says it changed
 *  - RewardPopup:       "Welcome to FUO!" after verification and "Congratulations!" at the unlock, each shown once
 *  - RewardPill:        the compact progress line on the home screen
 *  - RewardWalletPanel: the rewards section inside the FUO Wallet (Account)
 *  - RewardCreditRow:   "Use my reward credit" on the booking screen
 */
import { useCallback, useEffect, useState } from 'react';
import { Modal, Platform, Pressable, Switch, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { api } from './api';
import { subscribe } from './realtime';
import { font, radius, space, useTheme } from './theme';
import { T, Button, Logo, Row } from './ui';
import { R } from './money';

export type RewardStatus = 'locked' | 'available' | 'used' | 'expired' | 'forfeited';
export interface Reward {
  id: string;
  campaign: { key: string; name: string; rewardCents: number; minFareCents: number; validDays: number; qualifyDays: number };
  foundingRider: boolean; status: RewardStatus; statusLabel: string; onHold: boolean;
  /** What the wallet shows: the locked amount, what is left to use, or the full reward once it is finished. */
  amountCents: number;
  allocationCents: number; lockedCents: number; availableCents: number; reservedCents: number; redeemedCents: number; expiredCents: number;
  /** What the rider can spend on a ride right now (0 while locked, paused or expired). */
  spendableCents: number;
  qualifyingTrips: number; requiredTrips: number; remainingTrips: number;
  /** "12/25 rides completed." and "Complete 13 more rides to unlock your R150 reward." (written by the server). */
  progressText: string; nextText: string;
  enrolledAt: string; qualifyBy: string | null; unlockedAt: string | null; expiresAt: string | null;
  history: { kind: string; label: string; cents: number; tripRef: string | null; at: string }[];
  trips: { tripRef: string; counted: boolean; status: string; reason: string | null; paidCents: number; at: string }[];
}
export type RewardPopupData =
  | { kind: 'welcome'; title: string; lines: string[]; buttons: string[] }
  | { kind: 'unlocked'; title: string; body: string };
export interface Rewards { reward: Reward | null; popup: RewardPopupData | null; terms: string[]; walletCents: number }

/** Reward amounts with cents, as FUO wrote them: "R150.00 — Locked Reward". */
export const R2 = (cents: number) => `R${(cents / 100).toFixed(2)}`;
export const longDate = (d: string | null | undefined) => (d ? new Date(d).toLocaleDateString('en-ZA', { day: 'numeric', month: 'long', year: 'numeric' }) : '');

/** The rider's reward. `enabled` false: nothing is loaded (for screens that only need it at one stage). */
export function useRewards(enabled = true) {
  const [data, setData] = useState<Rewards | null>(null);
  // A failed load keeps the last copy: the reward is never shown from anything but the server's answer.
  const load = useCallback(() => api<Rewards>('GET', '/v1/me/rewards').then(setData).catch(() => {}), []);
  useFocusEffect(useCallback(() => { if (enabled) load(); }, [enabled, load]));
  // The server sends 'reward' when a ride counts, the reward unlocks, credit is used or returned, or FUO changes it.
  useEffect(() => (enabled ? subscribe((ev) => { if (ev?.type === 'reward' || ev?.type === 'reconnected') load(); }) : undefined), [enabled, load]);
  return { data, load };
}

/** The reward as a round badge: the amount, locked (olive) or unlocked (green). */
function RewardBadge({ cents, unlocked }: { cents: number; unlocked: boolean }) {
  const { c } = useTheme();
  const col = unlocked ? c.ok : c.acc;
  return (
    <View accessible={false} style={{ width: 96, height: 96, borderRadius: 48, borderWidth: 2, borderColor: col, backgroundColor: col + '14', alignItems: 'center', justifyContent: 'center', marginVertical: space(1) }}>
      <Text style={{ color: col, fontFamily: font.black, fontSize: 25, letterSpacing: -0.5 }}>{R(cents)}</Text>
      <Text style={{ color: col, fontFamily: font.medium, fontSize: 9.5, letterSpacing: 1.3, marginTop: 1 }}>{unlocked ? 'UNLOCKED' : 'LOCKED'}</Text>
    </View>
  );
}

/**
 * The welcome popup (after verification) and the unlock popup (straight after the qualifying ride), with FUO's exact
 * wording from the server. Each is shown once: closing it tells the server, so it does not come back on any phone.
 */
export function RewardPopup({ data, kinds = ['welcome', 'unlocked'], onClosed, onContinue }: {
  data: Rewards | null; kinds?: RewardPopupData['kind'][]; onClosed?: () => void; onContinue?: () => void;
}) {
  const { c } = useTheme();
  const [closed, setClosed] = useState<string[]>([]);
  const p = data?.popup;
  if (!p || !kinds.includes(p.kind) || closed.includes(p.kind)) return null;
  const close = async (next?: () => void) => {
    setClosed((x) => [...x, p.kind]);
    // Wait for the server first, so the next screen does not get the same popup again.
    await api('POST', '/v1/me/rewards/seen', { popup: p.kind }).catch(() => {});
    onClosed?.();
    next?.();
  };
  const [view, cont] = p.kind === 'welcome' ? [p.buttons[0] ?? 'View My Reward', p.buttons[1] ?? 'Continue to FUO'] : ['View My Reward', 'Continue to FUO'];
  return (
    <Modal transparent visible animationType="fade" onRequestClose={() => { void close(); }} statusBarTranslucent>
      <View style={{ flex: 1, backgroundColor: '#000A', alignItems: 'center', justifyContent: 'center', padding: space(6) }}>
        <View accessibilityViewIsModal style={{ width: '100%', maxWidth: 400, backgroundColor: c.pan, borderRadius: 26, paddingHorizontal: space(6), paddingTop: space(6), paddingBottom: space(5), gap: space(3), alignItems: 'center' }}>
          <Logo height={22} />
          <RewardBadge cents={data?.reward?.allocationCents ?? 0} unlocked={p.kind === 'unlocked'} />
          <T v="h2" style={{ textAlign: 'center' }}>{p.title}</T>
          {p.kind === 'welcome'
            ? p.lines.map((l, i) => <T key={i} v="body" color={i ? c.mut : c.ink} style={{ textAlign: 'center' }}>{l}</T>)
            : <T v="body" color={c.mut} style={{ textAlign: 'center' }}>{p.body}</T>}
          <View style={{ alignSelf: 'stretch', gap: space(2), marginTop: space(2) }}>
            <Button title={view} onPress={() => { void close(() => router.push('/rewards')); }} />
            <Button title={cont} kind="ghost" onPress={() => { void close(onContinue); }} />
          </View>
        </View>
      </View>
    </Modal>
  );
}

/** Ride progress as a bar: olive while locked, green once unlocked. */
export function RewardProgress({ value, max, done, height = 8 }: { value: number; max: number; done?: boolean; height?: number }) {
  const { c } = useTheme();
  const pct = Math.max(0, Math.min(1, value / Math.max(1, max)));
  return (
    <View accessible accessibilityRole="progressbar" accessibilityLabel={`${value} of ${max} rides completed`} accessibilityValue={{ min: 0, max, now: value }}
      style={{ height, borderRadius: height / 2, backgroundColor: c.line, overflow: 'hidden' }}>
      <View style={{ width: `${pct * 100}%`, height, borderRadius: height / 2, backgroundColor: done ? c.ok : c.acc }} />
    </View>
  );
}

/** "FOUNDING RIDER" as a small olive tag. */
export function FoundingTag() {
  const { c } = useTheme();
  return (
    <View style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.pill, backgroundColor: c.acc + '1F' }}>
      <Text style={{ color: c.acc, fontSize: 10 }}>✦</Text>
      <Text style={{ color: c.acc, fontFamily: font.medium, fontSize: 10.5, letterSpacing: 1.1 }}>FOUNDING RIDER</Text>
    </View>
  );
}

/** Home screen (on the photo, like the safety line): compact progress, or the credit ready to use. Opens the reward. */
export function RewardPill({ data }: { data: Rewards | null }) {
  const r = data?.reward;
  if (!r || (r.status !== 'locked' && r.status !== 'available')) return null;
  const locked = r.status === 'locked';
  const label = locked ? `${R(r.lockedCents)} reward · ${r.qualifyingTrips}/${r.requiredTrips} rides`
    : r.onHold ? 'Founding Rider reward paused' : `${R(r.spendableCents)} reward credit to use`;
  const said = locked ? `Founding Rider reward, ${R(r.lockedCents)} locked. ${r.qualifyingTrips} of ${r.requiredTrips} rides completed. Open your reward`
    : `${label}. Open your reward`;
  return (
    <Pressable onPress={() => router.push('/rewards')} accessibilityRole="button" accessibilityLabel={said}
      style={({ pressed }) => ({ alignSelf: 'flex-start', marginTop: 8, flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6, paddingLeft: 12, paddingRight: 10,
        borderRadius: radius.pill, backgroundColor: '#ffffff26', opacity: pressed ? 0.85 : 1 })}>
      <Text style={{ color: '#fff', fontFamily: font.regular, fontSize: 12.5 }}>{`✦  ${label}`}</Text>
      {locked ? (
        <View style={{ width: 46, height: 4, borderRadius: 2, backgroundColor: '#ffffff40', overflow: 'hidden' }}>
          <View style={{ width: `${Math.min(1, r.qualifyingTrips / Math.max(1, r.requiredTrips)) * 100}%`, height: 4, borderRadius: 2, backgroundColor: '#fff' }} />
        </View>
      ) : null}
      <Text style={{ color: '#fff', fontFamily: font.medium, fontSize: 14 }}>›</Text>
    </Pressable>
  );
}

/** One line of the reward's dates: "Unlock by …" while locked, "Expires …" once it can be used. */
export function rewardDateLine(r: Reward) {
  if (r.status === 'locked' && r.qualifyBy) return `Unlock it by ${longDate(r.qualifyBy)}.`;
  if (r.status === 'available' && r.expiresAt) return `Reward expires on ${longDate(r.expiresAt)}.`;
  return '';
}

/** The rewards section inside the FUO Wallet card: status, the locked or available credit, progress and the next step. */
export function RewardWalletPanel({ data }: { data: Rewards | null }) {
  const { c } = useTheme();
  const r = data?.reward;
  if (!r) return null;
  const live = r.status === 'locked' || r.status === 'available';
  const tone = r.status === 'available' && !r.onHold ? c.ok : live ? c.acc : c.mut;
  const date = rewardDateLine(r);
  return (
    <View style={{ gap: space(2), paddingTop: space(3), marginTop: space(1), borderTopWidth: 1, borderTopColor: c.line }}>
      <Row style={{ justifyContent: 'space-between' }}>
        {r.foundingRider ? <FoundingTag /> : <T v="ey">{r.campaign.name}</T>}
        <T v="sm" color={tone}>{r.onHold && r.status === 'available' ? 'Paused' : r.statusLabel}</T>
      </Row>
      <T v="h2">{`${R2(r.amountCents)} — ${r.statusLabel}`}</T>
      {live ? <RewardProgress value={r.qualifyingTrips} max={r.requiredTrips} done={r.status === 'available'} /> : null}
      <T v="sm" color={c.ink}>{r.progressText}</T>
      <T v="sm">{r.nextText}</T>
      {/* Available and not paused: the next line already gives the date. */}
      {date && !(r.status === 'available' && !r.onHold) ? <T v="xs">{date}</T> : null}
      <Pressable onPress={() => router.push('/rewards')} accessibilityRole="link" style={{ paddingTop: 2 }}>
        <T v="sm" color={c.ink} style={{ textDecorationLine: 'underline' }}>Details, history and terms</T>
      </Pressable>
    </View>
  );
}

/**
 * Booking: use unlocked reward credit for this ride. The server sets the credit aside when the ride is booked and the
 * card or FUO Wallet covers only the rest; the driver is paid their normal earnings either way (FUO pays the credit).
 */
export function RewardCreditRow({ creditCents, priceCents, on, onChange, rest }: {
  creditCents: number; priceCents: number; on: boolean; onChange: (on: boolean) => void; rest: string;
}) {
  const { c } = useTheme();
  const use = Math.min(creditCents, Math.max(0, priceCents));
  const sub = !on ? `${R2(creditCents)} available`
    : priceCents - use > 0 ? `${R2(use)} from your reward, ${R2(priceCents - use)} ${rest}`
    : `Your reward covers this ride. ${R2(creditCents - use)} left after it.`;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 14 }}>Use my reward credit</Text>
        <Text style={{ color: c.mut, fontFamily: font.regular, fontSize: 12.5 }}>{sub}</Text>
      </View>
      {/* White knob on every platform (the browser's default "on" knob is teal, which is not a FUO colour). */}
      <Switch value={on} onValueChange={onChange} trackColor={{ true: c.acc, false: c.line }} thumbColor={Platform.OS === 'android' ? '#FFFFFF' : undefined}
        {...(Platform.OS === 'web' ? ({ activeThumbColor: '#FFFFFF' } as object) : {})} accessibilityLabel="Use my reward credit" />
    </View>
  );
}
