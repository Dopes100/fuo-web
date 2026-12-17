import { Redirect } from 'expo-router';
import { View, ActivityIndicator } from 'react-native';
import { useSession } from '../session';
import { useTheme } from '../theme';

export default function Index() {
  const { ready, me, mode } = useSession();
  const { c } = useTheme();
  if (!ready) return <View style={{ flex: 1, backgroundColor: c.top, alignItems: 'center', justifyContent: 'center' }}><ActivityIndicator color="#B5AD8B" /></View>;
  if (!me) return <Redirect href="/sign-in" />;
  // New riders finish "Tell us about yourself" before the app opens (Apple and Google sign-in included).
  if (mode !== 'driver' && me.accountState === 'profile_incomplete') return <Redirect href="/about-you" />;
  return <Redirect href={mode === 'driver' ? '/driver' : '/ride'} />;
}
