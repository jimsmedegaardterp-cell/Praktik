// Kør: node --test vindue/tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import { MockEconomic, MockSms } from '../js/adapters.js';
import { seedDb } from '../js/seed.js';

const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const mads = { id: 'u2', role: 'medarbejder', employeeId: 'e2' };
const ag = { id: 'ag1', customerId: 'c1', addressId: 'a1', routeId: 'r1', service: 'Pudsning', price: 300, intervalWeeks: 4, anchorDate: '2026-01-05', seasonMonths: [], active: true };

test('helligdage 2026 og 2027', () => {
  const h = D.danishHolidays(2026);
  for (const d of ['2026-04-02', '2026-04-03', '2026-04-05', '2026-04-06', '2026-05-14', '2026-05-24', '2026-05-25', '2026-12-25']) assert.ok(h.has(d), d);
  assert.ok(!h.has('2026-05-01'));
  assert.ok(D.danishHolidays(2027).has('2027-03-29')); // 2. påskedag 2027
  assert.ok(!D.danishHolidays(2026).has(D.addDays('2026-04-05', 26)), 'store bededag afskaffet');
});

test('serie over flere år: deterministiske id, ingen dubletter, helligdag → næste arbejdsdag', () => {
  const v = D.generateVisits(ag, '2026-01-01', '2028-12-31');
  assert.equal(new Set(v.map((x) => x.id)).size, v.length);
  for (const x of v) assert.ok(!D.isClosedDay(x.plannedDate), x.plannedDate);
  const easterMon = v.find((x) => x.rhythmDate === '2026-04-06');
  if (easterMon) assert.equal(easterMon.plannedDate, '2026-04-07');
  // Genkørsel med eksisterende besøg giver intet nyt
  assert.equal(D.generateVisits(ag, '2026-01-01', '2028-12-31', v).length, 0);
  // Grundrytmen er stabil på mandage
  for (const x of v) assert.equal(D.weekday(x.rhythmDate), 0);
});

test('sæson: ingen besøg i vintermånederne', () => {
  const v = D.generateVisits({ ...ag, seasonMonths: [3, 4, 5, 6, 7, 8, 9, 10] }, '2026-01-01', '2027-12-31');
  assert.ok(v.every((x) => [3, 4, 5, 6, 7, 8, 9, 10].includes(D.month(x.rhythmDate))));
});

test('accepttest 1: besøg afsluttes én gang ved dobbelttryk / genforsøg', () => {
  const [v] = D.generateVisits(ag, '2026-01-01', '2026-01-31');
  const a = D.completeVisit(v, { result: 'udfoert', opId: 'op1', by: 'e2', at: '2026-01-05T10:00:00Z' });
  const b = D.completeVisit(a.visit, { result: 'udfoert', opId: 'op1', by: 'e2', at: '2026-01-05T10:00:05Z' });
  const c = D.completeVisit(b.visit, { result: 'aflyst', opId: 'op2', by: 'e2', at: '2026-01-05T10:01:00Z' });
  assert.ok(a.changed); assert.ok(!b.changed); assert.ok(!c.changed); assert.ok(c.conflict);
  assert.equal(c.visit.history.length, 1);
});

test('accepttest 2: flyt med "behold rytme" vs. "forskyd serie"', () => {
  const vs = D.generateVisits(ag, '2026-01-01', '2026-06-30');
  const second = vs[1]; // 2026-02-02
  const keep = D.moveVisit(vs, ag, second.id, '2026-02-04', 'keep', { by: 'x', at: 'now' });
  assert.equal(keep.visits[1].plannedDate, '2026-02-04');
  assert.equal(keep.visits[2].plannedDate, vs[2].plannedDate);
  assert.equal(keep.agreement.anchorDate, ag.anchorDate);
  const shift = D.moveVisit(vs, ag, second.id, '2026-02-04', 'shift', { by: 'x', at: 'now' });
  assert.equal(shift.visits[1].plannedDate, '2026-02-04');
  assert.equal(shift.visits[2].rhythmDate, '2026-03-04');
  assert.equal(shift.visits[0].plannedDate, vs[0].plannedDate, 'tidligere besøg uberørt');
  assert.equal(shift.agreement.anchorDate, '2026-01-07');
  // nye besøg genereret efter forskydning følger den nye rytme
  const more = D.generateVisits(shift.agreement, '2026-07-01', '2026-08-31', shift.visits);
  assert.ok(more.every((x) => D.weekday(x.rhythmDate) === 2));
});

test('accepttest 3: to adresser hos samme kunde forveksles ikke', () => {
  const db = seedDb('2026-11-02');
  const c = db.customers[0];
  const ags = db.agreements.filter((a) => a.customerId === c.id);
  assert.equal(ags.length, 2);
  assert.notEqual(ags[0].addressId, ags[1].addressId);
  for (const v of db.visits.filter((x) => x.customerId === c.id)) assert.equal(v.addressId, ags.find((a) => a.id === v.agreementId).addressId);
});

test('accepttest 4+5: fakturakladde kun én gang, også ved timeout og genforsøg', async () => {
  const db = seedDb('2026-11-02');
  const eco = new MockEconomic(db.mock.economic);
  const v = db.visits.find((x) => x.plannedDate >= '2026-11-02' && x.routeId === 'r1');
  S.registerVisit(db, mads, v.id, { result: 'udfoert', opId: 'o1' });
  assert.equal(D.invoiceQueue(db.visits, db.invoiceLinks).length, 1);
  eco.failNext = 1;
  const [l1] = await S.approveInvoices(db, admin, [v.id], eco);
  assert.equal(l1.status, 'fejl');
  // samtidigt dobbeltklik
  const [r1, r2] = await Promise.all([S.retryInvoice(db, admin, l1.id, eco), S.approveInvoices(db, admin, [v.id], eco)]);
  assert.equal(r1.status, 'kladde');
  assert.equal(db.invoiceLinks.length, 1);
  assert.equal(Object.keys(db.mock.economic.drafts).length, 1);
  assert.equal(D.invoiceQueue(db.visits, db.invoiceLinks).length, 0, 'faktureret besøg kan ikke komme i kø igen');
  // gen-registrering af samme besøg giver ikke ny faktura
  S.registerVisit(db, mads, v.id, { result: 'udfoert', opId: 'o1' });
  assert.equal(D.invoiceQueue(db.visits, db.invoiceLinks).length, 0);
  // bogføring + dobbeltklik
  await Promise.all([S.bookInvoice(db, admin, l1.id, eco), S.bookInvoice(db, admin, l1.id, eco).catch(() => null)]);
  assert.equal(Object.keys(db.mock.economic.booked).length, 1);
  assert.equal(db.invoiceLinks[0].status, 'bogført');
  eco.simulatePayment(db.invoiceLinks[0].invoiceNumber);
  await S.syncPayments(db, eco);
  assert.equal(db.invoiceLinks[0].payment, 'betalt');
});

