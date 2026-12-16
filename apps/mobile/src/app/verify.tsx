/** Older links to /verify open the identity verification flow (verify-identity.tsx). */
import { Redirect, useLocalSearchParams } from 'expo-router';

export default function Verify() {
  const { from } = useLocalSearchParams<{ from?: string }>();
  return <Redirect href={from ? `/verify-identity?from=${from}` : '/verify-identity'} />;
}
