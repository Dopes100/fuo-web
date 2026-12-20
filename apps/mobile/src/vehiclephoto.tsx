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

/** The number plate as plain bold text: no background, no border. */
export function Plate({ plate, small }: { plate: string; small?: boolean }) {
  const { c } = useTheme();
  return (
    <View accessible accessibilityLabel={`Number plate ${plate}`}>
      <T v={small ? 'sm' : 'h3'} color={c.ink} style={{ fontFamily: font.bold, fontSize: small ? 14 : 17, letterSpacing: 1.6 }}>{plate}</T>
    </View>
  );
}

/** The driver's face: their uploaded photo, or their initials until they add one. */
export function DriverFace({ url, name, size = 56, approved }: { url?: string | null; name: string; size?: number; approved?: boolean }) {
  const { c } = useTheme();
  const ini = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  const face = url
    ? <Image source={{ uri: url }} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: c.pan2 }} accessibilityLabel={`Photo of your driver, ${name}`} />
    : <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: c.pan2, alignItems: 'center', justifyContent: 'center' }} accessibilityLabel={`Your driver, ${name}`}>
        <T v="h3">{ini}</T></View>;
  if (!approved) return face;
  // Small green tick: approved by FUO (a driver can only go online once staff have approved them and their documents).
  return (
    <View style={{ width: size, height: size }}>
      {face}
      <View accessibilityLabel="Approved by FUO" style={{ position: 'absolute', right: -2, bottom: -2, width: 20, height: 20, borderRadius: 10, backgroundColor: c.ok, borderWidth: 2.5, borderColor: c.pan, alignItems: 'center', justifyContent: 'center' }}>
        <T v="xs" color="#fff" style={{ fontSize: 10, lineHeight: 12, fontFamily: font.bold }}>✓</T></View>
    </View>
  );
}

/**
 * The car on its own, with nothing behind it: library photos are transparent cut-outs. The "Colour preview" note for painted photos is shown as text next to it by the caller.
 */
export function CarCutout({ url, label, painted, width = 150 }: { url: string; label: string; painted?: boolean; width?: number }) {
  return (
    <View style={{ width }}>
      <Image source={{ uri: url }} style={{ width: '100%', aspectRatio: 16 / 10 }} resizeMode="contain" accessibilityLabel={painted ? `${label}. Colour preview` : label} />
    </View>
  );
}

/** Kept for older screens: same as CarCutout. */
export const CarThumb = ({ width = 112, ...p }: { url: string; label: string; painted?: boolean; width?: number }) => <CarCutout width={width} {...p} />;

const CLASS: Record<string, string> = { saver: 'Saver', economy: 'Economy', premium: 'Premium', business: 'Business', exec: 'Executive Shuttle', shuttle: 'Shuttle', electric: 'Electric', dmc: 'Drive My Car', escort: 'VIP Escort' };

type CardDriver = { name: string; rating: number | null; vehicle: string; colour: string; plate: string; photoUrl?: string | null; photoPainted?: boolean; avatarUrl?: string | null; favourite?: boolean };

/**
 * FUO's "who is coming" card, shown once a driver accepts. One bordered card: the driver on the far left
 * (photo with an approved tick, name, rating, car), the car on the far right as a cut-out with no background,
 * and the plate as plain text under the car.
 */
export function DriverCard({ d, rideClass }: { d: CardDriver; rideClass?: string }) {
  const { c } = useTheme();
  const car = `${d.colour} ${d.vehicle}`.trim();
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      <View style={{ flex: 1, minWidth: 0, alignItems: 'flex-start', gap: 2 }}>
        <View style={{ marginBottom: 6 }}><DriverFace url={d.avatarUrl} name={d.name} size={52} approved /></View>
        <T v="h3" numberOfLines={1}>{d.name}</T>
        {d.favourite ? <T v="xs" color={c.acc}>♥ Favourite driver</T> : null}
        <T v="sm" color={c.ink}>{d.rating ? `★ ${Number(d.rating).toFixed(2)}` : 'New driver'}</T>
        <T v="sm">{car}</T>
        {rideClass && CLASS[rideClass] ? <T v="xs">{CLASS[rideClass]}</T> : null}
      </View>
      <View style={{ width: 148, alignItems: 'center', gap: 2 }}>
        {d.photoUrl ? <CarCutout url={d.photoUrl} label={`Your car: ${car}`} painted={d.photoPainted} width={148} /> : null}
        <Plate plate={d.plate} />
        {d.photoUrl && d.photoPainted ? <T v="xs">Colour preview</T> : null}
      </View>
    </View>
  );
}