test('accepttest 6: faktureret besøg kan ikke rettes lokalt', async () => {
  const db = seedDb('2026-11-02'); const eco = new MockEconomic(db.mock.economic);
  const v = db.visits.find((x) => x.routeId === 'r1' && x.plannedDate >= '2026-11-02');
  S.registerVisit(db, mads, v.id, { result: 'udfoert', opId: 'o1' });
  await S.approveInvoices(db, admin, [v.id], eco);
  assert.throws(() => D.correctVisit(db.visits.find((x) => x.id === v.id), { by: 'u1', at: 'x', price: 1, reason: 'test' }, db.invoiceLinks), /kreditnota/);
});

test('accepttest 7: SMS-svar i rigtig tråd, ukendt nummer manuelt, dubletter ignoreres', async () => {
  const db = seedDb('2026-11-02'); const sms = new MockSms(db.mock.sms);
  const c = db.customers[1];
  const m = await S.sendSms(db, admin, { customerId: c.id, text: 'Hej', clientRef: 'x1' }, sms);
  await S.sendSms(db, admin, { customerId: c.id, text: 'Hej', clientRef: 'x1' }, sms);
  assert.equal(db.smsMessages.filter((x) => x.dir === 'ud').length, 1);
  assert.equal(m.phone, '+4521445566');
  const r = S.receiveSms(db, { providerId: 'in1', from: '004521445566', text: 'Det passer fint' });
  assert.equal(r.message.customerId, c.id);
  assert.ok(S.receiveSms(db, { providerId: 'in1', from: '+4521445566', text: 'Det passer fint' }).duplicate);
  assert.equal(S.receiveSms(db, { providerId: 'in2', from: '+4599999999', text: '?' }).message.customerId, null);
  await assert.rejects(S.sendSms(db, admin, { customerId: c.id, text: 'Tilbud!', kind: 'marketing' }, sms), /samtykke/);
});

test('accepttest 8: medarbejder har ikke admin-/regnskabsadgang og kun egne ruter', async () => {
  const db = seedDb('2026-11-02'); const eco = new MockEconomic(db.mock.economic);
  assert.ok(!S.can(mads, 'invoice.approve')); assert.ok(!S.can(mads, 'economy.view')); assert.ok(S.can(mads, 'visit.complete'));
  await assert.rejects(S.approveInvoices(db, mads, [], eco), /Ingen adgang/);
  const r3 = db.visits.find((v) => v.routeId === 'r3');
  assert.throws(() => S.registerVisit(db, mads, r3.id, { result: 'udfoert', opId: 'z' }), /din rute/);
});

test('medarbejders store prisændring kræver godkendelse', () => {
  const db = seedDb('2026-11-02'); const v = db.visits.find((x) => x.routeId === 'r1');
  const r = S.registerVisit(db, mads, v.id, { result: 'udfoert', opId: 'p', price: v.price * 2 });
  assert.equal(r.visit.price, v.price); assert.match(r.visit.completion.note, /afventer godkendelse/);
});

test('SMS-dele og tegnsæt', () => {
  assert.deepEqual(D.smsParts('a'.repeat(160)), { encoding: 'GSM-7', parts: 1, chars: 160 });
  assert.equal(D.smsParts('a'.repeat(161)).parts, 2);
  assert.equal(D.smsParts('Hej æøå ÆØÅ').encoding, 'GSM-7');
  assert.equal(D.smsParts('Hej 😀').encoding, 'UCS-2');
  assert.equal(D.smsParts('Pris 300 €').chars, 11);
});

test('telefonnumre', () => {
  for (const x of ['20112233', '+45 20 11 22 33', '0045-20112233', '4520112233']) assert.equal(D.normalizePhone(x), '+4520112233');
  assert.equal(D.normalizePhone('123'), null);
});

test('provision 35 % ekskl. moms', () => {
  const v = [{ status: 'udfoert', price: 400, completion: { by: 'e2', at: '2026-11-02T10:00:00Z' } }, { status: 'aflyst', price: 999, completion: { by: 'e2', at: '2026-11-02' } }];
  assert.equal(D.commission(v).e2.commission, 140);
});

test('dobbeltbooking: kun samme opgave to gange eller to ruter samme dag', () => {
  const v = (id, service, routeId) => ({ id, addressId: 'a', plannedDate: 'd', status: 'planlagt', service, routeId });
  assert.equal(D.findDoubleBookings([v(1, 'Vinduesvask', 'r'), v(2, 'Vinduesvask', 'r')]).length, 1);
  assert.equal(D.findDoubleBookings([v(1, 'Vinduesvask', 'r'), v(2, '+ Orangeriet', 'r')]).length, 0, 'to forskellige opgaver på samme rute er normalt');
  assert.equal(D.findDoubleBookings([v(1, 'Vinduesvask', 'r1'), v(2, 'Tagrender', 'r2')]).length, 1, 'to ruter samme dag er mistænkeligt');
});

test('GDPR-sletning bevarer fakturalinks men fjerner persondata', async () => {
  const db = seedDb('2026-11-02'); const c = db.customers[2];
  S.deleteCustomer(db, admin, c.id);
  assert.equal(c.name, 'Slettet kunde'); assert.equal(c.phone, '');
  assert.ok(!db.visits.some((v) => v.customerId === c.id && v.status === 'planlagt'));
});

test('provision med individuel sats og periode', () => {
  const v = [{ status: 'udfoert', price: 400, completion: { by: 'e1', at: '2026-11-02T10:00:00Z' } }, { status: 'delvis', price: 200, completion: { by: 'e2', at: '2026-11-03T10:00:00Z' } }, { status: 'udfoert', price: 999, completion: { by: 'e2', at: '2026-12-01T10:00:00Z' } }];
  const r = D.commission(v, { rates: { e2: 0.4 }, from: '2026-11-01', to: '2026-11-30' });
  assert.equal(r.e1.commission, 140); assert.equal(r.e2.commission, 80);
});

