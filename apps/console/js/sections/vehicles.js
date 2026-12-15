// Vehicle library: a photo for each make, model and colour. Riders see the photo of the car that is
// coming (with the driver's plate). No exact match on make, model and colour means no photo.
import * as api from '../api.js';
import { html, set, ic, tag, header, act, confirmBox, failed, empty, on, when, words, toast, errMsg, plate } from '../ui.js';

const COLOURS = ['white', 'black', 'silver', 'grey', 'red', 'blue', 'green', 'yellow', 'orange', 'brown', 'beige', 'gold', 'maroon'];
const SWATCH = { white: '#f4f4f4', black: '#111', silver: '#c0c4c8', grey: '#7d8288', red: '#c4161c', blue: '#1f4fa8', green: '#1f7a3a', yellow: '#f1c40f', orange: '#e67e22', brown: '#6b4428', beige: '#d9c8a6', gold: '#c9a13b', maroon: '#6d1a2a' };
const swatch = (c) => html`<span class="sw" style="background:${SWATCH[c] || '#999'}" aria-hidden="true"></span>`;

/** Shrink a photo in the browser before upload (max 1280 px wide, WebP), so riders download less. */
async function shrink(file) {
  const img = await createImageBitmap(file);
  const w = Math.min(1280, img.width), h = Math.round(img.height * (w / img.width));
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
  c.getContext('2d').drawImage(img, 0, 0, w, h);
  const blob = await new Promise((res) => c.toBlob(res, 'image/webp', 0.82));
  return blob && blob.type === 'image/webp' ? blob : file;   // older browsers: send the original
}

async function uploadPhoto(file) {
  return uploadBlob(await shrink(file), file.type);
}

async function uploadBlob(blob, fallbackType) {
  const type = blob.type || fallbackType;
  const r = await api.post('/v1/uploads', { purpose: 'vehicle_photo', contentType: type, sizeBytes: blob.size });
  const res = await fetch(r.upload.url, { method: r.upload.method || 'PUT', headers: r.upload.headers || { 'Content-Type': type }, body: blob });
  if (!res.ok) throw new Error('The photo did not upload. Try again.');
  await api.post('/v1/uploads/confirm', { key: r.key });
  return r.key;
}

