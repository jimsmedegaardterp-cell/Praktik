// Kundens ugedage (kundekortet): overholdes, når besøg dannes, flyttes, udjævnes, samles og optimeres. Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as O from '../js/optimizer.js';
import { gen } from '../bench/gen.mjs';

const admin = { id: 'u', role: 'admin' }; const PT = { lat: 57.47, lng: 10.2 }; const clone = (x) => structuredClone(x);
const MON = '2027-02-01', T = '2027-01-27', END = '2027-06-30'; const wd = (d) => D.weekday(d);
/** spec: [{ d: startdato, days, weeks, min }] – én kunde pr. linje, alle ved startadressen. */
function mk(spec, { shift = T, closed = [], until = END } = {}) {
  D.setHolidayShift(shift); const db = S.emptyDb(); db.closedDays = closed; db.routes.push({ id: 'r', name: 'R', intervalWeeks: 4, anchorDate: MON, order: [] });
  spec.forEach(({ d = MON, days, weeks = 4, min = 30 }, i) => { db.customers.push({ id: 'c' + i, name: 'K' + i, ...(days ? { wish: { days } } : {}) }); db.addresses.push({ id: 'a' + i, customerId: 'c' + i, street: 'Vej ' + i, ...PT });
    db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: 'a' + i, routeId: 'r', service: 'Vinduer', price: 100, intervalWeeks: weeks, durationMin: min, anchorDate: d, seasonMonths: [], active: true }); });
  S.planAhead(db, until, MON); return db;
}
const of = (db, i) => db.visits.filter((v) => v.customerId === 'c' + i).sort((a, b) => (a.plannedDate < b.plannedDate ? -1 : 1)); const dates = (db, i) => of(db, i).map((v) => v.plannedDate);
const level = (o = {}) => ({ capMin: 540, start: PT, ...o });