test('ruter med egen rytme + Ikke fast', () => {
  const r = { anchorDate: '2026-11-11', intervalWeeks: 4 };
  assert.ok(D.routeRuns(r, '2026-12-09')); assert.ok(D.routeRuns(r, '2026-10-14')); assert.ok(!D.routeRuns(r, '2026-11-18'));
  assert.equal(D.nextRouteDate(r, '2026-11-12'), '2026-12-09'); assert.equal(D.nextRouteDate(r, '2026-11-11'), '2026-11-11'); assert.equal(D.nextRouteDate(r, '2026-10-01'), '2026-10-14');
  assert.ok(D.agreementFitsRoute({ anchorDate: '2026-12-09', intervalWeeks: 8 }, r));
  assert.ok(!D.agreementFitsRoute({ anchorDate: '2026-12-09', intervalWeeks: 6 }, r));
  const ag0 = { ...ag, intervalWeeks: 0, durationMin: 45 };
  assert.equal(D.generateVisits(ag0, '2026-01-01', '2027-01-01').length, 0);
  const mv = D.manualVisit(ag0, '2026-11-20'); assert.equal(mv.durationMin, 45);
  assert.throws(() => D.manualVisit(ag0, '2026-11-20', [mv]), /allerede/);
  assert.equal(D.hm(252), '4:12');
});

test('provision med fordeling pr. besøg', () => {
  const v = [{ status: 'udfoert', price: 176, completion: { by: 'e1', at: '2026-11-02T10:00:00Z' }, split: [{ employeeId: 'e2', pct: 35 }] },
    { status: 'udfoert', price: 100, completion: { by: 'e2', at: '2026-11-02T10:00:00Z' }, split: [{ employeeId: 'e2', pct: 20 }, { employeeId: 'e3', pct: 20 }] }];
  const r = D.commission(v);
  assert.equal(r.e2.commission, 81.6); assert.equal(r.e3.commission, 20); assert.equal(r.e1, undefined);
});

test('færdigmelding af rute: idempotent, kontant og fordeling', () => {
  const db = seedDb('2026-11-02');
  const vs = db.visits.filter((v) => v.routeId === 'r1' && v.status === 'planlagt').slice(0, 3);
  const entries = [{ visitId: vs[0].id, result: 'udfoert', cashAmount: 285, split: [{ employeeId: 'e2', pct: 35 }] }, { visitId: vs[1].id, result: 'forgaeves' }, { visitId: vs[2].id, result: 'aaben' }];
  const r1 = S.finishRoute(db, admin, entries); const r2 = S.finishRoute(db, admin, entries);
  assert.equal(r1.done, 2); assert.equal(r2.done, 0); assert.equal(r2.conflicts.length, 0);
  const v0 = db.visits.find((v) => v.id === vs[0].id);
  assert.ok(v0.completion.cashPaid); assert.equal(v0.completion.cashAmount, 285); assert.equal(v0.split[0].pct, 35);
  assert.equal(db.visits.find((v) => v.id === vs[2].id).status, 'planlagt');
});

test('"Husk næste gang" slettes ved færdigmelding', () => {
  const db = seedDb('2026-11-02'); const c = db.customers[1]; assert.ok(c.rememberNext);
  const v = db.visits.find((x) => x.customerId === c.id && x.status === 'planlagt');
  S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'h1' });
  assert.equal(c.rememberNext, ''); assert.ok(db.visits.find((x) => x.id === v.id).history.some((h) => h.action === 'husk'));
});

test('ekstra opgaver: med på faktura og i provisionsgrundlag', async () => {
  const { MockEconomic } = await import('../js/adapters.js');
  const db = seedDb('2026-11-02'); const v = db.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt');
  S.finishRoute(db, admin, [{ visitId: v.id, result: 'udfoert', extras: [{ text: 'Kælderruder', price: 150 }], split: [{ employeeId: 'e2', pct: 35 }] }]);
  const done = db.visits.find((x) => x.id === v.id); assert.equal(D.visitTotal(done), done.price + 150);
  const [l] = await S.approveInvoices(db, admin, [v.id], new MockEconomic(db.mock.economic));
  assert.equal(l.total, done.price + 150);
  assert.ok(Object.values(db.mock.economic.drafts)[0].lines.some((x) => /Ekstra: Kælderruder/.test(x.description)));
  assert.equal(D.commission([done]).e2.commission, Math.round((done.price + 150) * 0.35 * 100) / 100);
});

test('prisregulering: +3 % med afrunding, kun gruppe, planlagte besøg fra dato', async () => {
  const { seedDb } = await import('../js/seed.js'); const S = await import('../js/services.js');
  const db = seedDb('2026-11-02'); const admin = { id: 'u1', role: 'admin' };
  const erh = db.agreements.filter((a) => db.customers.find((c) => c.id === a.customerId).group === 'Erhverv');
  const pv = S.priceAdjust(db, admin, { mode: 'pct', value: 3, filter: { type: 'group', value: 'Erhverv' }, from: '2027-01-01', round: 5 });
  assert.equal(pv.rows.length, erh.length); assert.equal(pv.rows[0].new % 5, 0); assert.ok(pv.sum.newYear > pv.sum.oldYear);
  assert.equal(erh[0].price, pv.rows[0].old, 'forhåndsvisning ændrer intet');
  const before = db.visits.filter((v) => v.agreementId === erh[0].id && v.plannedDate < '2027-01-01' && v.status === 'planlagt').map((v) => v.price);
  const r = S.priceAdjust(db, admin, { mode: 'pct', value: 3, filter: { type: 'group', value: 'Erhverv' }, from: '2027-01-01', round: 5, apply: true });
  assert.equal(erh[0].price, pv.rows[0].new); assert.equal(erh[0].priceHistory.length, 1);
  assert.ok(db.visits.filter((v) => v.agreementId === erh[0].id && v.plannedDate >= '2027-01-01' && v.status === 'planlagt').every((v) => v.price === erh[0].price));
  assert.deepEqual(db.visits.filter((v) => v.agreementId === erh[0].id && v.plannedDate < '2027-01-01' && v.status === 'planlagt').map((v) => v.price), before, 'besøg før datoen uændret');
  assert.throws(() => S.priceAdjust(db, { id: 'u2', role: 'medarbejder' }, { value: 1, apply: true, from: '2027-01-01' }));
});

