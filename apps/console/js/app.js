// FUO staff console: sign-in, role-based navigation and section loading.
import * as api from './api.js';
import { html, set, ic, toast, errMsg, ROLE_LABEL } from './ui.js';
import { appDownloadPanel, appDownloadCompact } from './download.js';
import control from './sections/control.js';
import drivers from './sections/drivers.js';
import verifications from './sections/verifications.js';
import helpdesk from './sections/helpdesk.js';
import payments from './sections/payments.js';
import getaway from './sections/getaway.js';
import prelaunch from './sections/prelaunch.js';
import users from './sections/users.js';
import risk from './sections/risk.js';
import network from './sections/network.js';
import company from './sections/company.js';
import audit from './sections/audit.js';
import vehicles from './sections/vehicles.js';

const SECTIONS = [control, drivers, verifications, helpdesk, payments, getaway, prelaunch, users, risk, network, vehicles, company, audit];
const STAFF_ROLES = ['admin', 'security', 'support', 'analyst', 'corporate_admin'];

const $app = document.getElementById('app');
const $who = document.getElementById('who');
let me = null;
let cleanup = null;
let badgeTimer = null;
const badges = {};

const allowed = (roles) => SECTIONS.filter((s) => s.roles.some((r) => roles.includes(r)));
const roles = () => api.getSession()?.roles || [];

// ---------- Theme toggle (same as the prototype) ----------
const syncTheme = () => { const t = document.documentElement.dataset.theme; document.querySelectorAll('[data-thm]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.thm === t))); };
syncTheme();
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-thm]');
  if (!b) return;
  document.documentElement.dataset.theme = b.dataset.thm;
  localStorage.setItem('fuo-theme', b.dataset.thm);
  syncTheme();
});

// ---------- Test-mode badge: never let test providers look like the real thing ----------
api.health().then((h) => {
  const p = h && h.providers;
  if (!p) return;
  const test = Object.entries(p).filter(([, v]) => ['mock', 'console', 'manual', 'local', 'straight', 'none'].includes(v)).map(([k]) => k);
  const el = document.getElementById('testmode');
  if (p.payments === 'mock' || p.kyc === 'mock') {
    set(el, html`<span class="tmode" title="${`Test providers in use: ${test.join(', ')}`}">${ic('alert')}Test mode: payments and ID checks are not real</span>`);
  }
});

// ---------- Sign in ----------
function showSignIn(msg) {
  if (cleanup) { cleanup(); cleanup = null; }
  clearInterval(badgeTimer);
  set($who, '');
  set(document.getElementById('getapp'), '');
  set($app, html`<div class="signin"><div class="card">
    <svg class="logo" viewBox="0 -12 1322 384" role="img" aria-label="FUO"><g fill="currentColor"><path d="M0 0h356v52H58v46H0zM0 145h266v51H58v164H0z"/><path d="M405 0h58v200a137 112 0 0 0 274 0V0h58v200a195 160 0 0 1-390 0z"/><path fill-rule="evenodd" d="M1027 -8a189 188 0 1 0 0.01 0zM1027 49a131 131 0 1 1-0.01 0z"/><path d="M1262 304h58v56h-58z"/></g></svg>
    <h1>Staff sign-in</h1><p class="mut" style="margin-top:8px">For FUO staff: control room, help desk, approvals, payments and company accounts.</p>
    ${msg ? html`<div class="alert warn">${ic('alert')}<div class="sm">${msg}</div></div>` : ''}
    <form id="si" novalidate>
      <label for="si-email">Work email</label><input id="si-email" name="email" type="email" autocomplete="username" required placeholder="name@fuo.co.za">
      <label for="si-pw">Password</label><input id="si-pw" name="password" type="password" autocomplete="current-password" required>
      <div id="si-err" role="alert"></div>
      <button class="btn brand full xl" type="submit">Sign in</button>
    </form>
    <p class="note">Five wrong passwords lock the account for a while. You stay signed in until you close this tab.</p>
  </div>${appDownloadPanel()}</div>`);
  const form = document.getElementById('si');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const email = form.email.value.trim(), password = form.password.value;
    const err = document.getElementById('si-err');
    if (!email || !password) { set(err, html`<div class="alert bad">${ic('alert')}<div class="sm">Enter your email and password.</div></div>`); return; }
    const btn = form.querySelector('button');
    btn.disabled = true; btn.textContent = 'Signing in…';
    try {
      const s = await api.signIn(email, password);
      if (!s.roles.some((r) => STAFF_ROLES.includes(r))) {
        await api.signOut();
        set(err, html`<div class="alert bad">${ic('lock')}<div class="sm">This account doesn't have access to the staff console.</div></div>`);
        return;
      }
      await start();
    } catch (ex) {
      const m = ex.status === 401 ? 'That email and password don\'t match. Check them and try again.' : errMsg(ex);
      set(err, html`<div class="alert bad">${ic('alert')}<div class="sm">${m}</div></div>`);
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = 'Sign in'; }
    }
  };
  document.getElementById('si-email').focus();
}

