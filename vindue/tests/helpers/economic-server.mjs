// Serverfunktionens RIGTIGE kildetekst (index.ts) mod en falsk e-conomic-REST og en efterligning af databasens lås. Kun syntetiske data, ingen netværk.
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { EconomicApi } from '../../js/adapters.js';
import * as S from '../../js/services.js';
import { seedDb } from '../../js/seed.js';
import { invoiceLock } from './invoice-lock.mjs';

export const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
export const cfg = { layout: 21, paymentTerms: 1, vatZone: 1, customerGroup: 1, product: '1', enabled: true, confirmedAgreement: '1' };
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Falsk e-conomic-REST: kunder, kladder og bogførte. Momszone 2 er uden moms. Moms afrundes PR. LINJE (kontrast til appens skøn af summen × 1,25). */
export function fakeRest() {
  const st = { customers: {}, drafts: {}, booked: {}, seq: { c: 9000, d: 1, i: 100 }, log: [], idem: new Map(), lose: {}, now: Date.now() };
  const lock = invoiceLock({ now: () => st.now });
  const unescape = (v) => v.replace(/\$([$()*,[\]])/g, '$1');
  const res = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const fetch = async (url, { method = 'GET', headers = {}, body } = {}) => {
    const u = new URL(url); const path = u.pathname; const b = body ? JSON.parse(body) : null; st.log.push([method, path, b]);
    const filter = u.searchParams.get('filter'); const key = headers['Idempotency-Key'];
    await new Promise((r) => setImmediate(r)); // andre enheder kan nå at komme imellem
    const run = () => {
      let m; if (path === '/self') return res(200, { agreementNumber: 1 });
      if ((m = path.match(/^\/customers\/(\d+)$/))) { const c = st.customers[m[1]]; if (!c) return res(404, { message: 'Not found' }); if (method === 'PUT') st.customers[m[1]] = b; return res(200, st.customers[m[1]]); }
      if (path === '/customers' && method === 'GET') { const n = unescape(filter.replace('name$eq:', '')).toLowerCase(); return res(200, { collection: Object.values(st.customers).filter((c) => c.name.toLowerCase() === n) }); }
      if (path === '/customers') { const n = b.customerNumber || ++st.seq.c; if (st.customers[n]) return res(400, { message: 'Kundenummer optaget' }); st.customers[n] = { ...b, customerNumber: n }; return res(201, st.customers[n]); }
      if (path === '/invoices/drafts' && method === 'POST' && st.reject) { st.reject--; return res(400, { message: 'Afvist' }); }
      if (path === '/invoices/drafts' && method === 'POST') { const net = r2(b.lines.reduce((s, l) => s + l.unitNetPrice * l.quantity, 0)); const vat = r2(b.lines.reduce((s, l) => s + r2(l.unitNetPrice * l.quantity * (b.recipient?.vatZone?.vatZoneNumber === 2 ? 0 : 0.25)), 0));
        const n = st.seq.d++; st.drafts[n] = { ...b, draftInvoiceNumber: n, netAmount: net, grossAmount: r2(net + vat) }; return res(201, st.drafts[n]); }
      if (path === '/invoices/booked' && method === 'POST') { const n = book(b.draftInvoice.draftInvoiceNumber); return n ? res(201, st.booked[n]) : res(404, { message: 'Not found' }); }
      if (path === '/invoices/drafts' || path === '/invoices/booked') { const ref = filter.replace('references.other$eq:', ''); return res(200, { collection: Object.values(path.endsWith('drafts') ? st.drafts : st.booked).filter((x) => x.references?.other === ref) }); }
      if ((m = path.match(/^\/invoices\/booked\/(\d+)$/))) return st.booked[m[1]] ? res(200, st.booked[m[1]]) : res(404, { message: 'Not found' });
      throw new Error('ukendt kald ' + method + ' ' + path);
    };
    if (method === 'POST' && key && st.idem.has(key)) return st.idem.get(key);
    const r = run(); if (method === 'POST' && key && r.ok) st.idem.set(key, r);
    if (st.lose[method + path]) { st.lose[method + path]--; throw new Error('timeout'); }
    return r;
  };
  /** Bogføring i e-conomic (af appen eller af Jim i hånden). */
  function book(draft) { const d = st.drafts[draft]; if (!d) return null; delete st.drafts[draft]; const n = st.seq.i++; st.booked[n] = { ...d, bookedInvoiceNumber: n, remainder: d.grossAmount, dueDate: '2026-12-01' }; return n; }
  return { st, lock, fetch, book, writes: () => st.log.filter(([m]) => m !== 'GET'), to: (m, p) => st.log.filter(([mm, pp]) => mm === m && pp.startsWith(p)) };
}
/** Kør serverfunktionens kildetekst med falsk Deno, login og fetch. */
export function serve(rest, lock = rest.lock) {
  const src = readFileSync(new URL('../../supabase/functions/economic/index.ts', import.meta.url), 'utf8').replace(/^import .*$/m, '');
  const js = stripTypeScriptTypes(src, { mode: 'transform' }); let handler;
  const Deno = { env: { get: (k) => ({ SUPABASE_URL: 'x', SUPABASE_ANON_KEY: 'x', ECONOMIC_APP_SECRET: 'falsk', ECONOMIC_GRANT: 'falsk' })[k] }, serve: (h) => (handler = h) };
  const createClient = () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u' } } }) }, from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { org_id: 'o', role: 'admin' } }) }) }) }), rpc: async (fn, { o, ...args }) => { if (fn === 'is_admin') return { data: true }; if (!lock) return { error: { code: 'PGRST202', message: 'Could not find the function' } }; return { data: lock[fn](args) }; } });
  new Function('Deno', 'createClient', 'fetch', js)(Deno, createClient, rest.fetch);
  // direkte kald i testene sker som standard fra en app, der er bekræftet til regnskabet (EconomicApi sender altid selv sit aftalenummer)
  return async (op, p = {}) => { const r = await (await handler(new Request('http://x', { method: 'POST', body: JSON.stringify({ op, app: 165, agreement: '1', ...p }) }))).json(); if (!r.ok) throw new Error(r.error); return r.data; };
}
export function setup(over = {}) {
  const db = seedDb('2026-11-02'); db.settings.economic = { ...cfg, ...over }; const rest = fakeRest(); const call = serve(rest); const api = new EconomicApi(call, db.settings.economic);
  const v = db.visits.find((x) => x.status === 'planlagt'); const c = db.customers.find((x) => x.id === v.customerId); c.customerNo = '1234'; c.email = 'a@example.com';
  return { db, rest, call, api, v, c };
}
export const done = (db, v, extra = {}) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'o' + v.id, ...extra });
export const later = (db, v, min) => Date.parse(db.visits.find((x) => x.id === v.id).completion.at) + min * 60e3;
