// Fortryd optimering/rutebygning (ændringslog pr. operation) og forældet forslag – syntetiske data (#108-review).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as O from '../js/optimizer.js';
import { seedDb } from '../js/seed.js';

const T = '2026-11-02'; const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const clone = (x) => JSON.parse(JSON.stringify(x));
const plan = (x) => x.visits.filter((v) => v.status === 'planlagt').map((v) => v.id + '@' + v.plannedDate).sort();
const openOf = (db, agId) => db.visits.filter((v) => v.agreementId === agId && v.status === 'planlagt').map((v) => v.plannedDate).sort();
const copy = (db) => clone({ agreements: db.agreements, routes: db.routes, visits: db.visits, dayPlans: db.dayPlans || {} });
const base = () => { const db = seedDb(T); S.planAhead(db, D.addDays(T, 180), T); return db; };
const ag4 = (db, i = 0) => db.agreements.filter((x) => x.routeId === 'r1' && x.intervalWeeks === 4)[i];

/** Én operation som i appen: kopi før → ændring → delta synkront. */
function op(db, fn) { const before = copy(db); fn(); return { at: new Date().toISOString(), kind: 'optimering', delta: S.planDelta(before, db) }; }
/** Optimering: flyt én aftale `days` dage frem fra næste uge (samme kode som Gennemfør). */
const optimize = (db, a, days = 7, until = D.addDays(T, 180)) => op(db, () => S.applyRouteMoves(db, admin, [{ agreementIds: [a.id], addressId: a.addressId, anchors: { [a.id]: D.addDays(a.anchorDate, days) } }], D.addDays(T, 7), until, {}));

test('fortryd fører optimeringen tilbage og bevarer udført besøg, note og ny kunde', () => {
  const db = base(); const orig = clone(db); const a = ag4(db); const o1 = optimize(db, a);
  assert.notDeepEqual(openOf(db, a.id), openOf(orig, a.id));
  db.customers[0].notes = 'Ny note';
  db.customers.push({ id: 'cNy', name: 'Ny' }); db.addresses.push({ id: 'aNy', customerId: 'cNy', street: 'Ny vej 1', lat: 57.47, lng: 10.2 });
  db.agreements.push({ id: 'gNy', customerId: 'cNy', addressId: 'aNy', routeId: 'r2', service: 'Vinduesvask', price: 200, intervalWeeks: 4, durationMin: 20, anchorDate: D.addDays(T, 10), seasonMonths: [], active: true });
  S.planAhead(db, D.addDays(T, 180), T); const ny = openOf(db, 'gNy'); assert.ok(ny.length);
  const r = S.undoOps(db, admin, [o1], T);
  assert.deepEqual(r.conflicts, []); assert.equal(db.agreements.find((x) => x.id === a.id).anchorDate, a.anchorDate);
  assert.deepEqual(openOf(db, a.id), openOf(orig, a.id), 'præcis den gamle plan');
  assert.equal(db.customers[0].notes, 'Ny note'); assert.deepEqual(openOf(db, 'gNy'), ny);
});

test('P1.1: nye besøg på en uberørt aftale og en ny rute bevares (ingen konflikt)', () => {
  const db = base(); const A = ag4(db, 0), B = ag4(db, 1); const o1 = optimize(db, B);
  // efter optimeringen: et almindeligt nyt besøg på A (Planlæg mere / manuelt) og en ny, tom rute
  const v0 = db.visits.find((v) => v.agreementId === A.id && v.status === 'planlagt');
  db.visits.push({ ...clone(v0), id: 'A-ekstra', plannedDate: D.addDays(T, 40), rhythmDate: D.addDays(T, 40), manual: true });
  db.routes.push({ id: 'rNy', name: 'Ny rute', intervalWeeks: 4, anchorDate: D.addDays(T, 14), order: [] });
  const r = S.undoOps(db, admin, [o1], T);
  assert.ok(db.visits.some((v) => v.id === 'A-ekstra'), 'nyt besøg bevaret'); assert.ok(db.routes.some((x) => x.id === 'rNy'), 'ny rute bevaret');
  assert.deepEqual(r.conflicts, []);
});

