/**
 * Light / dark choice, set by the user in Account > Appearance. Saved on the phone.
 * 'system' follows the phone's setting. The sign-in screens always stay light (see ForceLight in theme.ts).
 */
import { useSyncExternalStore } from 'react';
import { store } from './api';

export type AppearancePref = 'system' | 'light' | 'dark';
const KEY = 'fuo.appearance';
let pref: AppearancePref = 'system';
const subs = new Set<() => void>();

store.get(KEY).then((v) => { if (v === 'light' || v === 'dark' || v === 'system') { pref = v; subs.forEach((f) => f()); } }).catch(() => {});

export function setAppearance(v: AppearancePref) {
  pref = v;
  subs.forEach((f) => f());
  store.set(KEY, v).catch(() => {});
}
export function useAppearance(): AppearancePref {
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => pref, () => pref);
}
