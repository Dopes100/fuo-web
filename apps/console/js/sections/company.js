// Company accounts: employees, cost centres, travel policy and company trips.
import * as api from '../api.js';
import { html, set, ic, tag, header, act, failed, empty, on, when, rands, words, avatar, toast } from '../ui.js';

const TST = { completed: ['ok', 'Completed'], cancelled: ['', 'Cancelled'], in_progress: ['blue', 'On trip'], accepted: ['blue', 'Driver on the way'], requested: ['warn', 'Looking for a driver'], scheduled: ['', 'Scheduled'] };
const monthStart = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`; };
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

export default {
  id: 'company', title: 'Company', icon: 'building', roles: ['corporate_admin', 'admin'],
  mount({ head, body }, app) {
    let orgs = null, org = null, members = null, trips = null, ccs = [], policy = null, classes = [], from = monthStart(), to = today(), alive = true;

    function renderHead() {
      const o = Array.isArray(orgs) ? orgs.find((x) => x.id === org) : null;
      const t = Array.isArray(trips) ? trips : [];
      const done = t.filter((x) => x.status === 'completed');
      set(head, header({ title: o ? o.name : 'Company accounts', sub: o ? `Company-paid FUO rides for staff · billing ${o.billing_email}` : 'Company-paid FUO rides for staff, with policy controls', live: o ? (o.status === 'active' ? 'Account active' : `Account ${words(o.status).toLowerCase()}`) : null, liveClass: o && o.status !== 'active' ? 'off' : '',
        kpis: o ? [
          { icon: 'wallet', value: Array.isArray(trips) ? rands(done.reduce((s, x) => s + Number(x.total_cents || 0), 0)) : '…', label: 'spent in the chosen dates' },
          { icon: 'route', value: Array.isArray(trips) ? done.length : '…', label: 'completed trips' },
          { icon: 'users', value: Array.isArray(members) ? members.length : '…', label: 'employees' },
          { icon: 'card', value: rands(o.credit_limit_cents), label: 'credit limit' },
        ] : [] }));
    }

    function render() {
      renderHead();
      if (!orgs) { set(body, html`<div class="card empty"><span class="spin"></span> Loading…</div>`); return; }
      if (orgs instanceof Error) { set(body, failed(orgs)); return; }
      if (!orgs.length) { set(body, html`<div class="card">${empty(app.has('admin') ? 'No company accounts yet.' : 'You don\'t manage any company accounts yet. Ask FUO to add you as a company admin.')}</div>`); return; }
      const m = Array.isArray(members) ? members : [];
      const centres = [...new Set([...ccs.map((c) => c.code), ...m.map((x) => x.cost_centre).filter(Boolean)])].sort();
      const pol = policy || {};
      const allowed = pol.allowed_classes || ['saver', 'economy'];
      set(body, html`
        ${orgs.length > 1 ? html`<div class="inl" style="margin-bottom:14px"><div style="min-width:280px"><label for="co-org" style="margin-top:0">Company</label><select id="co-org">${orgs.map((o) => html`<option value="${o.id}" ${o.id === org ? html`selected` : ''}>${o.name}</option>`)}</select></div></div>` : ''}
        <div class="grid2" style="align-items:start">
          <div><h2 class="first">Employees</h2>
            ${!members ? html`<div class="card empty"><span class="spin"></span></div>` : members instanceof Error ? failed(members) : html`<div class="tbl"><table><thead><tr><th>Employee</th><th>Role</th><th>Cost centre</th></tr></thead><tbody>
              ${m.length ? m.map((x) => html`<tr><td><div class="who">${avatar(x.full_name)}<span><b>${x.full_name || x.phone}</b><span class="xs mut">${x.work_email || x.phone}</span></span></div></td><td>${x.role === 'admin' ? tag('blue', 'Company admin') : 'Employee'}</td><td>${x.cost_centre || html`<span class="mut">None</span>`}</td></tr>`) : html`<tr><td colspan="3">${empty('No employees yet.')}</td></tr>`}
              </tbody></table></div>`}
            <form class="card" id="co-mem"><h3>Add an employee</h3><p class="sm mut" style="margin-top:4px">They must already have the FUO app and an account.</p>
              <div class="pair"><div><label for="cm-ph">Phone number</label><input id="cm-ph" name="phone" type="tel" required placeholder="+27…" pattern="\\+?[0-9 ]{9,15}"></div>
              <div><label for="cm-em">Work email (optional)</label><input id="cm-em" name="email" type="email"></div></div>
              <div class="pair"><div><label for="cm-cc">Cost centre (optional)</label><input id="cm-cc" name="cc" maxlength="20" list="co-ccs"><datalist id="co-ccs">${centres.map((c) => html`<option value="${c}">`)}</datalist></div>
              <div><label for="cm-r">Role</label><select id="cm-r" name="mrole"><option value="member">Employee (can book)</option><option value="admin">Company admin</option></select></div></div>
              <button class="btn brand full" type="submit">${ic('plus')}Add employee</button></form>
          </div>
          <div><h2 class="first">Cost centres</h2>
            <div class="card flush">${centres.length ? html`<div class="row">${centres.map((c) => tag('', c))}</div><p class="note">Codes employees can be assigned to.</p>` : html`<p class="sm mut">No cost centres yet.</p>`}
              <form id="co-cc" class="pair" style="margin-top:6px"><div><label for="cc-code">Code</label><input id="cc-code" name="code" required maxlength="20" placeholder="e.g. FIN"></div><div><label for="cc-name">Name</label><input id="cc-name" name="cname" required maxlength="80" placeholder="e.g. Finance"></div>
              <button class="btn ghost" type="submit" style="grid-column:1/-1">${ic('plus')}Add cost centre</button></form></div>
            <h2>Travel policy</h2>
            <form class="card flush" id="co-pol"><p class="sm mut">Every company booking is checked against this policy.</p>
              <label>Ride classes employees may book</label><div class="row" style="margin-top:6px">${classes.map((c) => html`<label class="chk" style="min-height:34px;margin-right:10px"><input type="checkbox" name="cls" value="${c.key}" ${allowed.includes(c.key) ? html`checked` : ''}> ${c.name}</label>`)}</div>
              <div class="pair"><div><label for="pl-max">Most a trip may cost (R, empty = no limit)</label><input id="pl-max" name="max" type="number" min="0" step="1" value="${pol.max_fare_cents != null ? Math.round(pol.max_fare_cents / 100) : ''}"></div>
              <div><label for="pl-e">Rides allowed from (hour)</label><input id="pl-e" name="early" type="number" min="0" max="23" placeholder="Any time" value="${pol.earliest_hour ?? ''}"></div>
              <div><label for="pl-l">Until (hour)</label><input id="pl-l" name="late" type="number" min="0" max="23" placeholder="Any time" value="${pol.latest_hour ?? ''}"></div></div>
              <label class="chk" style="margin-top:10px"><input type="checkbox" name="why" ${pol.requires_reason ? html`checked` : ''}> Employees must give a reason for each trip</label>
              <button class="btn brand full" type="submit">Save travel policy</button></form>
          </div>
        </div>
        <div class="sech" style="margin-top:32px"><h2 style="margin:0">Company trips</h2>
          <form class="inl" id="co-dates"><div><label for="cd-f" style="margin-top:0">From</label><input id="cd-f" name="from" type="date" value="${from}"></div><div><label for="cd-t" style="margin-top:0">To</label><input id="cd-t" name="to" type="date" value="${to}"></div><button class="btn ghost" type="submit">Show</button></form></div>
        ${!trips ? html`<div class="card empty"><span class="spin"></span></div>` : trips instanceof Error ? failed(trips) : html`<div class="tbl"><table><thead><tr><th>Trip</th><th>Employee</th><th>Cost centre</th><th>From</th><th>To</th><th>Class</th><th class="num">Cost</th><th>Status</th><th>Completed</th></tr></thead><tbody>
          ${trips.length ? trips.map((t) => { const [k, l] = TST[t.status] || ['', words(t.status)]; return html`<tr><td><b>${t.ref}</b></td><td>${t.employee}</td><td>${t.cost_centre || ''}</td><td class="wrap">${t.pickup_address || ''}</td><td class="wrap">${t.dropoff_address || ''}</td><td>${words(t.ride_class)}</td><td class="num">${rands(t.total_cents)}</td><td>${tag(k, l)}</td><td>${when(t.completed_at)}</td></tr>`; })
            : html`<tr><td colspan="9">${empty('No company trips in these dates.')}</td></tr>`}</tbody></table></div>`}`);
    }

    async function loadOrg() {
      members = null; trips = null; render();
      const [a, b, c, d] = await Promise.allSettled([api.get(`/v1/corporate/orgs/${org}/members`), api.get(`/v1/corporate/orgs/${org}/trips?from=${from}&to=${to}`),
        api.get(`/v1/corporate/orgs/${org}/cost-centres`), api.get(`/v1/corporate/orgs/${org}/policy`)]);
      members = a.status === 'fulfilled' ? a.value : a.reason;
      trips = b.status === 'fulfilled' ? b.value : b.reason;
      ccs = c.status === 'fulfilled' && Array.isArray(c.value) ? c.value : [];
      policy = d.status === 'fulfilled' ? d.value : null;
      if (alive) render();
    }
    async function load() {
      try { orgs = await api.get('/v1/corporate/orgs'); } catch (e) { orgs = e; }
      try { classes = await api.get('/v1/ride-classes'); } catch { classes = []; }
      if (!alive) return;
      if (Array.isArray(orgs) && orgs.length) { org = orgs[0].id; return loadOrg(); }
      render();
    }

    const offCh = on(body, 'change', '#co-org', (e, s) => { org = s.value; loadOrg(); });
    const offS = on(body, 'submit', 'form', async (e, f) => {
      e.preventDefault();
      if (!f.reportValidity()) return;
      const btn = f.querySelector('button[type=submit]');
      const fid = f.getAttribute('id');
      if (fid === 'co-dates') { from = f.from.value; to = f.to.value; return loadOrg(); }
      if (fid === 'co-mem') {
        const phone = f.phone.value.replace(/\s/g, '');
        const r = await act(btn, () => api.post(`/v1/corporate/orgs/${org}/members`, { phone, role: f.mrole.value, ...(f.email.value ? { workEmail: f.email.value.trim() } : {}), ...(f.cc.value ? { costCentreCode: f.cc.value.trim() } : {}) }), 'Employee added');
        if (r) loadOrg();
      }
      if (fid === 'co-cc') {
        const r = await act(btn, () => api.post(`/v1/corporate/orgs/${org}/cost-centres`, { code: f.code.value.trim(), name: f.cname.value.trim() }), (x) => `Cost centre ${x.code} added`);
        if (r) { f.reset(); loadOrg(); }
      }
      if (fid === 'co-pol') {
        const cls = [...f.querySelectorAll('input[name=cls]:checked')].map((x) => x.value);
        if (!cls.length) { toast('Choose at least one ride class.', true); return; }
        const num = (v) => (v === '' ? null : Number(v));
        await act(btn, () => api.put(`/v1/corporate/orgs/${org}/policy`, { allowedClasses: cls, maxFareCents: f.max.value === '' ? null : Math.round(Number(f.max.value) * 100), earliestHour: num(f.early.value), latestHour: num(f.late.value), requiresReason: f.why.checked }), 'Travel policy saved');
      }
    });

    render(); load();
    return () => { alive = false; offCh(); offS(); };
  },
};
