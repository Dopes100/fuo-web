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
      <Text style={{ color: c.mut, fontSize: 13, fontFamily: font.regular }}>Details ›</Text>
    </Pressable>
  );
}

/** A simple gift mark drawn with views (no icon font in the app). */
function Gift() {
  const w = '#fff';
  return (
    <View style={{ width: 20, height: 19 }}>
      <View style={{ position: 'absolute', top: 1, left: 4, width: 6, height: 5, borderWidth: 1.8, borderColor: w, borderTopLeftRadius: 4, borderBottomLeftRadius: 1 }} />
      <View style={{ position: 'absolute', top: 1, right: 4, width: 6, height: 5, borderWidth: 1.8, borderColor: w, borderTopRightRadius: 4, borderBottomRightRadius: 1 }} />
      <View style={{ position: 'absolute', top: 6, left: 0, right: 0, height: 5, borderWidth: 1.8, borderColor: w, borderRadius: 2 }} />
      <View style={{ position: 'absolute', top: 10, left: 2, right: 2, bottom: 0, borderWidth: 1.8, borderTopWidth: 0, borderColor: w, borderBottomLeftRadius: 2, borderBottomRightRadius: 2 }} />
      <View style={{ position: 'absolute', top: 6, bottom: 0, left: 9.1, width: 1.8, backgroundColor: w }} />
    </View>
  );
}

/** Refer a friend: dark card with the FUO-brown gift tile. Shares the rider's own code. */
export function ReferralStrip() {
  const { dark } = useTheme();
  const [r, setR] = useState<{ code: string; shareText: string; rewardCents?: number } | null>(null);
  useEffect(() => { api<any>('GET', '/v1/me/referral').then(setR).catch(() => {}); }, []);
  if (!r) return null;
  return (
    <Pressable onPress={() => Share.share({ message: r.shareText }).catch(() => {})} accessibilityRole="button" accessibilityLabel="Give R50. Get R50. Invite a friend"
      style={({ pressed }) => ({ borderRadius: 16, paddingTop: 14, paddingHorizontal: 14, backgroundColor: dark ? '#332D25' : '#201E19', borderWidth: dark ? 1 : 0, borderColor: '#ffffff1a', opacity: pressed ? 0.92 : 1 })}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        <View style={{ width: 42, height: 42, borderRadius: 12, backgroundColor: BROWN, alignItems: 'center', justifyContent: 'center' }}><Gift /></View>
        <View style={{ flex: 1 }}>
          <Text style={{ color: '#fff', fontFamily: font.bold, fontSize: 15.5 }}>Give R50. Get R50.</Text>
          <Text style={{ color: '#E7DDCFd9', fontSize: 12.5, lineHeight: 18, marginTop: 3, fontFamily: font.regular }}>Invite a friend. You both save R50 when they complete their first eligible ride.</Text>
        </View>
        <Text style={{ color: '#ffffffd9', fontSize: 22 }}>›</Text>
      </View>
      <View style={{ marginTop: 12, borderTopWidth: 1, borderTopColor: '#ffffff1f', paddingVertical: 10 }}>
        <Text style={{ color: '#ffffff99', fontSize: 12, textAlign: 'center', fontFamily: font.regular }}>Good rides are worth sharing.</Text>
      </View>
    </Pressable>
  );
}

/** Trip pass: FUO's own trip card (from/to, ride, fare, paid with), Route lock and the trip PIN, Cancel ride and Done.
 *  Cancel ride hands over to the normal cancel step (reasons and any fee). The PIN itself only comes once a driver accepts. */
