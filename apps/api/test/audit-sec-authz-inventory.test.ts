/**
 * Audit helper (sec-authz): dumps the route registry (method, url, auth, roles) so every route can be checked.
 * It asserts nothing about behaviour; it only proves the inventory used in the report.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { writeFileSync } from 'node:fs';
import { setup, T } from './helpers.js';
import { registry } from '../src/http/route.js';

let t: T;
beforeAll(async () => { t = await setup(); });
afterAll(async () => { await t.close(); });

describe('audit sec-authz: route inventory', () => {
  it('dumps the registry', () => {
    const rows = registry.map((r) => ({ method: r.method, url: r.url, auth: r.auth, roles: r.roles ?? null, tags: r.tags, summary: r.summary }));
    if (process.env.AUDIT_OUT) writeFileSync(process.env.AUDIT_OUT, JSON.stringify(rows, null, 1));
    expect(rows.length).toBeGreaterThan(200);
  });
});
