// Fejl fundet ved gennemgangen 1/1-2027 (#118): sæson over nytår, "Husk næste gang", ret aftale og SMS-varsel over weekenden.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import { seedDb } from '../js/seed.js';

const T = '2027-01-08'; // fredag
const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const setup = () => { const db = seedDb(T); D.setHolidayShift?.(null); return db; };
const next = (db, a) => db.visits.filter((v) => v.agreementId === a.id && v.status === 'planlagt' && v.plannedDate > T).sort((x, y) => x.plannedDate.localeCompare(y.plannedDate));

test('Sæson over nytår vises som fra > til (okt–mar), ikke 1–12', () => {
  assert.deepEqual(D.seasonRange([10, 11, 12, 1, 2, 3]), [10, 3]);
  assert.deepEqual(D.seasonRange([3, 4, 5, 6]), [3, 6]);
  assert.deepEqual(D.seasonRange([12, 1]), [12, 1]);
  assert.deepEqual(D.seasonRange([1]), [1, 1]);
  for (const x of [[], undefined, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]]) assert.deepEqual(D.seasonRange(x), [1, 12]);
});

test('"Husk næste gang" bliver stående, til arbejdet er udført', () => {
  for (const [result, kept] of [['aflyst', true], ['forgaeves', true], ['udsat', true], ['udfoert', false], ['delvis', false]]) {
    const db = setup(); const c = db.customers.find((x) => x.rememberNext); const note = c.rememberNext; const v = db.visits.find((x) => x.customerId === c.id && x.status === 'planlagt');
    S.registerVisit(db, admin, v.id, { result, opId: 'o1' });
    assert.equal(c.rememberNext, kept ? note : '', result);
  }
});

test('Ret pris på en aftale: et besøg, der kun denne gang kører med en anden rute, bliver på den rute', () => {
  const db = setup(); const a = db.agreements.find((x) => x.routeId === 'r1' && x.intervalWeeks === 4); const [v1, v2] = next(db, a);
  S.moveVisitToRoute(db, admin, v1.id, 'r3', '2027-01-13', false);
  const vals = { service: a.service, price: 300, durationMin: 40, intervalWeeks: a.intervalWeeks, anchorDate: a.anchorDate, seasonMonths: [], active: true };
  assert.equal(S.updateAgreement(db, a, { ...vals, routeId: 'r1' }, T), false);
  const get = (id) => { const v = db.visits.find((x) => x.id === id); return [v.routeId, v.price, v.durationMin]; };
  assert.deepEqual(get(v1.id), ['r3', 300, 40]); assert.deepEqual(get(v2.id), ['r1', 300, 40]);
  S.updateAgreement(db, a, { ...vals, routeId: 'r2' }, T); // ny fast rute: kun de almindelige besøg følger med
  assert.equal(get(v1.id)[0], 'r3'); assert.equal(get(v2.id)[0], 'r2');
});

test('Ændret rytme, efter at dagens besøg er udført, giver ikke et besøg mere samme dag', () => {
  const db = setup(); const v = db.visits.find((x) => x.plannedDate === T && x.status === 'planlagt'); const a = db.agreements.find((x) => x.id === v.agreementId);
  S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'o1' });
  assert.equal(S.updateAgreement(db, a, { intervalWeeks: 4, anchorDate: a.anchorDate, seasonMonths: [], active: true }, T), true);
  const gen = () => D.generateVisits(a, T, '2027-05-01', db.visits.filter((x) => x.agreementId === a.id), []);
  const xs = gen(); assert.ok(xs.length > 1); assert.ok(!xs.some((x) => x.plannedDate === T)); db.visits.push(...xs);
  S.planAhead(db, '2027-05-01', T); // heller ikke ved den løbende planlægning
  assert.deepEqual(db.visits.filter((x) => x.agreementId === a.id && x.plannedDate === T).map((x) => x.status), ['udfoert']);
});

test('SMS-varsel: "i morgen" står kun, når besøget er i morgen', () => {
  const tpl = 'Hej {navn}. Vi kommer i morgen ({dato}).'; const txt = (t, d) => D.renderTemplate(D.warnTemplate(t, d, T), { navn: 'Hanne', dato: 'man. 11/1' });
  assert.equal(D.warnTemplate(tpl, '2027-01-09', T), tpl);
  assert.equal(txt(tpl, '2027-01-11'), 'Hej Hanne. Vi kommer man. 11/1.');
  assert.equal(txt('Vi kommer i morgen, {dato}.', '2027-01-11'), 'Vi kommer man. 11/1.');
  assert.equal(txt('Vi kommer i morgen.', '2027-01-11'), 'Vi kommer man. 11/1.');
  assert.equal(txt('Vi kommer {dato}.', '2027-01-11'), 'Vi kommer man. 11/1.');
});

test('SMS-varsel gælder den dato, det er sendt for: flyttes besøget, mangler kunden varsel om den nye dato', () => {
  const db = setup(); const v = db.visits.find((x) => x.status === 'planlagt' && x.plannedDate > T); const was = v.plannedDate; const cur = () => db.visits.find((x) => x.id === v.id);
  assert.equal(D.warnedFor(db.smsMessages)(cur()), false);
  db.smsMessages.push({ id: 'm1', clientRef: 'varsel:' + v.id, forDate: was, dir: 'ud' });
  assert.equal(D.warnedFor(db.smsMessages)(cur()), true);
  const to = D.nextWorkday(D.addDays(was, 1), []); S.moveVisit(db, admin, v.id, to, 'keep');
  assert.equal(cur().plannedDate, to); assert.equal(D.warnedFor(db.smsMessages)(cur()), false);
  db.smsMessages.push({ id: 'm2', clientRef: 'varsel:' + v.id, forDate: to, dir: 'ud' });
  assert.equal(D.warnedFor(db.smsMessages)(cur()), true);
  assert.equal(D.warnedFor([{ clientRef: 'varsel:' + v.id }])(cur()), true); // varsel fra før #207 har ingen dato
});

test('En besked fra den gamle testknap vises ikke som sendt', () => {
  assert.equal(D.smsStatus({ dir: 'ud', providerId: 'mock-1', status: 'leveret' }), 'test, ikke sendt');
  assert.equal(D.smsStatus({ dir: 'ud', status: 'sendt fra telefon' }), 'sendt fra telefon');
  assert.equal(D.isMockSms({ dir: 'ind', providerId: 'mock-in-1' }), false);
});
