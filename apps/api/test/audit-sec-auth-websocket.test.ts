/**
 * Audit (sec-auth): the live connection (/v1/ws) before sign-in.
 * src/app.ts registers @fastify/websocket with no options, so the ws default applies (messages up to 100 MB),
 * and every message is JSON-parsed before the connection has signed in.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { setup } from './helpers.js';

let h: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => { h = await setup(); });
afterAll(async () => { await h.close(); });

describe('live connection before sign-in', () => {
  it('a signed-out connection cannot make the server read and parse a multi-megabyte message', async () => {
    const addr = await h.app.listen({ port: 0, host: '127.0.0.1' });
    const ws = new WebSocket(addr.replace('http', 'ws') + '/v1/ws');
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    const closed = new Promise<{ code: number; reason: string }>((res) => ws.once('close', (code, reason) => res({ code, reason: reason.toString() })));
    // 2 MB of valid JSON from a connection that never signed in (kept small on purpose; the limit in force is 100 MB).
    ws.send(JSON.stringify({ type: 'hello', pad: 'x'.repeat(2 * 1024 * 1024) }));
    const c = await closed;
    console.log(`[audit] 2 MB message on a signed-out connection: closed with ${c.code} "${c.reason}" (1009 would mean "message too big")`);
    expect(c.code).toBe(1009);
  });
});
