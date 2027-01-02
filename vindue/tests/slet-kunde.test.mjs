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
  S.deleteCustomer(db, admin, id); assert.deepEqual(t(db), b); assert.deepEqual(db.invoiceLinks, l); assert.equal(db.customers.find((x) => x.id === id).economicNumber, undefined); assert.ok(!db.visits.some((x) => x.customerId === id && x.status === 'planlagt'));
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

test('Arbejde fra en offline enhed efter sletningen: tabes ikke, kan ikke faktureres til "Slettet kunde", og kan fortrydes, så kun et spor uden persondata er tilbage', async () => {
  const { db, id, v } = setup(); bill(db, v); const late = clone(db.visits.find((x) => x.customerId === id && x.status === 'planlagt')); S.deleteCustomer(db, admin, id);
  db.visits.push(D.completeVisit(late, { result: 'udfoert', opId: 'sen', by: 'e1', at: T + 'T10:00:00Z', note: 'hemmelig' }).visit); assert.equal(E.eraseDeleted(db), true); clean(db); assert.ok(D.invoiceQueue(db.visits, db.invoiceLinks).some((x) => x.id === late.id));
  await assert.rejects(() => S.approveInvoices(db, admin, [late.id], { createDraft: () => assert.fail('må ikke kaldes') }), /Kunden er slettet/); assert.equal(db.invoiceLinks.length, 1);
  S.undoRegistration(db, admin, late.id); const left = db.visits.find((x) => x.id === late.id); // kun et spor uden persondata: en anden enhed kan have afregnet lønnen for besøget (#153)
  assert.deepEqual([left.status, left.payOnly, left.service], ['aflyst', true, 'Udført arbejde']); clean(db); assert.ok(!D.invoiceQueue(db.visits, db.invoiceLinks).some((x) => x.id === late.id)); assert.equal(E.eraseDeleted(db), false, 'gentagelig');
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

/* ---- Fund i review af #131 ---- */
const twins = () => { const t = setup(); const o = t.db.customers.find((x) => x.id !== t.id && !x.deleted); o.name = t.c.name; // to navnebrødre med hvert sit nummer
  t.db.settings.carryObs = [{ no: t.c.customerNo, name: t.c.name, obs: 'min obs' }, { no: o.customerNo, name: o.name, obs: 'andens obs' }, { no: null, name: o.name, obs: 'uden nummer' }, { no: '999', name: o.name, obs: 'ukendt nummer' }];
  t.db.customerNotes = t.db.settings.carryObs.map((x, i) => ({ id: 'l' + i, customerId: null, carryNo: x.no, carryName: x.name, text: x.obs.replace('obs', 'note') })); return { ...t, o }; };
test('Navnebrødre: løse noter følger kundenummeret – i udtrækket og ved sletning; kan de ikke henføres sikkert, siges det', () => {
  const { db, id, v, c, o } = twins(); bill(db, v); const x = E.exportCustomer(db, id); assert.deepEqual(x.carried.map((y) => y.obs), ['min obs']); assert.deepEqual(x.notes.map((y) => y.text), ['min note']); assert.equal(x.uncertainLooseNotes, 4);
  assert.deepEqual(E.exportCustomer(db, o.id).carried.map((y) => y.obs), ['andens obs']); assert.match(E.deleteCheck(db, id).warn.join(), /4 løse noter.*samme navn/);
  S.deleteCustomer(db, admin, id); assert.deepEqual(db.settings.carryObs.map((y) => y.obs), ['andens obs', 'uden nummer', 'ukendt nummer']); assert.equal(db.customerNotes.length, 3);
  const u = setup(); u.db.settings.carryObs = [{ no: null, name: u.c.name, obs: 'kun navn' }]; assert.equal(E.exportCustomer(u.db, u.id).carried.length, 1, 'entydigt navn uden nummer'); assert.equal(E.exportCustomer(u.db, u.id).uncertainLooseNotes, undefined);
});
test('Udtræk: importadvarsler om kunden er med – uden andre kunders navne, og ikke når de kan gælde en navnebror', () => {
  const { db, id, c } = setup(); const o = db.customers.find((x) => x.id !== id && !x.deleted); o.name = 'Fremmed Navn';
  db.imports[0].issues.push({ line: 3, msg: `"${c.name}" koblet til "Fremmed Navn" på adressen` }, { line: 4, msg: 'Fremmed Navn: ingen aftaler' });
  let x = E.exportCustomer(db, id).importIssues; assert.deepEqual(x.map((i) => i.line), [1, 3]); assert.ok(!JSON.stringify(x).includes('Fremmed'));
  o.name = c.name; x = E.exportCustomer(db, id).importIssues; assert.deepEqual(x.map((i) => i.line), [1], 'kun den med kundens egen adresse');
});
test('En enhed, der var offline under sletningen, sender ikke løse noter, flueben eller importadvarsler tilbage', async () => {
  const server = new SY.MemoryBackend(); const eng = () => new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: 'o' }, role: 'admin', onConflict: (db, c) => S.auditSyncConflict(db, 'u1', c) });
  const { db: a, id, v } = setup(); bill(a, v); a.settings.flagOk.push('f:Hemmelig Person|x'); const A = eng(), B = eng(); const b = freshDb(); await A.sync(a); await B.sync(b);
  b.settings.stopMin = 9; b.imports[0].issues[1].done = true; S.deleteCustomer(a, admin, id); await A.sync(a); await B.sync(b); await A.sync(a); await B.sync(b);
  for (const [d, n] of [[a, 'A'], [b, 'B'], [A.s.conflicts, 'konflikter A'], [B.s.conflicts, 'konflikter B'], [await server.as('admin').pull('o', null), 'server']]) clean(d, n);
  assert.equal(a.settings.stopMin, 9); assert.equal(a.imports[0].issues[1].done, true); await A.sync(a); await B.sync(b); for (const [e, d] of [[A, a], [B, b]]) assert.deepEqual(await e.sync(d), { pushed: 0, pulled: 0 });
});
test('Enhedens egen konfliktliste ryddes straks ved sletningen, også uden net', () => {
  const { db, id, v, c } = setup(); bill(db, v); const side = { settings: clone(db.settings) }; const list = [{ kind: 'customer', id, local: clone(c), server: clone(c) }, { kind: 'settings', id: 'x', local: side, server: clone(side) }, { kind: 'import', id: 'b', local: clone(db.imports[0]), server: clone(db.imports[0]) }];
  S.deleteCustomer(db, admin, id, { conflicts: list }); clean(list); clean(db);
});
test('e-conomics kundenummer gemmes ikke på en slettet kunde, og et gammelt fejlet link kan ikke oprette "Slettet kunde" i e-conomic', async () => {
  const { db, id, v } = setup(); bill(db, v); S.deleteCustomer(db, admin, id); assert.equal(db.customers.find((x) => x.id === id).economicNumber, undefined);
  const l = db.invoiceLinks[0]; Object.assign(l, { status: 'fejl', invoiceNumber: undefined, attempts: 1 }); const no = () => assert.fail('må ikke kaldes'); await S.retryInvoice(db, admin, l.id, { findCustomer: no, createCustomer: no, createDraftInvoice: no }); assert.equal(l.status, 'fejl'); assert.match(l.error, /slettet/);
});
test('Slettet med en ældre version: første synk ændrer hverken løn, omsætning eller fakturalinks, heller ikke for ufaktureret arbejde', async () => {
  for (const billed of [true, false]) { const { db, id, v } = setup(); if (billed) bill(db, v); Object.assign(db.customers.find((x) => x.id === id), { name: 'Slettet kunde', phone: '', email: '', notes: '', deleted: true });
    const sums = () => clone([D.commission(db.visits, { from: '2026-01-01', to: '2027-12-31' }), db.visits.filter((x) => x.status === 'udfoert').map((x) => [x.id, D.visitTotal(x), x.durationMin, x.completion.at, x.completion.by, x.split]), db.invoiceLinks, D.invoiceQueue(db.visits, db.invoiceLinks).map((x) => x.id)]);
    const before = sums(); const e = new SY.SyncEngine({ backend: new SY.MemoryBackend().as('admin'), state: { orgId: 'o' }, role: 'admin' }); await e.sync(db); assert.deepEqual(sums(), before); assert.equal(db.customers.find((x) => x.id === id).cvr, undefined); }
});