export function RideDetailsSheet({ t, rideName, onClose, onCancel }: { t: Trip; rideName: string; onClose: () => void; onCancel: () => void }) {
  const { c } = useTheme();
  const label = (x: string) => <Text style={{ color: c.mut, fontSize: 11.5, letterSpacing: 0.4, fontFamily: font.regular }}>{x}</Text>;
  const place = (lb: string, name: string) => (
    <View key={lb + name}>{label(lb)}<Text numberOfLines={1} style={{ color: c.ink, fontFamily: font.semibold, fontSize: 15.5, marginTop: 1 }}>{name}</Text></View>
  );
  const cell = (lb: string, v: React.ReactNode, sub: string, flex = 1) => (
    <View style={{ flex, minWidth: 0 }}>{label(lb)}<View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 1 }}>{v}</View>
      {sub ? <Text style={{ color: c.mut, fontSize: 12, fontFamily: font.regular }}>{sub}</Text> : null}</View>
  );
  const big = (x: string) => <Text numberOfLines={1} style={{ color: c.ink, fontFamily: font.semibold, fontSize: 14.5, flexShrink: 1 }}>{x}</Text>;
  const pay = t.paidWith ?? 'Card';
  const visa = /^visa/i.test(pay);
  const l4 = /(\d{4})$/.exec(pay)?.[1];
  const rl = t.routeLock;
  const acc = ['accepted', 'arrived', 'in_progress'].includes(t.status) && t.driver;
  const canCancel = t.status !== 'in_progress';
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
          <View accessible accessibilityLabel={`Trip ${t.ref}`} style={{ alignItems: 'flex-end', gap: 2 }}>
            <Barcode seed={t.ref} color={c.ink} />
            <Text style={{ color: c.mut, fontSize: 9.5, letterSpacing: 3, fontFamily: font.regular }}>{t.ref}</Text>
          </View>
        </View>
        <View style={{ backgroundColor: c.pan2, borderRadius: 18, overflow: 'hidden' }}>
          <View style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 12, gap: 10 }}>
            {place('From', t.pickup.address)}
            {middle(t).map((a, i) => place(`Stop ${i + 1}`, a))}
            {place('To', t.dropoff.address ?? '')}
          </View>
          <View style={{ marginHorizontal: 14, borderTopWidth: 1.5, borderStyle: 'dashed', borderColor: c.line }}>{notch('left')}{notch('right')}</View>
          <View style={{ flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 14 }}>
            {cell('Ride', big(rideName), acc ? '' : 'Now', 1.15)}
            {/* The price the rider agreed to: fare + wait-until-inside fee - promo (same as the booking button). */}
            {cell('Fare', big(R(t.fareCents + (t.waitingFeeCents ?? 0) - (t.discountCents ?? 0))), 'estimate', 0.85)}
            {cell('Paid with', <>{visa ? <Image source={homeImages.visa} accessibilityLabel="Visa" style={{ width: 28, height: 12, borderRadius: 2 }} /> : null}{big(visa && l4 ? l4 : pay)}</>, '')}
          </View>
          {acc && t.driver ? (<>
            <View style={{ marginHorizontal: 14, borderTopWidth: 1.5, borderStyle: 'dashed', borderColor: c.line }}>{notch('left')}{notch('right')}</View>
            <View style={{ flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 14 }}>
              {cell('Driver', big(shortName(t.driver.name)), t.driver.rating ? `★ ${t.driver.rating.toFixed(2)}` : '', 0.85)}
              {cell('Car', <Text style={{ color: c.ink, fontFamily: font.semibold, fontSize: 14.5, flexShrink: 1 }}>{t.driver.vehicle}</Text>, t.driver.colour, 1)}
              {cell('Plate', <Text style={{ color: c.ink, fontFamily: font.bold, fontSize: 14, letterSpacing: 0.6 }}>{t.driver.plate}</Text>, 'Check before you get in', 1.2)}
            </View>
            <View style={{ paddingHorizontal: 16, paddingBottom: 14 }}>
              {label('Driver checks')}
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                {['FUO-approved driver', 'Licence + PDP', 'Vehicle papers'].map((x) => (
                  <View key={x} style={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 99, backgroundColor: c.route + '1f' }}>
                    <Text style={{ color: c.route, fontFamily: font.bold, fontSize: 11 }}>✓</Text>
                    <Text style={{ color: c.route, fontFamily: font.medium, fontSize: 12 }}>{x}</Text>
                  </View>
                ))}
              </View>
            </View>
          </>) : null}
        </View>
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
          {rl ? tile(<View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: c.route }} />, 'Route lock on', rl.durationS && rl.distanceM ? `${Math.max(1, Math.round(rl.durationS / 60))} min · ${(rl.distanceM / 1000).toFixed(1)} km` : 'Your route is saved') : null}
          {t.parcel ? null : t.status === 'in_progress' ? tile(<Text style={{ color: c.route, fontFamily: font.bold, fontSize: 15 }}>✓</Text>, 'PIN checked', 'Your driver is verified')
            : t.pin ? tile(<Text style={{ color: c.route, fontFamily: font.bold, fontSize: 13, letterSpacing: 1 }}>PIN</Text>, `Trip PIN  ${t.pin}`, 'Tell your driver at pickup')
            : tile(<Text style={{ color: c.mut, fontFamily: font.bold, fontSize: 13, letterSpacing: 1 }}>••••</Text>, 'Trip PIN', 'Yours once a driver accepts')}
        </View>
        {acc ? null : <T v="xs" style={{ marginTop: 12 }}>You can change the drop-off or add a stop once a driver is on the way.</T>}
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 14 }}>
          {canCancel ? <Button title="Cancel ride" kind="softSos" onPress={onCancel} style={{ flex: 1 }} /> : null}
          <Button title="Done" onPress={onClose} style={{ flex: 1 }} />
        </View>
      </View>
    </Modal>
  );
}

