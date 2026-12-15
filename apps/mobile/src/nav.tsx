import { Pressable, Text, View } from 'react-native';
import { router, usePathname } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSession } from './session';
import { font, useTheme } from './theme';
import { useT } from './i18n';

/** Bottom tabs: Ride · Help · Safety · Account (drivers: Drive · Help · Safety · Account). Help is always one tap away. */
export function NavBar() {
  const { c } = useTheme();
  const { mode } = useSession();
  const path = usePathname();
  const inset = useSafeAreaInsets();
  const tr = useT();
  const tabs = mode === 'driver'
    ? [{ k: '/driver', l: tr('tab.drive') }, { k: '/help', l: tr('help.title') }, { k: '/safety', l: tr('tab.safety') }, { k: '/account', l: tr('tab.account') }]
    : [{ k: '/ride', l: tr('tab.ride') }, { k: '/help', l: tr('help.title') }, { k: '/safety', l: tr('tab.safety') }, { k: '/account', l: tr('tab.account') }];
  return (
    <View style={{ flexDirection: 'row', backgroundColor: c.pan, borderTopWidth: 1, borderTopColor: c.line, paddingBottom: Math.max(inset.bottom, 8), paddingTop: 8 }}>
      {tabs.map((t) => {
        const on = path === t.k || (t.k === '/ride' && ['/book', '/services'].includes(path));
        return (
          <Pressable key={t.k} onPress={() => router.replace(t.k as any)} style={{ flex: 1, alignItems: 'center', paddingVertical: 6 }} accessibilityRole="tab" accessibilityState={{ selected: on }}>
            <View style={{ width: 22, height: 4, borderRadius: 2, backgroundColor: on ? c.acc : 'transparent', marginBottom: 6 }} />
            <Text style={{ fontFamily: on ? font.bold : font.medium, color: on ? c.ink : c.mut, fontSize: 12 }}>{t.l}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}
