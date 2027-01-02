// Appen må kun tale med det regnskab, den er bekræftet til. Kun syntetiske data; serverfunktionens rigtige kildetekst mod en falsk e-conomic (aftale 1).
import test from 'node:test'; import assert from 'node:assert/strict';
import * as S from '../js/services.js'; import * as SY from '../js/sync.js'; import { EconomicApi } from '../js/adapters.js'; import { freshDb } from '../js/seed.js';
import { admin, cfg, setup, done, fakeRest, serve } from './helpers/economic-server.mjs';
/** Som hos Jim: nøglen er skiftet til det rigtige regnskab (1), men opsætning, kundenumre og fakturaer er fra prøveregnskabet. */
function jim() { const t = setup({ confirmedAgreement: undefined, agreementNumber: '1', autoFrom: '2026-11-02T00:00:00Z' }); delete t.db.settings.economic.confirmedAgreement;
  Object.assign(t.c, { economicNumber: 55, economicSynced: true }); t.db.invoiceLinks = [{ id: 'gammel', idempotencyKey: 'g', customerId: t.c.id, visitIds: ['væk'], status: 'kladde', draftNumber: 9, createdAt: '2026-11-03T00:00:00Z', attempts: 1 }]; return t; }
const choose = (db) => { Object.assign(db.settings.economic, { layout: 21, paymentTerms: 1, vatZone: 1, customerGroup: 1, product: '1', enabled: true, autoFrom: '2027-01-02T00:00:00Z' }); db.settings.economic.invoiceFrom = db.settings.economic.autoFrom; delete db.settings.economic.setInvoiceFrom; };

test('server: alt andet end forbindelsestest og lister afvises uden det rigtige aftalenummer – også fra en app før #164', async () => {
  const rest = fakeRest(); const call = serve(rest); const p = { reference: 'SV-a', visitIds: ['v'], customerNumber: 1, number: 1, name: 'x', customer: { id: 'c', name: 'x' }, settings: cfg, lines: [{ description: 'x', quantity: 1, unitNetPrice: 1 }], draftNumber: 1, numbers: [1], reason: 'erstattet', idem: 'i', knowsFound: true };
  for (const op of ['findCustomer', 'createCustomer', 'updateCustomer', 'patchCustomer', 'upsertCustomer', 'createDraft', 'createInvoiceDraft', 'releaseReference', 'book', 'findBooked', 'findDraft', 'status', 'payment']) for (const [agreement, re] of [[undefined, /ikke bekræftet/], [null, /ikke bekræftet/], ['', /ikke bekræftet/], ['2', /aftale 1, men appen er sat op til aftale 2/]]) await assert.rejects(call(op, { ...p, agreement }), re, `${op} ${agreement}`);
  assert.equal(rest.writes().length, 0); assert.equal(rest.lock.refs.size, 0, 'heller ingen reservation'); assert.equal((await call('ping', { agreement: undefined })).agreementNumber, 1);
});

test('gammel opsætning med ny nøgle: intet når e-conomic, før der er ryddet; derefter virker alt med ny startdato', async () => {
  const t = jim(); assert.deepEqual(S.economicLeftovers(t.db), { links: 1, customers: 1 }); assert.equal(S.confirmAgreement(t.db, 1), false, 'bekræftes ikke af sig selv');
  done(t.db, t.v); const [l] = await S.approveInvoices(t.db, admin, [t.v.id], t.api); assert.equal(l.status, 'fejl'); assert.match(l.error, /ikke bekræftet/); assert.equal(t.rest.writes().length, 0);
  const before = JSON.stringify([t.db.visits, t.db.agreements, t.db.addresses]); assert.deepEqual(S.switchEconomicAgreement(t.db, admin, 1), { links: 2, customers: 1 }); assert.equal(JSON.stringify([t.db.visits, t.db.agreements, t.db.addresses]), before); assert.equal(S.economicLeftovers(t.db), null);
  const e = t.db.settings.economic; assert.deepEqual([e.enabled, e.autoBook, e.confirmedAgreement, e.setInvoiceFrom, e.autoFrom, t.c.economicNumber], [false, false, '1', true, null, undefined]); choose(t.db);
  await assert.rejects(t.api.findBooked('SV-x'), /ændret undervejs/); const api = new EconomicApi(t.call, e); const [n] = await S.approveInvoices(t.db, admin, [t.v.id], api); assert.equal(n.status, 'kladde', n.error); assert.deepEqual([n.agreement, t.c.economicAgreement], ['1', '1']); assert.equal(S.economicLeftovers(t.db), null);
});

