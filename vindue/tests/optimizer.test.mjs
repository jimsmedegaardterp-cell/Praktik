// Kør: node --test vindue/tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as O from '../js/optimizer.js';

const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const START = '2027-03-01'; // mandag
// To 4-ugers ruter: A mandag (overfyldt), B onsdag samme uge (halvtom). Tagrender tirsdag (fast).
function mkDb() {
  const db = S.emptyDb();
  db.routes = [
    { id: 'A', name: 'Nord', intervalWeeks: 4, anchorDate: '2027-03-01', order: [] },
    { id: 'B', name: 'Syd', intervalWeeks: 4, anchorDate: '2027-03-03', order: [] },
    { id: 'T', name: 'Tagrenderens', intervalWeeks: 4, anchorDate: '2027-03-02', order: [] },
    { id: 'C', name: 'Langt væk', intervalWeeks: 4, anchorDate: '2027-03-15', order: [] }, // uden for vinduet
  ];
  const add = (i, routeId, lat, lng, dur, interval = 4) => {
    const r = db.routes.find((x) => x.id === routeId);
    db.addresses.push({ id: 'ad' + i, customerId: 'c' + i, street: 'Vej ' + i, lat, lng });
    db.agreements.push({ id: 'ag' + i, customerId: 'c' + i, addressId: 'ad' + i, routeId, service: 'Vinduer', price: 200, intervalWeeks: interval, durationMin: dur, anchorDate: r.anchorDate, seasonMonths: [], active: true });
    r.order.push('ad' + i);
  };
  // A: 20 kunder á 30 min = 10 t arbejde. B: 4 kunder á 30 min. Alle tæt på hinanden.
  for (let i = 0; i < 20; i++) add(i, 'A', 57.47 + i * 0.001, 10.2, 30);
  for (let i = 20; i < 24; i++) add(i, 'B', 57.47 + i * 0.001, 10.2, 30);
  for (let i = 24; i < 28; i++) add(i, 'T', 57.47, 10.21, 60);
  add(28, 'A', 57.48, 10.2, 30, 8); // 8-ugers kunde på 4-ugers rute
  S.planAhead(db, '2027-12-31', '2027-01-01');
  return db;
}
const opts = { start: START, startPoint: { lat: 57.47, lng: 10.2 }, excludeRouteIds: ['T'], timeMs: 2000 };

test('optimering: byg problem – vindue, interval, udelukket rute', () => {
  const P = O.buildProblem(mkDb(), opts);
  assert.equal(P.items.length, 25, 'kun A og B er flytbare');
  const it = P.items.find((x) => x.key === 'ad0|A|2027-03-01');
  assert.ok(it.cands.every((c) => c.routeId !== 'T' && c.routeId !== 'C'), 'ikke til tagrender, ikke uden for vinduet');
  assert.ok(it.cands.some((c) => c.routeId === 'B' && c.shift === 2));
  assert.ok(it.cands.every((c) => c.shift >= -4 && c.shift <= 10));
  assert.equal(it.cur.length, 4, '4 besøg på 16 uger');
  assert.ok(P.fixed.some((f) => f.date === '2027-03-02'), 'tagrenderens tid tæller med');
  const eight = P.items.find((x) => x.key === 'ad28|A|2027-03-01'); assert.ok(eight.cands.length > 0 && eight.cur.length === 2);
});

test('optimering: flytter fra overfyldt til halvtom dag og respekterer vinduet', () => {
  const db = mkDb(); const P = O.buildProblem(db, opts);
  const r = O.runOptimizer(P);
  assert.ok(r.moves.length > 0);
  assert.ok(r.after.objective < r.before.objective);
  assert.ok(r.after.over < r.before.over, `overtid ${r.before.over} → ${r.after.over}`);
  const tot = (s, d) => (s.perDate[d] ? s.perDate[d].work + s.perDate[d].drive : 0);
  assert.ok(tot(r.after, '2027-03-01') <= 480 + 30 && tot(r.before, '2027-03-01') > 600);
  for (const m of r.moves) { assert.ok(['A', 'B'].includes(m.toRoute)); assert.ok(m.shift >= -4 && m.shift <= 10); }
  assert.ok(r.moves.some((m) => m.toRoute === 'A' && m.toDate !== '2027-03-01'), 'egen rute på en tom dag');
  // delmængde
  const half = O.evaluate(P, r.moves.slice(0, 1)); assert.ok(half.objective > r.after.objective && half.objective < r.before.objective);
  assert.ok(O.dayStops(P, r.moves, '2027-03-03').length > 4);
});

test('optimering: gennemfør flytter aftaler, besøg og rækkefølge – data før startdato røres ikke', () => {
  const db = mkDb(); const P = O.buildProblem(db, opts); const r = O.runOptimizer(P);
  const past = db.visits.filter((v) => v.plannedDate < START).map((v) => v.id).sort();
  const it = P.items.find((x) => x.key === 'ad0|A|2027-03-01'); const c = it.cands.find((k) => k.routeId === 'B' && k.shift === 2);
  const m = { key: it.key, agreementIds: it.agreementIds, addressId: it.addressId, toRoute: 'B', shift: 2, anchors: Object.fromEntries(c.anchors) }; assert.ok(r.moves.length); const res = S.applyRouteMoves(db, admin, [m], START, '2027-12-31');
  assert.equal(res.moved, 1);
  const a = db.agreements.find((x) => x.id === m.agreementIds[0]);
  assert.equal(a.routeId, 'B'); assert.equal(a.anchorDate, D.addDays('2027-03-01', m.shift));
  const fut = db.visits.filter((v) => v.agreementId === a.id && v.plannedDate >= START);
  assert.ok(fut.length && fut.every((v) => v.routeId === 'B' && D.routeRuns(db.routes[1], v.rhythmDate)));
  assert.equal(new Set(db.visits.map((v) => v.id)).size, db.visits.length, 'ingen dubletter');
  assert.deepEqual(db.visits.filter((v) => v.plannedDate < START).map((v) => v.id).sort(), past);
  assert.ok(db.routes[1].order.includes(m.addressId) && !db.routes[0].order.includes(m.addressId));
  // planAhead bagefter danner ikke dubletter
  S.planAhead(db, '2028-06-30'); assert.equal(new Set(db.visits.map((v) => v.id)).size, db.visits.length);
});

test('optimering: dagsstraf', () => {
  assert.equal(O.dayPenalty(0), 0); assert.equal(O.dayPenalty(450), 0);
  assert.ok(O.dayPenalty(540) > O.dayPenalty(360));
});

