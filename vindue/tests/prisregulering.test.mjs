import test from 'node:test'; import assert from 'node:assert/strict';
import * as D from '../js/domain.js'; import * as S from '../js/services.js'; import { seedDb } from '../js/seed.js';
const T = '2027-01-04', F = '2027-03-01', admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const setup = () => { const db = seedDb(T); const a = db.agreements.find((x) => x.active && x.intervalWeeks === 4); db.visits = db.visits.filter((v) => v.agreementId !== a.id); Object.assign(a, { price: 200, anchorDate: '2027-01-05' });
  db.visits.push(...D.generateVisits(a, T, '2027-03-20', [], [])); return { db, a, filter: { type: 'customers', ids: [a.customerId] }, of: () => db.visits.filter((v) => v.agreementId === a.id) }; };
const adjust = (t, o = {}) => S.priceAdjust(t.db, admin, { mode: 'pct', value: 10, from: F, filter: t.filter, apply: true, today: T, ...o });
const right = (t, lo, hi, from = F) => { for (const v of t.of()) assert.equal(v.price, v.plannedDate < from ? lo : hi, v.plannedDate); };

test('Besøg, der bookes eller planlægges efter reguleringen, får prisen for deres egen dato', () => {
  const t = setup(); adjust(t); right(t, 200, 220);
  assert.equal(D.manualVisit(t.a, '2027-02-26', []).price, 200); assert.equal(D.manualVisit(t.a, F, []).price, 220);
  t.db.visits = t.db.visits.filter((v) => v.agreementId !== t.a.id); S.planAhead(t.db, '2027-06-01', T); assert.ok(t.of().some((v) => v.plannedDate < F) && t.of().some((v) => v.plannedDate >= F)); right(t, 200, 220);
});

test('Flyttes et besøg over datoen, følger prisen med – begge veje; registrerede, gamle og særligt prissatte besøg røres ikke', () => {
  const t = setup(); adjust(t); const vs = t.of().sort((x, y) => x.plannedDate.localeCompare(y.plannedDate)); const before = vs.filter((v) => v.plannedDate < F), after = vs.find((v) => v.plannedDate >= F);
  const [done, moved] = before; S.registerVisit(t.db, admin, done.id, { result: 'udfoert', opId: '1', at: T + 'T09:00:00Z' });
  moved.plannedDate = '2027-03-03'; after.plannedDate = '2027-02-25'; // som når helligdage eller udjævning rykker besøget
  t.db.visits.find((v) => v.id === done.id).plannedDate = '2027-03-09'; const special = D.manualVisit(t.a, '2027-03-11', []); special.price = 150; const old = { ...D.manualVisit(t.a, '2027-01-02', []), price: 220 }; t.db.visits.push(special, old);
  assert.equal(S.alignPrices(t.db, T), 2); const p = (id) => t.db.visits.find((v) => v.id === id).price; assert.deepEqual([moved.id, after.id, done.id, special.id, old.id].map(p), [220, 200, 200, 150, 220]); assert.equal(S.alignPrices(t.db, T), 0, 'anden gang ændrer intet');
});

test('Aftalen kan rettes uden at den kommende pris forsvinder eller træder i kraft for tidligt', () => {
  const t = setup(); adjust(t); const vals = { service: 'Ny tekst', intervalWeeks: 4, anchorDate: t.a.anchorDate, seasonMonths: t.a.seasonMonths, active: true, durationMin: 20, routeId: t.a.routeId };
  for (const price of [undefined, 200]) { S.updateAgreement(t.db, t.a, { ...vals, price }, T); right(t, 200, 220); assert.equal(D.priceAt(t.a, T), 200); assert.deepEqual(D.comingPrices(t.a, T), [{ from: F, price: 220 }]); }
  S.updateAgreement(t.db, t.a, { ...vals, price: 210 }, T); right(t, 210, 210); assert.deepEqual(D.comingPrices(t.a, T), []);
});

test('Den kommende pris kan fjernes igen', () => {
  const t = setup(); adjust(t); S.updateAgreement(t.db, t.a, { ...t.a, price: 200, dropNext: true }, T); right(t, 200, 200); assert.equal(t.a.price, 200); assert.ok(!('dropNext' in t.a)); assert.deepEqual(D.comingPrices(t.a, T), []);
});

