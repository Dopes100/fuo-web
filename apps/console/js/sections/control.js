// Control room: open incidents (live over the WebSocket, with polling as a fallback), incident detail,
// dispatching response units, unit status and live trips.
import * as api from '../api.js';
import { html, set, ic, tag, header, when, hm, ago, mapLink, act, toast, ask, failed, empty, on, words } from '../ui.js';

export const KIND = { sos: 'SOS', duress: 'Duress PIN (silent)', unsafe: 'Feels unsafe', route_deviation: 'Route deviation', unusual_stop: 'Unusual stop', crash: 'Crash', harassment: 'Harassment', other: 'Other' };
const EMERGENCY = ['sos', 'duress', 'crash'];
const STATUS = { open: ['bad', 'New'], acknowledged: ['warn', 'Acknowledged'], dispatched: ['blue', 'Unit sent'], resolved: ['ok', 'Resolved'], false_alarm: ['', 'False alarm'] };
const incTag = (s) => { const [k, t] = STATUS[s] || ['', words(s)]; return tag(k, t); };
const kindIcon = (k) => (EMERGENCY.includes(k) ? 'sos' : k === 'route_deviation' ? 'route' : k === 'unusual_stop' ? 'clock' : k === 'duress' ? 'lock' : 'alert');
const TRIP = { accepted: 'Driver on the way', arrived: 'Driver at pickup', in_progress: 'On trip' };
const UNIT = { available: ['ok', 'Available'], dispatched: ['warn', 'Dispatched'], offline: ['', 'Off duty'], on_scene: ['blue', 'On scene'] };

