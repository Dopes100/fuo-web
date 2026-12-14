// Drivers: applications by approval status, document review, approve/suspend, Drive My Car setup.
import * as api from '../api.js';
import { html, set, ic, tag, header, act, ask, confirmBox, failed, empty, on, person, plate, words, toast, when } from '../ui.js';

const DOC = { licence: 'Driver licence', pdp: 'Professional driving permit (PDP)', vehicle_registration: 'Vehicle registration', bank_confirmation: 'Bank confirmation letter', roadworthy: 'Roadworthy certificate', insurance: 'Insurance', police_clearance: 'Police clearance' };
const DOCST = { approved: ['ok', 'Approved', 'check'], pending: ['warn', 'Needs review'], rejected: ['bad', 'Rejected', 'x'], expired: ['bad', 'Expired'] };
const APPR = { pending: ['warn', 'Waiting for approval'], approved: ['ok', 'Approved'], rejected: ['bad', 'Rejected'], suspended: ['bad', 'Suspended'] };
const TABS = [['pending', 'Waiting for approval'], ['approved', 'Approved'], ['suspended', 'Suspended'], ['rejected', 'Rejected'], ['', 'All drivers']];

export default {
  id: 'drivers', title: 'Drivers', icon: 'car', roles: ['admin'],
  mount({ head, body }, app) {
    let status = 'pending', list = null, counts = {}, alive = true;

    async function loadCounts() {
      try {
        const all = await api.get('/v1/admin/drivers');
        counts = all.reduce((m, d) => { m[d.approval_status] = (m[d.approval_status] || 0) + 1; return m; }, { all: all.length });
      } catch { counts = {}; }
      if (!alive) return;
      set(head, header({ title: 'Drivers', sub: 'Check documents, approve new drivers and suspend drivers when needed', kpis: [
        { icon: 'doc', value: counts.pending ?? 0, label: 'waiting for approval', cls: counts.pending ? 'hot' : '' },
        { icon: 'check', value: counts.approved ?? 0, label: 'approved drivers' },
        { icon: 'lock', value: counts.suspended ?? 0, label: 'suspended' },
        { icon: 'x', value: counts.rejected ?? 0, label: 'rejected' },
      ] }));
    }

    function render() {
      const tabs = html`<div class="tabs" role="group" aria-label="Filter drivers">${TABS.map(([k, l]) => html`<button data-a="tab" data-v="${k}" aria-pressed="${String(k === status)}">${l}</button>`)}</div>`;
      if (!list) { set(body, html`${tabs}<div class="card empty"><span class="spin"></span> Loading…</div>`); return; }
      if (list instanceof Error) { set(body, html`${tabs}${failed(list)}`); return; }
      set(body, html`${tabs}${list.length ? html`<div class="grid2">${list.map(card)}</div>` : html`<div class="card">${empty(status === 'pending' ? 'No driver applications are waiting.' : 'No drivers here.')}</div>`}
        <p class="note">Document files can't be opened from this list yet: the drivers list from the server doesn't include the file links. Ask the driver to resend a document if you need to see it.</p>`);
    }

    function card(d) {
      const docs = d.documents || [];
      const pendingDocs = docs.filter((x) => x.status === 'pending').length;
      const allOk = docs.length > 0 && docs.every((x) => x.status === 'approved');
      const [k, t] = APPR[d.approval_status] || ['', words(d.approval_status)];
      return html`<div class="card flush">
        <div class="row between nw">${person(d.full_name, d.phone)}${tag(k, t)}</div>
        <div class="row" style="margin-top:12px">${d.make_model ? html`<span class="sm">${d.make_model}</span>` : html`<span class="sm mut">No vehicle registered</span>`}${plate(d.plate)}${d.ride_class ? tag('', words(d.ride_class)) : ''}${d.rating ? tag('', `★ ${Number(d.rating).toFixed(2)}`) : ''}</div>
        <div class="list sm">${docs.length ? docs.map((x) => {
          const [dk, dt, di] = DOCST[x.status] || ['', words(x.status)];
          return html`<div class="li"><span><b>${DOC[x.kind] || words(x.kind)}</b>${x.expiresOn ? html`<span class="xs mut" style="display:block">Expires ${when(x.expiresOn).replace(/ \d\d:\d\d$/, '')}</span>` : ''}</span>
            <span class="row">${tag(dk, dt, di)}${x.status === 'pending' ? html`<button class="btn xs brand" data-a="doc" data-v="${x.id}" data-d="approved" data-n="${DOC[x.kind] || words(x.kind)}">Approve</button><button class="btn xs ghost" data-a="doc" data-v="${x.id}" data-d="rejected" data-n="${DOC[x.kind] || words(x.kind)}">Reject</button>` : ''}
            ${x.key || x.storageKey ? html`<button class="btn xs ghost" data-a="file" data-k="${x.key || x.storageKey}">${ic('eye')}View</button>` : ''}</span></div>`;
        }) : html`<div class="li"><span class="mut">No documents uploaded yet</span></div>`}</div>
        ${d.approval_status === 'pending' && !allOk ? html`<p class="note">${pendingDocs ? `${pendingDocs} document${pendingDocs > 1 ? 's' : ''} still to check.` : 'Some documents are missing or rejected.'} Approve every document before approving the driver.</p>` : ''}
        <div class="row" style="margin-top:12px">
          ${d.approval_status === 'pending' ? html`<button class="btn brand sm" data-a="status" data-v="${d.id}" data-s="approved" data-n="${d.full_name}" ${allOk ? '' : 'disabled'}>${ic('check')}Approve driver</button><button class="btn ghost sm" data-a="status" data-v="${d.id}" data-s="rejected" data-n="${d.full_name}">Reject application</button>` : ''}
          ${d.approval_status === 'approved' ? html`<button class="btn ghost sm" data-a="status" data-v="${d.id}" data-s="suspended" data-n="${d.full_name}">Suspend driver</button>` : ''}
          ${['suspended', 'rejected'].includes(d.approval_status) ? html`<button class="btn ghost sm" data-a="status" data-v="${d.id}" data-s="approved" data-n="${d.full_name}">Approve again</button>` : ''}
          <button class="btn ghost sm" data-a="dmc" data-v="${d.id}" data-n="${d.full_name}">${ic('car')}Drive My Car setup</button>
        </div></div>`;
    }

    async function load() {
      list = null; render();
      try { list = await api.get(`/v1/admin/drivers${status ? `?status=${status}` : ''}`); } catch (e) { list = e; }
      if (alive) render();
    }

    const off = on(body, 'click', '[data-a]', async (e, b) => {
      const a = b.dataset.a;
      if (a === 'tab') { status = b.dataset.v; return load(); }
      if (a === 'doc') {
        let note;
        if (b.dataset.d === 'rejected') {
          const v = await ask({ title: `Reject ${b.dataset.n}?`, text: 'Tell the driver what is wrong so they can upload it again.', fields: [{ name: 'note', label: 'Reason', type: 'textarea', required: true, maxlength: 300, placeholder: 'e.g. The photo is blurry' }], confirm: 'Reject document', danger: true });
          if (!v) return;
          note = v.note;
        }
        const r = await act(b, () => api.post(`/v1/admin/documents/${b.dataset.v}/review`, { decision: b.dataset.d, ...(note ? { note } : {}) }), b.dataset.d === 'approved' ? 'Document approved' : 'Document rejected');
        if (r) { await load(); loadCounts(); }
        return;
      }
      if (a === 'file') {
        try { const url = await api.fileLink(b.dataset.k); window.open(url, '_blank', 'noopener'); } catch (ex) { toast(ex.message, true); }
        return;
      }
      if (a === 'status') {
        const s = b.dataset.s, n = b.dataset.n;
        let reason;
        if (s === 'approved') {
          if (!(await confirmBox(`Approve ${n}?`, `${n} will be able to go online and receive trips.`, 'Approve driver'))) return;
        } else {
          const v = await ask({ title: s === 'suspended' ? `Suspend ${n}?` : `Reject ${n}'s application?`, text: s === 'suspended' ? 'They go offline straight away and can\'t receive trips until approved again.' : 'They will not be able to drive with FUO.', fields: [{ name: 'reason', label: 'Reason (kept in the audit log)', type: 'textarea', required: true, maxlength: 300 }], confirm: s === 'suspended' ? 'Suspend driver' : 'Reject application', danger: true });
          if (!v) return;
          reason = v.reason;
        }
        const r = await act(b, () => api.post(`/v1/admin/drivers/${b.dataset.v}/status`, { status: s, ...(reason ? { reason } : {}) }), s === 'approved' ? `${n} is approved` : s === 'suspended' ? `${n} is suspended` : 'Application rejected');
        if (r) { await load(); loadCounts(); app.refreshBadges(); }
        return;
      }
      if (a === 'dmc') {
        const cur = (Array.isArray(list) ? list.find((x) => x.id === b.dataset.v) : null) || {};
        const sp = cur.support_partner || {};
        const v = await ask({
          title: `Drive My Car: ${b.dataset.n}`,
          text: 'For Drive My Car trips the driver needs a support partner (who drops them at the rider and picks them up after) and an insurance reference. Both are needed to get these trips.',
          fields: [
            { name: 'name', label: 'Support partner name', placeholder: 'Leave empty to remove the partner', maxlength: 80, value: sp.name || '' },
            { name: 'phone', label: 'Partner phone', type: 'tel', placeholder: '+27…', maxlength: 20, value: sp.phone || '' },
            { name: 'vehicle', label: 'Partner vehicle', placeholder: 'e.g. White Toyota Etios', maxlength: 80, value: sp.vehicle || '' },
            { name: 'plate', label: 'Partner number plate', maxlength: 20, value: sp.plate || '' },
            { name: 'insuranceRef', label: 'Insurance reference', placeholder: 'Leave empty to remove', maxlength: 80, value: cur.dmc_insurance_ref || '' },
          ], confirm: 'Save' });
        if (!v) return;
        if (v.name && v.name.length < 2) { toast('Enter the partner\'s full name.', true); return; }
        const supportPartner = v.name ? { name: v.name, phone: v.phone, vehicle: v.vehicle, plate: v.plate } : null;
        const saved = await act(b, () => api.put(`/v1/admin/drivers/${b.dataset.v}/dmc`, { supportPartner, insuranceRef: v.insuranceRef || null }),
          supportPartner && v.insuranceRef ? 'Saved: this driver can get Drive My Car trips' : 'Saved. Both a partner and insurance are needed for Drive My Car trips.');
        if (saved) await load();
      }
    });

    loadCounts(); load();
    return () => { alive = false; off(); };
  },
};
