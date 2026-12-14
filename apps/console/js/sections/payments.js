// Payments: ledger summary, platform fee, refunds and driver payouts (batches, bank file, mark paid).
import * as api from '../api.js';
import { html, set, ic, tag, header, act, ask, confirmBox, failed, empty, on, when, rands, toast, words } from '../ui.js';

const PST = { pending: ['warn', 'Waiting'], processing: ['blue', 'In bank file'], paid: ['ok', 'Paid'], failed: ['bad', 'Failed'] };
const FAIL = { no_bank_details: 'Driver has not added bank details' };
const BATCH_RE = /^FUO-\d{8}-[A-Z0-9]{4}$/;

export default {
  id: 'payments', title: 'Payments', icon: 'wallet', roles: ['admin'],
  mount({ head, body }, app) {
    let fin = null, fee = null, payouts = null, alive = true;

    function renderHead() {
      const f = fin && !(fin instanceof Error) ? fin : null;
      set(head, header({ title: 'Payments', sub: 'FUO earnings, money owed to drivers, refunds and driver payouts', live: f ? (f.ledgerBalanced ? 'Ledger check: the books balance' : 'Ledger check: the books do NOT balance. Tell finance now.') : null, liveClass: f && !f.ledgerBalanced ? 'bad' : '',
        kpis: f ? [
          { icon: 'chart', value: rands(f.platformRevenueCents), label: 'FUO earnings (all time)' },
          { icon: 'car', value: rands(f.owedToDriversCents), label: 'owed to drivers now', cls: f.owedToDriversCents > 0 ? 'hot' : '' },
          { icon: 'wallet', value: rands(f.riderWalletsCents), label: 'in rider wallets' },
          { icon: 'card', value: rands(f.gatewayFeesCents), label: 'card fees paid' },
        ] : [] }));
    }

    function feeCard() {
      if (!fee) return html`<div class="card flush empty"><span class="spin"></span></div>`;
      if (fee instanceof Error) return failed(fee);
      return html`<div class="card flush"><h3>FUO fee on each trip</h3>
        <div class="row" style="margin-top:12px;gap:24px"><div><div class="big">${fee.platformPercent}%</div><p class="sm mut" style="margin-top:6px">FUO keeps</p></div><div><div class="big">${fee.driverPercent}%</div><p class="sm mut" style="margin-top:6px">Driver gets</p></div></div>
        <div class="meter" style="margin-top:14px;height:10px"><i style="width:${fee.platformPercent}%"></i></div>
        <form id="fee-f"><div class="pair"><div><label for="fee-pct">New FUO fee (%)</label><input id="fee-pct" name="pct" type="number" min="0" max="50" step="0.5" value="${fee.platformPercent}" required></div>
        <div><label for="fee-why">Reason for the change</label><input id="fee-why" name="why" minlength="5" maxlength="300" required placeholder="e.g. Board decision, 1 March"></div></div>
        <button class="btn brand full" type="submit">Change fee</button></form>
        <p class="note">Applies to new price quotes only. Trips already booked keep the fee they were quoted with. Every change is in the audit log.</p></div>`;
    }

    function refundCard() {
      return html`<div class="card flush"><h3>Refund a trip payment</h3><p class="sm mut" style="margin-top:6px">The refund is shared between FUO and the driver in the same split as the fare.</p>
        <form id="rf-f"><label for="rf-id">Payment ID</label><input id="rf-id" name="pid" required pattern="[0-9a-fA-F-]{36}" placeholder="From Users → Trips, or the rider's receipt" class="mono">
        <div class="pair"><div><label for="rf-amt">Amount (R)</label><input id="rf-amt" name="amt" type="number" min="0.01" step="0.01" required></div>
        <div><label for="rf-why">Reason</label><input id="rf-why" name="why" minlength="3" maxlength="300" required placeholder="e.g. Driver took a longer route"></div></div>
        <button class="btn ghost full" type="submit">${ic('receipt')}Refund</button></form>
        <p class="note">Quicker: open Users → Trips and press Refund on the trip.</p></div>`;
    }

    function payoutsBlock() {
      if (!payouts) return html`<div class="card empty"><span class="spin"></span> Loading…</div>`;
      if (payouts instanceof Error) return failed(payouts);
      const batches = {};
      for (const p of payouts) if (p.batch_ref && BATCH_RE.test(p.batch_ref)) (batches[p.batch_ref] ||= []).push(p);
      const open = Object.entries(batches).filter(([, l]) => l.some((p) => p.status === 'processing'));
      return html`
        ${open.length ? html`<div class="grid2" style="margin-bottom:16px">${open.map(([b, l]) => {
          const proc = l.filter((p) => p.status === 'processing');
          return html`<div class="card flush"><div class="row between"><h3>Batch ${b}</h3>${tag('blue', 'Waiting for the bank')}</div>
            <p class="sm mut" style="margin-top:6px">${proc.length} payout${proc.length > 1 ? 's' : ''} · ${rands(proc.reduce((s, p) => s + Number(p.amount_cents), 0))}</p>
            <ol class="sm" style="margin:10px 0 0;padding-left:20px"><li>Download the bank file and upload it to the bank's business portal.</li><li>When the bank has paid, mark the batch paid with the bank's reference.</li></ol>
            <div class="row" style="margin-top:12px"><button class="btn ghost sm" data-a="csv" data-v="${b}">${ic('share')}Download bank file (CSV)</button><button class="btn brand sm" data-a="paid" data-v="${b}">${ic('check')}Mark batch paid</button></div></div>`;
        })}</div>` : ''}
        <div class="tbl"><table><thead><tr><th>Driver</th><th class="num">Amount</th><th>Status</th><th>Batch</th><th>Created</th><th>Paid</th></tr></thead><tbody>
        ${payouts.length ? payouts.map((p) => { const [k, t] = PST[p.status] || ['', words(p.status)]; return html`<tr><td><b>${p.full_name}</b></td><td class="num">${rands(p.amount_cents)}</td><td>${tag(k, t)}${p.failure_reason ? html`<span class="xs mut">${FAIL[p.failure_reason] || words(p.failure_reason)}</span>` : ''}</td><td class="mono">${p.batch_ref || ''}</td><td>${when(p.created_at)}</td><td>${when(p.paid_at)}</td></tr>`; })
          : html`<tr><td colspan="6">${empty('No payouts yet. Create a batch when drivers are owed money.')}</td></tr>`}
        </tbody></table></div>`;
    }

    function render() {
      renderHead();
      set(body, html`<div class="grid2">${feeCard()}${refundCard()}</div>
        <div class="sech" style="margin-top:28px"><h2 style="margin:0">Driver payouts</h2><button class="btn brand" data-a="batch">${ic('bank')}Create payout batch</button></div>
        ${payoutsBlock()}`);
    }

    async function load() {
      const [a, b, c] = await Promise.allSettled([api.get('/v1/admin/finance/summary'), api.get('/v1/admin/settings/platform-fee'), api.get('/v1/admin/payouts')]);
      fin = a.status === 'fulfilled' ? a.value : a.reason;
      fee = b.status === 'fulfilled' ? b.value : b.reason;
      payouts = c.status === 'fulfilled' ? c.value : c.reason;
      if (alive) render();
    }

    const offSubmit = on(body, 'submit', 'form', async (e, f) => {
      e.preventDefault();
      if (!f.reportValidity()) return;
      const btn = f.querySelector('button[type=submit]');
      const fid = f.getAttribute('id');
      if (fid === 'fee-f') {
        const pct = Number(f.pct.value), bps = Math.round(pct * 100);
        if (!(await confirmBox(`Change the FUO fee to ${pct}%?`, `Drivers will get ${(100 - pct).toFixed(1).replace(/\.0$/, '')}% of new fares. This applies to new quotes from now on.`, 'Change fee'))) return;
        const r = await act(btn, () => api.put('/v1/admin/settings/platform-fee', { platformFeeBps: bps, reason: f.why.value.trim() }), `FUO fee is now ${pct}%`);
        if (r) load();
      }
      if (fid === 'rf-f') {
        const cents = Math.round(Number(f.amt.value) * 100);
        if (!(await confirmBox(`Refund ${rands(cents)}?`, 'The money goes back to the rider\'s card or wallet. This can\'t be undone.', 'Refund', true))) return;
        const r = await act(btn, () => api.post(`/v1/admin/payments/${f.pid.value.trim()}/refund`, { cents, reason: f.why.value.trim() }),
          (x) => x.status === 'succeeded' ? `Refunded ${rands(cents)}: ${rands(x.platformPartCents)} from FUO, ${rands(x.driverPartCents)} from the driver` : 'The payment provider refused the refund');
        if (r) { f.reset(); load(); }
      }
    });

    const offClick = on(body, 'click', '[data-a]', async (e, b) => {
      const a = b.dataset.a;
      if (a === 'batch') {
        const v = await ask({ title: 'Create a payout batch', text: 'Every driver owed at least this amount is added. Drivers without bank details are skipped and asked to add them.', fields: [{ name: 'min', label: 'Minimum amount owed (R)', type: 'number', min: 1, step: 1, value: 100, required: true }], confirm: 'Create batch' });
        if (!v) return;
        const r = await act(b, () => api.post('/v1/admin/payouts/batches', { minCents: Math.round(Number(v.min) * 100) }));
        if (r) {
          const n = r.payouts.length, ok = r.payouts.filter((p) => p.status !== 'failed').length;
          toast(n ? `Batch ${r.batch}: ${ok} payout${ok === 1 ? '' : 's'} ready${n - ok ? `, ${n - ok} skipped (no bank details)` : ''}` : `No drivers are owed ${rands(Math.round(Number(v.min) * 100))} or more, so the batch is empty.`);
          load();
        }
        return;
      }
      if (a === 'csv') { await act(b, () => api.download(`/v1/admin/payouts/batches/${b.dataset.v}/file`, `${b.dataset.v}.csv`), 'Bank file downloaded'); return; }
      if (a === 'paid') {
        const v = await ask({ title: `Mark batch ${b.dataset.v} paid?`, text: 'Only do this after the bank confirms the payments. Drivers are told they have been paid.', fields: [{ name: 'ref', label: 'Bank reference', required: true, minlength: 2, maxlength: 100 }], confirm: 'Mark paid' });
        if (!v) return;
        const r = await act(b, () => api.post(`/v1/admin/payouts/batches/${b.dataset.v}/paid`, { bankRef: v.ref }), (x) => `${x.paid} payout${x.paid === 1 ? '' : 's'} marked paid`);
        if (r) load();
      }
    });

    render(); load();
    return () => { alive = false; offSubmit(); offClick(); };
  },
};
