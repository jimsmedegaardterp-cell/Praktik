// Issue #111/#118, fase 1b: kundekobling, ingen overskrivning, kun kladder, krediteret, kontant i hånden og e-conomics egne beløb.
// Serverfunktionen testes med den RIGTIGE kildetekst (index.ts) mod en falsk e-conomic-REST. Kun syntetiske data, ingen netværk.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { EconomicApi, MockEconomic } from '../js/adapters.js';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import { seedDb } from '../js/seed.js';

const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const cfg = { layout: 21, paymentTerms: 1, vatZone: 1, customerGroup: 1, product: '1', enabled: true };
const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Falsk e-conomic-REST: kunder, kladder og bogførte. Moms afrundes PR. LINJE (kontrast til appens skøn af summen × 1,25). */
function fakeRest() {
  const st = { customers: {}, drafts: {}, booked: {}, seq: { c: 9000, d: 1, i: 100 }, log: [], idem: new Map(), lose: {} };
  const unescape = (v) => v.replace(/\$([$()*,[\]])/g, '$1');
  const res = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const fetch = async (url, { method = 'GET', headers = {}, body } = {}) => {
    const u = new URL(url); const path = u.pathname; const b = body ? JSON.parse(body) : null; st.log.push([method, path, b]);
    const filter = u.searchParams.get('filter'); const key = headers['Idempotency-Key'];
    const run = () => {
      let m;
      if ((m = path.match(/^\/customers\/(\d+)$/))) { const c = st.customers[m[1]]; if (!c) return res(404, { message: 'Not found' }); if (method === 'PUT') st.customers[m[1]] = b; return res(200, st.customers[m[1]]); }
      if (path === '/customers' && method === 'GET') { const n = unescape(filter.replace('name$eq:', '')).toLowerCase(); return res(200, { collection: Object.values(st.customers).filter((c) => c.name.toLowerCase() === n) }); }
      if (path === '/customers') { const n = b.customerNumber || ++st.seq.c; if (st.customers[n]) return res(400, { message: 'Kundenummer optaget' }); st.customers[n] = { ...b, customerNumber: n }; return res(201, st.customers[n]); }
      if (path === '/invoices/drafts' && method === 'POST') { const net = r2(b.lines.reduce((s, l) => s + l.unitNetPrice * l.quantity, 0)); const vat = r2(b.lines.reduce((s, l) => s + r2(l.unitNetPrice * l.quantity * 0.25), 0));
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
  return { st, fetch, book, writes: () => st.log.filter(([m]) => m !== 'GET'), to: (m, p) => st.log.filter(([mm, pp]) => mm === m && pp.startsWith(p)) };
}
/** Kør serverfunktionens kildetekst med falsk Deno, login og fetch. */
function serve(rest) {
  const src = readFileSync(new URL('../supabase/functions/economic/index.ts', import.meta.url), 'utf8').replace(/^import .*$/m, '');
  const js = stripTypeScriptTypes(src, { mode: 'transform' }); let handler;
  const Deno = { env: { get: (k) => ({ SUPABASE_URL: 'x', SUPABASE_ANON_KEY: 'x', ECONOMIC_APP_SECRET: 'falsk', ECONOMIC_GRANT: 'falsk' })[k] }, serve: (h) => (handler = h) };
  const createClient = () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u' } } }) }, from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { org_id: 'o', role: 'admin' } }) }) }) }), rpc: async () => ({ data: true }) });
  new Function('Deno', 'createClient', 'fetch', js)(Deno, createClient, rest.fetch);
  return async (op, p = {}) => { const r = await (await handler(new Request('http://x', { method: 'POST', body: JSON.stringify({ op, ...p }) }))).json(); if (!r.ok) throw new Error(r.error); return r.data; };
}
function setup(over = {}) {
  const db = seedDb('2026-11-02'); db.settings.economic = { ...cfg, ...over }; const rest = fakeRest(); const call = serve(rest); const api = new EconomicApi(call, db.settings.economic);
  const v = db.visits.find((x) => x.status === 'planlagt'); const c = db.customers.find((x) => x.id === v.customerId); c.customerNo = '1234'; c.email = 'a@example.com';
  return { db, rest, call, api, v, c };
}
const done = (db, v, extra = {}) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'o' + v.id, ...extra });
const later = (db, v, min) => Date.parse(db.visits.find((x) => x.id === v.id).completion.at) + min * 60e3;
const other = (over = {}) => ({ customerNumber: 1234, name: 'En Helt Anden', email: 'anden@example.com', customerGroup: { customerGroupNumber: 7 }, vatZone: { vatZoneNumber: 3 }, layout: { layoutNumber: 99 }, paymentTerms: { paymentTermsNumber: 5 }, ...over });

/* ---------------- Fare 10: kobling ---------------- */
test('fare 10 (mock): kundenummeret findes med et andet navn → "kobling", ingen ny kunde og ingen kladde', async () => {
  const db = seedDb('2026-11-02'); const eco = new MockEconomic(db.mock.economic); const v = db.visits.find((x) => x.status === 'planlagt'); const c = db.customers.find((x) => x.id === v.customerId);
  c.customerNo = '1234'; db.mock.economic.customers[1234] = { number: 1234, name: 'En Helt Anden' }; done(db, v);
  const [l] = await S.approveInvoices(db, admin, [v.id], eco);
  assert.equal(l.status, 'kobling'); assert.equal(Object.keys(db.mock.economic.customers).length, 1); assert.equal(Object.keys(db.mock.economic.drafts).length, 0); assert.ok(!c.economicNumber);
});

test('fare 10 (rigtig serverkode): navnekonflikt → intet skrives; automatikken gentager det ikke; efter Jims valg faktureres præcis én gang', async () => {
  const { db, rest, api, v, c } = setup(); rest.st.customers[1234] = other(); done(db, v);
  const opt = (min) => ({ from: '2000-01-01', nowMs: later(db, v, min) });
  const [l] = await S.autoInvoice(db, admin, api, opt(6)); assert.equal(l.status, 'kobling'); assert.match(l.error, /1234/);
  assert.equal(rest.writes().length, 0, 'der blev skrevet i e-conomic'); const n = rest.st.log.length;
  await S.autoInvoice(db, admin, api, opt(60)); assert.equal(rest.st.log.length, n, 'nye kald uden at Jim har valgt');
  assert.equal(D.invoiceQueue(db.visits, db.invoiceLinks).length, 0, 'besøget er stadig reserveret');
  rest.st.customers[555] = other({ customerNumber: 555, name: 'Rigtig Kunde', email: c.email });
  await assert.rejects(S.linkCustomer(db, admin, c.id, { number: 777 }, api), /findes ikke/); assert.equal(l.status, 'kobling');
  assert.deepEqual(await S.linkCustomer(db, admin, c.id, { number: 555 }, api), [l]);
  await S.autoInvoice(db, admin, api, opt(61)); assert.equal(l.status, 'kladde');
  assert.equal(Object.values(rest.st.drafts).length, 1); assert.equal(rest.st.drafts[1].customer.customerNumber, 555); assert.equal(rest.to('POST', '/customers').length, 0);
});

test('fare 10: samme navn under et andet nummer → kobling; "opret ny" laver én kunde, også når svaret tabes', async () => {
  const { db, rest, api, v, c } = setup(); rest.st.customers[88] = other({ customerNumber: 88, name: c.name.toUpperCase() }); done(db, v);
  const [l] = await S.approveInvoices(db, admin, [v.id], api); assert.equal(l.status, 'kobling'); assert.equal(rest.writes().length, 0);
  assert.deepEqual((await S.customerMatches(db, c, api)).sameName.map((x) => x.customerNumber), [88]);
  rest.st.lose['POST/customers'] = 1; await assert.rejects(S.linkCustomer(db, admin, c.id, { create: true }, api), /timeout/); assert.equal(l.status, 'kobling');
  rest.st.idem.clear(); // over en time senere: idempotensen er udløbet, men nummeret findes nu med samme navn
  const m = await S.customerMatches(db, c, api); assert.equal(m.byNumber.customerNumber, 1234);
  await S.linkCustomer(db, admin, c.id, { number: 1234 }, api); await S.retryInvoice(db, admin, l.id, api);
  assert.equal(l.status, 'kladde'); assert.equal(Object.keys(rest.st.customers).length, 2);
});

test('fare 10: to kunder i appen med samme navn, hvor den ene allerede er koblet → den anden oprettes uden spørgsmål', async () => {
  const { db, rest, api, v, c } = setup(); const twin = db.customers.find((x) => x !== c); Object.assign(twin, { name: c.name, economicNumber: 88, economicSynced: true });
  rest.st.customers[88] = other({ customerNumber: 88, name: c.name }); done(db, v);
  const [l] = await S.approveInvoices(db, admin, [v.id], api); assert.equal(l.status, 'kladde'); assert.equal(c.economicNumber, 1234);
  await assert.rejects(S.linkCustomer(db, admin, c.id, { number: 88 }, api), /allerede koblet/);
});

test('kundenavn med filtertegn slås korrekt op', async () => {
  const { db, rest, api, c } = setup(); c.name = 'Ø (Nord), A*B & Søn [$]'; c.customerNo = ''; rest.st.customers[5] = other({ customerNumber: 5, name: c.name });
  assert.deepEqual((await S.customerMatches(db, c, api)).sameName.map((x) => x.customerNumber), [5]);
});

test('kompatibilitet: ny app mod gammel serverfunktion → ukendt kunde standses uden upsertCustomer; koblet kunde faktureres som før', async () => {
  const { db, rest, call, v, c } = setup(); done(db, v); const ops = [];
  const old = new EconomicApi((op, p) => { ops.push(op); if (['findCustomer', 'createCustomer', 'updateCustomer'].includes(op)) throw new Error('Ukendt handling'); return call(op, p); }, db.settings.economic);
  const [l] = await S.approveInvoices(db, admin, [v.id], old); assert.equal(l.status, 'fejl'); assert.match(l.error, /nye serverfunktion/); assert.ok(!ops.includes('upsertCustomer')); assert.equal(rest.writes().length, 0);
  rest.st.customers[1234] = other({ name: c.name }); Object.assign(c, { economicNumber: 1234, economicSynced: true });
  await S.retryInvoice(db, admin, l.id, old); assert.equal(l.status, 'kladde');
});

test('kompatibilitet: gammel app (upsertCustomer, payment) mod ny serverfunktion → ingen PUT, ingen dublet, ingen kassepostering', async () => {
  const rest = fakeRest(); const call = serve(rest); rest.st.customers[1234] = other(); const customer = { id: 'k1', customerNo: '1234', name: 'Ny Kunde' };
  await assert.rejects(call('upsertCustomer', { customer, settings: cfg }), /Kobling kræves/);
  assert.deepEqual(await call('upsertCustomer', { customer, settings: cfg, number: 1234 }), { customerNumber: 1234 });
  assert.equal((await call('upsertCustomer', { customer: { ...customer, name: 'en helt  anden' }, settings: cfg })).linked, true);
  await assert.rejects(call('payment', { journal: 1, account: 5800, customerNumber: 1234, invoiceNumber: 1, amount: 5 }), /i hånden/);
  assert.equal(rest.writes().length, 0);
  assert.deepEqual(await call('upsertCustomer', { customer: { ...customer, customerNo: '4321' }, settings: cfg }), { customerNumber: 4321 });
});

/* ---------------- Fare 11: ingen overskrivning ---------------- */
test('fare 11: samme nummer og navn → kobles uden PUT; ændringer sendes kun efter valg og rører ikke gruppe, moms, layout og betalingsbetingelse', async () => {
  const { db, rest, api, v, c } = setup(); rest.st.customers[1234] = other({ name: c.name, email: 'gammel@example.com' }); const before = structuredClone(rest.st.customers[1234]); done(db, v);
  const [l] = await S.approveInvoices(db, admin, [v.id], api); assert.equal(l.status, 'kladde'); assert.deepEqual(rest.st.customers[1234], before);
  assert.equal(c.economicDirty, true, 'anden e-mail i e-conomic skal vises'); assert.ok((await S.customerDiff(db, c, api)).some((d) => d.label === 'E-mail' && d.from === 'gammel@example.com'));
  assert.equal(rest.to('PUT', '/customers').length, 0);
  await S.pushCustomer(db, admin, c.id, api); const x = rest.st.customers[1234]; assert.equal(x.email, 'a@example.com'); assert.ok(!c.economicDirty);
  for (const k of ['customerGroup', 'vatZone', 'layout', 'paymentTerms']) assert.deepEqual(x[k], before[k], k);
});

test('kunde ændret i en ældre app-version (economicSynced = false) → kobles igen via det gamle nummer, uden PUT', async () => {
  const { db, rest, api, v, c } = setup(); Object.assign(c, { customerNo: '', economicNumber: 42, economicSynced: false }); rest.st.customers[42] = other({ customerNumber: 42, name: c.name }); done(db, v);
  const [l] = await S.approveInvoices(db, admin, [v.id], api); assert.equal(l.status, 'kladde'); assert.equal(c.economicSynced, true); assert.equal(rest.st.drafts[1].customer.customerNumber, 42); assert.equal(rest.to('PUT', '/customers').length + rest.to('POST', '/customers').length, 0);
});

/* ---------------- Kun kladder ---------------- */
test('kun kladder (standard): appen bogfører aldrig; når Jim bogfører i e-conomic, opdages det via referencen med betalingsstatus', async () => {
  const { db, rest, api, v } = setup(); done(db, v);
  for (const m of [6, 20, 40]) await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: later(db, v, m) });
  const [l] = db.invoiceLinks; assert.equal(l.status, 'kladde'); await assert.rejects(S.bookInvoice(db, admin, l.id, api), /Kun kladder/); assert.equal(rest.to('POST', '/invoices/booked').length, 0);
  const audits = db.audit.length; await S.syncPayments(db, api, admin); assert.equal(l.status, 'kladde'); assert.ok(!l.missing); assert.equal(db.audit.length, audits, 'opslag uden ændring må ikke fylde loggen');
  rest.st.drafts[l.draftNumber].grossAmount = 321.5; const n = rest.book(l.draftNumber); // Jim retter beløbet og bogfører
  await S.syncPayments(db, api, admin); assert.equal(l.status, 'bogført'); assert.equal(l.invoiceNumber, n); assert.equal(l.gross, 321.5); assert.equal(l.payment, 'åben'); assert.equal(l.dueDate, '2026-12-01');
});

