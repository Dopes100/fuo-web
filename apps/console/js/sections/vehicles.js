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
  const blob = await shrink(file);
  const type = blob.type || file.type;
  const r = await api.post('/v1/uploads', { purpose: 'vehicle_photo', contentType: type, sizeBytes: blob.size });
  const res = await fetch(r.upload.url, { method: r.upload.method || 'PUT', headers: r.upload.headers || { 'Content-Type': type }, body: blob });
  if (!res.ok) throw new Error('The photo did not upload. Try again.');
  await api.post('/v1/uploads/confirm', { key: r.key });
  return r.key;
}

export default {
  id: 'vehicles', title: 'Vehicle library', nav: 'Vehicles', icon: 'car', roles: ['admin'],
  mount({ head, body }) {
    let rows = null, missing = [], classes = [], alive = true, preview = null, prefill = null;

    function render() {
      const r = Array.isArray(rows) ? rows : [];
      const live = r.filter((x) => x.active);
      set(head, header({ title: 'Vehicle library', sub: 'Upload a photo for each make, model and colour. Riders see the photo of the car that is coming, with the driver’s number plate.', kpis: [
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
            <label for="vl-cls">Use as the example photo for a ride class (optional)</label>
            <select id="vl-cls" name="rideClass"><option value="">No, just match drivers’ cars</option>${classes.map((c) => html`<option value="${c.key}">${c.name}${c.photo ? ` (replaces ${c.photo.make} ${c.photo.model})` : ''}</option>`)}</select>
            <label for="vl-file">Photo</label><input id="vl-file" name="file" type="file" accept="image/jpeg,image/png,image/webp" required>
            ${preview ? html`<img class="vlprev" src="${preview}" alt="Photo to upload">` : ''}
            <p class="xs mut">Side-front view of the whole car on a plain background works best. Use your own photo or one you have the rights to. The photo is shrunk to 1280 px before it is sent.</p>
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
            <div class="row sm" style="margin-top:4px">${swatch(x.colour)}${words(x.colour)}${x.rideClass ? html` · ${tag('blue', `Example for ${(classes.find((c) => c.key === x.rideClass) || {}).name || words(x.rideClass)}`)}` : ''}</div>
            ${x.aliases && x.aliases.length ? html`<div class="xs mut" style="margin-top:4px">Also: ${x.aliases.join(', ')}</div>` : ''}
            <div class="xs mut" style="margin-top:4px">${x.vehiclesMatched} driver car${x.vehiclesMatched === 1 ? '' : 's'} · ${x.demoPhoto ? 'demo photo' : `added ${when(x.createdAt)}`}</div>
            <div class="row" style="margin-top:10px;flex-wrap:wrap">
              ${x.active ? html`<button class="btn xs ghost" data-a="off" data-v="${x.id}">Turn off</button>` : html`<button class="btn xs ghost" data-a="on" data-v="${x.id}">Turn on</button>`}
              ${x.rideClass ? html`<button class="btn xs ghost" data-a="nocls" data-v="${x.id}">Not a class example</button>` : ''}
            </div></div>`)}</div>` : html`<div class="card flush">${empty('No photos yet. Add the first one on the left.')}</div>`}
        </div></div>`);
    }

    async function load() {
      const [a, b, c] = await Promise.allSettled([api.get('/v1/admin/vehicle-library'), api.get('/v1/admin/vehicle-library/missing'), api.get('/v1/ride-classes')]);
      rows = a.status === 'fulfilled' ? a.value : a.reason;
      missing = b.status === 'fulfilled' ? b.value : [];
      classes = c.status === 'fulfilled' ? c.value : [];
      if (alive) render();
    }

    const offFile = on(body, 'change', '#vl-file', (e, inp) => {
      const f = inp.files && inp.files[0];
      if (preview) URL.revokeObjectURL(preview);
      preview = f ? URL.createObjectURL(f) : null;
      const img = body.querySelector('.vlprev');
      if (img && preview) img.src = preview;
      else if (preview) inp.insertAdjacentHTML('afterend', `<img class="vlprev" src="${preview}" alt="Photo to upload">`);
    });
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
        const imageKey = await uploadPhoto(file);
        const aliases = form.aliases.value.split(',').map((s) => s.trim()).filter(Boolean);
        const r = await api.post('/v1/admin/vehicle-library', { make, model, colour, imageKey, ...(aliases.length ? { aliases } : {}), ...(form.rideClass.value ? { rideClass: form.rideClass.value } : {}) });
        toast(r.replaced ? `Photo replaced: ${words(colour)} ${make} ${model}` : `Added: ${words(colour)} ${make} ${model}`);
        prefill = null; if (preview) URL.revokeObjectURL(preview); preview = null;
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
    const offAct = on(body, 'click', '[data-a=off],[data-a=on],[data-a=nocls]', async (e, b) => {
      const a = b.dataset.a;
      if (a === 'off' && !(await confirmBox('Turn this photo off?', 'Riders stop seeing it for matching cars. You can turn it on again later.', 'Turn off'))) return;
      const patch = a === 'nocls' ? { rideClass: null } : { active: a === 'on' };
      const r = await act(b, () => api.api(`/v1/admin/vehicle-library/${b.dataset.v}`, { method: 'PATCH', body: patch }), a === 'nocls' ? 'No longer a class example' : a === 'on' ? 'Photo turned on' : 'Photo turned off');
      if (r) load();
    });
    load();
    return () => { alive = false; offFile(); offSub(); offPre(); offAct(); if (preview) URL.revokeObjectURL(preview); };
  },
};
