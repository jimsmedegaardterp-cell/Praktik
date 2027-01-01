// Reproducerbar regressionsmåling af den fri optimering på syntetiske data (ingen kundedata).
//   node vindue/bench/regress.mjs [--opt sti/til/optimizer.js] [--secs 90] [--seed 1] [--mode random|aligned] [--scale 1] [--durmul 0.8] [--strict]
// --strict: exit 1 ved brud på de hårde regler (dage over 540 min i den færdige kalender, lukkedage, vindue, rytme, besøg pr. aftale).
// Samme datasæt (gen.mjs, fast frø 7) og samme beregningstid for den version, der måles. --opt gør det muligt at
// måle en ældre version (fx udtrukket med `git archive <sha> vindue/js`). Søgningen er tidsstyret, så tal varierer
// lidt mellem maskiner; regler og grænser (afsnit "Regler") skal altid holde.
// Analyse af 8-ugers aftaler (kun i benchmarken – appen tilbyder det ikke): --phase8 lader 8-ugers kunder skifte omgang én gang
// (28 dage frem/tilbage, derefter −4/+10 dage). Det bryder datovinduet én gang pr. flyttet kunde og tælles i rules.phaseMoved.
// --early 0 fjerner motorens "tidligt er bedre", som ellers favoriserer 28 dage frem i tiden. --phasecost = pris pr. skift (min.).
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
const secs = Number(arg('secs', 90)), seed = Number(arg('seed', 1)), mode = arg('mode', 'random'), strict = process.argv.includes('--strict');
const scale = Number(arg('scale', 1)), durMul = Number(arg('durmul', 0.8));
const phase8 = process.argv.includes('--phase8'), early = Number(arg('early', NaN)), phaseCost = Number(arg('phasecost', 15));
const START = '2027-01-06', ST = { lat: 57.4705, lng: 10.2005 }, CAP = 540, TOL = 15, END = D.addDays(START, 48 * 7 - 1);
const user = { id: 'u', role: 'admin' }; const isOther = (v) => v.routeId === 'RT';

D.setHolidayShift(START); // som appen: transportbåndet for helligdage er slået til
const db = gen({ mode, scale, durMul, season: Number(arg('season', 0)) }); // --season 0.25: en fjerdedel af kunderne holder vinterpause (dec.–feb.)
// vægte til sammenligning, fx --margin 10 --underw 0 --minday 300 (ellers motorens standard)
<<<<<<< HEAD
const weights = Object.fromEntries([['margin', 'margin'], ['underw', 'underW'], ['minday', 'minDay'], ['dayfix', 'dayFix']].filter(([k]) => process.argv.includes('--' + k)).map(([k, n]) => [n, Number(arg(k))]));
=======
const weights = Object.fromEntries([['margin', 'margin'], ['underw', 'underW'], ['minday', 'minDay'], ['dayfix', 'dayFix'], ['frifix', 'friFix'], ['friw', 'friW'], ['friall', 'friAll']].filter(([k]) => process.argv.includes('--' + k)).map(([k, n]) => [n, Number(arg(k))]));
>>>>>>> lokal/fredag
const leg = (a, b) => (DP.km(a, b) * 1.3) / 50 * 60;
const live = (v) => !v.manual && (v.status === 'planlagt' || v.status === 'udsat') && !isOther(v);
const rhythmOf = () => { const m = new Map(); for (const v of db.visits) if (live(v) && v.rhythmDate >= START && v.rhythmDate <= END) (m.get(v.agreementId) || m.set(v.agreementId, []).get(v.agreementId)).push(v.rhythmDate); for (const a of m.values()) a.sort(); return m; };
const r0 = rhythmOf();

