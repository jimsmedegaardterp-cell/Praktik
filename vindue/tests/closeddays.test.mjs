// Lukkedage i optimeringsmotoren (#109) – syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as O from '../js/optimizer.js';

const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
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
// Manuelt besøg = ekstra enkeltbesøg på en bestemt dato (D.manualVisit), som i appen.
const extra = (db, agId, date, min) => { const v = D.manualVisit(db.agreements.find((a) => a.id === agId), date, db.visits); if (min) v.durationMin = min; db.visits.push(v); return v; };
const withShift = (from, fn) => { const was = D.holidayShiftFrom(); D.setHolidayShift(from); try { return fn(); } finally { D.setHolidayShift(was); } };

test('med transportbåndet: lukkedage ændrer ikke motorens problem (k-te hverdag = k-te åbne dag; samme besøg pr. dag)', () => withShift(SHIFT, () => {
  const P0 = O.buildProblem(mkDb(), opts), P1 = O.buildProblem(mkDb(WEEK), opts);
  assert.equal(O.problemHash(P1), O.problemHash(P0));
  let prev = ''; for (let d = SHIFT; d < '2027-12-31'; d = D.addDays(d, 1)) if (D.weekday(d) < 5) { const p = D.plannedFor(d, WEEK); assert.ok(p > prev && !D.isClosedDay(p, WEEK), d); prev = p; }
}));

test('med transportbåndet: et manuelt (ekstra) besøg belaster den hverdag, båndet lægger på dets faktiske dato (ikke en uge for sent)', () => withShift(SHIFT, () => {
  const db = mkDb(WEEK);
  assert.equal(D.plannedFor('2027-03-10', WEEK), '2027-03-17', 'onsdag i den lukkede uge kører onsdag ugen efter');
  const v = extra(db, 'ag16', '2027-03-17');
  const P = O.buildProblem(db, opts); const f = P.fixed.find((x) => x.visitId === v.id);
  assert.equal(f.date, '2027-03-10', 'samme motordag som de besøg, der faktisk kører 17/3');
  const onDay = P.items.filter((it) => it.cur.some((c) => c.date === '2027-03-10')).flatMap((it) => it.agreementIds);
  const real = db.visits.filter((x) => onDay.includes(x.agreementId) && x.rhythmDate === '2027-03-10').map((x) => x.plannedDate);
  assert.ok(real.length >= 4 && real.every((d) => d === '2027-03-17'), 'kunderne på samme motordag kører faktisk 17/3');
}));

test('uden transportbåndet: lukkedage ignoreres bevidst (en engangsferie flytter ikke kunder permanent); manuel dato bruges som den er', () => withShift(null, () => {
  assert.equal(O.problemHash(O.buildProblem(mkDb(WEEK), opts)), O.problemHash(O.buildProblem(mkDb(), opts)));
  const db = mkDb(WEEK); const v = extra(db, 'ag16', '2027-03-17');
  assert.equal(O.buildProblem(db, opts).fixed.find((x) => x.visitId === v.id).date, '2027-03-17');
}));

test('beregnings-workeren (eget modul uden appens tilstand) får samme problem og fingeraftryk via opts.shiftFrom', () => {
  const db = mkDb(WEEK); const v = extra(db, 'ag16', '2027-03-17');
  const main = withShift(SHIFT, () => O.problemHash(O.buildProblem(db, { ...opts, shiftFrom: SHIFT })));
  const worker = withShift(null, () => O.problemHash(O.buildProblem(db, { ...opts, shiftFrom: SHIFT })));
  assert.equal(worker, main);
  const fx = (P) => P.fixed.find((x) => x.visitId === v.id).date;
  assert.equal(withShift(null, () => fx(O.buildProblem(db, { ...opts, shiftFrom: SHIFT }))), '2027-03-10');
  assert.equal(withShift(null, () => fx(O.buildProblem(db, opts))), '2027-03-17', 'uden shiftFrom regnede workeren en uge forkert (kontrast)');
});

