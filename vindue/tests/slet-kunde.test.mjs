// Slet kunde og udtræk af kundens data (#118 punkt 2). Kun syntetiske data: alt om kunden indeholder "hemmelig" eller 20991199.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as SY from '../js/sync.js';
import * as E from '../js/erase.js';
import { restoreBackup } from '../js/restore.js';
import { seedDb, freshDb } from '../js/seed.js';

const T = '2027-01-08'; const admin = { id: 'u1', role: 'admin', employeeId: 'e1' }; const clone = (x) => structuredClone(x);
const LEAK = /hemmelig|20\s?99\s?11\s?99/i; const clean = (x, why) => { const t = JSON.stringify(x); const m = t.match(LEAK); assert.ok(!m, `${why || ''} rest: …${m && t.slice(Math.max(0, m.index - 80), m.index + 40)}`); };
const reg = (db, v, over = {}) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'op-' + v.id, note: 'Hemmelig nøgle', extras: [{ text: 'Hemmelig trappe', price: 100, min: 5 }], ...over });
const bill = (db, v, over = {}) => { db.invoiceLinks.push({ id: 'inv_' + v.id, idempotencyKey: 'k' + v.id, customerId: v.customerId, visitIds: [v.id], status: 'bogført', invoiceNumber: 77, total: 328, payment: 'betalt', ...over }); };
/** En kunde med persondata alle de steder, appen kan gemme dem – og et felt, koden ikke kender. */
function setup() {
  const db = seedDb(T); db.invoiceLinks = []; db.settings.realData = true; const v = db.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt'); const c = db.customers.find((x) => x.id === v.customerId); const id = c.id; const a = db.addresses.find((x) => x.id === v.addressId);
  Object.assign(c, { name: 'Hemmelig Person', phone: '20 99 11 99', landline: '20991199', email: 'x@hemmelig.example', cvr: 'hemmelig-cvr', contact: 'Hemmelig Kontakt', notes: 'hemmelig', billing: { name: 'Hemmelig Betaler', address: 'Hemmeligvej 9', zipCity: '9870 Sindal' }, rememberNext: 'Hemmelig husk', nytFelt: 'hemmelig', economicNumber: 55, economicSynced: true });
  Object.assign(a, { street: 'Hemmeligvej 1, 9870 Sindal', access: 'hemmelig kode', obs: 'hemmelig obs', photos: ['data:hemmelig'], billing: 'hemmelig' }); db.agreements.filter((x) => x.customerId === id).forEach((x) => Object.assign(x, { service: 'Hemmelig opgave', invoiceText: 'hemmelig' }));
  reg(db, v); S.audit(db, 'u1', 'address.edit', a.id, { from: 'Hemmeligvej 0', to: a.street }); S.audit(db, 'u1', 'text.removePhrase', '-', { phrase: 'ring til Hemmelig Person på 20 99 11 99' });
  const nx = db.visits.find((x) => x.customerId === id && x.status === 'planlagt'); db.vdraft = { [nx.id]: { note: 'hemmelig' } }; nx.flag = { note: 'hemmelig' };
  db.customerNotes = [{ id: 'n1', customerId: id, text: 'hemmelig' }, { id: 'n2', customerId: null, carryNo: c.customerNo, carryName: 'x', text: 'hemmelig' }];
  db.smsMessages.push({ id: 's1', customerId: id, text: 'hemmelig' }, { id: 's2', customerId: null, phone: '+4520991199', text: 'hemmelig' });
  Object.assign(db.settings, { flagOk: [`f:${c.customerNo}|x`, 'f:Anden|x'], carryObs: [{ no: c.customerNo, name: 'Hemmelig Person', obs: 'hemmelig' }] });
  db.imports = [{ batchId: 'b', issues: [{ line: 1, msg: 'Hemmelig Person, Hemmeligvej 1: tjek pris' }, { line: 2, msg: 'Anden kunde' }] }];
  S.auditSyncConflict(db, 'u1', { kind: 'customer', id, take: 'local', note: 'x', local: clone(c), server: clone(c) }); S.auditSyncConflict(db, 'u1', { kind: 'visit', id: v.id, take: 'local', note: 'x', local: clone(db.visits.find((x) => x.id === v.id)), server: null });
  return { db, id, v, c, now: (d = db) => d.visits.find((x) => x.id === v.id) };
}

