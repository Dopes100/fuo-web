/**
 * FUO API client. Tokens live in the device keychain (expo-secure-store), never in plain storage.
 * The access token is refreshed automatically when it expires.
 */
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

export const API_URL: string = process.env.EXPO_PUBLIC_API_URL ?? (Constants.expoConfig?.extra as any)?.apiUrl ?? 'http://localhost:8080';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message); }
}

// Phones: tokens in the iOS Keychain / Android Keystore. Browser preview only: localStorage.
export const store = Platform.OS === 'web'
  ? { get: async (k: string) => globalThis.localStorage?.getItem(k) ?? null, set: async (k: string, v: string) => globalThis.localStorage?.setItem(k, v), del: async (k: string) => globalThis.localStorage?.removeItem(k) }
  : { get: (k: string) => SecureStore.getItemAsync(k), set: (k: string, v: string) => SecureStore.setItemAsync(k, v), del: (k: string) => SecureStore.deleteItemAsync(k) };

let access: string | null = null;
let refreshing: Promise<'ok' | 'rejected' | 'unreachable'> | null = null;
let onSignedOut: () => void = () => {};
export const setSignedOutHandler = (f: () => void) => { onSignedOut = f; };
export const accessToken = () => access;

export async function loadTokens() {
  access = await store.get('fuo.access');
  return !!(await store.get('fuo.refresh'));
}
export async function saveTokens(a: string, r: string) {
  access = a;
  await store.set('fuo.access', a);
  await store.set('fuo.refresh', r);
}
export async function clearTokens() {
  access = null;
  await store.del('fuo.access');
  await store.del('fuo.refresh');
}

/** Wait at most this long for the server: on a weak signal a request can otherwise hang for minutes. */
const TIMEOUT_MS = 30000;
async function timedFetch(url: string, init: RequestInit): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try { return await fetch(url, { ...init, signal: ctl.signal }); } finally { clearTimeout(timer); }
}

/** ok: new tokens saved. rejected: the server refused the refresh token, so the phone is signed out.
 *  unreachable: no answer or a server error; keep the tokens and try again later. */
type RefreshResult = 'ok' | 'rejected' | 'unreachable';
async function refresh(): Promise<RefreshResult> {
  const rt = await store.get('fuo.refresh');
  if (!rt) return 'rejected';
  let res: Response;
  try {
    res = await timedFetch(`${API_URL}/v1/auth/refresh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refreshToken: rt }) });
  } catch { return 'unreachable'; }
  // Only a clear refusal signs the phone out. A busy or failing server, or a lost answer, must not.
  if (res.status === 400 || res.status === 401 || res.status === 403) { await clearTokens(); return 'rejected'; }
  if (!res.ok) return 'unreachable';
  const j = await res.json().catch(() => null);
  if (!j?.accessToken || !j?.refreshToken) return 'unreachable';
  await saveTokens(j.accessToken, j.refreshToken);
  return 'ok';
}
/** One refresh at a time: two at once would make the server see the same refresh token twice. */
function refreshOnce(): Promise<RefreshResult> {
  refreshing ??= refresh().finally(() => { refreshing = null; });
  return refreshing;
}

/** Get new tokens now, e.g. after the account gains the driver role (roles live in the access token). */
export const refreshNow = async () => (await refreshOnce()) === 'ok';

/** The live connection refused this access token (expired, or the server ended this sign-in): renew it as an API call
 *  would. Signs the phone out when the server refuses the refresh too; true when there is a new token to connect with. */
export async function renewAfterRefusal(): Promise<boolean> {
  const r = await refreshOnce();
  if (r === 'rejected') onSignedOut();
  return r === 'ok';
}

/** Network state seen by API calls: a request that cannot reach the server at all means the phone is offline. */
let netOk = true;
const netListeners = new Set<(ok: boolean) => void>();
export function onNetwork(f: (ok: boolean) => void) { netListeners.add(f); f(netOk); return () => { netListeners.delete(f); }; }
function setNet(ok: boolean) { if (ok !== netOk) { netOk = ok; netListeners.forEach((f) => f(ok)); } }

export async function api<T = any>(method: string, path: string, body?: unknown, retry = true): Promise<T> {
  let res: Response;
  try {
    res = await timedFetch(`${API_URL}${path}`, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(access ? { authorization: `Bearer ${access}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    setNet(false);
    if ((e as Error)?.name === 'AbortError') throw new ApiError(0, 'offline', 'The connection is too slow. Check your signal and try again.');
    throw new ApiError(0, 'offline', 'No connection. Check your signal and try again.');
  }
  setNet(true);
  if (res.status === 401 && retry && path !== '/v1/auth/refresh') {
    const r = await refreshOnce();
    if (r === 'ok') return api<T>(method, path, body, false);
    if (r === 'unreachable') throw new ApiError(0, 'offline', 'FUO could not be reached. Check your signal and try again.');
    onSignedOut();
  }
  if (res.status === 204) return undefined as T;
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, j?.error?.code ?? 'error', j?.error?.message ?? 'Something went wrong', j?.error?.details);
  return j as T;
}

