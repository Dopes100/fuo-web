/**
 * Push notifications: ask permission once signed in, get the Expo push token and register this phone with the API.
 * Needs a real phone and an EAS project id (app.json → extra.eas.projectId) — see docs/STATUS.md.
 */
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { api, device } from './api';

Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldPlaySound: true, shouldSetBadge: false, shouldShowBanner: true, shouldShowList: true }),
});

export async function registerForPush(): Promise<'registered' | 'denied' | 'unsupported'> {
  if (Platform.OS === 'web' || !Device.isDevice) return 'unsupported';
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('trips', { name: 'Trips and safety', importance: Notifications.AndroidImportance.HIGH });
  }
  let { status } = await Notifications.getPermissionsAsync();
  if (status !== 'granted') status = (await Notifications.requestPermissionsAsync()).status;
  if (status !== 'granted') return 'denied';
  const projectId = (Constants.expoConfig?.extra as any)?.eas?.projectId ?? Constants.easConfig?.projectId;
  if (!projectId) return 'unsupported';
  const token = (await Notifications.getExpoPushTokenAsync({ projectId })).data;
  await api('POST', '/v1/me/devices', { platform: device.platform, pushToken: token, label: Device.modelName ?? undefined });
  return 'registered';
}
