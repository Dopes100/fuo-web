import { Redirect } from 'expo-router';
import { View, ActivityIndicator } from 'react-native';
import { useSession } from '../session';
import { useTheme } from '../theme';

export default function Index() {
  const { ready, me, mode } = useSession();
  const { c } = useTheme();
  if (!ready) return <View style={{ flex: 1, backgroundColor: c.top, alignItems: 'center', justifyContent: 'center' }}><ActivityIndicator color="#B5AD8B" /></View>;
  if (!me) return <Redirect href="/sign-in" />;
  return <Redirect href={mode === 'driver' ? '/driver' : '/ride'} />;
}