test('båndets start: et manuelt besøg på startdagen tælles præcis én gang, også når dagen før båndet er lukket (ChatGPT #113)', () => {
  const S0 = '2027-03-08', o = { ...opts, start: S0 };
  for (const closed of [[], ['2027-03-05']]) for (const preset of [S0, null]) {
    const { v, P } = withShift(preset, () => { const db = mkDb(closed); const v = extra(db, 'ag16', S0, 60); return { v, P: O.buildProblem(db, { ...o, shiftFrom: S0 }) }; });
    const hits = P.fixed.filter((f) => f.visitId === v.id); const tag = `lukket ${closed.join() || '-'}, preset ${preset}`;
    assert.equal(hits.length, 1, tag); assert.equal(hits[0].date, S0, tag); assert.ok(P.dates.includes(S0), tag);
  }
});

test('start efter en lukket uge: motoren begynder på rytmedagen for startdatoen, og hver motordag i perioden har præcis de minutter, der faktisk kører på dens dato (fast, flytbart og manuelt)', () => withShift(SHIFT, () => {
  const S1 = '2027-03-15'; const db = mkDb(WEEK); const ign = new Set();
  const drift = [extra(db, 'ag16', '2027-03-17'), extra(db, 'ag1', '2027-03-18')]; // i ugen lige efter startdatoen (rytmedag 10/3 og 11/3)
  extra(db, 'ag16', '2027-04-07'); extra(db, 'ag0', '2027-04-14', 45); // inde i perioden (fast rute og flytbar kunde)
  // flyttet i hånden "kun denne gang": fast rute og en ellers flytbar kunde (som så ikke flyttes)
  S.moveVisit(db, admin, db.visits.find((x) => x.agreementId === 'ag16' && x.rhythmDate === '2027-03-29').id, '2027-04-07', 'keep');
  S.moveVisit(db, admin, db.visits.find((x) => x.agreementId === 'ag2' && x.rhythmDate === '2027-03-29').id, '2027-04-08', 'keep');
  const P = O.buildProblem(db, { ...opts, start: S1, mode: 'free', stopMin: 0 });
  assert.equal(D.plannedFor(S1, WEEK), '2027-03-22', 'en uges drift');
  const motor = new Map(); const add = (d, m) => motor.set(d, (motor.get(d) || 0) + m);
  for (const f of P.fixed) add(f.date, f.min); for (const it of P.items) for (const c of it.cur) add(c.date, c.min);
  let checked = 0;
  for (const d of P.dates) { const pd = D.plannedFor(d, WEEK);
    const real = db.visits.filter((v) => (v.status === 'planlagt' || v.status === 'udsat') && !ign.has(v.routeId) && v.plannedDate === pd).reduce((s, v) => s + (v.durationMin ?? 15), 0);
    assert.equal(motor.get(d) || 0, real, `motordag ${d} = faktisk ${pd}`); if (real) checked++; }
  assert.ok(checked > 20, 'testen dækker mange arbejdsdage');
  assert.equal(P.start, '2027-03-08'); assert.equal(D.plannedFor(P.dates[0], WEEK), S1, 'første motordag er den valgte startdato');
  assert.deepEqual(drift.map((x) => P.fixed.filter((f) => f.visitId === x.id).map((f) => f.date)), [['2027-03-10'], ['2027-03-11']], 'besøg i de første dage tæller med, præcis én gang');
}));

