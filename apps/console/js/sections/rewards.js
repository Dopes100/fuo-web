// Promotions and Rewards: reward campaigns (FUO Founding Riders Rewards), the riders in them, the credit used, what FUO
// pays drivers for it, and suspicious activity. Every figure comes from the server; this page only shows it and sends
// staff decisions back (read: admin, analyst; change: admin). Balances can only be changed by the server's own rules.
import * as api from '../api.js';
import { html, set, ic, tag, header, act, ask, confirmBox, failed, empty, on, when, rands, toast, words } from '../ui.js';

const CST = { draft: ['', 'Draft'], active: ['ok', 'Live'], paused: ['warn', 'Paused'] };
const RST = { locked: ['warn', 'Locked'], available: ['ok', 'Unlocked'], used: ['blue', 'Used up'], expired: ['', 'Expired'], forfeited: ['bad', 'Cancelled'] };
const RFILTER = [['', 'All'], ['locked', 'Locked'], ['available', 'Unlocked'], ['used', 'Used up'], ['expired', 'Expired'], ['forfeited', 'Cancelled']];
const FFILTER = [['open', 'To review'], ['cleared', 'Cleared'], ['forfeited', 'Reward cancelled'], ['all', 'All']];
const TABS = [['overview', 'Overview'], ['riders', 'Riders'], ['flags', 'Suspicious activity']];
const KIND = { allocate: 'Reward added (locked)', unlock: 'Unlocked', reserve: 'Set aside for a ride', release: 'Returned from a ride', redeem: 'Used on a ride', restore: 'Given back by staff', expire: 'Expired', forfeit: 'Cancelled' };
const PLUS = ['allocate', 'restore'], MINUS = ['redeem', 'expire', 'forfeit'];
const REASON = {
  company_trip: 'Company-paid ride', below_minimum: 'Fare below the minimum', paid_with_promotions: 'Rider paid less than the minimum themselves',
  too_short: 'Too short', same_driver_limit: 'Limit of rides with this driver reached', daily_limit: 'Daily limit of rides reached',
  same_person: 'Driver and rider are the same person', account_blocked: 'Rider’s payments are paused', after_deadline: 'After the deadline',
  before_joining: 'Before the rider joined', refunded: 'Refunded', disputed: 'Bank dispute', excluded: 'Not counted', reversed: 'Reversed',
};
const PAGE = 50;