/** To opdaterede enheder med løse noter om X (slettes på A) og Y (kobles på B, mens B er offline). Urene er rigtige, og B handler sidst. */
async function looseTwo() {
  const server = new SY.MemoryBackend(); const eng = () => new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: 'o' }, role: 'admin', onConflict: (db, c) => S.auditSyncConflict(db, 'u1', c) });
  const { db: a, id, v, c } = setup(); bill(a, v); const y = a.customers.find((x) => x.id !== id); const street = (d, k) => d.addresses.find((x) => x.customerId === k).street;
  a.settings.carryObs = [{ no: c.customerNo, name: c.name, obs: 'hemmelig', street: 'ukendt' }, { no: y.customerNo, name: y.name, street: street(a, y.id), obs: 'Y-obs' }, { no: '999', name: 'Ukendt', obs: 'Z-obs' }]; a.settings.flagOk = [`f:${c.customerNo}|hemmelig`, 'f:Anden|x'];
  const A = eng(), B = eng(); const b = freshDb(); await A.sync(a); await B.sync(b); const wait = () => new Promise((r) => setTimeout(r, 5));
  return { server, eng, a, b, A, B, id, y, wait };
}
const obsOf = (d) => d.settings.carryObs.map((x) => x.obs).sort();

test('Løs note om Y kobles på en offline enhed efter sletningen af X: X kommer ikke tilbage, og Y bliver ikke glemt – begge synkretninger', async () => {
  for (const order of ['A først', 'B først']) {
    const { server, eng, a, b, A, B, id, y, wait } = await looseTwo();
    S.deleteCustomer(a, admin, id); if (order === 'A først') await A.sync(a); await wait();
    b.customers.find((x) => x.id === id).customerNo = 'skiftet'; b.customers.find((x) => x.id === id).name = 'Hemmelig Nyt'; // X's note kan ikke kobles på B, så den står der stadig
    S.relinkCarriedNotes(b); assert.deepEqual(obsOf(b), ['Z-obs', 'hemmelig']); b.settings.flagOk.push('f:Ny|x');
    for (const [e, d] of order === 'A først' ? [[B, b], [A, a], [B, b]] : [[B, b], [A, a], [B, b], [A, a]]) await e.sync(d);
    const c = freshDb(); await eng().sync(c); // ny indlæsning fra serveren
    for (const [d, n] of [[a, 'A'], [b, 'B'], [c, 'ny enhed'], [A.s.conflicts, 'konflikter A'], [B.s.conflicts, 'konflikter B'], [await server.as('admin').pull('o', null), 'server']]) clean(d, `${order}, ${n}`);
    for (const d of [a, b, c]) { assert.deepEqual(obsOf(d), ['Z-obs'], order); assert.deepEqual([...d.settings.flagOk].sort(), ['f:Anden|x', 'f:Ny|x'], order); assert.match(d.addresses.find((x) => x.customerId === y.id).obs, /Y-obs/, order); }
    for (const [e, d] of [[A, a], [B, b]]) assert.deepEqual(await e.sync(d), { pushed: 0, pulled: 0 }, 'falder til ro');
  }
});

