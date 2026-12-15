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

/**
 * The car on its own, with no box behind it: library photos are transparent cut-outs, so the car stands on a soft
 * shadow on the card. The "Colour preview" note for painted photos is shown as text next to it by the caller.
 */
export function CarCutout({ url, label, painted, width = 150 }: { url: string; label: string; painted?: boolean; width?: number }) {
  return (
    <View style={{ width, paddingBottom: 6 }}>
      {/* Soft ground shadow: two faint ellipses, so the car stands on the card instead of floating. */}
      <View pointerEvents="none" style={{ position: 'absolute', left: width * 0.08, right: width * 0.08, bottom: 6, height: 8, borderRadius: 999, backgroundColor: 'rgba(0,0,0,0.07)' }} />
      <View pointerEvents="none" style={{ position: 'absolute', left: width * 0.18, right: width * 0.18, bottom: 7, height: 5, borderRadius: 999, backgroundColor: 'rgba(0,0,0,0.12)' }} />
      <Image source={{ uri: url }} style={{ width: '100%', aspectRatio: 16 / 10 }} resizeMode="contain" accessibilityLabel={painted ? `${label}. Colour preview` : label} />
    </View>
  );
}

/** Kept for older screens: same as CarCutout. */
export const CarThumb = ({ width = 112, ...p }: { url: string; label: string; painted?: boolean; width?: number }) => <CarCutout width={width} {...p} />;

const CLASS: Record<string, string> = { saver: 'Saver', economy: 'Economy', premium: 'Premium', business: 'Business', exec: 'Executive Shuttle', shuttle: 'Shuttle', electric: 'Electric', dmc: 'Drive My Car', escort: 'VIP Escort' };

type CardDriver = { name: string; rating: number | null; vehicle: string; colour: string; plate: string; photoUrl?: string | null; photoPainted?: boolean; avatarUrl?: string | null };

/**
 * FUO's "who is coming" card, shown once a driver accepts: the car (cut-out) with the plate large beside it,
 * then the driver's face, name and rating. Approved by FUO is shown because a driver can only go online once
 * FUO staff have approved them and their documents.
 */
export function DriverCard({ d, rideClass }: { d: CardDriver; rideClass?: string }) {
  const { c } = useTheme();
  const car = `${d.colour} ${d.vehicle}`.trim();
  return (
    <View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
        {d.photoUrl ? <CarCutout url={d.photoUrl} label={`Your car: ${car}, plate ${d.plate}`} painted={d.photoPainted} /> : null}
        <View style={{ flex: 1, alignItems: d.photoUrl ? 'flex-end' : 'flex-start', gap: 3 }}>
          <Plate plate={d.plate} />
          <T v="h3" style={{ textAlign: d.photoUrl ? 'right' : 'left', marginTop: 4 }}>{car}</T>
          {rideClass && CLASS[rideClass] ? <T v="sm">{CLASS[rideClass]}</T> : null}
          {d.photoUrl && d.photoPainted ? <T v="xs">Colour preview</T> : null}
        </View>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 10, paddingTop: 10, borderTopWidth: 1, borderTopColor: c.line }}>
        <DriverFace url={d.avatarUrl} name={d.name} size={44} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <T v="h3" numberOfLines={1}>{d.name}</T>
          {d.rating ? <T v="sm">{`★ ${Number(d.rating).toFixed(2)}`}</T> : <T v="sm">New driver</T>}
        </View>
        <T v="xs" color={c.ok} style={{ fontFamily: font.semibold }}>✓ Approved by FUO</T>
      </View>
    </View>
  );
}