for (const optUntil of [180, 250]) test(`Planlæg mere efter optimeringen (horisont ${optUntil} → 300 dage): fortryd giver straks den gamle serie til samme horisont – uden ekstra planlægning`, () => {
  const db = base(); const orig = clone(db); const a = ag4(db); const o1 = optimize(db, a, 7, D.addDays(T, optUntil));
  S.planAhead(db, D.addDays(T, 300), T); // "Planlæg mere" efter optimeringen – nye besøg i optimeringens rytme
  const lastAfter = db.visits.filter((v) => v.agreementId === a.id).reduce((m, v) => (v.rhythmDate > m ? v.rhythmDate : m), '');
  const r = S.undoOps(db, admin, [o1], T); assert.ok(r.regenerated > 0); assert.deepEqual(r.conflicts, []);
  const want = clone(orig); S.planAhead(want, D.addDays(lastAfter, 0), T); // den gamle serie frem til den horisont, der fandtes
  assert.deepEqual(openOf(db, a.id), openOf(want, a.id), 'direkte efter fortryd: fuldt antal, gamle rytmedatoer');
  assert.deepEqual(db.visits.filter((v) => v.agreementId === a.id).map((v) => v.id).sort(), want.visits.filter((v) => v.agreementId === a.id).map((v) => v.id).sort(), 'og den gamle rækkes id\'er');
  S.planAhead(db, D.addDays(T, 120)); // appens normale genindlæsning
  assert.deepEqual(openOf(db, a.id), openOf(want, a.id), 'uændret efter genindlæsning');
});

test('slettet kunde efter optimeringen: fortryd genindsætter hverken aftale eller besøg (heller ikke uparret kantbesøg)', () => {
  const db = base(); const a = ag4(db); const o1 = optimize(db, a, 7, D.addDays(T, 120)); // kortere horisont → gamle kantbesøg er uparrede
  const unpaired = o1.delta.visits.filter((e) => e.del).length - o1.delta.visits.filter((e) => e.add).length; assert.ok(unpaired >= 1, 'der findes uparrede gamle besøg');
  S.deleteCustomer(db, admin, a.customerId);
  const r = S.undoOps(db, admin, [o1], T);
  assert.equal(db.agreements.find((x) => x.id === a.id).active, false); assert.equal(db.customers.find((c) => c.id === a.customerId).deleted, true);
  assert.equal(db.visits.filter((v) => v.agreementId === a.id && v.status === 'planlagt').length, 0, 'ingen planlagte besøg genopstår');
  assert.equal(db.agreements.find((x) => x.id === a.id).anchorDate, o1.delta.agreements.find((e) => e.id === a.id).a.anchorDate, 'aftalen er ikke ført tilbage');
  assert.ok(r.conflicts.some((c) => c.kind === 'aftale' && /slettet|stoppet/.test(c.why)));
});

test('stoppet aftale eller flyttet adresse efter optimeringen: ikke ført tilbage', () => {
  for (const change of ['stop', 'adresse']) {
    const db = base(); const a = ag4(db); const o1 = optimize(db, a);
    const ag = db.agreements.find((x) => x.id === a.id);
    if (change === 'stop') { ag.active = false; db.visits = db.visits.filter((v) => v.agreementId !== a.id || v.status !== 'planlagt'); }
    else db.addresses.find((x) => x.id === a.addressId).customerId = 'andenKunde';
    const r = S.undoOps(db, admin, [o1], T);
    assert.ok(!db.visits.some((v) => v.agreementId === a.id && v.status === 'planlagt' && o1.delta.visits.some((e) => e.del?.id === v.id)), change + ': gamle besøg kommer ikke igen');
    assert.ok(r.conflicts.some((c) => c.kind === 'aftale'), change);
  }
});

test('P1.2: fortryd alt bevarer manuel ændring mellem to optimeringer', () => {
  const db = base(); const orig = clone(db); const B = ag4(db, 1);
  const o1 = optimize(db, B, 7);
  const R = db.routes.find((x) => x.id === 'r2'); const emp0 = R.employeeId; R.employeeId = 'eX'; // manuel ændring ind imellem
  const o2 = optimize(db, db.agreements.find((x) => x.id === B.id), 3);
  const r = S.undoOps(db, admin, [o1, o2], T);
  assert.equal(db.routes.find((x) => x.id === 'r2').employeeId, 'eX', 'manuel ændring bevaret'); assert.notEqual(emp0, 'eX');
  assert.deepEqual(r.conflicts, []); assert.deepEqual(plan(db), plan(orig), 'ellers præcis den oprindelige plan');
});