export const device = { platform: Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'web' } as const;
/**
 * This app install: a random id kept on the phone. Apple/Google sign-in from an install the account has not used
 * before asks for the SMS code too (server: auth/service.ts socialSignIn).
 */
export async function deviceInfo() {
  let id = await store.get('fuo.install').catch(() => null);
  if (!id || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
    id = Crypto.randomUUID().replace(/-/g, '');
    await store.set('fuo.install', id).catch(() => {});
  }
  return { ...device, installId: id };
}

// ---- Types returned by the API (subset used by the app) ----
export interface Stop { lat: number; lng: number; address: string }
export interface Quote {
  quoteId: string; rideClass: string; name: string; pax: number; distanceM: number; durationS: number; totalCents: number; fareCents: number;
  waitingFeeCents: number; fixed: boolean; lines: { code: string; label: string; cents: number }[];
  commission: { platformFeeBps: number; platformFeeCents: number; driverCents: number };
  safety: { pickupZone: 'red' | 'amber' | 'green'; pickupZoneLabel?: string; routeCrossesHotspots: string[] };
  /** The temporary hold placed before a driver is found, and FUO's wording for it. */
  holdCents?: number; holdNotice?: string;
  /** Upfront price from the server's pricing engine: valid until expiresAt (120 s), locked once booked. */
  expiresAt?: string; currency?: string;
  /** Set by the server only; the app shows demandNote as one quiet line, never a multiplier. */
  highDemand?: boolean; demandNote?: string | null;
  /** Pickup estimate from real, free drivers nearby; null when none is online near the pickup. */
  pickupEtaS?: number | null;
}
export type TripStatus = 'pending_provider' | 'scheduled' | 'requested' | 'offered' | 'accepted' | 'arrived' | 'in_progress' | 'completed' | 'cancelled' | 'no_driver';
/** What the rider told FUO the driver should know (blind, guide dog, deaf), with what to do. */
export interface RiderNeeds { blind?: boolean; guideDog?: boolean; hearing?: boolean; tips: string[] }
/** Route lock: a road the rider can choose; the car must keep to the chosen one. */
export type RouteChoice = 'fastest' | 'medium' | 'slowest';
export interface RouteOption { choice: RouteChoice; label: string; distanceM: number; durationS: number; line?: [number, number][]; provider: string; approximate: boolean }
export interface RouteLock {
  choice: RouteChoice; label: string; /** Withheld from the driver until the rider's PIN. */ line?: [number, number][]; options: RouteOption[]; durationS: number | null; distanceM: number | null; approximate: boolean;
  /** Rider only: the server's watch. "checking" = "Is everything OK?" is open until expiresAt. */
  watch?: { state: 'ok' | 'off' | 'checking' | 'confirmed' | 'sos'; expiresAt: string | null; offM: number | null };
  /** Driver only. */
  warning?: string;
}
export interface Trip {
  /** FUO payment status (hold, capture, paid, released, refunded…) and the 3-D Secure step when the bank asks for it. */
  paymentStatus?: string | null; holdCents?: number | null; paymentAction?: { holdId: string; url: string | null } | null;
  /** Driver lateness (rider only, while the driver is on the way). canSwap: the rider may ask for another driver. */
  late?: { dueAt: string; lateByS: number; canSwap: boolean; graceS: number; autoS: number } | null;
  /** Payment of a finished trip; status 'failed' means the rider must pay again with another card or the wallet. */
  payment?: { status: string; reason: string | null; failedMethodId?: string | null } | null;
  /** The driver's GPS has been poor for a while: their dot on the map is approximate. */
  gpsPoor?: boolean;
  routeLock?: RouteLock | null;
  /** Founding Riders reward credit set aside for this ride and what it paid once settled (rider only; never sent to the driver). */
  reward?: { reservedCents: number; usedCents: number };
  /** Rider only: how this trip is paid, e.g. "Visa •••• 4242". All stops in order (pickup first, drop-off last). */
  paidWith?: string; stops?: { seq: number; address: string }[] | number;
  riderNeeds?: RiderNeeds | null; languages?: { rider: string; driver: string | null };
  id: string; ref: string; status: TripStatus; rideClass: string; pin?: string; fareCents: number; waitingFeeCents: number; tipCents: number; platformFeeBps: number;
  pickup: Stop; dropoff: Partial<Stop> & { area?: string }; distanceM: number;
  /** favourite: the rider saved this driver as a favourite (rider's view only). */
  driver: { id: string; name: string; rating: number | null; vehicle: string; colour: string; plate: string; photoUrl?: string | null; photoPainted?: boolean; avatarUrl?: string | null; favourite?: boolean } | null;
  rider?: { name: string };
  /** FUO VIP Escort & Protection: the choices, the provider's decision and the approving company. */
  vip?: any;
  /** Deliveries: the receiver (rider sending) or sender (rider receiving). */
  parcel?: { role: 'sending' | 'receiving'; name: string; phone: string; share: ('sms' | 'whatsapp')[] } | null;
  bookedFor?: { name: string; phone: string } | null;
  /** Rider only: the public tracking page shared with the receiver/sender or passenger. */
  trackUrl?: string;
  /** Deliveries: photos, the sender's check, the drop-off code (rider receiving only) and the late-delivery watch. */
  /** Cancellation: the fee charged (cents) and, while a driver is on the way or waiting, the fee rules with their deadlines. */
  cancelFeeCents?: number; cancelReason?: string | null;
  /** Rider-driver chat: open during the trip, 24 h after it, and while a lost item is being returned. */
  chatOpen?: boolean; discountCents?: number; promoCode?: string | null; acceptedAt?: string | null; arrivedAt?: string | null;
  cancelPolicy?: { feeCents: number; freeUntil: string | null; noShowAfter: string | null } | null;
  parcelCheck?: {
    pickupPhoto: { at: string; url: string } | null; dropoffPhoto: { at: string; url: string | null } | null;
    handover: { ok: boolean; by: 'rider' | 'sender'; at: string } | null; deliveryCode?: string; codeLocked: boolean;
    dueAt: string | null; late: boolean; stillOkAsked: boolean; security: 'control_room' | 'recovery' | null;
  } | null;
}
export interface Offer { id: string; trip_id: string; expires_at: string; distance_m: number; eta_s: number; /** The rider saved this driver as a favourite. */ favourite?: boolean; ride_class: string; pax: number; fare_cents: number; waiting_fee_cents: number; platform_fee_bps: number; pickup_address: string; riderNeeds?: RiderNeeds | null; launchOffer?: { feeBps: number; rideNumber: number; rides: number } | null;
  /** Worked out by the server before the driver accepts: fare minus commission, plus the waiting fee (tips and tolls come on top). */
  earnings?: { estimatedCents: number; commissionBps: number; commissionCents: number };
  /** All a driver sees about the rider. Never date of birth, ID, gender or verification details. */
  rider?: RiderCard }
export interface RiderCard { firstName: string; photoUrl: string | null; rating: number | null; completedRides: number; identityVerified: boolean }
