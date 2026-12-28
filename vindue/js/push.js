// Push-påmindelse: "X kunder mangler SMS til i morgen" på telefonen, også når appen er lukket.
// Databasen (supabase/push.sql) tjekker hver time; serverfunktionen supabase/functions/push sender beskeden.
// Appen: laver nøgler (VAPID), tilmelder telefonen og lægger planen op (hvilke besøg der skal have SMS hvilken dag).
import * as D from './domain.js';

export const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: (s) => { const b = atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4)); return Uint8Array.from(b, (c) => c.charCodeAt(0)); },
};
export const supported = () => typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof window !== 'undefined' && 'PushManager' in window && 'Notification' in window;

/** Nyt nøglepar. Den offentlige gemmes i appen; den private vises én gang og lægges KUN i Supabase (Edge Functions → Secrets). */
export async function makeVapid() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey)); const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  return { publicKey: b64u.enc(pub), privateKey: jwk.d };
}
export async function currentSub() { if (!supported()) return null; const reg = await navigator.serviceWorker.getRegistration(); return reg ? reg.pushManager.getSubscription() : null; }
/** Tilmeld denne telefon (beder om lov til notifikationer). */
export async function subscribe(sb, orgId, publicKey, hour = 16) {
  if (!supported()) throw new Error('Denne browser kan ikke modtage push-beskeder');
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifikationer er ikke tilladt – slå dem til for appen i telefonens indstillinger');
  const reg = await navigator.serviceWorker.ready; let s = await reg.pushManager.getSubscription();
  if (s && s.options?.applicationServerKey && b64u.enc(s.options.applicationServerKey) !== publicKey) { await s.unsubscribe(); s = null; } // nye nøgler
  s ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u.dec(publicKey) });
  const j = s.toJSON();
  const { error } = await sb.from('push_subs').upsert({ org_id: orgId, endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, hour }, { onConflict: 'endpoint' });
  if (error) throw new Error(/push_subs/.test(error.message) && /exist|find/i.test(error.message) ? 'Tabellen push_subs findes ikke – kør supabase/push.sql i Supabase først' : error.message);
  return j.endpoint;
}
export async function unsubscribe(sb) { const s = await currentSub(); if (!s) return; await sb.from('push_subs').delete().eq('endpoint', s.endpoint); await s.unsubscribe(); }
export async function myRow(sb) { const s = await currentSub(); if (!s) return null; const { data, error } = await sb.from('push_subs').select('hour, last_sent').eq('endpoint', s.endpoint).maybeSingle(); return error ? null : data; }
export async function setHour(sb, hour) { const s = await currentSub(); if (!s) return; const { error } = await sb.from('push_subs').update({ hour }).eq('endpoint', s.endpoint); if (error) throw new Error(error.message); }
export async function test(sb) { const { data, error } = await sb.rpc('push_test'); if (error) throw new Error(error.message); return data; }

/**
 * Planen for de næste `days` dage: på hver arbejdsdag mindes om besøgene på næste arbejdsdag
 * (fredag → mandag). Samme kunder som "SMS til i morgen": planlagte besøg med telefonnummer.
 */
export function buildPlan(db, todayIso, hasPhone, days = 14) {
  const closed = db.closedDays || []; const rows = [];
  for (let t = todayIso; t <= D.addDays(todayIso, days); t = D.addDays(t, 1)) {
    if (D.nextWorkday(t, closed) !== t) continue; // weekend/lukket: ingen påmindelse (fredag dækker mandag)
    const nd = D.nextWorkday(D.addDays(t, 1), closed);
    rows.push({ send_date: t, for_date: nd, visit_ids: db.visits.filter((v) => v.plannedDate === nd && v.status === 'planlagt' && hasPhone(v)).map((v) => v.id).sort() });
  }
  return rows;
}
let lastSig = null;
/** Læg planen op, hvis den er ændret. Fejl (fx før push.sql er kørt) ignoreres stille. */
export async function uploadPlan(sb, orgId, rows) {
  const sig = orgId + JSON.stringify(rows); if (sig === lastSig) return false;
  const { error } = await sb.from('push_plan').upsert(rows.map((r) => ({ org_id: orgId, ...r, updated_at: new Date().toISOString() })), { onConflict: 'org_id,send_date' });
  if (error) { console.warn('push-plan:', error.message); return false; }
  lastSig = sig; return true;
}