test('manuelt valg over grænsen: 500 + 60 manuelle min. før kørsel vises som 560 med 20 min. overskridelse – besøget tælles én gang (ChatGPT/Jim #113)', () => {
  const S0 = '2027-03-08';
  for (const closed of [[], ['2027-03-05']]) for (const preset of [S0, null]) {
    const r = withShift(preset, () => { const db = S.emptyDb(); db.closedDays = closed; db.routes = [{ id: 'M', name: 'M', intervalWeeks: 4, anchorDate: S0, order: [] }];
      for (let i = 0; i < 10; i++) { db.addresses.push({ id: 'm' + i, customerId: 'k' + i, street: 'Vej ' + i, lat: 57.47 + i * 0.001, lng: 10.2 });
        db.agreements.push({ id: 'g' + i, customerId: 'k' + i, addressId: 'm' + i, routeId: 'M', service: 'V', price: 200, intervalWeeks: 4, durationMin: 50, anchorDate: S0, seasonMonths: [], active: true }); }
      S.planAhead(db, '2027-12-31', '2027-01-01'); const v = extra(db, 'g0', S0, 60);
      const P = O.buildProblem(db, { start: S0, shiftFrom: S0, stopMin: 0, startPoint: { lat: 57.47, lng: 10.2 } });
      return { v, P, ow: S.overWorkDays(db, S0, '2027-12-31', S.hardCapMin(9), { stopMin: 0 }) }; });
    const tag = `lukket ${closed.join() || '-'}, preset ${preset}`;
    assert.equal(r.P.fixed.filter((f) => f.visitId === r.v.id).length, 1, tag);
    assert.deepEqual(r.ow.filter((x) => x.date === S0), [{ date: S0, work: 560, over: 20 }], tag);
    assert.ok(r.ow.every((x) => x.date === S0), 'kun den manuelt overfyldte dag');
  }
});

test('flyttet i hånden "kun denne gang" på en rute, der ikke flyttes: tælles på sin faktiske dato, ikke rytmedagen (ChatGPT P1 #113)', () => withShift(SHIFT, () => {
  const run = (keep) => { const db = mkDb(WEEK); const v = db.visits.find((x) => x.agreementId === 'ag16' && x.rhythmDate === '2027-03-08');
    assert.equal(v.plannedDate, '2027-03-15'); if (keep) S.moveVisit(db, admin, v.id, '2027-03-17', 'keep');
    const P = O.buildProblem(db, opts); return { v: db.visits.find((x) => x.id === v.id), f: P.fixed.filter((x) => x.visitId === v.id) }; };
  const a = run(false), b = run(true);
  assert.deepEqual(a.f.map((x) => x.date), ['2027-03-08'], 'uden flytning: rytmedagen (kører 15/3)');
  assert.deepEqual(b.f.map((x) => x.date), ['2027-03-10'], 'flyttet til 17/3: motordagen, der kører 17/3');
  assert.equal(D.plannedFor('2027-03-10', WEEK), '2027-03-17'); assert.equal(b.v.plannedDate, '2027-03-17', 'valget er bevaret');
}));

test('en flytbar kunde med et besøg flyttet i hånden flyttes ikke (Gennemfør ville slette valget); besøgene tæller som faste', () => withShift(SHIFT, () => {
  const db = mkDb(WEEK); const v = db.visits.find((x) => x.agreementId === 'ag3' && x.rhythmDate === '2027-03-29'); S.moveVisit(db, admin, v.id, '2027-04-08', 'keep');
  const P = O.buildProblem(db, opts);
  assert.ok(P.skipped.some((x) => x.agreementId === 'ag3' && /flyttet i hånden/.test(x.why)));
  assert.ok(!P.items.some((it) => it.agreementIds.includes('ag3')), 'ingen flytning af kunden');
  assert.deepEqual(P.fixed.filter((x) => x.visitId === v.id).map((x) => x.date), [D.rhythmFor('2027-04-08', WEEK)], 'det flyttede besøg på sin faktiske dag');
  assert.ok(P.fixed.filter((x) => db.visits.find((y) => y.id === x.visitId)?.agreementId === 'ag3').length >= 3, 'kundens øvrige besøg tæller som faste');
}));

