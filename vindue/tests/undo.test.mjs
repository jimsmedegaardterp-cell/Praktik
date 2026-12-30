// Fortryd optimering (plan-delta) og forældet forslag – syntetiske data (#103-audit).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import { seedDb } from '../js/seed.js';

const T = '2026-11-02'; const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const clone = (x) => JSON.parse(JSON.stringify(x));
const open = (db, agId) => db.visits.filter((v) => v.agreementId === agId && v.status === 'planlagt').map((v) => v.plannedDate).sort();

/** Optimering: flyt én aftale 7 dage frem fra næste uge (samme kode som Gennemfør i appen). */
function optimize(db, pickIdx = 0) {
  const a = db.agreements.filter((x) => x.routeId === 'r1' && x.intervalWeeks === 4)[pickIdx];
  const start = D.addDays(T, 7); const anchor = D.addDays(a.anchorDate, 7);
  S.applyRouteMoves(db, admin, [{ agreementIds: [a.id], addressId: a.addressId, anchors: { [a.id]: anchor } }], start, D.addDays(T, 180), {});
  return a;
}

test('fortryd optimering bevarer udførte besøg, noter og nye kunder, men fører planen tilbage', () => {
  const db = seedDb(T); S.planAhead(db, D.addDays(T, 180), T);
  const snap = clone(db); const a = optimize(db); const after = S.planState(db); const before = open(snap, a.id);
  assert.notDeepEqual(open(db, a.id), before, 'optimeringen har flyttet aftalens besøg');
  // efter optimeringen: medarbejderen udfører det første flyttede besøg, admin skriver en note og opretter en ny kunde
  const moved = db.visits.filter((v) => v.agreementId === a.id && v.status === 'planlagt' && !snap.visits.some((x) => x.id === v.id)).sort((x, y) => (x.plannedDate < y.plannedDate ? -1 : 1))[0];
  S.registerVisit(db, admin, moved.id, { result: 'udfoert', opId: 'op1' });
  const c = db.customers[0]; c.notes = 'Ny note efter optimeringen';
  db.customers.push({ id: 'cNy', name: 'Ny Kunde' }); db.addresses.push({ id: 'aNy', customerId: 'cNy', street: 'Ny vej 1', lat: 57.47, lng: 10.2 });
  db.agreements.push({ id: 'gNy', customerId: 'cNy', addressId: 'aNy', routeId: 'r2', service: 'Vinduesvask', price: 200, intervalWeeks: 4, durationMin: 20, anchorDate: D.addDays(T, 10), seasonMonths: [], active: true });
  S.planAhead(db, D.addDays(T, 180), T); const nyBesog = open(db, 'gNy');
  assert.ok(nyBesog.length > 0);

  const r = S.undoPlan(db, snap, admin, T, after);
  assert.deepEqual(r.conflicts, [], 'intet af optimeringens plan er ændret i hånden');
  assert.equal(db.agreements.find((x) => x.id === a.id).anchorDate, snap.agreements.find((x) => x.id === a.id).anchorDate, 'aftalens dato er tilbage');
  assert.equal(db.visits.find((v) => v.id === moved.id)?.status, 'udfoert', 'det udførte besøg er bevaret');
  assert.equal(db.customers.find((x) => x.id === c.id).notes, 'Ny note efter optimeringen', 'noten er bevaret');
  assert.deepEqual(open(db, 'gNy'), nyBesog, 'den nye kundes besøg er bevaret');
  // den gang, der blev udført, planlægges ikke igen; resten af den gamle plan er tilbage
  const half = 14; const doneDate = moved.plannedDate;
  assert.deepEqual(open(db, a.id), before.filter((d) => Math.abs(D.diffDays(d, doneDate)) > half), 'gammel plan minus den udførte gang');
  assert.equal(r.skipped.length, 1); assert.ok(r.restored > 0);
  assert.ok(!db.visits.some((v) => v.agreementId === a.id && v.status === 'planlagt' && !snap.visits.some((s) => s.id === v.id)), 'ingen af optimeringens besøg står tilbage');
  // ingen dobbeltbesøg: hver aftale har højst ét planlagt besøg pr. dato
  const keys = db.visits.filter((v) => v.status === 'planlagt').map((v) => v.agreementId + v.plannedDate);
  assert.equal(new Set(keys).size, keys.length);
});

test('fortryd uden ændringer siden = præcis den gamle plan; stoppet aftale genopstår ikke', () => {
  const db = seedDb(T); S.planAhead(db, D.addDays(T, 180), T); const snap = clone(db);
  const a = optimize(db); S.undoPlan(db, snap, admin, T);
  const plan = (x) => x.visits.filter((v) => v.status === 'planlagt').map((v) => v.id + v.plannedDate).sort();
  void plan;
  assert.deepEqual(plan(db), plan(snap));
  const db2 = seedDb(T); S.planAhead(db2, D.addDays(T, 180), T); const snap2 = clone(db2);
  const a2 = optimize(db2); a2.active = false; db2.visits = db2.visits.filter((v) => !(v.agreementId === a2.id && v.status === 'planlagt'));
  S.undoPlan(db2, snap2, admin, T);
  assert.deepEqual(open(db2, a2.id), [], 'aftalen er stoppet efter optimeringen – dens gamle besøg kommer ikke tilbage');
  assert.ok(a.id);
});

