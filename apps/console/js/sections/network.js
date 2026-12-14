// Driver network moderation and broadcast alerts.
import * as api from '../api.js';
import { html, set, ic, tag, header, act, ask, confirmBox, failed, empty, on, when, ago, words } from '../ui.js';

const KIND = { news: ['', 'News'], danger: ['bad', 'Danger'], police: ['blue', 'Police'], help: ['warn', 'Needs help'] };
const AUD = { all: 'Everyone', riders: 'All riders', drivers: 'All drivers', security: 'Security control room' };

export default {
  id: 'network', title: 'Network and alerts', nav: 'Alerts', icon: 'msg', roles: ['admin'],
  mount({ head, body }, app) {
    let posts = null, alerts = null, alive = true;
    // Hidden or removed posts (last 7 days) come from the server so any admin can restore them.
    let moderated = [];

    function render() {
      const p = Array.isArray(posts) ? posts : [];
      set(head, header({ title: 'Network and alerts', sub: 'Moderate what drivers post to each other, and send alerts to riders, drivers or the control room', kpis: [
        { icon: 'msg', value: Array.isArray(posts) ? p.length : '…', label: 'posts in the last 24 hours' },
        { icon: 'alert', value: p.filter((x) => x.kind === 'danger').length, label: 'danger warnings' },
        { icon: 'send', value: Array.isArray(alerts) ? alerts.length : '…', label: 'alerts sent (48 hours)' },
      ] }));
      set(body, html`<div class="grid2" style="align-items:start">
        <div><h2 class="first">Driver network posts</h2>
          ${!posts ? html`<div class="card empty"><span class="spin"></span> Loading…</div>` : posts instanceof Error ? failed(posts) : p.length ? html`<div class="list" style="margin-top:0">${p.map((x) => { const [k, t] = KIND[x.kind] || ['', words(x.kind)]; return html`<div class="card flush">
            <div class="row between nw"><span class="row">${tag(k, t)}<b class="sm">${x.author}</b></span><span class="xs mut">${ago(x.created_at)}</span></div>
            <p style="margin-top:8px">${x.body}</p>
            <div class="row between" style="margin-top:10px"><span class="xs mut">${x.helpful_count} found this helpful</span><span class="row"><button class="btn xs ghost" data-a="mod" data-v="${x.id}" data-m="hide">Hide</button><button class="btn xs ghost" data-a="mod" data-v="${x.id}" data-m="remove" style="color:var(--sos)">Remove</button></span></div></div>`; })}</div>`
            : html`<div class="card flush">${empty('No posts from drivers in the last 24 hours.')}</div>`}
          ${moderated.length ? html`<h3 style="margin:22px 0 10px">Hidden or removed (last 7 days)</h3><div class="list" style="margin-top:0">${moderated.map((m) => html`<div class="li raised"><span class="sm"><b>${m.author}</b>: ${m.body}<span class="xs mut" style="display:block">${m.status === 'hidden' ? 'Hidden' : 'Removed'} · posted ${when(m.created_at)}</span></span><button class="btn xs ghost" data-a="mod" data-v="${m.id}" data-m="restore">Restore</button></div>`)}</div>` : ''}
        </div>
        <div><h2 class="first">Broadcast an alert</h2>
          <form class="card flush" id="al-f"><p class="sm mut">Use this for load-shedding, road closures, protests or weather. It appears in the app straight away.</p>
            <label for="al-aud">Send to</label><select id="al-aud" name="aud">${Object.entries(AUD).map(([k, v]) => html`<option value="${k}">${v}</option>`)}</select>
            <label for="al-t">Title</label><input id="al-t" name="atitle" required minlength="2" maxlength="80" placeholder="e.g. Load-shedding Stage 4 from 18:00">
            <label for="al-b">Message</label><textarea id="al-b" name="msg" required minlength="2" maxlength="500" placeholder="What people need to know and do"></textarea>
            <button class="btn brand full" type="submit">${ic('send')}Send alert</button></form>
          <h3 style="margin:22px 0 10px">Recent alerts</h3>
          ${!alerts ? '' : alerts instanceof Error ? failed(alerts) : alerts.length ? html`<div class="list" style="margin-top:0">${alerts.map((a) => html`<div class="li raised"><span><b>${a.title}</b><span class="sm" style="display:block">${a.body}</span><span class="xs mut">${AUD[a.audience] || words(a.audience)} · ${when(a.created_at)}</span></span></div>`)}</div>` : html`<div class="card flush">${empty('No alerts in the last 48 hours.')}</div>`}
        </div></div>`);
    }

    async function load() {
      const [a, b, c] = await Promise.allSettled([api.get('/v1/network/posts'), api.get('/v1/alerts'), api.get('/v1/admin/network/posts')]);
      posts = a.status === 'fulfilled' ? a.value : a.reason;
      alerts = b.status === 'fulfilled' ? b.value : b.reason;
      moderated = c.status === 'fulfilled' && Array.isArray(c.value) ? c.value.filter((x) => x.status !== 'visible') : [];
      if (alive) render();
    }

    const offC = on(body, 'click', '[data-a=mod]', async (e, b) => {
      const id = b.dataset.v, m = b.dataset.m;
      let reason;
      if (m !== 'restore') {
        const v = await ask({ title: m === 'hide' ? 'Hide this post?' : 'Remove this post?', text: m === 'hide' ? 'Drivers stop seeing it. You can restore it later.' : 'Use this for abuse, personal information or false reports.', fields: [{ name: 'reason', label: 'Reason (optional)', maxlength: 300 }], confirm: m === 'hide' ? 'Hide' : 'Remove', danger: m === 'remove' });
        if (!v) return;
        reason = v.reason || undefined;
      }
      const r = await act(b, () => api.post(`/v1/admin/network/${id}/moderate`, { action: m, ...(reason ? { reason } : {}) }), m === 'restore' ? 'Post restored' : m === 'hide' ? 'Post hidden' : 'Post removed');
      if (r) load();
    });
    const offS = on(body, 'submit', '#al-f', async (e, f) => {
      e.preventDefault();
      if (!f.reportValidity()) return;
      const aud = f.aud.value;
      if (!(await confirmBox(`Send this alert to ${AUD[aud].toLowerCase()}?`, `"${f.atitle.value.trim()}" will appear in the app right away. It can't be taken back.`, 'Send alert'))) return;
      const r = await act(f.querySelector('button[type=submit]'), () => api.post('/v1/admin/alerts', { audience: aud, title: f.atitle.value.trim(), body: f.msg.value.trim() }), 'Alert sent');
      if (r) { f.reset(); load(); }
    });

    render(); load();
    return () => { alive = false; offC(); offS(); };
  },
};
