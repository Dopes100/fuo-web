// Small helpers shared by every section: safe HTML templates, icons, formatting, toasts and dialogs.

export class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(String(s));
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (v) => v == null || v === false ? '' : v instanceof Raw ? v.s : Array.isArray(v) ? v.map(fmt).join('') : esc(String(v));
/** Tagged template: every ${value} is escaped unless it is html`` or raw(). */
export function html(strings, ...vals) {
  let o = '';
  strings.forEach((s, i) => { o += s; if (i < vals.length) o += fmt(vals[i]); });
  return new Raw(o);
}
export const set = (el, h) => { el.innerHTML = h instanceof Raw ? h.s : esc(h); };

// Icon paths from design-reference/prototype.html (const IP).
const IP = {
  car: 'M5 17h14M6.5 17v2.5M17.5 17v2.5M3.5 13.5 6 8a2 2 0 0 1 1.8-1.2h8.4A2 2 0 0 1 18 8l2.5 5.5V17h-17zM7.5 13.6h.01M16.5 13.6h.01',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  shieldc: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  users: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21a7 7 0 0 1 14 0M16 3.5a4 4 0 0 1 0 7.5M18 14a6 6 0 0 1 4 7',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  phone: 'M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2',
  alert: 'M12 4 2.5 20h19zM12 10v4.5M12 17.5h.01',
  card: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h15A1.5 1.5 0 0 1 21 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5zM3 10h18M7 15h3',
  chart: 'M4 20V11M10 20V5M16 20v-8M21 20H3',
  check: 'M5 12.5l4.5 4.5L19 7',
  x: 'M6 6l12 12M18 6 6 18',
  pin: 'M12 21s7-6.2 7-12a7 7 0 0 0-14 0c0 5.8 7 12 7 12zM12 11.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
  sos: 'M12 12h.01M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
  doc: 'M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6',
  lock: 'M6 11h12v10H6zM8.5 11V7.5a3.5 3.5 0 0 1 7 0V11',
  building: 'M4 21V5l8-2v18M12 21V9l8 2v10M2 21h20M7 8h2M7 12h2M7 16h2M15 14h2M15 18h2',
  flag: 'M5 21V4M5 4h11l-2 4 2 4H5',
  inbox: 'M3 13h5l1.5 3h5L16 13h5M5 5h14l2 8v6H3v-6z',
  route: 'M6 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM6 16V10a4 4 0 0 1 4-4h6M18 8v6a4 4 0 0 1-4 4H8',
  wallet: 'M4 7h15a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM4 7l12-3v3M16 13.5h.01',
  bank: 'M3 9 12 4l9 5M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  camera: 'M4 8h3l2-3h6l2 3h3v11H4zM12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  arrow: 'M5 12h14M13 6l6 6-6 6',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  msg: 'M4 5h16v11H8l-4 4z',
  send: 'M21 3 3 10.5l7.5 3L21 3l-7.5 18-3-7.5',
  nav: 'M3 11 21 3l-8 18-2-8z',
  bolt: 'M13 2 4 14h7l-1 8 9-12h-7z',
  layers: 'M12 3 2 8l10 5 10-5zM2 13l10 5 10-5',
  gift: 'M4 11h16v10H4zM3 7h18v4H3zM12 7v14M12 7C11 4.5 9.5 3 7.8 3a2 2 0 0 0 0 4M12 7c1-2.5 2.5-4 4.2-4a2 2 0 0 1 0 4',
  receipt: 'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6M9 16h3',
  power: 'M12 3v8M6.4 6.8a8 8 0 1 0 11.2 0',
  home: 'M3 11 12 4l9 7M5 10v10h14V10',
  share: 'M12 15V3M7 8l5-5 5 5M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7',
  plus: 'M12 5v14M5 12h14',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  download: 'M12 3v12M7 10l5 5 5-5M5 21h14',
  android: 'M6 10a6 6 0 0 1 12 0v8a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2zM8 5l1 2M16 5l-1 2M9.5 8h.01M14.5 8h.01M3.5 11v5M20.5 11v5M6 14h12',
  play: 'M5 3.5v17a1 1 0 0 0 1.5.9l12.5-8.5a1 1 0 0 0 0-1.8L6.5 2.6A1 1 0 0 0 5 3.5z',
};
export const ic = (n, c = '') => raw(`<svg class="i ${c}" viewBox="0 0 24 24" aria-hidden="true"><path d="${IP[n] || IP.list}"/></svg>`);
export const tag = (kind, text, icon) => html`<span class="tag ${kind || ''}">${icon ? ic(icon) : ''}${text}</span>`;