const plan = (x) => x.visits.filter((v) => v.status === 'planlagt').map((v) => v.id + v.plannedDate).sort();

test('fortryd fører kun det tilbage, der stadig står som optimeringen efterlod det (review: før/efter-værdier)', () => {
  const db = seedDb(T); S.planAhead(db, D.addDays(T, 180), T); const snap = clone(db);
  const a = optimize(db, 0); const b = optimize(db, 1); const after = S.planState(db);
  // efter optimeringen: Jim flytter selv aftale b's dato og laver en dagsplan; en note på en kunde
  const bAg = db.agreements.find((x) => x.id === b.id); const bAnchor = D.addDays(bAg.anchorDate, 2); bAg.anchorDate = bAnchor; bAg.idPrefix = `${b.id}~${bAnchor}`;
  const bOpen = open(db, b.id);
  const dpDay = D.addDays(T, 21); (db.dayPlans ||= {})[dpDay] = { mode: 'manual', order: ['x'] };
  const r = S.undoPlan(db, snap, admin, T, after);
  assert.equal(db.agreements.find((x) => x.id === a.id).anchorDate, snap.agreements.find((x) => x.id === a.id).anchorDate, 'a er ført tilbage');
  assert.equal(db.agreements.find((x) => x.id === b.id).anchorDate, bAnchor, 'b er ændret i hånden siden → bevaret');
  assert.deepEqual(open(db, b.id), bOpen, 'og b\'s besøg er urørte');
  assert.deepEqual(db.dayPlans[dpDay], { mode: 'manual', order: ['x'] }, 'ny dagsplan bevaret');
  assert.deepEqual(r.conflicts.map((c) => c.kind).sort(), ['aftale', 'dagsplan']);
  assert.deepEqual(open(db, a.id), open(snap, a.id));
});

test('fortryd alt: tilbage til før første optimering efter flere optimeringer', () => {
  const db = seedDb(T); S.planAhead(db, D.addDays(T, 180), T); const orig = clone(db);
  optimize(db, 0); const mid = clone(db); optimize(db, 1); optimize(db, 0); // samme aftale optimeret to gange
  const afterLast = S.planState(db);
  const r = S.undoPlan(db, orig, admin, T, afterLast);
  assert.deepEqual(r.conflicts, []); assert.deepEqual(plan(db), plan(orig), 'præcis den oprindelige plan');
  for (const ag of orig.agreements) assert.deepEqual(db.agreements.find((x) => x.id === ag.id).anchorDate, ag.anchorDate);
  assert.notDeepEqual(plan(mid), plan(orig));
});

test('forældet forslag: fingeraftrykket skifter ved ændringer i planlægningsdata, ikke ved noter', () => {
  const db = seedDb(T); S.planAhead(db, D.addDays(T, 180), T); const fp = S.planFingerprint(db);
  assert.equal(S.planFingerprint(clone(db)), fp, 'samme data → samme aftryk');
  const re = clone(db); re.visits.reverse(); re.agreements.reverse(); assert.equal(S.planFingerprint(re), fp, 'rækkefølgen (fx efter synk) er ligegyldig');
  const n = clone(db); n.customers[0].notes = 'x'; assert.equal(S.planFingerprint(n), fp, 'en note ændrer ikke planen');
  const v = clone(db); const pv = v.visits.find((x) => x.status === 'planlagt'); S.registerVisit(v, admin, pv.id, { result: 'udfoert', opId: 'o' });
  assert.notEqual(S.planFingerprint(v), fp, 'et udført besøg');
  const ag = clone(db); ag.agreements[0].active = false; assert.notEqual(S.planFingerprint(ag), fp, 'en stoppet aftale');
  const cd = clone(db); (cd.closedDays ||= []).push(D.addDays(T, 20)); assert.notEqual(S.planFingerprint(cd), fp, 'en ny fridag');
  const sy = clone(db); sy.visits.push({ ...sy.visits[0], id: 'ny', status: 'planlagt', plannedDate: D.addDays(T, 30) }); assert.notEqual(S.planFingerprint(sy), fp, 'et nyt besøg fra en anden enhed');
  const ad = clone(db); ad.addresses[0].lat += 0.01; assert.notEqual(S.planFingerprint(ad), fp, 'en flyttet adresse');
  const du = clone(db); du.agreements[0].durationMin += 5; assert.notEqual(S.planFingerprint(du), fp, 'en ændret varighed');
  const o = { maxDay: 540, startPoint: { lat: 57.47, lng: 10.2 }, stopMin: 0, saMs: 1000 };
  assert.equal(S.planFingerprint(db, o), S.planFingerprint(db, { ...o, saMs: 99999, seed: 3 }), 'beregningstiden er ligegyldig');
  assert.notEqual(S.planFingerprint(db, o), S.planFingerprint(db, { ...o, maxDay: 480 }), 'en anden maks.-dag');
  assert.notEqual(S.planFingerprint(db, o), S.planFingerprint(db, { ...o, startPoint: { lat: 57.5, lng: 10.2 } }), 'et andet startpunkt');
});
