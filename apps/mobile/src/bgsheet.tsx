/**
 * FUO's own explanation before the phone asks for location "all the time". Android and Google Play require it to be
 * shown first, in the app, saying what is collected, when, and why. The driver can say no and still drive; then
 * FUO only sends the location while the app is open.
 */
import { Modal, Platform, Pressable, View } from 'react-native';
import { useTheme } from './theme';
import { Button, T } from './ui';

export function BackgroundLocationSheet({ onAllow, onNotNow }: { onAllow: () => void; onNotNow: () => void }) {
  const { c } = useTheme();
  const item = (title: string, body: string) => (
    <View style={{ paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: c.line, gap: 3 }}>
      <T v="body" style={{ fontWeight: '600' }}>{title}</T>
      <T v="sm" color={c.mut}>{body}</T>
    </View>
  );
  return (
    <Modal transparent visible animationType="slide" onRequestClose={onNotNow} statusBarTranslucent>
      <Pressable onPress={onNotNow} accessibilityLabel="Not now" style={{ flex: 1, backgroundColor: '#0008' }} />
      <View accessibilityViewIsModal style={{ backgroundColor: c.pan, borderTopLeftRadius: 26, borderTopRightRadius: 26, paddingHorizontal: 20, paddingTop: 12, paddingBottom: 30 }}>
        <View style={{ alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: c.line, marginBottom: 12 }} />
        <T v="h3">Location while you are online</T>
        {item('What FUO uses', 'Your phone’s location, while you are online as a driver. This includes when FUO is closed or in the background, for example while you navigate with Google Maps.')}
        {item('Why', 'So riders can find you, your trips stay tracked, and Route Lock and SOS can protect you and your rider.')}
        {item('When it stops', 'As soon as you go offline or sign out. A notice stays on your phone for as long as it runs.')}
        <T v="sm" color={c.mut} style={{ marginTop: 10 }}>{`On the next screen, choose “${Platform.OS === 'ios' ? 'Change to Always Allow' : 'Allow all the time'}”.`}</T>
        <Button title="Continue" onPress={onAllow} style={{ marginTop: 14 }} />
        <Button title="Not now" kind="ghost" onPress={onNotNow} style={{ marginTop: 6 }} />
      </View>
    </Modal>
  );
}