test('bogføring fra appen kræver autoBook === true; skift af regnskab slår den fra', async () => {
  const { db, api, v } = setup({ autoBook: true }); done(db, v); const [l] = await S.approveAndBook(db, admin, [v.id], api); assert.equal(l.status, 'bogført');
  S.switchEconomicAgreement(db, admin, '999'); assert.equal(S.draftsOnly(db, api), true);
});

test('kladden er slettet i e-conomic → markeres, men genskabes ikke; frigivelse kontrollerer igen, og besøget faktureres kun i hånden', async () => {
  const { db, rest, api, v } = setup(); done(db, v); const [l] = await S.approveAndBook(db, admin, [v.id], api);
  await assert.rejects(S.releaseDraft(db, admin, l.id, api), /findes stadig/); assert.equal(l.status, 'kladde');
  delete rest.st.drafts[l.draftNumber]; await S.syncPayments(db, api, admin); assert.equal(l.missing, true); assert.equal(D.invoiceQueue(db.visits, db.invoiceLinks).length, 0);
  await S.releaseDraft(db, admin, l.id, api); assert.equal(l.status, 'annulleret');
  assert.equal((await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: later(db, v, 600) })).length, 0); assert.equal(S.autoBacklog({ ...db, settings: { economic: { autoFrom: '2000-01-01' } } }, { nowMs: later(db, v, 600) }), 0);
  const [l2] = await S.approveAndBook(db, admin, [v.id], api); assert.notEqual(l2.id, l.id); assert.equal(l2.status, 'kladde'); assert.equal(Object.keys(rest.st.drafts).length, 1);
});

