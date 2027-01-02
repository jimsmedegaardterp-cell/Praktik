// Ventetid mellem kundernes tidsrum tæller med i dagens længde (ChatGPT P1 på #155). Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as DP from '../js/dayplan.js';
import * as S from '../js/services.js';

const PT = { lat: 57.47, lng: 10.2 }, DAY = '2027-03-09', admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const M = { start: PT, factor: 1, stopMin: 0, dayStart: 450 };
/** spec: [minutter, tidligst, senest, dato, km væk] */
function mk(spec) {
  const db = S.emptyDb(); db.routes = [{ id: 'R', name: 'R', intervalWeeks: 4, anchorDate: DAY, order: [] }];
  spec.forEach(([min, from, to, d = DAY, km = 0], i) => { const wish = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
    db.customers.push({ id: 'c' + i, name: 'K' + i, ...(from || to ? { wish } : {}) }); db.addresses.push({ id: 'a' + i, customerId: 'c' + i, street: 'Vej ' + i, lat: PT.lat + km / 111.19, lng: PT.lng });
    db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: 'a' + i, routeId: 'R', service: 'V', price: 200, intervalWeeks: 4, durationMin: min, anchorDate: d, seasonMonths: [], active: true }); });
  S.planAhead(db, '2027-03-31', '2027-03-01'); return db;
}
const day = (db, m = M) => S.dayTotals(db, DAY, DAY, m)[DAY];

