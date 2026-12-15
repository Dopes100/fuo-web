/** FUO Women is only for women riders. The server refuses it too (trips/service.ts), this explains it before booking. */
import { Modal, Pressable, View } from 'react-native';
import type { Me } from './session';
import { radius, useTheme } from './theme';
import { T, Button } from './ui';

export const isWoman = (me: Me | null) => me?.gender === 'female';

export function WomenOnlyNotice({ open, onClose, name }: { open: boolean; onClose: () => void; name?: string }) {
  const { c } = useTheme();
  return (
    <Modal visible={open} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable onPress={onClose} style={{ flex: 1, backgroundColor: '#0009', justifyContent: 'flex-end' }}>
        <Pressable onPress={() => {}} style={{ backgroundColor: c.bg, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 22, paddingBottom: 36, gap: 10, alignItems: 'center' }}>
          <View style={{ width: 52, height: 52, borderRadius: radius.pill, backgroundColor: c.sos + '22', alignItems: 'center', justifyContent: 'center' }}>
            <T v="h2" color={c.sos}>!</T>
          </View>
          <T v="h2" style={{ textAlign: 'center' }}>FUO Women is for women only</T>
          <T v="sm" style={{ textAlign: 'center' }}>{`Sorry${name ? `, ${name}` : ''}. Your profile says you're male, so you can't request a FUO Women ride. This keeps the service safe for the women who use it.`}</T>
          <Button title="OK" onPress={onClose} style={{ alignSelf: 'stretch', marginTop: 8 }} />
        </Pressable>
      </Pressable>
    </Modal>
  );
}
