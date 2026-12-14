// Risk and demand: danger reports from riders/drivers for review, and where trips are requested.
import * as api from '../api.js';
import { html, set, ic, tag, header, act, failed, empty, on, when, mapLink, words } from '../ui.js';

const CAT = { smash_and_grab: 'Smash-and-grab', hijacking: 'Hijacking', robbery: 'Robbery', roadblock: 'Roadblock', unsafe_area: 'Unsafe area', other: 'Other' };
const SEVERE = ['hijacking', 'robbery', 'smash_and_grab'];
const HOURS = [[6, 'Last 6 hours'], [24, 'Last 24 hours'], [72, 'Last 3 days'], [168, 'Last 7 days']];

// Demand cells are geohashes: decode to the centre point so staff can open the area on a map.
const B32 = '0123456789bcdefghjkmnpqrstuvwxyz';
function geohash(h) {
  let even = true; const lat = [-90, 90], lng = [-180, 180];
  for (const c of String(h).toLowerCase()) {
    const v = B32.indexOf(c); if (v < 0) return null;
    for (let m = 16; m >= 1; m >>= 1) { const r = even ? lng : lat; const mid = (r[0] + r[1]) / 2; if (v & m) r[0] = mid; else r[1] = mid; even = !even; }
  }
  return { lat: (lat[0] + lat[1]) / 2, lng: (lng[0] + lng[1]) / 2 };
}

export default {
  id: 'risk', title: 'Risk and demand', icon: 'flag', roles: ['admin', 'analyst'],
  mount({ head, body }, app) {
    let reports = null, demand = null, hours = 24, alive = true;

    function render() {
      const r = Array.isArray(reports) ? reports : [], d = Array.isArray(demand) ? demand : [];
      const req = d.reduce((s, x) => s + x.requests, 0), unf = d.reduce((s, x) => s + x.unfulfilled, 0);
      set(head, header({ title: 'Risk and demand', sub: 'Danger reports to check before they affect safety zones, and where riders are asking for trips', kpis: [
        { icon: 'flag', value: Array.isArray(reports) ? r.length : '…', label: 'reports to review', cls: r.length ? 'hot' : '' },
        { icon: 'route', value: Array.isArray(demand) ? req : '…', label: `trip requests (${HOURS.find((h) => h[0] === hours)[1].toLowerCase()})` },
        { icon: 'alert', value: Array.isArray(demand) ? (req ? `${Math.round((unf / req) * 100)}%` : '0%') : '…', label: 'requests with no driver', cls: unf ? 'hot' : '' },
        { icon: 'pin', value: Array.isArray(demand) ? d.length : '…', label: 'areas with requests' },
      ] }));
      const max = Math.max(1, ...d.map((x) => x.requests));
      set(body, html`<h2 class="first">Danger reports</h2>
        ${!reports ? html`<div class="card empty"><span class="spin"></span> Loading…</div>` : reports instanceof Error ? failed(reports) : r.length ? html`<div class="grid2">${r.map((x) => html`<div class="card flush">
          <div class="row between nw"><span class="lrow"><span class="ic" style="background:var(--pan2);color:${SEVERE.includes(x.category) ? 'var(--sos)' : 'var(--warn)'}">${ic('pin')}</span><b>${CAT[x.category] || words(x.category)}</b></span>${tag('warn', 'To review')}</div>
          ${x.note ? html`<p class="sm" style="margin-top:10px">${x.note}</p>` : html`<p class="sm mut" style="margin-top:10px">No description given.</p>`}
          <p class="xs mut" style="margin-top:6px">${x.reporter} · ${when(x.created_at)} · ${mapLink(x.lat, x.lng, 'See on map')}</p>
          <div class="row" style="margin-top:12px"><button class="btn sm brand" data-a="rev" data-v="${x.id}" data-d="accepted">${ic('check')}Accept</button><button class="btn sm ghost" data-a="rev" data-v="${x.id}" data-d="rejected">Reject</button></div>
          </div>`)}</div><p class="note">Accepted reports are used by analysts when they update the published safety zones.</p>` : html`<div class="card">${empty('No danger reports waiting for review.')}</div>`}
        <div class="sech" style="margin-top:32px"><h2 style="margin:0">Where riders want trips</h2>
          <div class="tabs" role="group" aria-label="Time window" style="margin:0">${HOURS.map(([h, l]) => html`<button data-a="hours" data-v="${h}" aria-pressed="${String(h === hours)}">${l}</button>`)}</div></div>
        ${!demand ? html`<div class="card empty"><span class="spin"></span> Loading…</div>` : demand instanceof Error ? failed(demand) : html`<div class="tbl"><table><thead><tr><th>Area</th><th>Requests</th><th class="num">No driver found</th><th class="num">Share unmet</th><th>Map</th></tr></thead><tbody>
          ${d.length ? d.map((x) => { const c = geohash(x.cell); const pct = x.requests ? Math.round((x.unfulfilled / x.requests) * 100) : 0; return html`<tr><td class="mono">${x.cell}</td>
            <td><div class="bar"><i style="width:${Math.max(3, (x.requests / max) * 100)}%"></i><b>${x.requests}</b></div></td><td class="num">${x.unfulfilled}</td>
            <td class="num">${pct ? tag(pct >= 30 ? 'bad' : 'warn', `${pct}%`) : '0%'}</td><td>${c ? mapLink(c.lat, c.lng, 'Open area') : ''}</td></tr>`; })
            : html`<tr><td colspan="5">${empty('No trip requests in this time window.')}</td></tr>`}
          </tbody></table></div><p class="note">Areas are about 1 km × 0.6 km. Busy areas with many unmet requests need more drivers.</p>`}`);
    }

    async function load() {
      const [a, b] = await Promise.allSettled([api.get('/v1/admin/risk-reports'), api.get(`/v1/admin/demand?hours=${hours}`)]);
      reports = a.status === 'fulfilled' ? a.value : a.reason;
      demand = b.status === 'fulfilled' ? b.value : b.reason;
      if (alive) render();
    }

    const off = on(body, 'click', '[data-a]', async (e, b) => {
      if (b.dataset.a === 'hours') { hours = Number(b.dataset.v); demand = null; render(); try { demand = await api.get(`/v1/admin/demand?hours=${hours}`); } catch (ex) { demand = ex; } if (alive) render(); return; }
      if (b.dataset.a === 'rev') {
        const r = await act(b, () => api.post(`/v1/admin/risk-reports/${b.dataset.v}/review`, { decision: b.dataset.d }), b.dataset.d === 'accepted' ? 'Report accepted' : 'Report rejected');
        if (r) { load(); app.refreshBadges(); }
      }
    });

    render(); load();
    return () => { alive = false; off(); };
  },
};