test('fortryd alt efter tre operationer (samme aftale to gange + en anden) → præcis udgangspunktet', () => {
  const db = base(); const orig = clone(db); const A = ag4(db, 0), B = ag4(db, 1);
  const o1 = optimize(db, A, 7); const o2 = optimize(db, B, 5); const o3 = optimize(db, db.agreements.find((x) => x.id === A.id), -3);
  const r = S.undoOps(db, admin, [o1, o2, o3], T); assert.deepEqual(r.conflicts, []); assert.deepEqual(plan(db), plan(orig));
  for (const g of orig.agreements) assert.equal(db.agreements.find((x) => x.id === g.id).anchorDate, g.anchorDate);
});

for (const W of [4, 8, 12, 16]) test(`P1.3: et udført nyt besøg erstatter kun sin egen gang (${W} uger)`, () => {
  const db = base(); const a = db.agreements.find((x) => x.intervalWeeks === 4 && x.routeId === 'r1');
  a.intervalWeeks = W; a.idPrefix = a.id + '~w' + W; db.visits = db.visits.filter((v) => v.agreementId !== a.id || v.status !== 'planlagt'); S.planAhead(db, D.addDays(T, 400), T);
  const orig = clone(db); const o1 = optimize(db, a, 7, D.addDays(T, 400));
  const news = db.visits.filter((v) => v.agreementId === a.id && v.status === 'planlagt' && !orig.visits.some((x) => x.id === v.id)).sort((x, y) => (x.rhythmDate < y.rhythmDate ? -1 : 1));
  assert.ok(news.length >= 2, 'mindst to nye gange');
  S.registerVisit(db, admin, news[0].id, { result: 'udfoert', opId: 'op1' }); // første nye gang udført
  const r = S.undoOps(db, admin, [o1], T);
  const oldOpen = orig.visits.filter((v) => v.agreementId === a.id && v.status === 'planlagt' && v.plannedDate >= D.addDays(T, 7)).sort((x, y) => (x.rhythmDate < y.rhythmDate ? -1 : 1));
  const restored = oldOpen.filter((v) => db.visits.some((x) => x.id === v.id && x.status === 'planlagt'));
  assert.equal(restored.length, oldOpen.length - 1, 'præcis én gammel gang mangler (den udførte erstatter den)');
  assert.ok(!restored.some((v) => v.id === oldOpen[0].id), 'det er den gamle gang, der hører til den udførte');
  assert.equal(r.conflicts.length, 1); assert.equal(db.visits.find((v) => v.id === news[0].id).status, 'udfoert');
});

test('prisregulering efter optimeringen følger med tilbage; et flyttet besøg bevares som konflikt', () => {
  const db = base(); const a = ag4(db); const o1 = optimize(db, a);
  const news = db.visits.filter((v) => v.agreementId === a.id && v.status === 'planlagt' && o1.delta.visits.some((e) => e.add?.id === v.id)).sort((x, y) => (x.rhythmDate < y.rhythmDate ? -1 : 1));
  for (const v of news) v.price = 999; db.agreements.find((x) => x.id === a.id).price = 999; // prisregulering
  news[1].history.push({ at: 'x', action: 'flyttet' }); news[1].plannedDate = D.addDays(news[1].plannedDate, 1); // flyttet i hånden
  const r = S.undoOps(db, admin, [o1], T);
  const open = db.visits.filter((v) => v.agreementId === a.id && v.status === 'planlagt' && v.plannedDate >= D.addDays(T, 7));
  assert.ok(open.every((v) => v.price === 999), 'den nye pris er ført over på de gamle gange');
  assert.ok(db.visits.some((v) => v.id === news[1].id), 'det flyttede besøg er bevaret'); assert.equal(r.conflicts.length, 1);
});

test('dagsplan og rute ændret efter operationen bevares; ældre fortryd-punkt afvises', () => {
  const db = base(); const a = ag4(db); const d = D.addDays(T, 21);
  (db.dayPlans ||= {})[d] = { mode: 'manual', order: ['x'] };
  const o1 = op(db, () => { S.applyRouteMoves(db, admin, [{ agreementIds: [a.id], addressId: a.addressId, anchors: { [a.id]: D.addDays(a.anchorDate, 7) } }], D.addDays(T, 7), D.addDays(T, 180), {}); delete db.dayPlans[d]; db.routes[0].name = 'Omdøbt af opt'; });
  db.dayPlans[d] = { mode: 'manual', order: ['y'] }; db.routes[0].name = 'Omdøbt af Jim';
  const r = S.undoOps(db, admin, [o1], T);
  assert.deepEqual(db.dayPlans[d], { mode: 'manual', order: ['y'] }); assert.equal(db.routes[0].name, 'Omdøbt af Jim');
  assert.deepEqual(r.conflicts.map((c) => c.kind).sort(), ['dagsplan', 'rute']);
  assert.throws(() => S.undoOps(db, admin, [{ at: 'x', delta: { agreements: [] } }], T), /ældre version/);
});