test('Flueben, der er sat på en offline enhed, går ikke tabt, når en kunde slettes imens; kontrolsummen indeholder ingen tekst', async () => {
  const { a, b, A, B, id } = await looseTwo(); b.settings.flagOk.push('f:Ny|x'); b.settings.dblOk = ['s:Ny|x']; await new Promise((r) => setTimeout(r, 5)); S.deleteCustomer(a, admin, id); await A.sync(a); await B.sync(b); await A.sync(a); await B.sync(b);
  for (const d of [a, b]) { assert.deepEqual([...d.settings.flagOk].sort(), ['f:Anden|x', 'f:Ny|x']); assert.deepEqual(d.settings.dblOk, ['s:Ny|x']); assert.ok(d.settings.looseGone.length >= 2 && d.settings.looseGone.every((h) => /^[0-9a-z]{1,7}-[0-9a-z]{1,7}$/.test(h))); clean(d); }
});

test('Backup gendannes, efter at Y er koblet på: Y venter igen og overlever næste synk, X gør ikke, og Z står kun én gang', async () => {
  const { a, b, A, B, id } = await looseTwo(); const backup = clone(a); S.relinkCarriedNotes(a); S.deleteCustomer(a, admin, id); await A.sync(a); await B.sync(b);
  const r = restoreBackup(a, backup).db; b.settings.stopMin = 7; await B.sync(b); await A.sync(r); await B.sync(b); await A.sync(r);
  for (const d of [r, b]) { assert.deepEqual(obsOf(d), ['Y-obs', 'Z-obs']); clean(d); }
});