const t0 = Date.now();
const optOpts = { mode: 'free', start: START, startPoint: ST, ignoreRouteIds: ['RT'], maxDay: CAP, factor: 1, timeMs: 3000, saMs: secs * 1000, seed, windowBack: 4, windowFwd: 10, ...(Number.isNaN(early) ? {} : { early }), ...weights };
/** Tilføj kandidater, hvor en ren 8-ugers kunde skifter omgang: tidligere, hvis der er plads efter START, ellers senere. Samme antal besøg. */
function addPhase8(P) {
  const iv = new Map(db.agreements.map((a) => [a.id, a.intervalWeeks]));
  for (const it of P.items) { if (it.pt < 0 || !it.cur.length || it.agreementIds.some((id) => iv.get(id) !== 8)) continue;
    for (const j of [-28, 28]) for (let s = -4; s <= 10; s++) { const shift = j + s; if (it.cands.some((c) => c.shift === shift)) continue;
      const move = (d) => D.addDays(d, shift); const anchors = new Map([...it.d0].map(([id, d]) => [id, move(d)]));
      const occ = it.cur.map((x) => ({ ...x, date: move(x.date) }));
      if ([...anchors.values()].some((d) => d < START || D.weekday(d) >= 5) || occ.some((x) => x.date > D.addDays(END, 10))) continue;
      it.cands.push({ routeId: null, shift, anchors, phase: true, occ }); } }
  return P;
}
let res;
if (phase8) { const P = addPhase8(O.problemFor(db, { ...optOpts, phaseCost })); res = { P, moves: O.runOptimizer(P, { seed }).moves }; } else res = O.optimizeAll(db, optOpts);
const ms = Date.now() - t0;
const ev = O.evaluate(res.P, res.moves); const inH = (d) => d >= START && d <= END;
const optDays = Object.entries(ev.perDate).filter(([d, x]) => inH(d) && x.n);
const optOver = (lim) => optDays.filter(([, x]) => x.work + x.drive > lim).length;

// 8-ugers arbejde (min.) i ulige/lige 4-ugers blokke i motorens plan – viser skævheden mellem de to omgange
const iv8 = new Set(db.agreements.filter((a) => a.intervalWeeks === 8).map((a) => a.id)); const halves = [0, 0], halvesBefore = [0, 0]; const chosen = new Map(res.moves.map((m) => [m.key, m]));
for (const it of res.P.items) { if (!it.agreementIds.every((id) => iv8.has(id))) continue; const m = chosen.get(it.key); const c = m && it.cands.find((k) => k.shift === m.shift);
  const add = (h, occ) => { for (const x of occ) if (inH(x.date)) h[Math.floor(D.diffDays(START, x.date) / 28) % 2] += x.min; }; add(halvesBefore, it.cur); add(halves, c ? c.occ : it.cur); }
const phaseMoved = res.moves.filter((m) => m.phase); const phaseIds = new Set(phaseMoved.flatMap((m) => m.agreementIds));

const fm = O.finalMoves(res.P, res.moves);
S.applyRouteMoves(db, user, fm.moves, START, '2028-03-31', fm.routeAnchors);
S.replanHolidays(db, D.addDays(START, -1), { fromIso: START, capMin: CAP, start: ST, isOther, factor: 1, stopMin: 0 });
// --inject (kun til negative tests af selve målingen): drop = fjern ét besøg midt i perioden; closed = læg ét besøg på en lukkedag
const inject = arg('inject', ''); { const mid = db.visits.filter((v) => live(v) && v.rhythmDate > D.addDays(START, 60) && v.rhythmDate < D.addDays(START, 200));
  if (inject === 'drop') db.visits.splice(db.visits.indexOf(mid[0]), 1);
  if (inject === 'closed') mid[0].plannedDate = (db.closedDays || []).find((d) => d > D.addDays(START, 60) && D.weekday(d) < 5) || '2027-05-06'; }

