/**
 * Vehicle library ("vehicle mix"): staff upload a photo for each make, model and colour.
 * A driver's registered car (make_model + colour) is matched against it, so the rider sees
 * a photo of the car that is coming, with the driver's own plate shown next to it.
 *
 * Matching rule (rider safety): make, model AND colour must all match. If any of them doesn't,
 * no photo is shown. A wrong-colour photo could make a rider get into the wrong car.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Ctx, AuthUser } from '../../context.js';
import { one, many } from '../../db/pool.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { audit } from '../../lib/audit.js';
import { requireUpload } from '../uploads/service.js';
import { LocalStorage } from '../../providers/storage.js';

export const COLOURS = ['white', 'black', 'silver', 'grey', 'red', 'blue', 'green', 'yellow', 'orange', 'brown', 'beige', 'gold', 'maroon'] as const;
export type Colour = typeof COLOURS[number];

const SYN: Record<string, Colour> = { gray: 'grey', charcoal: 'grey', graphite: 'grey', gunmetal: 'grey', titanium: 'grey', platinum: 'silver',
  burgundy: 'maroon', wine: 'maroon', navy: 'blue', cream: 'beige', champagne: 'beige', bronze: 'brown' };

/** "Platinum Grey" → grey, "Gray" → grey, "pearl white" → white. Null if no colour word is found. */
export function canonColour(s: string | null | undefined): Colour | null {
  const words = String(s ?? '').toLowerCase().split(/[^a-z]+/).filter(Boolean);
  // The last colour word wins: "Platinum Grey" is grey, not silver.
  for (let i = words.length - 1; i >= 0; i--) {
    const w = words[i];
    if ((COLOURS as readonly string[]).includes(w)) return w as Colour;
  }
  for (let i = words.length - 1; i >= 0; i--) if (SYN[words[i]]) return SYN[words[i]];
  return null;
}

/** Makes that drivers write in different ways. */
const MAKE_ALIASES: string[][] = [['vw', 'volkswagen'], ['mercedes', 'mercedesbenz', 'merc', 'benz', 'mb'], ['bmw'], ['toyota'], ['landrover', 'rangerover'], ['chevrolet', 'chev', 'chevy']];
const norm = (s: string) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const makeNames = (make: string) => MAKE_ALIASES.find((g) => g.includes(norm(make))) ?? [norm(make)];

/** Every spelling of make + model (and its aliases) that counts as this library entry. */
export function spellings(e: { make: string; model: string; aliases?: string[] }) {
  const models = [e.model, ...(e.aliases ?? [])].map(norm).filter(Boolean);
  const out = new Set<string>();
  for (const m of models) { out.add(m); for (const mk of makeNames(e.make)) out.add(mk + m); }
  return out;
}

type Entry = { id: string; make: string; model: string; colour: Colour; aliases: string[]; ride_class: string | null; image_key: string; painted_from: string | null; updated_at: Date };

export function matches(e: Entry, makeModel: string, colour: string) {
  const c = canonColour(colour);
  return !!c && c === e.colour && spellings(e).has(norm(makeModel));
}

export const photoUrl = (ctx: Ctx, e: Pick<Entry, 'id' | 'updated_at'>) =>
  `${ctx.cfg.PUBLIC_URL.replace(/\/+$/, '')}/v1/vehicle-library/${e.id}/photo?v=${new Date(e.updated_at).getTime().toString(36)}`;

// The library is small and read on every trip screen, so it is kept in memory for 30 s (per API instance).
const caches = new WeakMap<Ctx, { at: number; rows: Entry[] }>();
async function active(ctx: Ctx) {
  const c = caches.get(ctx);
  if (c && Date.now() - c.at < 30_000) return c.rows;
  const rows = await many(ctx.db, 'SELECT id, make, model, colour, aliases, ride_class, image_key, painted_from, updated_at FROM vehicle_models WHERE active ORDER BY updated_at DESC') as Entry[];
  caches.set(ctx, { at: Date.now(), rows });
  return rows;
}

/** The library photo for a driver's car, or null when there is no exact make + model + colour match. */
export async function photoFor(ctx: Ctx, makeModel: string | null | undefined, colour: string | null | undefined) {
  if (!makeModel || !colour) return null;
  const e = (await active(ctx)).find((x) => matches(x, makeModel, colour));
  return e ? { id: e.id, url: photoUrl(ctx, e), make: e.make, model: e.model, colour: e.colour, painted: !!e.painted_from } : null;
}