test('flyt aftaler til anden rute: nye datoer på rutens dage, ingen id-kollision, historik bevaret', async () => {
  const { seedDb } = await import('../js/seed.js'); const S = await import('../js/services.js');
  const db = seedDb('2026-11-02'); const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
  const ag = db.agreements.find((a) => a.routeId === 'r1' && a.intervalWeeks === 4);
  const done = db.visits.find((v) => v.agreementId === ag.id && v.status === 'planlagt'); S.registerVisit(db, admin, done.id, { result: 'udfoert', opId: 'x' });
  const r = S.moveToRoute(db, admin, [ag.id], 'r2', '2026-11-03', '2027-03-01');
  assert.equal(r.moved, 1); assert.equal(ag.routeId, 'r2');
  const fut = db.visits.filter((v) => v.agreementId === ag.id && v.status === 'planlagt' && v.plannedDate >= '2026-11-03');
  assert.ok(fut.length >= 3); assert.ok(fut.every((v) => v.routeId === 'r2' && D.routeRuns(db.routes.find((x) => x.id === 'r2'), v.rhythmDate)), 'på rutens dage');
  assert.equal(new Set(db.visits.map((v) => v.id)).size, db.visits.length, 'unikke id');
  assert.equal(db.visits.find((v) => v.id === done.id).status, 'udfoert', 'udført besøg bevaret');
  assert.equal(db.routes.find((x) => x.id === 'r2').order.slice(-1)[0], ag.addressId);
});

test('slet aftale: fremtidige besøg væk, udførte bevaret', async () => {
  const { seedDb } = await import('../js/seed.js'); const S = await import('../js/services.js');
  const db = seedDb('2026-11-02'); const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
  const ag = db.agreements[0]; const v0 = db.visits.find((v) => v.agreementId === ag.id); S.registerVisit(db, admin, v0.id, { result: 'udfoert', opId: 'z' });
  const r = S.deleteAgreement(db, admin, ag.id, '2026-11-01');
  assert.ok(r.removedVisits > 0); assert.ok(!db.agreements.includes(ag));
  assert.ok(db.visits.some((v) => v.id === v0.id && v.status === 'udfoert'), 'udført bevaret');
  assert.ok(!db.visits.some((v) => v.agreementId === ag.id && v.status === 'planlagt'));
});

test('fjern frase fra beskrivelser – resten bliver', () => {
  const db = S.emptyDb();
  db.customers = [{ id: 'c1', name: 'A', notes: 'Opkøb Bjergby. Ring før' }];
  db.addresses = [{ id: 'a1', customerId: 'c1', street: 'V 1', access: 'Alt på huset - opkøbt fra Bjergby' }, { id: 'a2', customerId: 'c1', street: 'V 2', access: '(Opkøb Bjergby) Kun forside' }, { id: 'a3', customerId: 'c1', street: 'V 3', access: 'Bjergby kirke, nøgle i skur' }];
  db.agreements = [{ id: 'g1', customerId: 'c1', service: 'Vinduesvask opkøb bjergby' }];
  const hits = S.findPhrase(db, 'opkøb Bjergby');
  assert.equal(hits.length, 4);
  assert.equal(hits.find((h) => h.id === 'a1').after, 'Alt på huset');
  assert.equal(hits.find((h) => h.id === 'a2').after, 'Kun forside');
  assert.equal(hits.find((h) => h.id === 'c1').after, 'Ring før');
  assert.equal(S.removePhrase(db, admin, 'opkøb Bjergby'), 4);
  assert.equal(db.addresses[2].access, 'Bjergby kirke, nøgle i skur', 'uden "opkøb" røres ikke');
  assert.equal(db.agreements[0].service, 'Vinduesvask');
});

test('lønafregning: kun det der ikke er afregnet, rettelser kommer med næste gang, intet to gange', () => {
  const db = S.emptyDb(); db.settings.commissionRate = 0.35;
  db.employees = [{ id: 'e1', name: 'Jim', commissionRate: 0 }, { id: 'e2', name: 'Mads', commissionRate: 0.35 }];
  const mk = (id, at, price, by = 'e2') => ({ id, customerId: 'c1', addressId: 'a1', plannedDate: at, status: 'udfoert', price, extras: [], completion: { by, at: at + 'T10:00:00Z', result: 'udfoert' }, history: [] });
  db.visits = [mk('v1', '2026-10-30', 200), mk('v2', '2026-11-03', 300), mk('v3', '2026-11-04', 400, 'e1'), mk('v4', '2026-10-01', 999)];
  db.settings.payrollFrom = '2026-10-15';
  const r1 = S.settlePayroll(db, admin, '2026-11-05');
  assert.equal(r1.totals.e2.n, 2); assert.equal(r1.totals.e2.com, 175); assert.ok(!r1.totals.e1, 'ejeren 0 %'); assert.ok(!db.visits[3].payroll, 'før startdato');
  assert.equal(S.payrollPending(db, '2026-11-30').length, 0, 'intet to gange');
  db.visits.push(mk('v5', '2026-11-02', 100)); // sent registreret med tidligere dato
  db.visits[1].price = 500; // rettet efter afregning
  const p = S.payrollPending(db, '2026-11-30');
  assert.equal(p.length, 2); assert.equal(p.find((l) => l.kind === 'rettelse').com, 70); assert.equal(p.find((l) => l.kind === 'ny').com, 35);
  const r2 = S.settlePayroll(db, admin, '2026-11-30'); assert.equal(r2.totals.e2.com, 105); assert.equal(r2.totals.e2.fix, 70);
  const hist = S.payrollRuns(db); assert.equal(hist.length, 2); assert.equal(hist[0].totals.e2.com, 105); assert.equal(hist[1].totals.e2.com, 175);
  assert.throws(() => S.settlePayroll(db, admin, '2026-11-30'), /Intet/);
});

