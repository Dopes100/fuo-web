/* Generates the painted demo photos in db/seed/vehicle-library from each white blueprint photo,
 * using the same painter the staff console uses (apps/console/js/paint.js), in a real browser canvas.
 *   node scripts/paint-seed-blueprints.cjs toyota-corolla [more-base-names...]
 * Needs Playwright with Chromium. Writes <base>-<colour>.webp for every colour except white.
 * Look at every result before committing it: shaded corners can stay white. */
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '..'), dir = path.join(root, 'db/seed/vehicle-library');
(async () => {
  const bases = process.argv.slice(2);
  if (!bases.length) { console.error('usage: node scripts/paint-seed-blueprints.cjs <base-name> ...'); process.exit(1); }
  const b = await chromium.launch(), p = await b.newPage();
  await p.addScriptTag({ content: fs.readFileSync(path.join(root, 'apps/console/js/paint.js'), 'utf8') });
  for (const base of bases) {
    const src = 'data:image/webp;base64,' + fs.readFileSync(path.join(dir, base + '-white.webp')).toString('base64');
    const out = await p.evaluate(async (src) => {
      const im = new Image(); im.src = src; await im.decode();
      const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
      const g = c.getContext('2d'); g.drawImage(im, 0, 0);
      const img = g.getImageData(0, 0, c.width, c.height), m = FuoPaint.mask(img), res = { ok: m.ok, reason: m.reason, ref: m.ref, coverage: m.coverage, files: {} };
      if (!m.ok) return res;
      for (const k of Object.keys(FuoPaint.PAINT)) {
        const o = g.createImageData(c.width, c.height); FuoPaint.paint(img, m, FuoPaint.PAINT[k], o);
        g.putImageData(o, 0, 0); res.files[k] = c.toDataURL('image/webp', 0.8).split(',')[1];
      }
      return res;
    }, src);
    console.log(base, 'blueprint ok:', out.ok, out.reason || '', 'body lightness', out.ref.toFixed(2), 'coverage', out.coverage.toFixed(2));
    for (const [k, v] of Object.entries(out.files)) fs.writeFileSync(path.join(dir, `${base}-${k}.webp`), Buffer.from(v, 'base64'));
  }
  await b.close();
})();
