// Lukkedage i optimeringsmotoren (#109) – syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as O from '../js/optimizer.js';

const START = '2027-03-01', SHIFT = '2027-02-01', WEEK = ['2027-03-08', '2027-03-09', '2027-03-10', '2027-03-11', '2027-03-12'];
const clone = (x) => JSON.parse(JSON.stringify(x));
function mkDb(closed = []) {
  const db = S.emptyDb(); db.closedDays = closed;
  db.routes = [{ id: 'A', name: 'A', intervalWeeks: 4, anchorDate: '2027-03-01', order: [] }, { id: 'B', name: 'B', intervalWeeks: 4, anchorDate: '2027-03-10', order: [] },
    { id: 'T', name: 'Tagrender', intervalWeeks: 1, anchorDate: '2027-03-01', order: [] }];
  const add = (i, routeId, dur) => { const r = db.routes.find((x) => x.id === routeId);
    db.addresses.push({ id: 'ad' + i, customerId: 'c' + i, street: 'Vej ' + i, lat: 57.47 + i * 0.001, lng: 10.2 });
    db.agreements.push({ id: 'ag' + i, customerId: 'c' + i, addressId: 'ad' + i, routeId, service: 'V', price: 200, intervalWeeks: r.intervalWeeks, durationMin: dur, anchorDate: r.anchorDate, seasonMonths: [], active: true }); };
  for (let i = 0; i < 12; i++) add(i, 'A', 30); for (let i = 12; i < 16; i++) add(i, 'B', 30); add(16, 'T', 60);
  S.planAhead(db, '2027-12-31', '2027-01-01'); return db;
}
const opts = { start: START, startPoint: { lat: 57.47, lng: 10.2 }, excludeRouteIds: ['T'], timeMs: 500 };
const withShift = (from, fn) => { const was = D.holidayShiftFrom(); D.setHolidayShift(from); try { return fn(); } finally { D.setHolidayShift(was); } };

test('med transportbåndet: lukkedage ændrer ikke motorens problem (k-te hverdag = k-te åbne dag; samme besøg pr. dag)', () => withShift(SHIFT, () => {
  const P0 = O.buildProblem(mkDb(), opts), P1 = O.buildProblem(mkDb(WEEK), opts);
  assert.equal(O.problemHash(P1), O.problemHash(P0));
  let prev = ''; for (let d = SHIFT; d < '2027-12-31'; d = D.addDays(d, 1)) if (D.weekday(d) < 5) { const p = D.plannedFor(d, WEEK); assert.ok(p > prev && !D.isClosedDay(p, WEEK), d); prev = p; }
}));

test('med transportbåndet: et manuelt flyttet besøg belaster den hverdag, båndet lægger på dets faktiske dato (ikke en uge for sent)', () => withShift(SHIFT, () => {
  const db = mkDb(WEEK); const v = db.visits.find((x) => x.routeId === 'T' && x.rhythmDate === '2027-03-15');
  assert.equal(D.plannedFor('2027-03-10', WEEK), '2027-03-17', 'onsdag i den lukkede uge kører onsdag ugen efter');
  Object.assign(v, { manual: true, plannedDate: '2027-03-17' });
  const P = O.buildProblem(db, opts); const f = P.fixed.find((x) => x.visitId === v.id);
  assert.equal(f.date, '2027-03-10', 'samme motordag som de besøg, der faktisk kører 17/3');
  const onDay = P.items.filter((it) => it.cur.some((c) => c.date === '2027-03-10')).flatMap((it) => it.agreementIds);
  const real = db.visits.filter((x) => onDay.includes(x.agreementId) && x.rhythmDate === '2027-03-10').map((x) => x.plannedDate);
  assert.ok(real.length >= 4 && real.every((d) => d === '2027-03-17'), 'kunderne på samme motordag kører faktisk 17/3');
}));

test('uden transportbåndet: lukkedage ignoreres bevidst (en engangsferie flytter ikke kunder permanent); manuel dato bruges som den er', () => withShift(null, () => {
  assert.equal(O.problemHash(O.buildProblem(mkDb(WEEK), opts)), O.problemHash(O.buildProblem(mkDb(), opts)));
  const db = mkDb(WEEK); const v = db.visits.find((x) => x.routeId === 'T' && x.rhythmDate === '2027-03-15'); Object.assign(v, { manual: true, plannedDate: '2027-03-17' });
  assert.equal(O.buildProblem(db, opts).fixed.find((x) => x.visitId === v.id).date, '2027-03-17');
}));

test('beregnings-workeren (eget modul uden appens tilstand) får samme problem og fingeraftryk via opts.shiftFrom', () => {
  const db = mkDb(WEEK); const v = db.visits.find((x) => x.routeId === 'T' && x.rhythmDate === '2027-03-15'); Object.assign(v, { manual: true, plannedDate: '2027-03-17' });
  const main = withShift(SHIFT, () => O.problemHash(O.buildProblem(db, { ...opts, shiftFrom: SHIFT })));
  const worker = withShift(null, () => O.problemHash(O.buildProblem(db, { ...opts, shiftFrom: SHIFT })));
  assert.equal(worker, main);
  const fx = (P) => P.fixed.find((x) => x.visitId === v.id).date;
  assert.equal(withShift(null, () => fx(O.buildProblem(db, { ...opts, shiftFrom: SHIFT }))), '2027-03-10');
  assert.equal(withShift(null, () => fx(O.buildProblem(db, opts))), '2027-03-17', 'uden shiftFrom regnede workeren en uge forkert (kontrast)');
});