test('helligdage: transportbånd – hver lukket hverdag rykker hele planen én dag, ingen dobbeltdage', () => {
  D.setHolidayShift('2026-12-01');
  try {
    const db = S.emptyDb(); const days = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01'];
    days.forEach((d, k) => { for (let j = 0; j < 3; j++) db.agreements.push({ id: `g${k}_${j}`, customerId: 'c', addressId: `a${k}_${j}`, routeId: 'r' + k, service: 'V', price: 100, intervalWeeks: 4, durationMin: 20, anchorDate: d, seasonMonths: [], active: true }); });
    S.planAhead(db, '2027-03-20', '2026-12-01');
    const m = {}; for (const v of db.visits) m[v.plannedDate] = (m[v.plannedDate] || 0) + 1;
    assert.ok(Object.values(m).every((n) => n <= 3), 'højst én rutedag pr. dag: ' + JSON.stringify(m));
    assert.ok(!db.visits.some((v) => D.isClosedDay(v.plannedDate)), 'intet på lukkedage');
    const g = (id) => db.visits.filter((v) => v.agreementId === id).map((v) => v.plannedDate).sort();
    assert.deepEqual(g('g3_0').slice(0, 2), ['2026-12-28', '2027-01-27'], 'torsdag 24/12 → mandag 28/12; næste gang 4 hverdage efter rytmen (21/1 → 27/1)');
    assert.deepEqual(g('g0_0').slice(0, 2), ['2026-12-21', '2027-01-22'], 'før helligdagene uændret, derefter 4 hverdage senere (18/1 → 22/1)');
    // idempotent genplanlægning; flyttet i hånden røres ikke
    const v = db.visits.find((x) => x.agreementId === 'g5_0'); v.plannedDate = '2027-01-08'; v.history.push({ action: 'flyttet' });
    assert.equal(S.replanHolidays(db, '2026-12-01'), 0); assert.equal(v.plannedDate, '2027-01-08');
    // ny lukkedag (ferie) → planen efter den rykker én hverdag mere
    db.closedDays = ['2027-02-01']; const before = db.visits.find((x) => x.agreementId === 'g9_0' && x.plannedDate > '2027-02-01').plannedDate;
    assert.ok(S.replanHolidays(db, '2026-12-01') > 0); const after = db.visits.find((x) => x.agreementId === 'g9_0' && x.rhythmDate > '2027-01-20').plannedDate;
    assert.ok(after > before, `${before} → ${after}`);
    // slået fra: næste hverdag som før
    D.setHolidayShift(null); assert.equal(D.plannedFor('2026-12-24'), '2026-12-28');
  } finally { D.setHolidayShift(null); }
});

test('flyt permanent efter en helligdag lander på den valgte dato (transportbånd)', () => {
  D.setHolidayShift('2026-12-01');
  try {
    const ag2 = { id: 'agx', customerId: 'c', addressId: 'a', routeId: 'r', service: 'V', price: 1, intervalWeeks: 4, anchorDate: '2026-12-21', seasonMonths: [], active: true };
    let vs = D.generateVisits(ag2, '2026-12-01', '2027-04-30');
    const v = vs.find((x) => x.rhythmDate === '2027-01-18'); assert.equal(v.plannedDate, '2027-01-22'); // 4 hverdage rykket efter jul/nytår
    const r = D.moveVisit(vs, ag2, v.id, '2027-01-26', 'shift', { by: 'u', at: 'x' });
    const moved = r.visits.find((x) => x.id === v.id); assert.equal(moved.plannedDate, '2027-01-26');
    const next = r.visits.find((x) => x.seriesIndex === v.seriesIndex + 1); assert.equal(D.diffDays(moved.plannedDate, next.plannedDate), 28, 'næste besøg 4 uger efter');
    assert.equal(moved.history.at(-1).action, 'forskudt');
    const k = D.moveVisit(vs, ag2, v.id, '2027-01-25', 'keep', { by: 'u', at: 'x' }); assert.equal(k.visits.find((x) => x.id === v.id).history.at(-1).action, 'flyttet');
  } finally { D.setHolidayShift(null); }
});

test('træk kunde til anden rute: kun denne gang eller fremover', () => {
  const db = seedDb('2026-11-07'); const v = db.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt' && x.plannedDate >= '2026-11-09');
  const ag = db.agreements.find((a) => a.id === v.agreementId); const day = D.addDays(v.plannedDate, 1);
  S.moveVisitToRoute(db, admin, v.id, 'r2', day, false);
  assert.equal(db.visits.find((x) => x.id === v.id).routeId, 'r2'); assert.equal(ag.routeId, 'r1', 'aftalen uændret');
  const nxt = db.visits.filter((x) => x.agreementId === ag.id && x.seriesIndex > v.seriesIndex)[0]; assert.equal(nxt.routeId, 'r1');
  const w = db.visits.find((x) => x.agreementId === ag.id && x.seriesIndex === v.seriesIndex + 1);
  S.moveVisitToRoute(db, admin, w.id, 'r2', D.addDays(w.plannedDate, 1), true);
  assert.equal(db.agreements.find((a) => a.id === ag.id).routeId, 'r2');
  const later = db.visits.filter((x) => x.agreementId === ag.id && x.seriesIndex >= w.seriesIndex);
  assert.ok(later.every((x) => x.routeId === 'r2')); assert.equal(later[0].plannedDate, D.addDays(w.plannedDate, 1));
  assert.ok(db.routes.find((r) => r.id === 'r2').order.includes(ag.addressId));
});