test('Samme OBS gemt igen ved en ny rydning forveksles ikke med den, der tidligere blev koblet på', async () => {
  const { a, b, A, B, y } = await looseTwo(); a.settings.carryObs = []; const adr = a.addresses.find((x) => x.customerId === y.id); adr.obs = 'Y-obs'; a.addresses.filter((x) => x !== adr).forEach((x) => { x.obs = ''; }); a.customers.forEach((x) => { x.rememberNext = ''; });
  const before = clone([a.customers, a.addresses]); S.clearCustomerData(a, admin); [a.customers, a.addresses] = clone(before); S.relinkCarriedNotes(a); assert.deepEqual(a.settings.carryObs, []); S.clearCustomerData(a, admin);
  b.settings.stopMin = 7; await B.sync(b); await A.sync(a); await B.sync(b); for (const d of [a, b]) assert.ok(obsOf(d).includes('Y-obs'));
});

/* ---- Tredje runde i review af #131 ---- */
test('Navnebroder efter sletningen: det, der var tvetydigt, bliver ikke udleveret til eller koblet på den, der er tilbage – heller ikke efter synk og genindlæsning', async () => {
  const server = new SY.MemoryBackend(); const eng = () => new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: 'o' }, role: 'admin' });
  const { db: a, id, v, c, o } = twins(); bill(a, v); o.phone = c.phone; const st = a.addresses.find((x) => x.customerId === o.id).street; a.settings.carryObs.forEach((x) => { x.street = st; }); a.smsMessages = [{ id: 's1', customerId: null, phone: '+4520991199', text: 'hvem skrev?' }, { id: 's2', customerId: o.id, phone: '+4520991199', text: 'min egen' }];
  const before = E.exportCustomer(a, o.id); assert.equal(before.uncertainSms, 1); assert.match(E.deleteCheck(a, id).warn.join(), /SMS.*samme telefonnummer/); const A = eng(), B = eng(); const b = freshDb(); await A.sync(a); await B.sync(b); b.settings.stopMin = 4;
  S.deleteCustomer(a, admin, id); await A.sync(a); await B.sync(b); await A.sync(a); const fresh = freshDb(); await eng().sync(fresh); const re = JSON.parse(JSON.stringify(a));
  for (const [d, n] of [[a, 'A'], [b, 'B'], [fresh, 'ny enhed'], [re, 'genindlæst']]) { const ok = (x, w) => { assert.deepEqual(x.carried.map((y) => y.obs), ['andens obs'], `${n} ${w}`); assert.deepEqual(x.notes.map((y) => y.text), ['andens note'], `${n} ${w}`); assert.deepEqual(x.sms.map((y) => y.text), ['min egen'], `${n} ${w}`); assert.deepEqual([x.uncertainLooseNotes, x.uncertainSms], [4, 1], `${n} ${w}`); };
    ok(E.exportCustomer(d, o.id), 'udtræk'); S.relinkCarriedNotes(d); assert.deepEqual(d.settings.carryObs.map((x) => x.obs), ['uden nummer', 'ukendt nummer'], n + ' genkobling'); assert.equal(d.customerNotes.filter((x) => !x.customerId).length, 2, n); }
  // kommer kunden med netop det nummer ved en ny import, er tilhøret sikkert
  const q = clone(fresh); q.customers.push({ id: 'ny', name: 'Helt Andet', customerNo: '999', phone: '' }); S.relinkCarriedNotes(q); assert.equal(q.customerNotes.find((x) => x.id === 'l3').customerId, 'ny');
  // er begge slettet, er der ingen tilbage, det kan tilhøre
  S.deleteCustomer(fresh, admin, o.id); assert.ok(!JSON.stringify([fresh.settings.carryObs, fresh.customerNotes, fresh.smsMessages]).match(/uden n|hvem skrev/));
});

