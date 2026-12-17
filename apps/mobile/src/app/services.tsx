/**
 * Special services (prototype ui.spx): a shortcut. Tapping a service goes straight to
 * Set pickup location → Set destination → that service only (no FUO Saver list in between).
 */
import { useState } from 'react';
import { Image, Pressable, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSession } from '../session';
import { font, homeImages, space, useTheme } from '../theme';
import { T } from '../ui';
import { NavBar } from '../nav';
import { WomenOnlyNotice, isWoman } from '../women';

export const SERVICES = [
  { k: 'dmc', n: 'Drive My Car', d: 'We drive your car home', p: 'From R80 + R14/km', img: homeImages.dmc },
  { k: 'exec', n: 'Executive Shuttle', d: 'Chauffeur · up to 5 people', p: 'From R90 + R27/km', img: homeImages.exec },
  { k: 'escort', n: 'FUO VIP Escort', d: 'An escort car follows you', p: 'R2,000 + R45/km', img: homeImages.escort },
  { k: 'women', n: 'FUO Women', d: 'Women drivers for women passengers', p: 'Normal ride price', img: homeImages.women },
  { k: 'assist', n: 'FUO Assist', d: 'Wheelchair and help in and out', p: 'Assistance is free', img: homeImages.assist },
  { k: 'pets', n: 'FUO Pets', d: 'Your pet rides with you', p: '+R25 a trip', img: homeImages.pets },
] as const;

export default function Services() {
  const { c } = useTheme();
  const { me } = useSession();
  const inset = useSafeAreaInsets();
  const [blocked, setBlocked] = useState(false);
  const open = (k: string) => {
    if (k === 'women' && !isWoman(me)) { setBlocked(true); return; }
    router.push(`/book?service=${k}`);
  };
  return (
    <View style={{ flex: 1, backgroundColor: c.pan }}>
      <ScrollView contentContainerStyle={{ paddingTop: inset.top + space(4), paddingHorizontal: space(5), paddingBottom: space(8), gap: space(3) }}>
        <View style={{ marginBottom: space(2) }}>
          <Text style={{ color: c.mut, fontFamily: font.medium, fontSize: 13, letterSpacing: 0.4 }}>FUO</Text>
          <Text accessibilityRole="header" style={{ color: c.ink, fontFamily: font.bold, fontSize: 30, letterSpacing: -0.7, marginTop: 2 }}>Special services</Text>
          <T v="sm" style={{ marginTop: 6 }}>{"Tap a service, then tell us where you're going."}</T>
        </View>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space(3) }}>
          {SERVICES.map((s) => (
            <Pressable key={s.k} onPress={() => open(s.k)} accessibilityRole="button" accessibilityLabel={`${s.n}. ${s.d}. ${s.p}`}
              style={({ pressed }) => ({ width: '47.5%', backgroundColor: c.pan2, borderRadius: 20, padding: 14, opacity: pressed ? 0.85 : 1 })}>
              <Image source={s.img} style={{ width: '100%', height: 92 }} resizeMode="contain" />
              <Text style={{ color: c.ink, fontFamily: font.medium, fontSize: 15, marginTop: 8 }}>{s.n}</Text>
              <Text style={{ color: c.mut, fontFamily: font.regular, fontSize: 12.5, lineHeight: 17, marginTop: 2 }} numberOfLines={2}>{s.d}</Text>
              <Text style={{ color: c.mut, fontFamily: font.regular, fontSize: 12.5, marginTop: 6 }}>{s.p}</Text>
            </Pressable>
          ))}
        </View>
      </ScrollView>
      <NavBar />
      <WomenOnlyNotice open={blocked} onClose={() => setBlocked(false)} name={me?.full_name?.split(' ')[0]} me={me} />
    </View>
  );
}
