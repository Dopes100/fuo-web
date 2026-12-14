const http = require('http'), fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const root = __dirname;
const srv = http.createServer((q, r) => { const p = path.join(root, decodeURIComponent(q.url.split('?')[0])); if (!fs.existsSync(p)) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { 'content-type': p.endsWith('.js') ? 'text/javascript' : 'text/html' }); fs.createReadStream(p).pipe(r); });
srv.listen(8791, async () => {
  const b = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  const views = (process.argv[2] || 'hero').split(',');
  const scale = +(process.argv[3] || 2);
  for (const v of views) {
    const pg = await b.newPage({ viewport: { width: 960 * scale, height: 520 * scale } });
    pg.on('console', (m) => m.type() === 'error' && console.log('ERR', m.text()));
    pg.on('pageerror', (e) => console.log('PAGEERR', e.message));
    await pg.goto(`http://localhost:8791/scene.html?w=${960 * scale}&h=${520 * scale}&view=${v}`);
    await pg.waitForFunction('window.ready', null, { timeout: 120000 });
    const data = await pg.evaluate(() => document.querySelector('canvas').toDataURL('image/png'));
    fs.writeFileSync(`out_${v}.png`, Buffer.from(data.split(',')[1], 'base64'));
    if (v === 'hero') { console.log(JSON.stringify(await pg.evaluate(() => stats())));
      if (process.argv[4] === 'glb') { const g = await pg.evaluate(() => exportGLB()); fs.writeFileSync('bakkie_canopy.glb', Buffer.from(g, 'base64')); console.log('glb', fs.statSync('bakkie_canopy.glb').size); } }
    await pg.close();
  }
  await b.close(); srv.close();
});