test('ChatGPTs dag: 60 min arbejde og 540 min ventetid er 10 timer, 1 time over grænsen', () => {
  const db = mk([[30, '08:00', '08:15'], [30, '17:00', '17:15']]); const x = day(db); assert.deepEqual([x.work, x.drive, x.total, x.wait, x.span, x.late], [60, 0, 60, 540, 600, 0]);
  assert.deepEqual(S.overCapDays(db, [DAY], 540, M), [{ d: DAY, total: 600, over: 60, wait: 540 }]);
});
test('grænsen er præcis: 540 min er i orden, 541 er ikke; et andet starttidspunkt flytter den', () => {
  const at = (to) => mk([[30, '08:00', '08:15'], [30, to]]); assert.equal(day(at('16:00')).span, 540); assert.deepEqual(S.overCapDays(at('16:00'), [DAY], 540, M), []);
  assert.deepEqual(S.overCapDays(at('16:01'), [DAY], 540, M).map((x) => [x.total, x.over]), [[541, 1]]); assert.deepEqual(S.overCapDays(at('16:01'), [DAY], 540, { ...M, dayStart: 451 }), []); assert.equal(day(at('16:00'), { ...M, dayStart: 420 }).span, 570);
});
test('uden tidsrum er målet uændret, også når starttidspunktet er kendt', () => {
  const db = mk([[30, '', '', DAY, 3], [45, '', '', DAY, 8], [20, '', '', DAY, 1]]); assert.deepEqual(S.dayTotals(db, DAY, '2027-04-30', M), S.dayTotals(db, DAY, '2027-04-30', { ...M, dayStart: null })); assert.ok(!('span' in day(db)));
  const w = mk([[30, '08:00', '08:15'], [30, '17:00']]); assert.ok('span' in day(w)); assert.ok(!('span' in day(w, { ...M, dayStart: null })), 'uden starttidspunkt regnes der ikke ventetid');
});
test('kalenderens egen længde (fx med Googles køretider) går forud for skønnet', () => {
  const db = mk([[30, '08:00', '08:15'], [30, '17:00']]); assert.deepEqual(S.overCapDays(db, [DAY], 540, { ...M, lenOf: () => ({ total: 541, wait: 400 }) }), [{ d: DAY, total: 541, over: 1, wait: 400 }]); assert.deepEqual(S.overCapDays(db, [DAY], 540, { ...M, lenOf: () => ({ total: 540, wait: 400 }) }), []);
  assert.equal(S.overCapDays(db, [DAY], 540, { ...M, lenOf: () => null })[0].total, 600);
});
test('begge slags køretider: længden er altid arbejde + kørsel + ventetid', () => {
  const m = new Map([['a', { a: {}, key: 'a', min: 30, win: { from: 600, to: null } }], ['b', { a: {}, key: 'b', min: 20, win: null }]]); const f = (id) => m.get(id);
  for (const legs of [[10, 15, 20], [40, 5, 60], [200, 1, 1]]) { const r = DP.arrivals(['a', 'b'], f, legs, { at: 450, stopMin: 5 }); assert.equal(r.end - 450, 60 + legs.reduce((s, x) => s + x, 0) + r.wait); assert.equal(r.wait, Math.max(0, 150 - legs[0])); }
});
test('optimering: en flytning, der giver en for lang dag eller et tidsrum, der ikke nås, blokeres ikke, men nævnes – og kun når forslaget har skabt den', () => {
  const chk = (db, moves) => S.optApplyCheck(db, admin, { moves, routeAnchors: {} }, { startIso: '2027-03-01', untilIso: '2027-03-31', todayIso: '2027-03-01', level: null, measure: M, capMin: 540 });
  const move = (db, i, to) => { const g = db.agreements[i]; return { agreementIds: [g.id], customerId: g.customerId, addressId: g.addressId, fromRoute: 'R', toRoute: 'R', fromDate: g.anchorDate, toDate: to, fromDates: [g.anchorDate], toDates: [to], shift: D.diffDays(g.anchorDate, to), anchors: { [g.id]: to } }; };
  const db = mk([[30, '08:00', '08:15'], [30, '17:00', '17:15', '2027-03-10']]); const before = JSON.stringify(db); const c = chk(db, [move(db, 1, DAY)]);
  assert.deepEqual(c.violations, []); assert.ok(c.windows.some((x) => x.d === DAY && x.total === 600 && x.wait === 540 && x.over === 60 && x.late === 0), JSON.stringify(c.windows)); assert.equal(JSON.stringify(db), before, 'kontrollen ændrer intet');
  assert.ok(!chk(db, []).windows.length, 'ingen flytning: intet nyt'); const was = mk([[30, '08:00', '08:15'], [30, '17:00', '17:15']]); assert.deepEqual(chk(was, []).windows, [], 'var der i forvejen');
  const two = mk([[120, '08:00', '08:10'], [120, '08:00', '08:10', '2027-03-10']]); const l = chk(two, [move(two, 1, DAY)]).windows.find((x) => x.d === DAY); assert.deepEqual([l.over, l.late], [0, 110]); const old = mk([[120, '08:00', '08:10'], [120, '08:00', '08:10']]); assert.ok(day(old).late > 0); assert.deepEqual(chk(old, []).windows, [], 'forsinkelsen var der i forvejen');
  const long = mk([[600, '07:00', '', '2027-03-10']]); assert.deepEqual(chk(long, [move(long, 0, DAY)]).windows, [], 'for lang i sig selv: ikke tidsrummets skyld');
});
test('"saml dage" lægger ikke en kort dag ind, hvor ventetiden gør dagen for lang', () => {
  const opts = { fromIso: '2027-03-01', toIso: '2027-03-31', minDay: 360, capMin: 540, back: 4 }; const mkd = (to) => mk([[300, '', '09:00'], [30, to, '', '2027-03-10']]);
  const bad = mkd('17:00'), ok = mkd('15:00'); assert.deepEqual(S.shortDayProposals(bad, { ...opts, measure: M }).filter((p) => p.date === '2027-03-10'), []);
  const [p] = S.shortDayProposals(ok, { ...opts, measure: M }); assert.deepEqual([p.date, p.parts[0].to, p.parts[0].before, p.parts[0].after], ['2027-03-10', DAY, 300, 480]);
  const [q] = S.shortDayProposals(bad, { ...opts, measure: { ...M, dayStart: null } }); assert.ok(q, 'forudsætning: uden ventetid foreslås den'); assert.throws(() => S.collectShortDay(bad, admin, q, { ...opts, measure: M }), /ændret/); S.collectShortDay(ok, admin, p, { ...opts, measure: M }); assert.equal(day(ok).span, 480);
});
