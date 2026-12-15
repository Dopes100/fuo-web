/**
 * Courier my package: "Are you sending or receiving?", then the other person's name and phone.
 * Sharing is always on (so a parcel can't be collected by the wrong car): when a driver accepts, the server
 * sends that person the driver's name, car, number plate, phone and a live tracking link (trips/share.ts).
 * The rider chooses only how: SMS, WhatsApp or both (default both).
 */
import { useEffect, useState } from 'react';
import { Linking, Modal, Pressable, ScrollView, Share as RNShare, View } from 'react-native';
import { radius, useTheme } from './theme';
import { T, Button, Input, Chip, Row, Card } from './ui';
import type { Trip } from './api';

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