test('fortryd rutebygning: ruter og rutevalg tilbage, udført besøg beholder sin rute, ny rute i brug bevares', () => {
  const db = base(); const orig = clone(db); const a = ag4(db); optimize(db, a); const mid = clone(db);
  const P = S.planRoutesFromCalendar(db, { fromIso: T, excludeRouteIds: [], startPoint: { lat: 57.47, lng: 10.2 }, defaultEmployeeId: 'e1' });
  assert.equal(JSON.stringify(S.planRoutesFromCalendar(db, { fromIso: T, excludeRouteIds: [], startPoint: { lat: 57.47, lng: 10.2 }, defaultEmployeeId: 'e1' })), JSON.stringify(P), 'forhåndsvisningen er deterministisk (genberegning før Gem giver samme forslag)');
  const o2 = op(db, () => S.applyRouteRebuild(db, admin, P, T)); o2.kind = 'rutebygning';
  assert.ok(o2.delta.agreements.length || o2.delta.routes.length, 'rutebygningen har ændret noget');
  const v = db.visits.find((x) => x.status === 'planlagt' && o2.delta.visits.some((e) => e.id === x.id && e.ks.includes('routeId')));
  S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'op2' }); const vr = db.visits.find((x) => x.id === v.id).routeId;
  const r = S.undoOps(db, admin, [o2], T);
  assert.equal(db.visits.find((x) => x.id === v.id).routeId, vr, 'det udførte besøg beholder ruten, det blev kørt på');
  for (const g of mid.agreements) assert.equal(db.agreements.find((x) => x.id === g.id).routeId, g.routeId, 'aftalernes rute tilbage');
  const keep = new Set(db.visits.filter((x) => x.status !== 'planlagt').map((x) => x.routeId));
  for (const rt of db.routes) assert.ok(mid.routes.some((x) => x.id === rt.id) || keep.has(rt.id), 'nye ruter fjernet, undtagen hvor et udført besøg bruger dem');
  assert.ok(r.conflicts.every((c) => c.kind === 'rute' && c.why === 'i brug')); void orig;
});

// (lukkedage indgår ikke i motoren i dag – se issue; når de gør, er de automatisk med i fingeraftrykket)
test('forældet forslag: fingeraftrykket er motorens eget problem (rytmedato, varighed, adresse, indstillinger)', () => {
  const db = base(); const opts = { mode: 'free', start: D.addDays(T, 7), startPoint: { lat: 57.47, lng: 10.2 }, maxDay: 540, factor: 1, saMs: 1000, seed: 1 };
  const fp = (x, o = opts) => O.problemHash(O.problemFor(x, o));
  const f0 = fp(db); assert.equal(fp(clone(db)), f0, 'samme data → samme fingeraftryk'); assert.equal(fp(db, { ...opts, saMs: 9999, seed: 3 }), f0, 'beregningstid er ligegyldig');
  const first = (x) => x.visits.filter((v) => v.status === 'planlagt' && !v.manual && v.plannedDate >= opts.start).sort((p, q) => (p.plannedDate < q.plannedDate ? -1 : 1))[0];
  const ch = [
    ['rytmedato', (x) => { const v = first(x); v.rhythmDate = D.addDays(v.rhythmDate, 1); }],
    ['udført besøg', (x) => { first(x).status = 'udfoert'; }],
    ['varighed', (x) => { x.agreements[0].durationMin += 5; }],
    ['adresse', (x) => { x.addresses[0].lat += 0.01; }],
  ];
  for (const [n, f] of ch) { const x = clone(db); f(x); assert.notEqual(fp(x), f0, n); }
  assert.notEqual(fp(db, { ...opts, maxDay: 480 }), f0, 'maks.-dag'); assert.notEqual(fp(db, { ...opts, startPoint: { lat: 57.5, lng: 10.2 } }), f0, 'startpunkt');
  const x = clone(db); x.customers[0].notes = 'note'; x.audit = [...(x.audit || []), { a: 1 }]; assert.equal(fp(x), f0, 'noter/audit påvirker ikke forslaget');
  // workerens fingeraftryk (før søgningen) = det appen regner igen før Gennemfør
  const res = O.optimizeAll(clone(db), { ...opts, saMs: 200, timeMs: 200 }); assert.equal(res.fp, f0);
});

