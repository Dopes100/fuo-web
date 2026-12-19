/** A road-distance service that is down or slow must never stop people booking: FUO's own estimate answers instead. */
import { describe, it, expect } from 'vitest';
import { FallbackRouter, StraightLineRouter, createRouter, ROUTE_TIMEOUT_MS, Router } from '../src/providers/routing.js';
import { loadConfig } from '../src/config.js';

const sandton = { lat: -26.1076, lng: 28.0567 }, rosebank = { lat: -26.1458, lng: 28.0416 };
const answers: Router = {
  name: 'osrm',
  route: async () => ({ distanceM: 6100, durationS: 720, provider: 'osrm' }),
  alternatives: async () => [{ distanceM: 6100, durationS: 720, provider: 'osrm' }, { distanceM: 6900, durationS: 780, provider: 'osrm' }],
};
const fails: Router = { name: 'osrm', route: async () => { throw new Error('OSRM: NoRoute'); }, alternatives: async () => { throw new Error('HTTP 503'); } };
const silent: Router = { name: 'google', route: () => new Promise(() => {}), alternatives: () => new Promise(() => {}) };

describe('road distance with a backup', () => {
  it('uses the road service when it answers', async () => {
    const warned: string[] = [];
    const r = new FallbackRouter(answers, new StraightLineRouter(), 1000, (m) => warned.push(m));
    expect(r.name).toBe('osrm');
    expect(await r.route([sandton, rosebank])).toMatchObject({ distanceM: 6100, provider: 'osrm' });
    expect(await r.alternatives([sandton, rosebank])).toHaveLength(2);
    expect(warned).toEqual([]);
  });

  it('a service that fails: FUO estimates the distance, says so in the result and warns in the log', async () => {
    const warned: string[] = [];
    const r = new FallbackRouter(fails, new StraightLineRouter(), 1000, (m) => warned.push(m));
    const route = await r.route([sandton, rosebank]);
    expect(route.provider).toBe('straight');
    expect(route.distanceM).toBeGreaterThan(4000);
    expect(route.distanceM).toBeLessThan(8000);
    expect((await r.alternatives([sandton, rosebank])).every((x) => x.provider === 'straight')).toBe(true);
    expect(warned).toHaveLength(2);
    expect(warned[0]).toMatch(/osrm route failed \(OSRM: NoRoute\)/);
  });

  it('a service that does not answer in time: the estimate answers within the time limit', async () => {
    const warned: string[] = [];
    const r = new FallbackRouter(silent, new StraightLineRouter(), 60, (m) => warned.push(m));
    const t0 = Date.now();
    expect((await r.route([sandton, rosebank])).provider).toBe('straight');
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(warned[0]).toMatch(/no answer in 60 ms/);
  });

  it('OSRM and Google get the backup and a 5-second limit; the built-in estimate needs none', () => {
    expect(ROUTE_TIMEOUT_MS).toBe(5000);
    const osrm = createRouter(loadConfig({ ROUTING_PROVIDER: 'osrm' }));
    expect(osrm).toBeInstanceOf(FallbackRouter);
    expect(osrm.name).toBe('osrm');
    const google = createRouter(loadConfig({ ROUTING_PROVIDER: 'google', GOOGLE_MAPS_API_KEY: 'stand-in' }));
    expect(google).toBeInstanceOf(FallbackRouter);
    expect(google.name).toBe('google');
    expect(createRouter(loadConfig({ ROUTING_PROVIDER: 'straight' }))).toBeInstanceOf(StraightLineRouter);
  });
});