/** Example photo per ride class, for the booking screen (newest entry marked for that class). */
export async function classPhotos(ctx: Ctx) {
  const out: Record<string, { url: string; make: string; model: string; colour: Colour; painted: boolean }> = {};
  for (const e of await active(ctx)) if (e.ride_class && !out[e.ride_class]) out[e.ride_class] = { url: photoUrl(ctx, e), make: e.make, model: e.model, colour: e.colour, painted: !!e.painted_from };
  return out;
}

const view = (ctx: Ctx, e: any) => ({ id: e.id, make: e.make, model: e.model, colour: e.colour, aliases: e.aliases, rideClass: e.ride_class,
  active: e.active, photoUrl: photoUrl(ctx, e), paintedFrom: e.painted_from ?? null, painted: !!e.painted_from, demoPhoto: String(e.image_key).startsWith('seed:'), createdAt: e.created_at, updatedAt: e.updated_at });

/** What drivers can pick from: makes, models and colours that have photos. */
export async function options(ctx: Ctx) {
  const rows = await active(ctx);
  const models = new Map<string, { make: string; model: string; colours: Colour[] }>();
  for (const e of rows) {
    const k = `${e.make}|${e.model}`;
    if (!models.has(k)) models.set(k, { make: e.make, model: e.model, colours: [] });
    models.get(k)!.colours.push(e.colour);
  }
  return { colours: COLOURS, models: [...models.values()].sort((a, b) => `${a.make} ${a.model}`.localeCompare(`${b.make} ${b.model}`)) };
}

// ---------------- Staff ----------------

export async function list(ctx: Ctx) {
  const rows = await many(ctx.db, 'SELECT * FROM vehicle_models ORDER BY active DESC, lower(make), lower(model), colour');
  const vehicles = await many(ctx.db, 'SELECT make_model, colour FROM vehicles WHERE active');
  return rows.map((e: any) => ({ ...view(ctx, e), vehiclesMatched: e.active ? vehicles.filter((v: any) => matches(e, v.make_model, v.colour)).length : 0 }));
}