/* --- #108 review: huller i horisonten efter fortryd (manuelt flyttet/afsluttet senere gang) --- */
/** Aftale med anker 4/1-2027 planlagt til 4/7; optimeret til 11/1 (samme horisont); "Planlæg mere" længere frem. */
function holeCase(W) {
  const db = seedDb(T); const a = ag4(db); a.intervalWeeks = W; a.anchorDate = '2027-01-04'; a.seasonMonths = []; delete a.idPrefix;
  db.visits = db.visits.filter((v) => v.agreementId !== a.id); S.planAhead(db, '2027-07-04', T);
  const o1 = op(db, () => S.applyRouteMoves(db, admin, [{ agreementIds: [a.id], addressId: a.addressId, anchors: { [a.id]: '2027-01-11' } }], D.addDays(T, 7), '2027-07-04', {}));
  const H = D.addDays('2027-07-04', 2 * W * 7 + 5); S.planAhead(db, H, T); // "Planlæg mere" – nye gange i optimeringens rytme
  const gen = db.visits.filter((v) => v.agreementId === a.id && !o1.delta.visits.some((e) => e.id === v.id)).sort((x, y) => (x.rhythmDate < y.rhythmDate ? -1 : 1));
  assert.ok(gen.length >= 2, 'mindst to gange dannet efter optimeringen');
  return { db, a, o1, H, last: gen[gen.length - 1], h: Math.round((W * 7) / 2) };
}
/** Invarianter: hver gang i den gamle rytme frem til horisonten har præcis ét besøg inden for en halv periode – ingen huller, ingen dubletter. */
function noHoles(db, a, until, h, msg) {
  const mine = db.visits.filter((v) => v.agreementId === a.id).map((v) => v.rhythmDate || v.plannedDate).sort();
  for (let i = 1; i < mine.length; i++) assert.ok(D.diffDays(mine[i - 1], mine[i]) > h, `${msg}: dublet ${mine[i - 1]} / ${mine[i]}`);
  for (let k = 0; ; k++) { const r = D.rhythmDate(a, k); if (r > until) break;
    assert.ok(mine.some((d) => Math.abs(D.diffDays(d, r)) <= h), `${msg}: hul ved ${r} (${mine.join(', ')})`); }
  return mine.length;
}
for (const W of [4, 8, 12, 16]) for (const kind of ['flyttet', 'udført']) test(`fortryd med ${kind} senere gang (${W} uger): ingen huller og ingen dubletter – straks, efter Planlæg mere og efter genindlæsning`, () => {
  const { db, a, o1, H, last, h } = holeCase(W);
  if (kind === 'flyttet') S.moveVisit(db, admin, last.id, D.addDays(last.plannedDate, 1), 'keep');
  else S.registerVisit(db, admin, last.id, { result: 'udfoert', opId: 'q' + W });
  const r = S.undoOps(db, admin, [o1], T);
  const ag = db.agreements.find((x) => x.id === a.id); assert.equal(ag.anchorDate, '2027-01-04');
  const kept = db.visits.find((v) => v.id === last.id); assert.ok(kept, `den ${kind}e gang er bevaret`);
  if (kind === 'flyttet') assert.equal(kept.plannedDate, D.addDays(last.plannedDate, 1)); else assert.equal(kept.status, 'udfoert');
  const until = last.rhythmDate; const n = noHoles(db, ag, until, h, 'straks efter fortryd');
  if (W === 4 && kind === 'flyttet') { assert.equal(n, 9, 'ChatGPTs eksempel: 4/1 … 19/7 + det flyttede besøg'); assert.ok(r.regenerated >= 1); }
  S.planAhead(db, H, T); assert.equal(noHoles(db, ag, until, h, 'efter Planlæg mere'), n);
  S.planAhead(db, D.addDays(T, 120)); assert.equal(noHoles(db, ag, until, h, 'efter genindlæsning'), n);
});

