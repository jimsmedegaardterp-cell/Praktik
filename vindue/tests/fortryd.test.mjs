// Fortryd en registrering (#118 punkt 7). Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as SY from '../js/sync.js';
import { restoreBackup } from '../js/restore.js';
import { seedDb, freshDb } from '../js/seed.js';
import { setup as eco, done, later } from './helpers/economic-server.mjs';

const T = '2027-01-08'; const admin = { id: 'u1', role: 'admin', employeeId: 'e1' }; const clone = (x) => structuredClone(x);
const X = { text: 'Tagrende', price: 500, min: 20 }; const SP = [{ employeeId: 'e2', pct: 35 }];
const start = () => { const db = seedDb(T); db.invoiceLinks = []; const v = db.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt'); return { db, v, now: (d = db) => d.visits.find((x) => x.id === v.id) }; };
const reg = (db, v, over = {}) => S.finishRoute(db, admin, [{ visitId: v.id, result: 'udfoert', extras: [X], split: SP, ...over }]);

test('Fortryd: planlagt igen, oprindelig pris, ekstraopgave og provision i kladden, og kan registreres igen', () => {
  const { db, v, now } = start(); const price = v.price; const c = db.customers.find((x) => x.id === v.customerId); c.rememberNext = 'Tag stige';
  S.registerVisit(db, admin, v.id, { result: 'delvis', opId: 'o1', price: 100, extras: [X], split: SP, cashAmount: 50 }); assert.equal(c.rememberNext, '');
  S.undoRegistration(db, admin, v.id, { reason: 'Forkert tryk' }); const u = now();
  assert.deepEqual([u.status, u.completion, u.price, u.extras, u.split], ['planlagt', null, price, undefined, undefined]); assert.deepEqual(db.vdraft[v.id], { extras: [X], split: SP });
  assert.equal(c.rememberNext, 'Tag stige'); assert.equal(D.invoiceQueue(db.visits, []).some((x) => x.id === v.id), false);
  assert.ok(u.history.some((h) => h.action === 'fortrudt' && h.note === 'Forkert tryk')); assert.ok(db.audit.some((a) => a.action === 'visit.undo'));
  assert.equal(S.finishBulk(db, admin, [u]).done, 1); assert.deepEqual([now().status, now().extras, now().split], ['udfoert', [X], SP]); assert.equal(c.rememberNext, '');
});

test('Samme knap igen efter fortrydelse registrerer på ny (samme opId)', () => {
  const { db, v, now } = start(); assert.equal(reg(db, v).done, 1); S.undoRegistration(db, admin, v.id); assert.equal(reg(db, v).done, 1); assert.equal(now().status, 'udfoert');
  for (const result of ['aflyst', 'forgaeves']) { const s = start(); reg(s.db, s.v, { result }); S.undoRegistration(s.db, admin, s.v.id); assert.equal(s.now().status, 'planlagt', result); }
});

test('Gammel "husk"-note fra en tidligere registrering kommer ikke tilbage', () => {
  const { db, v } = start(); const c = db.customers.find((x) => x.id === v.customerId); c.rememberNext = 'Gammel'; reg(db, v); S.undoRegistration(db, admin, v.id);
  c.rememberNext = ''; reg(db, v); S.undoRegistration(db, admin, v.id); assert.equal(c.rememberNext, '');
});

test('Kun admin, kun registrerede besøg, og ikke når en faktura findes eller kan findes', () => {
  const { db, v, now } = start(); assert.throws(() => S.undoRegistration(db, admin, v.id), /ikke registreret/); reg(db, v);
  assert.throws(() => S.undoRegistration(db, { id: 'u2', role: 'medarbejder', employeeId: 'e2' }, v.id));
  for (const [l, ok] of [[{ status: 'afventer' }], [{ status: 'fejl' }], [{ status: 'kladde' }], [{ status: 'bogført' }], [{ status: 'bogført', archived: true }], [{ status: 'krediteret' }], [{ status: 'annulleret' }], [{ status: 'kobling' }],
    [{ status: 'erstattet' }, 1], [{ status: 'krediteret', released: true }, 1], [{ status: 'annulleret', released: true }, 1]]) {
    db.invoiceLinks = [{ id: 'l', visitIds: [v.id], ...l }]; assert.equal(D.undoBlock(now(), db.invoiceLinks) === null, !!ok, JSON.stringify(l)); if (!ok) assert.throws(() => S.undoRegistration(db, admin, v.id)); }
  assert.equal(now().status, 'udfoert');
});

test('Afregnet løn: fortrydelse giver en modpost, og ny registrering udligner den', () => {
  const { db, v } = start(); reg(db, v); const day = new Date().toISOString().slice(0, 10); const sum = () => S.payrollTotals(S.payrollPending(db, '2099-01-01').filter((l) => l.visitId === v.id)).e2?.com || 0;
  const com = sum(); assert.ok(com > 0); S.settlePayroll(db, admin, day); assert.equal(sum(), 0);
  S.undoRegistration(db, admin, v.id); assert.equal(sum(), -com); reg(db, v); assert.equal(sum(), 0);
});

test('Synk: fortrydelsen vinder over netop den registrering – begge veje – men ikke over en ny', () => {
  const { db, v, now } = start(); reg(db, v); const old = clone(now()); S.undoRegistration(db, admin, v.id); const undone = clone(now());
  const edited = { ...old, extras: [{ ...X, fast: { mode: 'hver', done: 'ok' } }] }; const rec = (data) => ({ kind: 'visit', id: v.id, data });
  const a = SY.resolveConflict(rec(undone), rec(edited)); assert.equal(a.take, 'local'); assert.equal(a.data.status, 'planlagt');
  assert.equal(SY.resolveConflict(rec(edited), rec(undone)).take, 'server');
  const fresh = { ...old, completion: { ...old.completion, at: '2099-01-01T10:00:00.000Z' } };
  assert.equal(SY.resolveConflict(rec(fresh), rec(undone)).data.status, 'udfoert'); assert.notEqual(SY.resolveConflict(rec(undone), rec(fresh)).take, 'local');
  const again = { ...undone, status: 'udfoert', completion: fresh.completion }; assert.equal(SY.resolveConflict(rec(again), rec(old)).take, 'local'); // registreret igen før synk
});

test('Synk ende til ende: admin fortryder, medarbejderen ser det og kan registrere igen; en gammel version ruller det ikke tilbage', async () => {
  const srv = new SY.MemoryBackend(); const eng = (backend, role) => new SY.SyncEngine({ backend, state: { orgId: 'o' }, role });
  const { db, v, now } = start(); const A = eng(srv.as('admin'), 'admin'); await A.sync(db);
  const emp = { id: 'u2', role: 'medarbejder', employeeId: 'e2' }; const e = freshDb(); const B = eng(srv.as('medarbejder', 'e2'), 'medarbejder'); await B.sync(e);
  const regEmp = async () => { S.finishRoute(e, emp, [{ visitId: v.id, result: 'udfoert', extras: [X], split: SP }]); e.audit.forEach((x) => (x.byEmp ??= 'e2')); await B.sync(e); }; // byEmp sættes af appen før synk
  assert.ok(now(e)); await regEmp(); await A.sync(db); assert.equal(now().status, 'udfoert');
  S.undoRegistration(db, admin, v.id); now(e).extras = [{ ...X, price: 501 }]; // usynket ændring på medarbejderens enhed
  await A.sync(db); await B.sync(e); await A.sync(db); assert.deepEqual([now().status, now(e).status], ['planlagt', 'planlagt']);
  await new Promise((r) => setTimeout(r, 2)); await regEmp(); await A.sync(db); assert.equal(now().status, 'udfoert');
});

test('Gendannelse af en ældre backup genopliver ikke den fortrudte registrering', () => {
  const { db, v, now } = start(); db.settings.realData = true; reg(db, v); const bk = clone(db); S.undoRegistration(db, admin, v.id);
  const r = restoreBackup(db, bk).db; assert.equal(now(r).status, 'planlagt'); assert.deepEqual(r.vdraft[v.id].extras, [X]);
});

test('Fortrudt, mens faktureringen venter på nettet: besøget faktureres ikke', async () => {
  const { db, api, rest, v } = eco(); done(db, v); const w = db.visits.find((x) => x.status === 'planlagt' && x.customerId === v.customerId && x.id !== v.id) || null; if (w) done(db, w);
  db.invoiceLinks.push({ id: 'inv_gl', idempotencyKey: 'x', customerId: v.customerId, visitIds: [v.id, 'andet'], status: 'fejl', attempts: 1 });
  const rel = api.releaseReference.bind(api); api.releaseReference = async (...a) => { const r = await rel(...a); db.invoiceLinks.find((l) => l.id === 'inv_gl').status = 'erstattet'; S.undoRegistration(db, admin, v.id); return r; };
  const out = await S.approveInvoices(db, admin, [v.id, ...(w ? [w.id] : [])], api, { perCustomer: true });
  assert.equal(db.visits.find((x) => x.id === v.id).status, 'planlagt'); assert.ok(out.every((l) => !l.visitIds.includes(v.id))); assert.equal(Object.keys(rest.st.drafts).length, w ? 1 : 0);
});

test('Faktureret på en anden enhed samtidig: vises til admin, og ny registrering giver ikke dobbelt faktura', () => {
  const { db, v, now } = start(); reg(db, v); S.undoRegistration(db, admin, v.id); db.invoiceLinks = [{ id: 'l', visitIds: [v.id], status: 'kladde' }];
  assert.deepEqual(D.undoneInvoiced(db.visits, db.invoiceLinks).map((x) => x.id), [v.id]); reg(db, v);
  assert.equal(now().status, 'udfoert'); assert.deepEqual(D.undoneInvoiced(db.visits, db.invoiceLinks), []); assert.ok(!S.billableQueue(db).some((x) => x.id === v.id));
});
