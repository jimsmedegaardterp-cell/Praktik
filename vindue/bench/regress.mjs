// Reproducerbar regressionsmåling af den fri optimering på syntetiske data (ingen kundedata).
//   node vindue/bench/regress.mjs [--opt sti/til/optimizer.js] [--secs 90] [--seed 1] [--mode random|aligned]
// Samme datasæt (gen.mjs, fast frø 7) og samme beregningstid for den version, der måles. --opt gør det muligt at
// måle en ældre version (fx udtrukket med `git archive <sha> vindue/js`). Søgningen er tidsstyret, så tal varierer
// lidt mellem maskiner; regler og grænser (afsnit "Regler") skal altid holde.
// Udskriver én JSON-linje med alle tal og en kort tekst.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as DP from '../js/dayplan.js';
import { gen } from './gen.mjs';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const optPath = resolve(arg('opt', new URL('../js/optimizer.js', import.meta.url).pathname));
const O = await import(pathToFileURL(optPath).href);
const secs = Number(arg('secs', 90)), seed = Number(arg('seed', 1)), mode = arg('mode', 'random');
const START = '2027-01-06', ST = { lat: 57.4705, lng: 10.2005 }, CAP = 540, TOL = 15, END = D.addDays(START, 48 * 7 - 1);
const user = { id: 'u', role: 'admin' }; const isOther = (v) => v.routeId === 'RT';

D.setHolidayShift(START); // som appen: transportbåndet for helligdage er slået til
const db = gen({ mode });
const leg = (a, b) => (DP.km(a, b) * 1.3) / 50 * 60;
const live = (v) => !v.manual && (v.status === 'planlagt' || v.status === 'udsat') && !isOther(v);
const rhythmOf = () => { const m = new Map(); for (const v of db.visits) if (live(v) && v.rhythmDate >= START && v.rhythmDate <= END) (m.get(v.agreementId) || m.set(v.agreementId, []).get(v.agreementId)).push(v.rhythmDate); for (const a of m.values()) a.sort(); return m; };
const r0 = rhythmOf();

const t0 = Date.now();
const res = O.optimizeAll(db, { mode: 'free', start: START, startPoint: ST, ignoreRouteIds: ['RT'], maxDay: CAP, factor: 1, timeMs: 3000, saMs: secs * 1000, seed, windowBack: 4, windowFwd: 10 });
const ms = Date.now() - t0;
const ev = O.evaluate(res.P, res.moves); const inH = (d) => d >= START && d <= END;
const optDays = Object.entries(ev.perDate).filter(([d, x]) => inH(d) && x.n);
const optOver = (lim) => optDays.filter(([, x]) => x.work + x.drive > lim).length;

const fm = O.finalMoves(res.P, res.moves);
S.applyRouteMoves(db, user, fm.moves, START, '2028-03-31', fm.routeAnchors);
S.replanHolidays(db, D.addDays(START, -1), { fromIso: START, capMin: CAP, start: ST, isOther, factor: 1, stopMin: 0 });

// ---- kalenderen efter Gennemfør + udjævning (48 uger) ----
const byDay = new Map(); for (const v of db.visits) if (live(v) && inH(v.plannedDate)) (byDay.get(v.plannedDate) || byDay.set(v.plannedDate, []).get(v.plannedDate)).push(v);
const addr = new Map(db.addresses.map((a) => [a.id, a]));
const days = [...byDay.entries()].sort().map(([d, vs]) => {
  const ids = [...new Set(vs.map((v) => v.addressId))]; const ord = DP.localOptimal(ids.map((id) => ({ id, a: addr.get(id) })), (x) => x.a, ST);
  const pts = ord.map((id) => addr.get(id)); let drive = 0; for (let i = 0; i <= pts.length; i++) drive += leg(i ? pts[i - 1] : ST, i < pts.length ? pts[i] : ST);
  return { d, min: vs.reduce((s, v) => s + (v.durationMin ?? 15), 0) + drive, drive, closed: D.isClosedDay(d, db.closedDays || []) };
});
const r1 = rhythmOf(); let rhythmBroken = 0, countChanged = 0, countChangedInner = 0, shiftNotConst = 0;
for (const a of db.agreements.filter((g) => g.active && g.intervalWeeks && g.routeId !== 'RT')) {
  const b = r0.get(a.id) || [], n = r1.get(a.id) || [];
  for (let i = 1; i < n.length; i++) if (D.diffDays(n[i - 1], n[i]) !== a.intervalWeeks * 7) rhythmBroken++;
  if (b.length !== n.length) { countChanged++; const inner = (xs) => xs.filter((x) => x >= D.addDays(START, 14) && x <= D.addDays(END, -14)).length; if (Math.abs(inner(b) - inner(n)) > 0) countChangedInner++; }
  const k = Math.min(b.length, n.length); const sh = new Set(); for (let i = 0; i < k; i++) sh.add(D.diffDays(b[i], n[i])); if (sh.size > 1) shiftNotConst++;
}
const moved = db.agreements.filter((a) => a.optBase); const win = moved.map((a) => O.movedSoFar(a));
const lv = db.visits.filter((v) => live(v) && v.lvl && inH(v.plannedDate));
const T = days.map((x) => x.min);
const out = {
  version: optPath, secs, seed, mode, ms,
  optimizer: { objective: ev.objective, usedDays: optDays.length, over530: optOver(530), over540: optOver(CAP), driveH: +(optDays.reduce((s, [, x]) => s + x.drive, 0) / 60).toFixed(1) },
  calendar: { usedDays: days.length, avgH: +(T.reduce((a, b) => a + b, 0) / T.length / 60).toFixed(2), under6h: T.filter((t) => t < 360).length, under4h: T.filter((t) => t < 240).length,
    over540: T.filter((t) => t > CAP).length, over555: T.filter((t) => t > CAP + TOL).length, maxMin: Math.round(Math.max(...T)), driveH: +(days.reduce((s, x) => s + x.drive, 0) / 60).toFixed(1) },
  rules: { visitsOnClosedDays: days.filter((x) => x.closed).length, movedAgreements: moved.length, windowMin: Math.min(0, ...win), windowMax: Math.max(0, ...win), outsideWindow: win.filter((s) => s < -4 || s > 10).length,
    rhythmBroken, shiftNotConstant: shiftNotConst, visitCountChanged: countChanged, visitCountChangedInside: countChangedInner, levelled: lv.length, maxLevel: Math.max(0, ...lv.map((v) => v.lvl)) },
};
console.log(JSON.stringify(out));
const c = out.calendar, r = out.rules;
console.error(`${mode} seed ${seed} ${secs}s · kalender 48 uger: ${c.usedDays} dage, gns ${c.avgH} t, <6t ${c.under6h}, >9t ${c.over540} (>9t15 ${c.over555}, maks ${Math.floor(c.maxMin / 60)}:${String(c.maxMin % 60).padStart(2, '0')}), kørsel ${c.driveH} t · regler: lukkedage ${r.visitsOnClosedDays}, uden for vindue ${r.outsideWindow} (${r.windowMin}..${r.windowMax}), rytme brudt ${r.rhythmBroken}, ikke-konstant skift ${r.shiftNotConstant}, besøgsantal ændret ${r.visitCountChanged} (heraf inde i perioden ${r.visitCountChangedInside}), udjævnet ${r.levelled} (maks ${r.maxLevel})`);