test('Slet kunde: intet om kunden er tilbage noget sted – heller ikke i et felt, koden ikke kender; andre kunder er urørte', () => {
  const { db, id, v } = setup(); bill(db, v, { error: 'Fejl for Hemmelig Person' }); const other = (d) => JSON.stringify([d.customers.filter((x) => x.id !== id), d.addresses.filter((x) => x.customerId !== id), d.visits.filter((x) => x.customerId !== id), d.agreements.filter((x) => x.customerId !== id)]); const before = other(db);
  S.deleteCustomer(db, admin, id); clean(db); assert.equal(other(db), before); assert.deepEqual(db.settings.flagOk, ['f:Anden|x']); assert.equal(db.imports[0].issues[1].msg, 'Anden kunde');
  const s = JSON.stringify(db); assert.equal(E.eraseDeleted(db), false, 'gentagelse ændrer intet'); assert.equal(JSON.stringify(db), s);
});

test('Løn, omsætning og faktura er ens før og efter sletningen', () => {
  const { db, id, v, now } = setup(); bill(db, v); const t = (d) => [D.visitTotal(now(d)), now(d).completion.by, now(d).completion.at, now(d).status, now(d).plannedDate, now(d).split, JSON.stringify(D.commission(d.visits, { rates: {}, from: '2020-01-01', to: '2099-01-01' }))]; const b = t(clone(db)), l = clone(db.invoiceLinks);
  S.deleteCustomer(db, admin, id); assert.deepEqual(t(db), b); assert.deepEqual(db.invoiceLinks, l); assert.equal(db.customers.find((x) => x.id === id).economicNumber, 55); assert.ok(!db.visits.some((x) => x.customerId === id && x.status === 'planlagt'));
});

test('Spærret: ufaktureret arbejde og åben faktura; betaler for andre, ubetalt og frigivet arbejde er kun en advarsel', () => {
  const { db, id, v } = setup(); const before = JSON.stringify(db); assert.throws(() => S.deleteCustomer(db, admin, id), /ikke faktureret/); assert.equal(JSON.stringify(db), before, 'intet halvt slettet');
  assert.throws(() => S.deleteCustomer(db, { id: 'u2', role: 'medarbejder', employeeId: 'e2' }, id));
  for (const status of ['afventer', 'kladde', 'fejl', 'kobling']) { const d = clone(db); bill(d, v, { status }); assert.throws(() => S.deleteCustomer(d, admin, id), /ikke færdig/, status); assert.equal(E.deleteCheck(d, id).block.length, 1, status); }
  const p = clone(db); bill(p, v, { customerId: 'betaler', status: 'kladde' }); assert.throws(() => S.deleteCustomer(p, admin, id), /ikke færdig/, 'fakturaen går til en anden betaler');
  const k = clone(db); bill(k, v); const kid = k.customers.find((x) => x.id !== id); kid.billTo = id; assert.match(E.deleteCheck(k, id).warn[0], new RegExp(`betaler for ${kid.name}.*De får selv`)); S.deleteCustomer(k, admin, id); assert.equal(kid.billTo, undefined);
  const u = clone(db); bill(u, v, { payment: 'åben' }); assert.deepEqual([E.deleteCheck(u, id).block.length, E.deleteCheck(u, id).warn.length], [0, 1]);
  const r = clone(db); bill(r, v, { status: 'krediteret', released: true }); assert.deepEqual([E.deleteCheck(r, id).block.length, E.deleteCheck(r, id).warn.length], [0, 1]); S.deleteCustomer(r, admin, id);
});

