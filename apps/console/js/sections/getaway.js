// FUO Getaway: holiday bookings by status, what is paid, and replacing a driver in an emergency.
import * as api from '../api.js';
import { html, set, tag, header, act, ask, failed, empty, on, when, rands, words, shortId } from '../ui.js';

const GST = {
  pending: ['warn', 'Waiting for payment'], confirmed: ['ok', 'Confirmed'], replacing: ['warn', 'Finding a new driver'],
  in_progress: ['blue', 'On the road'], completed: ['ok', 'Completed'], cancelled: ['', 'Cancelled'],
};
const FILTER = [['', 'All'], ['pending', 'Waiting'], ['confirmed', 'Confirmed'], ['replacing', 'Replacing'], ['in_progress', 'On the road'], ['completed', 'Completed'], ['cancelled', 'Cancelled']];

export default {
  id: 'getaway', title: 'FUO Getaway', nav: 'Getaway', icon: 'route', roles: ['admin', 'support'],
  mount({ head, body }, app) {
    let rows = null, status = '', alive = true;

    function renderHead() {
      const r = Array.isArray(rows) ? rows : [];
      const active = r.filter((x) => ['confirmed', 'in_progress', 'replacing'].includes(x.status));
      set(head, header({ title: 'FUO Getaway', sub: 'Holiday travel with a private driver: bookings, payments and driver replacement', kpis: [
        { icon: 'route', value: Array.isArray(rows) ? r.length : '…', label: status ? `${words(status)} bookings` : 'bookings shown' },
        { icon: 'clock', value: active.length, label: 'confirmed or on the road' },
        { icon: 'wallet', value: rands(r.reduce((s, x) => s + Number(x.total_cents || 0), 0)), label: 'value of these bookings' },
        { icon: 'bank', value: rands(r.reduce((s, x) => s + Number(x.paid_cents || 0), 0)), label: 'paid so far' },
      ] }));
    }

    function render() {
      renderHead();
      set(body, html`<div class="tabs" role="group" aria-label="Booking status">${FILTER.map(([k, l]) => html`<button data-a="st" data-v="${k}" aria-pressed="${String(k === status)}">${l}</button>`)}</div>
        <div id="gw-t"></div>`);
      renderTable();
    }

    function renderTable() {
      const el = body.querySelector('#gw-t'); if (!el) return;
      if (!rows) { set(el, html`<div class="card empty"><span class="spin"></span> Loading…</div>`); return; }
      if (rows instanceof Error) { set(el, failed(rows)); return; }
      set(el, html`<div class="tbl"><table><thead><tr><th>Booking</th><th>Depart</th><th>Return</th><th>Travel</th><th class="num">Total</th><th>Paid</th><th>Driver</th><th>Status</th><th></th></tr></thead><tbody>
        ${rows.length ? rows.map((b) => {
          const [k, l] = GST[b.status] || ['', words(b.status)];
          const pct = b.total_cents ? Math.min(100, Math.round((Number(b.paid_cents || 0) / Number(b.total_cents)) * 100)) : 0;
          return html`<tr>
            <td><b>${b.ref}</b><span class="xs mut">${b.destination_address}</span></td>
            <td>${when(b.depart_at)}</td>
            <td>${b.return_at ? when(b.return_at) : html`<span class="mut">-</span>`}</td>
            <td>${words(b.category)}<span class="xs mut">${words(b.arrangement)}</span></td>
            <td class="num">${rands(b.total_cents)}</td>
            <td><span class="sm">${rands(b.paid_cents)} <span class="mut">(${pct}%)</span></span><div class="meter" style="height:6px"><i style="width:${pct}%"></i></div></td>
            <td class="mono">${b.driver_id ? shortId(b.driver_id) : html`<span class="mut">None yet</span>`}</td>
            <td>${tag(k, l)}</td>
            <td>${['pending', 'confirmed', 'replacing', 'in_progress'].includes(b.status) ? html`<button class="btn xs ghost" data-a="replace" data-v="${b.id}" data-r="${b.ref}">Replace driver</button>` : ''}</td></tr>`;
        }) : html`<tr><td colspan="9">${empty('No Getaway bookings with this status.')}</td></tr>`}
      </tbody></table></div><p class="note">Replacing a driver releases the holiday to other approved shuttle drivers and keeps the customer's dates. Vehicles are approved for Getaway categories under Vehicles.</p>`);
    }

    async function load() {
      try { rows = await api.get(`/v1/admin/getaway/bookings${status ? `?status=${status}` : ''}`); } catch (e) { rows = e; }
      if (alive) { renderHead(); renderTable(); }
    }

    const off = on(body, 'click', '[data-a]', async (e, b) => {
      const a = b.dataset.a;
      if (a === 'st') { status = b.dataset.v; rows = null; render(); return load(); }
      if (a === 'replace') {
        const v = await ask({
          title: `Replace the driver on ${b.dataset.r}?`, danger: true,
          text: 'Use this for an emergency, breakdown or illness. The holiday goes back to the other approved shuttle drivers; the customer keeps their dates and price.',
          fields: [{ name: 'reason', label: 'Reason (kept in the audit log and shown to the customer)', type: 'textarea', required: true, minlength: 3, maxlength: 300 }],
          confirm: 'Replace driver',
        });
        if (!v) return;
        const r = await act(b, () => api.post(`/v1/admin/getaway/bookings/${b.dataset.v}/replace-driver`, { reason: v.reason }), 'Driver replaced. The holiday is offered to other drivers.');
        if (r) load();
      }
    });

    render(); load();
    return () => { alive = false; off(); };
  },
};