// ---- kalenderen efter Gennemfør + udjævning (48 uger) – samme skøn som appens kontrol før Gennemfør (S.dayTotals) ----
const tots = S.dayTotals(db, START, END, { start: ST, factor: 1, stopMin: 0, isOther });
const days = Object.entries(tots).sort().map(([d, x]) => ({ d, min: x.total, drive: x.drive, closed: D.isClosedDay(d, db.closedDays || []) }));
// uafhængig kontrol af besøg pr. aftale: rytmedatoerne skal være præcis aftalens serie (dato + k × interval) inden for
// perioden – kanterne (14 dage i hver ende) udelades, fordi en forskydning på op til +10 dage flytter en gang ind/ud af perioden
const IN0 = D.addDays(START, 14), IN1 = D.addDays(END, -14); let seriesWrong = 0; const seriesEx = [];
for (const a of db.agreements.filter((g) => g.active && g.intervalWeeks && g.routeId !== 'RT')) {
  const P = a.intervalWeeks * 7; const k0 = Math.max(0, Math.ceil(D.diffDays(a.anchorDate, IN0) / P)); /* aldrig før aftalens dato */ const exp = [];
  for (let k = k0; ; k++) { const d = D.addDays(a.anchorDate, k * P); if (d > IN1) break; if (d >= IN0 && D.inSeason(a, d)) exp.push(d); }
  const got = db.visits.filter((v) => v.agreementId === a.id && !v.manual && v.status !== 'aflyst' && v.rhythmDate >= IN0 && v.rhythmDate <= IN1).map((v) => v.rhythmDate).sort();
  if (JSON.stringify(exp) !== JSON.stringify(got)) { seriesWrong++; if (seriesEx.length < 3) seriesEx.push({ id: a.id, exp, got }); }
}
const r1 = rhythmOf(); let rhythmBroken = 0, countChanged = 0, countChangedInner = 0, shiftNotConst = 0;
for (const a of db.agreements.filter((g) => g.active && g.intervalWeeks && g.routeId !== 'RT')) {
  const b = r0.get(a.id) || [], n = r1.get(a.id) || [];
  for (let i = 1; i < n.length; i++) if (D.diffDays(n[i - 1], n[i]) !== a.intervalWeeks * 7) rhythmBroken++;
  if (b.length !== n.length) { countChanged++; const inner = (xs) => xs.filter((x) => x >= D.addDays(START, 14) && x <= D.addDays(END, -14)).length; if (Math.abs(inner(b) - inner(n)) > 0) countChangedInner++; }
  const k = Math.min(b.length, n.length); const sh = new Set(); for (let i = 0; i < k; i++) sh.add(D.diffDays(b[i], n[i])); if (sh.size > 1) shiftNotConst++;
}
const moved = db.agreements.filter((a) => a.optBase && !phaseIds.has(a.id)); const win = moved.map((a) => O.movedSoFar(a));
const lv = db.visits.filter((v) => live(v) && v.lvl && inH(v.plannedDate));
const T = days.map((x) => x.min);
// Uden randeffekter: uge 5–44 (5 hele 8-ugers cyklusser) – kun her kan planer med forskellig forskydning sammenlignes direkte
const inner = days.filter((x) => x.d >= D.addDays(START, 28) && x.d < D.addDays(START, 28 + 280)); const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
/** Pr. ugedag i kalenderen: [brugte dage, tomme åbne dage, gns. timer på brugte dage]. Påsken (25/3-2027) er første helligdag efter START. */
function weekdays(a, b) { const by = new Map(days.map((x) => [x.d, x.min])); const r = [0, 1, 2, 3, 4].map(() => [0, 0, 0]); for (let d = a; d < b; d = D.addDays(d, 1)) { if (D.isClosedDay(d, db.closedDays || [])) continue; const w = r[D.weekday(d)]; if (by.has(d)) { w[0]++; w[2] += by.get(d) / 60; } else w[1]++; } return r.map(([n, e, h]) => [n, e, +(h / Math.max(1, n)).toFixed(1)]); }
const first = days.filter((x) => x.d < D.addDays(START, 14));
<<<<<<< HEAD
const steady = { usedDays: inner.length, workH: +(sum(inner, (x) => x.min - x.drive) / 60).toFixed(1), driveH: +(sum(inner, (x) => x.drive) / 60).toFixed(1), under6h: inner.filter((x) => x.min < 360).length, under5h: inner.filter((x) => x.min < 300).length, under4h: inner.filter((x) => x.min < 240).length, first2wH: +(sum(first, (x) => x.min) / 60).toFixed(1), first2wDays: first.length };
=======
const steady = { usedDays: inner.length, workH: +(sum(inner, (x) => x.min - x.drive) / 60).toFixed(1), driveH: +(sum(inner, (x) => x.drive) / 60).toFixed(1), under6h: inner.filter((x) => x.min < 360).length, under5h: inner.filter((x) => x.min < 300).length, under4h: inner.filter((x) => x.min < 240).length, first2wH: +(sum(first, (x) => x.min) / 60).toFixed(1), first2wDays: first.length, avgH: +(sum(inner, (x) => x.min) / 60 / Math.max(1, inner.length)).toFixed(2), week: weekdays(START, '2027-03-22'), weekAll: weekdays(START, END) };
>>>>>>> lokal/fredag
const out = {
  version: optPath, secs, seed, mode, ms, phase8, early: res.P.opts.early, phaseCost: phase8 ? phaseCost : undefined, w8Halves: { before: halvesBefore, after: halves },
  optimizer: { objective: ev.objective, usedDays: optDays.length, over530: optOver(530), over540: optOver(CAP), driveH: +(optDays.reduce((s, [, x]) => s + x.drive, 0) / 60).toFixed(1) },
  calendar: { usedDays: days.length, avgH: +(T.reduce((a, b) => a + b, 0) / T.length / 60).toFixed(2), under6h: T.filter((t) => t < 360).length, under4h: T.filter((t) => t < 240).length,
    over540: T.filter((t) => t > CAP).length, over555: T.filter((t) => t > CAP + TOL).length, maxMin: Math.round(Math.max(...T)), driveH: +(days.reduce((s, x) => s + x.drive, 0) / 60).toFixed(1) },
  steady,
  rules: { visitsOnClosedDays: days.filter((x) => x.closed).length, movedAgreements: moved.length, phaseMoved: phaseIds.size, phaseEarlier: phaseMoved.filter((m) => m.shift < 0).length, windowMin: Math.min(0, ...win), windowMax: Math.max(0, ...win), outsideWindow: win.filter((s) => s < -4 || s > 10).length,
    rhythmBroken, shiftNotConstant: shiftNotConst, visitCountChanged: countChanged, visitCountChangedInside: countChangedInner, seriesWrong, levelled: lv.length, maxLevel: Math.max(0, ...lv.map((v) => v.lvl)) },
};
const violations = { over540: out.calendar.over540, visitsOnClosedDays: out.rules.visitsOnClosedDays, outsideWindow: out.rules.outsideWindow, rhythmBroken, shiftNotConstant: shiftNotConst, visitCountChangedInside: countChangedInner, seriesWrong };
out.violations = Object.fromEntries(Object.entries(violations).filter(([, n]) => n > 0)); if (seriesEx.length) out.seriesExamples = seriesEx;
console.log(JSON.stringify(out));
if (strict && Object.keys(out.violations).length) process.exitCode = 1;
const c = out.calendar, r = out.rules;
console.error(`${mode} seed ${seed} ${secs}s · kalender 48 uger: ${c.usedDays} dage, gns ${c.avgH} t, <6t ${c.under6h}, >9t ${c.over540} (>9t15 ${c.over555}, maks ${Math.floor(c.maxMin / 60)}:${String(c.maxMin % 60).padStart(2, '0')}), kørsel ${c.driveH} t · regler: lukkedage ${r.visitsOnClosedDays}, uden for vindue ${r.outsideWindow} (${r.windowMin}..${r.windowMax}), rytme brudt ${r.rhythmBroken}, ikke-konstant skift ${r.shiftNotConstant}, besøgsantal ændret ${r.visitCountChanged} (heraf inde i perioden ${r.visitCountChangedInside}), forkert serie ${r.seriesWrong}, udjævnet ${r.levelled} (maks ${r.maxLevel})${Object.keys(out.violations).length ? ' · BRUD: ' + JSON.stringify(out.violations) : ''}`);