test('optimering: forklaring – årsager og mulige flytninger', () => {
  const db = mkDb(); db.addresses.find((a) => a.id === 'ad21').lat = null; const P = O.buildProblem(db, opts); const r = O.runOptimizer(P);
  const ex = O.explain(P, r.moves, 'c21'); assert.match(ex[0].why, /koordinater/);
  const ex2 = O.explain(P, r.moves, 'c0'); assert.ok(ex2[0].opts.length > 0); assert.ok(ex2[0].why.some((w) => w.routeId === 'C' && /kører ikke/.test(w.why)));
  assert.ok(ex2[0].opts.every((o, i, a) => !i || a[i - 1].delta <= o.delta), 'sorteret');
  assert.match(O.explain(P, r.moves, 'c25')[0].why, /flyttes ikke/);
});

test('optimering: rutens dage tages fra kalenderen, og aftaler med forskellig dato flyttes hver for sig', () => {
  const db = mkDb(); db.routes.find((r) => r.id === 'B').anchorDate = '2027-03-24'; // forkert dato på ruten – besøgene ligger stadig onsdag 3/3
  db.addresses.push({ id: 'adx', customerId: 'cx', street: 'X', lat: 57.471, lng: 10.2 });
  for (const [id, anchor] of [['agx1', '2027-03-01'], ['agx2', '2027-03-15']]) db.agreements.push({ id, customerId: 'cx', addressId: 'adx', routeId: 'A', service: 'V', price: 1, intervalWeeks: 4, durationMin: 20, anchorDate: anchor, seasonMonths: [], active: true });
  S.planAhead(db, '2027-12-31', '2027-01-01');
  const P = O.buildProblem(db, opts);
  assert.ok(P.items.find((x) => x.key === 'ad0|A|2027-03-01').cands.some((c) => c.routeId === 'B' && c.shift === 2), 'B onsdag 3/3 som i kalenderen');
  const xs = P.items.filter((x) => x.customerId === 'cx'); assert.equal(xs.length, 2);
  assert.ok(xs.find((x) => x.ref === '2027-03-01').cands.some((c) => c.routeId === 'B'));
});

test('optimering: rute udført af en anden tæller ikke med og kan ikke modtage kunder', () => {
  const P = O.buildProblem(mkDb(), { ...opts, excludeRouteIds: [], ignoreRouteIds: ['T'] });
  assert.ok(!P.fixed.some((f) => f.date === '2027-03-02'), 'tagrenderens tid tæller ikke');
  assert.ok(P.items.every((it) => it.cands.every((c) => c.routeId !== 'T')));
  assert.match(O.explain(P, [], 'c25')[0].why, /en anden/);
});

test('optimering: hel rute flyttes til en dag hvor den passer bedre (Horne ons → fre efter Hjørring)', () => {
  const db = S.emptyDb();
  db.routes = [
    { id: 'F', name: 'Frederikshavn', intervalWeeks: 4, anchorDate: '2027-03-03', order: [] },
    { id: 'H', name: 'Horne', intervalWeeks: 4, anchorDate: '2027-03-03', order: [] },
    { id: 'J', name: 'Hjørring 2', intervalWeeks: 4, anchorDate: '2027-03-05', order: [] },
  ];
  let i = 0; const add = (rid, lat, lng, dur) => { const r = db.routes.find((x) => x.id === rid); i++;
    db.addresses.push({ id: 'ad' + i, customerId: 'c' + i, street: 'V' + i, lat, lng });
    db.agreements.push({ id: 'ag' + i, customerId: 'c' + i, addressId: 'ad' + i, routeId: rid, service: 'V', price: 200, intervalWeeks: 4, durationMin: dur, anchorDate: r.anchorDate, seasonMonths: [], active: true }); r.order.push('ad' + i); };
  for (let k = 0; k < 18; k++) add('F', 57.44 + k * 0.002, 10.53, 20);
  for (let k = 0; k < 8; k++) add('H', 57.55 + k * 0.002, 9.95, 15);
  for (let k = 0; k < 10; k++) add('J', 57.46 + k * 0.002, 9.98, 20);
  S.planAhead(db, '2027-12-31', '2027-01-01');
  const r = O.optimizeAll(db, { start: START, startPoint: { lat: 57.47, lng: 10.2 }, timeMs: 2000 });
  const tot = (s, d) => (s.perDate[d] ? s.perDate[d].work + s.perDate[d].drive : 0);
  assert.ok(tot(r.after, '2027-03-03') < tot(r.before, '2027-03-03') - 60, 'onsdag kortere');
  assert.ok(r.after.drive < r.before.drive, 'mindre kørsel');
  assert.ok(r.routeMoves.some((m) => m.routeId === 'H' && m.shift === 2) || r.moves.filter((m) => m.toRoute === 'J').length >= 6, JSON.stringify(r.routeMoves));
  // gennemfør og tjek at Horne nu ligger fredag og rutens dato er rettet
  const fm = O.finalMoves(r.P, r.moves); S.applyRouteMoves(db, { id: 'u1', role: 'admin' }, fm.moves, START, '2027-12-31', fm.routeAnchors);
  const hv = db.visits.filter((v) => v.plannedDate >= START && v.plannedDate < '2027-03-08' && ['F', 'H', 'J'].includes(v.routeId));
  assert.ok(!hv.some((v) => v.plannedDate === '2027-03-03' && v.addressId <= 'ad26' && Number(v.addressId.slice(2)) > 18), 'ingen Horne-kunder onsdag');
  assert.equal(new Set(db.visits.map((v) => v.id)).size, db.visits.length);
  if (r.routeMoves.length) assert.equal(db.routes.find((x) => x.id === 'H').anchorDate, '2027-03-05');
});

test('optimering: samme rute på to dage – nabokunder samles på én dag', () => {
  const db = S.emptyDb();
  db.routes = [{ id: 'M', name: 'Mygdal', intervalWeeks: 4, anchorDate: '2027-03-02', order: [] }, { id: 'X', name: 'Andet', intervalWeeks: 4, anchorDate: '2027-03-04', order: [] }];
  let i = 0; const add = (rid, anchor, lat, lng, dur) => { i++; db.addresses.push({ id: 'ad' + i, customerId: 'c' + i, street: 'V' + i, lat, lng });
    db.agreements.push({ id: 'ag' + i, customerId: 'c' + i, addressId: 'ad' + i, routeId: rid, service: 'V', price: 200, intervalWeeks: 4, durationMin: dur, anchorDate: anchor, seasonMonths: [], active: true }); };
  for (let k = 0; k < 10; k++) add('M', '2027-03-02', 57.52 + k * 0.001, 10.05, 20); // tirsdag
  for (let k = 0; k < 4; k++) add('M', '2027-03-04', 57.521 + k * 0.001, 10.051, 20); // torsdag – naboer
  for (let k = 0; k < 14; k++) add('X', '2027-03-04', 57.45 + k * 0.001, 10.3, 25); // torsdag – andet sted, fylder dagen
  S.planAhead(db, '2027-12-31', '2027-01-01');
  const r = O.optimizeAll(db, { start: START, startPoint: { lat: 57.47, lng: 10.2 }, timeMs: 2000, maxDay: 600 });
  const fm = O.finalMoves(r.P, r.moves);
  const fin = (n) => { const it = r.P.items.find((x) => x.addressId === 'ad' + n); const m = fm.moves.find((x) => x.key === it.key); return m ? m.toDate : D.addDays(it.ref, it.curShift || 0); };
  const ds = new Set([...Array(14).keys()].map((k) => fin(k + 1)));
  assert.equal(ds.size, 1, 'alle 14 Mygdal-kunder på samme dag: ' + [...ds].join());
  assert.ok(r.after.drive < r.before.drive);
  // uden ruteflytninger: naboerne flyttes samlet som enkeltkunder
  const r2 = O.optimizeAll(db, { start: START, startPoint: { lat: 57.47, lng: 10.2 }, timeMs: 2000, maxDay: 600 }, { routeShifts: {} });
  const fin2 = (n) => { const it = r2.P.items.find((x) => x.addressId === 'ad' + n); const m = r2.moves.find((x) => x.key === it.key); return m ? m.toDate : it.ref; };
  assert.equal(new Set([...Array(14).keys()].map((k) => fin2(k + 1))).size, 1, 'samlet uden ruteflytninger');
});

