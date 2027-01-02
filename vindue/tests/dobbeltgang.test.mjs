// En lukkedag, der er gået, fjernes: næste gang må ikke falde tilbage oven i gangen før (#118, fundet i #154). Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';

const PT = { lat: 57.47, lng: 10.2 }, level = { capMin: 540, start: PT };
/** Ugekunder med rytme om fredagen; lukkede dage skubber planen. */
function mk(closed, n = 1, weeks = 1) {
  D.setHolidayShift('2027-01-25'); const db = S.emptyDb(); db.closedDays = closed;
  for (let i = 0; i < n; i++) { db.customers.push({ id: 'c' + i, name: 'K' + i }); db.addresses.push({ id: 'a' + i, customerId: 'c' + i, street: 'Vej ' + i, ...PT });
    db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: 'a' + i, routeId: null, service: 'V', price: 1, intervalWeeks: weeks, durationMin: 30, anchorDate: D.addDays('2027-01-29', i % 5), seasonMonths: [], active: true }); }
  S.planAhead(db, '2027-04-30', '2027-01-29'); return db;
}
const of = (db, g = 'g0') => db.visits.filter((v) => v.agreementId === g).sort((a, b) => (a.rhythmDate < b.rhythmDate ? -1 : 1));
const noDup = (db, msg) => { for (const a of db.agreements) { const ds = of(db, a.id).filter((v) => v.status === 'planlagt' || v.status === 'udført').map((v) => v.plannedDate); assert.equal(new Set(ds).size, ds.length, `${msg} ${a.id}: ${ds.slice(0, 5)}`); } };

for (const lvl of [null, level]) for (const done of [false, true]) test(`gangen før ligger i dag${done ? ' og er udført' : ''}: næste gang lægges lige efter, og det holder de næste dage (udjævning ${lvl ? 'til' : 'fra'})`, () => {
  const db = mk(['2027-02-03']); const [a, b, c] = of(db); Object.assign(a, { plannedDate: '2027-02-05', lvl: 4, ...(done ? { status: 'udført' } : {}) }); assert.equal(b.plannedDate, '2027-02-08'); const n = db.visits.length, ids = db.visits.map((v) => v.id);
  db.closedDays = []; S.replanHolidays(db, '2027-02-05', lvl); assert.equal(a.plannedDate, '2027-02-05'); assert.equal(b.plannedDate, '2027-02-08'); assert.equal(c.plannedDate, '2027-02-12');
  assert.equal(S.replanHolidays(db, '2027-02-05', lvl), 0, 'gentagelig, ellers gemmes der ved hver visning'); a.status = 'udført';
  S.replanHolidays(db, '2027-02-08', lvl); assert.equal(b.plannedDate, '2027-02-08'); noDup(db, 'dagen efter'); assert.equal(db.visits.length, n); assert.deepEqual(db.visits.map((v) => v.id), ids);
});
test('flere lukkedage fjernes: næste gang skubbes heller ikke ind på gangen derefter', () => {
  const db = mk(['2027-02-01', '2027-02-02', '2027-02-03', '2027-02-04']); const [a, b] = of(db); Object.assign(a, { plannedDate: '2027-02-05', lvl: 1 });
  db.closedDays = []; S.replanHolidays(db, '2027-02-05', null); assert.equal(b.plannedDate, '2027-02-08'); noDup(db, 'flere');
});
test('almindeligt tilfælde bevares: lukkes i morgen ved en fejl, og åbnes dagen igen, kommer besøgene tilbage', () => {
  const db = mk([], 5); const before = db.visits.map((v) => v.plannedDate); db.closedDays = ['2027-02-02']; S.replanHolidays(db, '2027-02-01', null); assert.notDeepEqual(db.visits.map((v) => v.plannedDate), before);
  db.closedDays = []; S.replanHolidays(db, '2027-02-01', null); assert.deepEqual(db.visits.map((v) => v.plannedDate), before);
});
test('tilfældige forløb: lukkedage til og fra, dag for dag, giver aldrig to gange samme dag eller en dag i fortiden', () => {
  let s = 7; const rnd = (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
  for (let run = 0; run < 30; run++) { const lv = run % 2 ? { ...level, capMin: 60 + rnd(3) * 15 } : null; const db = mk([], lv ? 11 : 5, 1); let t = '2027-01-29'; const len = db.visits.length;
    for (let k = 0; k < 19; k++, t = D.nextWorkday(D.addDays(t, 1))) {
      if (rnd(3) === 0) db.closedDays = [...new Set([...db.closedDays, D.nextWorkday(D.addDays(t, rnd(6)))])].sort(); else if (db.closedDays.length && rnd(2) === 0) { const cut = Math.max(0, db.closedDays.length - 1 - rnd(3)); db.closedDays = db.closedDays.filter((_, x) => x !== cut); } // luk fremad, åbn en af de seneste igen
      S.replanHolidays(db, t, lv); noDup(db, `forløb ${run} ${t}`); assert.ok(db.visits.every((v) => v.status !== 'planlagt' || v.plannedDate >= t), 'fortid');
      for (const v of db.visits) if (v.plannedDate === t && v.status === 'planlagt' && !db.closedDays.includes(t)) v.status = 'udført'; else if (v.plannedDate === t && v.status === 'planlagt') v.plannedDate = D.nextWorkday(D.addDays(t, 1), db.closedDays);
    } assert.equal(db.visits.length, len); }
});