test('To enheder: usendte ændringer på den anden giver ikke persondata tilbage – hverken på enhederne, på serveren eller i konfliktloggen', async () => {
  const server = new SY.MemoryBackend(); const eng = () => new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: 'o' }, role: 'admin', onConflict: (db, c) => S.auditSyncConflict(db, 'u1', c) });
  const { db: a, id, v } = setup(); bill(a, v); const A = eng(), B = eng(); const b = freshDb(); await A.sync(a); await B.sync(b); const get = (d) => d.customers.find((x) => x.id === id);
  get(b).name = 'Hemmelig Nyt Navn'; b.addresses.find((x) => x.customerId === id).street = 'Hemmelig Allé 4'; b.agreements.find((x) => x.customerId === id).active = true; b.customerNotes.find((x) => x.customerId === id).text = 'hemmelig rettet'; b.smsMessages.push({ id: 's9', customerId: id, text: 'hemmelig' }); b.visits.find((x) => x.customerId === id && x.status === 'planlagt').flag = { note: 'hemmelig 2' };
  S.deleteCustomer(a, admin, id); await A.sync(a); await B.sync(b); await A.sync(a); await B.sync(b);
  for (const [d, n] of [[a, 'A'], [b, 'B'], [A.s.conflicts, 'konflikter A'], [B.s.conflicts, 'konflikter B'], [await server.as('admin').pull('o', null), 'server']]) clean(d, n);
  assert.ok(get(a).deleted && get(b).deleted); assert.ok(!b.visits.some((x) => x.customerId === id && x.status === 'planlagt')); assert.ok(b.agreements.filter((x) => x.customerId === id).every((x) => !x.active));
  for (const [e, d] of [[A, a], [B, b]]) assert.deepEqual(await e.sync(d), { pushed: 0, pulled: 0 }, 'falder til ro');
});

test('Omvendt: kunden slettes på en enhed, der er bagud – sletningen vinder over den andens nyere rettelse', async () => {
  const server = new SY.MemoryBackend(); const eng = () => new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: 'o' }, role: 'admin', onConflict: (db, c) => S.auditSyncConflict(db, 'u1', c) });
  const { db: a, id, v } = setup(); bill(a, v); const A = eng(), B = eng(); const b = freshDb(); await A.sync(a); await B.sync(b);
  b.customers.find((x) => x.id === id).name = 'Hemmelig Nyt Navn'; await B.sync(b); S.deleteCustomer(a, admin, id); await A.sync(a); await B.sync(b); await A.sync(a);
  clean(a); clean(b); clean(await server.as('admin').pull('o', null), 'server'); assert.ok(b.customers.find((x) => x.id === id).deleted);
});

test('Forbindelsen ryger under sletningen, og en anden enhed retter kunden imens: sletningen vinder stadig', async () => {
  const server = new SY.MemoryBackend(); let down = false; const be = server.as('admin'); const flaky = { pull: (...x) => be.pull(...x), pushCas: (...x) => { if (down) throw new Error('net'); return be.pushCas(...x); } }; const eng = (backend) => new SY.SyncEngine({ backend, state: { orgId: 'o' }, role: 'admin', onConflict: (db, c) => S.auditSyncConflict(db, 'u1', c), now: () => Date.UTC(2026, 0, 1) + server.store.clock * 1000 }); // enhedens ur = testserverens
  const { db: a, id, v } = setup(); bill(a, v); const A = eng(flaky), B = eng(be), b = freshDb(); await A.sync(a); await B.sync(b);
  S.deleteCustomer(a, admin, id); down = true; await assert.rejects(() => A.sync(a)); b.customers.find((x) => x.id === id).name = 'Hemmelig Nyt Navn'; await B.sync(b); down = false; await A.sync(a); await B.sync(b);
  assert.ok(a.customers.find((x) => x.id === id).deleted); clean(a); clean(b); clean(await be.pull('o', null), 'server');
});

test('Arbejde fra en offline enhed efter sletningen: tabes ikke, kan ikke faktureres til "Slettet kunde", og kan fortrydes helt væk', async () => {
  const { db, id, v } = setup(); bill(db, v); const late = clone(db.visits.find((x) => x.customerId === id && x.status === 'planlagt')); S.deleteCustomer(db, admin, id);
  db.visits.push(D.completeVisit(late, { result: 'udfoert', opId: 'sen', by: 'e1', at: T + 'T10:00:00Z', note: 'hemmelig' }).visit); assert.equal(E.eraseDeleted(db), true); clean(db); assert.ok(D.invoiceQueue(db.visits, db.invoiceLinks).some((x) => x.id === late.id));
  await assert.rejects(() => S.approveInvoices(db, admin, [late.id], { createDraft: () => assert.fail('må ikke kaldes') }), /Kunden er slettet/); assert.equal(db.invoiceLinks.length, 1);
  S.undoRegistration(db, admin, late.id); assert.ok(!db.visits.some((x) => x.id === late.id));
});

