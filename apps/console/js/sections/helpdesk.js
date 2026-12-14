// Help desk: the staff inbox, conversations, replies, resolve/close, and lost-item cases.
import * as api from '../api.js';
import { html, set, ic, tag, header, act, failed, empty, on, when, ago, words, rands, toast, confirmBox } from '../ui.js';

const CAT = { lost: 'Lost an item', found: 'Rider left an item', fare: 'Fare or payment', dispute: 'Fare dispute', safety: 'Safety issue', driver: 'Driver behaviour', rider: 'Rider behaviour', damage: 'Rider damaged the car', acct: 'Account and login', payout: 'Payouts', privacy: 'Personal information (POPIA request)', other: 'Something else' };
const ST = { open: ['warn', 'Waiting for us'], waiting_on_user: ['blue', 'Waiting for customer'], resolved: ['ok', 'Resolved'], closed: ['', 'Closed'] };
const LOST = {
  reported: ['warn', 'Driver asked to check the car'], found: ['ok', 'Driver has the item'], not_found: ['bad', 'Driver could not find it'],
  return_arranged: ['blue', 'Return arranged'], returned: ['ok', 'Returned to the rider'],
};
const FILTERS = [['open,waiting_on_user', 'Open'], ['open', 'Waiting for us'], ['waiting_on_user', 'Waiting for customer'], ['resolved,closed', 'Resolved and closed']];
const stTag = (s) => { const [k, t] = ST[s] || ['', words(s)]; return tag(k, t); };

