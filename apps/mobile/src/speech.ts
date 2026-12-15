/**
 * Reading aloud, with the phone's own voices (expo-speech; the browser's voices on web).
 * Used for translated chat messages and, for riders who are blind or have low vision, trip updates.
 * Phones only have voices for some languages: Chinese and Portuguese almost always, Shona or isiZulu often not.
 * When there is no voice for the language, nothing is said; hasVoice() tells the screen so it can say so.
 */
import * as Speech from 'expo-speech';
import { useEffect, useState } from 'react';
import { store } from './api';
import { useSession } from './session';

const TAG: Record<string, string> = { en: 'en-ZA', zu: 'zu-ZA', xh: 'xh-ZA', af: 'af-ZA', st: 'st-ZA', tn: 'tn-ZA', zh: 'zh-CN', pt: 'pt-PT', fr: 'fr-FR', es: 'es-ES', sw: 'sw-KE' };
const tag = (lang: string) => TAG[lang] ?? lang;

export function say(text: string, lang = 'en') {
  Speech.stop();
  Speech.speak(text, { language: tag(lang), rate: 0.95 });
}
export const stopSpeaking = () => Speech.stop();

export async function hasVoice(lang: string): Promise<boolean> {
  const voices = await Speech.getAvailableVoicesAsync().catch(() => []);
  return voices.some((v) => (v.language ?? '').toLowerCase().replace('_', '-').startsWith(lang.toLowerCase()));
}

const KEY = 'fuo.readAloud';
let cached: boolean | null = null;
const listeners = new Set<(on: boolean) => void>();
export async function setReadAloud(on: boolean) {
  cached = on; listeners.forEach((f) => f(on));
  await store.set(KEY, on ? '1' : '0').catch(() => {});
}
/** On when the rider turned it on, or told us they are blind or have low vision. */
export function useReadAloud(): boolean {
  const { me } = useSession();
  const [on, setOn] = useState(cached ?? false);
  useEffect(() => {
    if (cached === null) store.get(KEY).then((v) => { cached = v === '1'; setOn(cached); }).catch(() => {});
    listeners.add(setOn); return () => { listeners.delete(setOn); };
  }, []);
  return on || !!me?.access_needs?.blind;
}
