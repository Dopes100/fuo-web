import autocannon from 'autocannon';
// Usage: start the API with a high RATE_LIMIT_PER_MIN (e.g. 1000000) and OTP_DEV_ECHO=true, then:
//   npm i -D autocannon@8 && node scripts/load-test.mjs http://localhost:8080
const B = process.argv[2] ?? 'http://localhost:8080';
const j = async (m, p, body) => (await fetch(B + p, { method: m, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
const o = await j('POST', '/v1/auth/otp/request', { phone: '+27835550177' });
const tok = (await j('POST', '/v1/auth/otp/verify', { challengeId: o.challengeId, code: o.devCode })).accessToken;
const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
const run = (title, opts) => new Promise((res) => autocannon({ url: B, connections: 50, duration: 15, ...opts }, (e, r) => res({ title, rps: Math.round(r.requests.average), p50: r.latency.p50, p97_5: r.latency.p97_5, p99: r.latency.p99, errors: r.errors, non2xx: r.non2xx, total: r.requests.total })));
const out = [];
out.push(await run('GET /health (DB + Redis ping)', { requests: [{ method: 'GET', path: '/health' }] }));
out.push(await run('GET /v1/places/search (trigram search, signed in)', { requests: [{ method: 'GET', path: '/v1/places/search?q=rosbank', headers: H }] }));
out.push(await run('POST /v1/quotes (price a trip: zones, hotspots, rules, writes a quote)', { requests: [{ method: 'POST', path: '/v1/quotes', headers: H,
  body: JSON.stringify({ rideClass: 'saver', stops: [{ lat: -26.1075, lng: 28.0575, address: 'Sandton' }, { lat: -26.1458, lng: 28.0417, address: 'Rosebank' }] }) }] }));
out.push(await run('POST /v1/quotes/all (12 classes per request)', { connections: 20, requests: [{ method: 'POST', path: '/v1/quotes/all', headers: H,
  body: JSON.stringify({ stops: [{ lat: -26.1075, lng: 28.0575, address: 'Sandton' }, { lat: -26.1458, lng: 28.0417, address: 'Rosebank' }] }) }] }));
console.log(JSON.stringify(out, null, 1));
