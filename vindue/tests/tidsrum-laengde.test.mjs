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
const chk = (db, moves, o = {}) => S.optApplyCheck(db, admin, { moves, routeAnchors: {} }, { startIso: '2027-03-01', untilIso: '2027-03-31', todayIso: '2027-03-01', level: null, measure: M, capMin: 540, ...o });
const move = (db, i, to) => { const g = db.agreements[i]; return { agreementIds: [g.id], customerId: g.customerId, addressId: g.addressId, fromRoute: 'R', toRoute: 'R', fromDate: g.anchorDate, toDate: to, fromDates: [g.anchorDate], toDates: [to], shift: D.diffDays(g.anchorDate, to), anchors: { [g.id]: to } }; };
const W = '2027-03-10', on = (c, d = DAY) => c.violations.find((x) => x.d === d);
test('Gennemfør: to dage på præcis 540 min, der samles til 570, afvises; bruddet siger hvorfor, og uden flytningen er der intet brud', () => {
  const db = mk([[30, '16:00'], [30, '16:00', '', W]]); const before = JSON.stringify(db); assert.deepEqual([DAY, W].map((d) => S.dayTotals(db, d, d, M)[d].span), [540, 540]);
  const v = on(chk(db, [move(db, 1, DAY)])); assert.deepEqual([v.total, v.base, v.wait, v.window, [...v.agreementIds].sort()], [570, 540, 510, true, ['g0', 'g1']]); assert.equal(JSON.stringify(db), before, 'kontrollen ændrer intet'); assert.deepEqual(chk(db, []).violations, []);
  const at = (to) => { const x = mk([[30, to], [30, to, '', W]]); return chk(x, [move(x, 1, DAY)]).violations; }; assert.deepEqual(at('15:30'), [], '540'); assert.equal(at('15:31')[0].total, 541);
  const lvl = { capMin: 540, start: PT, factor: 1, stopMin: 0, fromIso: null }; assert.equal(on(chk(db, [move(db, 1, DAY)], { level: lvl })).total, 570, 'også efter udjævning');
});
test('Gennemfør: en dag, der i forvejen er for lang på grund af ventetid, blokerer kun, hvis forslaget gør den længere; for meget arbejde er stadig et almindeligt brud', () => {
  const db = mk([[30, '17:00'], [60, '', '', W], [30, '17:00', '', W]]); const c = chk(db, [move(db, 1, DAY)]); assert.equal(on(c), undefined, 'arbejdet fylder ventetiden ud'); assert.ok(c.diag.some((x) => x.d === DAY && x.total === 600)); assert.equal(on(chk(db, [move(db, 2, DAY)])).base, 600);
  const full = mk([[400, '07:30'], [200, '', '', W]]), v = on(chk(full, [move(full, 1, DAY)])); assert.deepEqual([v.total, v.window], [600, undefined]);
});
test('Gennemfør: forsinkelser sammenlignes kunde for kunde, så en ny ikke skjules af en større gammel', () => {
  const db = mk([[30, '', '07:00'], [30, '', '07:40', W]]); const c = chk(db, [move(db, 1, DAY)]); assert.deepEqual(c.violations, []); assert.deepEqual(c.windows.find((x) => x.d === DAY).lates, [{ customerId: 'c1', late: 20 }]); assert.deepEqual(chk(db, []).windows, [], 'var der i forvejen');
  const same = mk([[30, '', '07:00'], [30, '', '', W]]); assert.deepEqual(chk(same, [move(same, 0, '2027-03-11')]).windows, [], 'lige så sent på en anden dag er ikke værre');
});
test('"saml dage" lægger ikke en kort dag ind, hvor ventetiden gør dagen for lang', () => {
  const opts = { fromIso: '2027-03-01', toIso: '2027-03-31', minDay: 360, capMin: 540, back: 4 }; const mkd = (to) => mk([[300, '', '09:00'], [30, to, '', '2027-03-10']]);
  const bad = mkd('17:00'), ok = mkd('15:00'); assert.deepEqual(S.shortDayProposals(bad, { ...opts, measure: M }).filter((p) => p.date === '2027-03-10'), []);
  const [p] = S.shortDayProposals(ok, { ...opts, measure: M }); assert.deepEqual([p.date, p.parts[0].to, p.parts[0].before, p.parts[0].after], ['2027-03-10', DAY, 300, 480]);
  const [q] = S.shortDayProposals(bad, { ...opts, measure: { ...M, dayStart: null } }); assert.ok(q, 'forudsætning: uden ventetid foreslås den'); assert.throws(() => S.collectShortDay(bad, admin, q, { ...opts, measure: M }), /ændret/); S.collectShortDay(ok, admin, p, { ...opts, measure: M }); assert.equal(day(ok).span, 480);
});
test('Gennemfør: ventetid er ikke en undtagelse, heller ikke når dagen kun har ét besøg', () => {
  const one = mk([[60, '17:00', '', W]]); const v = on(chk(one, [move(one, 0, DAY)])); assert.deepEqual([v.total, v.window, v.wait], [630, true, 570]); assert.deepEqual(chk(one, []).violations, [], 'uden flytningen er der intet nyt brud');
  const long = mk([[600, '12:00', '', W]]); const c = chk(long, [move(long, 0, DAY)]); assert.deepEqual([on(c).total, c.solo], [870, []]);
});
test('Gennemfør: en opgave, der alene er for lang, meldes særskilt med kunde og længde, også når den har et tidsrum uden ventetid; 540 er i orden', () => {
  const at = (min, from = '', km = 0) => { const db = mk([[min, from, '', W, km]]); return chk(db, [move(db, 0, DAY)]); };
  assert.deepEqual(at(541).solo.find((x) => x.d === DAY), { d: DAY, total: 541, work: 541, customerId: 'c0' }); assert.deepEqual([at(540).solo, at(540).diag, at(541).violations], [[], [], []]); assert.ok(at(600, '07:30').solo.some((x) => x.d === DAY)); assert.deepEqual(at(600, '07:30').violations, []);
  const far = at(530, '', 10).solo.find((x) => x.d === DAY); assert.ok(far.work === 530 && far.total > 540, 'kørslen kan være det, der gør den for lang');
  const stay = mk([[600]]), s = chk(stay, []); assert.deepEqual(s.solo, [], 'den lå der i forvejen: kun diagnose'); assert.ok(s.diag.some((x) => x.d === DAY));
});
test('Gennemfør: en for lang opgave meldes, når den er ny på dagen, uanset hvor mange minutter der lå der før', () => {
  const swap = mk([[600], [600, '', '', W]]), c = chk(swap, [move(swap, 0, W), move(swap, 1, DAY)]); assert.deepEqual([c.violations, c.diag], [[], []]); assert.deepEqual([DAY, W].map((d) => c.solo.find((x) => x.d === d)?.customerId), ['c1', 'c0'], 'to opgaver bytter dag');
  const multi = mk([[400], [300], [600, '', '', W]]), r = chk(multi, [move(multi, 0, '2027-03-11'), move(multi, 1, '2027-03-12'), move(multi, 2, DAY)]); assert.equal(r.solo.find((x) => x.d === DAY)?.customerId, 'c2', 'dagen gik fra 700 til 600 min, men opgaven er ny');
  const left = mk([[600], [60]]), l = chk(left, [move(left, 1, W)]); assert.deepEqual(l.solo, [], 'opgaven blev, og det andet arbejde flyttede væk'); assert.ok(l.diag.some((x) => x.d === DAY && x.total === 600));
});