test('Gendannelse af en backup fra før sletningen henter intet tilbage – heller ikke i log, noter og importadvarsler', () => {
  const { db, id, v } = setup(); bill(db, v); const bk = clone(db); S.deleteCustomer(db, admin, id); const r = restoreBackup(db, bk); clean(r.db); assert.equal(r.kept.deleted, 1);
});

test('Kunde slettet med en ældre version af appen ryddes ved næste synk', () => {
  const { db, id, v } = setup(); bill(db, v); Object.assign(db.customers.find((x) => x.id === id), { name: 'Slettet kunde', phone: '', email: '', notes: '', deleted: true }); db.imports = []; db.audit = []; db.settings.flagOk = []; db.settings.carryObs = []; db.customerNotes.pop(); db.smsMessages = []; db.invoiceLinks = [];
  assert.equal(E.eraseDeleted(db), true); clean(db);
});

test('Udtræk: alt om kunden er med, og intet om andre kunder', () => {
  const { db, id, v, c } = setup(); const o = db.visits.find((x) => x.customerId !== id); Object.assign(db.customers.find((x) => x.id === o.customerId), { name: 'Fremmed Navn' }); bill(db, v, { customerId: o.customerId, visitIds: [v.id, o.id], total: 999 });
  const x = E.exportCustomer(db, id); for (const [k, n] of [['notes', 2], ['sms', 2], ['carried', 1], ['invoiceLinks', 1]]) assert.equal(x[k].length, n, k); assert.equal(Object.keys(x.drafts).length, 1); assert.equal(x.customer, c); assert.ok(x.log.some((l) => l.action === 'address.edit')); assert.ok(x.log.some((l) => l.action === 'sync.conflict'));
  const t = JSON.stringify(x); assert.ok(!t.includes('Fremmed')); assert.ok(!t.includes(o.id)); assert.ok(!t.includes('999')); assert.ok(!t.includes(o.customerId));
});

test('OBS, der er koblet på igen, kommer ikke tilbage på ventelisten fra en anden enhed', async () => {
  const server = new SY.MemoryBackend(); const eng = () => new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: 'o' }, role: 'admin' }); const a = seedDb(T), b = freshDb(), A = eng(), B = eng(); const c = a.customers[0];
  a.settings.carryObs = [{ no: c.customerNo, name: c.name, street: a.addresses.find((x) => x.customerId === c.id).street, obs: 'Løs hund' }]; await A.sync(a); await B.sync(b); S.relinkCarriedNotes(a); await A.sync(a); await B.sync(b); b.settings.stopMin = 3; await B.sync(b); await A.sync(a);
  assert.deepEqual([a.settings.carryObs, b.settings.carryObs], [[], []]);
});

test('Spærret, når en fortrudt registrering stadig er på en bogført faktura: advarslen må ikke forsvinde med kunden', () => {
  const { db, id, v } = setup(); S.undoRegistration(db, admin, v.id); bill(db, v); assert.match(E.deleteCheck(db, id).block.join(), /fortrudt besøg er stadig på en faktura/); assert.throws(() => S.deleteCustomer(db, admin, id));
  reg(db, db.visits.find((x) => x.id === v.id), { opId: 'ny' }); const l = db.invoiceLinks.at(-1); l.billed = { [v.id]: null }; assert.equal(E.deleteCheck(db, id).block.length, 1); S.confirmInvoice(db, admin, v.id); S.deleteCustomer(db, admin, id); clean(db); assert.deepEqual(D.undoneInvoiced(db.visits, db.invoiceLinks), [], 'bekræftelsen gælder også efter sletningen');
});
