/**
 * Sharing a trip with the other person: the parcel's receiver (or sender), or the person a ride is booked for.
 * When a driver accepts, they automatically get the driver's name, car, number plate and a live tracking link (calls to the
 * driver go through FUO from that page, so the driver's number stays private),
 * by SMS, WhatsApp or both (the booker chooses the channel, not whether to share: it stops parcels going missing).
 * WhatsApp needs a WhatsApp Business number (WHATSAPP_PROVIDER=meta); without one the message goes by SMS instead.
 */
import { randomBytes } from 'node:crypto';
import type { Ctx } from '../../context.js';
import { one } from '../../db/pool.js';
import { badRequest, notFound, tooMany } from '../../lib/errors.js';
import { smsTo } from '../../lib/notify.js';
import { LOGO_OLIVE, logoSvg } from '../../lib/brand.js';

export const newTrackToken = () => randomBytes(12).toString('base64url');
export const trackUrl = (ctx: Ctx, token: string) => `${ctx.cfg.PUBLIC_URL.replace(/\/$/, '')}/t/${token}`;

export interface ParcelContact { role: 'sending' | 'receiving'; name: string; phone: string; share: ('sms' | 'whatsapp')[] }

/** Called once, when a driver accepts. Queues the messages in the notifications outbox. */
export async function shareTrip(ctx: Ctx, tripId: string) {
  const t = await one(ctx.db, `SELECT t.id, t.ref, t.parcel, t.booked_for, t.track_token, t.pickup_address, t.dropoff_address,
      ru.full_name AS rider_name, du.full_name AS driver_name, du.phone AS driver_phone, v.make_model, v.colour, v.plate, p.pin, t.delivery_code
    FROM trips t JOIN users ru ON ru.id = t.rider_id LEFT JOIN users du ON du.id = t.driver_id LEFT JOIN vehicles v ON v.id = t.vehicle_id
    LEFT JOIN pins p ON p.trip_id = t.id WHERE t.id = $1`, [tripId]);
  if (!t || !t.track_token || (!t.parcel && !t.booked_for)) return { sent: 0 };
  const rider = (t.rider_name || 'A FUO customer').split(' ')[0];
  const driver = `${(t.driver_name || 'Your driver').split(' ')[0]}, ${[t.colour, t.make_model].filter(Boolean).join(' ')}${t.plate ? `, plate ${t.plate}` : ''}`;
  const link = trackUrl(ctx, t.track_token);
  const callDriver = t.driver_phone ? ' To call the driver, use the tracking link.' : '';
  let to: string, name: string, channels: ('sms' | 'whatsapp')[], text: string, template: string;
  if (t.parcel) {
    const pc = t.parcel as ParcelContact;
    to = pc.phone; name = pc.name; channels = pc.share?.length ? pc.share : ['sms', 'whatsapp']; template = 'parcel_track';
    text = pc.role === 'sending'
      ? `FUO: ${rider} is sending you a parcel (${t.ref}). Driver: ${driver}.${callDriver} Your drop-off code is ${t.delivery_code}: give it to the driver only once you have checked the parcel. Never share it before. Track it live: ${link}`
      : `FUO: ${rider} booked a FUO driver to collect a parcel from you at ${t.pickup_address} (${t.ref}). Driver: ${driver}.${callDriver} Only hand it to this car. The driver will ask you for the pickup PIN ${t.pin ?? '-'} and take a photo of the parcel; check the photo on the tracking page. Track it live: ${link}`;
  } else {
    const b = t.booked_for as { name: string; phone: string };
    to = b.phone; name = b.name; channels = ['sms']; template = 'ride_for_you';
    text = `FUO: ${rider} booked a ride for you to ${t.dropoff_address}. Driver: ${driver}.${callDriver} Your PIN is ${t.pin ?? '-'}: give it to the driver to start. Track it live: ${link}`;
  }
  let sent = 0;
  const wa = channels.includes('whatsapp') && !!ctx.whatsapp;
  // SMS when asked for, and always when WhatsApp was asked for but is not set up, so the message is never lost.
  if (channels.includes('sms') || !wa) { await smsTo(ctx.db, to, template, text, 3); sent++; }
  if (wa) {
    await ctx.db.query(`INSERT INTO notifications (channel, recipient, template, body, priority) VALUES ('whatsapp',$1,$2,$3,3)`,
      [to, template, JSON.stringify({ template: 'fuo_trip_track', params: [rider, driver, link] })]);
    sent++;
  }
  await ctx.db.query(`INSERT INTO trip_events (trip_id, type, data) VALUES ($1,'shared',$2)`,
    [t.id, { to: name, channels: [...(channels.includes('sms') || !wa ? ['sms'] : []), ...(wa ? ['whatsapp'] : [])] }]);
  return { sent };
}