test('Flueben og løs note om X, der kun findes på en offline enhed, ryddes, når enheden hører om sletningen – også hvis nettet ryger midtvejs', async () => {
  for (const drop of [false, true]) {
    const { server, eng, a, b, A, B, id } = await looseTwo(); const x = b.customers.find((y) => y.id === id); b.settings.flagOk.push(`f:${x.customerNo}|kun på B hemmelig`, 'f:Ny|x'); b.settings.carryObs.push({ id: 'kunB', no: x.customerNo, name: x.name, obs: 'hemmelig kun B' }); x.notes = 'hemmelig rettet';
    S.deleteCustomer(a, admin, id); await A.sync(a);
    if (drop) { const real = B.b.pull; B.b.pull = async () => { throw new Error('net'); }; await assert.rejects(() => B.sync(b)); B.b.pull = real; }
    await B.sync(b); await A.sync(a); await B.sync(b); const c = freshDb(); await eng().sync(c);
    for (const [d, n] of [[a, 'A'], [b, 'B'], [c, 'ny enhed'], [A.s.conflicts, 'konflikter A'], [B.s.conflicts, 'konflikter B'], [await server.as('admin').pull('o', null), 'server']]) clean(d, `${n} ${drop}`);
    for (const d of [a, b, c]) assert.deepEqual([...d.settings.flagOk].sort(), ['f:Anden|x', 'f:Ny|x']); for (const [e, d] of [[A, a], [B, b]]) assert.deepEqual(await e.sync(d), { pushed: 0, pulled: 0 });
  }
});

test('To forskellige linjer med samme 32-bit kontrolsum: fjernes den ene, bliver den anden', () => {
  const old = (x) => { let h = 0x811c9dc5; for (const ch of 'flagOk' + JSON.stringify(x)) h = Math.imul(h ^ ch.codePointAt(0), 0x01000193); return h >>> 0; };
  const seen = new Map(); let p; for (let i = 0; !p; i++) { const x = `f:${i}|x`, h = old(x); if (seen.has(h)) p = [seen.get(h), x]; seen.set(h, x); }
  const s = { flagOk: [...p] }; const other = clone(s); E.setLoose(s, 'flagOk', [p[1]]); assert.deepEqual(E.mergeLoose(s, other).flagOk, [p[1]]); assert.deepEqual(E.mergeLoose({ flagOk: [p[0]] }, { flagOk: [p[1]] }).flagOk, p);
});