test('i drift røres rigtige fakturaer og koblinger ikke: kun det, der hører til et andet regnskab, ryddes, og opsætningen beholdes', async () => {
  const t = setup(); done(t.db, t.v); const [l] = await S.approveInvoices(t.db, admin, [t.v.id], t.api); assert.equal(l.status, 'kladde', l.error); t.db.settings.economic.invoiceFrom = '2026-01-01T00:00:00Z';
  const c2 = t.db.customers.find((x) => x !== t.c); Object.assign(c2, { economicNumber: 7, economicSynced: true, economicAgreement: '2' }); t.db.invoiceLinks.push({ id: 'øve', visitIds: [], status: 'bogført' }); assert.deepEqual(S.economicLeftovers(t.db), { links: 1, customers: 1 }, 'opdages også med skæringsdato');
  const set = JSON.stringify(t.db.settings.economic), cl = JSON.stringify([l, t.c]); assert.deepEqual(S.switchEconomicAgreement(t.db, admin, 1), { links: 1, customers: 1 }); assert.equal(JSON.stringify(t.db.settings.economic), set); assert.equal(JSON.stringify([l, t.c]), cl); assert.equal(c2.economicNumber, undefined);
  assert.deepEqual(S.switchEconomicAgreement(t.db, admin, 1), { links: 0, customers: 0 }, 'igen: intet sker');
  const u = setup({ confirmedAgreement: undefined, enabled: false }); u.db.invoiceLinks = []; for (const c of u.db.customers) { delete c.economicNumber; delete c.economicSynced; } assert.equal(S.confirmAgreement(u.db, 1), true, 'helt ny opsætning bekræftes uden videre'); assert.deepEqual([u.db.settings.economic.confirmedAgreement, u.db.settings.economic.setInvoiceFrom], ['1', true]);
});

test('to enheder: A rydder, mens B har gamle data og egne ændringer – B kan intet sende før synk, og gamle numre, der dukker op igen, opdages', async () => {
  const backend = new SY.MemoryBackend().as('admin'); const eng = () => new SY.SyncEngine({ backend, state: { orgId: 'o' }, role: 'admin' }); const A = eng(), B = eng();
  const t = jim(); const a = t.db; await A.sync(a); const b = freshDb(); await B.sync(b); const cb = () => b.customers.find((x) => x.id === t.c.id); const apiB = () => new EconomicApi(t.call, b.settings.economic); assert.equal(cb().economicNumber, 55);
  S.switchEconomicAgreement(a, admin, 1); choose(a); await A.sync(a);
  // B er ikke synket: automatik, fakturering, status og fortrydelse afvises af serveren
  done(b, t.v); const from = '2026-01-01T00:00:00Z'; await S.autoInvoice(b, admin, apiB(), { from, nowMs: Date.now() + 36e5 }); await S.approveInvoices(b, admin, [t.v.id], apiB()).catch(() => {}); await S.syncPayments(b, apiB(), admin).catch(() => {});
  await assert.rejects(S.linkCustomer(b, admin, t.c.id, { create: true }, apiB()), /ikke bekræftet/); assert.equal(t.rest.writes().length, 0); assert.equal(t.rest.lock.refs.size, 0);
  cb().phone = '11223344'; await B.sync(b); await A.sync(a); await B.sync(b); // B's ændring af kunden kan bringe det gamle nummer tilbage
  for (const d of [a, b]) { assert.equal(d.settings.economic.confirmedAgreement, '1'); const c = d.customers.find((x) => x.id === t.c.id); const left = S.economicLeftovers(d); assert.equal(!!left, !!(c.economicNumber || d.invoiceLinks.some((l) => !l.archived && l.agreement !== '1')), 'rester opdages på begge enheder'); }
  S.switchEconomicAgreement(a, admin, 1); await A.sync(a); await B.sync(b); for (const d of [a, b]) { assert.equal(S.economicLeftovers(d), null); assert.equal(d.settings.economic.enabled, true, 'opsætningen er ikke nulstillet'); }
  const [l] = await S.approveInvoices(b, admin, [t.v.id], apiB()); assert.equal(l.status, 'kladde', l.error); assert.equal(Object.keys(t.rest.st.drafts).length, 1); assert.notEqual(cb().economicNumber, 55);
});

