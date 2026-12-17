import { Stack, type ErrorBoundaryProps } from 'expo-router';
import { ScrollView, Text, Pressable, View, Platform, useWindowDimensions } from 'react-native';
import { describeError } from '../crash';
import { StatusBar } from 'expo-status-bar';
import { useFonts, Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold, Inter_800ExtraBold } from '@expo-google-fonts/inter';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SessionProvider } from '../session';
import { font, useTheme } from '../theme';
import { InstallBanner } from '../install-banner';

export default function RootLayout() {
  const [loaded] = useFonts({ Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold, Inter_800ExtraBold });
  const { c, dark } = useTheme();
  const { width } = useWindowDimensions();
  // The app is portrait-only on phones (app.json). In a browser that is wide or turned sideways,
  // keep the phone layout in a centred column instead of stretching it across the screen.
  const framed = Platform.OS === 'web' && width > 560;
  if (!loaded) return null;
  return (
    <SafeAreaProvider>
      <SessionProvider>
        <StatusBar style={dark ? 'light' : 'dark'} />
        <View style={{ flex: 1, alignItems: 'center', backgroundColor: framed ? (dark ? '#0E0D0B' : '#D8D5CD') : c.bg }}>
          <View style={{ flex: 1, width: '100%', maxWidth: framed ? 480 : undefined, overflow: 'hidden', backgroundColor: c.bg }}>
            <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: c.bg } }} />
            <InstallBanner />
          </View>
        </View>
      </SessionProvider>
    </SafeAreaProvider>
  );
}

// A screen that fails to draw shows its error here instead of closing the app.
export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  return (
    <ScrollView contentContainerStyle={{ padding: 24, paddingTop: 72, gap: 14 }} style={{ backgroundColor: '#EBEAE6' }}>
      <Text style={{ fontSize: 22, color: '#25221B', fontFamily: font.black }}>Something went wrong</Text>
      <Text style={{ fontSize: 15, color: '#4A463B', fontFamily: font.regular }}>Please screenshot this and send it to the FUO team.</Text>
      <Text selectable style={{ fontSize: 12, fontFamily: 'monospace', color: '#25221B', backgroundColor: '#fff', padding: 12, borderRadius: 10 }}>{describeError(error)}</Text>
      <Pressable onPress={retry} accessibilityRole="button" style={{ backgroundColor: '#25221B', borderRadius: 12, padding: 14, alignItems: 'center' }}>
        <Text style={{ color: '#fff', fontSize: 16, fontFamily: font.bold }}>Try again</Text>
      </Pressable>
    </ScrollView>
  );
}
