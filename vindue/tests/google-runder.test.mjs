import test from 'node:test'; import assert from 'node:assert/strict';
import * as O from '../js/optimizer.js'; import * as D from '../js/domain.js'; import * as DP from '../js/dayplan.js'; import { gen } from '../bench/gen.mjs';
const ST = { lat: 57.4705, lng: 10.2005 }, START = '2027-01-06';
/** Søgningen stopper efter tid. Her tæller uret søgeskridt i stedet for millisekunder (et skridt ≈ 0,06 ms), så resultatet er det samme på en langsom maskine. */
const TICK = 0.06;
/** Lille opdigtet datasæt og en efterlignet Google, der er 1 min. pr. ben og 20 % langsommere end skønnet. */
function setup() {
  D.setHolidayShift(START); const db = gen({ mode: 'random', scale: 0.35, durMul: 0.8, season: 0 }); const A = new Map(db.addresses.map((a) => [a.id, a])), V = new Map(db.visits.map((v) => [v.id, v]));
  const opts = { mode: 'free', start: START, startPoint: ST, ignoreRouteIds: ['RT'], maxDay: 400, factor: 1, timeMs: 400, saMs: 700 };
  const real = (a, b) => { const k = DP.km(a, b); return k ? 1 + (k * 1.3) / 50 * 60 * 1.2 : 0; };
  const measure = async (stops) => { const ps = [...new Map(stops.map((x) => A.get(x.addressId || V.get(x.visitId).addressId)).map((p) => [O.ptKey(p), p])).values()]; const n = ps.length, P = [...ps, ST], c = (i, j) => real(P[i], P[j]);
    const all = [n, ...DP.improveTour(DP.optimize(n, c, n), c, n), n]; const legs = []; let min = 0; for (let i = 1; i < all.length; i++) { const m = c(all[i - 1], all[i]); min += m; legs.push([O.legKey(O.ptKey(P[all[i - 1]]), O.ptKey(P[all[i]])), m]); } return { min, legs, id: ps.map(O.ptKey).sort().join() }; };
  return { db, opts, measure, solve: async (x) => { let n = 0; return O.optimizeAll(db, { ...opts, ...x }, { now: () => (n += TICK) }); } };
}
const overs = (r, g) => Object.entries(r.after.perDate).filter(([d, x]) => d <= r.P.end && x.work + g[d] > r.P.opts.maxDay + 0.5).length;

test('efterregning med Google: dage, der kun holdt med skønnet, rettes – og skønnet holder stadig', async () => {
  const t = setup(); const first = await t.solve({}); assert.deepEqual((await t.solve({})).moves, first.moves, 'samme søgning giver samme forslag – ellers afhænger testen af maskinens fart');
  const at = O.stopsByDate(first.P, first.moves); const g0 = {}; for (const d of Object.keys(first.after.perDate)) g0[d] = (await t.measure(at.get(d))).min;
  assert.ok(overs(first, g0) > 0, 'forudsætning: uden efterregning er der dage over maks.');
  const r = await O.refine(first, t); assert.equal(r.error, null); assert.equal(overs(r, r.google), 0); assert.ok(r.round >= 1);
  // samme forslag målt alene med skønnet (som kontrollen før Gennemfør): heller ingen dag over
  const plain = O.evaluate(O.problemFor(t.db, t.opts), r.moves); for (const [d, x] of Object.entries(plain.perDate)) if (d <= r.P.end) assert.ok(x.work + x.drive <= r.P.opts.maxDay + 1, d);
  for (const m of r.moves) assert.ok(m.shift >= -4 && m.shift <= 10, 'vinduet holder'); // standardvinduet
  // fingeraftrykket er det samme, når problemet bygges igen med de samme tider – ellers kunne forslaget ikke gennemføres
  const { legs, legBias } = r.P.opts; assert.equal(r.fp, O.problemHash(O.problemFor(t.db, { ...t.opts, legs, legBias })));
});