// ---------- Formatting (South African conventions) ----------
export function rands(cents, { sign = false } = {}) {
  if (cents == null || cents === '') return '';
  const n = Number(cents) / 100;
  const s = Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${n < 0 ? '−' : sign && n > 0 ? '+' : ''}R${s}`;
}
const pad = (n) => String(n).padStart(2, '0');
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function when(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (isNaN(d)) return '';
  const now = new Date();
  const same = d.toDateString() === now.toDateString();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return same ? `Today ${hm}` : `${d.getDate()} ${MON[d.getMonth()]}${d.getFullYear() !== now.getFullYear() ? ' ' + d.getFullYear() : ''} ${hm}`;
}
export const hm = (ts) => { const d = new Date(ts); return isNaN(d) ? '' : `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
export function ago(ts) {
  const s = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}
export const initials = (n) => String(n || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
export const avatar = (n) => html`<span class="av" aria-hidden="true">${initials(n)}</span>`;
export const person = (name, sub) => html`<div class="who">${avatar(name)}<span><b>${name || 'Unknown'}</b>${sub ? html`<span class="xs mut" style="display:block">${sub}</span>` : ''}</span></div>`;
export function plate(p) { return p ? html`<span class="plate"><i>ZA</i>${p}</span>` : ''; }
export const mapLink = (lat, lng, text = 'Open in map') => lat != null && lng != null
  ? html`<a href="https://maps.google.com/?q=${Number(lat).toFixed(5)},${Number(lng).toFixed(5)}" target="_blank" rel="noopener noreferrer">${text}</a>` : '';
export const words = (s) => String(s || '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
export const shortId = (id) => id ? String(id).slice(0, 8) : '';

// ---------- Toast ----------
export function toast(m, bad = false) {
  const t = document.getElementById('toast');
  t.textContent = m; t.classList.toggle('bad', !!bad); t.classList.add('on');
  clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('on'), bad ? 5000 : 3200);
}
export const errMsg = (e) => (e && e.message) || 'Something went wrong. Try again.';

/** Run an action from a button: disables it, shows errors as a red toast. Returns the result or undefined on error. */
export async function act(btn, fn, okMsg) {
  if (btn) { btn.disabled = true; btn.dataset.label = btn.innerHTML; btn.innerHTML = '<span class="spin" aria-hidden="true"></span> Working…'; }
  try {
    const r = await fn();
    if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg);
    return r;
  } catch (e) {
    toast(errMsg(e), true);
    return undefined;
  } finally {
    if (btn && btn.isConnected) { btn.disabled = false; btn.innerHTML = btn.dataset.label; }
  }
}

// ---------- Dialog ----------
/**
 * ask({ title, text, fields: [{ name, label, type, required, value, options, min, max, step, placeholder, hint }], confirm, danger })
 * Resolves with the field values, or null when cancelled.
 */
export function ask({ title, text = '', fields = [], confirm = 'Confirm', danger = false, body = '' }) {
  const dlg = document.getElementById('dlg');
  const f = (x) => {
    const id = `dlg-${x.name}`;
    const req = x.required ? raw(' required') : '';
    const lim = raw(['min', 'max', 'step', 'minlength', 'maxlength'].filter((k) => x[k] != null).map((k) => ` ${k}="${esc(x[k])}"`).join(''));
    if (x.type === 'textarea') return html`<label for="${id}">${x.label}</label><textarea id="${id}" name="${x.name}" placeholder="${x.placeholder || ''}"${req}${lim}>${x.value || ''}</textarea>`;
    if (x.type === 'select') return html`<label for="${id}">${x.label}</label><select id="${id}" name="${x.name}"${req}>${x.options.map(([v, l]) => html`<option value="${v}"${raw(String(v) === String(x.value ?? '') ? ' selected' : '')}>${l}</option>`)}</select>`;
    if (x.type === 'checkbox') return html`<label class="chk" style="margin-top:8px"><input type="checkbox" name="${x.name}"${raw(x.value ? ' checked' : '')}> ${x.label}</label>`;
    return html`<label for="${id}">${x.label}</label><input id="${id}" name="${x.name}" type="${x.type || 'text'}" value="${x.value ?? ''}" placeholder="${x.placeholder || ''}"${req}${lim}>${x.hint ? html`<p class="note" style="margin-top:4px">${x.hint}</p>` : ''}`;
  };
  set(dlg, html`<form method="dialog"><h3 id="dlg-title">${title}</h3>${text ? html`<p class="sm mut" style="margin-top:8px">${text}</p>` : ''}${body}${fields.map(f)}
    <p class="note" id="dlg-err" role="alert" style="color:var(--sos)"></p>
    <div class="row end"><button type="button" class="btn ghost" value="cancel" data-x>Cancel</button><button class="btn ${danger ? 'sos' : 'brand'}" value="ok">${confirm}</button></div></form>`);
  return new Promise((resolve) => {
    const form = dlg.querySelector('form');
    const done = (v) => { dlg.close(); resolve(v); };
    dlg.querySelector('[data-x]').onclick = () => done(null);
    dlg.oncancel = (e) => { e.preventDefault(); done(null); };
    form.onsubmit = (e) => {
      e.preventDefault();
      if (!form.reportValidity()) return;
      const out = {};
      for (const x of fields) {
        const elx = form.elements[x.name];
        out[x.name] = x.type === 'checkbox' ? elx.checked : elx.value.trim();
      }
      done(out);
    };
    dlg.showModal();
    const first = dlg.querySelector('input,textarea,select');
    if (first) first.focus();
  });
}
export const confirmBox = (title, text, confirm = 'Yes, go ahead', danger = false) => ask({ title, text, confirm, danger }).then((v) => v !== null);

/** Shared page header (prototype .ph). */
export function header({ title, sub, live, liveClass = '', kpis = [] }) {
  return html`<div class="ph">${live ? html`<span class="live ${liveClass}" data-live><i></i>${live}</span>` : ''}<h1>${title}</h1>${sub ? html`<p>${sub}</p>` : ''}
  ${kpis.length ? html`<div class="kpis">${kpis.map((k) => html`<div class="${k.cls || ''}">${ic(k.icon || 'chart')}<b>${k.value}</b><span>${k.label}</span></div>`)}</div>` : ''}</div>`;
}
export const loading = () => html`<div class="card empty"><span class="spin" aria-hidden="true"></span> Loading…</div>`;
export const failed = (e) => html`<div class="alert bad">${ic('alert')}<div><b>Couldn't load this.</b><div class="sm">${errMsg(e)}</div></div></div>`;
export const empty = (text) => html`<div class="empty">${text}</div>`;

/** Event delegation: on(root, 'click', '[data-a]', handler). */
export function on(root, type, sel, fn) {
  const h = (e) => { const t = e.target.closest(sel); if (t && root.contains(t)) fn(e, t); };
  root.addEventListener(type, h);
  return () => root.removeEventListener(type, h);
}

export const ROLE_LABEL = { admin: 'Administrator', security: 'Control room', support: 'Help desk', analyst: 'Analyst', corporate_admin: 'Company admin', driver: 'Driver', rider: 'Rider' };
