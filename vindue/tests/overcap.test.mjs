// #114: bevidste manuelle valg må gå over grænsen – advarsel uden blokering (syntetiske data).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';

const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const PT = { lat: 57.47, lng: 10.2 };
function mk() {
  const db = S.emptyDb(); db.routes = [{ id: 'R', name: 'R', intervalWeeks: 4, anchorDate: '2027-03-09', order: [] }];
  for (let i = 0; i < 10; i++) { db.customers.push({ id: 'c' + i, name: 'K' + i }); db.addresses.push({ id: 'a' + i, customerId: 'c' + i, street: 'Vej ' + i, ...PT });
    db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: 'a' + i, routeId: 'R', service: 'V', price: 200, intervalWeeks: 4, durationMin: 50, anchorDate: '2027-03-09', seasonMonths: [], active: true }); }
  S.planAhead(db, '2027-06-30', '2027-03-01'); return db;
}
const M = { start: PT, factor: 1, stopMin: 0 };

test('manuel booking, der lægger dagen over 9 t, gemmes og giver en konkret advarsel (500 + 60 = 560, +20)', () => {
  const db = mk(); assert.deepEqual(S.overCapDays(db, ['2027-03-09'], 540, M), [], '500 min: under grænsen');
  const v = D.manualVisit(db.agreements[0], '2027-03-09', db.visits); v.durationMin = 60; db.visits.push(v); // ingen blokering
  assert.ok(db.visits.some((x) => x.id === v.id), 'valget er gemt');
  assert.deepEqual(S.overCapDays(db, ['2027-03-09', '2027-03-09', null], 540, M), [{ d: '2027-03-09', total: 560, over: 20 }]);
});

test('manuel flytning (kun denne gang) til en fuld dag gemmes og advarer; kun de valgte dage tjekkes', () => {
  const db = mk(); const extra = { id: 'x', customerId: 'c0', addressId: 'a0', routeId: 'R', plannedDate: '2027-03-10', rhythmDate: '2027-03-10', status: 'planlagt', durationMin: 90, history: [], price: 0 };
  db.visits.push(extra); S.moveVisit(db, admin, 'x', '2027-03-09', 'keep');
  assert.equal(db.visits.find((x) => x.id === 'x').plannedDate, '2027-03-09', 'flytningen er gemt');
  assert.deepEqual(S.overCapDays(db, ['2027-03-09'], 540, M), [{ d: '2027-03-09', total: 590, over: 50 }]);
  assert.deepEqual(S.overCapDays(db, ['2027-03-10'], 540, M), [], 'andre dage nævnes ikke');
});

test('samme mål som kapacitetskontrollen: kørsel og stoptid tæller med', () => {
  const db = mk(); const far = { ...PT, lat: PT.lat + 0.3 }; db.addresses[0].lat = far.lat; // én kunde langt væk → kørsel
  const t = S.dayTotals(db, '2027-03-09', '2027-03-09', { ...M, stopMin: 3 })['2027-03-09'].total;
  assert.ok(t > 540 && 500 + 30 < 540, 'kun kørsel + 10 × 3 min stop oveni 500 bringer dagen over');
  assert.deepEqual(S.overCapDays(db, ['2027-03-09'], 540, { ...M, stopMin: 3 }), [{ d: '2027-03-09', total: Math.round(t), over: Math.round(t) - 540 }]);
  assert.deepEqual(S.overCapDays(db, ['2027-03-09'], 540, M).length, 1);
});

test('permanent flytning advarer også for de senere besøg, den flytter; "kun denne gang" ændrer kun den ene dag (ChatGPT P2 #115)', () => {
  const run = (mode) => { const db = S.emptyDb(); db.customers.push({ id: 'c', name: 'K' }); db.addresses.push({ id: 'a', customerId: 'c', street: 'Vej', ...PT });
    db.agreements.push({ id: 'g', customerId: 'c', addressId: 'a', routeId: null, service: 'V', price: 200, intervalWeeks: 4, durationMin: 60, anchorDate: '2027-03-09', seasonMonths: [], active: true });
    S.planAhead(db, '2027-06-30', '2027-03-01');
    for (let i = 0; i < 5; i++) { db.customers.push({ id: 'o' + i, name: 'O' }); db.addresses.push({ id: 'b' + i, customerId: 'o' + i, street: 'Vej', ...PT });
      db.visits.push({ id: 'x' + i, customerId: 'o' + i, addressId: 'b' + i, routeId: null, plannedDate: '2027-04-07', rhythmDate: '2027-04-07', status: 'planlagt', durationMin: 100, history: [], price: 0, manual: true }); }
    const v = db.visits.find((x) => x.agreementId === 'g' && x.plannedDate === '2027-03-09');
    const sn = S.dateSnap(db); S.moveVisit(db, admin, v.id, '2027-03-10', mode); const ds = S.changedDates(db, sn);
    return { ds, ow: S.overCapDays(db, ds, 540, M), load: S.dayTotals(db, '2027-04-07', '2027-04-07', M)['2027-04-07'].total };
  };
  const shift = run('shift'), keep = run('keep');
  assert.ok(shift.ds.includes('2027-03-10') && shift.ds.includes('2027-04-07') && shift.ds.length > 2, 'de faktisk ændrede måldatoer: ' + shift.ds);
  assert.deepEqual(shift.ow, [{ d: '2027-04-07', total: 560, over: 20 }], '6/4 → 7/4 giver 560 – advarsel');
  assert.deepEqual(keep.ds, ['2027-03-10']); assert.deepEqual(keep.ow, []); assert.equal(keep.load, 500, 'kun denne gang: 7/4 forbliver 500');
});
