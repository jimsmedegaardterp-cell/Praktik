// Optimering, der starter før den dato, den forrige plan gjaldt fra, og udjævning, der ikke må ødelægge forslaget. Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as O from '../js/optimizer.js';

const PT = { lat: 57.47, lng: 10.2 }, admin = { id: 'u', role: 'admin' }, T = '2027-02-01', A = '2027-02-10', B = '2027-02-08', END = '2027-07-30'; const m = { start: PT, factor: 1, stopMin: 0 };
/** n kunder hver 4. uge fra mandag 8/2. En tidligere optimering fra onsdag 10/2 flytter deres rytme 8 dage: 8/2 er en rest, derefter 16/3. */
function mk(n = 3, min = 60) {
  D.setHolidayShift(T); const db = S.emptyDb();
  for (let i = 0; i < n; i++) { db.customers.push({ id: 'c' + i, name: 'K' + i }); db.addresses.push({ id: 'a' + i, customerId: 'c' + i, street: 'Vej ' + i, ...PT }); db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: 'a' + i, routeId: null, service: 'V', price: 1, intervalWeeks: 4, durationMin: min, anchorDate: B, seasonMonths: [], active: true }); }
  S.planAhead(db, END, B); S.applyRouteMoves(db, admin, db.agreements.map((a) => ({ agreementIds: [a.id], addressId: a.addressId, toRoute: null, anchors: { [a.id]: '2027-03-16' } })), A, END); return db;
}
const dates = (db, i = 0) => db.visits.filter((v) => v.agreementId === 'g' + i && v.status === 'planlagt').map((v) => v.plannedDate).sort(); const prob = (db, start) => O.problemFor(db, { mode: 'free', start, startPoint: PT, maxDay: 540, factor: 1 });
const check = (db, P, moves, start) => S.optApplyCheck(db, admin, O.finalMoves(P, moves), { startIso: start, untilIso: END, todayIso: T, level: null, measure: m, capMin: 540 });

