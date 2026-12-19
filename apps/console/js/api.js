// Talks to the FUO API. Tokens live in sessionStorage only (cleared when the tab closes).
export const BASE = String(window.FUO_API_URL || 'http://localhost:8080').replace(/\/+$/, '');
const KEY = 'fuo-console-session';

export class ApiError extends Error {
  constructor(status, code, message, details) { super(message); this.status = status; this.code = code; this.details = details; }
}

let session = null;
try { session = JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch { session = null; }
const listeners = new Set();

function save(s) {
  session = s;
  if (s) sessionStorage.setItem(KEY, JSON.stringify(s)); else sessionStorage.removeItem(KEY);
}
export const getSession = () => session;
export const onSignOut = (fn) => listeners.add(fn);

function fromTokens(t) {
  return { accessToken: t.accessToken, refreshToken: t.refreshToken, roles: t.roles || [], expiresAt: Date.now() + (t.expiresInS || 900) * 1000 };
}

async function parse(res) {
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  if (!res.ok) {
    const e = data && data.error;
    const msg = (e && e.message) || (res.status === 429 ? 'Too many attempts. Wait a minute and try again.' : `The server answered ${res.status}.`);
    throw new ApiError(res.status, (e && e.code) || `http_${res.status}`, msg, e && e.details);
  }
  return data;
}

async function raw(path, { method = 'GET', body, token, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  if (token) h.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(0, 'network', `Can't reach the FUO server at ${BASE}. Check your connection.`);
  }
  return res;
}

export async function signIn(email, password) {
  const t = await parse(await raw('/v1/auth/password/login', { method: 'POST', body: { email, password } }));
  save(fromTokens(t));
  return session;
}

let refreshing = null;
export function refresh() {
  if (!session?.refreshToken) return Promise.reject(new ApiError(401, 'signed_out', 'Please sign in again.'));
  if (!refreshing) {
    refreshing = (async () => {
      try {
        const t = await parse(await raw('/v1/auth/refresh', { method: 'POST', body: { refreshToken: session.refreshToken } }));
        save(fromTokens(t));
        return session;
      } catch (e) {
        if (e.status === 401 || e.status === 400 || e.status === 403) expire();
        throw e;
      } finally { refreshing = null; }
    })();
  }
  return refreshing;
}

function expire() {
  save(null);
  for (const fn of listeners) fn('expired');
}

export async function signOut() {
  const s = session;
  save(null);
  if (s) { try { await raw('/v1/auth/logout', { method: 'POST', token: s.accessToken }); } catch { /* already signed out */ } }
  for (const fn of listeners) fn('signed_out');
}

/** A fresh access token (refreshes it if it runs out within 30 seconds). */
export async function token() {
  if (!session) throw new ApiError(401, 'signed_out', 'Please sign in again.');
  if (session.expiresAt - Date.now() < 30_000) await refresh();
  return session.accessToken;
}

async function authed(path, opts = {}) {
  let res = await raw(path, { ...opts, token: await token() });
  if (res.status === 401 && session) {
    await refresh();
    res = await raw(path, { ...opts, token: session.accessToken });
    if (res.status === 401) { expire(); }
  }
  return res;
}

/** Approval code by SMS (step-up): the console shell shows the code dialog and returns a one-time token, or null. */
let approve = null;
export const onStepUp = (fn) => { approve = fn; };

export async function api(path, opts = {}) {
  try { return await parse(await authed(path, opts)); } catch (e) {
    // Sensitive actions (granting a staff role, large refunds and payouts, commission, payout accounts, disputes) need
    // a code sent by SMS to the staff member's own phone. Ask for it, then send the same request once more.
    if (e.code !== 'step_up_required' || !approve || opts.approved) throw e;
    const t = await approve(e.details && e.details.action);
    if (!t) throw new ApiError(403, 'step_up_cancelled', 'Cancelled. Nothing was changed.');
    return parse(await authed(path, { ...opts, approved: true, headers: { ...(opts.headers || {}), 'x-fuo-step-up': t } }));
  }
}
export const get = (path) => api(path);
export const post = (path, body = {}) => api(path, { method: 'POST', body });
export const put = (path, body = {}) => api(path, { method: 'PUT', body });
export const del = (path) => api(path, { method: 'DELETE' });

/** Fetch a file with the auth header and save it as a download. */
export async function download(path, filename) {
  const res = await authed(path);
  if (!res.ok) await parse(res);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Signed, short-lived link to view an uploaded file. Throws a plain-English error when the file can't be opened. */
export async function fileLink(key) {
  if (!key) throw new ApiError(404, 'no_file', 'No file was uploaded.');
  try {
    const r = await post('/v1/uploads/download', { key });
    return r.url;
  } catch (e) {
    if (e.status === 400 || e.status === 404) throw new ApiError(e.status, 'file_unavailable', 'This file is not available (it may be a demo record or was never uploaded).');
    throw e;
  }
}

/**
 * Load an uploaded file into this page (for <img>). The API's local file store answers with
 * Cross-Origin-Resource-Policy: same-origin, so a plain <img src> from another origin is blocked;
 * a CORS fetch is allowed. Returns an object URL; revoke it when done.
 */
export async function fileObjectUrl(key) {
  const url = await fileLink(key);
  let res;
  try { res = await fetch(url, { mode: 'cors' }); } catch { throw new ApiError(0, 'network', 'The file could not be downloaded.'); }
  if (!res.ok) throw new ApiError(res.status, 'file_unavailable', 'This file is not available (the link may have expired).');
  return URL.createObjectURL(await res.blob());
}

/** Public health check: tells us whether the API is using test providers. */
export async function health() {
  try { const r = await fetch(BASE + '/health'); return r.ok ? r.json() : null; } catch { return null; }
}

export const wsUrl = () => BASE.replace(/^http/, 'ws') + '/v1/ws';