test('nøglen skiftes igen: fortrydelse og fakturering mod det forkerte regnskab ændrer hverken e-conomic eller reservationer', async () => {
  const t = setup({ confirmedAgreement: '2' }); done(t.db, t.v); const locks = []; const api = new EconomicApi(t.call, t.db.settings.economic, { call: async (fn, a) => { locks.push(fn); return t.rest.lock[fn](a); }, visit: async () => null });
  await assert.rejects(S.undoReserved(t.db, admin, t.v.id, { economic: api, send: async () => true }), /aftale 1, men appen er sat op til aftale 2/); assert.deepEqual(locks, []); assert.notEqual(t.db.visits.find((v) => v.id === t.v.id).status, 'planlagt');
});

test('et kundenummer fra et andet regnskab bruges aldrig, heller ikke hvis en anden kunde har nummeret i det rigtige', async () => {
  const t = setup(); t.rest.st.customers[7] = { customerNumber: 7, name: 'En helt anden' }; Object.assign(t.c, { economicNumber: 7, economicSynced: true, economicAgreement: '2' }); done(t.db, t.v);
  const [l] = await S.approveInvoices(t.db, admin, [t.v.id], t.api); assert.equal(l.status, 'kladde', l.error); const d = Object.values(t.rest.st.drafts)[0]; assert.notEqual(d.customer.customerNumber, 7); assert.equal(t.c.economicNumber, d.customer.customerNumber); assert.equal(t.c.economicAgreement, '1');
});

const withLock = (t, call = t.call) => { const used = []; return { used, api: new EconomicApi(call, t.db.settings.economic, { call: async (fn, a) => { used.push(fn); return t.rest.lock[fn](a); }, visit: async () => null }) }; };

test('fortryd uden bekræftet regnskab, eller fra en app før #164, rører hverken databasens lås eller registreringen', async () => {
  const undo = (t, api) => S.undoReserved(t.db, admin, t.v.id, { economic: api, send: async () => true }); const status = (t) => t.db.visits.find((v) => v.id === t.v.id).status;
  for (const confirmedAgreement of [undefined, null, '']) { const t = setup({ confirmedAgreement }); done(t.db, t.v); const { used, api } = withLock(t); await assert.rejects(undo(t, api), /ikke bekræftet/); assert.deepEqual(used, []); assert.equal(status(t), 'udfoert'); }
  const old = setup(); done(old.db, old.v); const { used, api } = withLock(old, (op, p) => { const { app, agreement, ...rest } = p; return old.call(op, { ...rest, app: undefined, agreement: undefined }); }); await assert.rejects(undo(old, api), /for gammel/); assert.deepEqual(used, []); assert.equal(status(old), 'udfoert');
  for (const app of [undefined, null, 0, 163, 164, 'x']) for (const op of ['ping', 'options', 'book', 'createInvoiceDraft']) await assert.rejects(old.call(op, { app }), /for gammel/);
  const ok = setup(); done(ok.db, ok.v); const l = withLock(ok); await undo(ok, l.api); assert.equal(status(ok), 'planlagt'); assert.ok(l.used.includes('invoice_reserve'), 'kontrol: med det rigtige regnskab virker det');
});

test('opsætningen skifter midt i en handling (synk): resten sendes ikke, og det, der nåede med, mærkes med det regnskab, handlingen begyndte i', async () => {
  for (const at of ['findBooked', 'findDraft', 'findCustomer', 'createCustomer', 'createInvoiceDraft']) { const t = setup(); done(t.db, t.v); const ops = []; const real = t.call;
    const api = new EconomicApi(async (op, p) => { ops.push([op, p.agreement]); const r = await real(op, p); if (op === at) t.db.settings.economic.confirmedAgreement = '2'; return r; }, t.db.settings.economic);
    const [l] = await S.approveInvoices(t.db, admin, [t.v.id], api); assert.equal(ops.at(-1)[0], at, 'intet kald efter skiftet'); assert.ok(ops.every(([, a]) => a === '1')); assert.equal(l.agreement, '1');
    if (at === 'createInvoiceDraft') assert.equal(l.status, 'kladde'); else { assert.equal(l.status, 'fejl'); assert.match(l.error, /ændret undervejs/); assert.equal(Object.keys(t.rest.st.drafts).length, 0); }
    if (t.c.economicNumber && t.c.economicSynced) assert.equal(t.c.economicAgreement, '1'); assert.ok(S.economicLeftovers(t.db), 'hører ikke til det nye regnskab og spærrer'); }
});