/** Registered cars with no photo yet, grouped, most common first: the list of photos to upload next. */
export async function missing(ctx: Ctx) {
  const rows = await active(ctx);
  const vehicles = await many(ctx.db, 'SELECT make_model, colour, ride_class FROM vehicles WHERE active');
  const groups = new Map<string, { makeModel: string; colour: string; canonColour: Colour | null; rideClasses: string[]; count: number }>();
  for (const v of vehicles) {
    if (rows.some((e) => matches(e, v.make_model, v.colour))) continue;
    const c = canonColour(v.colour);
    const k = `${norm(v.make_model)}|${c ?? norm(v.colour)}`;
    const g = groups.get(k) ?? { makeModel: v.make_model, colour: v.colour, canonColour: c, rideClasses: [] as string[], count: 0 };
    g.count++;
    if (!g.rideClasses.includes(v.ride_class)) g.rideClasses.push(v.ride_class);
    groups.set(k, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.makeModel.localeCompare(b.makeModel));
}

type Upsert = { make: string; model: string; colour: string; aliases?: string[]; rideClass?: string | null; imageKey: string; paintedFrom?: string | null };

/**
 * Add a photo. If the same make, model and colour is already in the library, its photo is replaced.
 * paintedFrom: this photo was painted by the console from a white blueprint photo of the same make and
 * model. A painted photo never replaces a real one (the result says skipped); a real photo replaces a painted one.
 */
export async function add(ctx: Ctx, user: AuthUser, r: Upsert) {
  const colour = canonColour(r.colour);
  if (!colour) throw badRequest('colour', `Pick one of: ${COLOURS.join(', ')}`);
  await requireUpload(ctx, r.imageKey, user.id, ['vehicle_photo']);
  if (r.rideClass && !(await one(ctx.db, 'SELECT 1 FROM ride_classes WHERE key = $1', [r.rideClass]))) throw badRequest('ride_class', 'Unknown ride class');
  const aliases = [...new Set((r.aliases ?? []).map((a) => a.trim()).filter(Boolean))].slice(0, 10);
  let paintedFrom: string | null = null;
  if (r.paintedFrom) {
    const bp = await one(ctx.db, 'SELECT id, make, model, colour FROM vehicle_models WHERE id = $1 AND active', [r.paintedFrom]);
    if (!bp) throw badRequest('painted_from', 'The blueprint photo was not found or is turned off');
    if (bp.colour !== 'white') throw badRequest('painted_from', 'Only a photo of a white car can be used as a blueprint');
    if (colour === 'white') throw badRequest('painted_from', 'The white photo is the blueprint itself');
    if (norm(bp.make) !== norm(r.make) || norm(bp.model) !== norm(r.model)) throw badRequest('painted_from', 'A painted photo must be the same make and model as its blueprint');
    paintedFrom = bp.id;
  }
  const old = await one(ctx.db, 'SELECT id, painted_from FROM vehicle_models WHERE active AND lower(make) = lower($1) AND lower(model) = lower($2) AND colour = $3', [r.make.trim(), r.model.trim(), colour]);
  if (old && paintedFrom && !old.painted_from) {
    const row = await one(ctx.db, 'SELECT * FROM vehicle_models WHERE id = $1', [old.id]);
    return { ...view(ctx, row), replaced: false, skipped: 'real_photo' as const };
  }
  const row = old
    ? await one(ctx.db, `UPDATE vehicle_models SET image_key = $2, aliases = CASE WHEN cardinality($3::text[]) > 0 THEN $3 ELSE aliases END, ride_class = COALESCE($4, ride_class), painted_from = $5, updated_at = now() WHERE id = $1 RETURNING *`,
        [old.id, r.imageKey, aliases, r.rideClass ?? null, paintedFrom])
    : await one(ctx.db, `INSERT INTO vehicle_models (make, model, colour, aliases, ride_class, image_key, created_by, painted_from) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [r.make.trim(), r.model.trim(), colour, aliases, r.rideClass ?? null, r.imageKey, user.id, paintedFrom]);
  await audit(ctx.db, user, old ? 'vehicle_library.photo_replaced' : 'vehicle_library.added', 'vehicle_model', row.id, { make: row.make, model: row.model, colour, ...(paintedFrom ? { paintedFrom } : {}) });
  caches.delete(ctx);
  return { ...view(ctx, row), replaced: !!old };
}

export async function update(ctx: Ctx, user: AuthUser, id: string, r: { active?: boolean; rideClass?: string | null; aliases?: string[] }) {
  const e = await one(ctx.db, 'SELECT * FROM vehicle_models WHERE id = $1', [id]);
  if (!e) throw notFound('Vehicle photo');
  if (r.rideClass && !(await one(ctx.db, 'SELECT 1 FROM ride_classes WHERE key = $1', [r.rideClass]))) throw badRequest('ride_class', 'Unknown ride class');
  if (r.active === true && !e.active && await one(ctx.db, 'SELECT 1 FROM vehicle_models WHERE active AND lower(make) = lower($1) AND lower(model) = lower($2) AND colour = $3', [e.make, e.model, e.colour]))
    throw badRequest('duplicate', 'There is already an active photo for this make, model and colour');
  const row = await one(ctx.db, `UPDATE vehicle_models SET active = COALESCE($2, active), ride_class = CASE WHEN $3::boolean THEN $4 ELSE ride_class END,
      aliases = COALESCE($5, aliases), updated_at = now() WHERE id = $1 RETURNING *`,
    [id, r.active ?? null, r.rideClass !== undefined, r.rideClass ?? null, r.aliases ? [...new Set(r.aliases.map((a) => a.trim()).filter(Boolean))].slice(0, 10) : null]);
  await audit(ctx.db, user, 'vehicle_library.updated', 'vehicle_model', id, r);
  caches.delete(ctx);
  return view(ctx, row);
}

// ---------------- The photo itself ----------------

const SEED_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../db/seed/vehicle-library');

/** Bytes and content type of a library photo (active or not, so an open trip screen doesn't break mid-trip). */
export async function photo(ctx: Ctx, id: string): Promise<{ type: string; body: Buffer } | { redirect: string }> {
  const e = await one(ctx.db, 'SELECT v.image_key, u.content_type FROM vehicle_models v LEFT JOIN uploads u ON u.key = v.image_key WHERE v.id = $1', [id]);
  if (!e) throw notFound('Photo');
  if (String(e.image_key).startsWith('seed:')) {
    const f = path.basename(String(e.image_key).slice(5));
    return { type: f.endsWith('.webp') ? 'image/webp' : f.endsWith('.png') ? 'image/png' : 'image/jpeg', body: await readFile(path.join(SEED_DIR, f)) };
  }
  // Local storage (development): send the bytes. S3: redirect to a short-lived signed link.
  if (ctx.storage instanceof LocalStorage) return { type: e.content_type ?? 'image/jpeg', body: await ctx.storage.get(e.image_key) };
  return { redirect: (await ctx.storage.signDownload(e.image_key, 3600)).url };
}
