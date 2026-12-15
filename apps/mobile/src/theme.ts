/**
 * FUO design tokens, copied from the prototype's CSS (index.html :root).
 * Do not invent new colours: add them here first, matching the prototype.
 */
import { useColorScheme } from 'react-native';

const light = {
  bg: '#EBEAE6', ink: '#25221B', mut: '#6A6555', pan: '#FAF9F6', pan2: '#F1EFEA', line: '#DEDBD2',
  brand: '#25221B', brand2: '#78725A', acc: '#78725A', onAcc: '#FFFFFF', top: '#25221B', pri: '#25221B', onPri: '#FFFFFF',
  sos: '#E3342F', ok: '#0E7A54', warn: '#985A00', blue: '#1F5FD6',
};
const dark: typeof light = {
  bg: '#161410', ink: '#EBEAE6', mut: '#A7A18B', pan: '#211E18', pan2: '#2B2821', line: '#38342A',
  brand: '#78725A', brand2: '#B5AD8B', acc: '#B5AD8B', onAcc: '#1D1B15', top: '#0F0E0B', pri: '#78725A', onPri: '#FFFFFF',
  sos: '#E3342F', ok: '#46C58E', warn: '#F2B54B', blue: '#6F9DFF',
};
export type Colors = typeof light;

export const radius = { sm: 12, md: 14, lg: 16, xl: 18, pill: 99 };
export const space = (n: number) => n * 4;
export const font = { regular: 'Inter_400Regular', medium: 'Inter_500Medium', semibold: 'Inter_600SemiBold', bold: 'Inter_700Bold', black: 'Inter_800ExtraBold' };

export function useTheme() {
  const scheme = useColorScheme();
  return { c: scheme === 'dark' ? dark : light, dark: scheme === 'dark' };
}

export const carImages: Record<string, number> = {
  saver: require('../assets/cars/saver.webp'), economy: require('../assets/cars/economy.webp'), premium: require('../assets/cars/premium.webp'),
  business: require('../assets/cars/business.webp'), shuttle: require('../assets/cars/shuttle.webp'), exec: require('../assets/cars/exec.webp'),
  electric: require('../assets/cars/electric.webp'), dmc: require('../assets/cars/dmc.webp'), escort: require('../assets/cars/escort.webp'), parcel: require('../assets/cars/parcel.webp'),
  bike: require('../assets/cars/bike.webp'), bakkie: require('../assets/cars/bakkie.webp'), van: require('../assets/cars/van.webp'),
};
