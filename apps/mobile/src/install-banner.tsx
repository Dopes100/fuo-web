import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { font, radius, space, useTheme } from './theme';

const DISMISSED_KEY = 'fuo:web-install-banner-dismissed:v1';
const ANDROID_GRACE_MS = 4000;

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

type BannerMode = 'android-manual' | 'android-prompt' | 'ios' | null;

function isStandalone() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function wasDismissed() {
  try {
    return window.localStorage.getItem(DISMISSED_KEY) === '1';
  } catch (error) {
    console.error('[fuo] Could not read install banner preference:', error);
    return false;
  }
}

function saveDismissed() {
  try {
    window.localStorage.setItem(DISMISSED_KEY, '1');
  } catch (error) {
    console.error('[fuo] Could not save install banner preference:', error);
  }
}

export function InstallBanner() {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const [mode, setMode] = useState<BannerMode>(null);
  const promptRef = useRef<InstallPromptEvent | null>(null);

  useEffect(() => {
    if (Platform.OS !== 'web' || isStandalone() || wasDismissed()) return;

    const userAgent = window.navigator.userAgent;
    const isAndroid = /Android/i.test(userAgent);
    const isIos =
      /iPad|iPhone|iPod/i.test(userAgent) ||
      (window.navigator.platform === 'MacIntel' && window.navigator.maxTouchPoints > 1);
    if (!isAndroid && !isIos) return;

    let timer: number | undefined;
    if (isAndroid) {
      timer = window.setTimeout(() => {
        if (!promptRef.current) setMode('android-manual');
      }, ANDROID_GRACE_MS);
    } else {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time client-only platform check
      setMode('ios');
    }

    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      promptRef.current = event as InstallPromptEvent;
      setMode('android-prompt');
    };
    const onInstalled = () => {
      promptRef.current = null;
      setMode(null);
      saveDismissed();
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', onInstalled);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);

  async function install() {
    const prompt = promptRef.current;
    if (!prompt) {
      setMode('android-manual');
      return;
    }

    promptRef.current = null;
    try {
      await prompt.prompt();
      const { outcome } = await prompt.userChoice;
      if (outcome === 'accepted') {
        setMode(null);
        saveDismissed();
      } else {
        setMode('android-manual');
      }
    } catch (error) {
      console.error('[fuo] Android install prompt failed:', error);
      setMode('android-manual');
    }
  }

  function dismiss() {
    saveDismissed();
    setMode(null);
  }

  if (!mode) return null;

  const message =
    mode === 'ios'
      ? 'Install FUO: tap Share, then Add to Home Screen.'
      : mode === 'android-prompt'
        ? 'Install FUO on your device for quick access.'
        : 'Install FUO: open your browser menu, then choose Install app or Add to Home screen.';

  return (
    <View
      accessibilityRole="status"
      style={{
        position: 'absolute',
        left: space(3),
        right: space(3),
        bottom: Math.max(insets.bottom, space(2)) + 68,
        zIndex: 30,
        flexDirection: 'row',
        alignItems: 'center',
        gap: space(3),
        padding: space(3),
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: c.line,
        backgroundColor: c.pan,
        shadowColor: '#000',
        shadowOpacity: 0.18,
        shadowRadius: 16,
        shadowOffset: { width: 0, height: 6 },
        elevation: 8,
      }}
    >
      <Text style={{ flex: 1, color: c.ink, fontFamily: font.regular, fontSize: 13, lineHeight: 18 }}>
        {message}
      </Text>
      {mode === 'android-prompt' ? (
        <Pressable
          accessibilityRole="button"
          onPress={install}
          style={{ paddingVertical: 8, paddingHorizontal: 12, borderRadius: radius.pill, backgroundColor: c.pri }}
        >
          <Text style={{ color: c.onPri, fontFamily: font.semibold, fontSize: 13 }}>Install</Text>
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss install instructions"
        hitSlop={8}
        onPress={dismiss}
        style={{ padding: space(1) }}
      >
        <Text style={{ color: c.mut, fontSize: 20, lineHeight: 22 }}>×</Text>
      </Pressable>
    </View>
  );
}