/** Public tracking page data: no sign-in, only for people who have the link, only while the trip is live (and 2 hours after). */
export async function track(ctx: Ctx, token: string) {
  const t = await one(ctx.db, `SELECT t.id, t.ref, t.status, t.handover_checked, t.watch, t.due_at, t.ride_class, t.parcel IS NOT NULL AS is_parcel, t.parcel->>'role' AS role, t.pickup_address, t.dropoff_address,
      t.completed_at, t.cancelled_at, du.full_name AS driver_name, du.phone AS driver_phone, v.make_model, v.colour, v.plate,
      ST_Y(dp.location::geometry) AS lat, ST_X(dp.location::geometry) AS lng, dp.updated_at AS at
    FROM trips t LEFT JOIN users du ON du.id = t.driver_id LEFT JOIN vehicles v ON v.id = t.vehicle_id
    LEFT JOIN driver_presence dp ON dp.driver_id = t.driver_id WHERE t.track_token = $1`, [token]);
  const ended = t?.completed_at ?? t?.cancelled_at;
  if (!t || (ended && ctx.now().getTime() - new Date(ended).getTime() > 2 * 3600_000)) throw notFound('Tracking link');
  const live = ['accepted', 'arrived', 'in_progress'].includes(t.status);
  return {
    ref: t.ref, status: t.status, kind: t.is_parcel ? 'parcel' : 'ride', role: t.role ?? null,
    from: t.pickup_address, to: t.dropoff_address,
    // No phone number: anyone with the link (the booker too) could read it. "Call the driver" is a masked call (trackCall).
    driver: t.driver_name ? { name: t.driver_name.split(' ')[0], vehicle: t.make_model, colour: t.colour, plate: t.plate, canCall: live } : null,
    driverLocation: live && t.lat != null ? { lat: t.lat, lng: t.lng, at: t.at } : null,
    ...(t.is_parcel ? await (async () => {
      const ph = await one(ctx.db, `SELECT upload_key, created_at FROM trip_photos WHERE trip_id = $1 AND stage = 'before' ORDER BY created_at LIMIT 1`, [t.id]);
      return {
        // The receiver sees it so they recognise the parcel at the door; the sender confirms it is theirs.
        parcelPhoto: ph ? await ctx.storage.signDownload(ph.upload_key) : null,
        handover: t.handover_checked ? { ok: t.handover_checked.ok } : null,
        canConfirm: t.role === 'receiving' && !!ph && !t.handover_checked,
        late: t.status === 'in_progress' && !!t.due_at && new Date(t.due_at).getTime() < ctx.now().getTime(),
        security: t.watch?.recoverAt ? 'recovery' : t.watch?.alertAt ? 'control_room' : null,
      };
    })() : {}),
  };
}

/** "Call the driver" on the tracking page: FUO rings the phone the link was sent to and connects it to the driver. */
export async function trackCall(ctx: Ctx, token: string) {
  const t = await one(ctx.db, `SELECT t.id, t.status, coalesce(t.parcel->>'phone', t.booked_for->>'phone') AS contact_phone, du.phone AS driver_phone
    FROM trips t LEFT JOIN users du ON du.id = t.driver_id WHERE t.track_token = $1`, [token]);
  if (!t) throw notFound('Tracking link');
  if (!['accepted', 'arrived', 'in_progress'].includes(t.status) || !t.driver_phone || !t.contact_phone) throw badRequest('call_closed', 'Calls are open while the driver is on the way');
  const key = `track:calls:${t.id}`;
  const n = await ctx.redis.incr(key);
  if (n === 1) await ctx.redis.expire(key, 86400);
  if (n > 10) throw tooMany('Too many calls on this trip. Contact FUO Support.');
  const r = await ctx.calls.connect(t.contact_phone, t.driver_phone, 'Connecting you to your FUO driver.');
  await ctx.db.query(`INSERT INTO trip_events (trip_id, type, data) VALUES ($1,'track_call',$2)`, [t.id, { provider: ctx.calls.name, ref: r.ref ?? null, status: r.status }]);
  return { status: r.status, message: r.status === 'simulated' ? 'Test mode: no real call was placed.' : 'Your phone will ring from a FUO number.' };
}

