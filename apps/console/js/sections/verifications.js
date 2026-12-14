// Identity verifications waiting for a person: ID photo + selfie, approve or reject.
// Only the last 3 digits of an ID number are ever shown.
import * as api from '../api.js';
import { html, set, ic, tag, header, act, ask, confirmBox, failed, empty, on, person, when, words } from '../ui.js';

const REASON = { passport_needs_manual_check: 'Passport: needs a manual check', duplicate_id_number: 'The same ID number is already verified on another account', face_mismatch: 'Selfie may not match the ID photo' };
const maskId = (s) => `•••${String(s || '').replace(/[^0-9A-Za-z]/g, '').slice(-3)}`;
function age(dob) {
  if (!dob) return null;
  const d = new Date(dob), n = new Date();
  let a = n.getFullYear() - d.getFullYear();
  if (n < new Date(n.getFullYear(), d.getMonth(), d.getDate())) a--;
  return isNaN(a) ? null : a;
}

export default {
  id: 'verifications', title: 'Verifications', icon: 'shieldc', roles: ['admin', 'support'],
  mount({ head, body }, app) {
    let list = null, alive = true;
    const urls = [];

    function render() {
      set(head, header({ title: 'Identity verifications', sub: 'ID documents and selfies that the automatic check could not decide', kpis: [
        { icon: 'shieldc', value: Array.isArray(list) ? list.length : '…', label: 'waiting for review', cls: Array.isArray(list) && list.length ? 'hot' : '' },
        { icon: 'alert', value: Array.isArray(list) ? list.filter((v) => v.same_id_on_other_accounts > 0).length : '…', label: 'same ID on another account' },
      ] }));
      if (!list) { set(body, html`<div class="card empty"><span class="spin"></span> Loading…</div>`); return; }
      if (list instanceof Error) { set(body, failed(list)); return; }
      set(body, list.length ? html`<div class="grid2">${list.map((v) => {
        const a = age(v.date_of_birth);
        return html`<div class="card flush" data-id="${v.id}">
          <div class="row between nw">${person(v.full_name, `Sent ${when(v.created_at)}`)}${tag('warn', 'Needs review')}</div>
          <div class="list sm">
            <div class="li"><span class="mut">Document</span><b>${v.id_type === 'sa_id' ? 'South African ID' : 'Passport'}</b></div>
            <div class="li"><span class="mut">${v.id_type === 'sa_id' ? 'ID number' : 'Passport number'}</span><b class="mono">${maskId(v.id_number)}</b></div>
            ${a != null ? html`<div class="li"><span class="mut">Age</span><b>${a}${a < 18 ? ' (under 18)' : ''}</b></div>` : ''}
            ${v.gender_from_id ? html`<div class="li"><span class="mut">Gender on ID</span><b>${words(v.gender_from_id)}</b></div>` : ''}
            ${v.reason ? html`<div class="li"><span class="mut">Why it needs a person</span><span>${REASON[v.reason] || words(v.reason)}</span></div>` : ''}
          </div>
          ${v.same_id_on_other_accounts > 0 ? html`<div class="alert bad">${ic('alert')}<div class="sm"><b>Possible fraud:</b> this ID number is on ${v.same_id_on_other_accounts} other account${v.same_id_on_other_accounts > 1 ? 's' : ''}.</div></div>` : ''}
          <div class="photos" data-photos>
            <figure class="photo" style="margin:0" data-slot="doc"><span>ID photo<br><button class="btn xs ghost" style="margin-top:8px" data-a="photos" data-v="${v.id}">${ic('eye')}Show photos</button></span></figure>
            <figure class="photo" style="margin:0" data-slot="selfie"><span>Selfie</span></figure>
          </div>
          <div class="row nw" style="margin-top:12px"><button class="btn ghost" style="flex:1" data-a="reject" data-v="${v.id}" data-n="${v.full_name}">Reject</button><button class="btn brand" style="flex:1" data-a="approve" data-v="${v.id}" data-n="${v.full_name}">${ic('check')}Approve</button></div>
        </div>`;
      })}</div><p class="note">ID numbers are stored encrypted. Only the last 3 digits are shown. Photo links work for 5 minutes.</p>`
        : html`<div class="card">${empty('No identity checks are waiting. Most are decided automatically.')}</div>`);
    }

    async function load() {
      try { list = await api.get('/v1/admin/verifications'); } catch (e) { list = e; }
      if (alive) render();
    }

    async function showPhoto(slot, key, label) {
      try {
        const url = await api.fileObjectUrl(key);
        urls.push(url);
        set(slot, html`<img src="${url}" alt="${label}">`);
        slot.querySelector('img').onerror = () => set(slot, html`<span>${label}: this file could not be opened.</span>`);
      } catch (e) {
        set(slot, html`<span>${ic('doc')}<br>${label}: ${e.message}</span>`);
      }
    }

    const off = on(body, 'click', '[data-a]', async (e, b) => {
      const id = b.dataset.v, v = Array.isArray(list) && list.find((x) => x.id === id);
      if (b.dataset.a === 'photos' && v) {
        const card = body.querySelector(`[data-id="${CSS.escape(id)}"]`);
        set(card.querySelector('[data-slot=doc]'), html`<span class="spin"></span>`);
        await Promise.all([showPhoto(card.querySelector('[data-slot=doc]'), v.document_key, 'ID photo'), showPhoto(card.querySelector('[data-slot=selfie]'), v.selfie_key, 'Selfie')]);
        return;
      }
      if (b.dataset.a === 'approve') {
        if (!(await confirmBox(`Approve ${b.dataset.n}?`, 'Only approve if the selfie matches the ID photo and the document looks genuine.', 'Approve'))) return;
        const r = await act(b, () => api.post(`/v1/admin/verifications/${id}/decide`, { approve: true }), `${b.dataset.n} is verified`);
        if (r) { await load(); app.refreshBadges(); }
      }
      if (b.dataset.a === 'reject') {
        const x = await ask({ title: `Reject ${b.dataset.n}'s check?`, text: 'The person is told why and can try again in the app.', fields: [{ name: 'note', label: 'Reason they will see', type: 'textarea', required: true, maxlength: 500, placeholder: 'e.g. The selfie does not match the ID photo' }], confirm: 'Reject', danger: true });
        if (!x) return;
        const r = await act(b, () => api.post(`/v1/admin/verifications/${id}/decide`, { approve: false, note: x.note }), 'Check rejected');
        if (r) { await load(); app.refreshBadges(); }
      }
    });

    render(); load();
    return () => { alive = false; off(); urls.forEach((u) => URL.revokeObjectURL(u)); };
  },
};
