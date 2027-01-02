// Kontrollen før Gennemfør: én opgave, der alene er længere end maks., må ikke blokere forslaget. Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as O from '../js/optimizer.js';

const PT = { lat: 57.47, lng: 10.2 }, admin = { id: 'u', role: 'admin' }, START = '2027-02-01', T = '2027-01-29';
/** jobs: [[dato, minutter, adresse?]] */
function check(jobs, moveFirst) {
  D.setHolidayShift(T); const db = S.emptyDb(); jobs.forEach(([d, min, adr = 'a' + jobs.findIndex((j) => j[0] === d && j[1] === min)], i) => { db.customers.push({ id: 'c' + i, name: 'K' + i }); if (!db.addresses.some((a) => a.id === adr)) db.addresses.push({ id: adr, customerId: 'c' + i, street: 'Vej ' + i, ...PT });
    db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: adr, routeId: null, service: 'V', price: 1, intervalWeeks: 8, durationMin: min, anchorDate: d, seasonMonths: [], active: true }); }); S.planAhead(db, '2027-03-20', START);
  const P = O.problemFor(db, { mode: 'free', start: START, startPoint: PT, maxDay: 540, factor: 1 }); const it = P.items.find((x) => x.agreementIds.includes('g0')), c = it.cands.find((x) => x.shift === moveFirst); assert.ok(c, 'flytningen er mulig');
  const r = S.optApplyCheck(db, admin, { moves: [{ agreementIds: it.agreementIds, addressId: it.addressId, customerId: it.customerId, toRoute: null, shift: moveFirst, anchors: Object.fromEntries(c.anchors) }], routeAnchors: {} }, { startIso: START, untilIso: '2027-03-20', todayIso: T, level: null, measure: { start: PT }, capMin: 540 }); return [r.violations.map((x) => x.d), r.diag.map((x) => x.d)];
}
test('en opgave på 10 t flyttes til en tom dag: tilladt, og dagen nævnes stadig', () => assert.deepEqual(check([['2027-02-03', 600]], 2), [[], ['2027-02-05']]));
test('den samme opgave oven i en dag med andet arbejde: afvises', () => assert.deepEqual(check([['2027-02-03', 600], ['2027-02-05', 60]], 2), [['2027-02-05'], []]));
test('almindelige opgaver, der tilsammen fylder for meget: afvises som før, også på samme adresse', () => { assert.deepEqual(check([['2027-02-03', 300], ['2027-02-05', 290]], 2), [['2027-02-05'], []]); assert.deepEqual(check([['2027-02-03', 300, 'x'], ['2027-02-05', 290, 'x']], 2), [['2027-02-05'], []]); });