test('optimering: dyb søgning (annealing) er aldrig dårligere end den hurtige', () => {
  const db = mkDb(); const base = { ...opts, excludeRouteIds: [], ignoreRouteIds: ['T'] };
  const a = O.optimizeAll(db, base); const b = O.optimizeAll(db, { ...base, saMs: 600 });
  assert.ok(b.after.objective <= a.after.objective + 1, `${b.after.objective} vs ${a.after.objective}`);
});

test('optimering: tom mandag og fire overfyldte dage – arbejdet fordeles og rykkes frem', () => {
  const db = S.emptyDb(); const days = ['2027-03-02', '2027-03-03', '2027-03-04', '2027-03-05'];
  db.routes = days.map((d, k) => ({ id: 'R' + k, name: 'R' + k, intervalWeeks: 4, anchorDate: d, order: [] }));
  let i = 0;
  days.forEach((d, k) => { for (let j = 0; j < 22; j++) { i++; db.addresses.push({ id: 'ad' + i, customerId: 'c' + i, street: 'V' + i, lat: 57.40 + k * 0.05 + j * 0.001, lng: 10.0 + k * 0.08 });
    db.agreements.push({ id: 'ag' + i, customerId: 'c' + i, addressId: 'ad' + i, routeId: 'R' + k, service: 'V', price: 200, intervalWeeks: 4, durationMin: 20, anchorDate: d, seasonMonths: [], active: true }); } });
  S.planAhead(db, '2027-12-31', '2027-01-01');
  const r = O.optimizeAll(db, { start: START, startPoint: { lat: 57.47, lng: 10.2 }, maxDay: 450, saMs: 800 });
  const T = (s, d) => (s.perDate[d] ? s.perDate[d].work + s.perDate[d].drive : 0);
  const wk = ['2027-03-01', ...days];
  assert.ok(wk.some((d) => T(r.before, d) > 470), 'før: overfyldte dage');
  assert.ok(T(r.after, '2027-03-01') > 120, 'mandag bruges: ' + wk.map((d) => T(r.after, d)).join(','));
  assert.ok(wk.every((d) => T(r.after, d) <= 465), 'ingen dag over grænsen: ' + wk.map((d) => T(r.after, d)).join(','));
});

test('optimering: en flytning ændrer aldrig antallet af besøg (sæson og periodens slutning)', () => {
  const db = mkDb(); const r = db.routes.find((x) => x.id === 'B');
  db.addresses.push({ id: 'ads', customerId: 'cs', street: 'Sommerhus', lat: 57.5, lng: 10.2 });
  db.agreements.push({ id: 'ags', customerId: 'cs', addressId: 'ads', routeId: 'B', service: 'V', price: 1, intervalWeeks: 12, durationMin: 30, anchorDate: '2027-04-28', seasonMonths: [4, 5, 6, 7, 8, 9, 10, 11], active: true });
  S.planAhead(db, '2027-12-31', '2027-01-01');
  const P = O.buildProblem(db, { ...opts, start: '2027-04-26' });
  for (const it of P.items) for (const c of it.cands) assert.equal(c.occ.length, it.cur.length, it.key);
});

test('byg nye ruter ud fra kalenderen: én rute pr. rutedag, genbrug navne, datoer uændret', () => {
  const db = S.emptyDb();
  db.routes = [{ id: 'A', name: 'Sindal 1', intervalWeeks: 4, anchorDate: '2027-03-01', order: [] }, { id: 'B', name: 'Hjørring', intervalWeeks: 4, anchorDate: '2027-03-01', order: [] }, { id: 'T', name: 'Tagrenderens', intervalWeeks: 4, anchorDate: '2027-03-02', order: [] }];
  let i = 0; const add = (rid, anchor, iv, city) => { i++; db.addresses.push({ id: 'ad' + i, customerId: 'c' + i, street: `Vej ${i}, 98${70 + (city === 'Sindal' ? 0 : 1)}0 ${city}`, lat: 57.47 + i * 0.001, lng: 10.2 });
    db.agreements.push({ id: 'ag' + i, customerId: 'c' + i, addressId: 'ad' + i, routeId: rid, service: 'V', price: 1, intervalWeeks: iv, durationMin: 20, anchorDate: anchor, seasonMonths: [], active: true }); };
  for (let k = 0; k < 5; k++) add('A', '2027-03-01', 4, 'Sindal');      // mandag uge 1
  for (let k = 0; k < 3; k++) add('A', '2027-03-03', 4, 'Sindal');      // onsdag (efter optimering)
  add('A', '2027-03-29', 8, 'Sindal');                                   // 8-ugers kunde, samme rutedag som mandag (28 dage senere)
  for (let k = 0; k < 4; k++) add('B', '2027-03-03', 4, 'Hjørring');    // onsdag
  add('T', '2027-03-02', 4, 'Sindal');                                   // tagrender røres ikke
  S.planAhead(db, '2027-12-31', '2027-01-01');
  const dates = Object.fromEntries(db.visits.map((v) => [v.id, v.plannedDate]));
  const plan = S.planRoutesFromCalendar(db, { fromIso: '2027-03-01', excludeRouteIds: ['T'], startPoint: { lat: 57.47, lng: 10.2 } });
  assert.equal(plan.groups.length, 2, plan.groups.map((g) => g.key + g.name).join());
  const mon = plan.groups.find((g) => g.anchor === '2027-03-01'); const wed = plan.groups.find((g) => g.anchor === '2027-03-03');
  assert.equal(mon.agreementIds.length, 6, '8-ugers kunden kommer med på mandagsruten'); assert.equal(mon.name, 'Sindal 1');
  assert.equal(wed.agreementIds.length, 7); assert.equal(wed.reuse, 'B'); assert.match(wed.name, /Hjørring/);
  S.applyRouteRebuild(db, { id: 'u', role: 'admin' }, plan, '2027-03-01');
  assert.ok(db.agreements.filter((a) => a.routeId === 'B').length === 7 && db.agreements.find((a) => a.id === 'ag14').routeId === 'T');
  assert.deepEqual(Object.fromEntries(db.visits.map((v) => [v.id, v.plannedDate])), dates, 'ingen datoer ændret');
  const B = db.routes.find((r) => r.id === 'B'); assert.ok(db.visits.filter((v) => v.routeId === 'B' && v.plannedDate >= '2027-03-01').every((v) => D.routeRuns(B, v.rhythmDate)));
  assert.equal(B.order.length, 7);
});

