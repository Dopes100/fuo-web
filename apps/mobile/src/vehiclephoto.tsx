/**
 * Vehicle library photos (staff upload them in the console).
 * - Booking: the example car for the chosen class (e.g. Saver → grey VW Polo Vivo).
 * - Trip: the photo of the driver's actual make, model and colour, with their plate.
 * No exact make + model + colour match means no photo: riders then see the details and plate only.
 */
import { useEffect, useState } from 'react';
import { Image, View } from 'react-native';
import { api } from './api';
import { font, radius, useTheme } from './theme';
import { T, Card } from './ui';

export type LibPhoto = { url: string; make: string; model: string; colour: string; painted?: boolean };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

let classCache: Record<string, LibPhoto> | null = null;
/** Example photo per ride class. Loaded once per app session. */
export function useClassPhotos() {
  const [p, setP] = useState<Record<string, LibPhoto>>(classCache ?? {});
  useEffect(() => {
    if (classCache) return;
    api<Record<string, LibPhoto>>('GET', '/v1/vehicle-library/classes').then((r) => { classCache = r; setP(r); }).catch(() => {});
  }, []);
  return p;
}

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

/** Booking: what the chosen class looks like. */
export function ClassPhotoCard({ photo, className }: { photo?: LibPhoto | null; className: string }) {
  if (!photo) return null;
  const what = `${cap(photo.colour)} ${photo.make} ${photo.model}`;
  return (
    <Card style={{ gap: 8 }}>
      <CarPhoto url={photo.url} label={`Example car for ${className}: ${what}`} painted={photo.painted} />
      <T v="sm">{`${className}: cars like this ${what}. You’ll see your driver’s own car, colour and number plate as soon as they accept.`}</T>
    </Card>
  );
}
