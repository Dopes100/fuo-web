/**
 * AUDIT (delivery worker): deliverQueued() claims rows with `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE SKIP LOCKED)`.
 * That statement commits at once, so the row locks are gone before the first SMS leaves, and the rows still say
 * status = 'queued'. src/index.ts starts deliverQueued() every 3 s with no "still running" guard (and every API copy
 * runs its own loop), so a tick that overlaps a slow one sends the same messages again.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setup, T } from './helpers.js';
import { deliverQueued } from '../src/modules/notifications/worker.js';
import { smsTo } from '../src/lib/notify.js';

let t: T;
beforeAll(async () => { t = await setup(); });
afterAll(async () => { await t?.close(); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('AUDIT notifications: the outbox sends a message more than once', () => {
  it('two overlapping worker ticks (same server 3 s later, or a second API copy) both send the same SMS', async () => {
    await t.db.query(`UPDATE notifications SET status = 'sent' WHERE status = 'queued'`);
    for (let i = 0; i < 5; i++) await smsTo(t.db, `+2782000000${i}`, 'trip_shared', `FUO: Thabo is on the way (message ${i})`);
    const sent: string[] = [];
    // A real SMS provider answers in a few hundred milliseconds; 5 messages in a row take longer than one tick.
    (t.ctx as any).sms = { name: 'slow', send: async (to: string) => { sent.push(to); await sleep(300); return { ok: true, ref: `ref_${sent.length}` }; } };
    const first = deliverQueued(t.ctx);            // tick 1 claims the 5 messages and starts sending
    await sleep(100);
    const second = deliverQueued(t.ctx);           // tick 2 (the next interval, or another API copy)
    await Promise.all([first, second]);
    const perRecipient = sent.reduce<Record<string, number>>((m, to) => ({ ...m, [to]: (m[to] ?? 0) + 1 }), {});
    // Expected: every message leaves exactly once.
    expect({ smsSent: sent.length, mostToOnePhone: Math.max(...Object.values(perRecipient)) }).toEqual({ smsSent: 5, mostToOnePhone: 1 });
  });
});