test('optimering: tom dag før fyldte dage – arbejdet rykkes frem, selv når ingen dag er for lang', () => {
  const db = S.emptyDb(); const days = ['2027-03-02', '2027-03-03', '2027-03-04']; // man 1/3 tom, tir–tor 3 korte ruter
  db.routes = days.map((d, k) => ({ id: 'R' + k, name: 'R' + k, intervalWeeks: 4, anchorDate: d, order: [] }));
  let i = 0;
  days.forEach((d, k) => { for (let j = 0; j < 12; j++) { i++; db.addresses.push({ id: 'ad' + i, customerId: 'c' + i, street: 'V' + i, lat: 57.40 + k * 0.05 + j * 0.001, lng: 10.0 + k * 0.05 });
    db.agreements.push({ id: 'ag' + i, customerId: 'c' + i, addressId: 'ad' + i, routeId: 'R' + k, service: 'V', price: 200, intervalWeeks: 4, durationMin: 20, anchorDate: d, seasonMonths: [], active: true }); } });
  S.planAhead(db, '2027-12-31', '2027-01-01');
  const r = O.optimizeAll(db, { start: START, startPoint: { lat: 57.47, lng: 10.2 }, maxDay: 450, saMs: 500 });
  const T = (s, d) => (s.perDate[d] ? s.perDate[d].work + s.perDate[d].drive : 0);
  assert.equal(T(r.before, '2027-03-01'), 0);
  assert.ok(T(r.after, '2027-03-01') > 0, 'mandag tages i brug: ' + ['2027-03-01', ...days, '2027-03-05'].map((d) => T(r.after, d)).join(','));
});

test('optimering: helligdage (påske) får ikke kunderne flyttet permanent', () => {
  const db = S.emptyDb(); db.routes = [{ id: 'M', name: 'Man', intervalWeeks: 4, anchorDate: '2027-03-01', order: [] }, { id: 'T', name: 'Tir', intervalWeeks: 4, anchorDate: '2027-03-02', order: [] }];
  let i = 0; for (const [rid, d, lng] of [['M', '2027-03-01', 10.1], ['T', '2027-03-02', 10.3]]) for (let j = 0; j < 16; j++) { i++;
    db.addresses.push({ id: 'ad' + i, customerId: 'c' + i, street: 'V' + i, lat: 57.45 + j * 0.001, lng });
    db.agreements.push({ id: 'ag' + i, customerId: 'c' + i, addressId: 'ad' + i, routeId: rid, service: 'V', price: 1, intervalWeeks: 4, durationMin: 20, anchorDate: d, seasonMonths: [], active: true }); }
  S.planAhead(db, '2027-12-31', '2027-01-01'); // 2. påskedag 29/3-2027 → mandagsruten flyttes til tirsdag den uge
  assert.ok(db.visits.some((v) => v.routeId === 'M' && v.plannedDate === '2027-03-30'));
  const r = O.optimizeAll(db, { start: START, startPoint: { lat: 57.47, lng: 10.2 }, maxDay: 450, saMs: 300 });
  assert.equal(r.moves.length + r.routeMoves.length, 0, 'ingen flytninger: ' + JSON.stringify(r.routeMoves) + r.moves.length);
});

// Fire 4-ugers ruter (man i uge 1-4). Alle 8-ugers kunder kommer samme gang → hver anden omgang overfyldt, hver anden halvtom.
function mkAligned() {
  const db = S.emptyDb(); let n = 0;
  for (let w = 0; w < 4; w++) {
    const anchor = D.addDays(START, w * 7); const r = { id: 'R' + w, name: 'Rute ' + w, intervalWeeks: 4, anchorDate: anchor, order: [] }; db.routes.push(r);
    const lat = 57.3 + w * 0.08;
    const add = (iv) => { const i = n++; db.addresses.push({ id: 'a' + i, customerId: 'c' + i, street: 'Vej ' + i, lat: lat + (i % 7) * 0.002, lng: 10.2 + (i % 5) * 0.003 });
      db.agreements.push({ id: 'g' + i, customerId: 'c' + i, addressId: 'a' + i, routeId: r.id, service: 'V', price: 300, intervalWeeks: iv, durationMin: 25, anchorDate: anchor, seasonMonths: [], active: true }); r.order.push('a' + i); };
    for (let j = 0; j < 10; j++) add(4);
    for (let j = 0; j < 8; j++) add(8);
  }
  S.planAhead(db, '2027-12-31', '2027-01-01');
  return db;
}
const aOpts = { start: START, startPoint: { lat: 57.3, lng: 10.2 }, timeMs: 1500, maxDay: 450, minDay: 0, gap: 0, phase: 'both' }; // skift uge er slået fra som standard (Jim: 8-ugers kunder bliver i deres uge) // kun mandage i testen – tomme hverdage skal ikke fyldes
const overDays = (s) => Object.values(s.perDate).filter((x) => x.work + x.drive > 455).length;

test('optimering: 8-ugers kunder på 4-ugers rute fordeles på rutens to omgange (skift uge)', () => {
  const r = O.optimizeAll(mkAligned(), aOpts);
  assert.ok(overDays(r.before) >= 8, 'hver anden omgang er overfyldt før');
  assert.equal(overDays(r.after), 0, 'ingen overfyldte dage efter');
  const ph = r.moves.filter((m) => m.phase); assert.ok(ph.length >= 4);
  assert.ok(ph.every((m) => m.fromRoute === m.toRoute && Math.abs(m.shift) >= 18), 'samme rute, en anden af rutens omgange');
  assert.ok(r.after.drive <= r.before.drive * 1.1, 'kørslen stiger ikke nævneværdigt');
  const off = O.optimizeAll(mkAligned(), { ...aOpts, phase: undefined });
  assert.ok(off.moves.every((m) => !m.phase), 'standard: 8-ugers kunder skifter aldrig uge');
});