/** A small page for the tracking link (works in any phone browser, refreshes every 10 seconds). */
export const trackPage = (token: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>FUO · Track</title><style>body{margin:0;font:15px/1.5 system-ui,-apple-system,sans-serif;background:#161410;color:#ebeae6}main{max-width:460px;margin:0 auto;padding:24px 18px}
h1{font-weight:500;font-size:22px;margin:4px 0 2px}.mut{color:#a7a18b;font-size:13px}.card{background:#211e18;border-radius:16px;padding:14px 16px;margin-top:12px}
.st{display:inline-block;padding:3px 10px;border-radius:99px;background:#b5ad8b;color:#1d1b15;font-size:12px}a.btn{display:block;text-align:center;margin-top:12px;padding:12px;border-radius:99px;background:#78725a;color:#fff;text-decoration:none}
b{font-weight:500}</style></head><body><main><div style="margin:2px 0 14px">${logoSvg(LOGO_OLIVE, 18)}</div><h1 id="h">Loading…</h1><div id="b"></div></main>
<script>const S={requested:'Finding a driver',offered:'Finding a driver',accepted:'Driver on the way to pick up',arrived:'Driver at the pickup',in_progress:'On the way',completed:'Delivered',cancelled:'Cancelled',scheduled:'Scheduled',no_driver:'No driver found'};
const e=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function go(){try{const r=await fetch('/v1/track/${token}');if(!r.ok){document.getElementById('h').textContent='This link has ended';document.getElementById('b').innerHTML='';return}const t=await r.json();
const done=t.kind==='parcel'&&t.status==='completed';document.getElementById('h').textContent=(t.kind==='parcel'?'Parcel ':'Ride ')+t.ref;
document.getElementById('b').innerHTML='<span class="st">'+e(done?'Delivered':S[t.status]||t.status)+'</span><div class="card"><div class="mut">From</div><b>'+e(t.from)+'</b><div class="mut" style="margin-top:6px">To</div><b>'+e(t.to)+'</b></div>'+
(t.driver?'<div class="card"><div class="mut">Driver</div><b>'+e(t.driver.name)+'</b> · '+e([t.driver.colour,t.driver.vehicle].filter(Boolean).join(' '))+'<div style="font-size:20px;letter-spacing:.08em;margin-top:6px">'+e(t.driver.plate||'')+'</div>'+(t.driver.canCall?'<a class="btn" href="#" onclick="cl();return false">Call the driver</a>':'')+'</div>':'')+
(t.parcelPhoto?'<div class="card"><div class="mut">Parcel photo from the pickup</div><img src="'+e(t.parcelPhoto)+'" alt="Parcel" style="width:100%;border-radius:12px;margin-top:8px">'+(t.canConfirm?'<a class="btn" href="#" onclick="ck(true);return false">Yes, that is the parcel I handed over</a><a class="btn" style="background:#b4412e" href="#" onclick="ck(false);return false">That is not my parcel</a>':t.handover?'<div class="mut" style="margin-top:6px">'+(t.handover.ok?'Sender confirmed this is the parcel':'Sender says this is NOT their parcel. FUO is checking.')+'</div>':'')+'</div>':'')+
(t.security?'<div class="card" style="border:1px solid #b4412e"><b>FUO security is following this parcel</b><div class="mut">'+(t.security==='recovery'?'A response unit has been sent to the driver.':'The control room is tracking the car and calling the driver.')+'</div></div>':t.late?'<div class="card"><b>Running late</b><div class="mut">FUO has asked the driver to check in.</div></div>':'')+
(t.kind==='parcel'&&t.role==='sending'&&t.status!=='completed'?'<div class="card"><b>Your drop-off code</b><div class="mut">It is in your SMS or WhatsApp. Check the parcel first, then give the code to the driver. The driver cannot finish without it.</div></div>':'')+
(t.driverLocation?'<a class="btn" href="https://maps.google.com/?q='+t.driverLocation.lat+','+t.driverLocation.lng+'">See the car on the map</a>':'')}catch(x){}}
async function cl(){try{const r=await fetch('/v1/track/${token}/call',{method:'POST'});const j=await r.json();alert(j.message||(j.error&&j.error.message)||'Could not place the call')}catch(x){}}
async function ck(ok){await fetch('/v1/track/${token}/parcel-check',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ok})});go()}
go();setInterval(go,10000)</script></body></html>`;
