import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api, clearTokens, loadTokens, saveTokens, setSignedOutHandler, store } from './api';
import { connect, disconnect } from './realtime';
import { registerForPush } from './push';
import { cacheContacts } from './sos';

export interface Me { id: string; phone: string; full_name: string; gender: string; locale: string; id_verified: boolean; gender_verified: boolean; roles: string[]; wait_until_inside: boolean; women_only_pref: boolean;
  chat_lang?: string | null; access_needs?: { blind?: boolean; guideDog?: boolean; hearing?: boolean } }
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
  const [mode, setModeState] = useState<'rider' | 'driver'>('rider');
  // Remember riding/driving across app restarts, so a driver reopening the app lands on the driver screen.
  const setMode = useCallback((m: 'rider' | 'driver') => { setModeState(m); store.set('fuo.mode', m).catch(() => {}); }, []);

  const reload = useCallback(async () => {
    try { const u = await api<Me>('GET', '/v1/me'); const saved = await store.get('fuo.mode').catch(() => null); setModeState(saved === 'driver' && u.roles?.includes('driver') ? 'driver' : 'rider'); setMe(u); connect(); registerForPush().catch(() => {}); api('GET', '/v1/me/contacts').then(cacheContacts).catch(() => {}); } catch { setMe(null); }
  }, []);
  const signOut = useCallback(async () => {
    await api('POST', '/v1/auth/logout').catch(() => {});
    disconnect(); await clearTokens(); setMe(null); setMode('rider');
  }, []);
  const signIn = useCallback(async (a: string, r: string) => { await saveTokens(a, r); await reload(); }, [reload]);

  useEffect(() => {
    setSignedOutHandler(() => { disconnect(); setMe(null); });
    loadTokens().then((has) => (has ? reload() : undefined)).finally(() => setReady(true));
  }, [reload]);

  return <Ctx.Provider value={{ ready, me, mode, setMode, signIn, signOut, reload }}>{children}</Ctx.Provider>;
}