function km(a, b) {
  if (a?.lat == null || b?.lat == null) return null;
  const R = 6371, r = (x) => (x * Math.PI) / 180;
  const dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function eventLine(e) {
  const d = e.data || {};
  switch (e.type) {
    case 'raised': return ['s', `Alert raised: ${KIND[d.kind] || words(d.kind)}${d.silent ? ' (silent)' : ''}`];
    case 'acknowledge': return ['a', `Acknowledged by the control room${d.note ? `: ${d.note}` : ''}`];
    case 'unit_dispatched': return ['a', `Unit ${d.unit} sent${d.distanceM != null ? ` (${(d.distanceM / 1000).toFixed(1)} km away)` : ''}`];
    case 'resolve': return ['k', `Resolved${d.note ? `: ${d.note}` : ''}`];
    case 'false_alarm': return ['k', `Closed as a false alarm${d.note ? `: ${d.note}` : ''}`];
    default: return ['', `${words(e.type)}${d.note ? `: ${d.note}` : ''}`];
  }
}

export default {
  id: 'control', title: 'Control room', icon: 'shield', roles: ['security', 'admin'],
  mount({ head, body }, app) {
    const st = { incidents: null, units: [], trips: [], sel: null, detail: null, err: null, live: 'connecting', known: new Set(), first: true };
    let ws = null, wsRetry = 0, wsTimer = null, poll = null, debounce = null, alive = true;

    set(body, html`<div id="cr-ban"></div><div class="sgrid">
      <div><div class="sech"><h3>Open alerts</h3><button class="btn xs ghost" data-a="reload">${ic('refresh')}Refresh</button></div><div id="cr-list"></div></div>
      <div class="det" id="cr-det"></div>
      <div><div class="sech"><h3>Response units</h3></div><div id="cr-units"></div>
        <h3 style="margin:22px 0 12px">Trips on the road</h3><div id="cr-trips"></div></div>
    </div>`);
    const $ = (id) => body.querySelector(id);

    function renderHead() {
      const l = st.incidents || [];
      const sos = l.filter((i) => EMERGENCY.includes(i.kind)).length;
      const av = st.units.filter((u) => u.status === 'available').length;
      const live = st.live === 'ready' ? ['Live feed connected', ''] : st.live === 'connecting' ? ['Connecting to live feed…', 'off'] : ['Live feed lost: checking every 15 seconds', 'off'];
      set(head, header({ title: 'Security control room', sub: 'FUO SOS and safety alerts, response units and trips on the road', live: live[0], liveClass: live[1],
        kpis: [
          { icon: 'sos', value: sos, label: 'emergency alerts open', cls: sos ? 'sosk' : '' },
          { icon: 'alert', value: l.length, label: 'open alerts in total', cls: l.length && !sos ? 'hot' : '' },
          { icon: 'shield', value: `${av}/${st.units.length}`, label: 'units available' },
          { icon: 'car', value: st.trips.length, label: 'trips on the road' },
        ] }));
    }

    function renderList() {
      const l = st.incidents;
      if (st.err && !l) { set($('#cr-list'), failed(st.err)); return; }
      if (!l) { set($('#cr-list'), html`<div class="card empty"><span class="spin"></span> Loading…</div>`); return; }
      const sos = l.filter((i) => EMERGENCY.includes(i.kind));
      set($('#cr-ban'), sos.length ? html`<div class="sosban" role="alert">${ic('sos')}<div><b>${sos.length} emergency alert${sos.length > 1 ? 's' : ''} open</b><div class="sm">Respond now: check the person, then send the nearest unit.</div></div></div>` : '');
      set($('#cr-list'), l.length ? html`${l.map((i) => {
        const em = EMERGENCY.includes(i.kind);
        return html`<button class="inc ${em ? 'sos' : ''} ${em && i.status === 'open' ? 'pulse' : ''} ${i.status === 'open' ? 'new' : ''}" data-a="sel" data-v="${i.id}" aria-pressed="${String(i.id === st.sel)}">
          <span class="ic">${ic(kindIcon(i.kind))}</span>
          <span class="b"><span class="row between nw"><b>${KIND[i.kind] || words(i.kind)}${i.silent ? html` <span class="tag bad">Silent</span>` : ''}</b>${incTag(i.status)}</span>
          <span class="sm">${i.reporter || 'Unknown person'} · ${words(i.reporter_role || '')}</span>
          <span class="xs mut">${i.ref || ''} · ${ago(i.created_at)}${i.trip_ref ? ` · trip ${i.trip_ref}` : ''}${(i.units || []).length ? ` · ${(i.units || []).map((u) => u.unit).join(', ')}` : ''}</span></span></button>`;
      })}` : html`<div class="card flush empty">${ic('shieldc')}<p style="margin-top:6px"><b>No open alerts.</b></p><p class="sm">New SOS and safety alerts appear here straight away.</p></div>`);
    }

    function renderSide() {
      set($('#cr-units'), st.units.length ? html`<div class="list" style="margin-top:0">${st.units.map((u) => {
        const [k, t] = UNIT[u.status] || ['', words(u.status)];
        return html`<div class="li raised"><span class="lrow"><span class="ic" style="background:var(--pan2);color:var(--blue)">${ic('shield')}</span><span><span class="row" style="gap:8px"><b>${u.callsign}</b>${tag(k, t)}</span><span class="xs mut" style="display:block">${u.provider || words(u.kind)} · ${ago(u.updated_at)}</span></span></span>
          ${u.status === 'offline' ? html`<button class="btn xs ghost" data-a="unit" data-v="${u.callsign}" data-s="available">Back on duty</button>` : u.status === 'available' ? html`<button class="btn xs ghost" data-a="unit" data-v="${u.callsign}" data-s="offline">Off duty</button>` : ''}</div>`;
      })}</div>` : html`<div class="card flush">${empty('No response units are set up.')}</div>`);
      set($('#cr-trips'), st.trips.length ? html`<div class="tbl"><table><thead><tr><th>Trip</th><th>Status</th><th>Last position</th></tr></thead><tbody>${st.trips.map((t) => html`<tr><td><b>${t.ref}</b><span class="xs mut">${words(t.ride_class)}</span></td><td>${TRIP[t.status] || words(t.status)}</td><td>${t.lat != null ? html`${mapLink(t.lat, t.lng, 'Map')}<span class="xs mut">${t.updated_at ? ago(t.updated_at) : ''}</span>` : html`<span class="mut sm">No GPS yet</span>`}</td></tr>`)}</tbody></table></div>`
        : html`<div class="card flush">${empty('No trips on the road right now.')}</div>`);
    }

    function renderDetail() {
      const el = $('#cr-det');
      const keep = el.querySelector('#cr-note')?.value || '';
      const row = (st.incidents || []).find((x) => x.id === st.sel);
      const d = st.detail && st.detail.id === st.sel ? st.detail : null;
      if (!st.sel || !row) { set(el, html`<div class="card flush empty">${ic('shield')}<p style="margin-top:6px">Choose an alert to see the details and respond.</p></div>`); return; }
      if (!d) { set(el, html`<div class="card flush empty"><span class="spin"></span> Loading alert…</div>`); return; }
      const em = EMERGENCY.includes(d.kind);
      const closed = ['resolved', 'false_alarm'].includes(d.status);
      const pos = d.lat != null ? { lat: d.lat, lng: d.lng } : null;
      const near = st.units.filter((u) => u.status === 'available').map((u) => ({ u, d: km(pos, u) })).sort((a, b) => (a.d ?? 1e9) - (b.d ?? 1e9));
      const sent = (row.units || []);
      set(el, html`<div class="card flush" ${em ? html`style="box-shadow:inset 0 4px 0 var(--sos),var(--sh)"` : ''}>
        <div class="row between"><h3 style="font-size:21px">${d.ref || 'Alert'} · ${KIND[d.kind] || words(d.kind)}</h3>${incTag(d.status)}</div>
        <p class="sm mut" style="margin-top:6px">Raised ${when(d.created_at)} (${ago(d.created_at)}) · severity ${d.severity} of 5</p>
        ${d.silent ? html`<div class="alert sos">${ic('lock')}<div><b>Silent alert: do not call</b><div class="sm">The person raised a hidden alert and may be under threat. Their phone shows nothing. Track and send help quietly.</div></div></div>` : ''}
        <div class="list sm">
          <div class="li"><span class="mut">Person</span><b>${row.reporter || 'Unknown'} (${words(d.reporter_role || '')})</b></div>
          ${row.reporter_phone && !d.silent ? html`<div class="li"><span class="mut">Phone</span><a href="tel:${row.reporter_phone}"><b>${row.reporter_phone}</b></a></div>` : ''}
          ${row.trip_ref ? html`<div class="li"><span class="mut">Trip</span><b>${row.trip_ref}</b></div>` : ''}
          <div class="li"><span class="mut">Location</span>${pos ? html`<span><b>${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)}</b> · ${mapLink(pos.lat, pos.lng)}</span>` : html`<span class="mut">No location sent</span>`}</div>
          ${d.description ? html`<div class="li"><span class="mut">What they said</span><span>${d.description}</span></div>` : ''}
          ${sent.length ? html`<div class="li"><span class="mut">Units sent</span><span>${sent.map((u) => html`${tag('blue', `${u.unit}: ${words(u.status)}`, 'shield')} `)}</span></div>` : ''}
          ${d.trail?.length ? html`<div class="li"><span class="mut">Trip GPS trail</span><span>${d.trail.length} points · last ${mapLink(d.trail[0].lat, d.trail[0].lng, hm(d.trail[0].recorded_at))}</span></div>` : ''}
        </div>
        ${closed ? html`<div class="alert ok">${ic('check')}<div class="sm">Closed. ${d.resolution || ''}</div></div>` : html`
          <div class="row" style="margin-top:14px">
            ${d.status === 'open' ? html`<button class="btn ghost" data-a="ack">${ic('check')}Acknowledge</button>` : ''}
            <button class="btn ${em ? 'sos' : 'brand'}" data-a="dispatch" ${pos ? '' : 'disabled'}>${ic('shield')}Send nearest unit</button>
          </div>
          ${!pos ? html`<p class="note">This alert has no location, so a unit can't be sent automatically. Call the person to find out where they are.</p>` : ''}
          ${pos && near.length ? html`<h3 style="margin-top:16px">Or choose a unit</h3><div class="list">${near.map(({ u, d: dist }, n) => html`<div class="li"><span class="lrow"><span class="ic" style="color:var(--blue)">${ic('shield')}</span><span><b>${u.callsign}</b> ${n === 0 ? tag('ok', 'Nearest') : ''}<span class="sm mut" style="display:block">${dist != null ? `${dist.toFixed(1)} km away` : 'Position unknown'}</span></span></span><button class="btn sm ghost" data-a="dispatch-unit" data-v="${u.id}">Send</button></div>`)}</div>`
            : pos ? html`<p class="note">No units are available right now.</p>` : ''}
          <label for="cr-note">What happened (needed to close the alert)</label>
          <textarea id="cr-note" placeholder="e.g. Spoke to the rider, all safe. Unit stood down."></textarea>
          <div class="row" style="margin-top:10px"><button class="btn brand" data-a="close" data-v="resolve">${ic('check')}Mark resolved</button><button class="btn ghost" data-a="close" data-v="false_alarm">Close as false alarm</button></div>`}
        <h3 style="margin-top:18px">Timeline</h3>
        <div class="feed">${(d.events || []).map((e) => { const [c, t] = eventLine(e); return html`<div class="${c}"><time>${hm(e.at)}</time><span>${t}</span></div>`; })}</div>
      </div>`);
      const n = el.querySelector('#cr-note'); if (n) n.value = keep;
    }

    async function loadDetail() {
      if (!st.sel) { st.detail = null; renderDetail(); return; }
      try { st.detail = await api.get(`/v1/control/incidents/${st.sel}`); } catch (e) { st.detail = null; toast(e.message, true); }
      if (alive) renderDetail();
    }

    async function load() {
      try {
        const [inc, units, trips] = await Promise.all([api.get('/v1/control/incidents'), api.get('/v1/control/units'), api.get('/v1/control/live-trips')]);
        if (!alive) return;
        const fresh = inc.filter((i) => !st.known.has(i.id));
        if (!st.first && fresh.length) {
          const em = fresh.find((i) => EMERGENCY.includes(i.kind));
          toast(em ? `New ${KIND[em.kind]} alert from ${em.reporter || 'a user'}` : `New alert: ${KIND[fresh[0].kind] || fresh[0].kind}`, !!em);
        }
        st.first = false;
        inc.forEach((i) => st.known.add(i.id));
        st.incidents = inc; st.units = units; st.trips = trips; st.err = null;
        if (!st.sel || !inc.find((i) => i.id === st.sel)) st.sel = inc[0]?.id || null;
      } catch (e) { st.err = e; }
      renderHead(); renderList(); renderSide();
      await loadDetail();
    }
    const soon = () => { clearTimeout(debounce); debounce = setTimeout(load, 300); };

    // ---- Live feed ----
    async function connect() {
      if (!alive) return;
      let token;
      try { token = await api.token(); } catch { return; }
      try { ws = new WebSocket(api.wsUrl()); } catch { scheduleReconnect(); return; }
      ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token }));
      ws.onmessage = (m) => {
        let ev; try { ev = JSON.parse(m.data); } catch { return; }
        if (ev.type === 'ready') { st.live = 'ready'; wsRetry = 0; renderHead(); return; }
        if (['incident', 'incident_update', 'dispatch', 'unit'].includes(ev.type)) soon();
      };
      ws.onclose = (e) => {
        ws = null;
        if (!alive) return;
        st.live = 'lost'; renderHead();
        if (e.code === 4401) api.refresh().catch(() => {}).finally(scheduleReconnect); else scheduleReconnect();
      };
      ws.onerror = () => { /* onclose follows */ };
    }
    function scheduleReconnect() {
      clearTimeout(wsTimer);
      wsRetry = Math.min(wsRetry + 1, 6);
      wsTimer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** wsRetry));
    }
    // Polling: every 15 s while the live feed is down, every 60 s as a safety net when it is up.
    let tick = 0;
    poll = setInterval(() => { tick++; if (st.live !== 'ready' || tick % 4 === 0) load(); }, 15_000);

    // ---- Actions ----
    const off = on(body, 'click', '[data-a]', async (e, b) => {
      const a = b.dataset.a;
      if (a === 'reload') return load();
      if (a === 'sel') { st.sel = b.dataset.v; st.detail = null; renderList(); renderDetail(); return loadDetail(); }
      if (a === 'ack') { await act(b, () => api.post(`/v1/control/incidents/${st.sel}/acknowledge`, {}), 'Alert acknowledged'); return load(); }
      if (a === 'dispatch' || a === 'dispatch-unit') {
        const r = await act(b, () => api.post(`/v1/control/incidents/${st.sel}/dispatch`, a === 'dispatch-unit' ? { unitId: b.dataset.v } : {}));
        if (r) r.dispatched === false ? toast('No unit is available to send right now.', true) : toast(`${r.unit} is on the way: ${(r.distanceM / 1000).toFixed(1)} km, about ${r.etaMin} min`);
        return load();
      }
      if (a === 'close') {
        const note = body.querySelector('#cr-note')?.value.trim();
        if (!note) { toast('Write what happened before closing the alert.', true); body.querySelector('#cr-note')?.focus(); return; }
        const r = await act(b, () => api.post(`/v1/control/incidents/${st.sel}/${b.dataset.v}`, { note }), b.dataset.v === 'resolve' ? 'Alert resolved' : 'Closed as a false alarm');
        if (r) { const n = body.querySelector('#cr-note'); if (n) n.value = ''; st.sel = null; app.refreshBadges(); }
        return load();
      }
      if (a === 'unit') {
        const to = b.dataset.s;
        if (to === 'offline' && !(await ask({ title: `Take ${b.dataset.v} off duty?`, text: 'Off-duty units are not sent to alerts.', confirm: 'Take off duty' }))) return;
        await act(b, () => api.post(`/v1/control/units/${encodeURIComponent(b.dataset.v)}`, { status: to }), to === 'available' ? `${b.dataset.v} is back on duty` : `${b.dataset.v} is off duty`);
        return load();
      }
    });

    renderHead(); renderList(); renderSide(); renderDetail();
    load().then(connect);
    return () => { alive = false; off(); clearInterval(poll); clearTimeout(wsTimer); clearTimeout(debounce); if (ws) { ws.onclose = null; ws.close(); } };
  },
};
