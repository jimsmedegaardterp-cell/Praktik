// #118 valg B: låsen mod dobbeltfakturering. Den RIGTIGE serverkode (index.ts) mod falsk REST; databasens lås er efterlignet
// (helpers/invoice-lock.mjs, sammenlignet med rigtig PostgreSQL i supabase/test/lock_parity.mjs). Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EconomicApi } from '../js/adapters.js';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import * as SY from '../js/sync.js';
import { admin, cfg, fakeRest, serve, setup, done, later } from './helpers/economic-server.mjs';

const clone = (x) => structuredClone(x);
const draft = (reference, visitIds, over = {}) => ({ reference, visitIds, customerNumber: 1, lines: [{ description: 'x', quantity: 1, unitNetPrice: 100 }], settings: cfg, idem: 'k' + reference, knowsFound: true, ...over });
const inEco = (rest) => [...Object.values(rest.st.drafts), ...Object.values(rest.st.booked)];
/** Levende fakturaer pr. besøg (krediterede tæller ikke). */
function perVisit(rest, links) {
  const byRef = new Map(links.map((l) => ['SV-' + l.id, l.visitIds])); const n = {};
  for (const f of inEco(rest)) { const r = f.references.other; if (rest.lock.refs.get('1|' + r)?.reason === 'krediteret') continue; for (const id of byRef.get(r)) n[id] = (n[id] || 0) + 1; }
  return n;
}
function group(n = 3, over) { const x = setup(over); x.vs = x.db.visits.filter((v) => v.customerId === x.c.id && v.status === 'planlagt').slice(0, n); x.vs.forEach((v) => done(x.db, v)); x.ids = x.vs.map((v) => v.id); return x; }