api.onSignOut((why) => { me = null; showSignIn(why === 'expired' ? 'Your session ended. Please sign in again.' : ''); });

// ---------- Shell ----------
async function start() {
  try { me = await api.get('/v1/me'); } catch (e) { if (!api.getSession()) return; me = { full_name: 'Staff member', roles: roles() }; }
  const r = me.roles || roles();
  set($who, html`<span class="nm"><b>${me.full_name || me.email || 'Staff member'}</b><span>${r.filter((x) => STAFF_ROLES.includes(x)).map((x) => ROLE_LABEL[x]).join(', ')}</span></span>
    <button class="btn" type="button" id="signout">${ic('power')}Sign out</button>`);
  document.getElementById('signout').onclick = () => api.signOut();
  set(document.getElementById('getapp'), appDownloadCompact());
  window.removeEventListener('hashchange', route);
  window.addEventListener('hashchange', route);
  route();
  refreshBadges();
  clearInterval(badgeTimer);
  badgeTimer = setInterval(refreshBadges, 60_000);
}

function navHtml(list, current) {
  return html`<nav class="subnav" aria-label="Sections">${list.map((s) => html`<a href="#/${s.id}" aria-current="${String(s.id === current)}">${ic(s.icon)}${s.nav || s.title}${badges[s.id] ? html`<b aria-label="${`${badges[s.id]} waiting`}">${badges[s.id]}</b>` : ''}</a>`)}</nav>`;
}

function route() {
  if (!api.getSession()) return showSignIn();
  const list = allowed(roles());
  if (!list.length) return showSignIn('This account doesn\'t have access to any part of the staff console.');
  const id = (location.hash.match(/^#\/([\w-]+)/) || [])[1];
  const sec = list.find((s) => s.id === id) || list[0];
  if (sec.id !== id) { history.replaceState(null, '', `#/${sec.id}`); }
  if (cleanup) { cleanup(); cleanup = null; }
  document.title = `${sec.title} · FUO staff console`;
  set($app, html`<div id="sec-head"></div><div id="sec-nav">${navHtml(list, sec.id)}</div><div id="sec-body"></div>`);
  const head = document.getElementById('sec-head'), body = document.getElementById('sec-body');
  try {
    cleanup = sec.mount({ head, body }, ctx) || null;
  } catch (e) {
    console.error(e);
    toast(errMsg(e), true);
  }
}

async function refreshBadges() {
  const r = roles();
  const has = (...x) => x.some((y) => r.includes(y));
  const jobs = [];
  if (has('security', 'admin')) jobs.push(api.get('/v1/control/incidents').then((l) => { badges.control = l.length; }).catch(() => {}));
  if (has('admin', 'support')) jobs.push(api.get('/v1/admin/verifications').then((l) => { badges.verifications = l.length; }).catch(() => {}));
  if (has('admin', 'support')) jobs.push(api.get('/v1/support/queue?status=open').then((l) => { badges.helpdesk = l.length; }).catch(() => {}));
  if (has('admin')) jobs.push(api.get('/v1/admin/drivers?status=pending').then((l) => { badges.drivers = l.length; }).catch(() => {}));
  if (has('admin', 'analyst')) jobs.push(api.get('/v1/admin/risk-reports').then((l) => { badges.risk = l.length; }).catch(() => {}));
  await Promise.all(jobs);
  const nav = document.getElementById('sec-nav');
  if (nav && api.getSession()) {
    const cur = (location.hash.match(/^#\/([\w-]+)/) || [])[1];
    set(nav, navHtml(allowed(r), cur));
  }
}

const ctx = {
  get me() { return me; },
  roles,
  has: (...x) => x.some((y) => roles().includes(y)),
  refreshBadges,
  go: (id) => { location.hash = `#/${id}`; },
};

if (api.getSession()) start(); else showSignIn();