test('hent kunderne igen: kundedata ryddes, opsætning bevares, noter og OBS kobles på igen via kundenr./navn', () => {
  const db = seedDb('2026-12-28');
  db.settings.googleKey = 'k'; db.settings.economic = { enabled: true, agreementNumber: 2475221 }; db.settings.defaultEmployeeId = db.employees[0].id;
  const [c1, c2] = db.customers; c1.customerNo = '00000042'; c2.customerNo = null;
  const a1 = db.addresses.find((a) => a.customerId === c1.id); a1.obs = 'Hunden bider'; c2.rememberNext = 'Ring først';
  db.customerNotes = [{ id: 'n1', customerId: c1.id, addressId: a1.id, text: 'Nøgle under måtten' }, { id: 'n2', customerId: c2.id, addressId: null, text: 'Ny kode 1234' }];
  const emps = db.employees.length; const tpl = Object.keys(db.templates).length;
  const n = S.clearCustomerData(db, admin);
  assert.ok(n.customers > 0 && n.notes === 2 && n.obs === 2);
  for (const k of ['customers', 'addresses', 'agreements', 'routes', 'visits', 'invoiceLinks', 'smsMessages']) assert.equal(db[k].length, 0, k);
  assert.deepEqual(db.dayPlans, {});
  assert.equal(db.employees.length, emps); assert.equal(Object.keys(db.templates).length, tpl);
  assert.equal(db.settings.googleKey, 'k'); assert.equal(db.settings.economic.agreementNumber, 2475221); assert.ok(db.settings.realData);
  assert.equal(db.customerNotes.length, 2); assert.ok(db.customerNotes.every((x) => x.customerId === null));
  assert.throws(() => S.clearCustomerData(db, mads));
  // ny import: c1 med samme kundenr. men nyt navn, c2 uden nr. med samme navn
  db.customers.push({ id: 'k1', name: 'Helt andet navn', customerNo: '00000042' }, { id: 'k2', name: c2.name, customerNo: '00000099' });
  db.addresses.push({ id: 'x1', customerId: 'k1', street: a1.street }, { id: 'x2', customerId: 'k2', street: 'Vej 1, 9870 Sindal' });
  assert.equal(S.relinkCarriedNotes(db), 4);
  assert.equal(db.customerNotes.find((x) => x.id === 'n1').customerId, 'k1'); assert.equal(db.customerNotes.find((x) => x.id === 'n1').addressId, 'x1');
  assert.equal(db.customerNotes.find((x) => x.id === 'n2').customerId, 'k2'); assert.ok(!('carryName' in db.customerNotes[0]));
  assert.equal(db.addresses.find((a) => a.id === 'x1').obs, 'Hunden bider'); assert.equal(db.customers.find((c) => c.id === 'k2').rememberNext, 'Ring først');
  assert.equal(db.settings.carryObs, undefined);
  assert.equal(S.relinkCarriedNotes(db), 0); // to gange giver ikke dobbelt
  assert.equal(db.addresses.find((a) => a.id === 'x1').obs, 'Hunden bider');
});

test('hent kunderne igen: noter for kunder der er stoppet venter (og ryddes ikke ved endnu en rydning)', () => {
  const db = seedDb('2026-12-28'); const c = db.customers[0]; c.customerNo = '7';
  db.customerNotes = [{ id: 'n1', customerId: c.id, text: 'x' }];
  S.clearCustomerData(db, admin); S.clearCustomerData(db, admin);
  assert.equal(db.customerNotes.length, 1); assert.equal(db.customerNotes[0].carryName, c.name);
  db.customers.push({ id: 'z', name: 'Anden kunde', customerNo: '8' });
  assert.equal(S.relinkCarriedNotes(db), 0); assert.equal(db.customerNotes[0].customerId, null);
});

// Fulde dage: én klynge pr. dag; mandag har 12 t arbejde, tirsdag-torsdag 6 t
function mkLevel() {
  const db = S.emptyDb(); let n = 0; const today = '2027-03-03'; // onsdag → fast: ons + tor; udjævnes fra fre 5/3
  const day = (rid, date, lat, count) => { db.routes.push({ id: rid, name: rid, intervalWeeks: 4, anchorDate: date, order: [] });
    for (let i = 0; i < count; i++) { const k = n++; const a = { id: 'a' + k, customerId: 'c' + k, street: 'V ' + k, lat: lat + i * 0.001, lng: 10.2 }; db.addresses.push(a); db.routes.at(-1).order.push(a.id);
      const g = { id: 'g' + k, customerId: 'c' + k, addressId: a.id, routeId: rid, service: 'V', price: 100, intervalWeeks: 4, durationMin: 20, anchorDate: date, seasonMonths: [], active: true }; db.agreements.push(g);
      db.visits.push(...D.generateVisits(g, '2027-03-01', '2027-04-30', [], [])); } };
  day('Man', '2027-03-08', 57.40, 36); day('Tir', '2027-03-09', 57.45, 18); day('Ons', '2027-03-10', 57.50, 18); day('Tor', '2027-03-11', 57.55, 18);
  day('Fast', '2027-03-04', 57.6, 40); // i morgen: overfyldt, men ligger fast
  return { db, today };
}
const lv = { capMin: 540, start: { lat: 57.42, lng: 10.2 } };
test('fulde dage: slutningen af turen rykkes til næste dag, planen skubbes og indhenter sig selv; rytmen er uændret', () => {
  const { db, today } = mkLevel(); const on = (d) => db.visits.filter((v) => v.plannedDate === d);
  const n = S.replanHolidays(db, today, lv); assert.ok(n > 0);
  assert.equal(on('2027-03-04').length, 40, 'i morgen ligger fast');
  const mins = (d) => on(d).reduce((s, v) => s + v.durationMin, 0);
  assert.ok(mins('2027-03-08') < 12 * 60 && mins('2027-03-08') <= 540, 'mandag under 9 t');
  assert.equal(on('2027-03-08').filter((v) => v.routeId !== 'Man').length, 0, 'mandag har kun sin egen rute');
  const tue = on('2027-03-09'); assert.ok(tue.some((v) => v.routeId === 'Man') && tue.some((v) => v.routeId === 'Tir'), 'tirsdag: resten fra mandag + egen rute');
  const total = (d) => mins(d); for (const d of ['2027-03-08', '2027-03-09', '2027-03-10', '2027-03-11', '2027-03-12']) assert.ok(total(d) <= 540, d);
  const all = db.visits.filter((v) => v.plannedDate >= '2027-03-08' && v.plannedDate <= '2027-03-19').length; assert.equal(all, 36 + 18 * 3, 'ingen besøg forsvinder');
  assert.ok(db.visits.every((v) => v.plannedDate >= D.plannedFor(v.rhythmDate)), 'ingen kommer før tid');
  const moved = db.visits.filter((v) => v.lvl); assert.ok(moved.length > 0 && moved.every((v) => v.rhythmDate !== v.plannedDate));
  // Mandagsrutens sidste kunder (rutens rækkefølge) er dem, der rykkes
  const man = db.routes.find((r) => r.id === 'Man').order; const movedMan = on('2027-03-09').filter((v) => v.routeId === 'Man').map((v) => man.indexOf(v.addressId));
  assert.ok(Math.min(...movedMan) > Math.max(...on('2027-03-08').map((v) => man.indexOf(v.addressId))), 'slutningen af turen rykkes');
  // næste omgang (4 uger senere) igen på normal dag før udjævning
  assert.equal(S.replanHolidays(db, today, lv), 0, 'samme resultat igen – intet flytter sig');
  // slås fra → tilbage til rytmen
  S.replanHolidays(db, today, null); assert.equal(db.visits.filter((v) => v.lvl).length, 0); assert.equal(on('2027-03-08').length, 36);
});
test('fulde dage: besøg flyttet i hånden ligger fast, men tæller med; ingen skubbes mere end 5 dage', () => {
  const { db, today } = mkLevel();
  const v0 = db.visits.find((v) => v.plannedDate === '2027-03-09'); v0.history = [{ action: 'flyttet' }];
  S.replanHolidays(db, today, lv);
  assert.equal(v0.plannedDate, '2027-03-09');
  const slide = (v) => { let k = 0; for (let x = D.plannedFor(v.rhythmDate); x < v.plannedDate; x = D.nextWorkday(D.addDays(x, 1))) k++; return k; };
  assert.ok(db.visits.every((v) => slide(v) <= 5));
});