test('optimering: periode som ring – samme antal besøg for alle muligheder, ingen besøg efter perioden', () => {
  const P = O.buildProblem(mkAligned(), aOpts);
  for (const it of P.items) for (const c of it.cands) {
    assert.equal(c.occ.length, it.cur.length, it.key);
    assert.ok(c.occ.every((x) => x.date >= P.start && x.date <= P.end), it.key);
  }
  const later = O.buildProblem(mkAligned(), { ...aOpts, phase: 'later' }); const earlier = O.buildProblem(mkAligned(), { ...aOpts, phase: 'earlier' });
  for (const it of later.items) for (const c of it.cands.filter((k) => k.phase)) assert.ok(c.shift > 0);
  for (const it of earlier.items) for (const c of it.cands.filter((k) => k.phase)) { assert.ok(c.shift < 0); assert.ok([...c.anchors.values()].every((d) => d >= START)); }
  assert.ok(earlier.items.some((it) => it.cands.some((k) => k.phase)) && later.items.some((it) => it.cands.some((k) => k.phase)));
  const four = P.items.find((it) => it.agreementIds.length === 1 && it.agreementIds[0] === 'g0'); assert.ok(four.cands.every((c) => !c.phase), '4-ugers kunder skifter aldrig uge');
});

test('optimering: gennemfør skift uge – næste besøg på rutens anden omgang, derefter 8 uger', () => {
  const db = mkAligned(); const r = O.optimizeAll(db, aOpts); const m = r.moves.find((x) => x.phase);
  const fm = O.finalMoves(r.P, [m]); S.applyRouteMoves(db, admin, fm.moves, START, '2027-12-31', fm.routeAnchors);
  const vs = db.visits.filter((v) => v.agreementId === m.agreementIds[0] && v.status === 'planlagt' && v.plannedDate >= START).map((v) => v.plannedDate).sort();
  assert.equal(vs[0], D.addDays(m.fromDate, m.shift)); assert.equal(D.diffDays(vs[0], vs[1]), 56);
});

test('fri optimering: ruterne er ligegyldige, vinduet holdes, og maks.-dagen er hård', () => {
  const db = mkDb(); const P = O.buildProblem(db, { ...opts, mode: 'free', maxDay: 480 });
  const it = P.items.find((x) => x.key.startsWith('ad0|')); assert.ok(it, 'nøgle uden rute');
  const shifts = it.cands.map((c) => c.shift);
  assert.ok(Math.min(...shifts) >= -4 && Math.max(...shifts) <= 10 && shifts.includes(1) && shifts.includes(3), 'enhver hverdag i vinduet – også dage uden rute');
  assert.ok(it.cands.every((c) => c.routeId === null && !c.phase), 'kun ny dato – ingen rute (nye ruter bygges bagefter) – og skifter ikke omgang');
  const r = O.optimizeAll(db, { ...opts, maxDay: 480, mode: 'free', saMs: 1500 });
  assert.equal(r.routeMoves.length, 0);
  for (const m of r.moves) assert.ok(m.shift >= -4 && m.shift <= 10, `flyttet ${m.shift} dage`);
  const ev = O.evaluate(r.P, r.moves); assert.equal(ev.over, 0, 'ingen dag over maksimum, når der er plads');
  assert.ok(r.before.over > 0 && ev.drive <= r.before.drive + 30);
});

test('fri optimering: vinduet gælder fra den oprindelige dato – også efter en tidligere optimering', () => {
  const db = mkDb(); const a = db.agreements.find((x) => x.id === 'ag0');
  // flyttet +8 dage af en tidligere optimering → nu højst 2 dage frem og 12 tilbage
  const m = { agreementIds: ['ag0'], addressId: 'ad0', toRoute: null, anchors: { ag0: '2027-03-09' } };
  S.applyRouteMoves(db, admin, [m], START, '2027-12-31');
  assert.equal(a.routeId, 'A', 'uden ny rute beholdes ruten'); assert.equal(a.anchorDate, '2027-03-09');
  assert.deepEqual(a.optBase, { orig: '2027-03-01', at: '2027-03-09' }); assert.equal(O.movedSoFar(a), 8);
  const it = O.buildProblem(db, { ...opts, mode: 'free' }).items.find((x) => x.agreementIds.includes('ag0'));
  const s = it.cands.map((c) => c.shift); assert.ok(Math.max(...s) <= 2 && Math.min(...s) >= -12, `skift ${s}`);
  assert.ok(it.cands.every((c) => { const tot = D.diffDays('2027-03-01', c.anchors.get('ag0')); return tot >= -4 && tot <= 10; }), 'samlet højst −4/+10 fra den oprindelige dato');
  // anden flytning bevarer den oprindelige dato; en manuel ændring af datoen nulstiller
  S.applyRouteMoves(db, admin, [{ ...m, anchors: { ag0: '2027-03-05' } }], START, '2027-12-31');
  assert.deepEqual(a.optBase, { orig: '2027-03-01', at: '2027-03-05' }); assert.equal(O.movedSoFar(a), 4);
  a.anchorDate = '2027-03-12'; assert.equal(O.movedSoFar(a), 0);
});

test('fri optimering: for lidt plads skjules ikke – dage over maks. rapporteres, og kapaciteten vises', () => {
  const db = mkDb(); for (const a of db.agreements) a.durationMin = 70;
  const r = O.optimizeAll(db, { ...opts, maxDay: 60, margin: 0, mode: 'free', saMs: 600 });
  assert.ok(O.evaluate(r.P, r.moves).over > 0, 'umulig plan meldes som overtid, ikke som gyldig');
  const cap = O.capacity(r.P); assert.ok(cap.length && cap.every((b) => b.days > 0 && b.cap === b.days * 60) && cap.some((b) => b.work > b.cap));
});

// ---- Audit-regressioner (fri optimering) ----
function freeDb(spec) { // spec: [{ id, anchor, iv, dur, lat, lng, routeId?, addr? }]
  const db = S.emptyDb(); db.routes = [{ id: 'R', name: 'Gammel', intervalWeeks: 4, anchorDate: '2027-03-01', order: [] }];
  for (const x of spec) { const ad = x.addr || 'ad' + x.id; if (!db.addresses.some((a) => a.id === ad)) db.addresses.push({ id: ad, customerId: 'c' + x.id, street: 'Vej ' + x.id + ', 9870 Sindal', lat: x.lat ?? 57.47, lng: x.lng ?? 10.2 });
    db.customers.push({ id: 'c' + x.id, name: 'K' + x.id });
    db.agreements.push({ id: 'ag' + x.id, customerId: 'c' + x.id, addressId: ad, routeId: x.routeId === undefined ? 'R' : x.routeId, service: 'Vinduer', price: 200, intervalWeeks: x.iv ?? 4, durationMin: x.dur ?? 30, anchorDate: x.anchor, seasonMonths: [], active: true }); }
  S.planAhead(db, '2028-06-30', '2027-01-01'); return db;
}
const fopts = { start: START, startPoint: { lat: 57.47, lng: 10.2 }, timeMs: 1500, mode: 'free', maxDay: 540, margin: 0 };

