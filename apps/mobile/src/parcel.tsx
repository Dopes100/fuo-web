/**
 * Courier my package: "Are you sending or receiving?", then the other person's name and phone.
 * Sharing is always on (so a parcel can't be collected by the wrong car): when a driver accepts, the server
 * sends that person the driver's name, car, number plate, phone and a live tracking link (trips/share.ts).
 * The rider chooses only how: SMS, WhatsApp or both (default both).
 */
import { useEffect, useState } from 'react';
import { Image, Linking, Modal, Pressable, ScrollView, Share as RNShare, View } from 'react-native';
import { radius, useTheme } from './theme';
import { T, Button, Input, Chip, Row, Card, Alert } from './ui';
import { api, type Trip } from './api';

export type Share = 'sms' | 'whatsapp';
export interface ParcelContact { role: 'sending' | 'receiving'; name: string; phone: string; share: Share[] }
export const parcelReady = (p: ParcelContact | null) => !!p && p.name.trim().length >= 2 && p.phone.replace(/\D/g, '').length >= 9;

export function ParcelSheet({ open, value, onSave, onClose }: { open: boolean; value: ParcelContact | null; onSave: (p: ParcelContact) => void; onClose: () => void }) {
  const { c } = useTheme();
  const [p, setP] = useState<ParcelContact>(value ?? { role: 'sending', name: '', phone: '', share: ['sms', 'whatsapp'] });
  useEffect(() => { if (open && value) setP(value); }, [open]);
  const sending = p.role === 'sending';
  const via = (k: 'sms' | 'whatsapp' | 'both') => setP({ ...p, share: k === 'both' ? ['sms', 'whatsapp'] : [k] });
  const both = p.share.length === 2;
  const who = sending ? 'receiver' : 'sender';

  const roleCard = (role: ParcelContact['role'], title: string, sub: string) => (
    <Pressable key={role} onPress={() => setP({ ...p, role })} accessibilityRole="button" accessibilityState={{ selected: p.role === role }}
      style={{ flex: 1, padding: 12, borderRadius: radius.md, borderWidth: 1.5, borderColor: p.role === role ? c.ink : c.line, backgroundColor: c.pan, gap: 3 }}>
      <T v="h3">{title}</T>
      <T v="xs">{sub}</T>
    </Pressable>
  );

  return (
    <Modal visible={open} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable onPress={onClose} style={{ flex: 1, backgroundColor: '#0009', justifyContent: 'flex-end' }}>
        <Pressable onPress={() => {}} style={{ backgroundColor: c.bg, borderTopLeftRadius: 24, borderTopRightRadius: 24, maxHeight: '92%' }}>
          <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 34, gap: 12 }} keyboardShouldPersistTaps="handled">
            <T v="h2">Courier my package</T>
            <T v="sm">Are you sending or receiving?</T>
            <Row style={{ gap: 8 }}>
              {roleCard('sending', 'Sending', 'I hand it to the driver')}
              {roleCard('receiving', 'Receiving', 'Someone sends it to me')}
            </Row>
            <T v="ey">{sending ? 'Who is receiving it?' : 'Who is sending it?'}</T>
            <Input placeholder={`The ${who}'s name`} value={p.name} onChangeText={(name) => setP({ ...p, name })} />
            <Input placeholder={`The ${who}'s phone number`} keyboardType="phone-pad" value={p.phone} onChangeText={(phone) => setP({ ...p, phone })} />
            <T v="ey">Send the tracking link by</T>
            <Row style={{ gap: 6 }}>
              <Chip label="SMS" on={!both && p.share[0] === 'sms'} onPress={() => via('sms')} />
              <Chip label="WhatsApp" on={!both && p.share[0] === 'whatsapp'} onPress={() => via('whatsapp')} />
              <Chip label="Both" on={both} onPress={() => via('both')} />
            </Row>
            <View style={{ backgroundColor: c.pan2, borderRadius: radius.md, padding: 12, gap: 4 }}>
              <T v="sm" color={c.ink}>{`Shared automatically with the ${who}`}</T>
              <T v="xs">{sending
                ? 'When a driver accepts, they get the driver\'s name, car, number plate and phone, and a live link to track the parcel. The driver gets their number too, so they can call each other.'
                : 'When a driver accepts, they get the driver\'s name, car, number plate and phone, so they only hand the parcel to that car. The driver gets their number too. You can track the trip in the app.'}</T>
              <T v="xs">This can't be turned off. It stops the parcel being handed to the wrong person.</T>
            </View>
            <Button title="Done" disabled={!parcelReady(p)} onPress={() => onSave({ ...p, name: p.name.trim(), phone: p.phone.trim() })} />
            <Button title="Cancel" kind="ghost" onPress={onClose} />
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const viaText = (share: Share[]) => (share.length === 2 ? 'SMS and WhatsApp' : share[0] === 'whatsapp' ? 'WhatsApp' : 'SMS');

