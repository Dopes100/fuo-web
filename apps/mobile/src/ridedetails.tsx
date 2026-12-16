/**
 * While FUO looks for a driver: a short route card that opens "Ride details" (the trip, the ride, the fare and how it
 * is paid, Cancel ride, Close), and a brown refer-a-friend strip (Give R50, get R50).
 */
import { useEffect, useState } from 'react';
import { Image, Modal, Pressable, Share, Text, View } from 'react-native';
import { api, Trip } from './api';
import { font, homeImages, radius, useTheme } from './theme';
import { Button, T } from './ui';
import { R } from './money';

const BROWN = '#7A5C3E';
const middle = (t: Trip) => (Array.isArray(t.stops) ? t.stops.slice(1, -1).map((s) => s.address) : []);

function Dot({ square, small }: { square?: boolean; small?: boolean }) {
  const { c } = useTheme();
  const n = small ? 8 : 10;
  return <View style={{ width: n, height: n, borderRadius: square ? 2 : n / 2, backgroundColor: small ? c.mut : c.ink }} />;
}

/** The pickup and drop-off on one card. Tap for the full ride details. */
export function RouteSummary({ t, onOpen }: { t: Trip; onOpen: () => void }) {
  const { c } = useTheme();
  return (
    <Pressable onPress={onOpen} accessibilityRole="button" accessibilityLabel={`Ride details: ${t.pickup.address} to ${t.dropoff.address ?? ''}`}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderRadius: radius.md, backgroundColor: c.pan2, opacity: pressed ? 0.85 : 1 })}>
      <View style={{ alignItems: 'center', gap: 2 }}><Dot /><View style={{ width: 1.5, height: 14, backgroundColor: c.line }} /><Dot square /></View>
      <View style={{ flex: 1, gap: 8 }}>
        <Text numberOfLines={1} style={{ color: c.ink, fontFamily: font.medium, fontSize: 14 }}>{t.pickup.address}</Text>
        <Text numberOfLines={1} style={{ color: c.ink, fontFamily: font.medium, fontSize: 14 }}>{t.dropoff.address ?? ''}</Text>
      </View>
      <Text style={{ color: c.mut, fontSize: 13 }}>Details ›</Text>
    </Pressable>
  );
}

/** Refer a friend, in FUO brown. Shares the rider's own code. */
export function ReferralStrip() {
  const [r, setR] = useState<{ code: string; shareText: string; rewardCents?: number } | null>(null);
  useEffect(() => { api<any>('GET', '/v1/me/referral').then(setR).catch(() => {}); }, []);
  if (!r) return null;
  return (
    <Pressable onPress={() => Share.share({ message: r.shareText }).catch(() => {})} accessibilityRole="button" accessibilityLabel="Give R50, get R50. Invite a friend"
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, paddingLeft: 14, paddingRight: 12, borderRadius: radius.md, backgroundColor: BROWN, opacity: pressed ? 0.9 : 1 })}>
      <View style={{ width: 32, height: 32, borderRadius: 9, backgroundColor: '#ffffff26', alignItems: 'center', justifyContent: 'center' }}><Text style={{ fontSize: 16 }}>🎁</Text></View>
      <View style={{ flex: 1 }}>
        <Text style={{ color: '#fff', fontFamily: font.bold, fontSize: 14 }}>Give R50, get R50</Text>
        <Text style={{ color: '#ffffffd9', fontSize: 12.5, lineHeight: 17, marginTop: 1 }}>Invite a friend: they get R50 off their first trip, you get R50.</Text>
      </View>
      <Text style={{ color: '#ffffffcc', fontSize: 20 }}>›</Text>
    </Pressable>
  );
}

/** Trip pass: FUO's own trip card (from/to, ride, fare, paid with), Route lock and the trip PIN, Cancel ride and Done.
 *  Cancel ride hands over to the normal cancel step (reasons and any fee). The PIN itself only comes once a driver accepts. */