test('fortryd genskaber ikke en gang, der er slettet efter optimeringen (heller ikke i et hul), og fylder stadig de øvrige', () => {
  const { db, a, o1, last, h } = holeCase(4);
  S.moveVisit(db, admin, last.id, D.addDays(last.plannedDate, 1), 'keep');
  const gone = o1.delta.visits.filter((e) => e.add && e.add.agreementId === a.id).map((e) => e.add).sort((x, y) => (x.rhythmDate < y.rhythmDate ? -1 : 1))[2];
  db.visits = db.visits.filter((v) => v.id !== gone.id); // slettet siden (fx fra en anden enhed)
  S.undoOps(db, admin, [o1], T);
  const mine = db.visits.filter((v) => v.agreementId === a.id).map((v) => v.rhythmDate).sort();
  assert.ok(!mine.some((d) => Math.abs(D.diffDays(d, gone.rhythmDate)) <= h), 'den slettede gang kommer ikke igen');
  assert.ok(mine.includes('2027-07-19'), 'hullet efter den flyttede gang er stadig fyldt');
});

test('fortryd genskaber ikke en gang i serien dannet efter optimeringen, som er slettet siden (hul i serien)', () => {
  const db = seedDb(T); const a = ag4(db); a.anchorDate = '2027-01-04'; a.seasonMonths = []; delete a.idPrefix;
  db.visits = db.visits.filter((v) => v.agreementId !== a.id); S.planAhead(db, '2027-07-04', T);
  const o1 = op(db, () => S.applyRouteMoves(db, admin, [{ agreementIds: [a.id], addressId: a.addressId, anchors: { [a.id]: '2027-01-11' } }], D.addDays(T, 7), '2027-07-04', {}));
  S.planAhead(db, '2027-10-20', T); // dannet i optimeringens rytme: 26/7, 23/8, 20/9, 18/10
  const gen = db.visits.filter((v) => v.agreementId === a.id && !o1.delta.visits.some((e) => e.id === v.id)).sort((x, y) => (x.rhythmDate < y.rhythmDate ? -1 : 1));
  assert.deepEqual(gen.map((v) => v.rhythmDate), ['2027-07-26', '2027-08-23', '2027-09-20', '2027-10-18']);
  db.visits = db.visits.filter((v) => v.id !== gen[1].id); // 23/8 slettet siden
  S.moveVisit(db, admin, gen[3].id, '2027-10-19', 'keep'); // sidste gang flyttet i hånden
  S.undoOps(db, admin, [o1], T);
  const mine = db.visits.filter((v) => v.agreementId === a.id).map((v) => v.rhythmDate).sort();
  assert.deepEqual(mine, ['2027-01-04', '2027-02-01', '2027-03-01', '2027-03-29', '2027-04-26', '2027-05-24', '2027-06-21', '2027-07-19', '2027-09-13', '2027-10-18'],
    'gamle rytme fyldt (19/7, 13/9), 16/8 udeladt som den slettede gang, den flyttede gang bevaret');
});

test('fortryd uden ændringer bagefter giver præcis den tidligere plan – også med et hul, der fandtes før optimeringen', () => {
  const db = seedDb(T); const a = ag4(db); a.anchorDate = '2027-01-04'; a.seasonMonths = []; delete a.idPrefix;
  db.visits = db.visits.filter((v) => v.agreementId !== a.id); S.planAhead(db, '2027-07-04', T);
  db.visits = db.visits.filter((v) => !(v.agreementId === a.id && v.rhythmDate === '2027-03-01')); // hul fra før (fx en tidligere sletning)
  const orig = clone(db.visits.filter((v) => v.agreementId === a.id)); assert.equal(orig.length, 6);
  const o1 = op(db, () => S.applyRouteMoves(db, admin, [{ agreementIds: [a.id], addressId: a.addressId, anchors: { [a.id]: '2027-01-11' } }], D.addDays(T, 7), '2027-07-04', {}));
  const r = S.undoOps(db, admin, [o1], T);
  assert.equal(r.regenerated, 0); assert.deepEqual(r.conflicts, []);
  const byId = (xs) => xs.map((v) => v.id + '@' + v.rhythmDate + '@' + v.plannedDate).sort();
  assert.deepEqual(byId(db.visits.filter((v) => v.agreementId === a.id)), byId(orig), 'præcis de 6 oprindelige besøg – hullet 1/3 består');
  S.planAhead(db, D.addDays(T, 120)); assert.deepEqual(byId(db.visits.filter((v) => v.agreementId === a.id)), byId(orig), 'også efter genindlæsning');
});