test('server: overlappende grupper samtidig → præcis én kladde; den anden får at vide, hvem der har besøgene', async () => {
  const rest = fakeRest(); const call = serve(rest);
  const [a, b] = await Promise.all([call('createInvoiceDraft', draft('SV-a', ['v1', 'v2'])), call('createInvoiceDraft', draft('SV-b', ['v1', 'v2', 'v3']))]);
  assert.ok(a.draftNumber); assert.deepEqual([b.state, b.refs], ['conflict', ['SV-a']]); assert.equal(inEco(rest).length, 1);
  assert.ok((await call('createInvoiceDraft', draft('SV-c', ['v3']))).draftNumber, 'alt eller intet: det afviste forsøg må ikke låse v3');
});
test('server: samme reference samtidig → én kladde, selv uden idempotens; gentaget kald finder den', async () => {
  const rest = fakeRest(); const call = serve(rest); const n = await Promise.all([1, 2, 3].map((i) => call('createInvoiceDraft', draft('SV-a', ['v1'], { idem: 'forskellig' + i }))));
  assert.equal(n.filter((x) => x.draftNumber).length, 1); assert.equal(n.filter((x) => x.state === 'busy').length, 2);
  assert.equal((await call('createInvoiceDraft', draft('SV-a', ['v1'], { idem: 'ny' }))).draftNumber, 1); rest.book(1);
  assert.equal((await call('createInvoiceDraft', draft('SV-a', ['v1'], { idem: 'ny2' }))).invoiceNumber, 100); assert.equal(inEco(rest).length, 1);
  assert.equal((await call('createInvoiceDraft', draft('SV-a', ['v1', 'v9'], { idem: 'ny3' }))).state, 'mismatch');
});
test('server: uden låsen i databasen, uden besøg eller fra en ældre app → intet oprettes', async () => {
  const rest = fakeRest(); await assert.rejects(serve(rest, null)('createInvoiceDraft', draft('SV-a', ['v1'])), /schema\.sql/);
  const call = serve(rest); await assert.rejects(call('createInvoiceDraft', draft('SV-a', [])), /Besøg mangler/); await assert.rejects(call('createDraft', draft('SV-a', ['v1'])), /Opdatér appen/);
  await assert.rejects(call('constructor', {}), /Ukendt handling/); assert.equal(rest.writes().length, 0);
});
test('server: afvist kladde slipper låsen straks; uafklaret udfald (timeout) holder den i 10 min', async () => {
  const rest = fakeRest(); const call = serve(rest);
  await assert.rejects(call('createInvoiceDraft', draft('SV-a', ['v1'], { lines: [] })), /linjer/); assert.equal(rest.lock.refs.size, 0, 'ugyldig kladde må ikke reservere');
  rest.st.reject = 1; await assert.rejects(call('createInvoiceDraft', draft('SV-a', ['v1'])), /400/); assert.equal((await call('releaseReference', { reference: 'SV-a', reason: 'erstattet' })).released, true);
  rest.st.lose['POST/invoices/drafts'] = 1; await assert.rejects(call('createInvoiceDraft', draft('SV-b', ['v1'])), /timeout/);
  assert.equal((await call('releaseReference', { reference: 'SV-b', reason: 'erstattet' })).state, 'busy'); assert.equal((await call('createInvoiceDraft', draft('SV-b', ['v1']))).state, 'busy');
  rest.st.now += 601e3; assert.equal((await call('releaseReference', { reference: 'SV-b', reason: 'erstattet' })).state, 'exists'); assert.equal((await call('createInvoiceDraft', draft('SV-b', ['v1']))).draftNumber, 1);
});
test('server: en frigivet reference kan aldrig bruges igen; frigivelse kræver, at e-conomic er tom (eller at fakturaen er bogført ved kreditering)', async () => {
  const rest = fakeRest(); const call = serve(rest); const rel = (reference, reason) => call('releaseReference', { reference, reason });
  await call('createInvoiceDraft', draft('SV-a', ['v1'])); assert.equal((await rel('SV-a', 'annulleret')).state, 'exists'); assert.equal((await rel('SV-a', 'krediteret')).state, 'missing');
  const n = rest.book(1); assert.equal((await rel('SV-a', 'erstattet')).invoiceNumber, n); assert.equal((await rel('SV-a', 'krediteret')).released, true);
  assert.deepEqual(await call('createInvoiceDraft', draft('SV-a', ['v1'])), { state: 'released', reason: 'krediteret' });
  assert.ok((await call('createInvoiceDraft', draft('SV-a2', ['v1']))).draftNumber);
  assert.equal((await rel('SV-ukendt', 'erstattet')).released, true); assert.equal((await call('createInvoiceDraft', draft('SV-ukendt', ['v7']))).state, 'released', 'et forsinket kald kan ikke genoplive referencen');
  await assert.rejects(rel('SV-a', 'andet'), /årsag/);
});

test('app: fejlet samlefaktura afløses, og den gamle reference spærres – en enhed med det gamle link kan ikke oprette den', async () => {
  const { db, rest, api, vs, ids } = group(3); rest.st.reject = 1;
  const [l1] = await S.approveAndBook(db, admin, ids.slice(0, 2), api, { perCustomer: true }); assert.equal(l1.status, 'fejl'); const old = clone(db);
  const [l2] = await S.approveAndBook(db, admin, ids, api, { perCustomer: true }); assert.equal(l2.status, 'kladde'); assert.equal(l1.status, 'erstattet');
  await S.retryInvoice(old, admin, l1.id, api); assert.equal(old.invoiceLinks[0].status, 'erstattet'); assert.deepEqual(perVisit(rest, db.invoiceLinks), Object.fromEntries(vs.map((v) => [v.id, 1])));
});
test('app: frigivelsen lykkedes på serveren, men svaret gik tabt → samme besøg får et nyt link og præcis én kladde', async () => {
  const { db, rest, call, api, ids } = group(1); rest.st.reject = 1; const [l1] = await S.approveAndBook(db, admin, ids, api); assert.equal(l1.status, 'fejl');
  await call('releaseReference', { reference: 'SV-' + l1.id, reason: 'erstattet' }); const [l2] = await S.approveAndBook(db, admin, ids, api);
  assert.equal(l1.status, 'erstattet'); assert.notEqual(l2.id, l1.id); assert.equal(l2.status, 'kladde'); assert.equal(inEco(rest).length, 1);
});
test('app: krediteret og frigivet på en anden enhed → et gammelt link her fakturerer ikke automatisk igen', async () => {
  const { db, rest, api, v, ids } = group(1, { autoBook: true }); const [l] = await S.approveAndBook(db, admin, ids, api); assert.equal(l.status, 'bogført');
  const b = clone(db); Object.assign(b.invoiceLinks[0], { status: 'fejl', invoiceNumber: undefined }); await S.markCredited(db, admin, l.id, { release: true, economic: api });
  delete rest.st.booked[l.invoiceNumber]; // så B ikke finder den via referencen
  await S.autoInvoice(b, admin, api, { from: '2000-01-01', nowMs: later(b, v, 30) }); assert.equal(b.invoiceLinks[0].status, 'krediteret'); assert.equal(inEco(rest).length, 0);
});
test('app: kreditering frigives først, når serveren har bekræftet det', async () => {
  const { db, api, rest, ids } = group(1, { autoBook: true }); const [l] = await S.approveAndBook(db, admin, ids, api); delete rest.st.booked[l.invoiceNumber];
  await assert.rejects(S.markCredited(db, admin, l.id, { release: true, economic: api }), /findes ikke som bogført/); assert.equal(l.status, 'bogført');
});

