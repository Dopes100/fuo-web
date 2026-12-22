/**
 * Uploads: the app asks for a signed link, uploads the file straight to storage, then uses the key
 * (driver document, selfie, ID photo, recording, photo). The API checks the file exists, is the right
 * size and belongs to that person before any feature accepts the key.
 */
import { randomUUID } from 'node:crypto';
import type { Ctx, AuthUser } from '../../context.js';
import { one, Q } from '../../db/pool.js';
import { badRequest, forbidden, notFound } from '../../lib/errors.js';

export type Purpose = 'driver_document' | 'id_document' | 'selfie' | 'recording' | 'lost_item_photo' | 'ticket_attachment' | 'dmc_photo' | 'parcel_photo' | 'company_document' | 'vehicle_photo' | 'profile_photo';

const IMG = ['image/jpeg', 'image/png', 'image/webp', 'image/heic'];
const MB = 1024 * 1024;
export const RULES: Record<Purpose, { types: string[]; maxBytes: number }> = {
  driver_document: { types: [...IMG, 'application/pdf'], maxBytes: 10 * MB },
  id_document: { types: [...IMG, 'application/pdf'], maxBytes: 10 * MB },
  selfie: { types: IMG, maxBytes: 5 * MB },
  recording: { types: ['audio/mp4', 'audio/aac', 'audio/mpeg', 'audio/webm', 'audio/m4a', 'video/mp4'], maxBytes: 200 * MB },
  lost_item_photo: { types: IMG, maxBytes: 8 * MB },
  ticket_attachment: { types: [...IMG, 'application/pdf'], maxBytes: 10 * MB },
  dmc_photo: { types: IMG, maxBytes: 8 * MB },
  parcel_photo: { types: IMG, maxBytes: 8 * MB },
  company_document: { types: [...IMG, 'application/pdf'], maxBytes: 10 * MB },   // security company PSIRA licence
  vehicle_photo: { types: ['image/jpeg', 'image/png', 'image/webp'], maxBytes: 8 * MB },   // staff only: vehicle library
  profile_photo: { types: ['image/jpeg', 'image/png', 'image/webp'], maxBytes: 5 * MB },   // the face riders see when a driver accepts
};
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'application/pdf': 'pdf',
  'audio/mp4': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'aac', 'audio/mpeg': 'mp3', 'audio/webm': 'webm', 'video/mp4': 'mp4' };

export async function createUpload(ctx: Ctx, user: AuthUser, r: { purpose: Purpose; contentType: string; sizeBytes: number }) {
  const rule = RULES[r.purpose];
  if (!rule.types.includes(r.contentType)) throw badRequest('file_type', `This file type is not accepted here. Use: ${rule.types.join(', ')}`);
  if (r.sizeBytes > rule.maxBytes) throw badRequest('file_too_large', `The file is too large. The limit is ${Math.round(rule.maxBytes / MB)} MB.`);
  if (r.purpose === 'driver_document' && !user.roles.includes('driver')) throw forbidden();
  if (r.purpose === 'vehicle_photo' && !user.roles.includes('admin')) throw forbidden();
  const key = `${r.purpose}/${user.id}/${randomUUID()}.${EXT[r.contentType]}`;
  await ctx.db.query('INSERT INTO uploads (key, owner_id, purpose, content_type, max_bytes) VALUES ($1,$2,$3,$4,$5)', [key, user.id, r.purpose, r.contentType, rule.maxBytes]);
  return { key, upload: await ctx.storage.signUpload(key, r.contentType, rule.maxBytes) };
}

/** Mark an upload as received after checking it is really in storage and not too big. */
export async function confirm(ctx: Ctx, key: string) {
  const u = await one(ctx.db, 'SELECT * FROM uploads WHERE key = $1', [key]);
  if (!u) throw notFound('Upload');
  if (u.status === 'uploaded') return u;
  if (u.status === 'deleted') throw badRequest('upload_deleted', 'This file was deleted');
  const size = await ctx.storage.head(key);
  if (size === null) throw badRequest('upload_missing', 'The file has not been uploaded yet');
  if (size > Number(u.max_bytes)) {
    await ctx.storage.remove(key);
    await ctx.db.query(`UPDATE uploads SET status = 'deleted' WHERE key = $1`, [key]);
    throw badRequest('file_too_large', 'The file is too large');
  }
  return one(ctx.db, `UPDATE uploads SET status = 'uploaded', size_bytes = $2, uploaded_at = now() WHERE key = $1 RETURNING *`, [key, size]);
}

/** Every feature that takes a file key calls this: right owner, right kind of file, really uploaded. */
export async function requireUpload(ctx: Ctx, key: string, ownerId: string, purposes: Purpose[], _q?: Q) {
  const u = await one(ctx.db, 'SELECT * FROM uploads WHERE key = $1', [key]);
  if (!u || u.owner_id !== ownerId) throw badRequest('upload_unknown', 'Upload the file first, then send its key');
  if (!purposes.includes(u.purpose)) throw badRequest('upload_purpose', 'This file was uploaded for something else');
  return confirm(ctx, key);
}

/** Deletes the bytes from storage (after the database says the file is deleted). A failure is logged, not thrown. */
export async function removeStored(ctx: Ctx, keys: (string | null | undefined)[]) {
  for (const k of keys) if (k) await ctx.storage.remove(k).catch((e) => ctx.log.error({ err: (e as Error).message, key: k }, 'could not delete a stored file'));
}

/** Signed download link, for the owner or staff who may see it. */
export async function downloadLink(ctx: Ctx, user: AuthUser, key: string) {
  const u = await one(ctx.db, 'SELECT * FROM uploads WHERE key = $1', [key]);
  if (!u || u.status !== 'uploaded') throw notFound('File');
  const staff = user.roles.some((r) => ['admin', 'security', 'support'].includes(r));
  if (u.owner_id !== user.id && !staff) throw forbidden();
  return ctx.storage.signDownload(key);
}