test('tjek-markering: flere adresser eller andet end vinduesvask i beskrivelsen', () => {
  assert.deepEqual(D.nonWindowWords('Vinduespolering ude og inde'), []);
  assert.deepEqual(D.nonWindowWords('Vinduer udv. + indv. hver 8. uge'), []);
  assert.deepEqual(D.nonWindowWords('Vinduer + tagrender'), ['tagrender']);
  assert.deepEqual(D.nonWindowWords('Ovenlys/solceller'), ['ovenlys', 'solceller']);
  assert.deepEqual(D.nonWindowWords('Butiksruder + glasdør, 1. sal'), []);
  assert.deepEqual(D.nonWindowWords('Ovenlysvinduer'), ['ovenlysvinduer']);
  assert.deepEqual(D.nonWindowWords('Vinduespolering inkl. rens af tagrender'), ['rens', 'tagrender']);
  const c = { id: 'c1' }; const adr = [{ id: 'a1', customerId: 'c1' }]; const ags = [{ customerId: 'c1', service: 'Vinduespudsning', active: true }];
  assert.deepEqual(D.customerFlags(c, adr, ags), []);
  assert.deepEqual(D.customerFlags(c, [...adr, { id: 'a2', customerId: 'c1' }], [...ags, { customerId: 'c1', service: 'Rens af tagrender', active: true }, { customerId: 'c1', service: 'Fliser', active: false }]), ['2 adresser', '"Rens af tagrender"']);
});

test('fri rute (Tagrenderens): ingen helligdagsflytning, ingen udjævning, ikke med i ruteopbygning', () => {
  const { db, today } = mkLevel();
  db.routes.push({ id: 'T', name: 'Tagrenderens', intervalWeeks: 26, anchorDate: '2027-03-08', order: [] });
  assert.ok(S.freeRoute(db.routes.at(-1))); assert.ok(!S.freeRoute(db.routes[0]));
  const g = { id: 'gt', customerId: 'c0', addressId: 'a0', routeId: 'T', service: 'Tagrender', price: 500, intervalWeeks: 26, durationMin: 600, anchorDate: '2027-03-08', seasonMonths: [], active: true };
  db.agreements.push(g); const tv = D.generateVisits(g, '2027-03-01', '2027-04-30', [], []); db.visits.push(...tv);
  tv[0].plannedDate = '2027-03-13'; // sat frit (lørdag)
  S.replanHolidays(db, today, lv);
  assert.equal(tv[0].plannedDate, '2027-03-13', 'fri rute røres ikke');
  assert.equal(db.visits.filter((v) => v.plannedDate === '2027-03-08' && v.routeId === 'Man').length, db.visits.filter((v) => v.plannedDate === '2027-03-08').length, 'tagrender-tid tæller ikke med i mandagens udjævning');
  const plan = S.planRoutesFromCalendar(db, { fromIso: today }); assert.ok(plan.groups.every((x) => !x.agreementIds.includes('gt')));
  db.routes.at(-1).free = false; assert.ok(!S.freeRoute(db.routes.at(-1)), 'kan slås fra');
});

test('fulde dage: først fra en valgt dato (før kører planen som den er)', () => {
  const { db, today } = mkLevel(); const on = (d) => db.visits.filter((v) => v.plannedDate === d);
  S.replanHolidays(db, today, { ...lv, fromIso: '2027-03-09' });
  assert.equal(on('2027-03-08').length, 36, 'mandag før startdatoen: uændret');
  S.replanHolidays(db, today, { ...lv, fromIso: '2027-03-08' }); assert.ok(on('2027-03-08').length < 36);
  S.replanHolidays(db, today, { ...lv, fromIso: '2027-03-09' }); assert.equal(on('2027-03-08').length, 36, 'startdato flyttet senere → tilbage som planlagt');
});

test('ekstraopgave: tid tæller med, fast ydelse fra ruten (hver gang / eget interval), fortryd, forslag', () => {
  assert.equal(D.visitMin({ durationMin: 20, extras: [{ text: 'Kælder', price: 100, min: 15 }, { text: 'x', price: 0 }] }), 35);
  const db = S.emptyDb(); db.routes.push({ id: 'r1', name: 'Sindal', intervalWeeks: 4, anchorDate: '2027-03-01', order: ['a1'] });
  const g = { ...ag, anchorDate: '2027-03-01', seasonMonths: [3, 4, 5, 6, 7, 8, 9, 10] }; db.agreements.push(g);
  db.visits.push(...D.generateVisits(g, '2027-03-01', '2027-08-31', [], []));
  const v = db.visits.find((x) => x.plannedDate === '2027-04-26'); // (29/3 er 2. påskedag)
  const h = S.addFixedExtra(db, admin, v, { text: 'Kælderruder', price: 120, min: 10, mode: 'hver' }, '2027-04-26', 120);
  const hv = db.visits.filter((x) => x.agreementId === h.id).map((x) => x.plannedDate);
  assert.deepEqual(hv.slice(0, 3), ['2027-05-24', '2027-06-21', '2027-07-19'], 'samme rytme, fra næste gang (i dag faktureres som ekstraopgave)');
  assert.ok(hv.every((d) => db.visits.some((x) => x.agreementId === g.id && x.plannedDate === d)), 'samme dage som vinduerne');
  assert.deepEqual(h.seasonMonths, g.seasonMonths); assert.equal(h.durationMin, 10); assert.equal(h.routeId, 'r1'); assert.equal(h.service, 'Kælderruder');
  const y = S.addFixedExtra(db, admin, v, { text: 'Tagrender', price: 900, mode: 'interval', weeks: 52 }, '2027-04-26', 400);
  assert.deepEqual(db.visits.filter((x) => x.agreementId === y.id).map((x) => x.plannedDate), ['2028-04-24'], 'én gang om året fra dette besøg');
  assert.ok(S.removeFixedExtra(db, admin, h.id, '2027-04-26') >= 3); assert.equal(h.active, false); assert.equal(db.visits.filter((x) => x.agreementId === h.id).length, 0);
  // forslag: kundens egne (seneste pris) + ofte brugt hos andre
  const w = (cid, at, extras) => ({ id: S.uid('v'), customerId: cid, plannedDate: at, status: 'udfoert', completion: { at: at + 'T10:00' }, extras });
  db.visits.push(w('c1', '2026-05-01', [{ text: 'Ovenlys', price: 80 }]), w('c1', '2026-09-01', [{ text: 'ovenlys ', price: 95, min: 10 }]),
    w('c2', '2026-06-01', [{ text: 'Kælderruder', price: 150 }]), w('c3', '2026-07-01', [{ text: 'Kælderruder', price: 160 }]), w('c4', '2026-07-01', [{ text: 'Engangs-ting', price: 1 }]));
  const sg = S.extraSuggestions(db, 'c1');
  assert.deepEqual(sg.own.map((x) => [x.text, x.price, x.min]), [['ovenlys', 95, 10]]);
  assert.deepEqual(sg.common.map((x) => [x.text, x.price, x.n]), [['Kælderruder', 160, 2]], 'mindst to gange hos andre; seneste pris');
});

