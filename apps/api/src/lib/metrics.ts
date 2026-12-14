/** Prometheus text-format metrics: business gauges read from the database plus process stats. */
import type { Ctx } from '../context.js';
import { many } from '../db/pool.js';

const started = Date.now();

export async function metricsText(ctx: Ctx) {
  const out: string[] = [];
  const gauge = (name: string, help: string, rows: { labels?: Record<string, string>; v: number }[]) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const r of rows) {
      const l = r.labels ? `{${Object.entries(r.labels).map(([k, v]) => `${k}="${String(v).replace(/["\\\n]/g, '_')}"`).join(',')}}` : '';
      out.push(`${name}${l} ${r.v}`);
    }
  };
  const trips = await many(ctx.db, `SELECT status, count(*)::int AS n FROM trips WHERE requested_at > now() - interval '24 hours' GROUP BY status`);
  gauge('fuo_trips_24h', 'Trips created in the last 24 hours, by status', trips.map((r) => ({ labels: { status: r.status }, v: r.n })));
  const online = await many(ctx.db, `SELECT count(*)::int AS n FROM driver_presence WHERE online AND updated_at > now() - interval '2 minutes'`).catch(() => [{ n: 0 }]);
  gauge('fuo_drivers_online', 'Drivers online now', [{ v: online[0].n }]);
  const inc = await many(ctx.db, `SELECT status, count(*)::int AS n FROM incidents WHERE status IN ('open','acknowledged','dispatched') GROUP BY status`);
  gauge('fuo_incidents_open', 'Safety incidents not yet resolved', inc.map((r) => ({ labels: { status: r.status }, v: r.n })));
  const q = await many(ctx.db, `SELECT channel, status, count(*)::int AS n FROM notifications WHERE created_at > now() - interval '24 hours' GROUP BY channel, status`);
  gauge('fuo_notifications_24h', 'Notifications in the last 24 hours, by channel and status', q.map((r) => ({ labels: { channel: r.channel, status: r.status }, v: r.n })));
  const tickets = await many(ctx.db, `SELECT count(*)::int AS n FROM support_tickets WHERE status IN ('open','waiting_on_user')`);
  gauge('fuo_support_tickets_open', 'Open help-desk conversations', [{ v: tickets[0].n }]);
  const pay = await many(ctx.db, `SELECT status, count(*)::int AS n FROM payment_intents WHERE created_at > now() - interval '24 hours' GROUP BY status`);
  gauge('fuo_payments_24h', 'Card payments in the last 24 hours, by status', pay.map((r) => ({ labels: { status: r.status }, v: r.n })));
  const m = process.memoryUsage();
  gauge('process_resident_memory_bytes', 'Resident memory', [{ v: m.rss }]);
  gauge('process_uptime_seconds', 'Seconds since this API instance started', [{ v: Math.round((Date.now() - started) / 1000) }]);
  gauge('fuo_db_pool_waiting', 'Database queries waiting for a connection', [{ v: (ctx.db as any).waitingCount ?? 0 }]);
  return out.join('\n') + '\n';
}