/** Does the photo have a transparent background (a cut-out)? Looks at the pixels along the edges. */
async function isCutout(file) {
  const img = await createImageBitmap(file);
  const w = Math.min(320, img.width), h = Math.max(1, Math.round(img.height * (w / img.width)));
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const g = c.getContext('2d'); g.drawImage(img, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  let clear = 0, n = 0;
  const at = (x, y) => { n++; if (d[(y * w + x) * 4 + 3] < 16) clear++; };
  for (let x = 0; x < w; x += 2) { at(x, 0); at(x, h - 1); }
  for (let y = 0; y < h; y += 2) { at(0, y); at(w - 1, y); }
  return clear / n > 0.8;
}

/* Blueprint: a photo of a WHITE car is repainted in every other colour in the browser (js/paint.js).
 * Painted at 960 px wide, the size the painter is tuned for. */
const BP_WHY = { no_body: 'no car body found', not_white: 'the car is not white (or the photo is too dark)', too_small: 'the car is too small in the photo' };
async function blueprint(file) {
  const img = await createImageBitmap(file);
  const w = Math.min(960, img.width), h = Math.round(img.height * (w / img.width));
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const g = c.getContext('2d'); g.drawImage(img, 0, 0, w, h);
  const data = g.getImageData(0, 0, w, h), m = self.FuoPaint.mask(data);
  const out = { ok: m.ok, why: BP_WHY[m.reason] || m.reason, base: null, paints: {} };
  if (!m.ok) return out;
  const toBlob = () => new Promise((res) => c.toBlob(res, 'image/webp', 0.82));
  out.base = await toBlob();
  for (const [k, rgb] of Object.entries(self.FuoPaint.PAINT)) {
    const o = g.createImageData(w, h); self.FuoPaint.paint(data, m, rgb, o); g.putImageData(o, 0, 0);
    const blob = await toBlob();
    out.paints[k] = { blob, url: URL.createObjectURL(blob), keep: true };
  }
  return out;
}

export default {
  id: 'vehicles', title: 'Vehicle library', nav: 'Vehicles', icon: 'car', roles: ['admin'],
  mount({ head, body }) {
    let rows = null, missing = [], alive = true, preview = null, prefill = null, bp = null, bpFile = null, bpOn = true;

    function render() {
      const r = Array.isArray(rows) ? rows : [];
      const live = r.filter((x) => x.active);
      set(head, header({ title: 'Vehicle library', sub: 'Upload a photo for each make, model and colour. When a driver accepts a trip, the rider sees the photo of that car with the driver’s number plate and the driver’s own photo. Ride categories keep their own pictures.', kpis: [
        { icon: 'car', value: Array.isArray(rows) ? live.length : '…', label: 'photos in use' },
        { icon: 'check', value: live.reduce((n, x) => n + (x.vehiclesMatched || 0), 0), label: 'drivers’ cars with a photo' },
        { icon: 'alert', value: missing.reduce((n, m) => n + m.count, 0), label: 'cars still without a photo' },
      ] }));
      const p = prefill || {};
      set(body, html`<div class="grid2" style="align-items:start">
        <div><h2 class="first">Add a photo</h2>
          <form class="card flush" id="vl-f" novalidate>
            <p class="sm mut">One photo per make, model <b>and</b> colour. If a driver’s car doesn’t match all three, riders see the car details and plate without a photo, never a car of another colour. Adding the same make, model and colour again replaces the photo.</p>
            <div class="grid2" style="gap:10px">
              <div><label for="vl-make">Make</label><input id="vl-make" name="make" required maxlength="40" placeholder="e.g. Volkswagen" value="${p.make || ''}"></div>
              <div><label for="vl-model">Model</label><input id="vl-model" name="model" required maxlength="40" placeholder="e.g. Polo Vivo" value="${p.model || ''}"></div>
            </div>
            <label>Colour</label>
            <div class="chips" role="radiogroup" aria-label="Colour">${COLOURS.map((c) => html`<label class="chip"><input type="radio" name="colour" value="${c}" ${p.colour === c ? html`checked` : ''}>${swatch(c)}${words(c)}</label>`)}</div>
            <label for="vl-al">Other names drivers use (optional)</label><input id="vl-al" name="aliases" maxlength="200" placeholder="e.g. V300, V250 (comma between names)">
            <label for="vl-file">Photo</label><input id="vl-file" name="file" type="file" accept="image/jpeg,image/png,image/webp" required>
            ${preview ? html`<img class="vlprev" src="${preview}" alt="Photo to upload">` : ''}
            <div id="vl-cut" aria-live="polite"></div>
            <div id="vl-bp"></div>
            <p class="xs mut">Upload a cut-out: the whole car, side-front view, with a transparent background (PNG or WebP). Riders see the car on its own, with no box behind it. The console does not remove backgrounds itself; your developer can cut photos out with <code>scripts/cutout-photos.py</code>. Use your own photo or one you have the rights to. The photo is shrunk to 1280 px before it is sent.</p>
            <div id="vl-err" role="alert"></div>
            <button class="btn brand full" type="submit">${ic('check')}Add to library</button>
          </form>
          <h3 style="margin:22px 0 10px">Drivers’ cars without a photo</h3>
          ${missing.length ? html`<div class="list" style="margin-top:0">${missing.map((m) => html`<div class="li raised"><span class="row">${m.canonColour ? swatch(m.canonColour) : ''}<span><b>${m.makeModel}</b> · ${m.colour}<span class="xs mut" style="display:block">${m.count} car${m.count === 1 ? '' : 's'} · ${m.rideClasses.map(words).join(', ')}</span></span></span>
            <button class="btn xs ghost" data-a="pre" data-mm="${m.makeModel}" data-c="${m.canonColour || ''}">Add photo</button></div>`)}</div>`
            : html`<div class="card flush">${empty('Every registered car has a photo.')}</div>`}
        </div>
        <div><h2 class="first">In the library</h2>
          ${!rows ? html`<div class="card empty"><span class="spin"></span> Loading…</div>` : rows instanceof Error ? failed(rows) : r.length ? html`<div class="vlgrid">${r.map((x) => html`<div class="card flush vlcard ${x.active ? '' : 'off'}">
            <img src="${x.photoUrl}" alt="${`${words(x.colour)} ${x.make} ${x.model}`}" loading="lazy">
            <div class="row between nw" style="margin-top:10px"><b>${x.make} ${x.model}</b>${x.active ? '' : tag('', 'Off')}</div>
            <div class="row sm" style="margin-top:4px">${swatch(x.colour)}${words(x.colour)}</div>
            ${x.aliases && x.aliases.length ? html`<div class="xs mut" style="margin-top:4px">Also: ${x.aliases.join(', ')}</div>` : ''}
            ${x.painted ? html`<div style="margin-top:6px">${tag('', 'Painted from blueprint')}</div>` : r.some((y) => y.paintedFrom === x.id && y.active) ? html`<div style="margin-top:6px">${tag('green', `Blueprint · ${r.filter((y) => y.paintedFrom === x.id && y.active).length} painted colours`)}</div>` : ''}
            <div class="xs mut" style="margin-top:4px">${x.vehiclesMatched} driver car${x.vehiclesMatched === 1 ? '' : 's'} · ${x.demoPhoto ? 'demo photo' : `added ${when(x.createdAt)}`}</div>
            <div class="row" style="margin-top:10px;flex-wrap:wrap">
              ${x.active ? html`<button class="btn xs ghost" data-a="off" data-v="${x.id}">Turn off</button>` : html`<button class="btn xs ghost" data-a="on" data-v="${x.id}">Turn on</button>`}
            </div></div>`)}</div>` : html`<div class="card flush">${empty('No photos yet. Add the first one on the left.')}</div>`}
        </div></div>`);
    }

    async function load() {
      const [a, b] = await Promise.allSettled([api.get('/v1/admin/vehicle-library'), api.get('/v1/admin/vehicle-library/missing')]);
      rows = a.status === 'fulfilled' ? a.value : a.reason;
      missing = b.status === 'fulfilled' ? b.value : [];
      if (alive) render();
    }

    const offFile = on(body, 'change', '#vl-file', (e, inp) => {
      const f = inp.files && inp.files[0];
      if (preview) URL.revokeObjectURL(preview);
      preview = f ? URL.createObjectURL(f) : null;
      const img = body.querySelector('.vlprev');
      if (img && preview) img.src = preview;
      else if (preview) inp.insertAdjacentHTML('afterend', `<img class="vlprev" src="${preview}" alt="Photo to upload">`);
      showCut(f);
      showBp();
    });
    // Tell the admin whether the photo is a cut-out. A photo with a background can still be added.
    let cutFile = null;
    async function showCut(f) {
      const box = body.querySelector('#vl-cut'); cutFile = f;
      if (!box) return;
      if (!f) { box.innerHTML = ''; return; }
      let ok = false;
      try { ok = await isCutout(f); } catch { ok = false; }
      if (cutFile !== f) return;
      set(box, ok ? html`<p class="xs vlcut ok">${ic('check')}Cut-out: the car has no background.</p>`
        : html`<div class="alert warn vlbp">${ic('alert')}<div class="sm">This photo has a background. Riders will see it as a box around the car. A cut-out (transparent PNG or WebP) looks much neater. You can still add it.</div></div>`);
    }
    const dropBp = () => { if (bp) for (const p of Object.values(bp.paints)) URL.revokeObjectURL(p.url); bp = null; bpFile = null; };
    // The blueprint panel: only for a white car. It paints the photo in the other colours for the admin to check.
    async function showBp() {
      const box = body.querySelector('#vl-bp'), form = body.querySelector('#vl-f');
      if (!box || !form) return;
      const file = form.file.files && form.file.files[0], colour = (form.querySelector('input[name=colour]:checked') || {}).value;
      if (!file || colour !== 'white') { box.innerHTML = ''; return; }
      if (bpFile !== file) {
        dropBp(); bpFile = file;
        set(box, html`<div class="card flush vlbp"><span class="spin"></span> Painting the other colours…</div>`);
        try { const r = await blueprint(file); if (bpFile !== file) return; bp = r; }
        catch (ex) { bp = { ok: false, why: errMsg(ex), paints: {} }; }
      }
      if (!bp.ok) { set(box, html`<div class="alert warn vlbp">${ic('alert')}<div class="sm">This photo can’t be used as a blueprint: ${bp.why}. It will be added as a white car only.</div></div>`); return; }
      set(box, html`<div class="card flush vlbp">
        <label class="chk" style="margin:0"><input type="checkbox" id="vl-bpon" ${bpOn ? html`checked` : ''}><b>Blueprint: also add this car in the other colours</b></label>
        <p class="xs mut" style="margin:6px 0 0">The computer repaints the body of your white photo. Glass, wheels, lights and grille stay as they are. Untick any colour that looks wrong (shaded corners can stay white). Riders are never shown a painted photo of a colour a driver didn’t register, and a real photo you add later always replaces a painted one.</p>
        ${bpOn ? html`<div class="vlbpg">${Object.entries(bp.paints).map(([k, p]) => html`<label class="vlbpc ${p.keep ? '' : 'off'}"><img src="${p.url}" alt="${`${words(k)}, painted`}"><span class="chk xs"><input type="checkbox" data-bpk="${k}" ${p.keep ? html`checked` : ''}>${swatch(k)}${words(k)}</span></label>`)}</div>` : ''}
      </div>`);
    }
    const offCol = on(body, 'change', 'input[name=colour]', () => showBp());
    const offBpOn = on(body, 'change', '#vl-bpon', (e, inp) => { bpOn = inp.checked; showBp(); });
    const offBpK = on(body, 'change', '[data-bpk]', (e, inp) => { bp.paints[inp.dataset.bpk].keep = inp.checked; inp.closest('.vlbpc').classList.toggle('off', !inp.checked); });
    const offSub = on(body, 'submit', '#vl-f', async (e, form) => {
      e.preventDefault();
      const err = body.querySelector('#vl-err');
      const make = form.make.value.trim(), model = form.model.value.trim(), colour = (form.querySelector('input[name=colour]:checked') || {}).value;
      const file = form.file.files && form.file.files[0];
      const problem = !make ? 'Enter the make.' : !model ? 'Enter the model.' : !colour ? 'Pick the colour.' : !file ? 'Choose a photo.' : '';
      if (problem) { set(err, html`<div class="alert bad">${ic('alert')}<div class="sm">${problem}</div></div>`); return; }
      const btn = form.querySelector('button[type=submit]');
      btn.disabled = true; btn.textContent = 'Uploading…';
      try {
        const useBp = colour === 'white' && bpOn && bp && bp.ok && bpFile === file;
        const imageKey = useBp ? await uploadBlob(bp.base, 'image/webp') : await uploadPhoto(file);
        const aliases = form.aliases.value.split(',').map((s) => s.trim()).filter(Boolean);
        const r = await api.post('/v1/admin/vehicle-library', { make, model, colour, imageKey, ...(aliases.length ? { aliases } : {}) });
        let painted = 0, kept = 0;
        if (useBp) {
          const todo = Object.entries(bp.paints).filter(([, p]) => p.keep);
          for (const [i, [k, p]] of todo.entries()) {
            btn.textContent = `Adding painted colours ${i + 1}/${todo.length}…`;
            const pk = await uploadBlob(p.blob, 'image/webp');
            const pr = await api.post('/v1/admin/vehicle-library', { make, model, colour: k, imageKey: pk, paintedFrom: r.id, ...(aliases.length ? { aliases } : {}) });
            if (pr.skipped) kept++; else painted++;
          }
        }
        toast((r.replaced ? `Photo replaced: ${words(colour)} ${make} ${model}` : `Added: ${words(colour)} ${make} ${model}`)
          + (useBp ? ` + ${painted} painted colour${painted === 1 ? '' : 's'}${kept ? ` (${kept} real photo${kept === 1 ? '' : 's'} kept)` : ''}` : ''));
        prefill = null; if (preview) URL.revokeObjectURL(preview); preview = null; dropBp();
        await load();
      } catch (ex) {
        set(err, html`<div class="alert bad">${ic('alert')}<div class="sm">${errMsg(ex)}</div></div>`);
        btn.disabled = false; btn.textContent = 'Add to library';
      }
    });
    const offPre = on(body, 'click', '[data-a=pre]', (e, b) => {
      // "VW Polo Vivo" → make "VW", model "Polo Vivo". Staff can correct it before uploading.
      const [mk, ...rest] = b.dataset.mm.split(' ');
      prefill = { make: mk, model: rest.join(' '), colour: b.dataset.c };
      render();
      body.querySelector('#vl-file')?.focus();
    });
    const offAct = on(body, 'click', '[data-a=off],[data-a=on]', async (e, b) => {
      const a = b.dataset.a;
      if (a === 'off' && !(await confirmBox('Turn this photo off?', 'Riders stop seeing it for matching cars. You can turn it on again later.', 'Turn off'))) return;
      const patch = { active: a === 'on' };
      const r = await act(b, () => api.api(`/v1/admin/vehicle-library/${b.dataset.v}`, { method: 'PATCH', body: patch }), a === 'on' ? 'Photo turned on' : 'Photo turned off');
      if (r) load();
    });
    load();
    return () => { alive = false; offFile(); offSub(); offPre(); offAct(); offCol(); offBpOn(); offBpK(); dropBp(); if (preview) URL.revokeObjectURL(preview); };
  },
};
