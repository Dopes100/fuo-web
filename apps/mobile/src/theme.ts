/**
 * FUO design tokens, copied from the prototype's CSS (index.html :root).
 * Do not invent new colours: add them here first, matching the prototype.
 */
import { createContext, useContext } from 'react';
import { useColorScheme } from 'react-native';
import { useAppearance } from './appearance';

const light = {
  bg: '#EBEAE6', ink: '#25221B', mut: '#6A6555', pan: '#FAF9F6', pan2: '#F1EFEA', line: '#DEDBD2',
  brand: '#25221B', brand2: '#78725A', acc: '#78725A', onAcc: '#FFFFFF', top: '#25221B', pri: '#25221B', onPri: '#FFFFFF',
  sos: '#E3342F', ok: '#0E7A54', warn: '#985A00', blue: '#1F5FD6', route: '#12A150',
  ph: '#A9A493', // placeholder text: clearly lighter than typed text
};
const dark: typeof light = {
  bg: '#161410', ink: '#EBEAE6', mut: '#A7A18B', pan: '#211E18', pan2: '#2B2821', line: '#38342A',
  brand: '#78725A', brand2: '#B5AD8B', acc: '#B5AD8B', onAcc: '#1D1B15', top: '#0F0E0B', pri: '#78725A', onPri: '#FFFFFF',
  sos: '#E3342F', ok: '#46C58E', warn: '#F2B54B', blue: '#6F9DFF', route: '#35C46E',
  ph: '#6B6655', // placeholder text: clearly dimmer than typed text
};
export type Colors = typeof light;

export const radius = { sm: 12, md: 14, lg: 16, xl: 18, pill: 99 };
export const space = (n: number) => n * 4;
// Lighter than before, to match the prototype's clean type: each name is one step lighter than its label.
export const font = { regular: 'Inter_400Regular', medium: 'Inter_500Medium', semibold: 'Inter_500Medium', bold: 'Inter_600SemiBold', black: 'Inter_700Bold' };

/** Wrap a screen in <ForceLight.Provider value> to keep it light whatever the setting (used by sign-in). */
export const ForceLight = createContext(false);

export function useTheme() {
  const system = useColorScheme();
  const pref = useAppearance();
  const forced = useContext(ForceLight);
  const isDark = !forced && (pref === 'system' ? system === 'dark' : pref === 'dark');
  return { c: isDark ? dark : light, dark: isDark };
}

export const carImages: Record<string, number> = {
  saver: require('../assets/cars/saver.webp'), economy: require('../assets/cars/economy.webp'), premium: require('../assets/cars/premium.webp'),
  business: require('../assets/cars/business.webp'), shuttle: require('../assets/cars/shuttle.webp'), exec: require('../assets/cars/exec.webp'),
  electric: require('../assets/cars/electric.webp'), dmc: require('../assets/cars/dmc.webp'), escort: require('../assets/cars/escort.webp'), parcel: require('../assets/cars/parcel.webp'),
  bike: require('../assets/cars/bike.webp'), bakkie: require('../assets/cars/bakkie.webp'), van: require('../assets/cars/van.webp'),
};

/** Booking list pictures: every vehicle at the same size and position in the same frame (prototype car/fuo/n/). */
export const listCarImages: Record<string, number> = {
  saver: require('../assets/cars/list/saver.webp'), economy: require('../assets/cars/list/economy.webp'), premium: require('../assets/cars/list/premium.webp'),
  business: require('../assets/cars/list/business.webp'), shuttle: require('../assets/cars/list/shuttle.webp'), exec: require('../assets/cars/list/exec.webp'),
  electric: require('../assets/cars/list/electric.webp'), dmc: require('../assets/cars/list/dmc.webp'), escort: require('../assets/cars/list/escort.webp'), parcel: require('../assets/cars/list/parcel.webp'),
  bike: require('../assets/cars/list/bike.webp'), bakkie: require('../assets/cars/list/bakkie.webp'), van: require('../assets/cars/list/van.webp'),
};
export const homeImages = {
  hero: require('../assets/hero_coast.webp'),
  heroShade: require('../assets/home/top-shade.png'), // darkens the top of the photo so the olive logo reads (as the prototype's .hmshade)
  getaway: require('../assets/home/gw_giraffe.webp'), services: require('../assets/home/svc_duo.webp'),
  plan: require('../assets/home/opt_plan.webp'), courier: require('../assets/home/opt_courier.webp'), someone: require('../assets/home/opt_someone.webp'),
  dmc: require('../assets/home/svc_dmc.webp'), exec: require('../assets/home/svc_exec.webp'), escort: require('../assets/home/svc_escort.webp'),
  women: require('../assets/home/svc_women.webp'), assist: require('../assets/home/svc_assist.webp'), pets: require('../assets/home/svc_pets.webp'),
  visa: require('../assets/home/visa.webp'),     // small Visa mark for Visa cards on the payment line
};
/** Parcel classes: the main button says "Choose …", not "Let's go with …". */
export const PARCEL = ['parcel', 'bike', 'bakkie', 'van'];
