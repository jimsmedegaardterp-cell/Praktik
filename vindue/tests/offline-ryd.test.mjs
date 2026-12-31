// En enhed er offline, mens kundedata ryddes og hentes igen; og svar på skrivninger, der går tabt. Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as SY from '../js/sync.js';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import { freshDb } from '../js/seed.js';

const admin = { id: 'u1', role: 'admin', employeeId: 'e1' }; let n = 0;
/** "Import": en kunde med nye id'er, en rute hos e2 og to planlagte besøg. */
function imp(db, no = '12', name = 'Karin Test') { const i = ++n; db.routes.push({ id: 'r' + i, name: 'R', employeeId: 'e2', intervalWeeks: 4, anchorDate: '2026-11-03' }); db.customers.push({ id: 'c' + i, customerNo: no, name }); db.addresses.push({ id: 'a' + i, customerId: 'c' + i, street: 'Vej 1' });
  db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: 'a' + i, routeId: 'r' + i, service: 'V', price: 200, intervalWeeks: 4, active: true });
  for (const [k, d] of ['2026-11-03', '2026-12-01'].entries()) db.visits.push({ id: `g${i}#${k}`, customerId: 'c' + i, addressId: 'a' + i, agreementId: 'g' + i, routeId: 'r' + i, plannedDate: d, rhythmDate: d, status: 'planlagt', price: 200, service: 'V', durationMin: 15, history: [] }); return i; }
async function scene(role, no, name2) {
  const srv = new SY.MemoryBackend(); const mk = (r, emp) => { const e = new SY.SyncEngine({ backend: srv.as(r, emp), state: { orgId: 'o' }, role: r, onConflict: (d, c) => { S.auditSyncConflict(d, 'u', c); d.audit[0].byEmp = emp; } }); return (d) => e.sync(d); };
  const a = freshDb(), b = freshDb(); a.employees.push({ id: 'e2', name: 'M', role: 'medarbejder' }); const sa = mk('admin'), sb = mk(role, 'e2'); const old = imp(a, no); await sa(a); await sb(b);
  const vid = `g${old}#0`; S.registerVisit(b, role === 'admin' ? admin : { id: 'u2', role, employeeId: 'e2' }, vid, { result: 'udfoert', opId: 'x', price: 210 }); b.audit.forEach((x) => (x.byEmp = 'e2')); // som appens stampAudit
  S.clearCustomerData(a, admin); const ny = imp(a, no, name2); await sa(a); for (let i = 0; i < 2; i++) { await sb(b); await sa(a); } return { a, b, sa, sb, vid, ny, old };
}
for (const role of ['admin', 'medarbejder']) for (const no of ['12', null]) test(`${role} offline under rydning (${no ? 'kundenr.' : 'kun navn'}): arbejdet er synligt, faktureres ikke før afgørelse – og derefter præcis én gang uden dobbelt besøg`, async () => {
  const { a, b, sa, sb, vid, ny, old } = await scene(role, no); const [x, ...rest] = S.strandedWork(a); assert.equal(rest.length, 0); assert.deepEqual([x.visit.id, x.customer.id, x.target.id, x.visit.price, x.inLog], [vid, 'c' + ny, `g${ny}#0`, 210, role !== 'admin']);
  assert.deepEqual(S.billableQueue(a), []); S.resolveStranded(a, admin, vid, 'overfoer'); await sa(a); await sb(b); await sb(b); await sa(a);
  assert.deepEqual(S.billableQueue(a).map((v) => [v.id, v.price, v.customerId]), [[`g${ny}#0`, 210, 'c' + ny]]); assert.deepEqual(a.visits.map((v) => v.status).sort(), ['planlagt', 'udfoert']); assert.deepEqual(S.strandedWork(a), []); assert.ok(!a.customers.some((c) => c.id === 'c' + old));
});
test('"slet": registreringen kasseres, det planlagte besøg bliver; ukendt kunde kan ikke overføres; medarbejder må ikke afgøre', async () => {
  const { a, sa, vid, ny } = await scene('medarbejder', '12'); assert.throws(() => S.resolveStranded(a, { id: 'u2', role: 'medarbejder', employeeId: 'e2' }, vid, 'slet')); S.resolveStranded(a, admin, vid, 'slet'); await sa(a);
  assert.deepEqual(S.billableQueue(a), []); assert.deepEqual(S.strandedWork(a), []); assert.equal(a.visits.filter((v) => v.customerId === 'c' + ny && v.status === 'planlagt').length, 2);
  const u = await scene('medarbejder', null, 'En Anden'); assert.equal(S.strandedWork(u.a)[0].customer, null); assert.throws(() => S.resolveStranded(u.a, admin, u.vid, 'overfoer'), /findes ikke/); assert.equal(S.strandedWork(u.a).length, 1);
});
test('uden rydning: almindeligt arbejde tilbageholdes ikke', () => { const db = freshDb(); const i = imp(db); S.registerVisit(db, admin, `g${i}#0`, { result: 'udfoert', opId: 'x' }); assert.deepEqual(S.strandedWork(db), []); assert.deepEqual(S.billableQueue(db), D.invoiceQueue(db.visits, db.invoiceLinks)); assert.equal(S.billableQueue(db).length, 1); });