test('invariant, to enheder: samtidige og overlappende faktureringer, tabte svar, slettede kladder, kreditering og forsinket synk → aldrig to levende fakturaer for et besøg, og intet besøg glemmes', async () => {
  let conflicts = 0, busy = 0;
  for (let seed = 1; seed <= 60; seed++) {
    let x = seed * 6271; const rnd = (n) => (x = (x * 48271) % 2147483647) % n;
    const { db, rest, call } = setup({ autoBook: seed % 2 === 0 }); let bad = true;
    const api = () => new EconomicApi(async (op, p) => { const k = bad ? rnd(8) : 9; if (k === 0) throw new Error('e-conomic 503'); const r = await call(op, p); if (r?.state === 'conflict') conflicts++; if (r?.state === 'busy') busy++; if (k === 1) throw new Error('timeout'); return r; }, db.settings.economic);
    const cid = db.visits.find((v) => v.status === 'planlagt').customerId; const vs = db.visits.filter((v) => v.status === 'planlagt').sort((p, q) => (q.customerId === cid) - (p.customerId === cid)).slice(0, 6); vs.forEach((v) => done(db, v));
    const dev = [{ db, api: api() }, { db: clone(db), api: api() }]; let t = later(db, vs[0], 10);
    const sync = () => { const [A, B] = dev.map((d) => d.db); // begge retninger, som SyncEngine fletter
      for (const L of [...A.invoiceLinks, ...B.invoiceLinks]) { const a = A.invoiceLinks.find((l) => l.id === L.id), b = B.invoiceLinks.find((l) => l.id === L.id);
        if (!a) { A.invoiceLinks.push(clone(b)); continue; } if (!b) { B.invoiceLinks.push(clone(a)); continue; }
        const m = SY.resolveConflict({ kind: 'invoice', id: L.id, data: clone(a) }, { kind: 'invoice', id: L.id, data: clone(b) }); const d = m.take === 'server' ? b : m.data;
        A.invoiceLinks[A.invoiceLinks.indexOf(a)] = clone(d); B.invoiceLinks[B.invoiceLinks.indexOf(b)] = clone(d); }
      for (const k of A.customers) { const o = B.customers.find((c) => c.id === k.id); const w = k.economicSynced ? k : o; for (const c of [k, o]) if (w.economicSynced) Object.assign(c, { economicNumber: w.economicNumber, economicSynced: true }); } };
    const quiet = async (f) => { try { await f(); } catch {} };
    const step = async (d) => { const act = bad ? rnd(8) : 0; const pick = (s) => { const ls = d.db.invoiceLinks.filter((l) => l.status === s); return ls[rnd(Math.max(1, ls.length))]; };
      if (act <= 1) await quiet(() => S.autoInvoice(d.db, admin, d.api, { from: '2000-01-01', nowMs: t }));
      if (act >= 2 && act <= 4) await quiet(() => S.approveAndBook(d.db, admin, D.invoiceQueue(d.db.visits, d.db.invoiceLinks).map((v) => v.id).slice(rnd(2), 2 + rnd(4)), d.api, { perCustomer: rnd(4) > 0 }));
      if (act === 5) await quiet(() => S.syncPayments(d.db, d.api, admin));
      if (act === 6) { const l = pick('kladde'); if (l) { delete rest.st.drafts[l.draftNumber]; await quiet(() => S.releaseDraft(d.db, admin, l.id, d.api)); } }
      if (act === 7) { const l = pick('bogført'); if (l) await quiet(() => S.markCredited(d.db, admin, l.id, { release: true, economic: d.api })); } };
    for (let i = 0; i < 24; i++) {
      bad = i < 16; t += bad ? 3 * 60e3 : 11 * 60e3; rest.st.now = t; if (rnd(4) === 0) rest.st.idem.clear(); if (bad && rnd(5) === 0) rest.st.lose['POST/invoices/drafts'] = 1; if (!bad) rest.st.lose = {};
      if (rnd(5) === 0 && Object.keys(rest.st.drafts).length) rest.book(Object.keys(rest.st.drafts)[0]);
      await Promise.all(dev.map(step)); if (!bad || rnd(3) === 0) sync();
      const n = perVisit(rest, dev.flatMap((d) => d.db.invoiceLinks)); assert.ok(Object.values(n).every((k) => k === 1), `frø ${seed}, trin ${i}: ${JSON.stringify(n)}`);
    }
    for (const d of dev) for (const l of d.db.invoiceLinks) if (l.status === 'fejl') { l.attempts = 0; l.lastTry = 0; } // Jim trykker "prøv igen"
    for (let i = 0; i < 3; i++) { t += 11 * 60e3; rest.st.now = t; for (const d of dev) { await S.syncPayments(d.db, d.api, admin); await S.approveAndBook(d.db, admin, D.invoiceQueue(d.db.visits, d.db.invoiceLinks).filter((v) => !D.releasedVisits(d.db.invoiceLinks).has(v.id)).map((v) => v.id), d.api); sync(); } }
    const n = perVisit(rest, dev.flatMap((d) => d.db.invoiceLinks)); assert.ok(Object.values(n).every((k) => k === 1), `frø ${seed}: ${JSON.stringify(n)}`);
    const free = D.releasedVisits(db.invoiceLinks); const lost = vs.filter((v) => !n[v.id] && !free.has(v.id) && !db.invoiceLinks.some((l) => l.visitIds.includes(v.id) && l.status !== 'erstattet')); assert.deepEqual(lost.map((v) => v.id), [], `frø ${seed}: glemt besøg`);
  }
  assert.ok(conflicts > 20 && busy > 20, `testen skal ramme låsen (${conflicts} konflikter, ${busy} optaget)`);
});

test('createInvoiceDraft oplyser, om dokumentet blev oprettet nu eller fandtes i forvejen', async () => {
  const rest = fakeRest(); const call = serve(rest); const go = (i) => call('createInvoiceDraft', draft('SV-f', ['v1'], { idem: i }));
  assert.equal((await go('1')).found, false); assert.equal((await go('2')).found, true); rest.book(1); const b = await go('3'); assert.deepEqual([b.invoiceNumber, b.found], [100, true]);
});

test('en app fra før #163 kan oprette nye kladder, men får ikke et dokument, der fandtes i forvejen – og låsen slippes', async () => {
  const rest = fakeRest(); const call = serve(rest); const old = (i) => call('createInvoiceDraft', draft('SV-g', ['v1'], { idem: i, knowsFound: undefined }));
  assert.equal((await old('1')).draftNumber, 1); await assert.rejects(old('2'), /Opdatér appen/); rest.book(1); await assert.rejects(old('3'), /Opdatér appen/); assert.equal(inEco(rest).length, 1);
  assert.equal((await call('createInvoiceDraft', draft('SV-g', ['v1'], { idem: '4' }))).found, true, 'en opdateret app kan fortsætte straks');
});
