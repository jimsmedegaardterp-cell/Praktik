// Ekstraopgaver på besøg, der springes over, følger med som en påmindelse (#118 punkt 14). Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as SY from '../js/sync.js';
import { seedDb, freshDb } from '../js/seed.js';

const T = '2027-01-08'; const admin = { id: 'u1', role: 'admin', employeeId: 'e1' }; const clone = (x) => structuredClone(x);
const X = { text: 'Tagrende', price: 500, min: 20 }; const SP = [{ employeeId: 'e2', pct: 35 }];
/** v og n = to besøg efter hinanden hos samme kunde på samme adresse. */
function start(extras = [X]) {
  const db = seedDb(T); db.invoiceLinks = []; const open = db.visits.filter((x) => x.status === 'planlagt').sort((a, b) => a.plannedDate.localeCompare(b.plannedDate));
  const v = open.find((x) => x.routeId === 'r1' && open.some((y) => y.agreementId === x.agreementId && y.plannedDate > x.plannedDate)); const [n, n2] = open.filter((y) => y.agreementId === v.agreementId && y.plannedDate > v.plannedDate);
  db.vdraft = { [v.id]: { extras: clone(extras), service: 'Ændret', result: 'spring' } }; const get = (id, d = db) => d.visits.find((x) => x.id === id);
  return { db, v, n, n2, get, for: (x, d = db) => S.missedFor(S.missedExtras(d), get(x.id, d)) };
}
const skip = (db, v) => S.finishRoute(db, admin, [{ visitId: v.id, result: 'aflyst', note: 'Sprunget over' }]);
const finish = (db, v) => S.finishBulk(db, admin, [v], { splitOf: () => SP });

test('Alle veje til "ikke lavet" bevarer ekstraopgaven, og den hverken faktureres eller giver provision af sig selv', () => {
  for (const [how, go] of [['spring over', skip], ['forgæves', (db, v) => S.finishRoute(db, admin, [{ visitId: v.id, result: 'forgaeves' }])], ['hele dagen', (db, v) => S.moveBulk(db, admin, [v], { mode: 'skip' })], ['aflys', (db, v) => S.registerVisit(db, admin, v.id, { result: 'aflyst', opId: 'o' })]]) {
    const s = start(); go(s.db, s.v); const done = s.get(s.v.id); assert.equal(done.extras, undefined, how); assert.equal(D.visitTotal(done), s.v.price, how); assert.equal(s.db.vdraft[s.v.id], undefined, how);
    const [m, ...rest] = s.for(s.n); assert.equal(rest.length, 0); assert.deepEqual([m.x.text, m.x.price, m.x.min, m.date], ['Tagrende', 500, 20, s.v.plannedDate], how);
    finish(s.db, s.n); const n = s.get(s.n.id); assert.equal(D.visitTotal(n), s.n.price, how + ': ubekræftet'); assert.equal(s.for(s.n2).length, 1, 'står der stadig næste gang');
    assert.deepEqual(D.invoiceQueue(s.db.visits, []).filter((x) => x.id === s.v.id), []);
  }
});

test('Bekræftet: kommer med på faktura og provision én gang, og påmindelsen forsvinder alle steder', () => {
  const { db, v, n, n2, get, for: on } = start(); skip(db, v); const [m] = on(n); db.vdraft[n.id] = { split: SP, extras: [{ text: 'Anden', price: 10 }] };
  S.takeMissed(db, admin, n.id, m.rid); assert.equal(on(n).length + on(n2).length, 0); assert.throws(() => S.takeMissed(db, admin, n2.id, m.rid), /allerede brugt/);
  finish(db, n); assert.equal(D.visitTotal(get(n.id)), n.price + 510); assert.deepEqual(D.commission([get(n.id)], { rates: {} }).e2.commission, Math.round((n.price + 510) * 35) / 100); assert.equal(on(n2).length, 0);
  assert.equal(S.undoRegistration(db, admin, n.id).status, 'planlagt'); assert.equal(db.vdraft[n.id].extras.length, 2); assert.equal(on(n2).length, 0, 'fortrudt: står igen på besøget, ikke to steder');
});

test('Fjernes den igen, eller springes det næste besøg også over, er der stadig præcis én påmindelse', () => {
  const { db, v, n, n2, for: on } = start(); skip(db, v); const rid = on(n)[0].rid; S.takeMissed(db, admin, n.id, rid); db.vdraft[n.id].extras = []; assert.equal(on(n).length, 1);
  S.takeMissed(db, admin, n.id, rid); skip(db, n); assert.deepEqual(on(n2).map((m) => [m.rid, m.date]), [[rid, n.plannedDate]]);
  assert.equal(S.forgetMissed(db, admin, rid), true); assert.deepEqual(S.missedExtras(db), [], 'fjernet på alle de oversprungne besøg'); assert.throws(() => S.forgetMissed(db, { id: 'u2', role: 'medarbejder', employeeId: 'e2' }, rid));
});

