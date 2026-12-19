/**
 * "Get the FUO app" card. Shown only in the web build: on a phone you are
 * already inside the app, so there is nothing to download.
 */
import { Linking, Platform, Pressable, View } from 'react-native';
import { radius, space, useTheme } from './theme';
import { Card, Row, T } from './ui';
import { APP_LINKS } from './downloads';

const ITEMS = [
  { key: 'apk', title: 'Android APK', sub: 'Download the install file' },
  { key: 'play', title: 'Google Play', sub: 'Android phones and tablets' },
  { key: 'apple', title: 'App Store', sub: 'iPhone and iPad' },
] as const;

export function AppDownloadCard() {
  const { c } = useTheme();
  if (Platform.OS !== 'web') return null;

  return (
    <Card>
      <T v="h3">Get the FUO app</T>
      <T v="sm">Ride faster with notifications and saved places.</T>
      <View style={{ gap: space(2), marginTop: space(1) }}>
        {ITEMS.map((it) => {
          const href = APP_LINKS[it.key];
          const row = (
            <Row style={{ justifyContent: 'space-between', backgroundColor: c.pan2, borderRadius: radius.md, paddingHorizontal: space(3), paddingVertical: space(3) }}>
              <View>
                <T v="h3" style={{ fontSize: 15 }}>{it.title}</T>
                <T v="xs">{href ? it.sub : 'Coming soon'}</T>
              </View>
              <T v="h3" color={href ? c.ink : c.mut}>{href ? '↓' : '·'}</T>
            </Row>
          );
          return href ? (
            <Pressable key={it.key} accessibilityRole="link" onPress={() => Linking.openURL(href)}>{row}</Pressable>
          ) : (
            <View key={it.key} style={{ opacity: 0.5 }}>{row}</View>
          );
        })}
      </View>
    </Card>
  );
}