/* ---- Et kundenummer, som to kunder har: den ene som kundenr., den anden som sit gamle nummer fra importen (8283203907) ---- */
test('Samme nummer hos to kunder: noten går kun til én, når navnet afgør det; ellers til ingen – før og efter sletning, synk og genkobling', async () => {
  for (const sameName of [true, false]) {
    const server = new SY.MemoryBackend(); const eng = () => new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: 'o' }, role: 'admin' });
    const { db: a, id, v, c, o } = twins(); bill(a, v); if (!sameName) o.name = 'Andet Navn'; Object.assign(c, { customerNo: '101', skvizbizId: null }); Object.assign(o, { customerNo: '202', skvizbizId: 101 }); const street = a.addresses.find((x) => x.customerId === o.id).street; // tal og tekst er samme nummer
    a.settings.carryObs = [{ no: '101', name: c.name, street, obs: 'O' }]; a.customerNotes = [{ id: 'l', customerId: null, carryNo: '101', carryName: c.name, text: 'N' }];
    const n = (d, k) => { const e = E.exportCustomer(d, k); return [e.carried.length, e.notes.length, e.uncertainLooseNotes || 0]; };
    assert.deepEqual([n(a, id), n(a, o.id)], sameName ? [[0, 0, 2], [0, 0, 2]] : [[1, 1, 0], [0, 0, 0]]); assert.equal(E.deleteCheck(a, id).warn.some((w) => /2 løse noter/.test(w)), sameName);
    if (sameName) { const k = clone(a); assert.equal(S.relinkCarriedNotes(k), 0, 'begge findes: kobles ikke på'); }
    const A = eng(), B = eng(); const b = freshDb(); await A.sync(a); await B.sync(b); b.settings.stopMin = 6; S.deleteCustomer(a, admin, id); await A.sync(a); await B.sync(b); await A.sync(a); const f = freshDb(); await eng().sync(f);
    for (const d of [a, b, f]) { assert.deepEqual(n(d, o.id), sameName ? [0, 0, 2] : [0, 0, 0]); assert.equal(S.relinkCarriedNotes(d), 0); assert.deepEqual([d.settings.carryObs.length, d.customerNotes.length], sameName ? [1, 1] : [0, 0]); }
    if (sameName) { S.deleteCustomer(f, admin, o.id); assert.deepEqual([f.settings.carryObs.length, f.customerNotes.length], [0, 0], 'ingen tilbage, den kan tilhøre'); }
  }
});
test('Nummeret findes hos to, men navnet hos en tredje: den tredje får ikke noten', () => {
  const { db, c, o } = twins(); const t = db.customers.find((x) => x !== c && x !== o && !x.deleted); c.name = 'Nyt Navn'; o.name = 'Også Nyt'; c.customerNo = '101'; o.skvizbizId = '101';
  db.settings.carryObs = []; db.customerNotes = [{ id: 'l', customerId: null, carryNo: '101', carryName: t.name, text: 'N' }]; assert.equal(S.relinkCarriedNotes(db), 0); assert.equal(E.exportCustomer(db, t.id).notes.length, 0); assert.equal(E.exportCustomer(db, c.id).uncertainLooseNotes, 1);
});
test('Noten har et nummer, som ingen kunde har: navnet alene er ikke nok – den venter uafklaret, til nummeret findes (8283369398)', () => {
  const { db, o, c } = twins(); c.name = 'En Anden'; o.customerNo = '202'; o.skvizbizId = null; const street = db.addresses.find((x) => x.customerId === o.id).street; const obs0 = db.addresses.filter((x) => x.customerId === o.id).map((x) => x.obs);
  db.settings.carryObs = [{ no: '101', name: o.name, street: 'Gammel Gade 1, 9870 Sindal', obs: 'gammel gade' }, { no: '101', name: o.name, street, obs: 'samme gade' }, { no: '101', name: o.name, rememberNext: 'husk 101' }]; db.customerNotes = [{ id: 'l', customerId: null, carryNo: '101', carryName: o.name, text: 'N' }];
  const n = () => { const e = E.exportCustomer(db, o.id); return [e.carried.length, e.notes.length, e.uncertainLooseNotes]; }; assert.deepEqual(n(), [0, 0, 4]); assert.equal(S.relinkCarriedNotes(db), 0); assert.deepEqual(n(), [0, 0, 4]);
  assert.deepEqual([db.customerNotes[0].carryNo, db.settings.carryObs.length, db.addresses.filter((x) => x.customerId === o.id).map((x) => x.obs)], ['101', 3, obs0]); assert.doesNotMatch(o.rememberNext || '', /101/);
  db.customers.push({ id: 'k101', customerNo: '101', name: 'Nyt Efternavn', phone: '' }); db.addresses.push({ id: 'a101', customerId: 'k101', street: 'Gammel Gade 1, 9870 Sindal' }); assert.equal(S.relinkCarriedNotes(db), 4); assert.equal(db.customerNotes[0].customerId, 'k101'); // nummeret gælder, også hvis navnet er ændret
  db.customerNotes.push({ id: 'u', customerId: null, carryNo: null, carryName: o.name, text: 'uden nr' }); assert.equal(S.relinkCarriedNotes(db), 1); assert.equal(db.customerNotes.at(-1).customerId, o.id, 'uden nummer bruges navnet stadig');
});

