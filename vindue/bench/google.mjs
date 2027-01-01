// Måler "efterregn med Google" (O.refine) på syntetiske data med en EFTERLIGNET Google (ingen netværk, ingen kundedata).
//   node vindue/bench/google.mjs [--secs 20] [--round 5] [--seed 1] [--nobias]
// Den efterlignede Google: fast tillæg pr. ben, langsommere i by end på landevej og ±25 % pr. vej – så skønnet rammer forkert både op og ned.
import * as D from '../js/domain.js'; import * as S from '../js/services.js'; import * as DP from '../js/dayplan.js'; import * as O from '../js/optimizer.js'; import { gen } from './gen.mjs';
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? Number(process.argv[i + 1]) : d; };
const START = '2027-01-06', ST = { lat: 57.4705, lng: 10.2005 }, CAP = 540; D.setHolidayShift(START);
const db = gen({ mode: 'random', scale: 1, durMul: 0.8, season: 0 }); const A = new Map(db.addresses.map((a) => [a.id, a])), V = new Map(db.visits.map((v) => [v.id, v]));
const hash = (s) => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return (h >>> 0) / 4294967296; };
export const real = (a, b) => { const k = DP.km(a, b); if (!k) return 0; const road = k * 1.3; return (0.7 + (Math.min(road, 2) / 32 + Math.max(0, road - 2) / 62) * 60) * (0.75 + 0.5 * hash(O.legKey(O.ptKey(a), O.ptKey(b)))); };
const cache = new Map(); let calls = 0;
const measure = async (stops) => { const ps = [...new Map(stops.map((x) => A.get(x.addressId) || A.get(V.get(x.visitId)?.addressId)).filter((p) => p?.lat != null).map((p) => [O.ptKey(p), p])).values()]; const id = ps.map(O.ptKey).sort().join(';');
  if (!cache.has(id)) { calls++; const P = [...ps, ST], n = ps.length, c = (i, j) => real(P[i], P[j]); const t = DP.improveTour(DP.optimize(n, c, n), c, n); const all = [n, ...t, n]; const legs = []; let min = 0; for (let i = 1; i < all.length; i++) { const m = c(all[i - 1], all[i]); min += m; legs.push([O.legKey(O.ptKey(P[all[i - 1]]), O.ptKey(P[all[i]])), m]); } cache.set(id, { id, min, legs }); }
  return cache.get(id); };
const base = { mode: 'free', start: START, startPoint: ST, ignoreRouteIds: ['RT'], maxDay: CAP, factor: 1, timeMs: 1500, seed: arg('seed', 1) };
const P0 = O.problemFor(db, base); const e0 = O.evaluate(P0, []); const at = O.stopsByDate(P0, []); const rat = []; for (const [d, x] of Object.entries(e0.perDate).slice(0, 40)) if (x.n >= 4) rat.push((await measure(at.get(d))).min / x.drive); rat.sort((a, b) => a - b); base.factor = Math.round(rat[rat.length >> 1] * 100) / 100; calls = 0;
const first = O.optimizeAll(db, { ...base, saMs: arg('secs', 20) * 1000 });
const show = async (name, r) => { const a = O.stopsByDate(r.P, r.moves); let g = 0, over = 0, max = 0, n = 0, est = 0, e540 = 0; const E = O.evaluate({ ...r.P, opts: { ...r.P.opts, legs: null, legBias: null } }, r.moves);
  for (const [d, x] of Object.entries(r.after.perDate)) { if (d > r.P.end) continue; const m = (await measure(a.get(d))).min; n++; g += m; const t = x.work + m; if (t > CAP + 0.5) over++; max = Math.max(max, t); est += E.perDate[d].drive; if (x.work + E.perDate[d].drive > CAP + 1) e540++; }
  console.log(JSON.stringify({ name, days: n, over540google: over, maxGoogle: Math.round(max), googleDriveH: +(g / 60).toFixed(1), estDriveH: +(est / 60).toFixed(1), over540est: e540 })); };
console.log('factor', base.factor); await show('uden', first); const c0 = calls;
const t0 = Date.now();
const r = await O.refine(first, { measure, rounds: arg('rounds', 4), solve: async (x) => { const res = O.optimizeAll(db, { ...base, ...x, ...(process.argv.includes('--nobias') ? { legBias: null } : {}), saMs: arg('round', 5) * 1000 }); await show('  runde', res); return res; } });
await show('med', r); console.log(JSON.stringify({ rounds: r.rounds, chosen: r.round, calls, secs: Math.round((Date.now() - t0) / 1000) }));
