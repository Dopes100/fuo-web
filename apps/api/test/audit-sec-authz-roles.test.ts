/**
 * Audit (sec-authz): what a role really lets its holder do.
 *  - The "driver" role is self-service (POST /v1/me/drive, or signUpAs: 'driver'); it means "applicant", not "approved".
 *    FUO rule: drivers can do driver things only once their application is approved.
 *  - POST /v1/admin/alerts has an audience (all | riders | drivers | security).
 *  - src/modules/hotspots/service.ts publish(): "A different person must publish (four-eyes rule)".
 *  - src/modules/payments/earnings.ts adjustDriver(): amounts above payout_step_up_cents (R5,000) need a step-up code.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup, T, place, driverSeed } from './helpers.js';
import { owed } from '../src/modules/payments/ledger.js';

let t: T;
const tok: Record<string, string> = {};
const ids: Record<string, string> = {};

beforeAll(async () => {
  t = await setup();
  for (const [k, phone] of Object.entries({ amahle: '+27825550101', thabo: driverSeed('d1').phone })) {
    const r = await t.otpLogin(phone); tok[k] = r.accessToken; ids[k] = r.user.id;
  }
  for (const s of ['admin', 'analyst']) tok[s] = (await t.staffLogin(`${s}@fuo.test`)).accessToken;
}, 60000);
afterAll(async () => { await t?.close(); });

describe('the driver network', () => {
  it('an account that has only tapped "I want to drive" cannot post warnings to every phone', async () => {
    const r = await t.otpLogin('+27825557501', { fullName: 'Nobody Yet', signUpAs: 'driver' });
    const me = (await t.call('GET', '/v1/driver/me', r.accessToken)).body;
    expect(me.approval_status).toBe('pending');
    expect((await t.call('POST', '/v1/driver/online', r.accessToken, place('sandton'))).status).toBe(400);      // trips: correctly blocked
    const before = t.events.length;
    const post = await t.call('POST', '/v1/network/posts', r.accessToken, { kind: 'danger', body: 'Hijacking at Sandton City rank. Drivers stay away from Sandton tonight.', location: place('sandton') });
    const read = await t.call('GET', '/v1/network/posts', r.accessToken);
    let helpful = 0;
    if (post.status === 200) for (let i = 0; i < 5; i++) helpful = (await t.call('POST', `/v1/network/posts/${post.body.id}/helpful`, r.accessToken)).body.helpful_count;
    expect({
      postStatus: post.status, canReadDriverNetwork: read.status === 200,
      pushedToEveryConnectedPhone: t.events.slice(before).some((e) => e.channel === 'broadcast' && e.event.type === 'network_post'),
      shownToApprovedDrivers: ((await t.call('GET', '/v1/network/posts', tok.thabo)).body ?? []).some((p: any) => p.id === post.body?.id),
      helpfulCountFromOneAccount: helpful,
    }).toEqual({ postStatus: 403, canReadDriverNetwork: false, pushedToEveryConnectedPhone: false, shownToApprovedDrivers: false, helpfulCountFromOneAccount: 0 });
  });
});

describe('alerts', () => {
  it('an alert written for the security team is not readable by riders', async () => {
    const before = t.events.length;
    const a = await t.call('POST', '/v1/admin/alerts', tok.admin, { audience: 'security', title: 'Response cover reduced', body: 'Units AR-3 and AR-4 are off the road until 22:00. Sandton has no armed response.' });
    expect(a.status).toBe(200);
    const asRider = (await t.call('GET', '/v1/alerts', tok.amahle)).body as any[];
    expect({
      riderCanReadIt: asRider.some((x) => x.id === a.body.id),
      pushedOnTheChannelEverySocketJoins: t.events.slice(before).some((e) => e.channel === 'broadcast' && e.event.id === a.body.id),
    }).toEqual({ riderCanReadIt: false, pushedOnTheChannelEverySocketJoins: false });
  });
});

describe('danger zones: four-eyes', () => {
  it('the person who changed a draft cannot also be the one who publishes it', async () => {
    const draft = await t.call('POST', '/v1/admin/zones/versions', tok.admin, { notes: 'Monthly review (not started)' });   // the admin only opens a draft
    expect(draft.status).toBe(200);
    const live = (await t.db.query(`SELECT key, label, severity FROM risk_zones WHERE version_id = (SELECT id FROM zone_versions WHERE status = 'published') AND kind = 'crime' ORDER BY severity DESC LIMIT 1`)).rows[0];
    // The analyst rewrites the most dangerous zone as a 50 m, severity-1 dot somewhere else, then publishes that change alone.
    const edit = await t.call('PUT', `/v1/admin/zones/versions/${draft.body.id}/zones`, tok.analyst, { key: live.key, label: live.label, kind: 'crime', severity: 1, amberBufferM: 0,
      circle: { center: { lat: -25.0, lng: 27.0 }, radiusM: 50 } });
    expect(edit.status).toBe(200);
    const pub = await t.call('POST', `/v1/admin/zones/versions/${draft.body.id}/publish`, tok.analyst);
    const now = (await t.db.query(`SELECT severity FROM risk_zones WHERE key = $1 AND version_id = (SELECT id FROM zone_versions WHERE status = 'published')`, [live.key])).rows[0];
    expect({ publishStatus: pub.status, liveSeverityOfThatZone: now.severity }).toEqual({ publishStatus: 403, liveSeverityOfThatZone: live.severity });
  });
});

describe('step-up on driver earnings adjustments', () => {
  it('more than the R5,000 limit cannot be added without a step-up code by sending it in slices', async () => {
    const before = await owed(t.db, `driver_payable:${ids.thabo}`);
    const big = await t.call('POST', `/v1/admin/drivers/${ids.thabo}/adjustments`, tok.admin, { cents: 500001, reason: 'Bonus for the month' });
    expect(big.body.error.code).toBe('step_up_required');                                   // one call above the limit: correctly refused
    const slices: number[] = [];
    for (let i = 0; i < 4; i++) slices.push((await t.call('POST', `/v1/admin/drivers/${ids.thabo}/adjustments`, tok.admin, { cents: 500000, reason: `Bonus for the month, part ${i + 1}` })).status);
    expect({ sliceStatuses: slices, addedWithoutStepUpCents: (await owed(t.db, `driver_payable:${ids.thabo}`)) - before }).toEqual({ sliceStatuses: [200, 403, 403, 403], addedWithoutStepUpCents: 500000 });
  });
});