test('kladden bogføres, mens Jim frigiver den → frigives ikke', async () => {
  const { db, rest, api, v } = setup(); done(db, v); const [l] = await S.approveAndBook(db, admin, [v.id], api);
  const find = api.findDraft.bind(api); api.findDraft = async (ref) => { rest.book(l.draftNumber); return find(ref); }; // mellem de to opslag
  await assert.rejects(S.releaseDraft(db, admin, l.id, api), /bogført som faktura/); assert.equal(l.status, 'bogført'); assert.equal(D.invoiceQueue(db.visits, db.invoiceLinks).length, 0);
});

/* ---------------- Fare 12: krediteret ---------------- */
test('fare 12: krediteret → tæller ikke som betalt/åben, besøget er låst indtil valg, faktureres derefter i hånden med rettet pris og NY reference', async () => {
  const { db, rest, api, v } = setup({ autoBook: true }); done(db, v); const [l] = await S.approveAndBook(db, admin, [v.id], api);
  rest.st.booked[l.invoiceNumber].remainder = 0; await S.syncPayments(db, api, admin); assert.equal(l.payment, 'betalt', 'sådan ser en krediteret faktura ud i e-conomic');
  const visit = () => db.visits.find((x) => x.id === v.id); const fix = () => D.correctVisit(visit(), { by: 'u1', at: 'x', price: 111, reason: 'forkert pris' }, db.invoiceLinks);
  S.markCredited(db, admin, l.id); assert.equal(D.invoiceQueue(db.visits, db.invoiceLinks).length, 0); assert.throws(fix, /faktureret/);
  S.undoCredited(db, admin, l.id); assert.equal(l.status, 'bogført'); S.markCredited(db, admin, l.id); S.markCredited(db, admin, l.id, { release: true });
  assert.equal((await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: later(db, v, 600) })).length, 0, 'automatikken må ikke fakturere igen');
  db.visits[db.visits.indexOf(visit())] = fix();
  const [l2] = await S.approveAndBook(db, admin, [v.id], api); assert.equal(l2.status, 'bogført'); assert.notEqual(l2.id, l.id); assert.notEqual(l2.invoiceNumber, l.invoiceNumber);
  assert.equal(rest.st.booked[l2.invoiceNumber].netAmount, 111); assert.throws(() => S.undoCredited(db, admin, l.id), /ny faktura/); assert.equal(l.status, 'krediteret');
});

