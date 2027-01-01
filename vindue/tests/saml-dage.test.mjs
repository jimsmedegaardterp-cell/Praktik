// Korte dage samles på en tidligere dag, kun denne gang (Jims bestilling 1/1-2027). Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/services.js';
import { emptyDb } from '../js/services.js';

const admin = { id: 'u', role: 'admin' }; const PT = { lat: 57.47, lng: 10.2 };
/** spec: { dato: [minutter, …] } – ét besøg pr. adresse, alle ved startadressen (kørsel 0). */
function mk(spec) {
  const db = emptyDb(); db.routes.push({ id: 'r', name: 'R', intervalWeeks: 4, anchorDate: '2027-02-01', order: [] }); let n = 0;
  for (const [d, mins] of Object.entries(spec)) for (const m of mins) { const i = n++; db.customers.push({ id: 'c' + i, name: 'K' + i }); db.addresses.push({ id: 'a' + i, customerId: 'c' + i, street: 'Vej ' + i, ...PT });
    db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: 'a' + i, routeId: 'r', service: 'Vinduer', price: 100, intervalWeeks: 4, durationMin: m, anchorDate: d, seasonMonths: [], active: true }); }
  S.planAhead(db, '2027-04-30', '2027-02-01'); return db;
}
const opts = (o = {}) => ({ fromIso: '2027-02-01', toIso: '2027-02-28', minDay: 360, capMin: 540, back: 4, measure: { start: PT }, ...o });
const days = (db, to = '2027-02-28') => Object.fromEntries(Object.entries(S.dayTotals(db, '2027-02-01', to, { start: PT })).map(([d, x]) => [d, x.total]));
const plan = (ps) => ps.map((p) => [p.date, p.parts.map((q) => [q.to, q.ids.length])]);

