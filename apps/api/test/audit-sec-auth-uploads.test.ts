/**
 * Audit (sec-auth): file uploads.
 *  - src/modules/identity/service.ts deleteMedia(): "once a decision is made, the selfie and ID photos are deleted".
 *  - deleteMyAccount(): "Personal details are removed".
 *  - src/modules/uploads/routes.ts: the local PUT handler checks the signed link inside the handler, after the body is read.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import { setup } from './helpers.js';

let h: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { h = await setup(); });
afterAll(async () => { await h.close(); });

function saId(dob: string, gender: 'female' | 'male', serial = 321) {
  const base = dob.slice(2).replace(/-/g, '') + String((gender === 'male' ? 5000 : 0) + serial).padStart(4, '0') + '08';
  for (let c = 0; c <= 9; c++) {
    const n = base + c;
    let sum = 0;
    for (let i = 0; i < 13; i++) { let d = Number(n[12 - i]); if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; } sum += d; }
    if (sum % 10 === 0) return n;
  }
  throw new Error('unreachable');
}
async function upload(token: string, purpose: string, bytes = Buffer.from('fake-image-bytes'), contentType = 'image/jpeg') {
  const r = await h.call('POST', '/v1/uploads', token, { purpose, contentType, sizeBytes: bytes.length });
  const url = new URL(r.body.upload.url);
  const put = await h.app.inject({ method: 'PUT', url: url.pathname + url.search, headers: { 'content-type': contentType }, payload: bytes });
  return { key: r.body.key as string, putUrl: url.pathname + url.search, putStatus: put.statusCode };
}

describe('uploads', () => {
  it('the ID photo and selfie are really gone from storage once the identity check is decided', async () => {
    const u = await h.otpLogin('+27825552001', { fullName: 'Zanele Mokoena' });
    const doc = await upload(u.accessToken, 'id_document'), selfie = await upload(u.accessToken, 'selfie');
    const v = await h.call('POST', '/v1/me/verification', u.accessToken, { idType: 'sa_id', idNumber: saId('1993-03-09', 'female', 411), documentKey: doc.key, selfieKey: selfie.key });
    expect(v.body.status).toBe('passed');
    const rows = (await h.db.query(`SELECT purpose, status FROM uploads WHERE key = ANY($1) ORDER BY purpose`, [[doc.key, selfie.key]])).rows;
    const onDisk = { idDocument: await h.storage.head(doc.key), selfie: await h.storage.head(selfie.key) };
    console.log(`[audit] after a passed check: uploads rows ${JSON.stringify(rows)}; bytes still in storage ${JSON.stringify(onDisk)}`);
    expect(onDisk).toEqual({ idDocument: null, selfie: null });
  });

  it('after "delete my account" the person\'s profile photo is gone from storage', async () => {
    const u = await h.otpLogin('+27825552002', { fullName: 'Delete Me' });
    const photo = await upload(u.accessToken, 'profile_photo');
    expect((await h.call('PUT', '/v1/me/photo', u.accessToken, { key: photo.key })).status).toBe(200);
    expect((await h.call('DELETE', '/v1/me', u.accessToken)).body).toEqual({ deleted: true });
    const size = await h.storage.head(photo.key);
    console.log(`[audit] after DELETE /v1/me: profile photo bytes still in storage: ${size}`);
    expect(size).toBeNull();
  });

  it('a file that was confirmed cannot be replaced through the same upload link', async () => {
    const u = await h.otpLogin('+27825552003', { fullName: 'Swap File' });
    const f = await upload(u.accessToken, 'selfie', Buffer.from('first-file'));
    expect((await h.call('POST', '/v1/uploads/confirm', u.accessToken, { key: f.key })).body.status).toBe('uploaded');
    const again = await h.app.inject({ method: 'PUT', url: f.putUrl, headers: { 'content-type': 'image/jpeg' }, payload: Buffer.from('a-different-and-longer-file') });
    const row = (await h.db.query('SELECT status, size_bytes FROM uploads WHERE key = $1', [f.key])).rows[0];
    console.log(`[audit] second PUT to a confirmed upload -> ${again.statusCode}; recorded size ${row.size_bytes}, size in storage now ${await h.storage.head(f.key)}`);
    expect(again.statusCode).not.toBe(200);
  });

  it('a PUT without a valid signed link is refused before the server waits for (and buffers) a large body', async () => {
    const addr = await h.app.listen({ port: 0, host: '127.0.0.1' });
    const port = Number(new URL(addr).port);
    const answer = await new Promise<string>((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => {
        // Headers only: a 200 MB body is announced but never sent. No signature at all.
        s.write(`PUT /v1/uploads/local/selfie/none/none.jpg?exp=1&max=1&sig=x HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: image/jpeg\r\nContent-Length: 209715200\r\n\r\n`);
      });
      let buf = '';
      s.on('data', (d) => { buf += d.toString(); });
      const done = () => { s.destroy(); resolve(buf.split('\r\n')[0] || '(no answer: the server is waiting for the body)'); };
      s.on('close', done);
      setTimeout(done, 1500);
    });
    console.log(`[audit] unsigned PUT announcing 200 MB, headers only -> ${answer}`);
    expect(answer).toMatch(/ 40[0-9] | 413 /);
  });
});