test('kundens dage: ingen, alle fem og ugyldige valg betyder alle hverdage', () => {
  assert.deepEqual([undefined, [], [0, 1, 2, 3, 4], [7, 'x'], [3, 1, 1]].map((days) => D.wishDays({ wish: { days } })), [null, null, null, null, [1, 3]]); assert.equal(D.wishDays(null), null);
});
test('nærmeste tilladte ugedag: før eller efter, den senere når de er lige nær, aldrig en lukket dag og aldrig før grænsen', () => {
  const n = (d, days, closed = [], min) => D.nearestDay(d, days, closed, min); assert.equal(n('2027-02-02', [0]), '2027-02-01'); assert.equal(n('2027-02-05', [0]), '2027-02-08'); assert.equal(n('2027-02-02', [0, 2]), '2027-02-03');
  assert.equal(n('2027-02-02', [0], ['2027-02-01']), '2027-02-08'); assert.equal(n('2027-02-02', [0], [], '2027-02-02'), '2027-02-08');
});
test('en helligdag rykker ruterne: kunden bliver på sine dage, de andre følger ruten, og rytmen er uændret', () => {
  const db = mk([{ days: [0] }, {}, { d: '2027-02-02', days: [1, 2] }], { closed: ['2027-02-10'] }); assert.ok(dates(db, 0).every((d) => wd(d) === 0), dates(db, 0).join()); assert.ok(dates(db, 1).some((d) => wd(d) !== 0), 'kontrast: uden ønske rykker kunden'); assert.ok(dates(db, 2).every((d) => [1, 2].includes(wd(d))));
  assert.deepEqual(of(db, 0).map((v) => v.rhythmDate), of(db, 1).map((v) => v.rhythmDate)); assert.equal(dates(db, 0).length, dates(db, 1).length);
  db.closedDays = ['2027-02-10', '2027-03-02']; S.replanHolidays(db, T); assert.ok(dates(db, 0).every((d) => wd(d) === 0)); const snap = JSON.stringify(db); assert.equal(S.replanHolidays(db, T), 0); assert.equal(JSON.stringify(db), snap, 'gentagelig');
});
test('ugekunde, hvis eneste dag er lukket: to gange lander ikke på samme dag, og ingen gang forsvinder', () => {
  const db = mk([{ days: [0], weeks: 1 }, { weeks: 1 }], { closed: [] }); const ds = dates(db, 0); assert.equal(new Set(ds).size, ds.length); assert.equal(ds.length, dates(db, 1).length); const off = ds.filter((d) => wd(d) !== 0); assert.ok(off.length >= 1 && off.length <= 3, off.join()); // 2. påskedag og 2. pinsedag
  assert.deepEqual(S.wishBreaks(db, { from: MON }).map((v) => v.plannedDate), off);
});
test('ugedage gemt på en eksisterende kunde: kommende besøg flyttes, men ikke i dag, næste arbejdsdag eller det, Jim selv har flyttet', () => {
  const db = mk([{ d: '2027-02-03' }, { d: '2027-02-03' }, { d: '2027-02-03' }]); S.moveVisit(db, admin, of(db, 1)[0].id, '2027-02-04', 'keep'); for (const c of db.customers.slice(0, 2)) c.wish = { days: [0] };
  const a = clone(db); S.replanHolidays(a, '2027-02-02'); assert.equal(dates(a, 0)[0], '2027-02-03', 'næste arbejdsdag ligger fast'); assert.ok(dates(a, 0).slice(1).every((d) => wd(d) === 0));
  S.replanHolidays(db, '2027-01-29'); assert.equal(dates(db, 0)[0], '2027-02-08', 'mandag 1/2 er næste arbejdsdag, så det bliver ugen efter'); assert.equal(dates(db, 1)[0], '2027-02-04'); assert.deepEqual(S.wishBreaks(db, { customerId: 'c1' }).map((v) => v.plannedDate), ['2027-02-04']); assert.ok(dates(db, 2).some((d) => wd(d) !== 0));
  delete db.customers[0].wish; S.replanHolidays(db, '2027-01-29'); assert.deepEqual(dates(db, 0), dates(db, 2), 'ønsket fjernet: som før');
});
test('flytning: kun denne gang er tilladt med advarsel, permanent til en forkert dag afvises, og permanent til en rigtig dag holder', () => {
  const db = mk([{ days: [0, 3] }]); const id = of(db, 0)[1].id; const snap = JSON.stringify(db); assert.throws(() => S.moveVisit(db, admin, id, '2027-03-02', 'shift'), /ugedag/); assert.throws(() => S.moveVisitToRoute(db, admin, id, 'r', '2027-03-02', true), /ugedag/); assert.equal(JSON.stringify(db), snap);
  const k = clone(db); S.moveVisit(k, admin, id, '2027-03-02', 'keep'); S.replanHolidays(k, T, level()); assert.equal(S.wishBreaks(k, { dates: ['2027-03-02'] }).length, 1);
  S.moveVisit(db, admin, id, '2027-03-04', 'shift'); S.replanHolidays(db, T, level()); assert.equal(dates(db, 0)[1], '2027-03-04'); assert.ok(dates(db, 0).every((d) => [0, 3].includes(wd(d))));
});
test('udjævning: en fuld dag rykker dem, der kan; kunder med faste dage venter højst til en af deres dage', () => {
  const full = [{ days: [0], min: 200 }, { min: 200 }, { min: 200 }, { min: 200, days: [0, 2] }]; const db = mk(full); S.replanHolidays(db, T, level()); const ds = [0, 1, 2, 3].map((i) => dates(db, i)[0]);
  assert.equal(ds[0], MON); assert.ok([MON, '2027-02-03'].includes(ds[3]), ds[3]); assert.ok(ds.some((d) => d > MON)); for (const d of new Set(ds)) assert.ok(S.dayTotals(db, d, d, { start: PT })[d].total <= 555, d);
  const snap = JSON.stringify(db); assert.equal(S.replanHolidays(db, T, level()), 0); assert.equal(JSON.stringify(db), snap);
  const only = (weeks) => { const x = mk([{ days: [0], min: 300, weeks }, { days: [0], min: 300, weeks }, { min: 100 }]); S.replanHolidays(x, T, level()); return x; }; const four = only(4); assert.deepEqual([dates(four, 0)[0], dates(four, 1)[0]].sort(), [MON, '2027-02-08'], 'højst 5 arbejdsdage, som for alle andre');
  const week = only(1); assert.deepEqual([dates(week, 0)[0], dates(week, 1)[0]], [MON, MON], 'ugekunder skubbes ikke oven i næste gang: dagen bliver for lang'); assert.equal(dates(week, 2)[0], '2027-02-02', 'den, der kan vente, viger'); for (const i of [0, 1]) assert.equal(new Set(dates(week, i)).size, dates(week, i).length);
});
test('permanent flytning: også de senere gange efter en helligdag ligger på kundens dage med det samme', () => {
  const db = mk([{ days: [0, 3] }], { closed: ['2027-03-10'] }); S.moveVisit(db, admin, of(db, 0)[1].id, '2027-03-04', 'shift'); assert.equal(dates(db, 0)[1], '2027-03-04'); assert.ok(dates(db, 0).every((d) => [0, 3].includes(wd(d))), dates(db, 0).join());
});
test('en kunde, der kun kan den dag, kommer med, selv om den står sidst på en overfyldt rute', () => {
  const db = mk([{ min: 300 }, { min: 300 }, { min: 100, days: [0], weeks: 1 }]); S.replanHolidays(db, T, level()); assert.equal(dates(db, 2)[0], MON); assert.ok(dates(db, 1)[0] > MON);
});
test('motoren: kunder flyttes kun til deres egne dage, og faste kunder tæller på den dag, de faktisk køres', () => {
  for (const mode of ['free', 'customers']) { const db = mk([{ days: [0, 2] }, {}, { d: '2027-02-03', days: [0] }]); db.routes.push({ id: 'x', name: 'X', intervalWeeks: 4, anchorDate: '2027-02-03', order: [] }); db.agreements[2].routeId = 'x'; for (const v of of(db, 2)) v.routeId = 'x';
    const P = O.buildProblem(db, { ...(mode === 'free' ? O.FREE : {}), mode, start: MON, startPoint: PT, excludeRouteIds: ['x'] }); const it = (i) => P.items.find((x) => x.customerId === 'c' + i); const on = (i) => new Set(it(i).cands.flatMap((c) => [...c.anchors.values()].map(wd)));
    assert.deepEqual([...on(0)].sort(), [0, 2], mode); assert.ok(on(1).size > 2, 'kontrast'); assert.ok(P.fixed.length && P.fixed.every((f) => wd(D.plannedFor(f.date)) === 0), 'udelukket rute'); }
});
test('saml dage: et besøg samles kun på en dag, kunden kan – også når kalenderen er ændret, siden forslaget blev lavet', () => {
  const o = { fromIso: MON, toIso: '2027-02-26', minDay: 360, capMin: 540, back: 4, measure: { start: PT } }; const spec = (days) => [{ min: 300 }, { d: '2027-02-02', min: 400 }, { d: '2027-02-03', min: 60, days }]; const to = (days) => S.shortDayProposals(mk(spec(days)), o).filter((p) => p.date === '2027-02-03').map((p) => p.parts.map((q) => q.to));
  assert.equal(to(undefined).length, 1); assert.deepEqual(to([1, 2]), [['2027-02-02']]); assert.deepEqual(to([0, 2]), [['2027-02-01']]); assert.deepEqual(to([2]), []);
  const db = mk(spec()); const p = S.shortDayProposals(db, o).find((x) => x.date === '2027-02-03'); db.customers[2].wish = { days: [2] }; assert.throws(() => S.collectShortDay(db, admin, p, o), /ændret/);
});
test('ruteopbygning fra kalenderen: kunden kommer på ruten for den dag, den faktisk køres', () => {
  const db = mk([{ d: '2027-02-03', days: [0] }, { d: MON }, { d: '2027-02-03' }]); const g = S.planRoutesFromCalendar(db, { fromIso: MON }).groups.map((x) => x.agreementIds.sort()); assert.deepEqual(g.sort(), [['g0', 'g1'], ['g2']]);
});
test('ny import: ønsket kobles på kunden igen', () => {
  const db = mk([{ days: [0, 2] }]); db.customers[0].customerNo = '12'; S.clearCustomerData(db, admin); db.customers.push({ id: 'ny', name: 'K0', customerNo: '12' }); S.relinkCarriedNotes(db); assert.deepEqual(D.wishDays(db.customers[0]), [0, 2]);
});
test('rutefri optimering på et større datasæt med lukkedage: motoren regner på kalenderens dage, og efter Gennemfør og udjævning ligger alle på en af deres dage', () => {
  const START = '2027-01-06'; D.setHolidayShift('2027-01-04'); const db = gen({ mode: 'random', scale: 0.25, durMul: 0.8, season: 0 }); db.closedDays = ['2027-02-15', '2027-02-16', '2027-02-17']; db.customers ||= [];
  const ids = [...new Set(db.agreements.map((a) => a.customerId))]; const have = new Set(db.customers.map((c) => c.id)); for (const id of ids) if (!have.has(id)) db.customers.push({ id, name: id }); const sets = [[0], [1, 2], [4], [0, 1, 2, 3]]; db.customers.forEach((c, i) => { if (i % 3 === 0) c.wish = { days: sets[(i / 3) % 4] }; });
  const opts = { mode: 'free', start: START, startPoint: PT, ignoreRouteIds: ['RT'], maxDay: 480, factor: 1, timeMs: 400, saMs: 900 }; S.replanHolidays(db, '2027-01-04'); const P = O.problemFor(db, opts);
  // motorens nuværende dage = kalenderens (bortset fra det, der ligger fast i de første dage)
  const cal = new Map(); for (const v of db.visits) { const k = v.addressId; cal.set(k, [...(cal.get(k) || []), v.plannedDate]); } let n = 0; for (const it of P.items.filter((x) => db.customers.find((c) => c.id === x.customerId)?.wish)) for (const o of it.cur) { const d = D.plannedFor(o.date, db.closedDays); if (d < '2027-01-11' || d > '2027-04-15') continue; n++; assert.ok(cal.get(it.addressId).includes(d), it.key + ' ' + d); } assert.ok(n > 20, String(n));
  const r = O.optimizeAll(db, opts); assert.ok(r.moves.some((m) => db.customers.find((c) => c.id === m.customerId)?.wish), 'kunder med ønsker kan også flyttes'); S.applyRouteMoves(db, admin, r.moves, START, '2027-08-01'); S.replanHolidays(db, '2027-01-04', level({ capMin: 480 })); assert.deepEqual(S.wishBreaks(db, { from: START }).filter((v) => !v.manual && !D.handMoved(v) && !D.isClosedDay(v.plannedDate)).map((v) => [v.id, v.plannedDate]), []);
  const snap = JSON.stringify(db.visits); S.replanHolidays(db, '2027-01-04', level({ capMin: 480 })); assert.equal(JSON.stringify(db.visits), snap, 'stabil');
});
/* fund fra ChatGPT på #154 (8307669296): en grænse må ikke lægge to gange samme dag */
test('ugekunde, hvis dag allerede er forbi: første gang køres på sin almindelige dag, aldrig oven i den næste – ved nyt ønske, ny aftale, udjævning og optimering', () => {
  const uniq = (ds, n, why) => { assert.equal(ds.length, n, why + ' antal'); assert.equal(new Set(ds).size, n, why + ' ' + ds.slice(0, 4).join()); };
  for (const today of ['2027-01-28', '2027-01-29', '2027-02-01', '2027-02-02', '2027-02-03', '2027-02-04']) for (const d of ['2027-02-01', '2027-02-02', '2027-02-03', '2027-02-04', '2027-02-05']) for (const days of [[0], [4], [1, 3]]) { const db = mk([{ d, weeks: 1 }, { d, weeks: 1, min: 500 }]); const n = dates(db, 0).length; for (const c of db.customers) c.wish = { days }; const why = [today, d, days].join(' ');
    const open = clone(db); S.replanHolidays(open, today); uniq(dates(open, 0), n, why); const lv = clone(db); S.replanHolidays(lv, today, level()); for (const i of [0, 1]) uniq(dates(lv, i), n, why + ' udjævnet'); const snap = JSON.stringify(lv); S.replanHolidays(lv, today, level()); assert.equal(JSON.stringify(lv), snap, why + ' stabil'); }
  const one = mk([{ d: '2027-02-03', weeks: 1 }]); one.customers[0].wish = { days: [0] }; S.replanHolidays(one, '2027-01-29'); assert.deepEqual(dates(one, 0).slice(0, 2), ['2027-02-03', '2027-02-08']); assert.deepEqual(S.wishBreaks(one).map((v) => v.plannedDate).slice(0, 1), ['2027-02-03'], 'vises på kundekortet');
  D.setHolidayShift(T); const a = { id: 'g0', customerId: 'c0', active: true, anchorDate: '2027-02-03', intervalWeeks: 1, price: 100 }, e = S.emptyDb(); e.customers.push({ id: 'c0', wish: { days: [0] } }); uniq(S.visitsOf(e, a, '2027-02-03', '2027-02-28').map((v) => v.plannedDate), 4, 'ny aftale');
  const m = mk([{ d: '2027-02-03', weeks: 1, days: [0] }]); const P = O.problemFor(m, { mode: 'free', start: '2027-02-02', startPoint: PT, maxDay: 540, factor: 1 }); for (const occ of [P.items[0].cur, ...P.items[0].cands.map((c) => c.occ)]) uniq(occ.map((x) => x.date), occ.length, 'motor'); assert.ok(P.items[0].cur.every((x) => x.min === 30), 'to gange er ikke slået sammen');
});
/* fund fra ChatGPT på #154 (8308746124): besøg i dag og næste arbejdsdag bliver, når ønsket ændres eller fjernes */
test('ønsket fjernes eller skiftes dagen før besøget: samme besøg, samme dato, også ved næste visninger og dage, med og uden udjævning', () => {
  for (const lv of [null, level()]) for (const days of [[], [1], [3, 4], [0, 2]]) { const why = JSON.stringify([!!lv, days]); const db = mk([{ d: '2027-02-02', days: [0] }, { d: '2027-02-09', min: 535 }, { d: '2027-02-08', min: 200 }]); S.replanHolidays(db, '2027-01-29', lv);
    const v = of(db, 0)[0]; v.plannedDate = '2027-02-08'; const later = dates(db, 0).slice(1); S.setWishDays(db, 'c0', days, '2027-02-05', lv); assert.equal(of(db, 0)[0].id, v.id); assert.equal(v.plannedDate, '2027-02-08', why);
    for (const today of ['2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09']) { const x = clone(db); S.replanHolidays(x, today, lv); const snap = JSON.stringify(x); S.replanHolidays(x, today, lv); assert.equal(JSON.stringify(x), snap, why + ' stabil'); assert.equal(x.visits.find((y) => y.id === v.id).plannedDate, '2027-02-08', why + today); S.replanHolidays(db, today, lv); }
    assert.equal(dates(db, 0).length, later.length + 1); assert.ok(dates(db, 0).slice(1).every((d) => !days.length || days.includes(wd(d))), 'de senere følger det nye ønske'); assert.equal(new Set(dates(db, 0)).size, later.length + 1);
    const P = O.problemFor(db, { mode: 'free', start: '2027-02-08', startPoint: PT, maxDay: 540, factor: 1 }); assert.ok(P.fixed.some((x) => x.visitId === v.id && x.date === '2027-02-08'), 'optimeringen regner det på dagen'); assert.ok(!P.items.some((x) => x.agreementIds.includes('g0'))); }
});
/* fund fra ChatGPT på #154 (8308909232) */
test('den dag, et besøg er fastholdt på, bliver lukket: samme besøg rykker til næste åbne dag, aldrig tilbage, og bliver dér ved næste visninger', () => {
  for (const lv of [null, level()]) for (const weeks of [1, 2, 4]) for (const closed of [['2027-02-08'], ['2027-02-08', '2027-02-09', '2027-02-10']]) for (const days of [[], [3]]) for (const d of ['2027-02-02', '2027-02-09']) { const why = JSON.stringify([!!lv, weeks, closed.length, days, d]); const db = mk([{ d, weeks, days: [0] }], { until: '2027-04-30' });
    if (d === '2027-02-02') { const gone = of(db, 0).filter((v) => v.rhythmDate > d && v.plannedDate <= '2027-02-08').map((v) => v.id); db.visits = db.visits.filter((v) => !gone.includes(v.id)); } const v = of(db, 0)[0]; v.plannedDate = '2027-02-08'; const n = db.visits.length; S.setWishDays(db, 'c0', days, '2027-02-05', lv); assert.equal(v.plannedDate, '2027-02-08', why);
    db.closedDays = closed; S.replanHolidays(db, '2027-02-05', lv); const want = days.length ? '2027-02-11' : closed.length > 1 ? '2027-02-11' : '2027-02-09'; for (const today of ['2027-02-05', '2027-02-06', '2027-02-08', '2027-02-09']) { S.replanHolidays(db, today, lv); assert.equal(db.visits.find((x) => x.id === v.id).plannedDate, want, why + today); }
    assert.equal(db.visits.length, n); assert.equal(new Set(dates(db, 0)).size, n, why + dates(db, 0).slice(0, 4)); assert.ok(dates(db, 0).every((x) => !D.isClosedDay(x, closed) && x >= '2027-02-05'), why); db.closedDays = []; S.replanHolidays(db, '2027-02-09', lv); assert.ok(dates(db, 0).every((x) => x >= '2027-02-09'), why + ' åbnet igen'); assert.equal(new Set(dates(db, 0)).size, n, why); }
});
test('mange skift af ugedage og lukkedage dag for dag: intet besøg i dag eller næste arbejdsdag flyttes, intet lander i fortiden, og aldrig to gange samme dag', () => {
  let s = 7; const r = (n) => (s = (s * 16807) % 2147483647) % n; for (const lv of [null, level()]) for (let k = 0; k < 20; k++) { const db = mk(Array.from({ length: 6 }, () => ({ d: D.addDays(MON, r(5)), weeks: [1, 2, 4][r(3)], min: 60 + r(300), ...(r(2) ? { days: [r(5)] } : {}) })), { until: '2027-04-30' }); S.replanHolidays(db, '2027-01-29', lv);
    for (let day = '2027-02-01'; day < '2027-02-27'; day = D.nextWorkday(D.addDays(day, 1))) { for (const v of db.visits) if (v.plannedDate < day) v.status = 'udfoert'; S.replanHolidays(db, day, lv); const from = S.levelFrom(day); const near = db.visits.filter((v) => v.status === 'planlagt' && v.plannedDate < from).map((v) => [v.id, v.plannedDate]);
      const days = [[], [r(5)], [r(5), r(5)]][r(3)]; S.setWishDays(db, 'c' + r(6), [...new Set(days)], day, lv); S.replanHolidays(db, day, lv); for (const [id, d] of near) assert.equal(db.visits.find((v) => v.id === id).plannedDate, d, `${k} ${day}`);
      assert.ok(db.visits.every((v) => v.status !== 'planlagt' || v.plannedDate >= day), `fortid ${k} ${day}`); const ks = db.visits.map((v) => v.agreementId + v.plannedDate); const dup = ks.filter((x, i) => ks.indexOf(x) !== i); assert.deepEqual(dup, [], `${!!lv} ${k} ${day}`);
      if (k % 2 && !r(4)) { const x = D.addDays(day, r(6)); db.closedDays = r(5) ? [...new Set([...db.closedDays, x])] : []; S.replanHolidays(db, day, lv); S.replanHolidays(db, day, lv); const live = db.visits.filter((v) => v.status === 'planlagt'); assert.ok(live.every((v) => v.plannedDate >= day && !D.isClosedDay(v.plannedDate, db.closedDays)), `lukket ${k} ${day}`); const ls = live.map((v) => v.agreementId + v.plannedDate); assert.equal(new Set(ls).size, ls.length, `lukket, to gange ${!!lv} ${k} ${day}`); } } }
});
test('optimering fra den dag, et fastholdt besøg ligger på, mens rytmedagen kommer senere: besøget tæller på sin rigtige dag og slettes ikke', () => {
  const db = mk([{ d: '2027-02-09', days: [0] }]); const v = of(db, 0)[0]; S.replanHolidays(db, '2027-01-29'); S.replanHolidays(db, '2027-02-05'); assert.equal(v.plannedDate, '2027-02-08'); S.setWishDays(db, 'c0', [], '2027-02-05');
  const P = O.problemFor(db, { mode: 'free', start: '2027-02-08', startPoint: PT, maxDay: 540, factor: 1 }); assert.deepEqual(P.fixed.filter((x) => x.visitId === v.id).map((x) => x.date), ['2027-02-08']); assert.deepEqual(P.items, []);
});
test('en lukkedag fjernes igen, efter at dagen er gået: besøget, den rykkede, bliver på sin nye dag og ryger ikke i fortiden', () => {
  for (const lv of [null, level()]) { const db = mk([{ d: '2027-02-08' }], { closed: ['2027-02-08', '2027-02-09'] }); S.replanHolidays(db, '2027-02-05', lv); const v = of(db, 0)[0]; assert.equal(v.plannedDate, '2027-02-10'); db.closedDays = []; for (let i = 0; i < 2; i++) { S.replanHolidays(db, '2027-02-10', lv); assert.equal(v.plannedDate, '2027-02-10'); } }
});
test('uden transportbånd: et fastholdt besøg, hvis dag bliver lukket, lægges ikke oven i kundens næste gang', () => {
  const db = mk([{ d: '2027-02-02', weeks: 1, days: [0] }], { shift: null }); db.visits = db.visits.filter((v) => v.rhythmDate !== '2027-02-02'); const [v, next] = of(db, 0); v.rhythmDate = '2027-02-02'; v.plannedDate = '2027-02-08'; next.rhythmDate = '2027-02-09'; next.plannedDate = '2027-02-15'; S.setWishDays(db, 'c0', [], '2027-02-05'); assert.deepEqual([v.plannedDate, next.plannedDate], ['2027-02-08', '2027-02-09']);
  db.closedDays = ['2027-02-08']; S.replanHolidays(db, '2027-02-05'); assert.deepEqual([v.plannedDate, next.plannedDate], ['2027-02-10', '2027-02-09']);
});
