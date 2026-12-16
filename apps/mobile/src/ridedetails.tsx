/**
 * While FUO looks for a driver: a short route card that opens "Ride details" (the trip, the ride, the fare and how it
 * is paid, Cancel ride, Close), and a brown refer-a-friend strip (Give R50, get R50).
 */
import { useEffect, useState } from 'react';
import { Image, Modal, Pressable, Share, Text, View } from 'react-native';
import { api, Trip } from './api';
import { font, homeImages, listCarImages, radius, useTheme } from './theme';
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

/** Ride details: route, ride, fare and payment. Cancel ride hands over to the normal cancel step (reasons and any fee). */
export function RideDetailsSheet({ t, rideName, onClose, onCancel }: { t: Trip; rideName: string; onClose: () => void; onCancel: () => void }) {
  const { c } = useTheme();
  const stop = (kind: 'o' | 'm' | 's', name: string, sub: string, last = false) => (
    <View key={sub + name} style={{ flexDirection: 'row', gap: 14 }}>
      <View style={{ alignItems: 'center', width: 12, paddingTop: 5 }}>
        <Dot square={kind === 's'} small={kind === 'm'} />
        {!last ? <View style={{ flex: 1, width: 1.5, backgroundColor: c.line, marginTop: 3 }} /> : null}
      </View>
      <View style={{ flex: 1, paddingBottom: last ? 4 : 14 }}>
        <Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 15 }}>{name}</Text>
        <Text style={{ color: c.mut, fontSize: 12.5, marginTop: 1 }}>{sub}</Text>
      </View>
    </View>
  );
  const row = (icon: React.ReactNode, title: string, sub: string) => (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: c.line }}>
      <View style={{ width: 38, alignItems: 'center' }}>{icon}</View>
      <View style={{ flex: 1 }}>
        <Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 15 }}>{title}</Text>
        <Text style={{ color: c.mut, fontSize: 12.5, marginTop: 2 }}>{sub}</Text>
      </View>
    </View>
  );
  const pay = t.paidWith ?? 'Card';
  const visa = /^visa/i.test(pay);
  return (
    <Modal transparent visible animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <Pressable onPress={onClose} accessibilityLabel="Close" style={{ flex: 1, backgroundColor: '#0008' }} />
      <View accessibilityViewIsModal style={{ backgroundColor: c.pan, borderTopLeftRadius: 26, borderTopRightRadius: 26, paddingHorizontal: 20, paddingTop: 12, paddingBottom: 30 }}>
        <View style={{ alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: c.line, marginBottom: 12 }} />
        <T v="h3" style={{ textAlign: 'center', marginBottom: 12 }}>Ride details</T>
        <View style={{ borderTopWidth: 1, borderBottomWidth: 1, borderColor: c.line, paddingVertical: 12 }}>
          {stop('o', t.pickup.address, 'Pickup')}
          {middle(t).map((a, i) => stop('m', a, `Stop ${i + 1}`))}
          {stop('s', t.dropoff.address ?? '', 'Drop-off', true)}
        </View>
        {row(listCarImages[t.rideClass] ? <Image source={listCarImages[t.rideClass]} style={{ width: 46, height: 28 }} resizeMode="contain" /> : <Text style={{ color: c.mut, fontSize: 12 }}>Ride</Text>, rideName, t.status === 'requested' || t.status === 'offered' ? 'Now' : '')}
        {row(visa ? <Image source={homeImages.visa} style={{ width: 37, height: 16, borderRadius: 3 }} /> : <View style={{ borderRadius: 3, paddingHorizontal: 5, height: 16, justifyContent: 'center', backgroundColor: c.pan2 }}><Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 10 }}>{pay.split(' ')[0]}</Text></View>, R(t.fareCents), `${pay} · estimated fare`)}
        <T v="xs" style={{ marginTop: 10 }}>You can change the drop-off or add a stop once a driver is on the way.</T>
        <Pressable onPress={onCancel} accessibilityRole="button" style={({ pressed }) => ({ marginTop: 14, borderRadius: radius.pill, paddingVertical: 14, alignItems: 'center', backgroundColor: c.pan2, opacity: pressed ? 0.85 : 1 })}>
          <Text style={{ color: c.sos, fontFamily: font.semibold, fontSize: 15 }}>Cancel ride</Text>
        </Pressable>
        <Button title="Close" onPress={onClose} style={{ marginTop: 8 }} />
      </View>
    </Modal>
  );
}