test('Som i Jims kalender: kort onsdag samles på mandag, mandag holder sig under 9 t, og rytmen er uændret', () => {
  const db = mk({ '2027-02-01': [200, 140], '2027-02-03': [100, 95] }); const before = JSON.stringify(db); const ps = S.shortDayProposals(db, opts());
  assert.deepEqual(plan(ps), [['2027-02-03', [['2027-02-01', 2]]]]); assert.deepEqual([ps[0].parts[0].before, ps[0].parts[0].after], [340, 535]); assert.equal(JSON.stringify(db), before, 'et forslag ændrer intet');
  const later = (d) => d.visits.filter((v) => v.plannedDate > '2027-02-28').map((v) => [v.id, v.plannedDate]); const l = later(db), ag = JSON.stringify(db.agreements); const u = S.collectShortDay(db, admin, ps[0], opts());
  assert.deepEqual(days(db), { '2027-02-01': 535 }); assert.deepEqual(later(db), l, 'næste gange er urørte'); assert.equal(JSON.stringify(db.agreements), ag); assert.deepEqual(S.shortDayProposals(db, opts()), []);
  assert.equal(S.replanHolidays(db, '2027-01-31', { capMin: 540, start: PT }), 0, 'udjævningen flytter dem ikke tilbage'); assert.equal(S.undoCollect(db, admin, u), 2); assert.deepEqual(days(db), { '2027-02-01': 340, '2027-02-03': 195 });
});
test('9 t er 9 t: 540 er i orden, 541 er ikke; kan dagen ikke ligge ét sted, deles den på to', () => {
  assert.equal(S.shortDayProposals(mk({ '2027-02-01': [345], '2027-02-03': [195] }), opts({ minDay: 300 })).length, 1); assert.equal(S.shortDayProposals(mk({ '2027-02-01': [346], '2027-02-03': [195] }), opts({ minDay: 300 })).length, 0);
  assert.deepEqual(plan(S.shortDayProposals(mk({ '2027-02-01': [420], '2027-02-02': [440], '2027-02-03': [110, 95] }), opts())), [['2027-02-03', [['2027-02-01', 1], ['2027-02-02', 1]]]]);
  assert.deepEqual(S.shortDayProposals(mk({ '2027-02-01': [420], '2027-02-02': [500], '2027-02-03': [110, 95] }), opts()), [], 'hele dagen skal kunne tømmes');
});
test('Kun tidligere dage, højst 4 dage før, og kun dage, der i forvejen har arbejde', () => {
  assert.deepEqual(S.shortDayProposals(mk({ '2027-02-01': [100], '2027-02-08': [400] }), opts()), []); assert.equal(S.shortDayProposals(mk({ '2027-02-04': [400], '2027-02-08': [100] }), opts()).length, 1); assert.equal(S.shortDayProposals(mk({ '2027-02-03': [400], '2027-02-08': [100] }), opts()).length, 0);
  assert.equal(S.shortDayProposals(mk({ '2027-02-01': [400], '2027-02-03': [100] }), opts({ fromIso: '2027-02-02' })).length, 0, 'aldrig på en dag før perioden (i dag)');
  const c = mk({ '2027-02-01': [400], '2027-02-03': [100] }); c.closedDays = ['2027-02-01']; assert.equal(S.shortDayProposals(c, opts()).length, 0, 'lukket dag');
});
test('Besøg, der er lagt eller flyttet i hånden, meldt udsat eller registreret, bliver – og så foreslås dagen ikke', () => {
  const base = () => mk({ '2027-02-01': [300], '2027-02-03': [60, 60] }); const v = (db) => db.visits.find((x) => x.plannedDate === '2027-02-03'); assert.equal(S.shortDayProposals(base(), opts({ minDay: 200 })).length, 1);
  for (const change of [(x) => (x.manual = true), (x) => (x.flag = { kind: 'udsat' }), (x) => (x.status = 'udfoert'), (x) => x.history.push({ action: 'flyttet' })]) { const db = base(); change(v(db)); assert.deepEqual(S.shortDayProposals(db, opts({ minDay: 200 })), [], String(change)); }
});
test('Flere korte dage: en modtagerdag tømmes ikke bagefter, og hvert forslag kan godkendes alene eller sammen med de andre', () => {
  const spec = { '2027-02-01': [150], '2027-02-02': [150], '2027-02-03': [150], '2027-02-04': [150] }; const ps = S.shortDayProposals(mk(spec), opts()); const targets = new Set(ps.flatMap((p) => p.parts.map((q) => q.to))); assert.ok(ps.length >= 2 && ps.every((p) => !targets.has(p.date)));
  for (const pick of [[0], [1], [1, 0], [0, 1]]) { const db = mk(spec); for (const i of pick) S.collectShortDay(db, admin, ps[i], opts()); assert.ok(Object.values(days(db)).every((m) => m <= 540)); assert.equal(Object.values(days(db)).reduce((a, b) => a + b, 0), 600); assert.equal(Object.keys(days(db)).length, 4 - pick.length); }
});
test('Ændres kalenderen imens, sker der intet, og fortryd rører ikke besøg, der er ændret siden; kun admin', () => {
  const db = mk({ '2027-02-01': [340], '2027-02-03': [100, 90] }); const [p] = S.shortDayProposals(db, opts()); assert.throws(() => S.collectShortDay(db, { id: 'x', role: 'medarbejder', employeeId: 'e' }, p, opts()));
  db.visits.find((x) => x.plannedDate === '2027-02-01').durationMin = 360; const s = JSON.stringify(db); assert.throws(() => S.collectShortDay(db, admin, p, opts()), /ændret imens/); assert.equal(JSON.stringify(db), s);
  db.visits.find((x) => x.plannedDate === '2027-02-01').durationMin = 340; const u = S.collectShortDay(db, admin, p, opts()); const id = p.parts[0].ids[0]; S.registerVisit(db, admin, id, { result: 'udfoert', opId: 'o' }); assert.equal(S.undoCollect(db, admin, u), 1); assert.equal(db.visits.find((x) => x.id === id).status, 'udfoert');
});
test('Gennemførslen kontrollerer det samme som forslaget: nyt besøg, beskyttet besøg, dato, lukkedag og tom modtagerdag (8287276700)', () => {
  const extra = (d, o = {}) => ({ id: 'x', customerId: 'c0', addressId: 'a0', agreementId: null, routeId: 'r', plannedDate: d, status: 'planlagt', manual: true, durationMin: 10, history: [], price: 0, ...o });
  const src = (db) => db.visits.find((x) => x.plannedDate === '2027-02-03');
  const bad = { 'nyt besøg på dagen': (db) => db.visits.push(extra('2027-02-03')), 'lagt i hånden siden': (db) => (src(db).manual = true), 'aftalen er væk': (db) => (db.agreements = db.agreements.filter((a) => a.id !== src(db).agreementId)), 'meldt udsat': (db) => (src(db).flag = { kind: 'udsat' }),
    'lukket modtagerdag': (db) => (db.closedDays = ['2027-02-01']), 'modtagerdagen er blevet tom': (db) => (db.visits = db.visits.filter((x) => x.plannedDate !== '2027-02-01')), 'et besøg er flyttet væk': (db) => (src(db).plannedDate = '2027-02-10') };
  for (const [why, change] of Object.entries(bad)) { const db = mk({ '2027-02-01': [300], '2027-02-03': [60, 60] }); const [p] = S.shortDayProposals(db, opts({ minDay: 200 })); change(db); const s = JSON.stringify(db); assert.throws(() => S.collectShortDay(db, admin, p, opts({ minDay: 200 })), /ændret imens/, why); assert.equal(JSON.stringify(db), s, why); }
  const db = mk({ '2027-02-01': [300], '2027-02-03': [60, 60] }); const [p] = S.shortDayProposals(db, opts({ minDay: 200 })); assert.throws(() => S.collectShortDay(db, admin, p, opts({ back: 1 })), /ændret imens/, 'flyttegrænsen er sat ned'); assert.throws(() => S.collectShortDay(db, admin, p, opts({ fromIso: '2027-02-02' })), /ændret imens/, 'modtagerdagen er passeret');
  db.visits.push(extra('2027-02-03', { status: 'aflyst' })); S.collectShortDay(db, admin, p, opts()); assert.deepEqual(days(db), { '2027-02-01': 420 }, 'et aflyst besøg på dagen spærrer ikke');
});