test('Fortrudt "Spring over": opgaven kommer tilbage på besøget – medmindre den er bekræftet på et andet besøg eller fjernet', () => {
  let s = start(); skip(s.db, s.v); S.undoRegistration(s.db, admin, s.v.id); assert.equal(s.db.vdraft[s.v.id].extras[0].text, 'Tagrende'); assert.equal(s.for(s.n).length, 0);
  s = start(); skip(s.db, s.v); S.takeMissed(s.db, admin, s.n.id, s.for(s.n)[0].rid); S.undoRegistration(s.db, admin, s.v.id); assert.equal(s.db.vdraft[s.v.id], undefined); assert.equal(s.db.vdraft[s.n.id].extras.length, 1);
  s = start(); skip(s.db, s.v); S.forgetMissed(s.db, admin, s.for(s.n)[0].rid); S.undoRegistration(s.db, admin, s.v.id); assert.equal(s.db.vdraft[s.v.id], undefined);
});

test('Kun samme kunde og adresse, kun åbne besøg; en godkendt fast ydelse og en tom linje giver ingen påmindelse', () => {
  const { db, v, n, get, for: on } = start([X, { text: '', price: 5 }, { ...X, text: 'Fast', fast: { mode: 'hver', weeks: 4, done: 'ok' } }, { ...X, text: 'Foreslået', fast: { mode: 'hver', weeks: 4 } }]); skip(db, v);
  const ms = on(n); assert.deepEqual(ms.map((m) => m.x.text), ['Tagrende', 'Foreslået']); assert.deepEqual(S.missedFor(ms, get(v.id)), []);
  assert.deepEqual(S.missedFor(ms, { ...n, addressId: 'andet' }), []); assert.deepEqual(S.missedFor(ms, { ...n, customerId: 'anden' }), []); assert.throws(() => S.takeMissed(db, admin, v.id, ms[0].rid));
});

test('To enheder bekræfter samme opgave på hver sit besøg: kun den første faktureres, og det kan ses i historikken', async () => {
  const backend = new SY.MemoryBackend().as('admin'); const eng = () => new SY.SyncEngine({ backend, state: { orgId: 'o' }, role: 'admin' }); const A = eng(), B = eng();
  const { db: a, v, n, n2, get, for: on } = start(); skip(a, v); await A.sync(a); const b = freshDb(); await B.sync(b); const rid = on(n, b)[0].rid; assert.equal(rid, on(n)[0].rid);
  S.takeMissed(a, admin, n.id, rid); S.takeMissed(b, admin, n2.id, rid); finish(a, n); await A.sync(a); await B.sync(b); finish(b, get(n2.id, b)); await B.sync(b); await A.sync(a);
  for (const d of [a, b]) { assert.equal(D.visitTotal(get(n.id, d)), n.price + 500); assert.equal(D.visitTotal(get(n2.id, d)), n2.price); assert.ok(get(n2.id, d).history.some((h) => /allerede registreret/.test(h.action) && h.note === 'Tagrende')); }
  assert.deepEqual(S.finishBulk(b, admin, [n2], { splitOf: () => SP }).failed, [], 'genforsøg giver ingen falsk konflikt');
});

test('Udført på en anden enhed vinder over "Spring over": ingen påmindelse tilbage', async () => {
  const backend = new SY.MemoryBackend().as('admin'); const eng = () => new SY.SyncEngine({ backend, state: { orgId: 'o' }, role: 'admin' }); const A = eng(), B = eng();
  const { db: a, v, get } = start(); await A.sync(a); const b = freshDb(); await B.sync(b); finish(b, get(v.id, b)); await B.sync(b); skip(a, v); await A.sync(a); await B.sync(b);
  for (const d of [a, b]) { assert.equal(get(v.id, d).status, 'udfoert'); assert.equal(D.visitTotal(get(v.id, d)), v.price + 500); assert.deepEqual(S.missedExtras(d), []); }
});

test('Slet kunde fjerner også teksten i påmindelsen', () => {
  const { db, v } = start([{ ...X, text: 'Hemmelig trappe' }]); skip(db, v); S.deleteCustomer(db, admin, v.customerId); assert.doesNotMatch(JSON.stringify(db), /Hemmelig trappe/); assert.deepEqual(S.missedExtras(db), []);
});