/** On the trip screen: who the parcel goes to / comes from (or who is riding), with Call. For the driver too. */
export function TripContactCard({ t, as }: { t: Trip; as: 'rider' | 'driver' }) {
  const { c } = useTheme();
  const pc = t.parcel, bf = t.bookedFor;
  if (!pc && !bf) return null;
  const name = pc?.name ?? bf!.name, phone = pc?.phone ?? bf!.phone;
  const matched = !['requested', 'offered', 'scheduled', 'no_driver', 'cancelled'].includes(t.status);
  const label = pc
    ? as === 'driver' ? (pc.role === 'sending' ? 'Receiver' : 'Sender (collect from)') : (pc.role === 'sending' ? 'Sending to' : 'Receiving from')
    : as === 'driver' ? 'Passenger' : 'Riding';
  const note = as === 'driver'
    ? (pc ? (pc.role === 'sending' ? 'Call them when you are close to drop-off.' : 'Call them when you are close to collect.') : 'They were booked by someone else. Ask for their PIN.')
    : matched
      ? `We sent ${name.split(' ')[0]} the driver, car, number plate and tracking link${pc ? ` by ${viaText(pc.share)}` : ' and PIN by SMS'}.`
      : `${name.split(' ')[0]} gets the driver, car, number plate and tracking link${pc ? ` by ${viaText(pc.share)}` : ' and PIN by SMS'} as soon as a driver accepts.`;
  return (
    <Card>
      <T v="ey">{label}</T>
      <Row style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <View style={{ flex: 1 }}><T v="h3">{name}</T><T v="xs">{phone}</T></View>
        <Chip label="Call" onPress={() => Linking.openURL(`tel:${phone}`)} />
      </Row>
      <T v="xs">{note}</T>
      {as === 'rider' && t.trackUrl && matched ? (
        <Row style={{ gap: 6 }}>
          <Chip label="Share the link again" onPress={() => RNShare.share({ message: `Track it live on FUO: ${t.trackUrl}` })} />
          <Chip label="Open tracking page" onPress={() => Linking.openURL(t.trackUrl!)} />
        </Row>
      ) : null}
    </Card>
  );
}

const securityText = (s: 'control_room' | 'recovery') => s === 'recovery'
  ? 'The parcel is over 30 minutes late. FUO security is tracking the driver and a response unit has been sent.'
  : "The driver didn't answer FUO's check-in. The control room is tracking the car and calling the driver.";

/** Rider's trip screen: the parcel photo to confirm, the drop-off code (when receiving), and late/security status. */
export function ParcelCheckCard({ t, onChange }: { t: Trip; onChange: () => void }) {
  const { c } = useTheme();
  const [busy, setBusy] = useState(false);
  const pc = t.parcelCheck, role = t.parcel?.role;
  if (!pc || !role || t.status === 'cancelled') return null;
  const check = async (ok: boolean) => { setBusy(true); try { await api('POST', `/v1/trips/${t.id}/parcel-check`, { ok }); onChange(); } finally { setBusy(false); } };
  return (
    <>
      {pc.security ? (
        <View style={{ backgroundColor: c.sos + '1f', borderRadius: radius.md, borderLeftWidth: 3, borderLeftColor: c.sos, padding: 12, gap: 4 }}>
          <T v="h3">FUO security is following your parcel</T>
          <T v="xs">{securityText(pc.security)}</T>
        </View>
      ) : pc.late ? (
        <Card><T v="h3">Running late</T><T v="xs">FUO has asked the driver to check in. If they don't answer, our security team steps in.</T></Card>
      ) : null}
      {pc.deliveryCode && t.status !== 'completed' ? (
        <Card style={{ alignItems: 'center' }}>
          <T v="ey">Your drop-off code</T>
          <T v="h1" style={{ fontSize: 40, letterSpacing: 10 }}>{pc.deliveryCode}</T>
          <T v="xs" style={{ textAlign: 'center' }}>Check the parcel first, then give this code to the driver. The delivery can't finish without it.</T>
        </Card>
      ) : null}
      {pc.pickupPhoto ? (
        <Card>
          <T v="ey">Parcel photo at pickup</T>
          <Image source={{ uri: pc.pickupPhoto.url }} accessibilityLabel="Parcel photo" style={{ width: '100%', height: 180, borderRadius: radius.md, backgroundColor: c.pan2 }} resizeMode="cover" />
          {role === 'sending' && !pc.handover ? (
            <>
              <T v="sm">Is this the parcel you handed over?</T>
              <Row style={{ gap: 8 }}>
                <Button title="Yes, that's my parcel" style={{ flex: 1 }} busy={busy} onPress={() => check(true)} />
                <Button title="No" kind="sos" style={{ flex: 0 }} busy={busy} onPress={() => check(false)} />
              </Row>
            </>
          ) : pc.handover ? (
            <T v="xs">{pc.handover.ok ? `${pc.handover.by === 'rider' ? 'You' : t.parcel!.name.split(' ')[0]} confirmed this is the parcel.` : 'Marked as NOT the parcel. FUO\'s control room is checking with the driver.'}</T>
          ) : <T v="xs">{`${t.parcel!.name.split(' ')[0]} can check this photo on their tracking link.`}</T>}
        </Card>
      ) : ['accepted', 'arrived'].includes(t.status) ? (
        <T v="xs">The driver photographs the parcel at pickup. You'll see the photo here to confirm it.</T>
      ) : null}
    </>
  );
}