test('optimering, der selv forlængede horisonten (uden Planlæg mere bagefter): fortryd giver præcis den tidligere plan', () => {
  const db = base(); const orig = clone(db); const a = ag4(db); const o1 = optimize(db, a, 7, D.addDays(T, 250));
  assert.ok(openOf(db, a.id).at(-1) > openOf(orig, a.id).at(-1), 'operationen forlængede horisonten');
  const r = S.undoOps(db, admin, [o1], T); assert.equal(r.regenerated, 0); assert.deepEqual(r.conflicts, []);
  const ids = (x) => x.visits.filter((v) => v.agreementId === a.id).map((v) => v.id + '@' + v.plannedDate).sort();
  assert.deepEqual(ids(db), ids(orig));
});

test('slettet gang i den forlængelse, operationen selv dannede, kommer ikke igen, selvom Planlæg mere bagefter udvidede horisonten', () => {
  const db = base(); const orig = clone(db); const a = ag4(db); const o1 = optimize(db, a, 7, D.addDays(T, 250));
  const oldEnd = openOf(orig, a.id).at(-1);
  const ext = o1.delta.visits.filter((e) => e.add && e.add.agreementId === a.id && e.add.rhythmDate > D.addDays(oldEnd, 14)).map((e) => e.add).sort((x, y) => (x.rhythmDate < y.rhythmDate ? -1 : 1));
  assert.ok(ext.length >= 2, 'forlængelse med mindst to gange');
  S.planAhead(db, D.addDays(T, 300), T); db.visits = db.visits.filter((v) => v.id !== ext[0].id); // slettet siden
  S.undoOps(db, admin, [o1], T);
  const mine = db.visits.filter((v) => v.agreementId === a.id).map((v) => v.rhythmDate).sort();
  assert.ok(!mine.some((d) => Math.abs(D.diffDays(d, ext[0].rhythmDate)) <= 14), 'den slettede gang kommer ikke igen');
  assert.ok(mine.some((d) => Math.abs(D.diffDays(d, ext[1].rhythmDate)) <= 14), 'de øvrige i forlængelsen fyldes i den gamle rytme');
});

for (const kind of ['flyttet', 'udført', 'ingen']) test(`optimering forlænger selv horisonten; bagefter ${kind === 'ingen' ? 'ingen Planlæg mere' : 'én ny gang, ' + kind}: fortryd mister ingen mellemliggende gange (eller giver præcis den gamle plan)`, () => {
  const db = seedDb(T); const a = ag4(db); a.anchorDate = '2027-01-04'; a.seasonMonths = []; delete a.idPrefix;
  db.visits = db.visits.filter((v) => v.agreementId !== a.id); S.planAhead(db, '2027-07-04', T);
  const orig = clone(db.visits.filter((v) => v.agreementId === a.id)); assert.equal(orig.length, 7);
  const o1 = op(db, () => S.applyRouteMoves(db, admin, [{ agreementIds: [a.id], addressId: a.addressId, anchors: { [a.id]: '2027-01-11' } }], D.addDays(T, 7), '2027-09-05', {}));
  assert.equal(db.visits.filter((v) => v.agreementId === a.id).length, 9);
  if (kind !== 'ingen') {
    S.planAhead(db, '2027-10-04', T); const nv = db.visits.find((v) => v.agreementId === a.id && v.rhythmDate === '2027-09-20'); assert.ok(nv);
    if (kind === 'flyttet') S.moveVisit(db, admin, nv.id, '2027-09-21', 'keep'); else S.registerVisit(db, admin, nv.id, { result: 'udfoert', opId: 'z' });
  }
  S.undoOps(db, admin, [o1], T);
  const mine = () => db.visits.filter((v) => v.agreementId === a.id).map((v) => v.rhythmDate).sort();
  const want = kind === 'ingen' ? orig.map((v) => v.rhythmDate).sort()
    : ['2027-01-04', '2027-02-01', '2027-03-01', '2027-03-29', '2027-04-26', '2027-05-24', '2027-06-21', '2027-07-19', '2027-08-16', '2027-09-20'];
  assert.deepEqual(mine(), want);
  S.planAhead(db, kind === 'ingen' ? D.addDays(T, 120) : '2027-10-04', T); assert.deepEqual(mine(), want, 'uændret efter Planlæg mere/genindlæsning');
});