const shortName = (n: string) => { const w = n.split(' '); return w[0] + (w[1] ? ` ${w[1][0]}.` : ''); };

/** On the trip screen once a driver accepts: opens the trip pass (PIN, car, plate, fare). */
export function TripPassButton({ t, onOpen }: { t: Trip; onOpen: () => void }) {
  const { c } = useTheme();
  return (
    <Pressable onPress={onOpen} accessibilityRole="button" accessibilityLabel="Trip pass"
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderRadius: radius.md, borderWidth: 1, borderStyle: 'dashed', borderColor: c.line, opacity: pressed ? 0.85 : 1 })}>
      <View style={{ width: 36, height: 36, borderRadius: 10, backgroundColor: c.pan2, alignItems: 'center', justifyContent: 'center' }}>
        <View style={{ width: 18, height: 13, borderRadius: 3, borderWidth: 1.6, borderColor: c.ink, justifyContent: 'center' }}><View style={{ marginLeft: 5, width: 0, height: 9, borderLeftWidth: 1.2, borderStyle: 'dashed', borderColor: c.ink }} /></View>
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{ color: c.ink, fontFamily: font.semibold, fontSize: 14.5 }}>Trip pass</Text>
        <Text numberOfLines={1} style={{ color: c.mut, fontSize: 12.5, fontFamily: font.regular }}>{t.status === 'in_progress' ? 'Route, car and driver checks' : 'PIN, car and driver checks'}</Text>
      </View>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ opacity: 0.85 }}><Barcode seed={t.ref} color={c.ink} scale={0.42} /></View>
      <Text style={{ color: c.mut, fontSize: 20 }}>›</Text>
    </Pressable>
  );
}

/** Boarding-pass style barcode drawn from the trip reference. Decorative: it is not meant to be scanned. */
function Barcode({ seed, color, scale = 1 }: { seed: string; color: string; scale?: number }) {
  let h = 2166136261;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const rnd = () => { h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909); return (h >>> 0) / 4294967296; };
  const bars: { x: number; w: number }[] = [{ x: 0, w: 2 }, { x: 3, w: 1 }];
  let x = 6;
  while (x < 110) { const w = 1 + Math.floor(rnd() * 3), g = 1 + Math.floor(rnd() * 2.4); bars.push({ x, w }); x += w + g; }
  bars.push({ x: 114, w: 1 }, { x: 116, w: 2 });
  return (
    <View style={{ width: 118 * scale, height: scale < 1 ? 20 : 28 }}>
      {bars.map((b, i) => <View key={i} style={{ position: 'absolute', left: b.x * scale, width: Math.max(0.75, b.w * scale), top: 0, bottom: 0, backgroundColor: color }} />)}
    </View>
  );
}
