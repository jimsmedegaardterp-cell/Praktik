// "+ Ny opgave" på kundekortet: én opgave med pris, klar til fakturering eller planlagt
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import { setup as server, admin } from './helpers/economic-server.mjs';

const nowIso = '2026-11-03T12:00:00.000Z';
const setup = () => { const t = server(); t.task = (over = {}) => S.addTask(t.db, admin, { customerId: t.c.id, addressId: t.db.addresses.find((a) => a.customerId === t.c.id).id, text: ' Rens af tagrender ', price: '450', date: '2026-11-03', done: true, ...over }, { nowIso }); return t; };

test('udført opgave bliver til én kladde med opgavens tekst, dato og pris', async () => {
  const t = setup(); const v = t.task(); assert.equal(v.status, 'udfoert'); assert.deepEqual(S.billableQueue(t.db).map((x) => x.id), [v.id]);
  const [l] = await S.approveAndBook(t.db, admin, [v.id], t.api); assert.equal(l.status, 'kladde'); const [d] = Object.values(t.rest.st.drafts); assert.equal(d.lines.length, 1);
  assert.match(d.lines[0].description, /^Rens af tagrender – .+ \(2026-11-03\)$/); assert.equal(d.netAmount, 450); assert.equal(d.grossAmount, 562.5); assert.equal(Object.keys(t.rest.st.booked).length, 0);
});

test('planlagt opgave kommer i kalenderen én gang, kan flyttes og færdigmeldes, og gentages ikke', () => {
  const t = setup(); const n = t.db.visits.length; const v = t.task({ done: false, date: '2026-11-20', routeId: t.db.routes[0].id, durationMin: 90 }); assert.equal(t.db.visits.length, n + 1); assert.deepEqual([v.status, v.routeId, v.durationMin], ['planlagt', t.db.routes[0].id, 90]);
  S.moveVisit(t.db, admin, v.id, '2026-11-23', 'keep'); assert.equal(t.db.visits.find((x) => x.id === v.id).plannedDate, '2026-11-23');
  assert.deepEqual(D.generateVisits(t.db.agreements.find((a) => a.id === v.agreementId), '2026-11-01', '2027-11-01'), []); S.registerVisit(t.db, admin, v.id, { result: 'udfoert', opId: 'x' }); assert.ok(S.billableQueue(t.db).some((x) => x.id === v.id));
});

test('en enkelt opgave bruger ikke "Husk næste gang", som hører til næste vask', () => {
  const t = setup(); t.c.rememberNext = 'Kælderruder'; t.task(); assert.equal(t.c.rememberNext, 'Kælderruder'); S.registerVisit(t.db, admin, t.v.id, { result: 'udfoert', opId: 'v' }); assert.equal(t.c.rememberNext, '', 'kontrol');
});

test('provision: ingen, medmindre en medarbejder vælges', () => {
  const pay = (over) => { const t = setup(); return D.commission([t.task(over)], { rate: 0.35 }); }; assert.deepEqual(pay(), {}); assert.deepEqual(pay({ pct: 40 }), {}, 'satsen alene giver ingen provision'); const r = pay({ employeeId: 'e2', pct: 40 }); assert.deepEqual(Object.keys(r), ['e2']); assert.equal(r.e2.commission, 180);
});

test('ugyldige oplysninger afvises, før noget ændres', () => {
  const t = setup(); t.db.settings.economic.invoiceFrom = '2026-11-02T08:00:00Z'; const snap = JSON.stringify(t.db); const other = t.db.addresses.find((a) => a.customerId !== t.c.id).id;
  for (const [over, re] of [[{ text: ' ' }, /hvad opgaven er/], [{ price: '' }, /pris/], [{ price: -1 }, /pris/], [{ price: 'x' }, /pris/], [{ date: '' }, /dato/], [{ date: '2026-11-04' }, /fremtiden/], [{ date: '2026-11-01' }, /SkvizBiz/], [{ addressId: other }, /adresse/], [{ customerId: 'væk' }, /findes ikke/]]) assert.throws(() => t.task(over), re);
  assert.throws(() => S.addTask(t.db, { id: 'm', role: 'employee', employeeId: 'e2' }, {}), /Ingen adgang/); assert.equal(JSON.stringify(t.db), snap); assert.equal(t.task({ date: '2026-11-02' }).completion.at.slice(0, 10), '2026-11-02');
});

test('betaler for flere: en enkelt opgave hos betaleren udløser ikke samlefakturaen', () => {
  const t = setup(); const kid = t.db.customers.find((c) => c.id !== t.c.id); kid.billTo = t.c.id; t.c.invoiceInterval = 'betaler'; const k = t.db.visits.find((v) => v.customerId === kid.id && v.status === 'planlagt');
  S.registerVisit(t.db, admin, k.id, { result: 'udfoert', opId: 'k', at: '2026-11-02T10:00:00Z' }); t.task(); const waits = S.payerWait(t.db, Date.parse('2026-11-05T10:00:00Z')); assert.ok(waits(t.db.visits.find((v) => v.id === k.id)));
});
