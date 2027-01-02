// Kundens tidsrum på dagen (kundekortet): rækkefølge og ankomsttider. Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as DP from '../js/dayplan.js';

const H = { lat: 57, lng: 10 }; const at = (km) => ({ lat: 57 + km / 111.19, lng: 10 }); // punkter på en linje nord for start: 1 km ≈ 1,56 min.
const info = (spec) => { const m = new Map(Object.entries(spec).map(([id, [km, min, from, to, key]]) => [id, { a: km == null ? {} : at(km), key: key || id, min, win: from || to ? { from: D.clockMin(from), to: D.clockMin(to) } : null }])); return (id) => m.get(id); };
const opt = (o = {}) => ({ start: H, at: 480, stopMin: 0, factor: 1, ...o }); const legs = (order, f) => DP.estimateLegs(order.map((id) => f(id).a), H).map((l) => (l.sec == null ? null : l.sec / 60));
const times = (order, f, o = {}) => DP.arrivals(order, f, legs(order, f), { at: 480, ...o });

test('klokkeslæt og tidsrum: gyldige, halve, omvendte og tomme', () => {
  assert.deepEqual(['8:00', '08:05', '24:00', '8:60', '', null, 'x'].map(D.clockMin), [480, 485, null, null, null, null, null]); assert.equal(D.clockText(485.4), '8:05'); assert.equal(D.clockText(539.7), '9:00');
  const w = (from, to) => D.wishTime({ wish: { from, to } }); assert.deepEqual([w('08:00', '10:00'), w('08:00'), w('', '10:00'), w('10:00', '08:00'), w()], [{ from: 480, to: 600 }, { from: 480, to: null }, { from: null, to: 600 }, null, null]); assert.equal(D.wishTime(null), null);
  assert.deepEqual([w('08:00', '10:00'), w('08:00'), w('', '10:00'), null].map(D.wishTimeText), ['kl. 8:00-10:00', 'efter kl. 8:00', 'før kl. 10:00', '']);
});
test('ankomst = start + kørsel + arbejde + ventetid; samme adresse er én ankomst, og tillægget tæller én gang', () => {
  const f = info({ a: [10, 30], b: [10, 20, null, null, 'a'], c: [20, 15, '10:00'] }); const g = (id) => ({ ...f(id), key: id === 'a' ? 'a' : f(id).key }); const r = DP.arrivals(['a', 'b', 'c'], g, [15, 0, 10, 25], { at: 480, stopMin: 5 });
  assert.deepEqual([...r.at].map(([k, x]) => [k, x.at, x.wait, x.late]), [['a', 495, 0, 0], ['b', 495, 0, 0], ['c', 600, 40, 0]]); assert.equal(r.end, 600 + 20 + 25);
  const open = DP.arrivals(['a', 'c'], g, [10], { at: 480, fromStart: false }); assert.deepEqual([open.at.get('a').at, open.at.get('c').wait], [480, 80]); assert.equal(open.end, 615, 'uden startadresse er der ingen hjemtur'); assert.equal(DP.arrivals(['a', 'c'], g, [null, null, null], { at: 480 }).at.get('a').at, 490, 'ukendt ben: 10 min.');
});
test('to kunder på samme adresse: det snævreste fælles tidsrum gælder for stoppet', () => {
  const f = info({ a: [0, 10, '8:30', '11:00', 'k'], b: [0, 10, '9:00', '10:00', 'k'] }); const g = (id) => ({ ...f(id), key: 'k' }); const r = (at) => DP.arrivals(['a', 'b'], g, [0, 0, 0], { at }).at.get('a'); assert.equal(r(480).at, 540); assert.equal(r(615).late, 15);
});
test('uden tidsrum er rækkefølgen præcis den samme', () => { const f = info({ a: [1, 10], b: [9, 10], c: [3, 10] }); const o = ['b', 'a', 'c']; assert.equal(DP.orderByWindow(o, f, opt()), o); });
test('en kunde langt væk, der skal have besøg før kl. 9, tages først; en kunde efter kl. 12 tages sidst', () => {
  const f = info({ a: [2, 60], b: [4, 60], c: [6, 60], d: [20, 30, null, '9:00'], e: [1, 30, '12:00'] }); const base = ['e', 'a', 'b', 'c', 'd']; assert.ok([...times(base, f).at.values()].some((x) => x.late > 0), 'forudsætning'); const o = DP.orderByWindow(base, f, opt());
  assert.equal(o[0], 'd'); assert.equal(o.at(-1), 'e'); assert.ok([...times(o, f).at.values()].every((x) => x.late === 0)); assert.deepEqual([...o].sort(), [...base].sort());
});
test('kan det ikke nås, kommer alle stadig med, og forsinkelsen er så lille som muligt og kan vises', () => {
  const f = info({ a: [30, 60, null, '8:10'], b: [1, 60, null, '8:10'], c: [2, 60] }); const o = DP.orderByWindow(['c', 'a', 'b'], f, opt()); assert.equal(o.length, 3); const late = (x) => [...times(x, f).at.values()].reduce((s, y) => s + y.late, 0); const perms = ['abc', 'acb', 'bac', 'bca', 'cab', 'cba'].map((p) => late([...p])); assert.ok(late(o) > 0); assert.ok(Math.abs(late(o) - Math.min(...perms)) < 0.01);
});
test('samme adresse holdes samlet, og uden koordinater virker det stadig', () => {
  const f = info({ a: [5, 20, '9:00', '9:30', 'k'], b: [5, 20, null, null, 'k'], c: [2, 30], d: [null, 15] }); const o = DP.orderByWindow(['a', 'b', 'c', 'd'], f, opt()); assert.equal(Math.abs(o.indexOf('a') - o.indexOf('b')), 1); assert.equal(o.length, 4); assert.equal(times(o, f).at.get('a').late, 0);
});
test('tilfældige dage mod alle rækkefølger: aldrig dårligere end udgangspunktet, og højst et par minutter fra det bedste', () => {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647; const perms = (a) => (a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p]))); let exact = 0, feasible = 0;
  for (let n = 0; n < 40; n++) { const ids = ['a', 'b', 'c', 'd', 'e', 'f']; const f = info(Object.fromEntries(ids.map((id) => { const s = 480 + Math.floor(rnd() * 6) * 30; return [id, [Math.round(rnd() * 25), 20 + Math.round(rnd() * 40), ...(rnd() < 0.5 ? [D.clockText(s), D.clockText(s + 90)] : [])]]; }))); const score = (o) => { const r = times(o, f); return [...r.at.values()].reduce((s, x) => s + x.late, 0) * 1000 + r.end; };
    const o = DP.orderByWindow(ids, f, opt()), best = Math.min(...perms(ids).map(score)); assert.ok(score(o) <= score(ids) + 1e-6); if (best < 5000) { feasible++; assert.ok(score(o) < 5000, 'alle tidsrum kunne nås'); } if (score(o) <= best + 2) exact++; }
  assert.ok(feasible >= 10, String(feasible)); assert.ok(exact >= 36, String(exact));
});
test('en stor dag regnes hurtigt', () => { const ids = Array.from({ length: 45 }, (_, i) => 'v' + i); const f = info(Object.fromEntries(ids.map((id, i) => [id, [(i * 7) % 30, 10, ...(i % 5 === 0 ? ['9:00', '12:00'] : [])]]))); const t = Date.now(); assert.equal(new Set(DP.orderByWindow(ids, f, opt())).size, 45); assert.ok(Date.now() - t < 2500, String(Date.now() - t)); });
