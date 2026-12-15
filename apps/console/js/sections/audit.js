// Audit log: who did what, when.
import * as api from '../api.js';
import { html, set, header, failed, empty, on, when, words, shortId, tag, ROLE_LABEL } from '../ui.js';

const ACTION = {
  'auth.login': 'Signed in', 'auth.password_failed': 'Wrong password', 'auth.refresh_reuse_detected': 'Stolen sign-in token blocked', 'auth.signup': 'Created an account',
  'driver.bank_changed': 'Changed bank details', 'driver.dmc_updated': 'Updated Drive My Car setup', 'driver.document_reviewed': 'Reviewed a driver document',
  'driver.approved': 'Approved a driver', 'driver.rejected': 'Rejected a driver', 'driver.suspended': 'Suspended a driver',
  'identity.submitted': 'Sent ID for verification', 'identity.approved': 'Approved an identity check', 'identity.rejected': 'Rejected an identity check',
  'org.created': 'Created a company account', 'org.invoice_issued': 'Issued a company invoice', 'org.policy_changed': 'Changed a travel policy',
  'payment.failed': 'Payment failed', 'payment.refunded': 'Refunded a payment', 'payout.paid': 'Marked a payout paid', 'payouts.created': 'Created payouts',
  'payouts.file_downloaded': 'Downloaded a bank payout file', 'payouts.run': 'Created a payout batch', 'privacy.account_deleted': 'Deleted their account (POPIA)',
  'privacy.export': 'Downloaded their data (POPIA)', 'role.granted': 'Gave a staff role', 'role.removed': 'Removed a staff role',
  'settings.platform_fee_changed': 'Changed the FUO fee', 'split.uncollectable': 'Split fare could not be collected', 'trip.force_cancelled': 'Cancelled a trip',
  'zones.draft_created': 'Started a safety-zone draft', 'zones.published': 'Published safety zones', 'zones.zone_saved': 'Saved a safety zone',
  'user.active': 'Reactivated an account', 'user.suspended': 'Suspended an account', 'user.banned': 'Banned an account',
  'incident.acknowledge': 'Acknowledged an alert', 'incident.resolve': 'Resolved an alert', 'incident.false_alarm': 'Closed an alert as a false alarm',
  'support.ticket.status': 'Changed a help conversation status',
  'vehicle_library.added': 'Added a vehicle photo', 'vehicle_library.photo_replaced': 'Replaced a vehicle photo', 'vehicle_library.updated': 'Changed a vehicle photo',
};
const ENTITY = { user: 'Account', driver_document: 'Driver document', identity_document: 'Identity check', organisation: 'Company', trip: 'Trip', payment_intent: 'Payment', payout: 'Payout', payouts: 'Payouts', platform_settings: 'Settings', fare_split: 'Split fare', zone_version: 'Safety zones', risk_zone: 'Safety zone', incident: 'Alert', support_ticket: 'Help conversation', vehicle_model: 'Vehicle photo' };
const FILTERS = [['', 'Everything'], ['user', 'Accounts'], ['incident', 'Alerts'], ['driver_document', 'Driver documents'], ['identity_document', 'Identity checks'], ['payouts', 'Payouts'], ['payment_intent', 'Refunds'], ['platform_settings', 'Settings'], ['support_ticket', 'Help desk'], ['organisation', 'Companies']];
const SECRET = /(password|token|secret|account_?number|id_?number|pin)/i;

function label(a) {
  if (ACTION[a]) return ACTION[a];
  if (a.startsWith('safety.')) return `Raised an alert: ${words(a.slice(7))}`;
  if (a.startsWith('support.ticket.')) return `Asked for help: ${words(a.slice(15))}`;
  return words(a.replace(/\./g, ' '));
}
function details(d) {
  if (!d || typeof d !== 'object') return '';
  return Object.entries(d).filter(([k, v]) => v != null && v !== '' && !SECRET.test(k)).map(([k, v]) => `${words(k.replace(/([A-Z])/g, ' $1').toLowerCase())}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ');
}

export default {
  id: 'audit', title: 'Audit log', icon: 'lock', roles: ['admin'],
  mount({ head, body }) {
    let entity = '', limit = 100, rows = null, alive = true;
    set(head, header({ title: 'Audit log', sub: 'Every sign-in, approval, payment action and control-room decision, newest first' }));

    function render() {
      set(body, html`<div class="row between" style="margin-bottom:14px"><div class="tabs" role="group" aria-label="Filter" style="margin:0">${FILTERS.map(([k, l]) => html`<button data-a="f" data-v="${k}" aria-pressed="${String(k === entity)}">${l}</button>`)}</div>
        <label class="row" style="margin:0">Show <select id="au-n" style="width:auto;margin:0">${[50, 100, 250, 500].map((n) => html`<option value="${n}" ${n === limit ? html`selected` : ''}>${n}</option>`)}</select></label></div>
        ${!rows ? html`<div class="card empty"><span class="spin"></span> Loading…</div>` : rows instanceof Error ? failed(rows) : html`<div class="tbl"><table><thead><tr><th>When</th><th>Who</th><th>What</th><th>About</th><th>Details</th></tr></thead><tbody>
        ${rows.length ? rows.map((r) => html`<tr><td style="white-space:nowrap">${when(r.created_at)}</td>
          <td><b>${r.actor || 'System'}</b>${r.actor_role ? html`<span class="xs mut">${String(r.actor_role).split(',').map((x) => ROLE_LABEL[x] || words(x)).join(', ')}</span>` : ''}</td>
          <td>${label(r.action)}${/failed|reuse|banned|suspended/.test(r.action) ? html` ${tag('bad', '!')}` : ''}</td>
          <td>${ENTITY[r.entity] || words(r.entity || '')}${r.entity_id ? html`<span class="xs mut mono">${shortId(r.entity_id)}</span>` : ''}</td>
          <td class="xs wrap" style="max-width:420px">${details(r.data)}${r.ip ? html`<span class="mut">IP ${r.ip}</span>` : ''}</td></tr>`) : html`<tr><td colspan="5">${empty('Nothing logged for this filter.')}</td></tr>`}
        </tbody></table></div>`}`);
    }
    async function load() {
      rows = null; render();
      try { rows = await api.get(`/v1/admin/audit?limit=${limit}${entity ? `&entity=${entity}` : ''}`); } catch (e) { rows = e; }
      if (alive) render();
    }
    const off = on(body, 'click', '[data-a=f]', (e, b) => { entity = b.dataset.v; load(); });
    const offC = on(body, 'change', '#au-n', (e, s) => { limit = Number(s.value); load(); });
    load();
    return () => { alive = false; off(); offC(); };
  },
};
