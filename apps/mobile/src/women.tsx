/**
 * FUO Women is for eligible, identity-verified women riders. The server decides eligibility (from verified ID data or a
 * confidential review, never from a face) and refuses ineligible bookings; this only explains it before booking.
 */
import { Modal, Pressable, View } from 'react-native';
import type { Me } from './session';
import { radius, useTheme } from './theme';
import { router } from 'expo-router';
import { T, Button } from './ui';

/** True only when the server says this rider can choose FUO Women now. */
export const isWoman = (me: Me | null) => (me?.women ? me.women.eligible : me?.gender === 'female' && !!me?.gender_verified);

export function WomenOnlyNotice({ open, onClose, name, me }: { open: boolean; onClose: () => void; name?: string; me?: Me | null }) {
  const { c } = useTheme();
  const reason = me?.women?.reason ?? (me?.gender === 'female' ? 'verify_first' : 'women_only');
  return (
    <Modal visible={open} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable onPress={onClose} style={{ flex: 1, backgroundColor: '#0009', justifyContent: 'flex-end' }}>
        <Pressable onPress={() => {}} style={{ backgroundColor: c.bg, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 22, paddingBottom: 36, gap: 10, alignItems: 'center' }}>
          <View style={{ width: 52, height: 52, borderRadius: radius.pill, backgroundColor: c.sos + '22', alignItems: 'center', justifyContent: 'center' }}>
            <T v="h2" color={c.sos}>!</T>
          </View>
          <T v="h2" style={{ textAlign: 'center' }}>{reason === 'verify_first' ? 'Verify to use FUO Women' : reason === 'market' ? 'Not available here yet' : reason === 'under_review' ? 'Your review is in progress' : 'FUO Women is for women riders'}</T>
          <T v="sm" style={{ textAlign: 'center' }}>{reason === 'verify_first' ? 'FUO Women matches verified women riders with verified women drivers. Verify your identity once to use it.'
            : reason === 'market' ? 'FUO Women is not available in your country yet. You can choose another ride; nothing changes in your booking.'
            : reason === 'under_review' ? 'We are reviewing your request confidentially and will let you know. You can choose another ride meanwhile.'
            : `Sorry${name ? `, ${name}` : ''}. FUO Women is for women riders, to keep it safe for the women who use it. If your details are wrong, you can ask for a confidential review.`}</T>
          {reason === 'verify_first' ? <Button title="Verify my identity" onPress={() => { onClose(); router.push('/verify-identity'); }} style={{ alignSelf: 'stretch', marginTop: 8 }} /> : null}
          {reason === 'women_only' ? <Button title="Ask for a confidential review" kind="ghost" onPress={() => { onClose(); router.push('/women-review'); }} style={{ alignSelf: 'stretch', marginTop: 8 }} /> : null}
          <Button title={reason === 'verify_first' ? 'Not now' : 'Choose another ride'} kind={reason === 'verify_first' ? 'ghost' : 'pri'} onPress={onClose} style={{ alignSelf: 'stretch', marginTop: 8 }} />
        </Pressable>
      </Pressable>
    </Modal>
  );
}
