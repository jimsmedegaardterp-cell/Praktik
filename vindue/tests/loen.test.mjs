// Lønafregning med flere enheder og besøg, der fjernes efter afregning. Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import { SyncEngine, MemoryBackend, dropReplacedOccurrence } from '../js/sync.js';
import { eraseCustomer } from '../js/erase.js';
import { rollbackImport } from '../js/import.js';
import { restoreBackup } from '../js/restore.js';
import { seedDb, freshDb } from '../js/seed.js';

const T = '2027-01-08', TO = '2027-12-31', UNTIL = '2027-06-01'; const admin = { id: 'u1', role: 'admin', employeeId: 'e1' }; const clone = (x) => structuredClone(x);
const reg = (db, v, price = 1000, pct = 35) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'o' + v.id, at: T + 'T10:00:00.000Z', price, split: [{ employeeId: 'e2', pct }] });
const pend = (db, id) => S.payrollPending(db, TO).filter((l) => !id || l.visitId === id).map((l) => l.com);
/** n registrerede besøg på forskellige kunder; intet andet at afregne. */
function start(n = 2) {
  const db = seedDb(T); db.invoiceLinks = []; db.settings.realData = true; const seen = new Set();
  const vs = db.visits.filter((v) => v.status === 'planlagt' && !v.manual && v.plannedDate >= T && db.agreements.find((a) => a.id === v.agreementId)?.intervalWeeks && !seen.has(v.customerId) && seen.add(v.customerId)).slice(0, n); assert.equal(vs.length, n);
  db.visits = db.visits.filter((v) => !v.completion); for (const v of vs) reg(db, v); return { db, vs };
}
async function devices(db) {
  const srv = new MemoryBackend(); const dev = async (d) => { const x = { db: d, net: true, lose: null, hold: null }; const b = srv.as('admin');
    const backend = { pull: async (...a) => { if (!x.net) throw new Error('intet net'); return b.pull(...a); }, pushCas: async (o, rows) => { if (!x.net) throw new Error('intet net'); const run = rows[0].kind === 'payrun'; if (run && x.hold) await x.hold(); const r = await b.pushCas(o, rows); if (run && x.lose) { x.lose = false; throw new Error('svaret gik tabt'); } return r; } };
    x.e = new SyncEngine({ backend, state: { orgId: 'o' }, role: 'admin' }); x.sync = () => x.e.sync(x.db).then(() => true, () => false); x.v = (id) => x.db.visits.find((v) => v.id === id);
    x.settle = (sync = x.sync, seen = S.payKey(x.db, TO)) => S.settleShared(x.db, admin, TO, { seen, sync, claim: (r) => x.e.claim('payrun', r, (y) => y?.run === r.run) }); x.runs = () => S.payrollRuns(x.db); assert.ok(await x.sync()); return x; };
  return { srv, A: await dev(db), B: await dev(freshDb()), fresh: () => dev(freshDb()), rows: () => Object.values(srv.store.rows).filter((r) => r.kind === 'payrun') };
}
const lines = (r) => clone(r.lines).sort((a, b) => (a.visitId + a.e < b.visitId + b.e ? -1 : 1));

