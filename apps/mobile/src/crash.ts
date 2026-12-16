/**
 * Shows the error on screen instead of letting the app close silently, so a tester can
 * screenshot it. Loaded first, from index.js, before any screen code runs.
 * Only JavaScript errors can be caught here; native (Java/Kotlin) crashes still need
 * `adb logcat` (see docs/ANDROID_BUILD.md).
 */
import { Alert, Platform } from 'react-native';

type Handler = (error: any, isFatal?: boolean) => void;
const EU = (globalThis as any).ErrorUtils as { getGlobalHandler(): Handler; setGlobalHandler(h: Handler): void } | undefined;

export function describeError(e: any): string {
  const head = `${e?.name ?? 'Error'}: ${e?.message ?? String(e)}`;
  const stack = typeof e?.stack === 'string' ? e.stack.split('\n').slice(1, 7).map((l: string) => l.trim()).join('\n') : '';
  return stack ? `${head}\n\n${stack}` : head;
}

if (EU && Platform.OS !== 'web') {
  const original = EU.getGlobalHandler();
  let shown = false;
  EU.setGlobalHandler((error, isFatal) => {
    if (__DEV__ || !isFatal) return original(error, isFatal);
    if (shown) return;
    shown = true;
    Alert.alert('FUO hit an error', `Please screenshot this and send it to the FUO team.\n\n${describeError(error)}`, [
      { text: 'Close app', onPress: () => original(error, isFatal) },
    ], { cancelable: false });
  });
}