test('addrHint: adresse i ydelsesteksten', () => {
  assert.equal(D.addrHint('Vinduesvask Doravej 5'), 'Doravej 5');
  assert.equal(D.addrHint('Tagrenderens Skolegade 12B'), 'Skolegade 12B');
  assert.equal(D.addrHint('Butik Algade 4, 1. sal'), 'Algade 4');
  for (const t of ['Vinduesvask', 'Vinduer alle 3 etager', 'Vinduesvask 2 etager', 'Højtryksrens 2 gange', 'Ovenlys 4 stk']) assert.equal(D.addrHint(t), null, t);
});

test('removeAddress: flyt aftaler + besøg, eller stop; arkivér ved historik', () => {
  const user = { id: 'u1', role: 'admin' };
  const mk = () => ({ customers: [{ id: 'c1' }], addresses: [{ id: 'a1', customerId: 'c1', street: 'Vej 1' }, { id: 'a2', customerId: 'c1', street: 'Vej 2' }],
    agreements: [{ id: 'g1', customerId: 'c1', addressId: 'a2', service: 'Vinduesvask', intervalWeeks: 4, active: true }],
    visits: [{ id: 'v1', agreementId: 'g1', addressId: 'a2', status: 'planlagt', plannedDate: '2027-02-01' }, { id: 'v0', agreementId: 'g1', addressId: 'a2', status: 'udfoert', plannedDate: '2026-12-01' }],
    routes: [{ id: 'r1', order: ['a1', 'a2'] }], customerNotes: [{ id: 'n1', addressId: 'a2' }], audit: [] });
  let db = mk(); let r = S.removeAddress(db, user, 'a2', { moveTo: 'a1', today: '2027-01-10' });
  assert.deepEqual(r, { moved: 1, stopped: 0, visitsMoved: 1, archived: true });
  assert.equal(db.agreements[0].addressId, 'a1'); assert.equal(db.visits.find((v) => v.id === 'v1').addressId, 'a1');
  assert.deepEqual(db.routes[0].order, ['a1']); assert.equal(db.customerNotes[0].addressId, 'a1'); assert.equal(db.addresses.find((a) => a.id === 'a2').archived, true);
  assert.deepEqual(D.customerFlags(db.customers[0], db.addresses, db.agreements), []);
  db = mk(); db.visits = db.visits.filter((v) => v.id !== 'v0'); r = S.removeAddress(db, user, 'a2', { today: '2027-01-10' });
  assert.equal(r.stopped, 1); assert.equal(db.agreements.length, 0); assert.equal(db.visits.length, 0); assert.equal(db.addresses.length, 1);
  assert.throws(() => S.removeAddress(db, user, 'a1', { today: '2027-01-10' }), /mindst én adresse/);
});

test('billingAddress: kundens fakturaadresse (kundekort/SkvizBiz/GDPR) ellers vaskeadressen', () => {
  const db = { addresses: [{ id: 'a1', customerId: 'c1', street: 'Vaskevej 2, 9870 Sindal' }] };
  assert.deepEqual(S.billingAddress(db, { id: 'c1' }), { address: 'Vaskevej 2', zip: '9870', city: 'Sindal' });
  assert.deepEqual(S.billingAddress(db, { id: 'c1', billing: { name: 'Boligforeningen', address: 'Kontorvej 1', zipCity: '9800 Hjørring' } }), { name: 'Boligforeningen', address: 'Kontorvej 1', zip: '9800', city: 'Hjørring' });
  assert.deepEqual(S.billingAddress(db, { id: 'c1', billing: { name: '', address: 'Postboks 5', zip: '9850', city: 'Hirtshals' } }), { address: 'Postboks 5', zip: '9850', city: 'Hirtshals' });
  assert.equal(S.billingText({ address: 'Kontorvej 1', zipCity: '9800 Hjørring' }), 'Kontorvej 1, 9800 Hjørring');
  assert.equal(S.billingText(null), '');
});

test('faktura sendes til fakturaadressen (recipient + kundekort i e-conomic)', async () => {
  const db = seedDb('2026-11-02');
  const v = db.visits.find((x) => x.plannedDate >= '2026-11-02' && x.routeId === 'r1');
  const c = db.customers.find((x) => x.id === v.customerId); c.billing = { name: 'Boligforeningen', address: 'Kontorvej 1', zipCity: '9800 Hjørring' };
  S.registerVisit(db, mads, v.id, { result: 'udfoert', opId: 'o9' });
  const seen = {}; const eco = { findCustomer: async () => ({ byNumber: null, sameName: [] }), createCustomer: async (cc, extra) => { seen.cust = extra.address; return { externalId: 77 }; },
    createDraftInvoice: async (x) => { seen.rec = x.recipient; return { draftNumber: 1 }; } };
  const [l] = await S.approveInvoices(db, admin, [v.id], eco);
  assert.equal(l.status, 'kladde');
  assert.deepEqual(seen.rec, { name: 'Boligforeningen', address: 'Kontorvej 1', zip: '9800', city: 'Hjørring' });
  assert.deepEqual(seen.cust, { address: 'Kontorvej 1', zip: '9800', city: 'Hjørring' });
});