test('start før den forrige plan: også en kunde, der ikke flyttes, følger rytmen fra sit næste besøg, og kalenderen er præcis den, motoren har regnet på', () => {
  const db = mk(); assert.deepEqual(dates(db).slice(0, 3), [B, '2027-03-16', '2027-04-16'], 'forudsætning: 5 uger til næste gang'); const P = prob(db, B); assert.ok(P.items.every((x) => x.realign)); const fm = O.finalMoves(P, []); assert.deepEqual(fm.moves.map((x) => [x.shift, x.realign]), [[0, true], [0, true], [0, true]]);
  const motor = Object.fromEntries(Object.entries(O.evaluate(P, []).perDate).map(([d, x]) => [D.plannedFor(d), x.work + x.drive])); const after = check(db, P, [], B).after; for (const [d, x] of Object.entries(after)) assert.equal(x.total, motor[d], d);
  S.applyRouteMoves(db, admin, fm.moves, B, END, fm.routeAnchors); assert.deepEqual(dates(db).slice(0, 3), [B, '2027-03-08', '2027-04-08']); assert.equal(new Set(dates(db)).size, dates(db).length); assert.ok(prob(db, B).items.every((x) => !x.realign), 'derefter er rytmen jævn');
});
test('vinduet regnes stadig fra kundens oprindelige dato, også når næste besøg er en rest', () => {
  const db = mk(1); const s = prob(db, B).items[0].cands.map((c) => c.shift); assert.equal(Math.max(...s), 10); assert.ok(Math.min(...s) >= -4); const late = prob(db, A).items[0].cands.map((c) => c.shift); assert.ok(Math.max(...late) <= 2, '8 dage er allerede brugt, når der startes efter resten');
});
test('start som sidst, og en kunde med jævn rytme: intet ud over de valgte flytninger', () => { const P = prob(mk(), A); assert.ok(P.items.every((x) => !x.realign)); assert.deepEqual(O.finalMoves(P, []).moves, []); });
test('udjævning: kan dagen nås i bedste rækkefølge, skubbes intet, selv om turen undervejs ser længere ud', () => {
  D.setHolidayShift(T); const db = S.emptyDb(), n = 16; let x = 8; const r = () => (x = (x * 16807) % 2147483647) / 2147483647; r(); db.routes.push({ id: 'r', name: 'R', intervalWeeks: 4, anchorDate: A, order: Array.from({ length: n }, (_, i) => 'a' + i) });
  for (let i = 0; i < n; i++) { db.customers.push({ id: 'c' + i }); db.addresses.push({ id: 'a' + i, customerId: 'c' + i, street: 'V' + i, lat: PT.lat + (r() - .5) * .4, lng: PT.lng + (r() - .5) * .6 }); db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: 'a' + i, routeId: 'r', service: 'V', price: 1, intervalWeeks: 4, durationMin: 0, anchorDate: A, seasonMonths: [], active: true }); }
  S.planAhead(db, '2027-02-20', A); const drive = S.dayTotals(db, A, A, m)[A].total; for (const v of db.visits) v.durationMin = Math.floor((540 - drive) / n); assert.ok(S.dayTotals(db, A, A, m)[A].total <= 540); assert.equal(S.replanHolidays(db, T, { capMin: 540, ...m }), 0); assert.ok(db.visits.every((v) => v.plannedDate === A));
});
test('udjævning: en dag, der får besøg skubbet over på sig, kommer ikke over 9 t', () => {
  D.setHolidayShift(T); const db = S.emptyDb(); let i = 0; const add = (d, min) => { const k = i++; db.customers.push({ id: 'c' + k }); db.addresses.push({ id: 'a' + k, customerId: 'c' + k, street: 'V' + k, ...PT }); db.agreements.push({ id: 'g' + k, customerId: 'c' + k, addressId: 'a' + k, routeId: null, service: 'V', price: 1, intervalWeeks: 8, durationMin: min, anchorDate: d, seasonMonths: [], active: true }); };
  for (const [d, x] of [[A, [300, 230, 60]], ['2027-02-11', [250, 240]]]) x.forEach((n) => add(d, n)); S.planAhead(db, '2027-03-05', A); S.replanHolidays(db, T, { capMin: 540, ...m }); const t = S.dayTotals(db, A, '2027-03-05', m); assert.ok(Object.values(t).every((x) => x.total <= 540), JSON.stringify(t)); assert.equal(Object.values(t).reduce((n, x) => n + x.n, 0), 5);
});
/* fund fra ChatGPT på #157 (8307838330): en gang, udjævningen har skubbet hen over startdatoen */
const LV = { capMin: 540, ...m };
for (const n of [1, 2, 4]) test(`start på den dag, et besøg er skubbet til (${n} kunder): ingen gang forsvinder eller fordobles, heller ikke for dem, der flyttes, og kalenderen er motorens`, () => {
  const db = mk(n, 300); if (n === 1) { const v = db.visits.find((x) => x.rhythmDate === B); v.lvl = 1; v.plannedDate = '2027-02-09'; } else S.replanHolidays(db, T, LV); const over = db.visits.filter((v) => v.rhythmDate === B && v.plannedDate > B); assert.ok(over.length, 'forudsætning'); const start = over.map((v) => v.plannedDate).sort()[0]; const P = prob(db, start);
  for (const pick of [() => null, (it) => it.cands[0], (it) => it.cands.at(-1)]) { const d = structuredClone(db); const moves = P.items.map((it) => [it, pick(it)]).filter(([, c]) => c).map(([it, c]) => ({ key: it.key, agreementIds: it.agreementIds, addressId: it.addressId, customerId: it.customerId, toRoute: null, shift: c.shift, anchors: Object.fromEntries(c.anchors) })); const fm = O.finalMoves(P, moves);
    const motor = Object.fromEntries(Object.entries(O.evaluate(P, moves).perDate).map(([x, y]) => [D.plannedFor(x), y.work + y.drive])); S.applyRouteMoves(d, admin, fm.moves, start, END, fm.routeAnchors); const flat = structuredClone(d); for (const v of flat.visits) if (v.lvl && v.rhythmDate >= start) v.plannedDate = D.plannedFor(v.rhythmDate); const plain = S.dayTotals(flat, start, '2027-07-01', m); // motoren regner uden senere udjævning
    for (const [x, y] of Object.entries(plain)) assert.equal(y.total, motor[x], x);
    for (const v of over) { const mine = dates(d, Number(v.agreementId.slice(1))).filter((x) => x >= start); assert.equal(mine.filter((x) => x === v.plannedDate).length, 1, 'den skubbede gang består præcis én gang'); assert.equal(new Set(mine).size, mine.length); for (let i = 1; i < mine.length; i++) assert.ok(D.diffDays(mine[i - 1], mine[i]) >= 20, mine.join()); }
    S.replanHolidays(d, T, LV); for (const v of over) assert.ok(d.visits.some((x) => x.id === v.id && x.status === 'planlagt'), 'også efter udjævning'); }
});
test('besøg skubbet hen over en lukket startuge: samme antal gange før og efter', () => {
  const db = mk(3, 200); db.closedDays = ['2027-02-08', '2027-02-09']; S.replanHolidays(db, T, LV); const start = '2027-02-10'; const first = (d) => d.visits.filter((v) => v.status === 'planlagt' && v.plannedDate >= start && v.plannedDate < '2027-03-01').length; const n = first(db); assert.equal(n, 3); const P = prob(db, start), fm = O.finalMoves(P, []); S.applyRouteMoves(db, admin, fm.moves, start, END, fm.routeAnchors); S.replanHolidays(db, T, LV); assert.equal(first(db), n);
});
/* fund fra ChatGPT på #157 (8307924921): den fastlåste gang og kundens næste gang må ikke lande samme dag */
/** Én kunde hver w. uge fra mandag 8/2; faste opgaver på 9 t fylder dagene, så gangen 8/2 skubbes `days` arbejdsdage. */
function pushed(w, days, closed = []) {
  D.setHolidayShift(T); const db = S.emptyDb(); db.closedDays = closed; db.customers.push({ id: 'c0' }); db.addresses.push({ id: 'a0', customerId: 'c0', ...PT });
  db.agreements.push({ id: 'g0', customerId: 'c0', addressId: 'a0', routeId: null, service: 'V', price: 1, intervalWeeks: w, durationMin: 60, anchorDate: B, seasonMonths: [], active: true }); S.planAhead(db, END, B);
  let d = D.plannedFor(B, closed); for (let i = 0; i < days; i++) { db.visits.push({ id: 'fixed' + i, manual: true, plannedDate: d, rhythmDate: d, addressId: 'a0', status: 'planlagt', durationMin: 540 }); d = D.nextWorkday(D.addDays(d, 1), closed); }
  S.replanHolidays(db, T, LV); const v = db.visits.find((x) => x.agreementId === 'g0' && x.rhythmDate === B); assert.equal(v.plannedDate, d, 'forudsætning: skubbet'); return { db, v, start: d };
}
const move = (it, c) => ({ key: it.key, agreementIds: it.agreementIds, addressId: it.addressId, customerId: it.customerId, toRoute: null, shift: c.shift, anchors: Object.fromEntries(c.anchors) });
for (const w of [1, 2, 4, 8]) for (const closed of [[], ['2027-02-10', '2027-02-11', '2027-02-17']]) test(`skubbet gang og næste gang aldrig samme dag: hver ${w}. uge${closed.length ? ', med lukkedage' : ''}`, () => {
  for (const days of [1, 2, 3, 4]) { const { db, v, start } = pushed(w, days, closed); const P = prob(db, start), it = P.items[0]; assert.ok(it.cands.length); const r0 = D.rhythmFor(start, closed), natural = D.diffDays(r0, it.d0.get('g0'));
    for (const c of [null, ...it.cands]) { const x = structuredClone(db); if (c) assert.ok(D.diffDays(r0, c.anchors.get('g0')) >= Math.min(w * 3.5, natural), `for tæt på: ${c.anchors.get('g0')}`);
      const fm = O.finalMoves(P, c ? [move(it, c)] : []); const occ = (c ? c.occ : it.cur).map((y) => D.plannedFor(y.date, closed)).sort(); S.applyRouteMoves(x, admin, fm.moves, start, END, fm.routeAnchors);
      for (const after of [false, true]) { if (after) S.replanHolidays(x, T, LV); const mine = dates(x).filter((y) => y >= start); assert.equal(new Set(mine).size, mine.length, mine.slice(0, 4).join()); assert.ok(x.visits.some((y) => y.id === v.id && y.status === 'planlagt')); if (!after) assert.deepEqual(mine.filter((y) => y < '2027-07-01'), [start, ...occ].filter((y) => y < '2027-07-01'), 'præcis den faste gang + motorens'); } } }
});
test('udjævning: en ugekunde skubbes ikke ind på sin egen næste gang', () => {
  const { db } = pushed(1, 4); for (const d of ['2027-02-12']) db.visits.push({ id: 'f' + d, manual: true, plannedDate: d, rhythmDate: d, addressId: 'a0', status: 'planlagt', durationMin: 540 });
  S.replanHolidays(db, T, LV); const x = dates(db); assert.deepEqual(x.slice(0, 2), ['2027-02-12', '2027-02-15']); assert.equal(new Set(x).size, x.length);
});
test('udjævning: også når ugekunden står bag andre i køen, kommer den med før sin egen næste gang', () => {
  const { db } = pushed(1, 4); db.customers.push({ id: 'c1' }); db.addresses.push({ id: 'a1', customerId: 'c1', lat: PT.lat + 0.01, lng: PT.lng });
  const a = { id: 'e1', customerId: 'c1', addressId: 'a1', routeId: null, service: 'V', price: 1, intervalWeeks: 8, durationMin: 500, anchorDate: B, seasonMonths: [], active: true }; db.agreements.push(a); db.visits.push(...D.generateVisits(a, B, '2027-02-20', [], [])); // e1 står før g0 i dagens rækkefølge
  db.visits.push({ id: 'f12', manual: true, plannedDate: '2027-02-12', rhythmDate: '2027-02-12', addressId: 'a0', status: 'planlagt', durationMin: 540 }); S.replanHolidays(db, T, LV); const x = dates(db); assert.equal(x[0], '2027-02-12'); assert.equal(new Set(x).size, x.length);
});
for (const w of [1, 2, 4, 8]) test(`kunde med ugedage og en gang skubbet hen over startdatoen: aldrig to gange samme dag, kun kundens dage, og kalenderen er motorens (hver ${w}. uge)`, () => {
  for (const wd of [[0, 1], [0, 2, 4], [0, 3]]) for (const closed of [[], ['2027-02-15', '2027-02-16']]) { D.setHolidayShift(T); const db = S.emptyDb(); db.closedDays = closed; db.customers.push({ id: 'c0', wish: { days: wd } }, { id: 'c1' }); db.addresses.push({ id: 'a0', customerId: 'c0', ...PT }, { id: 'a1', customerId: 'c1', ...PT });
    db.agreements.push({ id: 'g0', customerId: 'c0', addressId: 'a0', routeId: null, service: 'V', price: 1, intervalWeeks: w, durationMin: 60, anchorDate: B, seasonMonths: [], active: true }); S.planAhead(db, END, B); db.visits.push({ id: 'f', manual: true, plannedDate: B, rhythmDate: B, addressId: 'a1', status: 'planlagt', durationMin: 540 });
    S.replanHolidays(db, T, LV); const v = db.visits.find((x) => x.agreementId === 'g0' && x.rhythmDate === B), start = v.plannedDate; assert.ok(start > B && wd.includes(D.weekday(start)), 'forudsætning'); const P = prob(db, start), it = P.items[0];
    for (const c of [null, ...it.cands]) { const x = structuredClone(db), fm = O.finalMoves(P, c ? [move(it, c)] : []); const occ = (c ? c.occ : it.cur).map((y) => D.plannedFor(y.date, closed)).filter((y) => y < '2027-07-01').sort(); S.applyRouteMoves(x, admin, fm.moves, start, END, fm.routeAnchors);
      for (const after of [false, true]) { if (after) S.replanHolidays(x, T, LV); const mine = dates(x).filter((y) => y >= start && y < '2027-07-01'); assert.equal(new Set(mine).size, mine.length, mine.slice(0, 4).join()); assert.deepEqual(mine, [start, ...occ]); assert.ok(closed.length || mine.every((y) => wd.includes(D.weekday(y)))); } } }
});