test('audit: weekend-rytme – vinduet regnes fra mandagen, og samlet +10 kan ikke overskrides', () => {
  const db = freeDb([{ id: 1, anchor: '2027-03-06' }]); const a = db.agreements[0]; // lørdag → køres mandag 8/3
  const it = O.buildProblem(db, fopts).items[0]; assert.equal(it.ref, '2027-03-08');
  S.applyRouteMoves(db, admin, [{ agreementIds: ['ag1'], addressId: 'ad1', toRoute: null, anchors: { ag1: '2027-03-18' } }], START, '2028-06-30');
  assert.equal(a.optBase.orig, '2027-03-08', 'oprindelig dato gemmes som den faktiske hverdag'); assert.equal(O.movedSoFar(a), 10);
  const it2 = O.buildProblem(db, fopts).items[0]; assert.ok(it2.cands.every((c) => c.shift <= 0), 'ingen yderligere fremskydning');
  assert.ok(it2.cands.some((c) => c.shift === -14), 'tilbage til −4 fra den oprindelige dato er tilladt');
});

test('audit: gruppe med forskellig historik – fælles grænser er de strammeste', () => {
  const db = freeDb([{ id: 1, anchor: '2027-03-08', addr: 'X' }, { id: 2, anchor: '2027-03-08', addr: 'X', iv: 8 }]);
  const [a1, a2] = db.agreements; a1.optBase = { orig: '2027-03-02', at: '2027-03-08' }; a2.optBase = { orig: '2027-03-11', at: '2027-03-08' }; // +6 og −3
  const it = O.buildProblem(db, fopts).items.find((x) => x.agreementIds.length === 2); assert.ok(it, 'samme adresse og dato = én gruppe');
  const s = it.cands.map((c) => c.shift); assert.ok(Math.max(...s) <= 4 && Math.min(...s) >= -1, `skift ${Math.min(...s)}..${Math.max(...s)} (skal være −1..4)`);
});

test('audit: to aftaler på samme adresse og dato er ét stop – stoptid kun én gang', () => {
  const db = freeDb([{ id: 1, anchor: '2027-03-08', addr: 'X', dur: 30 }, { id: 2, anchor: '2027-03-08', addr: 'X', dur: 20 }]);
  const it = O.buildProblem(db, { ...fopts, stopMin: 5 }).items[0];
  assert.equal(it.cur[0].min, 55); assert.equal(new Set(it.cur.map((c) => c.date)).size, it.cur.length, 'ingen dobbelte stop samme dag');
});

test('audit: lineær periode på 48 uger – ingen ring (12-ugers kunde får rigtige datoer, intet fantombesøg i starten)', () => {
  const db = freeDb([{ id: 1, anchor: '2027-03-29', iv: 12 }, { id: 2, anchor: '2027-03-26', iv: 4 }]);
  const P = O.buildProblem(db, { ...fopts, horizonDays: 336 }); const it12 = P.items.find((x) => x.agreementIds[0] === 'ag1');
  assert.deepEqual(it12.cur.map((c) => c.date), ['2027-03-29', '2027-06-21', '2027-09-13', '2027-12-06']);
  const it4 = P.items.find((x) => x.agreementIds[0] === 'ag2'); const late = it4.cands.find((c) => c.shift === 10);
  assert.ok(late.occ.every((c) => c.date >= '2027-04-05'), 'en kunde skubbet frem lander ikke på periodens første dage');
});

test('audit: byg ruter – weekend-rytme samles med mandagens kunder, og aftaler uden rute kommer med', () => {
  const db = freeDb([{ id: 1, anchor: '2027-03-06' }, { id: 2, anchor: '2027-03-08' }, { id: 3, anchor: '2027-03-08', routeId: null }]);
  const plan = S.planRoutesFromCalendar(db, { fromIso: START, startPoint: { lat: 57.47, lng: 10.2 } });
  assert.equal(plan.groups.length, 1, 'én rute'); assert.deepEqual(plan.groups[0].agreementIds.sort(), ['ag1', 'ag2', 'ag3']);
});

test('audit: to halve dage i samme område bliver til én fuld dag (og flytningen er kun en ny dato)', () => {
  const spec = []; for (let i = 0; i < 8; i++) spec.push({ id: i, anchor: '2027-03-08', lat: 57.47 + i * 0.002 }); for (let i = 8; i < 16; i++) spec.push({ id: i, anchor: '2027-03-09', lat: 57.47 + i * 0.002 });
  const db = freeDb(spec); const r = O.optimizeAll(db, { ...fopts, saMs: 2500 });
  const used = (s) => Object.entries(s.perDate).filter(([d, x]) => d < '2027-03-29' && x.n).length; // én 4-ugers omgang
  assert.equal(used(r.before), 2); assert.equal(used(O.evaluate(r.P, r.moves)), 1, 'to dage á ca. 4½ t → én dag');
  assert.ok(r.moves.every((m) => m.toRoute === null && m.shift >= -4 && m.shift <= 10));
});

test('fri optimering: intern tilstand = frisk genopbygning (arbejde og stop pr. dag) efter LNS', async () => {
  const { gen } = await import('../bench/gen.mjs');
  const db = gen({ scale: 0.3 });
  for (const seed of [1, 2]) {
    const r = O.optimizeAll(db, { mode: 'free', start: '2027-01-06', startPoint: { lat: 57.4705, lng: 10.2005 }, ignoreRouteIds: ['RT'], maxDay: 540, factor: 1, timeMs: 500, saMs: 1500, seed });
    const ev = O.evaluate(r.P, r.moves);
    for (const d of new Set([...Object.keys(ev.perDate), ...Object.keys(r.after.perDate)])) {
      const a = r.after.perDate[d] || { work: 0, n: 0 }, b = ev.perDate[d] || { work: 0, n: 0 };
      assert.deepEqual([a.work, a.n], [b.work, b.n], `${d} (seed ${seed})`);
    }
    assert.equal(ev.over, 0, 'ingen dage over maks. på testdata');
  }
});