/* ---------------- Fare 14/15: kontant og beløb ---------------- */
test('fare 14: kontant giver aldrig en postering i e-conomic; ukendt beløb på en samlefaktura gættes ikke', async () => {
  const { db, rest, api, c } = setup({ autoBook: true }); const vs = db.visits.filter((x) => x.customerId === c.id && x.status === 'planlagt').slice(0, 2);
  done(db, vs[0], { cashAmount: 250.5, payMethod: 'kontant' }); done(db, vs[1]);
  const [l] = await S.approveAndBook(db, admin, vs.map((x) => x.id), api, { perCustomer: true }); await S.syncPayments(db, api, admin);
  assert.ok(rest.st.log.every(([, p]) => !p.startsWith('/journals'))); assert.deepEqual(S.cashToRegister(db), [l]); assert.equal(S.cashOf(db, l).amount, 250.5);
  db.visits.find((x) => x.id === vs[0].id).completion.cashAmount = null; db.visits.find((x) => x.id === vs[0].id).completion.cashPaid = true; assert.equal(S.cashOf(db, l).amount, null);
});

test('fare 15: decimalpriser → e-conomics bruttobeløb vises og bruges, ikke total × 1,25', async () => {
  const { db, api, c } = setup({ autoBook: true }); const vs = db.visits.filter((x) => x.customerId === c.id && x.status === 'planlagt').slice(0, 3);
  for (const x of vs) { x.price = 99.99; x.extras = []; done(db, x); } // moms pr. linje 25,00 (24,9975) → 374,97; skønnet 299,97 × 1,25 = 374,96
  const [l] = await S.approveAndBook(db, admin, vs.map((x) => x.id), api, { perCustomer: true });
  assert.equal(l.total, 299.97); assert.equal(l.gross, 374.97); assert.equal(D.invoiceGross(l), 374.97); assert.notEqual(D.invoiceGross(l), D.invoiceGross({ total: l.total }));
  await S.syncPayments(db, api, admin); assert.equal(D.invoiceRemainder(l), 374.97); assert.equal(l.payment, 'åben'); assert.equal(D.invoiceRemainder({ gross: 5, remainder: 0 }), 0);
});

