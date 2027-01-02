// Optimering, der starter før den dato, den forrige plan gjaldt fra, og udjævning, der ikke må ødelægge forslaget. Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as O from '../js/optimizer.js';

const PT = { lat: 57.47, lng: 10.2 }, admin = { id: 'u', role: 'admin' }, T = '2027-02-01', A = '2027-02-10', B = '2027-02-08', END = '2027-07-30'; const m = { start: PT, factor: 1, stopMin: 0 };
/** n kunder hver 4. uge fra mandag 8/2. En tidligere optimering fra onsdag 10/2 flytter deres rytme 8 dage: 8/2 er en rest, derefter 16/3. */
function mk(n = 3, min = 60) {
  D.setHolidayShift(T); const db = S.emptyDb();
  for (let i = 0; i < n; i++) { db.customers.push({ id: 'c' + i, name: 'K' + i }); db.addresses.push({ id: 'a' + i, customerId: 'c' + i, street: 'Vej ' + i, ...PT }); db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: 'a' + i, routeId: null, service: 'V', price: 1, intervalWeeks: 4, durationMin: min, anchorDate: B, seasonMonths: [], active: true }); }
  S.planAhead(db, END, B); S.applyRouteMoves(db, admin, db.agreements.map((a) => ({ agreementIds: [a.id], addressId: a.addressId, toRoute: null, anchors: { [a.id]: '2027-03-16' } })), A, END); return db;
}
const dates = (db, i = 0) => db.visits.filter((v) => v.agreementId === 'g' + i && v.status === 'planlagt').map((v) => v.plannedDate).sort(); const prob = (db, start) => O.problemFor(db, { mode: 'free', start, startPoint: PT, maxDay: 540, factor: 1 });
const check = (db, P, moves, start) => S.optApplyCheck(db, admin, O.finalMoves(P, moves), { startIso: start, untilIso: END, todayIso: T, level: null, measure: m, capMin: 540 });

test('start før den forrige plan: også en kunde, der ikke flyttes, følger rytmen fra sit næste besøg, og kalenderen er præcis den, motoren har regnet på', () => {
  const db = mk(); assert.deepEqual(dates(db).slice(0, 3), [B, '2027-03-16', '2027-04-16'], 'forudsætning: 5 uger til næste gang'); const P = prob(db, B); assert.ok(P.items.every((x) => x.realign)); const fm = O.finalMoves(P, []); assert.deepEqual(fm.moves.map((x) => [x.shift, x.realign]), [[0, true], [0, true], [0, true]]);
  const motor = Object.fromEntries(Object.entries(O.evaluate(P, []).perDate).map(([d, x]) => [D.plannedFor(d), x.work + x.drive])); const after = check(db, P, [], B).after; for (const [d, x] of Object.entries(after)) assert.equal(x.total, motor[d], d);
  S.applyRouteMoves(db, admin, fm.moves, B, END, fm.routeAnchors); assert.deepEqual(dates(db).slice(0, 3), [B, '2027-03-08', '2027-04-08']); assert.equal(new Set(dates(db)).size, dates(db).length); assert.ok(prob(db, B).items.every((x) => !x.realign), 'derefter er rytmen jævn');
});
test('vinduet regnes stadig fra kundens oprindelige dato, også når næste besøg er en rest', () => {
  const db = mk(1); const s = prob(db, B).items[0].cands.map((c) => c.shift); assert.equal(Math.max(...s), 10); assert.ok(Math.min(...s) >= -4); const late = prob(db, A).items[0].cands.map((c) => c.shift); assert.ok(Math.max(...late) <= 2, '8 dage er allerede brugt, når der startes efter resten');
});
test('start som sidst, og en kunde med jævn rytme: intet ud over de valgte flytninger', () => { const P = prob(mk(), A); assert.ok(P.items.every((x) => !x.realign)); assert.deepEqual(O.finalMoves(P, []).moves, []); });
test('udjævning: kan dagen nås i bedste rækkefølge, skubbes intet, selv om turen undervejs ser længere ud', () => {
  D.setHolidayShift(T); const db = S.emptyDb(), n = 16; let x = 8; const r = () => (x = (x * 16807) % 2147483647) / 2147483647; r(); db.routes.push({ id: 'r', name: 'R', intervalWeeks: 4, anchorDate: A, order: Array.from({ length: n }, (_, i) => 'a' + i) });
  for (let i = 0; i < n; i++) { db.customers.push({ id: 'c' + i }); db.addresses.push({ id: 'a' + i, customerId: 'c' + i, street: 'V' + i, lat: PT.lat + (r() - .5) * .4, lng: PT.lng + (r() - .5) * .6 }); db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: 'a' + i, routeId: 'r', service: 'V', price: 1, intervalWeeks: 4, durationMin: 0, anchorDate: A, seasonMonths: [], active: true }); }
  S.planAhead(db, '2027-02-20', A); const drive = S.dayTotals(db, A, A, m)[A].total; for (const v of db.visits) v.durationMin = Math.floor((540 - drive) / n); assert.ok(S.dayTotals(db, A, A, m)[A].total <= 540); assert.equal(S.replanHolidays(db, T, { capMin: 540, ...m }), 0); assert.ok(db.visits.every((v) => v.plannedDate === A));
});
test('udjævning: en dag, der får besøg skubbet over på sig, kommer ikke over 9 t', () => {
  D.setHolidayShift(T); const db = S.emptyDb(); let i = 0; const add = (d, min) => { const k = i++; db.customers.push({ id: 'c' + k }); db.addresses.push({ id: 'a' + k, customerId: 'c' + k, street: 'V' + k, ...PT }); db.agreements.push({ id: 'g' + k, customerId: 'c' + k, addressId: 'a' + k, routeId: null, service: 'V', price: 1, intervalWeeks: 8, durationMin: min, anchorDate: d, seasonMonths: [], active: true }); };
  for (const [d, x] of [[A, [300, 230, 60]], ['2027-02-11', [250, 240]]]) x.forEach((n) => add(d, n)); S.planAhead(db, '2027-03-05', A); S.replanHolidays(db, T, { capMin: 540, ...m }); const t = S.dayTotals(db, A, '2027-03-05', m); assert.ok(Object.values(t).every((x) => x.total <= 540), JSON.stringify(t)); assert.equal(Object.values(t).reduce((n, x) => n + x.n, 0), 5);
});