export default {
  id: 'helpdesk', title: 'Help desk', icon: 'inbox', roles: ['support', 'admin'],
  mount({ head, body }, app) {
    let filter = 'open,waiting_on_user', queue = null, sel = null, conv = null, alive = true;

    set(body, html`<div class="tabs" role="group" aria-label="Filter conversations" id="hd-tabs"></div><div class="split"><div id="hd-q"></div><div id="hd-c"></div></div>`);
    const $ = (s) => body.querySelector(s);

    function renderHead() {
      const l = Array.isArray(queue) ? queue : [];
      set(head, header({ title: 'Help desk', sub: 'Riders and drivers asking for help. Most urgent first.', kpis: [
        { icon: 'inbox', value: Array.isArray(queue) ? l.length : '…', label: 'conversations in this list' },
        { icon: 'alert', value: l.filter((t) => t.priority === 1).length, label: 'urgent (safety)', cls: l.some((t) => t.priority === 1) ? 'sosk' : '' },
        { icon: 'clock', value: l.filter((t) => !t.first_reply_at && t.status === 'open').length, label: 'no reply yet', cls: l.some((t) => !t.first_reply_at && t.status === 'open') ? 'hot' : '' },
      ] }));
      set($('#hd-tabs'), html`${FILTERS.map(([k, n]) => html`<button data-a="filter" data-v="${k}" aria-pressed="${String(k === filter)}">${n}</button>`)}`);
    }

    function renderQueue() {
      if (!queue) { set($('#hd-q'), html`<div class="card flush empty"><span class="spin"></span> Loading…</div>`); return; }
      if (queue instanceof Error) { set($('#hd-q'), failed(queue)); return; }
      set($('#hd-q'), queue.length ? html`${queue.map((t) => html`<button class="inc ${t.priority === 1 ? 'sos' : ''}" data-a="open" data-v="${t.id}" aria-pressed="${String(t.id === sel)}">
        <span class="ic">${ic(t.priority === 1 ? 'sos' : t.category === 'lost' || t.category === 'found' ? 'search' : 'inbox')}</span>
        <span class="b"><span class="row between nw"><b class="clip">${t.subject || CAT[t.category] || words(t.category)}</b>${stTag(t.status)}</span>
        <span class="sm clip">${t.last_message || ''}</span>
        <span class="xs mut">${t.ref} · ${t.who} (${words(t.as_role)}) · ${ago(t.updated_at || t.created_at)}${t.priority === 1 ? ' · urgent' : ''}</span></span></button>`)}`
        : html`<div class="card flush">${empty('Nothing here. New help requests appear in this list.')}</div>`);
    }

    function renderConv() {
      const el = $('#hd-c');
      const keep = el.querySelector('#hd-reply')?.value || '';
      if (!sel) { set(el, html`<div class="card flush empty">${ic('msg')}<p style="margin-top:6px">Choose a conversation to read and reply.</p></div>`); return; }
      if (!conv || conv.id !== sel) { set(el, html`<div class="card flush empty"><span class="spin"></span> Loading conversation…</div>`); return; }
      const t = conv, l = t.lostItem;
      const closed = t.status === 'closed';
      set(el, html`<div class="card flush">
        <div class="row between"><div><h3 style="font-size:20px">${t.subject || CAT[t.category]}</h3><p class="sm mut" style="margin-top:4px">${t.ref} · ${CAT[t.category] || words(t.category)} · from a ${words(t.as_role).toLowerCase()} · opened ${when(t.created_at)}</p></div>${stTag(t.status)}</div>
        ${t.priority === 1 ? html`<div class="alert bad">${ic('sos')}<div class="sm"><b>Safety issue.</b> The control room was alerted automatically when this was opened.</div></div>` : ''}
        ${l ? html`<div class="card" style="background:var(--pan2);box-shadow:none"><div class="row between"><b>${ic('search')} Lost item: ${l.description}</b>${tag(...(LOST[l.status] || ['', words(l.status)]))}</div>
          <p class="sm mut" style="margin-top:6px">Reported by the ${l.reported_by}. ${l.return_method ? `Return: ${l.return_method === 'delivery' ? `delivery (${rands(l.delivery_fee_cents)}, paid to the driver)` : 'collect at a FUO Help Point (free)'}.` : ''}</p>
          ${l.status === 'return_arranged' ? html`<button class="btn sm ghost" style="margin-top:10px" data-a="returned" data-v="${l.id}">${ic('check')}Item is back with the rider</button>` : ''}</div>` : ''}
        <div class="msgs" id="hd-msgs">${(t.messages || []).map((m) => html`<div class="msg ${m.from_staff ? 'staff' : ''}"><div class="meta">${m.from_staff ? 'FUO Support' : m.author} · ${when(m.created_at)}</div><p>${m.body}</p>${m.attachment_key ? html`<button class="btn xs ghost" style="margin-top:6px" data-a="att" data-k="${m.attachment_key}">${ic('doc')}Attachment</button>` : ''}</div>`)}</div>
        ${closed ? html`<div class="alert info">${ic('lock')}<div class="sm">This conversation is closed. Reopen it to reply.</div></div>
          <div class="row" style="margin-top:10px"><button class="btn ghost" data-a="status" data-v="open">Reopen</button></div>` : html`
          <label for="hd-reply">Reply</label><textarea id="hd-reply" maxlength="4000" placeholder="Write your reply. The customer sees it in the FUO app."></textarea>
          <div class="row" style="margin-top:10px"><button class="btn brand" data-a="send">${ic('send')}Send reply</button>
          ${t.status !== 'resolved' ? html`<button class="btn ghost" data-a="status" data-v="resolved">${ic('check')}Mark resolved</button>` : html`<button class="btn ghost" data-a="status" data-v="open">Reopen</button>`}
          <button class="btn ghost" data-a="status" data-v="closed">Close</button></div>`}
      </div>`);
      const r = el.querySelector('#hd-reply'); if (r) r.value = keep;
      const m = el.querySelector('#hd-msgs'); if (m) m.scrollTop = m.scrollHeight;
    }

    async function loadQueue() {
      try { queue = await api.get(`/v1/support/queue?status=${encodeURIComponent(filter)}`); } catch (e) { queue = e; }
      if (!alive) return;
      if (Array.isArray(queue) && !sel && queue.length) { sel = queue[0].id; loadConv(); }
      renderHead(); renderQueue();
    }
    async function loadConv() {
      if (!sel) return renderConv();
      renderConv();
      try { conv = await api.get(`/v1/support/tickets/${sel}`); } catch (e) { conv = null; toast(e.message, true); }
      if (alive) renderConv();
    }

    const off = on(body, 'click', '[data-a]', async (e, b) => {
      const a = b.dataset.a;
      if (a === 'filter') { filter = b.dataset.v; sel = null; conv = null; queue = null; renderHead(); renderQueue(); renderConv(); return loadQueue(); }
      if (a === 'open') { sel = b.dataset.v; renderQueue(); return loadConv(); }
      if (a === 'send') {
        const txt = body.querySelector('#hd-reply').value.trim();
        if (!txt) { toast('Write a reply first.', true); return; }
        const r = await act(b, () => api.post(`/v1/support/tickets/${sel}/messages`, { body: txt }), 'Reply sent');
        if (r) { conv = r; body.querySelector('#hd-reply').value = ''; renderConv(); loadQueue(); app.refreshBadges(); }
        return;
      }
      if (a === 'status') {
        const s = b.dataset.v;
        if (s === 'closed' && !(await confirmBox('Close this conversation?', 'The customer will need to start a new one to write again.', 'Close'))) return;
        const r = await act(b, () => api.post(`/v1/support/tickets/${sel}/status`, { status: s }), s === 'resolved' ? 'Marked resolved' : s === 'closed' ? 'Conversation closed' : 'Conversation reopened');
        if (r) { conv = r; renderConv(); loadQueue(); app.refreshBadges(); }
        return;
      }
      if (a === 'returned') {
        if (!(await confirmBox('Item returned?', 'Confirm the rider has the item back. This also resolves the conversation.', 'Yes, it is returned'))) return;
        const r = await act(b, () => api.post(`/v1/lost-items/${b.dataset.v}/returned`, {}), 'Marked as returned');
        if (r) { loadConv(); loadQueue(); }
        return;
      }
      if (a === 'att') {
        try { window.open(await api.fileLink(b.dataset.k), '_blank', 'noopener'); } catch (ex) { toast(ex.message, true); }
      }
    });

    renderHead(); renderQueue(); renderConv(); loadQueue();
    const t = setInterval(loadQueue, 30_000);
    return () => { alive = false; off(); clearInterval(t); };
  },
};
