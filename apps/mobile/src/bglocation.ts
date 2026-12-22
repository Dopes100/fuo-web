/**
 * Driver location in the background.
 *
 * While a driver is online, FUO keeps sending the car's position even when the app is behind Google Maps or the
 * screen is off. Riders can then find the car, the trip stays tracked, and Route Lock does not mistake a hidden
 * app for a phone that went silent. Android shows a notice for as long as this runs (a foreground service); an
 * iPhone shows the location indicator. It stops when the driver goes offline, signs out, or closes the app.
 *
 * The task is defined when this file loads (index.js imports it before the screens), because the phone can start
 * the app in the background with no screen open.
 */
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { Platform } from 'react-native';
import { api, accessToken, loadTokens } from './api';
import { send } from './realtime';

export const DRIVER_LOCATION_TASK = 'fuo-driver-location';
const MIN_GAP_MS = 4000;               // at most one position every 4 s (an iPhone can report every second)
const ONLINE_CHECK_MS = 5 * 60 * 1000; // now and then, ask FUO whether this driver is still online
let lastSent = 0;
let lastCheck = 0;

export interface Fix { lat: number; lng: number; heading?: number; speedKmh?: number; accuracyM?: number }
export const toFix = (p: Location.LocationObject): Fix => ({
  lat: p.coords.latitude, lng: p.coords.longitude,
  heading: p.coords.heading != null && p.coords.heading >= 0 ? p.coords.heading : undefined,
  speedKmh: p.coords.speed != null && p.coords.speed >= 0 ? p.coords.speed * 3.6 : undefined,
  accuracyM: p.coords.accuracy ?? undefined,   // the server ignores fixes that are too rough or jump impossibly
});

/** Send one position: over the open WebSocket when there is one, otherwise by HTTP. */
export async function sendFix(fix: Fix) {
  if (send({ type: 'location', ...fix })) return;
  if (!accessToken()) await loadTokens();   // started in the background: no screen has loaded the tokens yet
  await api('POST', '/v1/driver/location', fix);
}

TaskManager.defineTask<{ locations?: Location.LocationObject[] }>(DRIVER_LOCATION_TASK, async ({ data, error }) => {
  const list = data?.locations;
  if (error || !list?.length) return;
  if (Date.now() - lastSent < MIN_GAP_MS) return;
  lastSent = Date.now();
  try {
    await sendFix(toFix(list[list.length - 1]));   // only the newest position of a batch
    if (Date.now() - lastCheck > ONLINE_CHECK_MS) {
      lastCheck = Date.now();
      const me = await api<{ online?: boolean }>('GET', '/v1/driver/me');
      if (!me?.online) await stopBackgroundLocation();
    }
  } catch (e) {
    // Signed out, or no longer allowed to drive: stop, so the notice does not stay up for nothing.
    const status = (e as { status?: number })?.status;
    if (status === 401 || status === 403) await stopBackgroundLocation();
  }
});

/** Can this phone and app build send location in the background? Never in the web preview. */
export async function backgroundAvailable(): Promise<boolean> {
  if (Platform.OS === 'web') return false;
  try { return (await TaskManager.isAvailableAsync()) && (await Location.isBackgroundLocationAvailableAsync()); }
  catch { return false; }
}

/** Has the driver allowed location "all the time"? */
export async function backgroundAllowed(): Promise<boolean> {
  if (!(await backgroundAvailable())) return false;
  try { return (await Location.getBackgroundPermissionsAsync()).status === 'granted'; } catch { return false; }
}

/** Ask the phone for "Allow all the time". Only call this after FUO's own explanation was shown and accepted. */
export async function askBackgroundPermission(): Promise<boolean> {
  if (!(await backgroundAvailable())) return false;
  try { return (await Location.requestBackgroundPermissionsAsync()).status === 'granted'; } catch { return false; }
}

/** Start sending in the background. False when it cannot run (not allowed, not available): use the screen's watch. */
export async function startBackgroundLocation(): Promise<boolean> {
  if (!(await backgroundAllowed())) { await stopBackgroundLocation(); return false; }   // "all the time" was switched off
  try {
    if (await Location.hasStartedLocationUpdatesAsync(DRIVER_LOCATION_TASK)) return true;
    lastCheck = Date.now();
    await Location.startLocationUpdatesAsync(DRIVER_LOCATION_TASK, {
      accuracy: Location.Accuracy.High,
      timeInterval: 5000,      // Android: about every 5 s
      distanceInterval: 0,     // also while parked, so dispatch still sees the car
      activityType: Location.ActivityType.AutomotiveNavigation,
      pausesUpdatesAutomatically: false,
      showsBackgroundLocationIndicator: true,
      foregroundService: {
        notificationTitle: 'FUO: you are online',
        notificationBody: 'Sharing your location so riders can find you. Go offline in FUO to stop.',
        notificationColor: '#78725A',
        killServiceOnDestroy: true,   // closing the app stops it; FUO then treats the driver as away
      },
    });
    return true;
  } catch { return false; }
}

export async function stopBackgroundLocation() {
  try {
    if (await Location.hasStartedLocationUpdatesAsync(DRIVER_LOCATION_TASK)) await Location.stopLocationUpdatesAsync(DRIVER_LOCATION_TASK);
  } catch { /* not running */ }
}

/** Is the background sender running right now? */
export async function backgroundRunning(): Promise<boolean> {
  if (Platform.OS === 'web') return false;
  try { return await Location.hasStartedLocationUpdatesAsync(DRIVER_LOCATION_TASK); } catch { return false; }
}
