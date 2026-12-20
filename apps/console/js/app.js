// FUO staff console: sign-in, role-based navigation and section loading.
import * as api from './api.js';
import { html, set, ic, toast, errMsg, ask, ROLE_LABEL } from './ui.js';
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
import rewards from './sections/rewards.js';

const SECTIONS = [control, drivers, verifications, helpdesk, payments, rewards, getaway, prelaunch, users, risk, network, vehicles, company, audit];
const STAFF_ROLES = ['admin', 'security', 'support', 'analyst', 'corporate_admin'];

const $app = document.getElementById('app');
const $who = document.getElementById('who');
let me = null;
let cleanup = null;
let badgeTimer = null;
const badges = {};

// ---------- Approval code (step-up) for sensitive actions ----------
const STEP_UP_WHAT = { role: 'staff role change', refund: 'refund', payout: 'payout', commission: 'commission change', bank_account: 'payout account check', dispute: 'dispute decision', phone: 'phone number change', campaign: 'reward campaign change or credit return' };
api.onStepUp(async (action) => {
  const what = STEP_UP_WHAT[action] || 'sensitive action';
  let ch = await api.post('/v1/admin/step-up', { action });
  let note = '';
  for (let i = 0; i < 5; i++) {
    const v = await ask({ title: 'Approve with your phone', confirm: 'Approve',
      text: `${note}We sent a 6-digit code by SMS to your phone. It approves this one ${what} and expires in 5 minutes.`,
      fields: [{ name: 'code', label: '6-digit code', required: true, minlength: 6, maxlength: 6, hint: ch.devCode ? `Test mode code: ${ch.devCode}` : '' }] });
    if (!v) return null;
    try { return (await api.post('/v1/admin/step-up/verify', { challengeId: ch.challengeId, code: v.code.replace(/\D/g, '') })).stepUpToken; } catch (e) {
      if (e.code === 'wrong_code') { note = 'That code is not right. '; continue; }
      if (e.code === 'code_expired') { ch = await api.post('/v1/admin/step-up', { action }); note = 'That code expired, so we sent a new one. '; continue; }
      throw e;
    }
  }
  return null;
});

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
    <svg class="logo" viewBox="0 -7 1320 366" role="img" aria-label="FUO"><g fill="currentColor"><path d="M0 0H356.25V52.5H58.8V96.75H0ZM0 142H265.3V194.75H58.8V353.12H0Z"/><path d="M406.5 0V236.12C406.5 300.74 482.16 353.12 600.41 353.12C718.66 353.12 794.33 300.74 794.33 236.12V0H737.33V227.38C737.33 271.17 683.56 301.62 600.42 301.62C517.29 301.62 463.52 271.17 463.52 227.38V0Z"/><path fill-rule="evenodd" d="M1213.75 175.88C1213.75 278.81 1135.85 358.12 1026.12 358.12C916.4 358.12 838.5 278.81 838.5 175.88C838.5 72.94 916.4 -6.38 1026.12 -6.38C1135.85 -6.38 1213.75 72.94 1213.75 175.88ZM1156.62 176.12C1156.62 249.45 1105.05 305.38 1026.12 305.38C947.2 305.38 895.62 249.45 895.62 176.12C895.62 102.8 947.2 46.88 1026.12 46.88C1105.05 46.88 1156.62 102.8 1156.62 176.12Z"/><path d="M1260.75 299.8H1320V353.12H1260.75Z"/></g></svg>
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
  if (has('admin', 'analyst')) jobs.push(api.get('/v1/admin/rewards/flags?status=open&limit=1').then((l) => { badges.rewards = l.total; }).catch(() => {}));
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
