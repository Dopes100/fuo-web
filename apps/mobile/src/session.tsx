import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { router } from 'expo-router';
import { api, clearTokens, loadTokens, saveTokens, setSignedOutHandler, store } from './api';
import { connect, disconnect, subscribe } from './realtime';
import { registerForPush } from './push';
import { cacheContacts } from './sos';
import { stopBackgroundLocation } from './bglocation';

export interface Me { id: string; phone: string; full_name: string; gender: string; locale: string; id_verified: boolean; gender_verified: boolean; roles: string[]; wait_until_inside: boolean; women_only_pref: boolean;
  chat_lang?: string | null; access_needs?: { blind?: boolean; guideDog?: boolean; hearing?: boolean }; email?: string | null; photoUrl?: string | null;
  /** Only a verified email can be used to sign in. The button in the email from POST /v1/me/email/verification verifies it. */
  email_verified?: boolean;
  /** Decided by the server (GET /v1/me); the app only shows it. */
  accountState?: AccountState; canBook?: boolean;
  profile?: { firstName: string | null; middleName: string | null; lastName: string | null; dateOfBirth: string | null; gender: string; genderDescription: string | null; country: string | null; completedAt: string | null };
  identity?: { status: string; verified: boolean; verifiedAt: string | null; badge: boolean };
  women?: { eligible: boolean; status: string; available: boolean; reason: string | null; message: string | null };
  rules?: { minAge: number; verificationRequired: boolean } }
export type AccountState = 'account_suspended' | 'mobile_verification_pending' | 'profile_incomplete' | 'identity_unverified'
  | 'verification_in_progress' | 'pending_manual_review' | 'identity_verified' | 'reverification_required';
interface Session {
  ready: boolean; me: Me | null; mode: 'rider' | 'driver';
  setMode: (m: 'rider' | 'driver') => void;
  signIn: (accessToken: string, refreshToken: string) => Promise<void>;
  signOut: () => Promise<void>;
  reload: () => Promise<void>;
}
const Ctx = createContext<Session>(null as any);
export const useSession = () => useContext(Ctx);

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [me, setMe] = useState<Me | null>(null);
  const meRef = useRef<Me | null>(null);
  useEffect(() => { meRef.current = me; }, [me]);
  const [mode, setModeState] = useState<'rider' | 'driver'>('rider');
  // Remember riding/driving across app restarts, so a driver reopening the app lands on the driver screen.
  const setMode = useCallback((m: 'rider' | 'driver') => { setModeState(m); store.set('fuo.mode', m).catch(() => {}); }, []);

  const reload = useCallback(async () => {
    try { const u = await api<Me>('GET', '/v1/me'); const saved = await store.get('fuo.mode').catch(() => null);
      // A driver who signs in lands on the driver screen; after that the app opens where it was last used.
      setModeState(u.roles?.includes('driver') && saved !== 'rider' ? 'driver' : 'rider'); setMe(u); connect(); registerForPush().catch(() => {}); api('GET', '/v1/me/contacts').then(cacheContacts).catch(() => {}); } catch { setMe(null); }
  }, []);
  const signOut = useCallback(async () => {
    await stopBackgroundLocation();   // a signed-out phone never keeps sending a driver's location
    await api('POST', '/v1/auth/logout').catch(() => {});
    // Forget riding/driving too, so the next person to sign in on this phone starts in their own mode.
    disconnect(); await clearTokens(); setMe(null); setModeState('rider'); store.del('fuo.mode').catch(() => {});
  }, []);
  const signIn = useCallback(async (a: string, r: string) => { await saveTokens(a, r); await reload(); }, [reload]);

  useEffect(() => {
    // The server ended this sign-in (signed out on another device, account blocked): clean up as signing out here does,
    // and leave the screen, which would otherwise stay open with nothing working behind it.
    setSignedOutHandler(() => {
      const wasSignedIn = meRef.current != null;
      void stopBackgroundLocation().catch(() => {});
      disconnect(); setMe(null);
      if (wasSignedIn) router.replace('/sign-in');
    });
    loadTokens().then((has) => (has ? reload() : undefined)).finally(() => setReady(true));
  }, [reload]);

  useEffect(() => {
    // The email is verified outside the app, with the button in the email. Until it is, look again when the person comes back
    // to the app and when the server says so, so every screen shows it straight away.
    const look = () => {
      const m = meRef.current;
      if (m?.email && m.email_verified === false) api<Me>('GET', '/v1/me').then((u) => { if (meRef.current?.id === u.id) setMe(u); }).catch(() => {});
    };
    const back = AppState.addEventListener('change', (s) => { if (s === 'active') look(); });
    const live = subscribe((ev) => { if (ev?.type === 'email_verified' || ev?.type === 'reconnected') look(); });
    return () => { back.remove(); live(); };
  }, []);

  return <Ctx.Provider value={{ ready, me, mode, setMode, signIn, signOut, reload }}>{children}</Ctx.Provider>;
}