test('to enheder har begge synket, før den første skriver: kun én afregner, den anden får intet at eksportere, og beløbet pr. kørsel er det eksporterede på en tredje enhed', async () => {
  for (const first of ['A', 'B']) { const t = start(); const s = await devices(t.db); const [x, y] = first === 'A' ? [s.A, s.B] : [s.B, s.A]; let go; const gate = new Promise((r) => (go = r)); let waiting; const ready = new Promise((r) => (waiting = r));
    x.db.employees.find((e) => e.id === 'e2').name = 'x'; y.hold = async () => { y.hold = null; waiting(); await gate; }; // y har synket og beregnet, og står lige før sin skrivning
    const late = y.settle(); late.catch(() => {}); await ready; const won = await x.settle(); go(); await assert.rejects(late, /lige blevet afregnet på en anden enhed/);
    assert.equal(won.totals.e2.com, 700); assert.equal(s.rows().length, 1); for (const o of first === 'A' ? [x, y, x] : [y, x, y]) assert.ok(await o.sync());
    for (const d of [x, y, await s.fresh()]) { assert.deepEqual(d.runs().map((r) => [r.id, lines(r)]), [[won.id, lines(won)]]); assert.deepEqual(pend(d.db), []); } }
});
test('uden frisk hentning afvises nummeret også, og næste kørsel tager kun det nye med; hvert kørsels-ID har sit eksporterede beløb', async () => {
  const t = start(3); const late = t.vs[2]; const s = await devices(t.db); const one = await s.A.settle(); await assert.rejects(s.B.settle(async () => true), /anden enhed/); assert.deepEqual(s.rows().length, 1); await s.B.sync(); await s.A.sync(); await s.B.sync();
  reg(s.B.db, s.B.db.visits.find((v) => v.status === 'planlagt'), 200, 50); S.undoRegistration(s.B.db, admin, late.id); const two = await s.B.settle(); assert.deepEqual(lines(two).map((l) => l.com).sort((a, b) => a - b), [-350, 100]);
  await s.B.sync(); await s.A.sync(); const f = await s.fresh(); for (const d of [s.A, s.B, f]) { const by = new Map(d.runs().map((r) => [r.id, lines(r)])); assert.deepEqual([by.size, by.get(one.id), by.get(two.id)], [2, lines(one), lines(two)]); assert.deepEqual(pend(d.db), []); }
});
test('uden net, ændrede beløb og manglende rettighed: intet er afregnet', async () => {
  const t = start(); const s = await devices(t.db); s.A.net = false; await assert.rejects(s.A.settle(), /Kræver net/); s.A.net = true;
  const seen = S.payKey(s.A.db, TO); s.B.v(t.vs[0].id).price = 500; await s.B.sync(); await assert.rejects(s.A.settle(s.A.sync, seen), /Beløbene er ændret/); await assert.rejects(S.settleShared(s.A.db, { id: 'm', role: 'medarbejder', employeeId: 'e2' }, TO, {}));
  assert.equal(s.rows().length, 0); assert.deepEqual(s.A.runs(), []); assert.equal((await s.A.settle()).totals.e2.com, 525);
});
test('svaret på afregningen gik tabt: næste synk viser den, intet afregnes igen, og besøgene er stemplet for alle', async () => {
  const t = start(); const s = await devices(t.db); s.A.lose = true; await assert.rejects(s.A.settle(), /Forbindelsen røg/); assert.deepEqual(s.A.runs(), []); await assert.rejects(s.A.settle(), /Intet at afregne/);
  for (const d of [s.A, await s.fresh()]) { assert.deepEqual(d.runs().map((r) => r.totals.e2.com), [700]); assert.deepEqual(pend(d.db), []); for (const v of t.vs) assert.ok(d.v(v.id).payroll); }
});
test('enheden lukkes, lige efter kørslen er oprettet: en anden enhed stempler besøgene og trækker en fortrydelse fra én gang', async () => {
  const t = start(); const s = await devices(t.db); await s.A.settle(); const id = t.vs[0].id; await s.B.sync(); assert.ok(s.B.v(id).payroll); S.undoRegistration(s.B.db, admin, id); assert.deepEqual(pend(s.B.db, id), [-350]); await s.B.sync(); await s.A.sync(); await s.B.sync();
  for (const d of [s.A, s.B, await s.fresh()]) assert.deepEqual([pend(d.db, id), D.payStamps(d.v(id)).length], [[-350], 1]); assert.ok(![...s.A.e.s.conflicts, ...s.B.e.s.conflicts].some((c) => /TO ENHEDER/.test(c.note)));
});
test('en ældre version af appen skriver kørslen som slettet: den lægges tilbage, og nummeret kan ikke genbruges imens', async () => {
  const t = start(); const s = await devices(t.db); const one = await s.A.settle(); const row = s.rows()[0]; await s.srv.pushCas('o', [{ kind: 'payrun', id: row.id, data: null, deleted: true, emps: [], ver: row.updated_at }]);
  await assert.rejects(s.B.settle(async () => true), /anden enhed/); await s.A.sync(); assert.equal(s.rows()[0].deleted, false); for (const d of [s.A, await s.fresh()]) assert.deepEqual(d.runs().map(lines), [lines(one)]);
});
test('medarbejdere ser ikke lønkørslerne', async () => {
  const t = start(); const s = await devices(t.db); await s.A.settle(); await s.A.sync(); assert.ok(!(await s.srv.as('medarbejder', 'e2').pull('o')).some((r) => r.kind === 'payrun'));
});
test('kunden slettes efter to lønkørsler: begge beløb består, og en fortrudt registrering trækkes stadig fra', () => {
  for (const undone of [false, true]) { const { db, vs: [v] } = start(1); const a = S.settlePayroll(db, admin, TO); db.visits.find((x) => x.id === v.id).price = 800; const b = S.settlePayroll(db, admin, TO); if (undone) S.undoRegistration(db, admin, v.id);
    eraseCustomer(db, v.customerId); const by = new Map(S.payrollRuns(db).map((r) => [r.id, r.totals.e2.com])); assert.deepEqual([by.get(a.id), by.get(b.id)], [350, -70]); assert.deepEqual(pend(db), undone ? [-280] : []);
    const x = JSON.stringify(db); assert.equal(eraseCustomer(db, v.customerId), false); assert.equal(JSON.stringify(db), x, 'gentagelig'); if (undone) { const s = db.visits.find((y) => y.id === v.id); assert.deepEqual([s.status, s.service], ['aflyst', 'Udført arbejde']); } }
});