test('efterregning: er alt i orden, beregnes der ikke igen; fejl eller stop beholder forslaget', async () => {
  const t = setup(); const first = await t.solve({}); let n = 0; const solve = async (x) => { n++; return t.solve(x); };
  const ok = await O.refine(first, { solve, measure: async () => ({ min: 0, legs: [], id: 'x' }) }); assert.equal(n, 0); assert.deepEqual(ok.moves, first.moves); assert.equal(ok.round, 0);
  const bad = await O.refine(first, { solve, measure: async () => { throw new Error('kvote'); } }); assert.equal(bad.error.message, 'kvote'); assert.deepEqual(bad.moves, first.moves); assert.equal(bad.google, undefined);
  const stop = await O.refine(first, { solve: async () => { throw new Error('stop'); }, measure: t.measure }); assert.equal(stop.error.message, 'stop'); assert.deepEqual(stop.moves, first.moves); assert.ok(stop.google, 'de målte tider beholdes');
});

test('ben: samme nøgle begge veje, aldrig under skønnet, og tillægget på umålte ben kræver mindst 10 målinger', () => {
  const a = O.ptKey({ lat: 57.1, lng: 10 }), b = O.ptKey({ lat: 57.2, lng: 10 }); assert.equal(O.legKey(a, b), O.legKey(b, a)); assert.equal(O.ptKey({ street: 'x' }), null);
  const mk = (n, add) => Object.fromEntries(Array.from({ length: n }, (_, i) => { const p = { lat: 57 + i / 100, lng: 10 }, q = { lat: 57.1 + i / 100, lng: 10 }; return [O.legKey(O.ptKey(p), O.ptKey(q)), (DP.km(p, q) * 1.3) / 50 * 60 + add]; }));
  assert.deepEqual(O.legBias(mk(9, 2), 1), [0, 0, 0]); assert.ok(Math.abs(O.legBias(mk(10, 2), 1)[2] - 2) < 1e-6); assert.equal(O.legBias(mk(10, -2), 1)[2], 0);
  const t = setup(); const P = O.problemFor(t.db, t.opts); const low = O.problemFor(t.db, { ...t.opts, legs: new Proxy({}, { get: () => 0 }) }); assert.equal(O.evaluate(low, []).drive, O.evaluate(P, []).drive);
});

test('kvittering: følger det valgte forslag – fravalg kræver ny måling, og genvalg bruger de gamle målinger', async () => {
  const t = setup(); const r = await O.refine(await t.solve({}), t); const A = new Map(t.db.addresses.map((a) => [a.id, a])), V = new Map(t.db.visits.map((v) => [v.id, v]));
  const id = (stops) => [...new Set(stops.map((x) => O.ptKey(A.get(x.addressId || V.get(x.visitId).addressId))))].sort().join(); const mem = new Map(); // som appens hukommelse: dagens stop → minutter
  const check = async (moves) => { for (const [d, x] of O.stopsByDate(r.P, moves)) if (d <= r.P.end) mem.set(id(x), (await t.measure(x)).min); };
  const receipt = (moves) => { const at = O.stopsByDate(r.P, moves); return O.googleReceipt(r.P, O.evaluate(r.P, moves), (d) => mem.get(id(at.get(d)))); };
  await check(r.moves); const full = receipt(r.moves); assert.deepEqual([full.missing, full.over], [0, 0]);
  const less = r.moves.slice(0, Math.floor(r.moves.length / 2)); const before = receipt(less); assert.ok(before.missing > 0, 'ændrede dage er ikke målt'); assert.ok(before.missing < before.days, 'uændrede dage beholder deres måling');
  await check(less); const at = O.stopsByDate(r.P, less); let over = 0; for (const [d, x] of Object.entries(O.evaluate(r.P, less).perDate)) if (d <= r.P.end && x.work + (await t.measure(at.get(d))).min > r.P.opts.maxDay + 0.5) over++;
  const after = receipt(less); assert.equal(after.missing, 0); assert.equal(after.over, over); assert.deepEqual(receipt(r.moves), full);
  const E = O.evaluate(r.P, r.moves), m = O.stopsByDate(r.P, r.moves), tot = Object.entries(E.perDate).filter(([d]) => d <= r.P.end).map(([d, x]) => x.work + mem.get(id(m.get(d)))).sort((a, b) => b - a);
  // grænsen lægges mellem to dage, der ikke er lige lange: er de længste dage ens, ville der ellers stå 0 = 0
  const k = tot.findIndex((x, i) => x - tot[i + 1] > 0.1); assert.ok(k >= 0, 'forudsætning: dagene er ikke alle lige lange'); const lim = (tot[k] + tot[k + 1]) / 2;
  assert.equal(O.googleReceipt({ ...r.P, opts: { ...r.P.opts, maxDay: lim - 0.5 } }, E, (d) => mem.get(id(m.get(d)))).over, k + 1, 'dage over maks. tælles');
});