/** Enhed A mister svaret på en skrivning; B ændrer (evt.) samme post; A prøver igen. */
async function lost({ first, a1, other, a2, order = 'efter', kind = 'customers', written = true }) {
  const srv = new SY.MemoryBackend(), real = srv.as('admin'); let lose = false; const be = { pull: (...x) => real.pull(...x), pushCas: async (o, r) => { if (lose && !written) { lose = false; throw new Error('net'); } const x = await real.pushCas(o, r); if (lose) { lose = false; throw new Error('net'); } return x; } };
  const now = () => Date.UTC(2026, 0, 1) + srv.store.clock * 1000 + 500; const mk = (backend) => new SY.SyncEngine({ backend, state: { orgId: 'o' }, role: 'admin', now }); const a = { settings: {} }, b = { settings: {} }, ea = mk(be), eb = mk(real);
  if (first) { a[kind] = [first]; await ea.sync(a); await eb.sync(b); } const setB = async () => { b[kind] = other ? [other] : []; await eb.sync(b); };
  if (order === 'før') await setB(); a[kind] = [a1]; lose = true; await assert.rejects(() => ea.sync(a)); if (order === 'efter') { await eb.sync(b); await setB(); }
  if (a2) a[kind] = [a2]; await ea.sync(a); await eb.sync(b); assert.deepEqual(a[kind], b[kind]); return { val: a[kind], st: ea.s };
}
const k = (name) => ({ id: 'k', name });
test('tabt svar: en nyere ændring fra en anden enhed bevares (ny post og ændret post) og logges', async () => {
  for (const first of [null, k('A0')]) { const r = await lost({ first, a1: k('A1'), other: k('B nyere') }); assert.deepEqual(r.val, [k('B nyere')]); assert.equal(r.st.conflicts.length, 1); assert.deepEqual(r.st.sent, {}); }
  assert.deepEqual((await lost({ first: k('A0'), a1: k('A1'), other: null })).val, [], 'en nyere sletning bevares');
});
test('tabt svar: enhedens egen nyere ændring, en ældre ændring hos den anden, og ingen ændring følger de hidtidige regler', async () => {
  assert.deepEqual((await lost({ first: k('A0'), a1: k('A1'), other: k('B'), a2: k('A2') })).val, [k('A2')]); assert.deepEqual((await lost({ first: k('A0'), a1: k('A1'), other: k('B ældre'), order: 'før' })).val, [k('A1')]);
  const same = await lost({ first: null, a1: k('A1'), other: k('A1') }); assert.deepEqual(same.val, [k('A1')]); assert.equal(same.st.conflicts.length, 0); assert.deepEqual((await lost({ first: k('A0'), a1: k('A1'), other: k('A0'), written: false })).val, [k('A1')]);
});
test('tabt svar: en registrering viger ikke for planlægning', async () => {
  const v = (status, d) => ({ id: 'v', customerId: 'c', status, plannedDate: d, history: [], ...(status === 'udfoert' ? { completion: { at: 'x', by: 'e1' } } : {}) });
  assert.equal((await lost({ kind: 'visits', first: v('planlagt', '2026-11-01'), a1: v('udfoert', '2026-11-01'), other: v('planlagt', '2026-11-09') })).val[0].status, 'udfoert');
  assert.equal((await lost({ kind: 'visits', first: v('planlagt', '2026-11-01'), a1: v('planlagt', '2026-11-02'), other: v('planlagt', '2026-11-09') })).val[0].plannedDate, '2026-11-09');
});