const ways = {
  'slet aftale': (db, a) => S.deleteAgreement(db, admin, a.id, T),
  'flyt til anden rute': (db, a) => S.moveToRoute(db, admin, [a.id], db.routes.find((r) => r.id !== a.routeId && D.nextRouteDate(r, T)).id, T, UNTIL),
  'ændret rytme': (db, a) => { S.updateAgreement(db, a, { intervalWeeks: a.intervalWeeks + 1, anchorDate: a.anchorDate, seasonMonths: a.seasonMonths, active: true }, T); db.visits.push(...D.generateVisits(a, T, UNTIL, db.visits, db.closedDays)); },
  'ruteoptimering': (db, a) => S.applyRouteMoves(db, admin, [{ agreementIds: [a.id], addressId: a.addressId, toRoute: a.routeId, anchors: { [a.id]: a.anchorDate } }], T, UNTIL),
  'stop fast ydelse': (db, a) => S.removeFixedExtra(db, admin, a.id, T),
  'slet adresse': (db, a) => { db.addresses.push({ id: 'ny', customerId: a.customerId, street: 'Testvej 2' }); S.removeAddress(db, admin, a.addressId, { today: T }); },
};
for (const [name, go] of Object.entries(ways)) test(`${name}: et afregnet, fortrudt besøg forsvinder ikke, modposten kommer én gang, og kunden får stadig sin gang`, () => {
  const { db, vs: [v] } = start(1); const a = db.agreements.find((x) => x.id === v.agreementId); const one = S.settlePayroll(db, admin, TO); S.undoRegistration(db, admin, v.id); const day = db.visits.find((x) => x.id === v.id).plannedDate; go(db, a);
  const s = db.visits.find((x) => x.id === v.id); assert.ok(s, 'væk'); assert.deepEqual([s.status, s.payOnly, D.offPlan(s)], ['aflyst', true, true]); assert.match(D.undoBlock(s), /lønnen er afregnet/); assert.deepEqual(pend(db), [-350]);
  const two = S.settlePayroll(db, admin, TO); assert.deepEqual(pend(db), []); assert.deepEqual(S.payrollRuns(db).map((r) => [r.id, r.totals.e2.com]).sort(), [[one.id, 350], [two.id, -350]].sort());
  assert.equal(new Set(db.visits.map((x) => x.id)).size, db.visits.length, 'ens id'); if (name === 'ruteoptimering') { const again = () => db.visits.filter((x) => x.agreementId === a.id && x.status === 'planlagt' && x.plannedDate === day).length; assert.equal(again(), 1); S.planAhead(db, UNTIL); assert.equal(again(), 1); }
});
test('ruteoptimering fortrydes: besøget er planlagt igen, modposten består, og der er ét besøg den dag', () => {
  const { db, vs: [v] } = start(1); const a = db.agreements.find((x) => x.id === v.agreementId); S.settlePayroll(db, admin, TO); S.undoRegistration(db, admin, v.id); for (let i = 0; i < 2; i++) { const before = clone(db); ways.ruteoptimering(db, a); const op = S.planDelta(before, db); S.undoDelta(db, op, T);
    const s = db.visits.find((x) => x.id === v.id); assert.deepEqual([s.status, !!s.payOnly], ['planlagt', false]); assert.equal(db.visits.filter((x) => x.agreementId === a.id && x.plannedDate === s.plannedDate).length, 1); assert.deepEqual(pend(db), [-350]); }
});
test('en registrering fra en ældre rytme afløser et besøg med lønstempel: stemplet bliver', () => {
  const { db, vs: [v] } = start(1); S.settlePayroll(db, admin, TO); S.undoRegistration(db, admin, v.id); const p = db.visits.find((x) => x.id === v.id); const old = { ...clone(p), id: p.agreementId + '~gammel#1', status: 'udfoert', completion: { opId: 'z', at: T, by: 'e1' }, history: [], payroll: undefined }; const g = dropReplacedOccurrence(db, old); assert.equal(g.removed, v.id); assert.deepEqual([db.visits.find((x) => x.id === v.id).status, ...pend(db, v.id)], ['aflyst', -350]);
});
test('fortryd import afvises, når lønnen for et af besøgene er afregnet', () => {
  const { db, vs: [v] } = start(1); S.settlePayroll(db, admin, TO); S.undoRegistration(db, admin, v.id); db.visits.find((x) => x.id === v.id).importBatch = 'b'; db.imports = [{ batchId: 'b' }]; assert.throws(() => rollbackImport(db, 'b'), /allerede registreret/); assert.ok(db.visits.some((x) => x.id === v.id));
});
test('registreret arbejde overføres til den nye kunde efter en rydning: lønnen følger med og betales ikke igen', () => {
  const { db, vs: [v] } = start(1); const c = clone(db.customers.find((x) => x.id === v.customerId)); c.customerNo ||= '4711'; db.customers.find((x) => x.id === c.id).customerNo = c.customerNo; S.settlePayroll(db, admin, TO); const done = clone(db.visits.find((x) => x.id === v.id)); S.clearCustomerData(db, admin);
  db.customers.push({ ...c, id: 'ny' }); db.visits.push(done); S.resolveStranded(db, admin, v.id, 'overfoer'); assert.equal(db.visits.length, 1); assert.equal(db.visits[0].customerId, 'ny'); assert.deepEqual(pend(db), []); assert.deepEqual(S.payrollRuns(db).map((r) => r.totals.e2.com), [350]);
});
test('ryd kundedata: gamle kørsler vises ikke, og deres numre genbruges ikke på nogen enhed', async () => {
  const t = start(); const s = await devices(t.db); await s.A.settle(); await s.A.sync(); S.clearCustomerData(s.A.db, admin); await s.A.sync(); await s.B.sync();
  for (const d of [s.A, s.B, await s.fresh()]) { assert.deepEqual(d.runs(), []); assert.equal(D.nextPayRun(d.db).seq, 2); } assert.ok(!JSON.stringify(s.rows()).includes(t.vs[0].id));
});
test('backup fra før afregningen gendannes: intet afregnes igen, og kørslen består', async () => {
  const t = start(); const s = await devices(t.db); const backup = clone(s.A.db); const one = await s.A.settle(); await s.A.sync(); const id = t.vs[0].id; S.undoRegistration(s.A.db, admin, id); const undone = clone(s.A.db);
  for (const [cur, want] of [[s.B.db, []], [undone, [-350]]]) { if (cur === s.B.db) await s.B.sync(); const { db } = restoreBackup(cur, backup); assert.deepEqual(S.payrollRuns(db).map(lines), [lines(one)]); assert.deepEqual(pend(db), want); }
  const gone = clone(backup); gone.visits = gone.visits.filter((v) => v.id !== id); assert.deepEqual(pend(restoreBackup(undone, gone).db), [-350], 'fortrudt besøg, som backuppen ikke har');
  const local = start(); const b2 = clone(local.db); const r = S.settlePayroll(local.db, admin, TO); const { db } = restoreBackup(local.db, b2); assert.deepEqual([S.payrollRuns(db).map((x) => x.id), pend(db)], [[r.id], []], 'kun stempler');
});
test('enheden har mistet en kendt lønkørsel: den hentes igen og slettes ikke på serveren', async () => {
  const t = start(); const s = await devices(t.db); const one = await s.A.settle(); await s.A.sync(); s.A.db.payRuns = []; assert.ok(await s.A.sync()); assert.equal(s.rows()[0].deleted, false); assert.deepEqual(s.A.db.payRuns.map((r) => r.run), [one.id]);
});
test('optimering igen til samme startdato: lønsporet har gangens id, og kunden får stadig sin gang', () => {
  const { db, vs: [v0] } = start(1); const a = db.agreements.find((x) => x.id === v0.agreementId); ways.ruteoptimering(db, a); const v = db.visits.find((x) => x.agreementId === a.id && x.status === 'planlagt' && x.id.includes('~')); reg(db, v); S.settlePayroll(db, admin, TO); S.undoRegistration(db, admin, v.id); ways.ruteoptimering(db, a); S.planAhead(db, UNTIL);
  const day = db.visits.filter((x) => x.agreementId === a.id && x.plannedDate === v.plannedDate); assert.deepEqual(day.map((x) => [x.id, x.status]).sort(), [[v.id, 'aflyst'], [v.id + '+', 'planlagt']].sort()); assert.deepEqual(pend(db, v.id), [-350]);
});
test('backup fra før registreringen, og fra testdata', () => {
  const { db, vs: [v] } = start(1); const backup = clone(db); Object.assign(backup.visits.find((x) => x.id === v.id), { status: 'planlagt', completion: null, history: [] }); S.settlePayroll(db, admin, TO); S.undoRegistration(db, admin, v.id); assert.deepEqual(pend(restoreBackup(db, backup).db), [-350]);
  const cur = clone(db); cur.settings.realData = false; cur.payRuns = [{ id: 'loen-000001', seq: 1, run: 'p', at: T, to: T, lines: [{ visitId: 'x', e: 'e2', com: 1, base: 1 }], amounts: {} }]; const r = restoreBackup(cur, backup).db; assert.deepEqual([S.payrollRuns(r).length, D.nextPayRun(r).seq], [0, 2]);
});
/* ---- fund fra ChatGPT på #153 (8307657746) ---- */
test('A har oprettet kørslen, men ikke stemplet, da B fortryder og sletter aftalen: fortrydelsen gælder, og modposten kommer præcis én gang – i begge synkrækkefølger og ved tabt svar', async () => {
  for (const order of ['AB', 'BA']) for (const lost of [false, true]) { const t = start(1); const id = t.vs[0].id, ag = t.vs[0].agreementId; const s = await devices(t.db); let go; const gate = new Promise((r) => (go = r)); let inserted; const ready = new Promise((r) => (inserted = r)); const claim = s.A.e.claim.bind(s.A.e); s.A.e.claim = async (...a) => { const r = await claim(...a); inserted(); await gate; if (lost) throw new Error('svaret gik tabt'); return r; };
    const run = s.A.settle(); run.catch(() => {}); await ready; S.undoRegistration(s.B.db, admin, id); S.deleteAgreement(s.B.db, admin, ag, T); if (order === 'BA') assert.ok(await s.B.sync()); go(); if (lost) await assert.rejects(run, /Forbindelsen røg/); else await run;
    for (const d of order === 'BA' ? [s.A, s.B, s.A] : [s.A, s.B, s.A, s.B]) assert.ok(await d.sync()); for (const [n, d] of [['A', s.A], ['B', s.B], ['ny', await s.fresh()]]) { const why = [order, lost, n].join(); assert.deepEqual(pend(d.db), [-350], why); assert.deepEqual(d.runs().map((r) => r.totals.e2.com), [350], why); assert.equal(d.v(id).status, 'aflyst', why); assert.ok(!d.db.agreements.some((a) => a.id === ag), why); }
    await s.B.settle(); await s.B.sync(); await s.A.sync(); for (const d of [s.A, s.B]) assert.deepEqual(pend(d.db), []); }
});
const tombstone = async (s) => { const row = s.rows()[0]; await s.srv.pushCas('o', [{ kind: 'payrun', id: row.id, data: null, deleted: true, emps: [], ver: row.updated_at }]); };
test('en gammel app har slettet kørslen, og ingen har en kopi: en frisk enhed genskaber den ud fra stemplerne, og der kan afregnes videre uden at betale igen', async () => {
  const t = start(); const s = await devices(t.db); const one = await s.A.settle(); await s.A.sync(); await tombstone(s); const f = await s.fresh(); assert.deepEqual(f.runs().map((r) => [r.id, lines(r)]), [[one.id, lines(one)]]); assert.equal(s.rows()[0].deleted, false, 'lagt tilbage på serveren');
  reg(f.db, f.db.visits.find((v) => v.status === 'planlagt'), 200, 50); const two = await f.settle(); assert.deepEqual(two.lines.map((l) => l.com), [100]); await s.A.sync(); assert.deepEqual(s.A.runs().map((r) => r.id).sort(), [one.id, two.id].sort());
});
test('kørslen er slettet, og stemplerne mangler: der kan ikke afregnes, før den er tilbage, heller ikke efter flere synk, og nummeret genbruges aldrig', async () => {
  const t = start(); const s = await devices(t.db); await s.A.settle(); await tombstone(s); const f = await s.fresh(); for (let i = 0; i < 2; i++) { assert.deepEqual(D.lostPayRuns(f.db).map((r) => r.seq), [1]); await assert.rejects(f.settle(), /nr\. 1 mangler/); await f.sync(); }
  await assert.rejects(s.B.settle(), /nr\. 1 mangler/); assert.deepEqual(s.rows().map((r) => [r.id, r.deleted]), [['loen-000001', true]], 'intet skrevet'); assert.deepEqual(f.runs(), []);
});
/* fund fra ChatGPT på #153 (8308209579): den samme løn må aldrig stå i to kørsler */
test('enheden med kopien kommer sent tilbage: uanset rækkefølge, nyt arbejde og fortrydelse i mellemtiden indgår hvert besøg præcis én gang', async () => {
  for (const order of ['Af', 'fA']) for (const undo of [false, true]) { const why = [order, undo].join(); const t = start(1), s = await devices(t.db), id = t.vs[0].id; const one = await s.A.settle(); await tombstone(s); const f = await s.fresh(); await assert.rejects(f.settle(), /mangler/);
    const nv = f.db.visits.find((v) => v.status === 'planlagt'); reg(f.db, nv, 200, 50); if (undo) S.undoRegistration(f.db, admin, id); for (const d of order === 'Af' ? [s.A, f, s.A, f] : [f, s.A, f, s.A]) assert.ok(await d.sync());
    const two = await f.settle(); await s.A.sync(); for (const d of [s.A, f, await s.fresh()]) { assert.deepEqual(d.runs().map((r) => r.id).sort(), [one.id, two.id].sort(), why); assert.deepEqual(pend(d.db), [], why);
      const sum = (v) => d.runs().flatMap((r) => r.lines).filter((l) => l.visitId === v).reduce((n, l) => n + l.com, 0); assert.deepEqual([sum(id), sum(nv.id)], [undo ? 0 : 350, 100], why); } }
});
test('mangler kørslen, kan den hentes fra en backup: spærren forsvinder på alle enheder, og intet afregnes igen', async () => {
  const t = start(); const s = await devices(t.db); const one = await s.A.settle(); const backup = clone(s.A.db); await tombstone(s); const f = await s.fresh(); assert.equal(D.lostPayRuns(f.db).length, 1); f.db = restoreBackup(f.db, backup).db; assert.deepEqual(D.lostPayRuns(f.db), []); await f.sync(); await f.sync();
  for (const d of [f, await s.fresh()]) { assert.deepEqual(D.lostPayRuns(d.db), []); assert.deepEqual(d.runs().map(lines), [lines(one)]); assert.deepEqual(pend(d.db), []); }
});
test('enheden med kopien kommer tilbage, før der er taget stilling: den rigtige kørsel vinder, og spærren forsvinder', async () => {
  const t = start(); const s = await devices(t.db); const one = await s.A.settle(); await tombstone(s); const f = await s.fresh(); await s.A.sync(); await f.sync(); assert.deepEqual(D.lostPayRuns(f.db), []); assert.deepEqual(f.runs().map(lines), [lines(one)]); assert.deepEqual(pend(f.db), []);
});
/* fund fra ChatGPT på #153 (8308366632): spærren gælder alle veje til løngrundlaget */
const unstamp = async (s, id) => { const row = Object.values(s.srv.store.rows).find((r) => r.kind === 'visit' && r.id === id), data = clone(row.data); delete data.payroll; delete data.payrollHist; await s.srv.pushCas('o', [{ kind: 'visit', id, data, deleted: false, emps: row.emps, ver: row.updated_at }]); };
test('kørslen mangler, og kun nogle stempler er bevaret: den kan ikke hentes som løngrundlag, men vises som ufuldstændig; de andre kørsler er uændrede, og efter recovery er beløbet det rigtige', async () => {
  const t = start(2), s = await devices(t.db); const one = await s.A.settle(); reg(s.A.db, s.A.db.visits.find((v) => v.status === 'planlagt'), 200, 50); const two = await s.A.settle(); await s.A.sync(); await unstamp(s, t.vs[1].id);
  const row = s.rows().find((r) => r.id === 'loen-000001'); await s.srv.pushCas('o', [{ kind: 'payrun', id: row.id, data: null, deleted: true, emps: [], ver: row.updated_at }]); const z = await s.fresh(); assert.equal(D.lostPayRuns(z.db).length, 1);
  assert.deepEqual(z.runs().map((r) => [r.id, r.totals.e2.com]), [[two.id, 100]]); assert.deepEqual(S.payrollRuns(z.db, { partial: true }).map((r) => [r.id, !!r.incomplete]).sort(), [[one.id, true], [two.id, false]].sort()); await assert.rejects(z.settle(), /mangler/);
  await s.A.sync(); await z.sync(); for (const d of [s.A, z, await s.fresh()]) { assert.deepEqual(Object.fromEntries(d.runs().map((r) => [r.id, r.totals.e2.com])), { [one.id]: 700, [two.id]: 100 }); assert.ok(S.payrollRuns(d.db, { partial: true }).every((r) => !r.incomplete)); assert.deepEqual(pend(d.db), []); }
});
test('lokal afregning er også spærret, når en kørsel mangler, og når lønnen ellers afregnes i den fælles database; data uden fælles kørsler kan stadig afregnes lokalt', async () => {
  const t = start(1), s = await devices(t.db); await s.A.settle(); reg(s.A.db, s.A.db.visits.find((v) => v.status === 'planlagt'), 200, 50); const own = clone(s.A.db); assert.throws(() => S.settlePayroll(s.A.db, admin, TO), /fælles database/); assert.deepEqual(s.A.db, own, 'intet ændret');
  await tombstone(s); const z = await s.fresh(), before = clone(z.db); assert.throws(() => S.settlePayroll(z.db, admin, TO), /nr\. 1 mangler/); assert.deepEqual(z.db, before, 'intet ændret');
  const local = start(1); assert.equal(S.settlePayroll(local.db, admin, TO).totals.e2.com, 350); const cleared = start(1); cleared.db.payRuns = [D.voidPayRun({ id: 'loen-000001', seq: 1, run: 'x', at: T })]; assert.equal(S.settlePayroll(cleared.db, admin, TO).totals.e2.com, 350, 'testdata, der er ryddet');
});
