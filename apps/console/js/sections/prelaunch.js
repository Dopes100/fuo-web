// Pre-launch sign-ups from the website: counts, the list, CSV for launch invitations, status and deletion.
import * as api from '../api.js';
import { html, set, ic, tag, header, act, confirmBox, failed, empty, on, when, words } from '../ui.js';

const ROLE = { driver: ['', 'Driver'], rider: ['blue', 'Rider'], partner: ['', 'Partner'] };
const PST = { new: ['warn', 'New'], contacted: ['blue', 'Contacted'], invited: ['ok', 'Invited'], joined: ['ok', 'Joined'] };
const PAGE = 50;

export default {
  id: 'prelaunch', title: 'Pre-registrations', nav: 'Pre-register', icon: 'inbox', roles: ['admin', 'analyst'],
  mount({ head, body }, app) {
    const isAdmin = app.has('admin');
    const f = { role: '', country: '', city: '', q: '' };
    let summary = null, page = null, offset = 0, marketingOnly = false, verifiedOnly = false, alive = true, timer = null;

    const query = (extra = {}) => {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries({ ...f, verified: verifiedOnly ? 'true' : '', ...extra })) if (v !== '' && v != null) p.set(k, v);
      return p.toString();
    };

    function renderHead() {
      const s = summary && !(summary instanceof Error) ? summary : null;
      const n = (r) => s ? (s.byRole.find((x) => x.role === r)?.n ?? 0) : '…';
      set(head, header({ title: 'Pre-registrations', sub: 'The people who signed up on the launch website, ready to invite on launch day', kpis: [
        { icon: 'inbox', value: s ? s.total : '…', label: 'sign-ups' },
        { icon: 'check', value: s ? s.verified : '…', label: 'verified email' },
        { icon: 'car', value: n('driver'), label: 'drivers' },
        { icon: 'user', value: n('rider'), label: 'riders' },
        { icon: 'building', value: n('partner'), label: 'partners' },
      ] }));
    }

    function summaryBlock() {
      if (!summary) return html`<div class="card empty"><span class="spin"></span> Loading…</div>`;
      if (summary instanceof Error) return failed(summary);
      const s = summary;
      return html`<div class="grid2">
        <div class="card flush"><h3>By role</h3>
          <div class="list" style="margin-top:10px">${s.byRole.length ? s.byRole.map((r) => { const [k, l] = ROLE[r.role] || ['', words(r.role)]; return html`<div class="li"><span>${tag(k, l)}</span><span class="sm"><b>${r.n}</b> · ${r.verified} verified · ${r.marketing} opted in to news</span></div>`; }) : empty('Nobody has signed up yet.')}</div></div>
        <div class="card flush"><h3>Top places</h3>
          ${s.byPlace.length ? html`<div class="tbl" style="margin-top:10px;box-shadow:none"><table><thead><tr><th>Place</th><th>Role</th><th class="num">Sign-ups</th></tr></thead><tbody>
            ${s.byPlace.map((p) => html`<tr><td>${p.city}, ${p.country}</td><td>${(ROLE[p.role] || ['', words(p.role)])[1]}</td><td class="num">${p.n}</td></tr>`)}
          </tbody></table></div>` : empty('No sign-ups yet.')}
        </div>
      </div>
      ${s.last7.length ? html`<div class="card flush" style="margin-top:16px"><h3>Last 7 days</h3><div class="list" style="margin-top:10px">${s.last7.map((d) => html`<div class="li"><span class="mono">${d.day}</span><span class="sm">${(ROLE[d.role] || ['', words(d.role)])[1]}</span><b>${d.n}</b></div>`)}</div></div>` : ''}`;
    }

    function renderShell() {
      set(body, html`
        ${isAdmin ? html`<div class="row between" style="margin-bottom:14px">
          <div class="search">${ic('search')}<input id="pl-q" type="search" placeholder="Search by name, phone or email" aria-label="Search sign-ups" value="${f.q}"></div>
          <span class="row">
            <select id="pl-role" aria-label="Role"><option value="">Everyone</option>${Object.entries(ROLE).map(([k, [, l]]) => html`<option value="${k}"${k === f.role ? ' selected' : ''}>${l}</option>`)}</select>
            <input id="pl-country" placeholder="Country (ZA)" maxlength="2" aria-label="Country code" style="width:110px" value="${f.country}">
            <input id="pl-city" placeholder="City" aria-label="City" style="width:130px" value="${f.city}">
            <label class="chk"><input type="checkbox" id="pl-vf"${verifiedOnly ? ' checked' : ''}> Verified email only</label>
            <label class="chk"><input type="checkbox" id="pl-mk"${marketingOnly ? ' checked' : ''}> News opt-in only</label>
            <button class="btn ghost" data-a="csv">${ic('download')}CSV</button>
          </span></div>` : ''}
        <div id="pl-sum"></div>
        ${isAdmin ? html`<div id="pl-list" style="margin-top:22px"></div>` : ''}`);
      const sum = body.querySelector('#pl-sum');
      if (sum) set(sum, summaryBlock());
      if (isAdmin) renderList();
    }

    function renderList() {
      const el = body.querySelector('#pl-list'); if (!el) return;
      if (!page) { set(el, html`<div class="card empty"><span class="spin"></span> Loading…</div>`); return; }
      if (page instanceof Error) { set(el, failed(page)); return; }
      const rows = page.rows || [];
      set(el, html`<div class="sech"><h3 style="margin:0">Sign-ups</h3><span class="sm mut">${page.total} in total</span></div>
        <div class="tbl"><table><thead><tr><th>Person</th><th>Role</th><th>Contact</th><th>Place</th><th class="num">Referrals</th><th>News</th><th>Status</th><th>Signed up</th><th></th></tr></thead><tbody>
        ${rows.length ? rows.map((r) => { const [k, l] = ROLE[r.role] || ['', words(r.role)]; const [sk, sl] = PST[r.status] || ['', words(r.status)]; return html`<tr>
          <td><b>${r.firstName} ${r.lastName}</b></td>
          <td>${tag(k, l)}</td>
          <td>${r.phone}${r.email ? html`<span class="xs mut">${r.email}</span>${r.emailVerifiedAt ? tag('ok', 'Verified') : tag('warn', 'Not verified')}` : ''}</td>
          <td>${r.city}, ${r.country}</td>
          <td class="num">${r.referrals || 0}</td>
          <td>${r.marketing ? tag('ok', 'Yes') : html`<span class="mut">No</span>`}</td>
          <td><div class="row nw" style="gap:6px">${tag(sk, sl)}<select data-st="${r.id}" aria-label="Change status for ${r.firstName} ${r.lastName}" style="min-height:32px;font-size:13px">
            ${['new', 'contacted', 'invited', 'joined'].map((s) => html`<option value="${s}"${s === r.status ? ' selected' : ''}>${PST[s][1]}</option>`)}</select></div></td>
          <td>${when(r.createdAt)}</td>
          <td><button class="btn xs ghost" data-a="del" data-v="${r.id}" data-n="${r.firstName} ${r.lastName}" style="color:var(--sos)">Delete</button></td></tr>`; })
          : html`<tr><td colspan="9">${empty('No sign-ups match this filter.')}</td></tr>`}
        </tbody></table></div>
        <div class="row between" style="margin-top:12px"><span class="sm mut">Showing ${offset + 1}–${offset + rows.length} of ${page.total}</span>
          <span class="row"><button class="btn sm ghost" data-a="prev"${offset ? '' : ' disabled'}>Previous</button><button class="btn sm ghost" data-a="next"${offset + rows.length < page.total ? '' : ' disabled'}>Next</button></span></div>`);
    }

    async function loadSummary() {
      try { summary = await api.get('/v1/admin/prelaunch/summary'); } catch (e) { summary = e; }
      if (!alive) return;
      renderHead();
      const sum = body.querySelector('#pl-sum'); if (sum) set(sum, summaryBlock());
    }

    async function loadList() {
      if (!isAdmin) return;
      try { page = await api.get(`/v1/admin/prelaunch/signups?limit=${PAGE}&offset=${offset}&${query()}`); } catch (e) { page = e; }
      if (alive) renderList();
    }

    const offIn = on(body, 'input', '#pl-q', (e, i) => { f.q = i.value.trim(); offset = 0; clearTimeout(timer); timer = setTimeout(loadList, 300); });
    const offCh = on(body, 'change', '#pl-role, #pl-country, #pl-city, #pl-mk, #pl-vf', () => {
      f.role = body.querySelector('#pl-role').value;
      f.country = body.querySelector('#pl-country').value.trim();
      f.city = body.querySelector('#pl-city').value.trim();
      marketingOnly = body.querySelector('#pl-mk').checked;
      verifiedOnly = body.querySelector('#pl-vf').checked;
      offset = 0;
      loadList();
    });
    const offSt = on(body, 'change', 'select[data-st]', async (e, s) => {
      await act(null, () => api.post(`/v1/admin/prelaunch/signups/${s.dataset.st}/status`, { status: s.value }), 'Status saved');
      loadList();
    });

    const off = on(body, 'click', '[data-a]', async (e, b) => {
      const a = b.dataset.a;
      if (a === 'csv') {
        const p = query(marketingOnly ? { marketingOnly: 'true' } : {});
        await act(b, () => api.download(`/v1/admin/prelaunch/export.csv?${p}`, 'fuo-prelaunch-signups.csv'), 'CSV downloaded');
        return;
      }
      if (a === 'prev') { offset = Math.max(0, offset - PAGE); return loadList(); }
      if (a === 'next') { offset += PAGE; return loadList(); }
      if (a === 'del') {
        if (!(await confirmBox(`Delete ${b.dataset.n}'s sign-up?`, 'Use this only for a privacy request. It is removed for good and the deletion is in the audit log.', 'Delete', true))) return;
        const r = await act(b, () => api.del(`/v1/admin/prelaunch/signups/${b.dataset.v}`), 'Sign-up deleted');
        if (r) { if (offset && offset >= (page.total - 1)) offset -= PAGE; loadList(); loadSummary(); }
      }
    });

    renderShell(); loadSummary(); loadList();
    return () => { alive = false; offIn(); offCh(); offSt(); off(); clearTimeout(timer); };
  },
};