/** Driver screen: parcel photo at pickup and at the door, "Are you still OK?", and the drop-off code to finish. */
export function DriverParcelCard({ t, code, setCode, takePhoto, onStillOk }: {
  t: Trip; code: string; setCode: (s: string) => void; takePhoto: (stage: 'before' | 'after') => void; onStillOk: (note?: string) => void;
}) {
  const { c } = useTheme();
  const pc = t.parcelCheck;
  if (!pc || !t.parcel) return null;
  const pickup = ['accepted', 'arrived'].includes(t.status), moving = t.status === 'in_progress';
  const who = t.parcel.role === 'sending' ? `the receiver (${t.parcel.name.split(' ')[0]})` : 'the rider';
  return (
    <>
      {moving && pc.stillOkAsked ? (
        <View style={{ backgroundColor: c.sos + '1f', borderRadius: radius.md, borderLeftWidth: 3, borderLeftColor: c.sos, padding: 12, gap: 8 }}>
          <T v="h3">Are you still OK?</T>
          <T v="xs">This delivery is late. Answer within 5 minutes or FUO security will call you and track the car.</T>
          <Button title="I'm OK, still on my way" onPress={() => onStillOk()} />
          <Row style={{ gap: 6, flexWrap: 'wrap' }}>{['Traffic', "Can't find the address", 'Receiver not answering'].map((n) => <Chip key={n} label={n} onPress={() => onStillOk(n)} />)}</Row>
        </View>
      ) : null}
      {moving && pc.security ? <Alert tone="sos" title="FUO security is following this delivery">{securityText(pc.security)}</Alert> : null}
      {pickup || moving ? (
        <Card>
          <T v="ey">Parcel</T>
          {pickup ? (
            <>
              <T v="xs">Take a clear photo of the parcel before you start. The sender sees it to confirm it's theirs.</T>
              <Button kind={pc.pickupPhoto ? 'ghost' : 'pri'} title={pc.pickupPhoto ? '✓ Photo taken · retake' : 'Take parcel photo'} onPress={() => takePhoto('before')} />
            </>
          ) : (
            <>
              {pc.handover && !pc.handover.ok ? <Alert tone="sos" title="The sender says this is not their parcel">FUO's control room will call you. Do not hand it over.</Alert> : null}
              <T v="xs">{`At the door: photograph the parcel, then ask ${who} for the 4-digit drop-off code. You can't finish without it.`}</T>
              <Button kind={pc.dropoffPhoto ? 'ghost' : 'pri'} title={pc.dropoffPhoto ? '✓ Drop-off photo taken' : 'Take drop-off photo'} onPress={() => takePhoto('after')} />
              <Input label="Drop-off code" keyboardType="number-pad" maxLength={4} value={code} onChangeText={setCode} placeholder="••••" />
              {pc.codeLocked ? <T v="xs" color={c.sos}>Too many wrong codes. Call FUO support.</T> : null}
            </>
          )}
        </Card>
      ) : null}
    </>
  );
}