test('Flere reguleringer, også i omvendt rækkefølge og samme dag, regnes fra prisen på datoen', () => {
  const t = setup(); adjust(t); const pv = S.priceAdjust(t.db, admin, { mode: 'kr', value: 10, from: '2027-02-01', filter: t.filter }); assert.deepEqual([pv.rows.find((r) => r.a === t.a).old, pv.rows.find((r) => r.a === t.a).new], [200, 210]); assert.equal(D.priceAt(t.a, F), 220, 'forhåndsvisning ændrer intet');
  adjust(t, { mode: 'kr', value: 10, from: '2027-02-01' }); adjust(t, { mode: 'kr', value: 5 });
  assert.deepEqual(['2027-01-31', '2027-02-01', '2027-02-28', F, '2028-01-01'].map((d) => D.priceAt(t.a, d)), [200, 210, 210, 235, 235]); assert.deepEqual(D.comingPrices(t.a, T), [{ from: '2027-02-01', price: 210 }, { from: F, price: 235 }]);
  for (const v of t.of()) assert.equal(v.price, D.priceAt(t.a, v.plannedDate), v.plannedDate);
});

test('Data fra før #158: en pris, der er rettet i hånden efter en fremtidig regulering, sættes ikke tilbage', () => {
  const t = setup(); Object.assign(t.a, { price: 250, priceHistory: [{ from: F, old: 200, new: 220, at: T, by: 'u1' }] }); for (const v of t.of()) v.price = 250; // gammel app: reguleret 200 → 220, derefter rettet til 250 på aftalen
  assert.equal(D.priceAt(t.a, T), 250); assert.deepEqual(D.comingPrices(t.a, T), []); assert.equal(S.alignPrices(t.db, T), 0); right(t, 250, 250);
  adjust(t, { from: '2027-02-01' }); right(t, 250, 275, '2027-02-01'); assert.deepEqual(D.comingPrices(t.a, T), [{ from: '2027-02-01', price: 275 }]);
});

test('Data fra før #158: et besøg før datoen, der fik den nye pris for tidligt, rettes', () => {
  const t = setup(); Object.assign(t.a, { price: 220, priceHistory: [{ from: F, old: 200, new: 220, at: T, by: 'u1' }] }); for (const v of t.of()) v.price = 220;
  assert.ok(S.alignPrices(t.db, T) > 0); right(t, 200, 220);
});

test('Prisen følger med i selve flytningen, så en registrering lige efter får den rigtige pris', () => {
  const t = setup(); adjust(t); const v = t.of().find((x) => x.plannedDate < F); S.moveVisit(t.db, admin, v.id, '2027-03-03', 'keep');
  const r = S.registerVisit(t.db, admin, v.id, { result: 'udfoert', opId: '1', at: '2027-03-03T09:00:00Z' }); assert.equal(r.visit.price, 220);
  const s = setup(); adjust(s); const w = s.of().find((x) => x.plannedDate < F); w.price = 150; S.moveVisit(s.db, admin, w.id, '2027-03-03', 'keep'); assert.equal(s.db.visits.find((x) => x.id === w.id).price, 150, 'en pris, der ikke er aftalens, røres ikke');
});

test('Medarbejdere kan ikke flytte besøg', () => {
  const t = setup(); assert.throws(() => S.moveVisit(t.db, { id: 'u2', role: 'employee', employeeId: 'e2' }, t.of()[0].id, '2027-03-03', 'keep'));
});

test('En rettelse i hånden mellem to reguleringer giver rigtig pris på alle datoer', () => {
  const t = setup(); t.a.price = 100; for (const v of t.of()) v.price = 100; adjust(t, { value: 20, from: '2027-01-15' });
  const vals = { service: t.a.service, intervalWeeks: 4, anchorDate: t.a.anchorDate, seasonMonths: t.a.seasonMonths, active: true, durationMin: 20, routeId: t.a.routeId };
  S.updateAgreement(t.db, t.a, { ...vals, price: 150 }, '2027-02-10'); adjust(t, { from: '2027-04-01' });
  assert.deepEqual(['2027-01-14', '2027-01-15', '2027-02-09', '2027-02-10', '2027-03-31', '2027-04-01'].map((d) => D.priceAt(t.a, d)), [100, 120, 120, 150, 150, 165]);
  S.updateAgreement(t.db, t.a, { ...vals, price: 155 }, '2027-02-10'); assert.deepEqual(['2027-02-09', '2027-02-10', '2027-04-01'].map((d) => D.priceAt(t.a, d)), [120, 155, 155]); assert.deepEqual(D.comingPrices(t.a, '2027-02-10'), []);
});

test('To reguleringer samme dag med en senere regulering', () => {
  const t = setup(), G = '2027-05-01'; adjust(t); adjust(t, { from: G }); adjust(t, { mode: 'kr', value: 5 });
  assert.deepEqual(['2027-02-28', F, '2027-04-30', G].map((d) => D.priceAt(t.a, d)), [200, 225, 225, 247]); assert.ok(D.priceChain(t.a));
  for (const v of t.of()) assert.equal(v.price, D.priceAt(t.a, v.plannedDate));
});
