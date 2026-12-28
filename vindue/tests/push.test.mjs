// Push-påmindelse: kryptering (RFC 8291) og VAPID (RFC 8292) i serverfunktionen + appens plan.
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto as C } from 'node:crypto';
import * as F from '../supabase/functions/push/index.ts';
import * as PU from '../js/push.js';
import * as D from '../js/domain.js';

const enc = new TextEncoder(); const cat = (...xs) => { const o = new Uint8Array(xs.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of xs) { o.set(x, i); i += x.length; } return o; };
const hmac = async (k, d) => new Uint8Array(await C.subtle.sign('HMAC', await C.subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), d));

test('push: beskeden kan dekrypteres af modtageren (aes128gcm), VAPID-signaturen holder', async () => {
  // "telefonen": nøglepar + auth-hemmelighed
  const ua = await C.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']); const uaPub = new Uint8Array(await C.subtle.exportKey('raw', ua.publicKey));
  const auth = C.getRandomValues(new Uint8Array(16)); const keys = { p256dh: F.b64u.enc(uaPub), auth: F.b64u.enc(auth) };
  const msg = JSON.stringify({ title: 'SMS før besøg', body: '7 kunder mangler SMS til i morgen – æøå' });
  const body = await F.encryptPayload(msg, keys);
  // modtagerens dekryptering (RFC 8291)
  const salt = body.slice(0, 16); const idlen = body[20]; const asPub = body.slice(21, 21 + idlen); const ct = body.slice(21 + idlen);
  assert.equal(new DataView(body.buffer, body.byteOffset).getUint32(16), 4096);
  const asKey = await C.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await C.subtle.deriveBits({ name: 'ECDH', public: asKey }, ua.privateKey, 256));
  const ikm = (await hmac(await hmac(auth, shared), cat(enc.encode('WebPush: info\0'), uaPub, asPub, new Uint8Array([1])))).slice(0, 32);
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const pt = new Uint8Array(await C.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, await C.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), ct));
  assert.equal(pt.at(-1), 2, 'sidste-post-markør'); assert.equal(new TextDecoder().decode(pt.slice(0, -1)), msg);
  // VAPID: nøgler som appen laver dem
  const v = await PU.makeVapid(); assert.equal(PU.b64u.dec(v.publicKey).length, 65); assert.equal(PU.b64u.dec(v.privateKey).length, 32);
  const h = await F.vapidHeader('https://fcm.googleapis.com/fcm/send/x', { ...v, subject: 'mailto:test@example.com' }, Date.UTC(2027, 0, 1));
  const [, t, k] = h.match(/^vapid t=([^,]+), k=(.+)$/); assert.equal(k, v.publicKey);
  const [hd, pl, sig] = t.split('.'); const claims = JSON.parse(new TextDecoder().decode(F.b64u.dec(pl)));
  assert.deepEqual(claims, { aud: 'https://fcm.googleapis.com', exp: Date.UTC(2027, 0, 1) / 1000 + 43200, sub: 'mailto:test@example.com' });
  const pub = await C.subtle.importKey('raw', PU.b64u.dec(v.publicKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  assert.ok(await C.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, F.b64u.dec(sig), enc.encode(hd + '.' + pl)));
  // afsendelse: rigtige headere
  let req; const st = await F.sendPush({ endpoint: 'https://push.example/abc', keys }, { title: 'x' }, { ...v, subject: 'mailto:a@b.dk' }, async (u, o) => { req = { u, o }; return { status: 201 }; });
  assert.equal(st, 201); assert.equal(req.o.headers['Content-Encoding'], 'aes128gcm'); assert.match(req.o.headers.Authorization, /^vapid t=/);
});

test('push: plan – hver arbejdsdag mindes om næste arbejdsdags kunder med telefon (fredag → mandag)', () => {
  const db = { closedDays: ['2027-03-10'], visits: [
    { id: 'a', plannedDate: '2027-03-09', status: 'planlagt', customerId: 'c1' }, { id: 'b', plannedDate: '2027-03-09', status: 'planlagt', customerId: 'c2' },
    { id: 'c', plannedDate: '2027-03-09', status: 'aflyst', customerId: 'c1' }, { id: 'd', plannedDate: '2027-03-11', status: 'planlagt', customerId: 'c1' },
    { id: 'e', plannedDate: '2027-03-15', status: 'planlagt', customerId: 'c1' }] };
  const rows = PU.buildPlan(db, '2027-03-08', (v) => v.customerId === 'c1', 7);
  assert.deepEqual(rows.map((r) => [r.send_date, r.for_date, r.visit_ids.join()]), [
    ['2027-03-08', '2027-03-09', 'a'], // mandag → tirsdag (b har ingen telefon, c er aflyst)
    ['2027-03-09', '2027-03-11', 'd'], // tirsdag → torsdag (onsdag lukket)
    ['2027-03-11', '2027-03-12', ''], ['2027-03-12', '2027-03-15', 'e'], // fredag → mandag; ingen i weekenden/lukkedage
    ['2027-03-15', '2027-03-16', '']]);
  assert.ok(D.nextWorkday('2027-03-13', db.closedDays) === '2027-03-15');
});
