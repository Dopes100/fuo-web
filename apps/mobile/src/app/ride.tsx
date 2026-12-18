/**
 * Passenger home (prototype .hmx): full-screen coastal photo, greeting, SOS, and one card at the bottom with
 * "Let's go" and two tiles (Holiday & Getaway · Coming soon, Special services).
 * "Let's go" opens the booking flow: Set pickup location → Set destination → choose a car.
 */
import { useCallback, useState } from 'react';
import { Image, ImageBackground, Pressable, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { api } from '../api';
import { useSession } from '../session';
import { font, homeImages, radius, space, useTheme } from '../theme';
import { Logo, T } from '../ui';
import { NavBar } from '../nav';
import { SosPill } from '../sos';

export const greet = (h = new Date().getHours()) => (h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening');

export default function Home() {
  const { me } = useSession();
  const { c } = useTheme();
  const inset = useSafeAreaInsets();
  const [note, setNote] = useState('');

  // Resume a live trip if there is one.
  useFocusEffect(useCallback(() => {
    api<any[]>('GET', '/v1/trips').then((l) => {
      const live = l.find((t) => ['requested', 'offered', 'accepted', 'arrived', 'in_progress'].includes(t.status) && t.ride_class);
      if (live) router.push(`/trip/${live.id}`);
    }).catch(() => {});
  }, []));

  const first = me?.full_name?.split(' ')[0];
  const tile = { flex: 1, height: 96, borderRadius: radius.lg, overflow: 'hidden' as const, backgroundColor: c.pan2 };
  return (
    <View style={{ flex: 1, backgroundColor: '#000', overflow: 'hidden' }}>
      <ImageBackground source={homeImages.hero} resizeMode="cover" style={{ flex: 1, overflow: 'hidden' }} imageStyle={{ width: '100%', height: '100%' }}>
        {/* Darker sky at the top, so the logo and the greeting stand out on the photo. */}
        <Image source={homeImages.heroShade} resizeMode="stretch" accessible={false} style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '34%' }} />
        <View style={{ flex: 1, paddingTop: inset.top + space(3), paddingHorizontal: space(5) }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Logo height={25} onPhoto />
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <SosPill />
              <Pressable onPress={() => router.replace('/safety')} accessibilityRole="button" accessibilityLabel="Safety centre"
                style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: '#0004', alignItems: 'center', justifyContent: 'center' }}>
                <Text style={{ color: '#fff', fontSize: 16 }}>⛨</Text>
              </Pressable>
            </View>
          </View>
          <T v="ey" color="#ffffffcc" style={{ marginTop: space(6) }}>Welcome to FUO</T>
          <Text style={{ color: '#fff', fontFamily: font.medium, fontSize: 24, letterSpacing: -0.3, marginTop: 4, textShadowColor: '#0006', textShadowRadius: 10 }}>
            {`${greet()}${first ? `, ${first}` : ''}`}
          </Text>
          <View style={{ alignSelf: 'flex-start', marginTop: 10, paddingVertical: 6, paddingHorizontal: 12, borderRadius: radius.pill, backgroundColor: '#ffffff26' }}>
            <Text style={{ color: '#fff', fontFamily: font.regular, fontSize: 12.5 }}>⛨  Your safety is our #1 priority</Text>
          </View>
          <View style={{ flex: 1 }} />
          {note ? (
            <View style={{ alignSelf: 'center', marginBottom: 8, paddingVertical: 8, paddingHorizontal: 14, borderRadius: radius.pill, backgroundColor: '#000b' }}>
              <Text style={{ color: '#fff', fontFamily: font.regular, fontSize: 13 }}>{note}</Text>
            </View>
          ) : null}
          <View style={{ backgroundColor: c.bg, borderRadius: 24, padding: 12, gap: 10, marginBottom: space(3) }}>
            {me?.access_needs?.blind ? (
              // Blind or low vision: one large button first, so a screen reader finds it straight away.
              <Pressable onPress={() => router.push('/book?voice=1')} accessibilityRole="button" accessibilityLabel="Say where you are going, in any language"
                style={({ pressed }) => ({ height: 64, borderRadius: radius.xl, backgroundColor: c.acc, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.85 : 1 })}>
                <Text style={{ color: c.onAcc, fontFamily: font.medium, fontSize: 17 }}>Say where you're going</Text>
              </Pressable>
            ) : null}
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Pressable onPress={() => router.push('/book')} accessibilityRole="button" accessibilityLabel="Let's go: choose where you are going"
                style={({ pressed }) => ({ flex: 1, height: 50, borderRadius: radius.xl, backgroundColor: c.pan, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, opacity: pressed ? 0.85 : 1 })}>
                <Text style={{ color: c.mut, fontSize: 16 }}>⌕</Text>
                <Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 16 }}>Let's go</Text>
              </Pressable>
              <Pressable onPress={() => router.push('/book?voice=1')} accessibilityRole="button" accessibilityLabel="Say where you are going"
                style={({ pressed }) => ({ width: 50, height: 50, borderRadius: radius.xl, backgroundColor: c.acc, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.85 : 1 })}>
                <Text style={{ color: c.onAcc, fontSize: 18 }}>🎙</Text>
              </Pressable>
            </View>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Pressable style={tile} accessibilityRole="button" accessibilityLabel="Holiday and Getaway, coming soon"
                onPress={() => { setNote('Holiday & Getaway is coming soon'); setTimeout(() => setNote(''), 2500); }}>
                <Image source={homeImages.getaway} style={{ position: 'absolute', width: '100%', height: '100%' }} resizeMode="cover" />
                <View style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 60, backgroundColor: '#0007' }} />
                <View style={{ position: 'absolute', top: 7, left: 7, backgroundColor: '#fff', borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 2 }}>
                  <Text style={{ color: '#1d1b16', fontFamily: font.medium, fontSize: 9.5, letterSpacing: 0.8 }}>COMING SOON</Text>
                </View>
                <View style={{ position: 'absolute', left: 9, bottom: 7, right: 6 }}>
                  <Text style={{ color: '#fff', fontFamily: font.medium, fontSize: 13 }}>Holiday & Getaway</Text>
                  <Text style={{ color: '#ffffffd0', fontFamily: font.regular, fontSize: 10.5 }} numberOfLines={1}>Your driver for the holidays</Text>
                </View>
              </Pressable>
              <Pressable style={[tile, { backgroundColor: c.pan }]} onPress={() => router.push('/services')} accessibilityRole="button" accessibilityLabel="Special services">
                <View style={{ position: 'absolute', top: 4, left: 10, right: 10, height: 50 }}>
                  <Image source={homeImages.services} style={{ width: '100%', height: '100%' }} resizeMode="contain" />
                </View>
                <View style={{ position: 'absolute', left: 9, bottom: 7, right: 6 }}>
                  <Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 13 }}>Special services</Text>
                  <Text style={{ color: c.mut, fontFamily: font.regular, fontSize: 10.5 }} numberOfLines={1}>Chauffeur, escort and more</Text>
                </View>
              </Pressable>
            </View>
          </View>
        </View>
      </ImageBackground>
      <NavBar />
    </View>
  );
}