test('ekstra besøg bevidst lagt på en lukkedag belaster ikke dagen, der kører ugen efter; advarslen regnes pr. faktisk dato (ChatGPT P2 #113)', () => withShift(SHIFT, () => {
  const mk = (dates) => { const db = S.emptyDb(); db.closedDays = WEEK; db.routes = [{ id: 'M', name: 'M', intervalWeeks: 1, anchorDate: '2027-03-01', order: [] }];
    for (let i = 0; i < 12; i++) { db.addresses.push({ id: 'm' + i, customerId: 'k' + i, street: 'Vej ' + i, lat: 57.47 + i * 0.001, lng: 10.2 });
      db.agreements.push({ id: 'g' + i, customerId: 'k' + i, addressId: 'm' + i, routeId: 'M', service: 'V', price: 200, intervalWeeks: 1, durationMin: 20, anchorDate: '2027-03-01', seasonMonths: [], active: true }); }
    S.planAhead(db, '2027-12-31', '2027-01-01'); const vs = dates.map((d, i) => extra(db, 'g' + i, d, 300));
    const P = O.buildProblem(db, { start: START, stopMin: 0, startPoint: { lat: 57.47, lng: 10.2 } }); return { P, vs, ow: S.overWorkDays(db, START, '2027-12-31', 540, { stopMin: 0 }) }; };
  const a = mk(['2027-03-10', '2027-03-17']);
  assert.deepEqual(a.ow, [], 'ingen af dagene er over 540 (300 hver)');
  assert.ok(!a.P.fixed.some((f) => f.visitId === a.vs[0].id), 'lukkedagens besøg er ikke på motordagen 10/3 (= kører 17/3)');
  assert.deepEqual(a.P.fixed.filter((f) => f.visitId === a.vs[1].id).map((f) => f.date), ['2027-03-10'], '17/3 tælles på motordagen 10/3');
  assert.deepEqual(mk(['2027-03-17', '2027-03-17']).ow, [{ date: '2027-03-17', work: 600, over: 60 }], 'to besøg samme åbne dag: +60');
  assert.deepEqual(mk(['2027-03-10', '2027-03-10']).ow, [{ date: '2027-03-10', work: 600, over: 60 }], 'to besøg samme lukkedag: +60 på lukkedagen');
}));

test('advarslens arbejde = kalenderens dagsskøn: ét stop pr. adresse og tillæg tæller med – på åben og lukket dag (ChatGPT P2 #113)', () => withShift(SHIFT, () => {
  const mk = (day, stopMin, tillaeg) => { const db = S.emptyDb(); db.closedDays = WEEK; db.addresses.push({ id: 'a', customerId: 'k', street: 'Vej', lat: 57.47, lng: 10.2 });
    db.agreements.push({ id: 'g', customerId: 'k', addressId: 'a', routeId: null, service: 'V', price: 0, intervalWeeks: 0, durationMin: 265, anchorDate: day, seasonMonths: [], active: true },
      { id: 'h', customerId: 'k', addressId: 'a', routeId: null, service: 'W', price: 0, intervalWeeks: 0, durationMin: 265, anchorDate: day, seasonMonths: [], active: true });
    const v1 = extra(db, 'g', day); extra(db, 'h', day); if (tillaeg) v1.extras = [{ text: 'Ekstra', price: 0, min: tillaeg }];
    return S.overWorkDays(db, START, '2027-12-31', 540, { stopMin }); };
  for (const day of ['2027-03-17', '2027-03-10']) { // åben dag og lukkedag
    assert.deepEqual(mk(day, 10, 0), [], `${day}: 2 × 265 + ét stop à 10 (samme adresse) = 540 – ikke over`);
    assert.deepEqual(mk(day, 0, 20), [{ date: day, work: 550, over: 10 }], `${day}: 2 × 265 + tillæg 20 = 550`);
  }
}));

