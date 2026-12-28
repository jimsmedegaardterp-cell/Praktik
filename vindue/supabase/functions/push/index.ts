// Supabase Edge Function "push": sender web push-beskeder til telefonen (fx "7 kunder mangler SMS til i morgen").
// Kaldes KUN af databasen (supabase/push.sql) med et engangs-id; selve beskeden og modtageren hentes med det id
// og kan kun bruges én gang inden for 10 minutter. Derfor skal "Verify JWT" være slået FRA for denne funktion.
// Hemmeligheder (Edge Functions → Secrets), laves i appen under Admin → Push-påmindelse:
//   VAPID_PUBLIC, VAPID_PRIVATE  og  VAPID_SUBJECT (fx mailto:info@dit-domæne.dk)
// Kryptering efter RFC 8291 (aes128gcm) og RFC 8292 (VAPID) – kun Web Crypto, ingen biblioteker.
// (Skrevet som almindelig JavaScript, så den også kan testes i Node: vindue/tests/push.test.mjs.)

const enc = new TextEncoder();
export const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: (s) => { const b = atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4)); return Uint8Array.from(b, (c) => c.charCodeAt(0)); },
};
const cat = (...xs) => { const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of xs) { out.set(x, i); i += x.length; } return out; };
const hmac = async (key, data) => new Uint8Array(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), data));

/** VAPID-header: "vapid t=<JWT>, k=<offentlig nøgle>" for push-tjenesten bag endpoint. */
export async function vapidHeader(endpoint, { publicKey, privateKey, subject }, now = Date.now()) {
  const pub = b64u.dec(publicKey);
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: privateKey, x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)), ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64u.enc(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u.enc(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body));
  return `vapid t=${head}.${body}.${b64u.enc(sig)}, k=${publicKey}`;
}

/** Krypter beskeden til abonnementet (p256dh + auth fra browseren). Returnerer request-body (aes128gcm). */
export async function encryptPayload(text, { p256dh, auth }, salt = crypto.getRandomValues(new Uint8Array(16))) {
  const ua = b64u.dec(p256dh); const secret = b64u.dec(auth);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const prkKey = await hmac(secret, shared);
  const ikm = (await hmac(prkKey, cat(enc.encode('WebPush: info\0'), ua, asPub, new Uint8Array([1])))).slice(0, 32);
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, cat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, cat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

/** Send én besked. Returnerer HTTP-status fra push-tjenesten (201 = ok, 404/410 = abonnementet findes ikke mere). */
export async function sendPush(sub, msg, vapid, fetchFn = fetch) {
  const body = await encryptPayload(JSON.stringify(msg), sub.keys);
  const r = await fetchFn(sub.endpoint, { method: 'POST', body, headers: {
    Authorization: await vapidHeader(sub.endpoint, vapid), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '14400', Urgency: 'normal' } });
  return r.status;
}

// ---- Selve funktionen (kun i Supabase/Deno) ----
const D = globalThis.Deno;
if (D?.serve) D.serve(async (req) => {
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
  try {
    const { id } = await req.json().catch(() => ({}));
    if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return json({ ok: false, error: 'mangler id' }, 400);
    const vapid = { publicKey: D.env.get('VAPID_PUBLIC'), privateKey: D.env.get('VAPID_PRIVATE'), subject: D.env.get('VAPID_SUBJECT') || 'mailto:info@example.com' };
    if (!vapid.publicKey || !vapid.privateKey) return json({ ok: false, error: 'VAPID_PUBLIC/VAPID_PRIVATE mangler under Edge Functions → Secrets' }, 412);
    const url = D.env.get('SUPABASE_URL'); const anon = D.env.get('SUPABASE_ANON_KEY');
    const rpc = (fn, args) => fetch(`${url}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: anon, Authorization: `Bearer ${anon}`, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
    const job = await (await rpc('push_take', { ob: id })).json();
    if (!job?.sub?.endpoint) return json({ ok: false, error: 'ukendt eller brugt id' }, 404);
    const status = await sendPush(job.sub, job.msg, vapid);
    await rpc('push_done', { ob: id, gone: status === 404 || status === 410 });
    return json({ ok: status >= 200 && status < 300, status });
  } catch (e) { return json({ ok: false, error: String(e?.message || e) }, 500); }
});