test('et besøg uden adresse eller et ufuldstændigt svar: dagen er ikke målt, og kvitteringen bliver ikke grøn', async () => {
  const P = { a: { lat: 57, lng: 10 }, b: { lat: 57, lng: 10 }, c: { lat: null, street: 'Vej 1, 9870 Sindal' }, d: {}, e: { lat: null, street: ' ' } }; const pts = (...ks) => O.distinctStops(ks, (k) => P[k]);
  assert.deepEqual(pts('a', 'b', 'c'), [P.b, P.c], 'samme sted tæller én gang; adresse uden koordinater kan Google finde'); assert.equal(pts('a', 'd'), null); assert.equal(pts('a', 'e'), null); assert.equal(pts('d'), null); assert.equal(O.distinctStops(['x'], () => undefined), null);
  const t = setup(); const first = await t.solve({}); const bad = Object.keys(first.after.perDate).filter((d) => d <= first.P.end)[3];
  const r = await O.refine(first, { solve: t.solve, measure: async (x, d) => (d === bad ? { min: null, legs: [], id: null } : { min: 0, legs: [], id: d }) }); assert.equal(r.error, null); assert.equal(r.missing, 1); assert.equal(r.google[bad], undefined);
  assert.equal(O.googleReceipt(r.P, r.after, (d) => r.google[d]).missing, 1);
});

test('Googles rå svar: mangler en køretid, et ben eller rækkefølgen, er dagen ikke målt; "0s" er en rigtig tid', async () => {
  const st = { lat: 57, lng: 10 }, stops = (n) => Array.from({ length: n }, (_, i) => ({ lat: 57 + i / 100, lng: 10 }));
  const ask = async (n, change = () => {}, optimize = true) => { let call = 0; const f = async (_, o) => { const b = JSON.parse(o.body), m = b.intermediates.length; const r = { legs: Array.from({ length: m + 1 }, () => ({ duration: '60s', distanceMeters: 1 })), optimizedIntermediateWaypointIndex: b.optimizeWaypointOrder ? [...Array(m).keys()].reverse() : [-1] }; change(r, call++); return { ok: true, json: async () => ({ routes: [r] }) }; };
    const r = await DP.googleDay('k', { start: st, stops: stops(n), optimize }, f); return [DP.completeDay(r, n), DP.sumLegs(r.legs).sec, r]; };
  for (const n of [1, 2, 5, 24, 25, 50]) { const [ok, sec] = await ask(n); assert.equal(ok, true, n + ' stop'); assert.equal(sec, (n + 1) * 60); }
  assert.equal((await ask(3, () => {}, false))[0], true, 'ingen rækkefølge, når der ikke er bedt om den');
  const zero = await ask(3, (r) => { r.legs[1].duration = '0s'; }); assert.deepEqual([zero[0], zero[1]], [true, 180]);
  const bad = { 'køretid udeladt': (r) => { delete r.legs[1].duration; }, 'køretid null': (r) => { r.legs[1].duration = null; }, 'køretid ulæselig': (r) => { r.legs[1].duration = 'x'; }, 'ben mangler': (r) => { r.legs.pop(); }, 'ben for meget': (r) => { r.legs.push({ duration: '1s' }); }, 'ingen ben': (r) => { delete r.legs; },
    'rækkefølge udeladt': (r) => { delete r.optimizedIntermediateWaypointIndex; }, 'rækkefølge -1': (r) => { r.optimizedIntermediateWaypointIndex = [-1]; }, 'rækkefølge for kort': (r) => { r.optimizedIntermediateWaypointIndex.pop(); }, 'samme stop to gange': (r) => { r.optimizedIntermediateWaypointIndex[0] = r.optimizedIntermediateWaypointIndex[1]; }, 'ukendt stop': (r) => { r.optimizedIntermediateWaypointIndex[0] = 99; } };
  for (const [name, f] of Object.entries(bad)) { assert.equal((await ask(5, f))[0], false, name); assert.equal((await ask(50, (r, k) => { if (k === 1) f(r); }))[0], false, name + ' i anden del af en lang dag'); }
  let flip = 0; assert.equal((await ask(50, (r) => { if (flip++ === 0) r.legs.pop(); else if (flip === 2) r.legs.push({ duration: '1s' }); }))[0], false, 'manglende og ekstra ben opvejer ikke hinanden');
});