// ---- Regressionsmålingen som streng test (#106 review): hårde regler i den FÆRDIGE kalender efter Gennemfør + udjævning ----
import { execFile } from 'node:child_process';
const regress = (args) => new Promise((res) => execFile(process.execPath, [new URL('../bench/regress.mjs', import.meta.url).pathname, '--secs', '2', '--scale', '0.3', '--strict', ...args], { timeout: 120000 }, (err, stdout) => res({ code: err ? err.code : 0, out: JSON.parse(stdout.trim().split('\n').pop()) })));
test('regress --strict: normale syntetiske data → 0 brud, exit 0', async () => {
  const r = await regress([]); assert.equal(r.code, 0, JSON.stringify(r.out.violations)); assert.deepEqual(r.out.violations, {}); assert.ok(r.out.calendar.maxMin <= 540);
});
test('regress --strict: overbooket periode (for meget arbejde) → dage over 540 rapporteres, exit 1', async () => {
  const r = await regress(['--durmul', '4']); assert.equal(r.code, 1); assert.ok(r.out.violations.over540 > 0);
});
test('regress --strict: målingen fanger selv et manglende besøg og et besøg på en lukkedag', async () => {
  const a = await regress(['--inject', 'drop']); assert.equal(a.code, 1); assert.ok(a.out.violations.seriesWrong >= 1, JSON.stringify(a.out.violations));
  const b = await regress(['--inject', 'closed']); assert.equal(b.code, 1); assert.ok(b.out.violations.visitsOnClosedDays >= 1, JSON.stringify(b.out.violations));
});
// ---- #107: kontrol før Gennemfør (review #106: må ikke forværre fulde dage, hele horisonten, hård 9 t) ----
import { freshDb } from '../js/seed.js';
const ADM = { id: 'u', role: 'admin' }; const PT = { lat: 57.47, lng: 10.2 };
/** Lille syntetisk kalender: én 60-min. 4-ugersaftale fra tirs. 5/1/2027 + faste (manuelle) besøg. Kørsel 0 (samme koordinat). */
function tiny(fixed = []) {
  const db = freshDb(); db.customers.push({ id: 'c', name: 'Kunde' }, { id: 'cf', name: 'Fast' }); db.addresses.push({ id: 'a', customerId: 'c', street: 'Vej 1', ...PT }, { id: 'af', customerId: 'cf', street: 'Vej 2', ...PT });
  db.routes.push({ id: 'r', name: 'R', intervalWeeks: 4, anchorDate: '2027-01-05', order: ['a'] });
  db.agreements.push({ id: 'g', customerId: 'c', addressId: 'a', routeId: 'r', service: 'Vinduesvask', price: 300, intervalWeeks: 4, durationMin: 60, anchorDate: '2027-01-05', seasonMonths: [], active: true });
  S.planAhead(db, '2027-03-31', '2027-01-01');
  fixed.forEach(([d, min], i) => db.visits.push({ id: 'f' + i, customerId: 'cf', addressId: 'af', routeId: 'r', plannedDate: d, status: 'planlagt', manual: true, durationMin: min, history: [], price: 0 }));
  return db;
}
const moveTo = (anchor) => ({ moves: [{ agreementIds: ['g'], addressId: 'a', anchors: { g: anchor }, fromDates: [], toDates: [] }], routeAnchors: {} });
const check = (db, fm, capMin = 540, level = null) => S.optApplyCheck(db, ADM, fm, { startIso: '2027-01-04', untilIso: '2027-03-31', todayIso: '2027-01-01', level, measure: { start: PT, factor: 1, stopMin: 0 }, capMin });

test('#107: forslag, der lægger arbejde på en dag, som allerede er over 9 t (fast besøg 600 min), afvises', () => {
  const db = tiny([['2027-01-04', 600]]); const r = check(db, moveTo('2027-01-04'));
  assert.deepEqual(r.violations.map((x) => [x.d, x.total, x.base]), [['2027-01-04', 660, 600]]);
  const r0 = check(db, moveTo('2027-01-06')); assert.deepEqual(r0.violations, [], 'uden at røre den fulde dag: ingen brud');
  assert.deepEqual(r0.diag.map((x) => x.d), ['2027-01-04'], 'den fulde dag er en særskilt diagnose');
});

test('#107: hele horisonten måles – også efter beregningsperioden (fast 500 min 1/2, flyt til mandag)', () => {
  const db = tiny([['2027-02-01', 500]]); const r = check(db, moveTo('2027-01-04'));
  assert.ok(r.violations.some((x) => x.d === '2027-02-01' && x.total === 560 && x.base === 500), JSON.stringify(r.violations));
  assert.ok(r.after['2027-03-01'], 'måler også marts');
});

test('#107: hård grænse 9 t, også hvis maks. er sat højere; lavere maks. gælder', () => {
  assert.equal(S.hardCapMin(10), 540); assert.equal(S.hardCapMin(9), 540); assert.equal(S.hardCapMin(8), 480);
  const db = tiny([['2027-01-04', 500]]); assert.ok(check(db, moveTo('2027-01-04'), S.hardCapMin(10)).violations.length, '560 > 540 selv med maks. 10 t');
  assert.deepEqual(check(db, moveTo('2027-01-04'), S.hardCapMin(9.5) + 60).violations, [], '(kontrol: ved 600 er der plads)');
});

test('#107: syntetiske data – normal giver ingen brud, overbooket giver brud; den rigtige database ændres ikke', async () => {
  const { gen } = await import('../bench/gen.mjs'); const isOther = (v) => v.routeId === 'RT';
  for (const [durMul, overExpected] of [[0.8, false], [4, true]]) {
    D.setHolidayShift('2027-01-06'); const db = gen({ scale: 0.3, durMul }); const before = JSON.stringify(db);
    const r = O.optimizeAll(db, { mode: 'free', start: '2027-01-06', startPoint: PT, ignoreRouteIds: ['RT'], maxDay: 540, factor: 1, timeMs: 500, saMs: 1500, seed: 1 });
    const fm = O.finalMoves(r.P, r.moves); const lvl = { fromIso: '2027-01-06', capMin: 540, start: PT, isOther, factor: 1, stopMin: 0 };
    const c = S.optApplyCheck(db, ADM, fm, { startIso: '2027-01-06', untilIso: '2028-03-31', todayIso: '2027-01-05', level: lvl, measure: lvl, capMin: 540 });
    assert.equal(c.violations.length > 0, overExpected, `durMul ${durMul}: ${c.violations.length} brud`);
    assert.equal(JSON.stringify(db), before, 'kontrollen ændrer ikke den rigtige database');
  }
  D.setHolidayShift(null);
});