/* ---- 8283372637: begge notetyper, før og efter genkobling og udtræk, også på en frisk enhed ---- */
const fresh2 = async (db) => { const b = new SY.MemoryBackend().as('admin'); const e = () => new SY.SyncEngine({ backend: b, state: { orgId: 'o' }, role: 'admin' }); await e().sync(db); const f = freshDb(); await e().sync(f); return [db, f]; };
const got = (d, k) => { const e = E.exportCustomer(d, k); return [e.carried.length, e.notes.length, e.uncertainLooseNotes || 0]; };
test('Rydning og ny import uden den ene navnebror: den andens note og OBS kobles ikke på den, der er med', async () => {
  const { db, c, o } = twins(); db.settings.carryObs = []; Object.assign(c, { customerNo: '101', rememberNext: 'A husk' }); Object.assign(o, { customerNo: '202', rememberNext: '' }); for (const a of db.addresses) a.obs = ''; db.addresses.find((x) => x.customerId === c.id).obs = 'A obs';
  for (const x of db.customers) if (x !== c) x.rememberNext = ''; db.customerNotes = [{ id: 'l', customerId: c.id, text: 'A note' }]; const street = db.addresses.find((x) => x.customerId === c.id).street; S.clearCustomerData(db, admin);
  db.customers.push({ id: 'B', customerNo: '202', skvizbizId: '202', name: o.name, phone: '' }); db.addresses.push({ id: 'aB', customerId: 'B', street, obs: '' });
  for (const d of await fresh2(db)) { assert.deepEqual(got(d, 'B'), [0, 0, 3]); assert.equal(S.relinkCarriedNotes(d), 0); assert.deepEqual(got(d, 'B'), [0, 0, 3]); assert.equal(d.addresses.find((x) => x.id === 'aB').obs, ''); }
});
test('En note, der allerede er markeret usikker, får også markeret nummeret som tvetydigt, når to kunder med nummeret bliver til én', async () => {
  const { db, id, v, c, o } = twins(); bill(db, v); const street = db.addresses.find((x) => x.customerId === o.id).street; const name = c.name; Object.assign(c, { customerNo: '303', skvizbizId: null }); o.name = 'Uden For';
  db.settings.carryObs = [{ no: '101', name, street, obs: 'O' }]; db.customerNotes = [{ id: 'l', customerId: null, carryNo: '101', carryName: name, text: 'N' }]; S.deleteCustomer(db, admin, id); assert.deepEqual([db.settings.carryObs[0].unsure, db.customerNotes[0].unsure], [true, true]);
  db.customers.push({ id: 'P', customerNo: '101', name, phone: '' }, { id: 'Q', customerNo: '404', skvizbizId: '101', name, phone: '' }); db.addresses.push({ id: 'aQ', customerId: 'Q', street, obs: '' });
  for (const d of await fresh2(db)) { assert.equal(S.relinkCarriedNotes(d), 0); S.deleteCustomer(d, admin, 'P'); for (const e of await fresh2(d)) { assert.deepEqual(got(e, 'Q'), [0, 0, 2]); assert.equal(S.relinkCarriedNotes(e), 0); assert.deepEqual(got(e, 'Q'), [0, 0, 2]); assert.deepEqual([e.settings.carryObs[0].unsure, e.customerNotes[0].unsure], ['nr', 'nr']); } const s = JSON.stringify(d); assert.equal(E.eraseDeleted(d), false); assert.equal(JSON.stringify(d), s); }
});
test('To enheder mærker samme note forskelligt: den skarpeste markering vinder uanset rækkefølge', () => {
  const o = (unsure) => ({ carryObs: [{ id: 'u-1', no: '101', name: 'Test', obs: 'O', ...(unsure ? { unsure } : {}) }] }); const note = (unsure) => ({ id: 'l', customerId: null, carryNo: '101', carryName: 'Test', text: 'N', ...(unsure ? { unsure } : {}) });
  for (const [x, y, best] of [[true, 'nr', 'nr'], ['nr', true, 'nr'], [undefined, true, true], [undefined, 'nr', 'nr'], [true, undefined, true]]) {
    assert.deepEqual(E.mergeLoose(o(x), o(y)).carryObs.map((z) => z.unsure), [best]); const m = SY.resolveConflict({ kind: 'note', id: 'l', data: note(x) }, { data: note(y) }); assert.equal((m.take === 'server' ? note(y) : m.data).unsure, best, `${x} ${y}`); }
});