/* ---------------- Invariant ---------------- */
test('invariant: tilfældige forløb med fejl, tabte svar, sletning, bogføring i hånden og kreditering → ingen besøg på to levende fakturaer', async () => {
  for (let seed = 1; seed <= 25; seed++) {
    let x = seed * 7919; const rnd = (n) => (x = (x * 48271) % 2147483647) % n;
    const { db, rest, call } = setup({ autoBook: seed % 2 === 0 }); let bad = 0;
    const api = new EconomicApi(async (op, p) => { const k = bad ? rnd(5) : 9; if (k === 0) throw new Error('e-conomic 503'); const r = await call(op, p); if (k === 1) throw new Error('timeout'); return r; }, db.settings.economic);
    const vs = db.visits.filter((v) => v.status === 'planlagt').slice(0, 6); vs.forEach((v) => done(db, v)); let t = later(db, vs[0], 10);
    const credited = new Set();
    for (let step = 0; step < 25; step++) {
      bad = step < 20; t += 11 * 60e3; if (rnd(4) === 0) rest.st.idem.clear();
      const pick = (s) => { const ls = db.invoiceLinks.filter((l) => l.status === s); return ls[rnd(Math.max(1, ls.length))]; };
      const act = bad ? rnd(7) : 0; const quiet = async (f) => { try { await f(); } catch {} };
      if (act <= 1) await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: t });
      if (act === 2) await quiet(() => S.approveAndBook(db, admin, D.invoiceQueue(db.visits, db.invoiceLinks).map((v) => v.id).slice(0, 1 + rnd(4)), api, { perCustomer: rnd(2) === 0 }));
      if (act === 3) await quiet(() => S.syncPayments(db, api, admin));
      if (act === 4 && Object.keys(rest.st.drafts).length) rest.book(Object.keys(rest.st.drafts)[0]);
      if (act === 5) { const l = pick('kladde'); if (l) { delete rest.st.drafts[l.draftNumber]; await quiet(() => S.releaseDraft(db, admin, l.id, api)); } }
      if (act === 6) { const l = pick('bogført'); if (l) { credited.add('SV-' + l.id); S.markCredited(db, admin, l.id, { release: true }); } }
    }
    const byRef = new Map(db.invoiceLinks.map((l) => ['SV-' + l.id, l.visitIds])); const n = {};
    for (const f of [...Object.values(rest.st.booked), ...Object.values(rest.st.drafts)]) if (!credited.has(f.references.other)) for (const id of byRef.get(f.references.other)) n[id] = (n[id] || 0) + 1;
    assert.ok(Object.values(n).every((k) => k === 1), `frø ${seed}: ${JSON.stringify(n)}`);
    const free = D.releasedVisits(db.invoiceLinks); const lost = vs.filter((v) => !n[v.id] && !free.has(v.id) && !db.invoiceLinks.some((l) => l.visitIds.includes(v.id) && l.status !== 'erstattet')); assert.deepEqual(lost, [], `frø ${seed}: glemt besøg`);
  }
});