test('fri optimering: en kunde trækkes ikke frem til en dyrere dag blot for at ligge tidligere (#120, valg 1a)', () => {
  // To faste dage: mandag (N) og torsdag (S). X ligger torsdag på S's adresse; mandag koster ca. 3 min. omvej pr. besøg.
  const db = S.emptyDb(); const add = (id, routeId, lat, lng, dur, anchorDate) => {
    db.addresses.push({ id: 'a' + id, customerId: 'c' + id, street: id, lat, lng });
    db.agreements.push({ id, customerId: 'c' + id, addressId: 'a' + id, routeId, service: 'Vinduer', price: 200, intervalWeeks: 4, durationMin: dur, anchorDate, seasonMonths: [], active: true }); };
  db.routes = [{ id: 'F1', name: 'Fast man', intervalWeeks: 4, anchorDate: '2027-03-01', order: [] }, { id: 'F2', name: 'Fast tor', intervalWeeks: 4, anchorDate: '2027-03-04', order: [] }, { id: 'X', name: 'Fri', intervalWeeks: 4, anchorDate: '2027-03-04', order: [] }];
  add('N', 'F1', 57.561, 10.2, 200, '2027-03-01'); add('S', 'F2', 57.57, 10.2, 200, '2027-03-04'); add('X', 'X', 57.57, 10.2, 30, '2027-03-04');
  S.planAhead(db, '2028-03-31', '2027-01-01');
  const run = (extra) => O.optimizeAll(db, { mode: 'free', start: START, startPoint: { lat: 57.47, lng: 10.2 }, excludeRouteIds: ['F1', 'F2'], maxDay: 540, timeMs: 200, saMs: 100, ...extra }).moves.map((m) => m.shift);
  assert.deepEqual(run({}), [], 'standard: X bliver på den billigste dag');
  assert.deepEqual(run({ early: 0.06 }), [-3], 'kontrast: den gamle vægt trak X frem trods mere kørsel');
});

test('fri optimering: korte dage samles, selv om det koster lidt mere kørsel, og 9 t er 9 t uden luft (Jims valg 1/1-2027)', () => {
  // mandag 3 t i nord, tirsdag 3 t i syd: kørslen er omtrent den samme, om de køres hver for sig eller på én dag
  const db = freeDb([0, 1, 2, 3, 4, 5].map((i) => ({ id: i, lat: i < 3 ? 57.60 : 57.53, lng: 10.2 + (i % 3) * 0.002, dur: 50, anchor: i < 3 ? '2027-03-01' : '2027-03-02' })));
  const days = (extra) => { const r = O.optimizeAll(db, { ...fopts, margin: undefined, saMs: 300, timeMs: 300, ...extra }); return Object.values(r.after.perDate).map((x) => x.work + x.drive); };
  const now = days({}); assert.ok(now.every((m) => m >= 300), `korte dage: ${now}`); assert.equal(now.length, 12);
  const P = O.problemFor(db, { ...fopts, margin: undefined }); assert.deepEqual([P.opts.maxDay, P.opts.minDay, P.opts.underW], [540, 360, 0.5]); assert.equal(O.problemFor(db, { ...fopts, minDay: 240 }).opts.minDay, 240, 'feltet i appen gælder');
  assert.equal(O.dayPenalty(300, P.opts) - O.dayPenalty(360, P.opts), 30); assert.equal(O.dayPenalty(0, P.opts), 0, 'en fridag koster intet'); assert.equal(O.dayPenalty(540, P.opts), O.dayPenalty(400, P.opts));
});

test('fri optimering: fridagen lægges helst på fredag, også når 8-ugers kunder skal med (Jims ønske 1/1-2027)', () => {
  // fire fulde dage tirsdag–fredag og en tom mandag; 8-ugers kunderne skiftes, så dagen kun bliver fri, hvis begge omgange flyttes
  const spec = []; for (let d = 0; d < 4; d++) { const day = D.addDays('2027-03-02', d); for (let i = 0; i < 4; i++) spec.push({ id: `${d}${i}`, anchor: i === 3 ? D.addDays(day, 28) : day, iv: i < 2 ? 4 : 8, dur: 160, lat: 57.47 + d * 0.03, lng: 10.2 + i * 0.001 }); }
  const db = freeDb(spec); const used = (extra) => { const r = O.optimizeAll(db, { ...fopts, saMs: 900, timeMs: 300, ...extra }); const ds = Object.keys(r.after.perDate).filter((d) => d < '2027-03-25'); assert.ok(Object.values(r.after.perDate).every((x) => x.work + x.drive <= 540)); return ds.filter((d) => D.weekday(d) === 4).length; };
  assert.equal(used({}), 0, 'ingen fredage før påske'); assert.ok(used({ friFix: 0, friW: 0 }) > 0, 'kontrast: uden ønsket bliver fredagen, hvor den er');
});
test('fri optimering: fredag er kalenderens fredag, og ønsket stopper ved første lukkedag, hvor ugedagene rykker', () => {
  D.setHolidayShift('2027-02-01'); const db = freeDb([{ id: 1, anchor: '2027-03-01' }]); assert.deepEqual(O.problemFor(db, fopts).fri, ['2027-03-05', '2027-03-12', '2027-03-19']); db.closedDays = ['2027-03-10']; assert.deepEqual(O.problemFor(db, fopts).fri, ['2027-03-05']);
  D.setHolidayShift(null); assert.deepEqual(O.buildProblem(db, { ...opts, mode: undefined }).fri, [], 'kun rutefri');
});
test('bedste af flere beregninger: laveste samlede pris, hvor også flytningerne tæller', () => {
  const r = (objective, n, shift = 0) => ({ after: { objective }, moves: Array.from({ length: n }, () => ({ shift })), P: { opts: { moveCost: 2, earlierW: 1, laterW: 2 } } }); assert.deepEqual([O.score(r(100, 1, -3)), O.score(r(100, 1, 3))], [105, 108]); assert.ok(O.score(r(100, 10)) < O.score(r(100, 11))); assert.ok(O.score(r(90, 10)) < O.score(r(100, 0) ) + 11);
});

test('fri optimering: kunden holdes tæt på sit næste besøg, og hellere før end efter – men ikke for enhver pris', () => {
  // X ligger onsdag. Faste dage med arbejde (samme sted): to lige gode pladser, én tæt på og én langt fra
  const run = (fixed, extra = {}) => { const db = freeDb([{ id: 'X', anchor: '2027-03-03', dur: 30, lat: 57.57 }, ...fixed.map((d, i) => ({ id: 'F' + i, anchor: d, dur: 200, lat: 57.57, routeId: 'F' + i }))]); fixed.forEach((d, i) => db.routes.push({ id: 'F' + i, name: 'Fast' + i, intervalWeeks: 4, anchorDate: d, order: [] }));
    return O.optimizeAll(db, { ...fopts, excludeRouteIds: fixed.map((_, i) => 'F' + i), timeMs: 200, saMs: 150, ...extra }).moves.map((m) => m.shift); };
  assert.deepEqual(run(['2027-03-04', '2027-03-10']), [1], 'én dag efter frem for syv'); assert.deepEqual(run(['2027-03-02', '2027-03-04']), [-1], 'dagen før frem for dagen efter');
  assert.deepEqual(run(['2027-03-10']), [7], 'sparer det en hel dag, flyttes kunden stadig langt'); assert.deepEqual(run(['2027-03-10'], { laterW: 1e5 }), [], 'kontrast: vægten styrer det');
});