const num = (n) => String(Math.round(Number(n || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');   // 1 000, like rands()
const pct = (x) => `${Math.round(Number(x || 0) * 100)}%`;
const km = (m) => m >= 1000 ? `${+(m / 1000).toFixed(1)} km` : `${m} m`;
const mins = (s) => `${+(s / 60).toFixed(1)} min`;
const day = (ts) => { const s = when(ts); return s ? s.replace(/ \d\d:\d\d$/, '') : ''; };
const kv = (label, value, sub) => html`<div><span class="xs mut">${label}</span><b style="display:block;font-size:17px;margin-top:2px">${value}</b>${sub ? html`<span class="xs mut">${sub}</span>` : ''}</div>`;
const li = (label, value, sub) => html`<div class="li"><span class="sm" style="flex:1;min-width:0">${label}${sub ? html`<span class="xs mut" style="display:block">${sub}</span>` : ''}</span><b>${value}</b></div>`;
const loadingCard = () => html`<div class="card empty"><span class="spin" aria-hidden="true"></span> Loading…</div>`;

/** A flag's details in one plain line. */
function flagDetail(f) {
  const d = f.detail || {};
  if (f.kind === 'short_trip') return `${km(Number(d.distanceM || 0))} in ${mins(Number(d.durationS || 0))}`;
  if (f.kind === 'same_driver_often') return `More than ${d.limit} rides with this driver`;
  if (f.kind === 'same_person') return d.note || '';
  return '';
}

/** Settings form (create or edit). Money in rands, distance in km and time in minutes; the server stores cents, metres and seconds. */
function settingsFields(k, fixed = []) {
  const f = (name, label, value, o = {}) => fixed.includes(name) ? null : { name, label, value, type: 'number', required: true, ...o };
  return [
    { name: 'name', label: 'Campaign name (riders see it)', value: k.name, required: true, minlength: 3, maxlength: 80 },
    f('rewardCents', 'Reward credit per rider (R)', k.rewardCents / 100, { min: 1, max: 10000, step: 0.01 }),
    f('requiredTrips', 'Qualifying rides needed to unlock', k.requiredTrips, { min: 1, max: 500, step: 1 }),
    f('maxParticipants', 'Maximum riders', k.maxParticipants, { min: 1, max: 1000000, step: 1 }),
    f('budgetCents', 'Maximum budget (R)', k.budgetCents / 100, { min: 1, max: 100000000, step: 0.01, hint: 'No rider joins once the rewards given would go over this.' }),
    f('minFareCents', 'Minimum fare the rider pays themselves (R)', k.minFareCents / 100, { min: 0, max: 1000000, step: 0.01 }),
    f('qualifyDays', 'Days to complete the rides', k.qualifyDays, { min: 1, max: 730, step: 1 }),
    f('validDays', 'Days the credit can be used after it unlocks', k.validDays, { min: 1, max: 730, step: 1 }),
    f('maxTripsPerDay', 'Most rides that count in one day', k.maxTripsPerDay, { min: 1, max: 50, step: 1 }),
    f('maxTripsPerDriver', 'Most rides that count with the same driver', k.maxTripsPerDriver, { min: 1, max: 500, step: 1 }),
    f('minDistanceM', 'Shortest ride that counts (km)', k.minDistanceM / 1000, { min: 0, max: 100, step: 'any' }),
    f('minDurationS', 'Shortest ride that counts (minutes)', k.minDurationS / 60, { min: 0, max: 600, step: 'any' }),
  ].filter(Boolean);
}
const TO_API = { rewardCents: 100, budgetCents: 100, minFareCents: 100, minDistanceM: 1000, minDurationS: 60 };
function toApi(v) {
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = k === 'name' ? x : Math.round(Number(x) * (TO_API[k] || 1));
  return out;
}

export default {
  id: 'rewards', title: 'Promotions and Rewards', icon: 'gift', roles: ['admin', 'analyst'],
  mount({ head, body }, app) {
    const canEdit = app.has('admin');
    const st = { campaigns: null, sel: null, detail: null, tab: 'overview', riders: null, rf: { status: '', q: '', hold: false, offset: 0 },
      openId: null, reward: null, allTrips: false, flags: null, ff: 'open' };
    let alive = true, qTimer = null, riderSeq = 0;
    const camp = () => (Array.isArray(st.campaigns) ? st.campaigns.find((k) => k.id === st.sel) : null) || null;
    const $ = (s) => body.querySelector(s);

    // ---------- Header ----------
    function renderHead() {
      const k = camp(), s = k && k.stats;
      const live = !k ? null : k.status === 'active' ? 'Live: newly verified riders get the reward' : k.status === 'paused' ? 'Paused: new riders don’t get the reward' : 'Draft: not live yet';
      set(head, header({ title: 'Promotions and Rewards', sub: 'Reward campaigns, the riders in them, credit used on rides, what FUO pays drivers for it, and suspicious activity',
        live, liveClass: k && k.status !== 'active' ? 'off' : '',
        kpis: s ? [
          { icon: 'users', value: `${num(k.participants)} / ${num(k.maxParticipants)}`, label: 'riders joined' },
          { icon: 'lock', value: num(s.rewards.locked.count), label: `locked (${rands(s.rewards.locked.cents)})` },
          { icon: 'check', value: num(s.rewards.unlocked.count), label: 'unlocked so far' },
          { icon: 'wallet', value: rands(s.money.redeemedCents), label: 'credit used on rides' },
          { icon: 'car', value: rands(s.money.driverSettlementCents), label: 'driver earnings FUO pays' },
          { icon: 'flag', value: num(s.flags.open), label: 'suspicious activity to review', cls: s.flags.open ? 'hot' : '' },
        ] : [] }));
    }

    // ---------- Shell: campaign picker and tabs ----------
    function render() {
      renderHead();
      if (!st.campaigns) { set(body, loadingCard()); return; }
      if (st.campaigns instanceof Error) { set(body, failed(st.campaigns)); return; }
      const list = st.campaigns;
      const newBtn = canEdit ? html`<button class="btn ghost" data-a="new">${ic('plus')}New campaign</button>` : '';
      if (!list.length) { set(body, html`<div class="card">${empty('No reward campaigns yet.')}<div class="row" style="justify-content:center">${newBtn}</div></div>`); return; }
      const open = camp() ? camp().stats.flags.open : 0;
      set(body, html`<div class="sech">
          ${list.length > 1 ? html`<div class="tabs" role="group" aria-label="Campaign" style="margin:0">${list.map((k) => html`<button data-a="camp" data-v="${k.id}" aria-pressed="${String(k.id === st.sel)}">${k.name} · ${(CST[k.status] || ['', words(k.status)])[1]}</button>`)}</div>` : html`<span></span>`}
          ${newBtn}</div>
        <div class="tabs" role="group" aria-label="Show">${TABS.map(([t, l]) => html`<button data-a="tab" data-v="${t}" aria-pressed="${String(t === st.tab)}">${l}${t === 'riders' && camp() ? ` (${num(camp().participants)})` : ''}${t === 'flags' && open ? ` (${open})` : ''}</button>`)}</div>
        <div id="rw-main"></div>`);
      renderMain();
    }

    function renderMain() {
      const el = $('#rw-main'); if (!el) return;
      if (st.tab === 'overview') set(el, overview());
      else if (st.tab === 'riders') { if (st.openId) set(el, rewardView()); else { set(el, ridersShell()); renderRiders(); } }
      else { set(el, flagsShell()); renderFlags(); }
    }

    // ---------- Overview ----------
    function overview() {
      const k = camp(); if (!k) return '';
      const s = k.stats, m = s.money, p = s.performance, r = s.rewards;
      const [ck, cl] = CST[k.status] || ['', words(k.status)];
      const used = k.budgetCents ? Math.min(100, (k.allocatedCents / k.budgetCents) * 100) : 0;
      const d = st.detail && st.detail.id === k.id ? st.detail : null;
      const allRedeemed = st.campaigns.reduce((t, x) => t + Number(x.stats.money.redeemedCents || 0), 0);
      const reasons = p.excludedByReason || [], maxR = Math.max(1, ...reasons.map((x) => x.count));
      return html`
        <div class="card flush">
          <div class="row between"><span class="lrow"><h2 style="margin:0">${k.name}</h2>${tag(ck, cl)}</span>
            ${canEdit ? html`<span class="row">
              ${k.status === 'active' ? html`<button class="btn ghost sm" data-a="pause">${ic('clock')}Pause campaign</button>` : html`<button class="btn brand sm" data-a="activate">${ic('power')}${k.status === 'paused' ? 'Make live again' : 'Make live'}</button>`}
              <button class="btn ghost sm" data-a="edit">${ic('doc')}Change settings</button></span>` : ''}</div>
          <div class="pair" style="margin-top:14px;gap:14px">
            ${kv('Reward credit', rands(k.rewardCents), 'locked until the rides are done')}
            ${kv('Rides to unlock', num(k.requiredTrips), 'completed and paid')}
            ${kv('Maximum riders', num(k.maxParticipants), `${num(k.placesLeft)} places left`)}
            ${kv('Maximum budget', rands(k.budgetCents), `${rands(k.budgetLeftCents)} left`)}
            ${kv('Minimum fare', rands(k.minFareCents), 'paid by the rider themselves')}
            ${kv('Time to do the rides', `${k.qualifyDays} days`, 'from joining')}
            ${kv('Credit can be used for', `${k.validDays} days`, 'after it unlocks')}
            ${kv('Fair-use limits', `${k.maxTripsPerDay} a day · ${k.maxTripsPerDriver} per driver`, `rides from ${km(k.minDistanceM)} and ${mins(k.minDurationS)}`)}
          </div>
          <div style="margin-top:16px"><div class="row between xs mut"><span>Budget given out as rewards: ${rands(k.allocatedCents)} of ${rands(k.budgetCents)}</span><span>Room for ${num(k.capacity)} riders in total</span></div>
            <div class="meter" style="margin-top:6px;height:10px"><i style="width:${used.toFixed(1)}%"></i></div></div>
          <p class="note">${k.activatedAt ? `First made live ${when(k.activatedAt)}. ` : 'Not made live yet: nobody gets this reward until an administrator makes it live. '}Making it live, or changing it while it is live, asks for a code sent to your phone. Pausing stops new riders from joining straight away; riders who already joined keep their progress and credit.${k.fixedFields.length ? ' The reward, the number of rides and the time to do them can’t change now that riders have joined.' : ''}</p>
        </div>
        <div class="grid3" style="margin-top:16px">
          <div class="card flush"><h3>Rewards</h3><div class="list">
            ${li('Locked', `${num(r.locked.count)} · ${rands(r.locked.cents)}`, 'still doing their rides')}
            ${li('Unlocked, credit left to use', `${num(r.available.count)} · ${rands(r.available.cents)}`, r.available.reservedForTripsCents ? `${rands(r.available.reservedForTripsCents)} set aside for rides in progress` : '')}
            ${li('Used up', num(r.used.count))}
            ${li('Expired', `${num(r.expired.count)} · ${rands(r.expired.cents)}`)}
            ${li('Cancelled by FUO', `${num(r.forfeited.count)} · ${rands(r.forfeited.cents)}`)}
            ${li('Paused for review', num(r.onHold))}
          </div></div>
          <div class="card flush"><h3>Money</h3><div class="list">
            ${li('Reward credit used on rides', rands(m.redeemedCents), `${num(m.tripsPaidWithCredit)} rides paid fully or partly with credit`)}
            ${li('Driver earnings FUO pays for these rides', rands(m.driverSettlementCents), 'paid from company funds in the normal payouts')}
            ${li('FUO fee not collected on credit', rands(m.commissionForgoneCents))}
            ${li('Unlocked credit riders can still use', rands(m.outstandingAvailableCents))}
            ${li('Locked credit that may still unlock', rands(m.outstandingLockedCents))}
          </div></div>
          <div class="card flush"><h3>How it is going</h3><div class="list">
            ${li('Riders joined', num(p.participants))}
            ${li('Unlock rate', pct(p.unlockRate), 'riders who reached the rides needed')}
            ${li('Average rides so far (locked rewards)', `${p.averageTripsWhileLocked} of ${k.requiredTrips}`)}
            ${li('Rides that counted', num(p.qualifyingTrips), `riders paid ${rands(p.riderPaidOnQualifyingTripsCents)} for them`)}
            ${li('Rides that didn’t count', num(p.excludedTrips))}
            ${li('Counted, then taken off (refund or dispute)', num(p.reversedTrips))}
          </div></div>
        </div>
        <div class="grid2" style="margin-top:16px">
          <div class="card flush"><h3>Why rides didn’t count</h3>
            ${reasons.length ? html`<div class="list">${reasons.map((x) => html`<div class="bar"><span><span class="sm">${REASON[x.reason] || words(x.reason)}</span><i style="width:${Math.max(3, (x.count / maxR) * 100)}%;margin-top:4px"></i></span><b>${x.count}</b></div>`)}</div>` : empty('Every checked ride counted so far.')}
          </div>
          <div class="card flush"><h3>Ledger check</h3>
            ${!d ? html`<p class="sm mut" style="margin-top:10px"><span class="spin" aria-hidden="true"></span> Checking…</p>` : html`<div class="list">
              ${li('Reward credit used, in FUO’s main ledger', rands(d.ledgerRewardCreditCents), 'all campaigns')}
              ${li('Reward credit used, in the reward records', rands(allRedeemed), 'all campaigns')}
            </div>
            ${Number(d.ledgerRewardCreditCents) === allRedeemed ? html`<div class="alert ok">${ic('check')}<div class="sm">The two match.</div></div>` : html`<div class="alert bad">${ic('alert')}<div class="sm"><b>The two don’t match.</b> Tell finance before paying drivers.</div></div>`}`}
            <p class="note">Rewards are entries in FUO’s own books. No bank, card or payment-gateway transaction is made when a reward is added or unlocked.</p>
          </div>
        </div>
        <div class="card"><h3>What riders see</h3>
          ${!d ? html`<p class="sm mut" style="margin-top:10px"><span class="spin" aria-hidden="true"></span> Loading…</p>` : html`
            <div class="grid2" style="margin-top:10px">
              <div class="li" style="display:block;align-self:start"><span class="xs mut">Popup after verification</span>
                <b style="display:block;margin-top:6px">${d.preview.welcome.title}</b>${d.preview.welcome.lines.map((x) => html`<p class="sm" style="margin-top:4px">${x}</p>`)}
                <div class="row" style="margin-top:10px">${d.preview.welcome.buttons.map((b, i) => html`<span class="tag ${i ? '' : 'ok'}">${b}</span>`)}</div></div>
              <div><span class="xs mut">Terms and conditions (written from the settings above)</span>
                <ol class="sm" style="margin:8px 0 0;padding-left:20px;display:grid;gap:6px">${d.preview.terms.map((t) => html`<li>${t}</li>`)}</ol></div>
            </div>`}
        </div>`;
    }

    // ---------- Riders ----------
    function ridersShell() {
      const f = st.rf;
      return html`<div class="row between" style="margin-bottom:12px">
          <div class="tabs" role="group" aria-label="Reward status" style="margin:0">${RFILTER.map(([v, l]) => html`<button data-a="rst" data-v="${v}" aria-pressed="${String(v === f.status)}">${l}</button>`)}</div>
          <span class="row"><label class="chk"><input type="checkbox" id="rw-hold"${f.hold ? ' checked' : ''}> Paused for review only</label></span></div>
        <div class="search" style="margin-bottom:14px">${ic('search')}<input id="rw-q" type="search" placeholder="Name or last digits of the phone number" aria-label="Search riders" value="${f.q}"></div>
        <div id="rw-list"></div>`;
    }

    function renderRiders() {
      const el = $('#rw-list'); if (!el) return;
      const d = st.riders;
      if (!d) { set(el, loadingCard()); return; }
      if (d instanceof Error) { set(el, failed(d)); return; }
      const f = st.rf, from = d.total ? f.offset + 1 : 0, to = f.offset + d.rows.length;
      set(el, html`<div class="tbl"><table><thead><tr><th>Rider</th><th>Reward</th><th>Rides</th><th class="num">Locked</th><th class="num">Credit left</th><th class="num">Used</th><th>Joined</th><th>Deadline</th><th></th></tr></thead><tbody>
        ${d.rows.length ? d.rows.map((x) => {
          const [k, l] = RST[x.status] || ['', words(x.status)];
          const p = x.requiredTrips ? Math.min(100, (x.qualifyingTrips / x.requiredTrips) * 100) : 0;
          return html`<tr><td><b>${x.rider}</b>${x.phoneEnd ? html`<span class="xs mut">Phone ending ${x.phoneEnd}</span>` : ''}</td>
            <td><div class="row" style="gap:4px">${tag(k, l)}${x.onHold ? tag('bad', 'Paused') : ''}${x.openFlags ? tag('warn', `${x.openFlags} to review`, 'flag') : ''}</div></td>
            <td style="min-width:130px"><b>${x.qualifyingTrips}/${x.requiredTrips}</b><div class="meter" style="margin-top:4px"><i style="width:${p.toFixed(1)}%"></i></div></td>
            <td class="num">${x.lockedCents ? rands(x.lockedCents) : ''}</td><td class="num">${x.availableCents + x.reservedCents ? rands(x.availableCents + x.reservedCents) : ''}</td>
            <td class="num">${x.redeemedCents ? rands(x.redeemedCents) : ''}</td><td>${day(x.enrolledAt)}</td>
            <td>${x.status === 'locked' ? html`Unlock by ${day(x.qualifyBy)}` : x.status === 'available' ? html`Use by ${day(x.expiresAt)}` : ''}</td>
            <td><button class="btn xs ghost" data-a="open" data-v="${x.id}">Open</button></td></tr>`;
        }) : html`<tr><td colspan="9">${empty(f.status || f.q || f.hold ? 'No riders match these filters.' : 'No riders have joined this campaign yet.')}</td></tr>`}
        </tbody></table></div>
        <div class="row between" style="margin-top:10px"><span class="sm mut">${d.total ? `${from}–${to} of ${num(d.total)}` : ''}</span>
          <span class="row">${f.offset > 0 ? html`<button class="btn xs ghost" data-a="page" data-v="-1">Previous</button>` : ''}${to < d.total ? html`<button class="btn xs ghost" data-a="page" data-v="1">Next</button>` : ''}</span></div>`);
    }

    // ---------- One rider's reward ----------
    function rewardView() {
      const r = st.reward;
      const back = html`<button class="btn ghost sm" data-a="back">← All riders</button>`;
      if (!r) return html`${back}${loadingCard()}`;
      if (r instanceof Error) return html`${back}${failed(r)}`;
      const [k, l] = RST[r.status] || ['', words(r.status)];
      const live = ['locked', 'available'].includes(r.status);
      const restored = new Set(r.history.filter((h) => h.kind === 'restore').map((h) => h.tripId));
      const canRestore = canEdit && r.status !== 'expired' && r.status !== 'forfeited';
      const p = r.requiredTrips ? Math.min(100, (r.qualifyingTrips / r.requiredTrips) * 100) : 0;
      return html`<div class="row between" style="margin-bottom:12px">${back}
          ${canEdit && live ? html`<span class="row">${r.onHold ? html`<button class="btn sm ghost" data-a="unhold">${ic('check')}Lift pause</button>` : html`<button class="btn sm ghost" data-a="hold">${ic('clock')}Pause for review</button>`}
            <button class="btn sm sos" data-a="forfeit">${ic('x')}Cancel reward</button></span>` : ''}</div>
        <div class="card flush"><div class="row between"><span class="lrow"><h2 style="margin:0">${r.rider}</h2>${tag(k, l)}${r.onHold ? tag('bad', 'Paused for review') : ''}</span><span class="sm mut">${r.campaign}${r.phoneEnd ? ` · phone ending ${r.phoneEnd}` : ''}</span></div>
          <div style="margin-top:12px"><div class="row between sm"><b>${r.qualifyingTrips}/${r.requiredTrips} rides</b><span class="mut">${r.status === 'locked' ? `Unlock by ${day(r.qualifyBy)}` : r.unlockedAt ? `Unlocked ${when(r.unlockedAt)}` : ''}</span></div>
            <div class="meter" style="margin-top:6px;height:10px"><i style="width:${p.toFixed(1)}%"></i></div></div>
          <div class="pair" style="margin-top:14px;gap:14px">
            ${kv('Reward', rands(r.allocationCents))}${kv('Locked', rands(r.lockedCents))}${kv('Credit left', rands(r.availableCents))}${kv('Set aside for a ride', rands(r.reservedCents))}
            ${kv('Used on rides', rands(r.redeemedCents))}${kv('Expired', rands(r.expiredCents))}${kv('Cancelled', rands(r.forfeitedCents))}
            ${kv('Joined', day(r.enrolledAt))}${kv(r.unlockedAt ? 'Credit expires' : 'Deadline', day(r.unlockedAt ? r.expiresAt : r.qualifyBy))}
          </div></div>
        ${r.flags.length ? html`<h3 style="margin-top:22px">Suspicious activity</h3>${r.flags.map((f) => flagCard({ ...f, rewardId: r.id }, false))}` : ''}
        <h3 style="margin-top:22px">Rides checked</h3>
        <div class="tbl" style="margin-top:10px"><table><thead><tr><th>Trip</th><th>When</th><th>Driver</th><th class="num">Fare</th><th class="num">Rider paid</th><th class="num">Distance</th><th>Result</th></tr></thead><tbody>
          ${r.trips.length ? r.trips.slice(0, st.allTrips ? undefined : 10).map((t) => html`<tr><td><b>${t.tripRef}</b></td><td>${when(t.at)}</td><td>${t.driver || ''}</td><td class="num">${rands(t.fareCents)}</td><td class="num">${rands(t.paidCents)}</td>
            <td class="num">${t.distanceM == null ? '' : km(t.distanceM)}</td>
            <td>${t.status === 'counted' ? tag('ok', 'Counted', 'check') : tag(t.status === 'reversed' ? 'bad' : '', `${t.status === 'reversed' ? 'Taken off: ' : 'Not counted: '}${REASON[t.reason] || words(t.reason || t.status)}`)}</td></tr>`)
            : html`<tr><td colspan="7">${empty('No paid rides since joining.')}</td></tr>`}
        </tbody></table></div>
        ${r.trips.length > 10 && !st.allTrips ? html`<button class="btn xs ghost" style="margin-top:8px" data-a="alltrips">Show all ${r.trips.length} rides</button>` : ''}
        <h3 style="margin-top:22px">Credit history</h3>
        <div class="tbl" style="margin-top:10px"><table><thead><tr><th>When</th><th>What</th><th class="num">Amount</th><th>Trip</th><th>By and note</th><th class="num">Locked</th><th class="num">Credit left</th><th class="num">Set aside</th><th class="num">Used</th><th></th></tr></thead><tbody>
          ${r.history.map((h) => html`<tr><td style="white-space:nowrap">${when(h.at)}</td><td>${KIND[h.kind] || words(h.kind)}${h.kind === 'redeem' && h.driverCents ? html`<span class="xs mut">${rands(h.driverCents)} of it is the driver’s normal earnings, paid by FUO</span>` : ''}</td>
            <td class="num"><b>${PLUS.includes(h.kind) ? '+' : MINUS.includes(h.kind) ? '−' : ''}${rands(h.cents)}</b></td><td>${h.tripRef || ''}</td>
            <td>${h.by || (h.kind === 'allocate' || h.kind === 'unlock' || h.kind === 'expire' ? 'Automatic' : '')}${h.note ? html`<span class="xs mut">${h.note}</span>` : ''}</td>
            <td class="num">${rands(h.after.locked)}</td><td class="num">${rands(h.after.available)}</td><td class="num">${rands(h.after.reserved)}</td><td class="num">${rands(h.after.redeemed)}</td>
            <td style="white-space:nowrap">${canRestore && h.kind === 'redeem' && h.tripId && !restored.has(h.tripId) ? html`<button class="btn xs ghost" data-a="restore" data-v="${h.tripId}" data-n="${h.tripRef || ''}" data-c="${h.cents}" data-d="${h.driverCents}">Give back</button>` : ''}</td></tr>`)}
        </tbody></table></div>
        <p class="note">Every change of this reward is listed above with the balances after it. Balances change only through the server’s own rules and the staff actions on this page, each of which is kept in the audit log.</p>`;
    }

    // ---------- Suspicious activity ----------
    function flagCard(f, showRider = true) {
      const openF = f.status === 'open';
      const sev = f.severity === 'high' ? tag('bad', 'High risk: reward paused', 'alert') : tag('warn', 'To check');
      const detail = flagDetail(f);
      return html`<div class="card"><div class="row between nw"><span class="lrow"><span class="ic" style="background:var(--pan2);color:${f.severity === 'high' ? 'var(--sos)' : 'var(--warn)'}">${ic('flag')}</span><b>${f.label}</b></span>
          ${openF ? sev : tag(f.status === 'cleared' ? 'ok' : 'bad', f.status === 'cleared' ? 'Cleared' : 'Reward cancelled')}</div>
        <p class="sm" style="margin-top:8px">${showRider ? html`Rider <b>${f.rider}</b>${f.reward ? ` (${f.reward.qualifyingTrips}/${f.reward.requiredTrips} rides, ${(RST[f.reward.status] || ['', words(f.reward.status)])[1].toLowerCase()})` : ''}` : ''}${f.driver ? html`${showRider ? ' · ' : ''}Driver <b>${f.driver}</b>` : ''}${f.tripRef ? ` · Trip ${f.tripRef}` : ''}</p>
        ${detail ? html`<p class="sm mut" style="margin-top:4px">${detail}</p>` : ''}
        ${f.note ? html`<p class="sm" style="margin-top:4px">Note: ${f.note}</p>` : ''}
        <p class="xs mut" style="margin-top:6px">${when(f.at)}${f.resolvedAt ? ` · resolved ${when(f.resolvedAt)}${f.resolvedBy ? ` by ${f.resolvedBy}` : ''}` : ''}</p>
        <div class="row" style="margin-top:10px">
          ${canEdit && openF && f.kind !== 'staff_hold' ? html`<button class="btn sm brand" data-a="fclear" data-v="${f.id}">${ic('check')}Nothing wrong</button><button class="btn sm ghost" data-a="fforfeit" data-v="${f.id}">Cancel reward</button>` : ''}
          ${showRider ? html`<button class="btn sm ghost" data-a="fopen" data-v="${f.rewardId}">Open reward</button>` : ''}</div></div>`;
    }

    function flagsShell() {
      return html`<div class="tabs" role="group" aria-label="Flag status">${FFILTER.map(([v, l]) => html`<button data-a="fst" data-v="${v}" aria-pressed="${String(v === st.ff)}">${l}</button>`)}</div><div id="rw-flags"></div>`;
    }

    function renderFlags() {
      const el = $('#rw-flags'); if (!el) return;
      const d = st.flags;
      if (!d) { set(el, loadingCard()); return; }
      if (d instanceof Error) { set(el, failed(d)); return; }
      set(el, html`${d.rows.length ? d.rows.map((f) => flagCard(f)) : html`<div class="card">${empty(st.ff === 'open' ? 'Nothing to review.' : 'None.')}</div>`}
        ${d.total > d.rows.length ? html`<p class="note">Showing the first ${d.rows.length} of ${num(d.total)}.</p>` : ''}
        <p class="note">FUO flags rides automatically: driver and rider with the same verified ID number (the reward is paused straight away), the same driver again and again, very short rides, and refunds or bank disputes after a reward unlocked. Rides that break a rule never count, whatever you decide here.</p>`);
    }

    // ---------- Loading ----------
    async function load() {
      try { st.campaigns = await api.get('/v1/admin/rewards/campaigns'); } catch (e) { st.campaigns = e; }
      if (!alive) return;
      if (Array.isArray(st.campaigns) && !st.campaigns.some((k) => k.id === st.sel)) st.sel = (st.campaigns.find((k) => k.status === 'active') || st.campaigns[0] || {}).id || null;
      render();
      loadTab();
    }
    async function loadDetail() {
      if (!st.sel) return;
      const id = st.sel;
      try { const d = await api.get(`/v1/admin/rewards/campaigns/${id}`); if (id === st.sel) st.detail = d; } catch (e) { if (id === st.sel) st.detail = null; }
      if (alive && st.tab === 'overview') renderMain();
    }
    async function loadRiders() {
      if (!st.sel) return;
      const f = st.rf, qs = new URLSearchParams({ limit: String(PAGE), offset: String(f.offset) });
      if (f.status) qs.set('status', f.status);
      if (f.q) qs.set('q', f.q);
      if (f.hold) qs.set('onHold', 'true');
      const seq = ++riderSeq;
      let d;
      try { d = await api.get(`/v1/admin/rewards/campaigns/${st.sel}/participants?${qs}`); } catch (e) { d = e; }
      if (!alive || seq !== riderSeq) return;   // the filters changed while this was loading
      st.riders = d;
      if (st.tab === 'riders' && !st.openId) renderRiders();
    }
    async function loadReward() {
      const id = st.openId;
      try { const d = await api.get(`/v1/admin/rewards/${id}`); if (id === st.openId) st.reward = d; } catch (e) { if (id === st.openId) st.reward = e; }
      if (alive && st.tab === 'riders' && st.openId === id) renderMain();
    }
    async function loadFlags() {
      try { st.flags = await api.get(`/v1/admin/rewards/flags?status=${st.ff}&limit=100${st.sel ? `&campaignId=${st.sel}` : ''}`); } catch (e) { st.flags = e; }
      if (alive && st.tab === 'flags') renderFlags();
    }
    function loadTab() {
      if (st.tab === 'overview') return loadDetail();
      if (st.tab === 'riders') return st.openId ? loadReward() : loadRiders();
      return loadFlags();
    }
    /** After a change: fresh figures for the header and the tab. */
    async function reload() { await load(); app.refreshBadges(); }

    // ---------- Actions ----------
    const note = (title, text, confirm, danger = false) => ask({ title, text, confirm, danger,
      fields: [{ name: 'note', label: 'Reason (kept in the audit log)', type: 'textarea', required: true, minlength: 3, maxlength: 500 }] });

    async function openReward(id) { st.tab = 'riders'; st.openId = id; st.reward = null; st.allTrips = false; render(); await loadReward(); }

    const offClick = on(body, 'click', '[data-a]', async (e, b) => {
      const a = b.dataset.a, v = b.dataset.v, k = camp();
      if (a === 'camp') { st.sel = v; st.detail = null; st.riders = null; st.flags = null; st.openId = null; st.rf.offset = 0; render(); return loadTab(); }
      if (a === 'tab') { st.tab = v; if (v !== 'riders') st.openId = null; render(); return loadTab(); }
      if (a === 'rst') { st.rf.status = v; st.rf.offset = 0; st.riders = null; renderMain(); return loadRiders(); }
      if (a === 'page') { st.rf.offset = Math.max(0, st.rf.offset + Number(v) * PAGE); st.riders = null; renderRiders(); return loadRiders(); }
      if (a === 'open' || a === 'fopen') return openReward(v);
      if (a === 'alltrips') { st.allTrips = true; renderMain(); return; }
      if (a === 'back') { st.openId = null; st.reward = null; renderMain(); return loadRiders(); }
      if (a === 'fst') { st.ff = v; st.flags = null; renderMain(); return loadFlags(); }
      if (!canEdit) return;

      if (a === 'new' || a === 'edit') {
        const isNew = a === 'new';
        const base = isNew ? { name: '', rewardCents: 15000, requiredTrips: 25, maxParticipants: 1000, budgetCents: 15000000, minFareCents: 5000, qualifyDays: 60, validDays: 60, maxTripsPerDay: 4, maxTripsPerDriver: 5, minDistanceM: 1000, minDurationS: 180 } : k;
        const fixed = isNew ? [] : k.fixedFields;
        const v2 = await ask({ title: isNew ? 'New reward campaign' : `Change “${k.name}”`, confirm: isNew ? 'Create as draft' : 'Save changes',
          text: isNew ? 'A new campaign starts as a draft: nobody gets a reward until it is made live. One campaign can be live at a time.'
            : `${k.status === 'active' ? 'This campaign is live, so a code is sent to your phone to approve the change. ' : ''}Changes apply from now on: rides already checked stay as they are.${fixed.length ? ' The reward, the number of rides and the time to do them can’t change now that riders have joined.' : ''}`,
          fields: settingsFields(base, fixed) });
        if (!v2) return;
        const bodyOut = toApi(v2);
        if (!isNew) for (const f of Object.keys(bodyOut)) if (String(bodyOut[f]) === String(k[f])) delete bodyOut[f];
        if (!isNew && !Object.keys(bodyOut).length) { toast('Nothing changed'); return; }
        const r = await act(b, () => isNew ? api.post('/v1/admin/rewards/campaigns', bodyOut) : api.api(`/v1/admin/rewards/campaigns/${k.id}`, { method: 'PATCH', body: bodyOut }),
          isNew ? 'Campaign created as a draft' : 'Settings saved');
        if (r) { if (isNew) st.sel = r.id; st.detail = null; reload(); }
        return;
      }
      if (a === 'activate') {
        if (!(await confirmBox(`Make “${k.name}” live?`, `From now on, each rider who verifies their identity gets ${rands(k.rewardCents)} locked reward credit, until ${num(k.maxParticipants)} riders have joined or the ${rands(k.budgetCents)} budget is used up. Riders who are already verified join the next time they open the app, while places last. A code is sent to your phone to approve this.`, 'Make live'))) return;
        const r = await act(b, () => api.post(`/v1/admin/rewards/campaigns/${k.id}/status`, { status: 'active' }), 'The campaign is live');
        if (r) reload();
        return;
      }
      if (a === 'pause') {
        if (!(await confirmBox(`Pause “${k.name}”?`, 'New riders stop getting the reward straight away. Riders who already joined keep their progress and credit: their rides still count, and unlocked credit can still be used.', 'Pause campaign', true))) return;
        const r = await act(b, () => api.post(`/v1/admin/rewards/campaigns/${k.id}/status`, { status: 'paused' }), 'The campaign is paused');
        if (r) reload();
        return;
      }
      const rw = st.reward && !(st.reward instanceof Error) ? st.reward : null;
      if (a === 'hold' && rw) {
        const x = await note(`Pause ${rw.rider}’s reward?`, 'While paused, the reward can’t unlock and its credit can’t be used. Rides still count. The rider is told the reward is paused while FUO checks some rides.', 'Pause reward');
        if (!x) return;
        const r = await act(b, () => api.post(`/v1/admin/rewards/${rw.id}/hold`, { hold: true, note: x.note }), 'Reward paused');
        if (r) load();
        return;
      }
      if (a === 'unhold' && rw) {
        const x = await note(`Lift the pause on ${rw.rider}’s reward?`, 'If the rider already has all the rides needed, the reward unlocks straight away.', 'Lift pause');
        if (!x) return;
        const r = await act(b, () => api.post(`/v1/admin/rewards/${rw.id}/hold`, { hold: false, note: x.note }), (y) => y.unlocked ? 'Pause lifted: the reward unlocked' : 'Pause lifted');
        if (r) load();
        return;
      }
      if (a === 'forfeit' && rw) {
        const x = await note(`Cancel ${rw.rider}’s reward?`, `Use this for fraud, collusion between rider and driver, or more than one account per person. Credit not yet used (${rands(rw.lockedCents + rw.availableCents + rw.reservedCents)}) is cancelled. Credit already used on rides is not taken back. This can’t be undone.`, 'Cancel reward', true);
        if (!x) return;
        const r = await act(b, () => api.post(`/v1/admin/rewards/${rw.id}/forfeit`, { note: x.note }), 'Reward cancelled');
        if (r) load();
        return;
      }
      if (a === 'fclear' || a === 'fforfeit') {
        const clear = a === 'fclear';
        const x = await note(clear ? 'Nothing wrong here?' : 'Cancel this rider’s reward?', clear
          ? 'The flag is closed. The ride’s own result doesn’t change. When no high-risk flag is left, the pause is lifted and a reward that already has its rides unlocks.'
          : 'Credit not yet used is cancelled. Credit already used on rides is not taken back. This can’t be undone.', clear ? 'Clear flag' : 'Cancel reward', !clear);
        if (!x) return;
        const r = await act(b, () => api.post(`/v1/admin/rewards/flags/${v}/resolve`, { action: clear ? 'clear' : 'forfeit', note: x.note }),
          (y) => clear ? (y.unlocked ? 'Flag cleared: the reward unlocked' : y.onHold ? 'Flag cleared: other high-risk flags keep the reward paused' : 'Flag cleared') : 'Reward cancelled');
        if (r) { if (!st.openId) { st.flags = null; renderFlags(); } reload(); }
        return;
      }
      if (a === 'restore' && rw) {
        const cents = Number(b.dataset.c), drv = Number(b.dataset.d || 0);
        const x = await note(`Give back ${rands(cents)} credit used on trip ${b.dataset.n}?`, `Use this after a complaint about the ride. The credit goes back to the rider’s reward and can be used until it expires. Like a refund, FUO and the driver each give back their part: ${rands(drv)} comes off the driver’s earnings and ${rands(cents - drv)} from FUO. Large amounts ask for a code sent to your phone.`, 'Give back credit', true);
        if (!x) return;
        const r = await act(b, () => api.post(`/v1/admin/rewards/trips/${b.dataset.v}/restore`, { reason: x.note }), (y) => `${rands(y.cents)} given back to the rider’s reward`);
        if (r) load();
      }
    });

    const offInput = on(body, 'input', '#rw-q', (e, el) => {
      clearTimeout(qTimer);
      qTimer = setTimeout(() => { st.rf.q = el.value.trim(); st.rf.offset = 0; st.riders = null; renderRiders(); loadRiders(); }, 300);
    });
    const offChange = on(body, 'change', '#rw-hold', (e, el) => { st.rf.hold = el.checked; st.rf.offset = 0; st.riders = null; renderRiders(); loadRiders(); });

    render(); load();
    return () => { alive = false; clearTimeout(qTimer); offClick(); offInput(); offChange(); };
  },
};
