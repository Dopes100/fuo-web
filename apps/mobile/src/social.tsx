/**
 * "Continue with Apple" and "Continue with Google" buttons.
 * Each returns the provider's signed ID token; the FUO server checks it (POST /v1/auth/social).
 * A button only appears when it can work: Apple on iPhones, Google when its client IDs are set
 * (EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID / _IOS_ / _WEB_) and the server has the same IDs switched on.
 */
import { useEffect, useState } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import * as AppleAuthentication from 'expo-apple-authentication';
import * as Google from 'expo-auth-session/providers/google';
import * as WebBrowser from 'expo-web-browser';
import * as Crypto from 'expo-crypto';
import { font } from './theme';

WebBrowser.maybeCompleteAuthSession();

export type SocialResult = { provider: 'apple' | 'google'; idToken: string; nonce?: string; fullName?: string };

const googleIds = {
  androidClientId: process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID,
  iosClientId: process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID,
  webClientId: process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID,
};
/** The Google library needs the client ID for the platform it runs on. */
export const googleConfigured = !!(Platform.OS === 'android' ? googleIds.androidClientId : Platform.OS === 'ios' ? googleIds.iosClientId : googleIds.webClientId);

function SocialButton({ label, dark, icon, onPress, disabled }: { label: string; dark: boolean; icon: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} disabled={disabled}
      style={({ pressed }) => ({ minHeight: 54, borderRadius: 99, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10,
        backgroundColor: dark ? '#000' : '#fff', borderWidth: dark ? 0 : 1, borderColor: '#DADCE0', opacity: disabled ? 0.5 : pressed ? 0.85 : 1 })}>
      <Text style={{ fontSize: 18, color: dark ? '#fff' : '#4285F4', fontFamily: font.bold }}>{icon}</Text>
      <Text style={{ fontSize: 15, fontFamily: font.semibold, color: dark ? '#fff' : '#1F1F1F' }}>{label}</Text>
    </Pressable>
  );
}

export function AppleButton({ onToken, onError, busy }: { onToken: (r: SocialResult) => void; onError: (m: string) => void; busy?: boolean }) {
  const [ok, setOk] = useState(false);
  useEffect(() => { if (Platform.OS === 'ios') AppleAuthentication.isAvailableAsync().then(setOk).catch(() => setOk(false)); }, []);
  if (!ok) return null;
  const go = async () => {
    try {
      const nonce = Crypto.randomUUID();
      const c = await AppleAuthentication.signInAsync({
        requestedScopes: [AppleAuthentication.AppleAuthenticationScope.FULL_NAME, AppleAuthentication.AppleAuthenticationScope.EMAIL], nonce,
      });
      if (!c.identityToken) return onError('Apple did not return a sign-in. Try again.');
      const name = [c.fullName?.givenName, c.fullName?.familyName].filter(Boolean).join(' ');
      onToken({ provider: 'apple', idToken: c.identityToken, nonce, fullName: name.length >= 2 ? name : undefined });
    } catch (e: any) {
      if (e?.code !== 'ERR_REQUEST_CANCELED') onError('Apple sign-in did not finish. Try again.');
    }
  };
  return <SocialButton label="Continue with Apple" dark icon="" onPress={go} disabled={busy} />;
}

/** Only render when googleConfigured is true: the Google hook needs this platform's client ID. */
export function GoogleButton({ onToken, onError, busy }: { onToken: (r: SocialResult) => void; onError: (m: string) => void; busy?: boolean }) {
  const [request, response, prompt] = Google.useIdTokenAuthRequest(googleIds);
  useEffect(() => {
    if (response?.type === 'success') {
      const t = response.params?.id_token;
      if (t) onToken({ provider: 'google', idToken: t }); else onError('Google did not return a sign-in. Try again.');
    } else if (response?.type === 'error') onError('Google sign-in did not finish. Try again.');
  }, [response, onToken, onError]);
  return <SocialButton label="Continue with Google" dark={false} icon="G" onPress={() => { prompt(); }} disabled={!request || busy} />;
}

export function SocialButtons({ show, onToken, onError, busy }: { show: { apple: boolean; google: boolean }; onToken: (r: SocialResult) => void; onError: (m: string) => void; busy?: boolean }) {
  const google = show.google && googleConfigured;
  if (!show.apple && !google) return null;
  return (
    <View style={{ gap: 10 }}>
      {show.apple ? <AppleButton onToken={onToken} onError={onError} busy={busy} /> : null}
      {google ? <GoogleButton onToken={onToken} onError={onError} busy={busy} /> : null}
    </View>
  );
}