export function RideDetailsSheet({ t, rideName, onClose, onCancel }: { t: Trip; rideName: string; onClose: () => void; onCancel: () => void }) {
  const { c } = useTheme();
  const label = (x: string) => <Text style={{ color: c.mut, fontSize: 11.5, letterSpacing: 0.4 }}>{x}</Text>;
  const place = (lb: string, name: string) => (
    <View key={lb + name}>{label(lb)}<Text numberOfLines={1} style={{ color: c.ink, fontFamily: font.semibold, fontSize: 15.5, marginTop: 1 }}>{name}</Text></View>
  );
  const cell = (lb: string, v: React.ReactNode, sub: string, flex = 1) => (
    <View style={{ flex, minWidth: 0 }}>{label(lb)}<View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 1 }}>{v}</View>
      {sub ? <Text style={{ color: c.mut, fontSize: 12 }}>{sub}</Text> : null}</View>
  );
  const big = (x: string) => <Text numberOfLines={1} style={{ color: c.ink, fontFamily: font.semibold, fontSize: 14.5, flexShrink: 1 }}>{x}</Text>;
  const pay = t.paidWith ?? 'Card';
  const visa = /^visa/i.test(pay);
  const l4 = /(\d{4})$/.exec(pay)?.[1];
  const rl = t.routeLock;
  const tile = (icon: React.ReactNode, title: string, sub: string) => (
    <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: 14, borderWidth: 1, borderColor: c.line }}>
      {icon}
      <View style={{ flex: 1 }}><Text style={{ color: c.ink, fontFamily: font.semibold, fontSize: 13.5 }}>{title}</Text><Text style={{ color: c.mut, fontSize: 12 }}>{sub}</Text></View>
    </View>
  );
  const notch = (side: 'left' | 'right') => <View style={{ position: 'absolute', top: -10, [side]: -25, width: 20, height: 20, borderRadius: 10, backgroundColor: c.pan }} />;
  return (
    <Modal transparent visible animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <Pressable onPress={onClose} accessibilityLabel="Close" style={{ flex: 1, backgroundColor: '#0008' }} />
      <View accessibilityViewIsModal style={{ backgroundColor: c.pan, borderTopLeftRadius: 26, borderTopRightRadius: 26, paddingHorizontal: 20, paddingTop: 12, paddingBottom: 30 }}>
        <View style={{ alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: c.line, marginBottom: 14 }} />
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <T v="h3">Your trip pass</T>
          <Text style={{ color: c.mut, fontFamily: font.semibold, fontSize: 11.5, letterSpacing: 0.7, backgroundColor: c.pan2, paddingHorizontal: 9, paddingVertical: 4, borderRadius: 99, overflow: 'hidden' }}>{t.ref}</Text>
        </View>
        <View style={{ backgroundColor: c.pan2, borderRadius: 18, overflow: 'hidden' }}>
          <View style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 12, gap: 10 }}>
            {place('From', t.pickup.address)}
            {middle(t).map((a, i) => place(`Stop ${i + 1}`, a))}
            {place('To', t.dropoff.address ?? '')}
          </View>
          <View style={{ marginHorizontal: 14, borderTopWidth: 1.5, borderStyle: 'dashed', borderColor: c.line }}>{notch('left')}{notch('right')}</View>
          <View style={{ flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 14 }}>
            {cell('Ride', big(rideName), 'Now', 1.15)}
            {cell('Fare', big(R(t.fareCents)), 'estimate', 0.85)}
            {cell('Paid with', <>{visa ? <Image source={homeImages.visa} accessibilityLabel="Visa" style={{ width: 28, height: 12, borderRadius: 2 }} /> : null}{big(visa && l4 ? l4 : pay)}</>, '')}
          </View>
        </View>
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
          {rl ? tile(<View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: c.route }} />, 'Route lock on', rl.durationS && rl.distanceM ? `${Math.max(1, Math.round(rl.durationS / 60))} min · ${(rl.distanceM / 1000).toFixed(1)} km` : 'Your route is saved') : null}
          {t.parcel ? null : tile(<Text style={{ color: c.mut, fontFamily: font.bold, fontSize: 13, letterSpacing: 1 }}>••••</Text>, 'Trip PIN', 'Yours once a driver accepts')}
        </View>
        <T v="xs" style={{ marginTop: 12 }}>You can change the drop-off or add a stop once a driver is on the way.</T>
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 14 }}>
          <Pressable onPress={onCancel} accessibilityRole="button" style={({ pressed }) => ({ flex: 1, borderRadius: radius.pill, paddingVertical: 15, justifyContent: 'center', alignItems: 'center', backgroundColor: c.pan2, opacity: pressed ? 0.85 : 1 })}>
            <Text style={{ color: c.sos, fontFamily: font.semibold, fontSize: 15 }}>Cancel ride</Text>
          </Pressable>
          <Button title="Done" onPress={onClose} style={{ flex: 1 }} />
        </View>
      </View>
    </Modal>
  );
}
