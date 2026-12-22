// Users and trips: search accounts, suspend/reactivate, staff roles; recent trips.
import * as api from '../api.js';
import { html, set, ic, tag, header, act, ask, failed, empty, on, when, rands, words, ROLE_LABEL, avatar, toast } from '../ui.js';

const STAFF = ['admin', 'security', 'support', 'analyst', 'corporate_admin'];
const UST = { active: ['ok', 'Active'], pending: ['warn', 'Pending'], suspended: ['bad', 'Suspended'], banned: ['bad', 'Banned'], deleted: ['', 'Deleted'] };
const TST = { requested: ['warn', 'Looking for a driver'], accepted: ['blue', 'Driver on the way'], arrived: ['blue', 'Driver at pickup'], in_progress: ['blue', 'On trip'], completed: ['ok', 'Completed'], cancelled: ['', 'Cancelled'], no_driver: ['bad', 'No driver found'], scheduled: ['', 'Scheduled'] };
const TFILTER = [['', 'All'], ['in_progress', 'On trip'], ['completed', 'Completed'], ['cancelled', 'Cancelled']];

export default {
  id: 'users', title: 'Users and trips', nav: 'Users', icon: 'users', roles: ['admin'],
  mount({ head, body }, app) {
    let tab = 'users', q = '', users = null, trips = null, tstatus = '', alive = true, timer = null;
    const myId = app.me?.id;

    function renderHead() {
      const u = Array.isArray(users) ? users : [];
      const t = Array.isArray(trips) ? trips : [];
      set(head, header({ title: 'Users and trips', sub: 'Find riders, drivers and staff; suspend accounts; manage staff roles; see recent trips', kpis: tab === 'users' ? [
        { icon: 'users', value: Array.isArray(users) ? u.length : '…', label: q ? 'matching accounts' : 'newest accounts shown' },
        { icon: 'lock', value: u.filter((x) => x.status === 'suspended' || x.status === 'banned').length, label: 'suspended or banned' },
        { icon: 'shield', value: u.filter((x) => (x.roles || []).some((r) => STAFF.includes(r))).length, label: 'staff accounts' },
      ] : [
        { icon: 'route', value: Array.isArray(trips) ? t.length : '…', label: 'trips shown' },
        { icon: 'check', value: t.filter((x) => x.status === 'completed').length, label: 'completed' },
        { icon: 'wallet', value: rands(t.filter((x) => x.status === 'completed').reduce((s, x) => s + Number(x.fare_cents || 0) + Number(x.waiting_fee_cents || 0), 0)), label: 'fares on completed trips' },
      ] }));
    }

    function render() {
      renderHead();
      const tabs = html`<div class="tabs" role="group" aria-label="Show"><button data-a="tab" data-v="users" aria-pressed="${String(tab === 'users')}">Users</button><button data-a="tab" data-v="trips" aria-pressed="${String(tab === 'trips')}">Trips</button></div>`;
      if (tab === 'users') {
        set(body, html`${tabs}<div class="row between"><div class="search">${ic('search')}<input id="u-q" type="search" placeholder="Search by name, phone or email" aria-label="Search users" value="${q}"></div><span class="sm mut">${Array.isArray(users) ? `${users.length} shown (up to 100)` : ''}</span></div>
          <div id="u-t" style="margin-top:14px"></div>`);
        renderUsers();
      } else {
        set(body, html`${tabs}<div class="tabs" role="group" aria-label="Trip status">${TFILTER.map(([k, l]) => html`<button data-a="tst" data-v="${k}" aria-pressed="${String(k === tstatus)}">${l}</button>`)}</div><div id="t-t"></div>`);
        renderTrips();
      }
    }

    function renderUsers() {
      const el = body.querySelector('#u-t'); if (!el) return;
      if (!users) { set(el, html`<div class="card empty"><span class="spin"></span> Loading…</div>`); return; }
      if (users instanceof Error) { set(el, failed(users)); return; }
      set(el, html`<div class="tbl"><table><thead><tr><th>Person</th><th>Contact</th><th>Roles</th><th>Rating</th><th>Joined</th><th>Status</th><th>Actions</th></tr></thead><tbody>
        ${users.length ? users.map((u) => {
          const roles = (u.roles || []).filter(Boolean);
          const [k, t] = UST[u.status] || ['', words(u.status)];
          const self = u.id === myId;
          return html`<tr><td><div class="who">${avatar(u.full_name)}<b>${u.full_name || 'No name yet'}</b>${self ? tag('', 'You') : ''}</div></td>
            <td>${u.phone || ''}${u.email ? html`<span class="xs mut">${u.email}</span>` : ''}</td>
            <td><div class="row" style="gap:4px">${roles.map((r) => tag(STAFF.includes(r) ? 'blue' : '', ROLE_LABEL[r] || words(r)))}</div></td>
            <td>${u.rating ? `★ ${Number(u.rating).toFixed(2)}` : ''}</td><td>${when(u.created_at)}</td><td>${tag(k, t)}</td>
            <td><div class="row nw">${self ? '' : u.status === 'active' || u.status === 'pending'
              ? html`<button class="btn xs ghost" data-a="status" data-v="${u.id}" data-s="suspended" data-n="${u.full_name || u.phone}">Suspend</button>`
              : ['suspended', 'banned'].includes(u.status) ? html`<button class="btn xs ghost" data-a="status" data-v="${u.id}" data-s="active" data-n="${u.full_name || u.phone}">Reactivate</button>` : ''}
              <button class="btn xs ghost" data-a="roles" data-v="${u.id}">Staff roles</button></div></td></tr>`;
        }) : html`<tr><td colspan="7">${empty('No one matches that search.')}</td></tr>`}
        </tbody></table></div><p class="note">Suspending signs the person out on every device straight away. Role changes apply straight away; granting a role asks for a code sent to your phone.</p>`);
    }

    function renderTrips() {
      const el = body.querySelector('#t-t'); if (!el) return;
      if (!trips) { set(el, html`<div class="card empty"><span class="spin"></span> Loading…</div>`); return; }
      if (trips instanceof Error) { set(el, failed(trips)); return; }
      set(el, html`<div class="tbl"><table><thead><tr><th>Trip</th><th>Requested</th><th>Rider</th><th>Driver</th><th>Class</th><th class="num">Fare</th><th class="num">Tip</th><th>FUO fee</th><th>Status</th><th></th></tr></thead><tbody>
        ${trips.length ? trips.map((t) => { const [k, l] = TST[t.status] || ['', words(t.status)]; return html`<tr><td><b>${t.ref}</b></td><td>${when(t.requested_at)}</td><td>${t.rider}</td><td>${t.driver || html`<span class="mut">None yet</span>`}</td><td>${words(t.ride_class)}</td>
          <td class="num">${rands(Number(t.fare_cents || 0) + Number(t.waiting_fee_cents || 0))}${t.waiting_fee_cents ? html`<span class="xs mut">incl. ${rands(t.waiting_fee_cents)} waiting</span>` : ''}</td><td class="num">${t.tip_cents ? rands(t.tip_cents) : ''}</td><td>${t.platform_fee_bps != null ? `${t.platform_fee_bps / 100}%` : ''}</td><td>${tag(k, l)}</td><td>${(t.payments || []).filter((p) => ['succeeded', 'partially_refunded'].includes(p.status)).map((p) => html`<button class="btn xs ghost" data-a="refund" data-v="${p.id}" data-c="${p.amountCents}" data-n="${t.ref}">Refund</button>`)}</td></tr>`; })
          : html`<tr><td colspan="10">${empty('No trips.')}</td></tr>`}</tbody></table></div>`);
    }

    async function loadUsers() {
      try { users = await api.get(`/v1/admin/users?q=${encodeURIComponent(q)}`); } catch (e) { users = e; }
      if (alive && tab === 'users') { renderHead(); renderUsers(); const c = body.querySelector('.row.between .sm.mut'); if (c && Array.isArray(users)) c.textContent = `${users.length} shown (up to 100)`; }
    }
    async function loadTrips() {
      try { trips = await api.get(`/v1/admin/trips?limit=200${tstatus ? `&status=${tstatus}` : ''}`); } catch (e) { trips = e; }
      if (alive && tab === 'trips') { renderHead(); renderTrips(); }
    }

    const offIn = on(body, 'input', '#u-q', (e, i) => { q = i.value.trim(); clearTimeout(timer); timer = setTimeout(loadUsers, 300); });
    const off = on(body, 'click', '[data-a]', async (e, b) => {
      const a = b.dataset.a;
      if (a === 'tab') { tab = b.dataset.v; render(); return tab === 'users' ? loadUsers() : loadTrips(); }
      if (a === 'refund') {
        const v = await ask({ title: `Refund trip ${b.dataset.n}?`, text: `Paid ${rands(Number(b.dataset.c))}. The refund is shared between FUO and the driver in the same split as the fare.`, fields: [
          { name: 'amt', label: 'Amount (R)', type: 'number', required: true, min: 0.01, step: 0.01, max: (Number(b.dataset.c) / 100).toFixed(2), value: (Number(b.dataset.c) / 100).toFixed(2) },
          { name: 'reason', label: 'Reason (kept in the audit log)', type: 'textarea', required: true, minlength: 3, maxlength: 300 }], confirm: 'Refund', danger: true });
        if (!v) return;
        const cents = Math.round(Number(v.amt) * 100);
        if (!(cents > 0)) { toast('Enter an amount.', true); return; }
        const r = await act(b, () => api.post(`/v1/admin/payments/${b.dataset.v}/refund`, { cents, reason: v.reason }), 'Refund done');
        if (r) loadTrips();
        return;
      }
      if (a === 'tst') { tstatus = b.dataset.v; trips = null; render(); return loadTrips(); }
      if (a === 'status') {
        const s = b.dataset.s, n = b.dataset.n;
        const v = await ask(s === 'active'
          ? { title: `Reactivate ${n}?`, text: 'They can sign in and use FUO again.', fields: [{ name: 'reason', label: 'Reason (kept in the audit log)', required: true, minlength: 3, maxlength: 300 }], confirm: 'Reactivate' }
          : { title: `Suspend ${n}?`, text: 'They are signed out everywhere and can\'t use FUO until reactivated. Choose "Ban" only for serious abuse or fraud.', fields: [
            { name: 'kind', label: 'Action', type: 'select', options: [['suspended', 'Suspend'], ['banned', 'Ban permanently']], value: 'suspended' },
            { name: 'reason', label: 'Reason (kept in the audit log)', type: 'textarea', required: true, minlength: 3, maxlength: 300 }], confirm: 'Suspend', danger: true });
        if (!v) return;
        const to = s === 'active' ? 'active' : v.kind;
        const r = await act(b, () => api.post(`/v1/admin/users/${b.dataset.v}/status`, { status: to, reason: v.reason }), `${n} is now ${to === 'active' ? 'active' : to}`);
        if (r) loadUsers();
        return;
      }
      if (a === 'roles') {
        const u = users.find((x) => x.id === b.dataset.v);
        const cur = (u.roles || []).filter(Boolean);
        const v = await ask({ title: `Staff roles: ${u.full_name || u.phone}`, text: 'Tick the parts of the staff console this person may use.', fields: STAFF.map((r) => ({ name: r, type: 'checkbox', label: `${ROLE_LABEL[r]}${r === 'admin' ? ' (everything)' : r === 'security' ? ' (control room)' : r === 'support' ? ' (help desk and verifications)' : r === 'analyst' ? ' (risk reports and demand)' : ' (company accounts)'}`, value: cur.includes(r) })), confirm: 'Save roles' });
        if (!v) return;
        const changes = STAFF.filter((r) => v[r] !== cur.includes(r));
        if (!changes.length) return;
        if (u.id === myId && changes.includes('admin') && !v.admin) { toast('You can\'t remove your own administrator role.', true); return; }
        const r = await act(b, async () => { for (const role of changes) await api.post(`/v1/admin/users/${u.id}/roles`, { role, grant: !!v[role] }); return true; }, 'Roles saved. They apply straight away.');
        if (r) loadUsers();
      }
    });

    render(); loadUsers();
    return () => { alive = false; off(); offIn(); clearTimeout(timer); };
  },
};
