/**
 * Vehicle library photos (staff upload them in the console).
 * Shown only once a driver accepts: the photo of the driver's actual make, model and colour, with their
 * plate and the driver's own photo. The ride categories keep their own pictures.
 * No exact make + model + colour match means no photo: riders then see the details and plate only.
 */
import { Image, View } from 'react-native';
import { font, radius, useTheme } from './theme';
import { T } from './ui';

export type LibPhoto = { url: string; make: string; model: string; colour: string; painted?: boolean };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Yellow number plate, same look as the trip screen. */
export function Plate({ plate, small }: { plate: string; small?: boolean }) {
  return (
    <View style={{ backgroundColor: '#F7D27A', borderRadius: 7, paddingHorizontal: small ? 7 : 10, paddingVertical: small ? 3 : 5, borderWidth: 2, borderColor: '#25221B' }}>
      <T v={small ? 'sm' : 'h3'} color="#25221B" style={{ fontFamily: font.black, letterSpacing: 1 }}>{plate}</T>
    </View>
  );
}

/**
 * A library photo, optionally with the driver's plate on it.
 * painted: the photo was painted by computer from a white photo of the same model, so it is labelled a colour preview.
 */
export function CarPhoto({ url, label, plate, painted }: { url: string; label: string; plate?: string | null; painted?: boolean }) {
  const { c } = useTheme();
  return (
    <View style={{ borderRadius: radius.lg, overflow: 'hidden', backgroundColor: c.pan2 }}>
      <Image source={{ uri: url }} style={{ width: '100%', aspectRatio: 16 / 10 }} resizeMode="cover" accessibilityLabel={painted ? `${label}. Colour preview` : label} />
      {painted ? <View style={{ position: 'absolute', left: 10, top: 10, backgroundColor: 'rgba(20,18,14,0.62)', borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3 }}>
        <T v="xs" color="#fff" style={{ fontFamily: font.semibold }}>Colour preview</T></View> : null}
      {plate ? <View style={{ position: 'absolute', right: 10, bottom: 10 }}><Plate plate={plate} small /></View> : null}
    </View>
  );
}

/** The driver's face: their uploaded photo, or their initials until they add one. */
export function DriverFace({ url, name, size = 56 }: { url?: string | null; name: string; size?: number }) {
  const { c } = useTheme();
  const ini = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  return url
    ? <Image source={{ uri: url }} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: c.pan2 }} accessibilityLabel={`Photo of your driver, ${name}`} />
    : <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: c.pan2, alignItems: 'center', justifyContent: 'center' }} accessibilityLabel={`Your driver, ${name}`}>
        <T v="h3">{ini}</T></View>;
}

/** Small car photo for the driver card (the rider checks the car, colour and plate at a glance). */
export function CarThumb({ url, label, painted, width = 112 }: { url: string; label: string; painted?: boolean; width?: number }) {
  const { c } = useTheme();
  return (
    <View style={{ width, borderRadius: 10, overflow: 'hidden', backgroundColor: c.pan2 }}>
      <Image source={{ uri: url }} style={{ width: '100%', aspectRatio: 16 / 10 }} resizeMode="cover" accessibilityLabel={painted ? `${label}. Colour preview` : label} />
      {painted ? <View style={{ position: 'absolute', left: 4, top: 4, backgroundColor: 'rgba(20,18,14,0.62)', borderRadius: 999, paddingHorizontal: 5, paddingVertical: 1 }}>
        <T v="xs" color="#fff" style={{ fontSize: 9, lineHeight: 12 }}>Colour preview</T></View> : null}
    </View>
  );
}
