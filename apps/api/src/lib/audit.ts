import type { Q } from '../db/pool.js';
import type { AuthUser } from '../context.js';

export async function audit(q: Q, actor: AuthUser | null | 'system', action: string, entity?: string, entityId?: string, data: Record<string, unknown> = {}, ip?: string) {
  const a = actor === 'system' || !actor ? null : actor;
  await q.query(
    'INSERT INTO audit_log (actor_id, actor_role, action, entity, entity_id, data, ip) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [a?.id ?? null, actor === 'system' ? 'system' : a?.roles.join(',') ?? null, action, entity ?? null, entityId ?? null, data, ip ?? null]);
}