/* ---- 8285395208: samtidige markeringer, og navnet på en linje, der allerede er usikker ---- */
test('Usikker note med et nummer, to kunder deler: navnet afgør ikke længere noget – heller ikke ved sletning', async () => {
  const { db, id, v, c, o } = twins(); bill(db, v); Object.assign(c, { customerNo: '101', skvizbizId: null }); Object.assign(o, { name: 'Et Andet Navn', customerNo: '202', skvizbizId: '101' }); const street = db.addresses.find((x) => x.customerId === o.id).street;
  const put = (unsure) => { db.settings.carryObs = [{ id: 'o1', no: '101', name: c.name, street, obs: 'O', ...(unsure ? { unsure } : {}) }]; db.customerNotes = [{ id: 'l', customerId: null, carryNo: '101', carryName: c.name, text: 'N', ...(unsure ? { unsure } : {}) }]; };
  put(); const plain = clone(db); S.deleteCustomer(plain, admin, id); assert.deepEqual([plain.settings.carryObs.length, plain.customerNotes.length], [0, 0], 'uden markering afgør navnet det stadig');
  put(true); assert.match(E.deleteCheck(db, id).warn.join(), /2 løse noter/); S.deleteCustomer(db, admin, id);
  for (const d of await fresh2(db)) { assert.deepEqual([d.settings.carryObs.map((x) => x.unsure), d.customerNotes.map((x) => x.unsure)], [['nr'], ['nr']]); assert.deepEqual(got(d, o.id), [0, 0, 2]); assert.equal(S.relinkCarriedNotes(d), 0); assert.deepEqual(got(d, o.id), [0, 0, 2]); S.deleteCustomer(d, admin, o.id); assert.deepEqual([d.settings.carryObs.length, d.customerNotes.length], [0, 0], 'ingen tilbage, den kan tilhøre'); }
});
test('OBS mærket og skærpet på én enhed, mens en anden fjerner eller mærker den: én linje, ingen dubletter, og fjernet er fjernet', () => {
  for (const orig of [{ no: '101', name: 'Test', obs: 'O' }, { id: 'o1', no: '101', name: 'Test', obs: 'O' }]) {
    const mk = () => { const db = S.emptyDb(); db.customers = [{ id: 'A', name: 'Test', customerNo: '202', phone: '' }, { id: 'B', name: 'Test', customerNo: '303', phone: '' }]; db.settings.carryObs = [clone(orig)]; return db; };
    const one = mk(); S.deleteCustomer(one, admin, 'A'); assert.equal(one.settings.carryObs[0].unsure, true); const two = clone(one); two.customers.push({ id: 'P', name: 'Test', customerNo: '101', phone: '' }, { id: 'Q', name: 'Test', customerNo: '404', skvizbizId: '101', phone: '' }); S.deleteCustomer(two, admin, 'P'); assert.equal(two.settings.carryObs[0].unsure, 'nr');
    const gone = mk(); E.setLoose(gone.settings, 'carryObs', []); const goneLate = clone(one); E.setLoose(goneLate.settings, 'carryObs', []); const all = { orig: mk(), one, two };
    for (const [x, a] of Object.entries(all)) { for (const [y, b] of Object.entries(all)) assert.deepEqual(E.mergeLoose(a.settings, b.settings).carryObs.map((z) => z.unsure), [x === 'two' || y === 'two' ? 'nr' : x === 'one' || y === 'one' ? true : undefined], `${x}+${y}`);
      for (const g of [gone, goneLate]) { assert.deepEqual(E.mergeLoose(a.settings, g.settings).carryObs, [], x); assert.deepEqual(E.mergeLoose(g.settings, a.settings).carryObs, [], x); } }
  }
});
test('Note koblet på én enhed og markeret usikker på en anden: usikker vinder uanset rækkefølge', () => {
  const base = { id: 'l', text: 'N' }; const linked = { ...base, customerId: 'P', addressId: 'a' }; for (const unsure of [true, 'nr']) { const open = { ...base, customerId: null, carryNo: '101', carryName: 'Test', unsure };
    for (const [x, y] of [[linked, open], [open, linked]]) { const m = SY.resolveConflict({ kind: 'note', id: 'l', data: x }, { data: y }); assert.deepEqual(m.take === 'server' ? y : m.data, open); } }
  const rest = { ...base, customerId: null, carryNo: '101', carryName: 'Test' }; const m = SY.resolveConflict({ kind: 'note', id: 'l', data: linked }, { data: rest }); assert.deepEqual(m.data, linked, 'uden markering gælder koblingen');
});