test('dagene lige efter en lukket uge optimeres: en fuld første dag fordeles i samme uge, og ingen besøg tabes eller lægges før startdatoen (#118)', () => withShift(SHIFT, () => {
  const S1 = '2027-03-15'; const db = S.emptyDb(); db.closedDays = WEEK;
  db.routes = [{ id: 'A', name: 'A', intervalWeeks: 4, anchorDate: '2027-02-08', order: [] }];
  for (let i = 0; i < 14; i++) { db.customers.push({ id: 'c' + i, name: 'K' + i }); db.addresses.push({ id: 'ad' + i, customerId: 'c' + i, street: 'Vej ' + i, lat: 57.47 + i * 0.001, lng: 10.2 });
    db.agreements.push({ id: 'ag' + i, customerId: 'c' + i, addressId: 'ad' + i, routeId: 'A', service: 'V', price: 200, intervalWeeks: 4, durationMin: 50, anchorDate: '2027-02-08', seasonMonths: [], active: true }); }
  S.planAhead(db, '2027-12-31', '2027-02-01'); const until = '2027-12-31';
  assert.equal(db.visits.filter((v) => v.rhythmDate === '2027-03-08' && v.plannedDate === S1).length, 14, '14 × 50 min. mandag 15/3');
  const before = clone(db); const o = { mode: 'free', start: S1, startPoint: { lat: 57.47, lng: 10.2 }, maxDay: 540, timeMs: 300, saMs: 200 };
  const r = O.optimizeAll(db, o); const it = r.P.items[0];
  assert.ok([1, 2, 3, 4].every((k) => it.cands.some((c) => c.shift === k)) && it.cands.every((c) => c.shift > 0), 'tirsdag–fredag i samme uge er mulige; intet før startdatoen');
  const fm = O.finalMoves(r.P, r.moves); S.applyRouteMoves(db, admin, fm.moves, S1, until, fm.routeAnchors);
  const wk = db.visits.filter((v) => v.plannedDate >= S1 && v.plannedDate <= '2027-03-26');
  assert.equal(wk.length, 14, 'alle 14 besøg findes stadig, præcis én gang'); assert.equal(new Set(wk.map((v) => v.agreementId)).size, 14);
  const sum = {}; for (const v of wk) sum[v.plannedDate] = (sum[v.plannedDate] || 0) + v.durationMin; assert.ok(Math.max(...Object.values(sum)) <= 540, JSON.stringify(sum));
  const old = (d) => d.visits.filter((v) => v.plannedDate < S1).map((v) => v.id + v.plannedDate).sort(); assert.deepEqual(old(db), old(before), 'før startdatoen er intet ændret');
  for (const a of db.agreements) { const vs = db.visits.filter((v) => v.agreementId === a.id && v.plannedDate >= S1).map((v) => v.rhythmDate).sort(); for (let i = 1; i < vs.length; i++) assert.equal(D.diffDays(vs[i - 1], vs[i]), 28); }
  const plan = (d) => d.visits.map((v) => `${v.agreementId}|${v.rhythmDate}|${v.plannedDate}`).sort();
  const op = { kind: 'optimering', at: '2027-03-13T10:00:00Z', delta: S.planDelta(before, db) }; assert.notDeepEqual(plan(db), plan(before));
  S.undoOps(db, admin, [op], '2027-03-13'); assert.deepEqual(plan(db), plan(before), 'fortryd giver præcis den gamle plan');
}));

test('en kunde flyttet inden for ugen efter en lukket uge mister ikke sit første besøg ved Gennemfør (#118)', () => withShift(SHIFT, () => {
  const S1 = '2027-03-15'; const db = mkDb(WEEK); const a = db.agreements.find((x) => x.id === 'ag12'); // rytme 10/3 → kører 17/3
  S.applyRouteMoves(db, admin, [{ agreementIds: ['ag12'], addressId: a.addressId, toRoute: null, anchors: { ag12: '2027-03-11' } }], S1, '2027-12-31');
  const first = db.visits.filter((v) => v.agreementId === 'ag12' && v.plannedDate >= S1).sort((x, y) => (x.plannedDate < y.plannedDate ? -1 : 1))[0];
  assert.equal(first.plannedDate, '2027-03-18');
}));

test('rhythmStart: første rytmedag, der kører på eller efter datoen; uændret uden bånd, før båndet og uden forskydning', () => {
  withShift(SHIFT, () => { assert.equal(D.rhythmStart('2027-03-15', WEEK), '2027-03-08'); assert.equal(D.rhythmStart('2027-03-10', WEEK), '2027-03-08', 'start på en lukkedag');
    assert.equal(D.rhythmStart('2027-03-01', WEEK), '2027-03-01'); assert.equal(D.rhythmStart('2027-01-15', WEEK), '2027-01-15'); });
  withShift(null, () => assert.equal(D.rhythmStart('2027-03-15', WEEK), '2027-03-15'));
});
