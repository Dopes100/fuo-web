/** One WebSocket per signed-in session; reconnects with back-off; authenticates with the first message. */
import { API_URL, accessToken } from './api';

type Listener = (ev: any) => void;
const listeners = new Set<Listener>();
let ws: WebSocket | null = null;
let stopped = true;
let backoff = 1000;

export function subscribe(f: Listener) { listeners.add(f); return () => { listeners.delete(f); }; }

export function connect() {
  stopped = false;
  const token = accessToken();
  if (!token || ws) return;
  ws = new WebSocket(API_URL.replace(/^http/, 'ws') + '/v1/ws');
  ws.onopen = () => { ws?.send(JSON.stringify({ type: 'auth', token })); backoff = 1000; };
  ws.onmessage = (m) => { try { const ev = JSON.parse(String(m.data)); listeners.forEach((f) => f(ev)); } catch {} };
  ws.onclose = () => { ws = null; if (!stopped) setTimeout(connect, (backoff = Math.min(backoff * 2, 30000))); };
}
export function disconnect() { stopped = true; ws?.close(); ws = null; }
export function send(ev: unknown) { if (ws?.readyState === 1) ws.send(JSON.stringify(ev)); }
