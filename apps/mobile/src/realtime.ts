/** One WebSocket per signed-in session; reconnects with back-off; authenticates with the first message. */
import { API_URL, accessToken } from './api';

type Listener = (ev: any) => void;
const listeners = new Set<Listener>();
const statusListeners = new Set<(up: boolean) => void>();
let ws: WebSocket | null = null;
let stopped = true;
let backoff = 1000;
let up = false;
let wasDown = false;
let everUp = false;

export function subscribe(f: Listener) { listeners.add(f); return () => { listeners.delete(f); }; }
/** Connected or not, for the "No connection" banner. Called at once with the current state. */
export function onConnection(f: (up: boolean) => void) { statusListeners.add(f); f(up || !everUp); return () => { statusListeners.delete(f); }; }
export const isConnected = () => up;
function setUp(v: boolean) {
  if (v) everUp = true;
  if (v === up) return;
  up = v; statusListeners.forEach((f) => f(v));
  // Back after a drop: screens reload, because events sent while we were away were missed.
  if (v && wasDown) listeners.forEach((f) => f({ type: 'reconnected' }));
  if (!v) wasDown = true;
}

export function connect() {
  stopped = false;
  const token = accessToken();
  if (!token || ws) return;
  ws = new WebSocket(API_URL.replace(/^http/, 'ws') + '/v1/ws');
  ws.onopen = () => { ws?.send(JSON.stringify({ type: 'auth', token })); backoff = 1000; setUp(true); };
  ws.onmessage = (m) => { try { const ev = JSON.parse(String(m.data)); listeners.forEach((f) => f(ev)); } catch {} };
  ws.onclose = () => { ws = null; if (!stopped) { setUp(false); setTimeout(connect, (backoff = Math.min(backoff * 2, 30000))); } };
}
export function disconnect() { stopped = true; ws?.close(); ws = null; up = false; wasDown = false; }
/** Send over the WebSocket. Returns false when it is not open, so the caller can use HTTP instead. */
export function send(ev: unknown): boolean { if (ws?.readyState === 1) { ws.send(JSON.stringify(ev)); return true; } return false; }
