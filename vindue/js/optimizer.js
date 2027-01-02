// Ruteoptimering (forsøg): flyt kunder mellem de faste ruter/dage, så arbejdsdagene bliver ca. 7–8 timer
// inkl. kørsel fra og til startadressen. Ren logik – ingen DOM/netværk. Testet i tests/optimizer.test.mjs.
//
// Regler (aftalt med Jim):
//  - En kunde (alle aftaler på samme adresse og rute flyttes samlet) må flyttes til en anden fast rute,
//    hvis ruten kører på en dato højst `windowBack` dage før og `windowFwd` dage efter kundens næste besøg.
//  - Kundens interval skal være et multiplum af rutens (8-ugers kunde kan ligge på en 4-ugers rute).
//  - På egen rute må kunden flyttes til enhver arbejdsdag i vinduet – også dage uden ruter (så tomme dage kan fyldes).
//  - Ruter i `excludeRouteIds` flyttes ikke, men deres tid tæller med på dagen.
//  - Ruter i `ignoreRouteIds` (Tagrenderens – udføres af en anden) flyttes ikke og tæller ikke med.
//  - Hele ruter kan også flyttes (fase 1: alle rutens kunder samme antal dage, inden for samme vindue);
//    derefter flyttes enkeltkunder (fase 2) oven på ruteflytningerne.
//  - Dage under minimum (og tomme dage) undgås, så længe der er arbejde senere, der kan trækkes frem.
//  - 8-ugers kunder på en 4-ugers rute (og 12/16 …) må "skifte uge": én gang 4 uger tidligere/senere, så de fordeles
//    på rutens to (flere) omgange i stedet for at dynge sig op hver anden gang (`phase`: 'both' | 'earlier' | 'later' | 'off').
//  - Perioden (16 uger) regnes som en ring: et besøg efter periodens slutning tæller i starten af den. Så har 4-, 8- og 16-ugers
//    kunder altid samme antal besøg i perioden, uanset dato – ingen flytning kan "spare" arbejde væk ved at skubbe det ud af perioden.
//  - Én person, man–fre. Dagens tid = arbejde + kørsel (start → stop → start).
//  - Kørsel skønnes med luftlinje × 1,3 ved 50 km/t × kalibreringsfaktor (målt mod Google).
import * as D from './domain.js';
import { km, optimize } from './dayplan.js';

export const DEFAULTS = { horizonDays: 112, phase: 'off', phaseCost: 15, windowBack: 4, windowFwd: 10, minDay: 300, maxDay: 450, underW: 0, early: 0.02, emptyDay: 0, gap: 60, gapDays: 5, shortW: 0.8, factor: 1, moveCost: 10, routeMoveCost: 30, timeMs: 4000, saMs: 0 };
const legMin = (a, b, f) => { const k = km(a, b); return k == null ? 0 : (k * 1.3) / 50 * 60 * f; };
/** Et bens nøgle: koordinaterne på de to ender (samme ben begge veje). Rettes en adresses koordinater, gælder den gamle tid ikke længere. */
export const ptKey = (p) => (p?.lat != null ? p.lat + ',' + p.lng : null);
export const legKey = (a, b) => (a < b ? a + '|' + b : b + '|' + a);
const legBin = (e) => (e < 1 ? 0 : e < 4 ? 1 : 2);
/** Hvor meget Google i snit ligger over skønnet for korte, mellem og lange ben – lægges på de ben, Google ikke er spurgt om, så søgningen ikke foretrækker dem. */
export function legBias(legs, factor) {
  const sum = [0, 0, 0], n = [0, 0, 0]; const pt = (k) => { const [lat, lng] = k.split(',').map(Number); return { lat, lng }; };
  for (const [k, g] of Object.entries(legs)) { const [a, b] = k.split('|').map(pt); const e = legMin(a, b, factor); if (!(e > 0)) continue; const i = legBin(e); sum[i] += g - e; n[i]++; }
  return sum.map((s, i) => (n[i] >= 10 ? Math.max(0, s / n[i]) : 0));
}
/** Strafpoint for en dags samlede minutter (0 = fridag, ingen straf). */
export function dayPenalty(T, o = DEFAULTS) {
  if (T <= 0) return o.emptyDay ?? 0; // tom hverdag
  const over = Math.max(0, T - o.maxDay), under = Math.max(0, o.minDay - T);
  return (o.dayFix ?? 0) + over * (o.overW ?? 10) + over * over * (o.overQ ?? 0.2) + under * (o.underW ?? 0.02); // over målet straffes hårdt; korte dage kun i fri tilstand (FREE.underW)
}
/** Dagens samlede straf: kørsel betales særskilt; her længde + "tidlighed" (arbejde senere i perioden koster lidt, så alt rykker frem mod startdatoen). */
const dayCost = (dy, work, drive, o) => (dy.tail ? (work + drive > 0 ? Math.max(0, work + drive - o.maxDay) * (o.overW ?? 10) : 0) : dayPenalty(work + drive, o)) + (o.early ?? 0) * work * dy.idx + (dy.fri && work + drive > 0 ? (o.friFix ?? 0) + Math.max(0, work + drive - (o.friMax ?? 420)) * (o.friW ?? 0) : 0);
/** Hvor mange dage kunden allerede er flyttet af tidligere optimeringer (a.optBase = { orig, at }); 0 hvis aftalens dato er ændret siden. */
export function movedSoFar(a, from = null) { // from: kundens næste gang, når den ikke følger aftalens rytme (se realign)
  const b = a.optBase; if (!b?.orig || b.at !== a.anchorDate || !a.intervalWeeks) return 0;
  const step = a.intervalWeeks * 7; let x = ((D.diffDays(b.orig, from || b.at) % step) + step) % step; if (x > step / 2) x -= step; return x;
}
/** Næste rytmedato ≥ fromIso for en aftale (uden sæson). */
function nextRhythm(a, fromIso) { const step = a.intervalWeeks * 7; const k = Math.max(0, Math.ceil(D.diffDays(a.anchorDate, fromIso) / step)); return D.addDays(a.anchorDate, k * step); }
/** De første n planlagte datoer (i sæson) fra en ny ankerdato – samme antal besøg som nu, så en flytning aldrig "sparer" besøg væk.
 *  null hvis et besøg ville falde mere end `slack` dage efter perioden (fx skubbet ud af sæsonen). */
/** Strukturen beregnes på normale uger: kun weekend er lukket (helligdage/ferie flyttes som altid, når besøgene dannes). */
const wkday = (d) => { const w = D.weekday(d); return w === 5 ? D.addDays(d, 2) : w === 6 ? D.addDays(d, 1) : d; };
const isOff = (d) => D.weekday(d) >= 5;
function occN(a, anchor, n, end, slack, wrap = (p) => p, land = (x, r) => wkday(r)) {
  const out = []; const step = a.intervalWeeks * 7; const lim = D.addDays(end, slack);
  for (let r = anchor, g = 0; out.length < n && g < 400; r = D.addDays(r, step), g++) { if (!D.inSeason(a, r)) continue; const p = land(a, r); if (p > lim) return null; out.push(wrap(p)); }
  return out.length === n ? out : null;
}
/** Motordage, der i kalenderen er en fredag. Kun til den første lukkedag rykker ugedagene (transportbåndet): derefter er det andre kunder, der rammer fredag. */
function fridays(dates, closed, all) { const out = []; for (const d of dates) { const p = D.plannedFor(d, closed); if (!all && D.weekday(p) !== D.weekday(d)) break; if (D.weekday(p) === 4) out.push(d); } return out; }
/**
 * Byg problemet ud fra databasen. start = første dag (mandag) der må ændres.
 * Returnerer { pts, dates, items, fixed, routes, opts }.
 */
export function buildProblem(db, opts = {}) {
  const o = { ...DEFAULTS, ...opts }; const free = o.mode === 'free'; const closed = db.closedDays || [];
  // Lukkedage (#109): motoren regner i "rytmerum" (hverdage). Med transportbåndet (appens standard) kører den k-te hverdag på den
  // k-te åbne dag – samme besøg pr. dag, kun datoen rykker – så alt, der dannes ud fra rytmen, ligger rigtigt. Et LÅST besøg – ekstra
  // enkeltbesøg (D.manualVisit) eller flyttet i hånden "kun denne gang" (D.handMoved) – har derimod en faktisk dato, som er Jims valg;
  // den føres tilbage med båndets egen inverse (D.rhythmFor; før båndets start bruges datoen som den er). Ligger et låst besøg på en
  // lukkedag/weekend, deler det ikke dag med nogen motordag: det holdes ude af motoren (appens dagsskøn tæller det på sin egen dato).
  // Uden båndet ignoreres lukkedage bevidst (en engangsferie må ikke flytte kunder permanent). shiftFrom i opts holder
  // beregnings-workeren i takt med appen.
  if ('shiftFrom' in o) D.setHolidayShift(o.shiftFrom);
  // o.start = den valgte kalenderdato; start = motorens første dag i rytmerum (tidligere end o.start, når båndet er bagud efter lukkede dage)
  const start = D.rhythmStart(o.start, closed); const H = Math.max(28, Math.round(o.horizonDays / 28) * 28); const end = D.addDays(start, H - 1);
  const conv = !!D.holidayShiftFrom(); const invMemo = new Map();
  const inv = (p) => { if (!conv) return p; let r = invMemo.get(p); if (r === undefined) { r = D.rhythmFor(p, closed); invMemo.set(p, r); } return r; }; // faktisk dato → motorens hverdag
  // ring: efter slutningen → starten (H er hele uger, så ugedagen bevares). Fri tilstand: lineær (som den rigtige kalender) – besøg efter
  // slutningen lander på "hale-dage", der kun tæller kørsel/overtid; ellers ville ringen fylde de første dage med besøg, der i virkeligheden kommer efter perioden.
  const wrap = free && o.linear !== false ? (p) => p : (p) => { while (p > end) p = D.addDays(p, -H); return p; };
  const ign = new Set(o.ignoreRouteIds || []); const excl = new Set([...(o.excludeRouteIds || []), ...ign]);
  const addrById = new Map(db.addresses.map((a) => [a.id, a]));
  const pts = [o.startPoint?.lat != null ? o.startPoint : null]; const ptIdx = new Map();
  const ptOf = (addressId) => { const a = addrById.get(addressId); if (a?.lat == null) return -1; if (!ptIdx.has(addressId)) { ptIdx.set(addressId, pts.length); pts.push({ lat: a.lat, lng: a.lng }); } return ptIdx.get(addressId); };
  // Rutens dage = de dage ruten faktisk har planlagte besøg i kalenderen (rutens egen dato/rytme kun hvis den ingen besøg har)
  const visDays = new Map(); const hi = D.addDays(end, o.windowFwd);
  const locked = (v) => v.manual || D.handMoved(v) || D.heldVisit(v, closed); const offDay = (v) => conv && locked(v) && D.isClosedDay(v.plannedDate, closed); // låst besøg på lukkedag/weekend
  const rd = (v) => (locked(v) ? inv(v.plannedDate) : wkday(v.rhythmDate || v.plannedDate)); // rytmedagen (uden helligdagsflytning); låst besøg: se inv
  // kunder med bestemte ugedage: gangen ligger på den motordag, der svarer til den dato, kalenderen giver den (D.plannedOn)
  const wish = new Map(); for (const c of db.customers || []) { const d = D.wishDays(c); if (d) wish.set(c.id, d); }
  const land = (a, r) => { const days = wish.get(a.customerId); return days ? wkday(inv(D.plannedOn(r, { days, weeks: a.intervalWeeks, min: o.start }, closed))) : wkday(r); }; const weeksOf = new Map(db.agreements.map((a) => [a.id, a.intervalWeeks]));
  // en gang, som udjævningen har skubbet fra før startdatoen til efter den: den ligger fast på sin dag (og røres ikke af applyRouteMoves). Forslaget gælder fra kundens næste gang
  const carried = (v) => v.status === 'planlagt' && !locked(v) && v.plannedDate >= o.start && rd(v) < start; const on = (v) => (carried(v) ? inv(v.plannedDate) : !locked(v) && wish.has(v.customerId) ? land({ customerId: v.customerId, intervalWeeks: weeksOf.get(v.agreementId) }, v.rhythmDate || v.plannedDate) : rd(v)); // dagen, besøget faktisk ligger på
  // … og den må ikke få kundens næste gang oven i sig: et forslag lægger den tidligst et halvt interval efter den faste gang (eller så tæt, som den allerede ligger) og aldrig samme dag
  const last = new Map(); for (const v of db.visits) if (v.agreementId && carried(v) && !(last.get(v.agreementId) > on(v))) last.set(v.agreementId, on(v));
  const tooSoon = (a, d, next) => { if (d < start) return true; const c = last.get(a.id); return !!c && D.diffDays(c, land(a, d)) < Math.max(1, Math.min(a.intervalWeeks * 3.5, D.diffDays(c, land(a, next)))); }; // next = kundens næste gang uden flytning
  for (const v of db.visits) { if (!v.routeId || !(v.status === 'planlagt' || v.status === 'udsat')) continue; const d = rd(v); if (d < D.addDays(start, -o.windowBack) || d > hi) continue; if (!visDays.has(v.routeId)) visDays.set(v.routeId, new Set()); visDays.get(v.routeId).add(d); }
  // ruteflytning gælder en "rutedag" = rutens kunder med samme dag i rutens rytme (nøgle `${ruteId}@${dag i rytmen}`)
  const shifts = o.routeShifts || {}; const BASE = '2000-01-03';
  const cls = (r, d) => { const P = r.intervalWeeks * 7; return ((D.diffDays(BASE, d) % P) + P) % P; };
  const shiftOf = (r, d) => shifts[r.id + '@' + cls(r, d)] || 0;
  for (const r of db.routes) if (visDays.has(r.id) && r.intervalWeeks) visDays.set(r.id, new Set([...visDays.get(r.id)].map((d) => D.addDays(d, shiftOf(r, d)))));
  const routes = db.routes.filter((r) => r.intervalWeeks && (visDays.has(r.id) || (r.anchorDate && !r.anchorUnknown)));
  const runsOn = (r, d) => (visDays.has(r.id) ? visDays.get(r.id).has(d) : D.routeRuns(r, d));
  const nextRun = (r, from) => (visDays.has(r.id) ? [...visDays.get(r.id)].filter((d) => d >= from).sort()[0] || null : D.nextRouteDate(r, from));
  const firstPlanned = (a) => db.visits.filter((x) => x.agreementId === a.id && x.status === 'planlagt' && !x.manual && x.plannedDate >= o.start && !carried(x)).sort((x, y) => (x.plannedDate < y.plannedDate ? -1 : 1))[0];
  const routeById = new Map(routes.map((r) => [r.id, r]));
  // flytbare: aktive faste aftaler på en ikke-udelukket rute, med koordinater
  const groups = new Map(); const skipped = [];
  // en aftale med et kommende besøg, der er flyttet i hånden, flyttes ikke: Gennemfør genskaber hele serien og ville slette Jims valg
  const pinnedAg = new Set(db.visits.filter((v) => (v.status === 'planlagt' || v.status === 'udsat') && v.plannedDate >= o.start && !v.manual && (D.handMoved(v) || D.heldVisit(v, closed))).map((v) => v.agreementId));
  for (const a of db.agreements) {
    const why = !a.active ? 'aftalen er ikke aktiv' : !a.intervalWeeks ? 'ikke fast interval' : !a.routeId && !free ? 'ikke på en fast rute' : ign.has(a.routeId) ? 'ruten udføres af en anden og tæller ikke med' : excl.has(a.routeId) ? 'ruten er sat til "flyttes ikke"'
      : !free && !routeById.has(a.routeId) ? 'ruten mangler dato/interval' : pinnedAg.has(a.id) ? 'har et besøg, der er flyttet i hånden – det bevares, så kunden flyttes ikke' : null;
    if (why) { skipped.push({ agreementId: a.id, addressId: a.addressId, customerId: a.customerId, routeId: a.routeId, why }); continue; }
    // samme adresse + rute + samme næste dato flyttes samlet; aftaler med forskellige datoer flyttes hver for sig
    const fp = firstPlanned(a); const k = a.addressId + '|' + (free ? '' : a.routeId) + '|' + (fp ? rd(fp) : nextRhythm(a, start)); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(a);
  }
  const movable = new Set([...groups.values()].flat().map((a) => a.id));
  const live = (v) => (v.status === 'planlagt' || v.status === 'udsat') && !offDay(v) && on(v) >= start && on(v) <= end;
  const isMovableVisit = (v) => movable.has(v.agreementId) && !locked(v) && !carried(v) && v.status === 'planlagt';
  const fixed = db.visits.filter((v) => live(v) && !isMovableVisit(v) && !ign.has(v.routeId)).map((v) => ({ date: on(v), pt: ptOf(v.addressId), min: (v.durationMin ?? 15) + (o.stopMin || 0), visitId: v.id }));
  const later = new Map(); for (const v of db.visits) if (isMovableVisit(v) && v.plannedDate >= o.start) { if (!later.has(v.agreementId)) later.set(v.agreementId, []); later.get(v.agreementId).push(rd(v)); }
  const items = [];
  for (const [key, ags] of groups) {
    const pt = ptOf(ags[0].addressId); const from = routeById.get(ags[0].routeId); const addressId = ags[0].addressId;
    const mk = (date, a) => ({ date, min: (a.durationMin ?? 15) + (free ? 0 : (o.stopMin || 0)), pt, addressId });
    const merge = (occ) => { if (!free) return occ; const m = new Map(); for (const c of occ) { const x = m.get(c.date); if (x) x.min += c.min; else m.set(c.date, { ...c, min: c.min + (o.stopMin || 0) }); } return [...m.values()]; };
    // reference = kundens næste planlagte besøg (ellers næste rytmedato)
    const d0 = new Map(ags.map((a) => { const v = firstPlanned(a);
      return [a.id, v ? rd(v) : wkday(nextRhythm(a, start))]; }));
    // Starter beregningen før den dato, den forrige plan gjaldt fra, er kundens næste besøg en rest fra planen før og passer ikke med de følgende. Hele forslaget
    // regnes fra det næste besøg, så også en kunde, der ikke flyttes, skal have sine senere gange dannet derfra (finalMoves) – ellers har kalenderen mere, end motoren har talt.
    const off = ags.filter((a) => (later.get(a.id) || []).some((d) => D.diffDays(d0.get(a.id), d) % (a.intervalWeeks * 7))); const realign = off.length > 0; const moved = (a) => (off.includes(a) ? movedSoFar(a, d0.get(a.id)) : movedSoFar(a));
    const soon = (anchors) => ags.some((a) => tooSoon(a, anchors.get(a.id), d0.get(a.id)));
    const ref = [...d0.values()].sort()[0]; const sh = from && !free ? shiftOf(from, ref) : 0; const rcls = from ? from.id + '@' + cls(from, ref) : null;
    // nuværende besøg (flyttes ruten i fase 1, følger kunden med)
    // antal besøg i perioden (normale uger, i sæson) – samme antal for alle muligheder
    const nOf = new Map(ags.map((a) => { let n = 0; for (let r = d0.get(a.id); r <= end; r = D.addDays(r, a.intervalWeeks * 7)) if (D.inSeason(a, r)) n++; return [a.id, n]; }));
    const occFor = (a, anchor, slack = o.windowFwd) => occN(a, anchor, nOf.get(a.id), end, slack, wrap, land); const can = (anchors) => ags.every((a) => !wish.has(a.customerId) || land(a, anchors.get(a.id)) === anchors.get(a.id)); // kun til kundens egne dage
    const cur = merge(ags.flatMap((a) => (occFor(a, D.addDays(d0.get(a.id), sh)) || occN(a, D.addDays(d0.get(a.id), sh), nOf.get(a.id), end, 400, wrap, land) || []).map((d) => mk(d, a))));
    const cands = []; const why = [];
    if (pt < 0) { items.push({ key, agreementIds: ags.map((a) => a.id), addressId, customerId: ags[0].customerId, routeId: ags[0].routeId, rcls, pt, ref, d0, nOf, curShift: sh, cur, cands, why, ...(realign ? { realign } : {}), whyAll: 'adressen mangler koordinater (Admin → Manglende koordinater)' }); continue; }
    if (o.mode === 'free') { // fri: enhver hverdag i vinduet – ruterne er ligegyldige (nye ruter bygges bagefter ud fra kalenderen)
      const rid = null; // kun ny dato – rutetilknytningen røres ikke (nye ruter bygges bagefter ud fra kalenderen)
      // vinduet gælder fra kundens OPRINDELIGE dato: er kunden allerede flyttet af en tidligere optimering, tæller det med
      const lo = -o.windowBack - Math.min(...ags.map(moved)), hi = o.windowFwd - Math.max(...ags.map(moved));
      for (let s = lo; s <= hi; s++) {
        if (!s) continue; const anchors = new Map(ags.map((a) => [a.id, D.addDays(d0.get(a.id), s)]));
        if (soon(anchors) || [...anchors.values()].some(isOff) || !can(anchors)) continue;
        const os = ags.map((a) => occFor(a, anchors.get(a.id), Math.max(o.windowFwd, hi))); if (os.some((x) => !x)) continue;
        cands.push({ routeId: rid, shift: s, anchors, occ: merge(ags.flatMap((a, i) => os[i].map((date) => mk(date, a)))) });
      }
      // 8-ugers kunder bliver i deres omgang (ingen 'skift uge' i fri tilstand – vinduet gælder for alle)
    } else for (const r of routes) {
      if (excl.has(r.id)) { why.push({ routeId: r.id, why: ign.has(r.id) ? 'udføres af en anden' : 'sat til "flyttes ikke"' }); continue; }
      const bad = ags.find((a) => a.intervalWeeks % r.intervalWeeks); if (bad) { why.push({ routeId: r.id, why: `kundens interval (${bad.intervalWeeks} uger) passer ikke med rutens (${r.intervalWeeks} uger)` }); continue; }
      const n0 = cands.length;
      for (let s = -o.windowBack; s <= o.windowFwd; s++) {
        if (s === sh) continue; // samme dato giver ingen gevinst
        const anchors = new Map(ags.map((a) => [a.id, D.addDays(d0.get(a.id), s)]));
        // egen rute: må lægges på enhver arbejdsdag i vinduet (også dage uden ruter); andre ruter: kun deres dage
        if (soon(anchors) || [...anchors.values()].some((d) => (r.id !== from.id && !runsOn(r, d)) || isOff(d)) || !can(anchors)) continue;
        const os = ags.map((a) => occFor(a, anchors.get(a.id))); if (os.some((x) => !x)) continue;
        const occ = ags.flatMap((a, i) => os[i].map((date) => mk(date, a)));
        cands.push({ routeId: r.id, shift: s, anchors, occ });
      }
      // skift uge: kundens interval er mindst 2 × rutens → læg kunden på en anden af rutens omgange (én gang tidligere/senere)
      const m = Math.min(...ags.map((a) => a.intervalWeeks / r.intervalWeeks));
      if (o.phase && o.phase !== 'off' && m >= 2) for (let j = 1; j < m; j++) for (let s = -o.windowBack; s <= o.windowFwd; s++) {
        const P = s + j * 7 * r.intervalWeeks; const anchors = new Map();
        for (const a of ags) { const Id = a.intervalWeeks * 7; const later = D.addDays(d0.get(a.id), P), earlier = D.addDays(later, -Id);
          const early = !tooSoon(a, earlier, d0.get(a.id)); const pick = o.phase === 'later' ? later : o.phase === 'earlier' ? (early ? earlier : null) : (early ? earlier : later);
          if (!pick) break; anchors.set(a.id, pick); }
        if (anchors.size < ags.length || soon(anchors) || [...anchors.values()].some((d) => (r.id !== from.id && !runsOn(r, d)) || isOff(d)) || !can(anchors)) continue;
        const os = ags.map((a) => occFor(a, anchors.get(a.id), o.windowFwd + P)); if (os.some((x) => !x)) continue;
        const shift = D.diffDays(ref, anchors.get(ags.find((a) => d0.get(a.id) === ref).id));
        cands.push({ routeId: r.id, shift, anchors, phase: true, occ: ags.flatMap((a, i) => os[i].map((date) => mk(date, a))) });
      }
      if (cands.length === n0 && r.id === from.id) continue;
      if (cands.length === n0 && runsOn(r, D.addDays(ref, sh))) why.push({ routeId: r.id, why: `kører samme dag (${ref}) – ingen gevinst ved kun at skifte rute` });
      else if (cands.length === n0) { const nx = nextRun(r, D.addDays(ref, -o.windowBack)); why.push({ routeId: r.id, why: `kører ikke inden for ${o.windowBack} dage før / ${o.windowFwd} dage efter ${ref}${nx ? ` (næste: ${nx})` : ''}` }); }
    }
    items.push({ key, agreementIds: ags.map((a) => a.id), addressId, customerId: ags[0].customerId, routeId: ags[0].routeId, rcls, pt, ref, d0, nOf, curShift: sh, cur, cands, why, ...(realign ? { realign } : {}) });
  }
  // Fase 1: hele rutedage som enheder – kunderne på en rute med samme dag i rytmen flyttes samme antal dage
  if (o.mode === 'routes') {
    const custItems = items.splice(0);
    for (const rc of new Set(custItems.map((it) => it.rcls))) {
      const r = routeById.get(rc.split('@')[0]);
      if (excl.has(r.id)) continue; const mine = custItems.filter((it) => it.rcls === rc); if (!mine.length) continue;
      const ags = mine.flatMap((it) => it.agreementIds.map((id) => ({ it, a: db.agreements.find((x) => x.id === id) })));
      const cands = [];
      for (let s = -o.windowBack; s <= o.windowFwd; s++) {
        if (!s) continue; const anchors = ags.map(({ it, a }) => D.addDays(it.d0.get(a.id), s));
        if (anchors.some((d, i) => tooSoon(ags[i].a, d, ags[i].it.d0.get(ags[i].a.id)) || isOff(d))) continue;
        const os = ags.map(({ it, a }, i) => occN(a, anchors[i], it.nOf.get(a.id), end, o.windowFwd, wrap, land)); if (os.some((x) => !x)) continue;
        cands.push({ routeId: r.id, shift: s, occ: ags.flatMap(({ it, a }, i) => os[i].map((date) => ({ date, min: (a.durationMin ?? 15) + (o.stopMin || 0), pt: it.pt, addressId: it.addressId }))) });
      }
      const first = mine.map((it) => it.ref).sort()[0];
      items.push({ key: rc, isRoute: true, routeId: r.id, pt: -1, ref: first, cur: mine.flatMap((it) => it.cur), cands, why: [], agreementIds: [], n: mine.length });
    }
  }
  const dates = []; for (let d = start; d <= end; d = D.addDays(d, 1)) if (!isOff(d)) dates.push(d);
  const fri = free && (o.friFix || o.friW) ? fridays(dates, closed, o.friAll) : [];
  return { pts, dates, items, fixed, routes, skipped, opts: o, start, end, fri };
}

/* ---------- Tilstand: én tur pr. dato (liste af stop {pt, min, item}) ---------- */
function makeState(P) {
  const n = P.pts.length; const f = P.opts.factor; const M = new Float32Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) M[i * n + j] = i === j ? 0 : legMin(P.pts[i], P.pts[j], f);
  const { legs, legBias } = P.opts; // Googles tider (se refine). Aldrig under skønnet: kalenderens kontrol før Gennemfør måler med skønnet, så begge mål skal holde
  if (legs) { const k = P.pts.map(ptKey); for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { const e = M[i * n + j]; if (!(e > 0)) continue; const g = legs[legKey(k[i], k[j])]; M[i * n + j] = g != null ? Math.max(e, g) : e + (legBias?.[legBin(e)] ?? 0); } }
  const dist = (i, j) => (i < 0 || j < 0 || (i === 0 && !P.pts[0]) || (j === 0 && !P.pts[0]) ? 0 : M[i * n + j]);
  const idx = new Map(P.dates.map((d, i) => [d, i])); const ix = (d) => idx.get(d) ?? Math.round(D.diffDays(P.start, d) * 5 / 7);
  const fri = new Set(P.fri); const days = new Map(P.dates.map((d) => [d, { tour: [], work: 0, drive: 0, idx: ix(d), fri: fri.has(d) }]));
  const day = (d) => { if (!days.has(d)) days.set(d, { tour: [], work: 0, drive: 0, idx: ix(d), tail: d > P.end }); return days.get(d); };
  // "huller": en tom hverdag med fulde dage lige efter (inden for gapDays hverdage) koster o.gap
  const list = [...P.dates].sort(); const pos = new Map(list.map((d, i) => [d, i])); const o = P.opts; const K = o.gapDays ?? 5; const minD = o.minDay ?? 300;
  const Tof = (d, ov) => (ov && ov.has(d) ? ov.get(d) : (days.get(d) ? days.get(d).work + days.get(d).drive : 0));
  // En dag under minimum (eller tom) koster kun noget, hvis der ligger arbejde på de næste dage, som kunne trækkes frem.
  // Tomme dage er altså i orden til sidst – når alt er taget – men ikke i første uge. Tom: o.gap. Kort: (minimum − tid) × shortW.
  const gapAt = (i, ov) => { const T = Tof(list[i], ov); if (!o.gap || T >= minD) return 0;
    let later = false; for (let j = i + 1; j <= i + K && j < list.length; j++) if (Tof(list[j], ov) > 0) { later = true; break; }
    return later ? (minD - T) * (o.shortW ?? 0.8) + o.gap : 0; }; // samme grundstraf for tom og kort dag – så én kunde aldrig 'fylder' en dag
  const affected = (dates) => { const a = new Set(); for (const d of dates) { const p = pos.get(d); if (p == null) continue; for (let j = Math.max(0, p - K); j <= p; j++) a.add(j); } return a; };
  const gapSum = (aff, ov) => { let s = 0; for (const i of aff) s += gapAt(i, ov); return s; };
  const gapAll = () => { let s = 0; for (let i = 0; i < list.length; i++) s += gapAt(i); return s; };
  return { dist, days, day, affected, gapSum, gapAll };
}
const tourLen = (S, t) => { let s = 0, prev = 0; for (const x of t) { s += S.dist(prev, x.pt); prev = x.pt; } return s + S.dist(prev, 0); };
function reorder(S, dy) { // nærmeste nabo + 2-opt fra startadressen
  const t = dy.tour; if (t.length < 2) { dy.drive = tourLen(S, t); return; }
  const ord = optimize(t.length, (i, j) => S.dist(i === t.length ? 0 : t[i].pt, j === t.length ? 0 : t[j].pt), t.length);
  dy.tour = ord.map((i) => t[i]); dy.drive = tourLen(S, dy.tour);
}
function insertCost(S, t, pt) { // billigste indsættelse
  let best = Infinity, at = 0; const m = t.length;
  for (let i = 0; i <= m; i++) { const a = i ? t[i - 1].pt : 0, b = i < m ? t[i].pt : 0; const c = S.dist(a, pt) + S.dist(pt, b) - S.dist(a, b); if (c < best) { best = c; at = i; } }
  return { cost: best, at };
}
const removeGain = (S, t, i) => { const a = i ? t[i - 1].pt : 0, b = i < t.length - 1 ? t[i + 1].pt : 0; return S.dist(a, t[i].pt) + S.dist(t[i].pt, b) - S.dist(a, b); };
const total = (dy) => dy.work + dy.drive;

/** Pris for afstanden til kundens næste planlagte besøg: pr. kalenderdag, og dyrere senere end tidligere. */
const distCost = (shift, o) => (shift < 0 ? -shift * (o.earlierW ?? 0) : shift * (o.laterW ?? 0));
/** Samlet strafværdi for alle dage. */
function objective(S, o) { let s = S.gapAll(); for (const dy of S.days.values()) s += dy.drive + dayCost(dy, dy.work, dy.drive, o); return s; }

/**
 * Optimér. Returnerer { moves, before, after } – intet i databasen ændres.
 * moves: [{ key, agreementIds, addressId, customerId, fromRoute, toRoute, shift, anchors{agId:dato}, fromDate, toDate, gain }]
 * before/after: { perDate: {dato: {work, drive, n}}, drive, over, under, objective }
 */
export function runOptimizer(P, { seed = 1, now = () => Date.now() } = {}) {
  const o = P.opts; const S = makeState(P); const free = o.mode === 'free';
  for (const x of P.fixed) { const dy = S.day(x.date); dy.tour.push({ pt: x.pt, min: x.min, item: null }); dy.work += x.min; }
  const choice = new Map(); // item.key → kandidat (ingen = bliver)
  for (const it of P.items) for (const c of it.cur) { const dy = S.day(c.date); dy.tour.push({ pt: c.pt, min: c.min, item: it.key }); dy.work += c.min; }
  for (const dy of S.days.values()) reorder(S, dy);
  const before = summary(S, o);
  const warm = new Map(o.init || []); // start fra et tidligere forslag (key → forskydning) i stedet for fra kalenderen
  let rnd = seed >>> 0 || 1; const rand = () => ((rnd = (rnd * 1664525 + 1013904223) >>> 0) / 4294967296);
  /** Fjern alle stop for nøglerne (husk positioner, så genindsættelse giver præcis samme ture). */
  const itemByKey = new Map(P.items.map((it) => [it.key, it]));
  const removeKeys = (keys) => { const removed = []; let delta = 0;
    // kun de dage nøglerne ligger på (kendt fra valget) – ikke alle periodens dage
    const dset = new Set(); for (const k of keys) { const it = itemByKey.get(k); if (it) for (const c of (choice.get(k)?.occ || it.cur)) dset.add(c.date); }
    const ds = [...dset]; const aff = o.gap ? S.affected(ds) : null; const g0 = aff ? S.gapSum(aff) : 0;
    for (const d of ds) { const dy = S.days.get(d); if (!dy) continue; for (let i = dy.tour.length - 1; i >= 0; i--) if (keys.has(dy.tour[i].item)) {
      const b = dy.drive + dayCost(dy, dy.work, dy.drive, o); const g = removeGain(S, dy.tour, i); const [x] = dy.tour.splice(i, 1);
      dy.drive -= g; dy.work -= x.min; removed.push({ d, i, x, g }); delta += dy.drive + dayCost(dy, dy.work, dy.drive, o) - b; } }
    if (aff) delta += S.gapSum(aff) - g0;
    return { removed, delta }; };
  const restore = (removed) => { for (const r of [...removed].reverse()) { const dy = S.days.get(r.d); dy.tour.splice(r.i, 0, r.x); dy.drive += r.g; dy.work += r.x.min; } };
  const costOf = (occ, bound = Infinity, distinct = false) => { // indsæt midlertidigt pr. dato (billigste indsættelse, ét stop ad gangen) og fjern igen
    if (distinct && !o.gap) { let s = 0; // hurtig vej: højst ét stop pr. dato (fri tilstand) – stop tidligt, når det allerede er dyrere end det bedste
      for (const c of occ) { const dy = S.day(c.date); const x = insertCost(S, dy.tour, c.pt); s += x.cost + dayCost(dy, dy.work + c.min, dy.drive + x.cost, o) - dayCost(dy, dy.work, dy.drive, o); if (s > bound) return Infinity; }
      return s; }
    const byDate = new Map(); for (const c of occ) byDate.set(c.date, [...(byDate.get(c.date) || []), c]);
    let s = 0; const ov = new Map(); for (const [d, cs] of byDate) { const dy = S.day(d); let ic = 0, min = 0; const added = [];
      for (const c of cs) { const x = insertCost(S, dy.tour, c.pt); const e = { pt: c.pt, min: c.min, item: '~' }; dy.tour.splice(x.at, 0, e); added.push(e); ic += x.cost; min += c.min; }
      dy.tour = dy.tour.filter((e) => !added.includes(e));
      s += ic + dayCost(dy, dy.work + min, dy.drive + ic, o) - dayCost(dy, dy.work, dy.drive, o); ov.set(d, dy.work + min + dy.drive + ic); }
    if (o.gap) { const aff = S.affected([...ov.keys()]); s += S.gapSum(aff, ov) - S.gapSum(aff); }
    return s; };
  const place = (key, occ) => { for (const c of occ) { const dy = S.day(c.date); const { cost, at } = insertCost(S, dy.tour, c.pt); dy.tour.splice(at, 0, { pt: c.pt, min: c.min, item: key }); dy.drive += cost; dy.work += c.min; } };
  for (const it of P.items) { const c = warm.has(it.key) && it.cands.find((x) => x.shift === warm.get(it.key)); if (c) { removeKeys(new Set([it.key])); place(it.key, c.occ); choice.set(it.key, c); } }
  // naboer (≤ nearMin minutters kørsel) – til samlede flytninger, så en hel klynge kan skifte dag
  const nearMin = o.nearMin ?? 6; const nb = new Map();
  if (!P.items.some((x) => x.isRoute)) for (const a of P.items) { if (a.pt < 0 || !a.cands.length) continue;
    nb.set(a.key, P.items.filter((b) => b !== a && b.pt >= 0 && b.cands.length && S.dist(a.pt, b.pt) <= nearMin)); }
  /** Fast pris for et valg: flytning (+ ekstra for at skifte uge, da kunden én gang får kortere/længere interval). */
  const extra = (it, c) => (c ? (it.isRoute ? o.routeMoveCost : o.moveCost) + (c.phase ? o.phaseCost ?? 0 : 0) + distCost(c.shift, o) : 0);
  const curOcc = (x) => (choice.get(x.key)?.occ || x.cur); const sig = (x) => curOcc(x).map((c) => c.date).sort().join();
  let pass = 0;
  const greedy = (ms, only = null) => { const t0 = now(); let improved = true, p = 0;
  const candsOf = (it) => (only ? it.cands.filter(only) : it.cands);
  while (improved && p < 30 && now() - t0 < ms) {
    improved = false; p++; pass++;
    const order = P.items.filter((it) => candsOf(it).length).map((it) => [rand(), it]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    for (const it of order) {
      if (now() - t0 > ms) break;
      const { removed, delta } = removeKeys(new Set([it.key]));
      const stay = -delta; // tilbage som før = ophæver fjernelsen
      const curChoice = choice.get(it.key) || null; const e0 = extra(it, curChoice);
      let best = { c: curChoice, cost: stay };
      if (curChoice) { const back = costOf(it.cur) - e0; if (back < best.cost - 1e-6) best = { c: null, cost: back }; }
      for (const c of candsOf(it)) { if (c === curChoice) continue; const cost = costOf(c.occ) + extra(it, c) - e0; if (cost < best.cost - 1e-6) best = { c, cost }; }
      if (best.c === curChoice) { restore(removed); continue; }
      place(it.key, best.c ? best.c.occ : it.cur);
      if (best.c) choice.set(it.key, best.c); else choice.delete(it.key);
      improved = true;
    }
    // samlede flytninger: kunden + naboer med samme dage flyttes til samme rute og dato
    for (const it of order) {
      if (now() - t0 > ms) break;
      const G = (nb.get(it.key) || []).filter((x) => sig(x) === sig(it)); if (!G.length) continue;
      let best = null; // den bedste samlede flytning (ikke bare den første, der hjælper)
      for (const c of candsOf(it)) {
        if (choice.get(it.key) === c) continue; const tgt = D.addDays(it.ref, c.shift);
        const members = [[it, c], ...G.map((x) => [x, candsOf(x).find((k) => (free || k.routeId === c.routeId) && !k.phase === !c.phase && D.addDays(x.ref, k.shift) === tgt)]).filter(([x, k]) => k && choice.get(x.key) !== k)];
        if (members.length < 2) continue;
        const { removed, delta } = removeKeys(new Set(members.map(([x]) => x.key)));
        const gain = -delta - (costOf(members.flatMap(([, k]) => k.occ)) + members.reduce((a, [x, k]) => a + extra(x, k) - extra(x, choice.get(x.key)), 0));
        restore(removed);
        if (gain > 1e-6 && (!best || gain > best.gain)) best = { gain, members };
      }
      if (best) { removeKeys(new Set(best.members.map(([x]) => x.key))); for (const [x, k] of best.members) { place(x.key, k.occ); choice.set(x.key, k); } improved = true; }
    }
    for (const dy of S.days.values()) reorder(S, dy);
  }
  };
  // Først kun "skift uge" på samme rute og ugedag (koster ingen ekstra kørsel) – så fordeles 8-ugers kunderne på rutens omgange,
  // før kunderne spredes ud på andre dage/ruter (ellers låser den hurtige søgning sig fast i dyrere løsninger).
  if (P.items.some((it) => it.cands.some((c) => c.phase))) greedy(o.timeMs / 3, (c) => c.phase && c.shift % 7 === 0);
  greedy(o.timeMs);
  // Dybere søgning (simulated annealing): tager også midlertidigt dårligere skridt, så fx en fuld dag kan give plads til en hel klynge
  if (o.saMs > 0) {
    const byKey = new Map(P.items.map((it) => [it.key, it]));
    const exact = () => objective(S, o) + [...choice].reduce((a, [k, c]) => a + extra(byKey.get(k), c), 0);
    const rebuild = (ch) => { for (const dy of S.days.values()) { dy.tour = []; dy.work = 0; dy.drive = 0; }
      for (const x of P.fixed) { const dy = S.day(x.date); dy.tour.push({ pt: x.pt, min: x.min, item: null }); dy.work += x.min; }
      for (const it of P.items) for (const c of (ch.get(it.key)?.occ || it.cur)) { const dy = S.day(c.date); dy.tour.push({ pt: c.pt, min: c.min, item: it.key }); dy.work += c.min; }
      for (const dy of S.days.values()) reorder(S, dy); choice.clear(); for (const [k, v] of ch) choice.set(k, v); };
    const pool = P.items.filter((it) => it.cands.length);
    if (o.lns && pool.length) {
      // LNS ("ødelæg og genopbyg"): fjern en hel dag, en geografisk klynge eller den dyreste omvej (med naboer) og sæt kunderne ind igen,
      // hver på sin bedste dag i vinduet. Eller flyt en hel dag til en anden dato. Midlertidigt dårligere løsninger accepteres (annealing).
      const inPool = new Set(pool.map((x) => x.key));
      const near = new Map(pool.map((a) => [a.key, pool.filter((b) => b !== a).map((b) => [S.dist(a.pt, b.pt), b]).sort((x, y) => x[0] - y[0]).slice(0, 30).map((x) => x[1])]));
      const usedDates = () => { const out = []; for (const [d, dy] of S.days) if (dy.tour.some((x) => inPool.has(x.item))) out.push(d); return out; }; // ingen cache: en forældet liste gav målbart dårligere planer (vindue/bench/regress.mjs)
      const itemsOn = (d) => [...new Set((S.days.get(d)?.tour || []).map((x) => x.item).filter((k) => inPool.has(k)))].map((k) => byKey.get(k));
      const occOf = (it, c) => (c ? c.occ : it.cur);
      const insertBest = (it, forced, ban) => { let best = null, bc = Infinity, bs = Infinity;
        const all = forced !== undefined ? [forced] : [null, ...it.cands];
        const ok = ban ? all.filter((c) => !occOf(it, c).some((x) => ban.has(x.date))) : all; // luk dag: helst ikke tilbage på den lukkede dato
        for (const c of ok.length ? ok : all) { const e = extra(it, c); const v = costOf(occOf(it, c), bs - e + 6, true) + e; if (v === Infinity) continue; const vs = v + (rand() < 0.08 ? rand() * 6 : 0); if (vs < bs) { bs = vs; bc = v; best = c; } }
        if (bc === Infinity) { best = (ok.length ? ok : all)[0]; bc = costOf(occOf(it, best)) + extra(it, best); }
        place(it.key, occOf(it, best)); if (best) choice.set(it.key, best); else choice.delete(it.key); return bc; };
      const pick = (a) => a[Math.floor(rand() * a.length)];
      // Byt to dage i 4-ugers rytmen: alle kunder på den ene (også 8-ugers i den anden omgang) flyttes samlet til den anden og omvendt – eller til en tom dag.
      // Ellers sidder en fridag fast på den ugedag, den tilfældigvis landede på, fordi halvdelen af kunderne bliver tilbage.
      const dayN = (d) => D.diffDays(P.start, d); const classOf = (d) => ((dayN(d) % 28) + 28) % 28; const swapRate = o.swapRate ?? 0;
      const swap = (ds) => { const byC = new Map(); for (const d of ds) { const c = classOf(d); if (!byC.has(c)) byC.set(c, []); byC.get(c).push(d); } const a = classOf(pick(ds)); const delta = (rand() < 0.5 ? -1 : 1) * (1 + Math.floor(rand() * 4)); const b = (a + delta + 28) % 28; if (isOff(D.addDays(P.start, b))) return null;
        const its = new Map(), forced = new Map(); for (const [c, k] of [[a, delta], [b, -delta]]) for (const d of byC.get(c) || []) for (const it of itemsOn(d)) { if (its.has(it.key)) continue; its.set(it.key, it); const cs = (choice.get(it.key)?.shift ?? 0) + k; const cand = cs === 0 ? null : it.cands.find((x) => x.shift === cs); if (cand !== undefined) forced.set(it.key, cand); }
        return { its: [...its.values()], forced }; };
      const ruin = () => { const r = rand(); const ds = usedDates(); if (!ds.length) return null;
        if (rand() < swapRate) return swap(ds);
        if (r < 0.25) { let d = pick(ds); for (let k = 0; k < 2; k++) { const d2 = pick(ds); if (total(S.days.get(d2)) < total(S.days.get(d))) d = d2; } // luk en kort dag (den korteste af tre)
          const its = itemsOn(d); if (rand() < 0.5) return { its, ban: new Set([d]) };
          const d3 = ds.filter((x) => x !== d && Math.abs(D.diffDays(d, x)) <= 7 && total(S.days.get(x)) < o.maxDay * 0.8); // ompak to korte dage i nærheden
          return { its: d3.length ? [...its, ...itemsOn(pick(d3))] : its, ban: rand() < 0.5 ? new Set([d]) : null }; }
        if (r < 0.55) { const a = pick(pool); return { its: [a, ...near.get(a.key).slice(0, 3 + Math.floor(rand() * 20))] }; } // klynge
        if (r < 0.72) { let bk = null, bg = -1; // dyreste omvej (udligger) blandt seks tilfældige dage
          for (let k = 0; k < 6; k++) { const t = S.days.get(pick(ds)).tour; for (let i = 0; i < t.length; i++) { if (!inPool.has(t[i].item)) continue; const g = removeGain(S, t, i) / Math.sqrt(1 + t[i].min / 30); if (g > bg) { bg = g; bk = t[i].item; } } }
          if (!bk) return null; const a = byKey.get(bk); return { its: [a, ...near.get(a.key).slice(0, 1 + Math.floor(rand() * 8))] }; }
        // hel dag flyttes: alle kunder på dagen får samme forskydning – helst over på en nærliggende dag med plads (to halve dage → én)
        const d = pick(ds); const T0d = total(S.days.get(d));
        const room = ds.filter((x) => x !== d && Math.abs(D.diffDays(d, x)) <= 10 && total(S.days.get(x)) + T0d * 0.8 <= o.maxDay + 20);
        const delta = room.length && rand() < 0.6 ? D.diffDays(d, pick(room)) : (rand() < 0.65 ? -1 : 1) * (1 + Math.floor(rand() * 5));
        const its = itemsOn(d); const forced = new Map();
        for (const it of its) { const cs = (choice.get(it.key)?.shift ?? 0) + delta; const c = cs === 0 ? null : it.cands.find((k) => k.shift === cs); if (c !== undefined) forced.set(it.key, c); }
        return { its, forced }; };
      let obj = exact(), best = obj, bestCh = new Map(choice); const t1 = now(); const T0 = o.lnsT0 ?? 8; let tRe = now(); let nIt = 0;
      while (now() - t1 < o.saMs) {
        const T = T0 * Math.pow(0.02, (now() - t1) / o.saMs);
        const R = ruin(); nIt++; if (!R || !R.its.length) continue;
        const its = [...new Set(R.its)]; const keys = new Set(its.map((x) => x.key)); const old = new Map(its.map((x) => [x.key, choice.get(x.key) || null]));
        const { removed, delta } = removeKeys(keys); let d = delta; for (const x of its) { d -= extra(x, old.get(x.key)); choice.delete(x.key); }
        const order = its.map((x) => [R.forced?.has(x.key) ? -1 : rand(), x]).sort((a, b) => a[0] - b[0]).map((y) => y[1]);
        for (const x of order) d += insertBest(x, R.forced?.has(x.key) ? R.forced.get(x.key) : undefined, R.ban);
        if (d < -1e-9 || rand() < Math.exp(-d / T)) { obj += d; if (obj < best - 1e-6) { best = obj; bestCh = new Map(choice); } }
        else { removeKeys(keys); restore(removed); for (const [k, c] of old) { if (c) choice.set(k, c); else choice.delete(k); } }
        if (now() - tRe > 1500) { tRe = now(); for (const dy of S.days.values()) reorder(S, dy); obj = exact(); if (obj < best - 1e-6) { best = obj; bestCh = new Map(choice); } }
      }
      if (o.debug) o.debug.lnsIter = (o.debug.lnsIter || 0) + nIt;
      rebuild(bestCh); greedy(o.timeMs);
    } else {
    let obj = exact(), best = obj, bestCh = new Map(choice); const t1 = now(); const T0 = o.saT0 ?? 15; let iter = 0;
    // overRamp: overtid er først billig og bliver gradvist hård (første del af tiden) – så søgningen kan finde kort kørsel og derefter rette dagene ind under maksimum
    const W = o.overW ?? 10, Q = o.overQ ?? 0.2, ramp = o.overRamp ? o.saMs * o.overRamp : 0; let ramping = ramp > 0;
    const setW = (f) => { o.overW = W * f; o.overQ = Q * f; };
    if (ramping) { setW(0.002); obj = exact(); best = Infinity; }
    while (pool.length && now() - t1 < o.saMs) {
      const el = now() - t1; const T = T0 * Math.pow(0.02, el / o.saMs);
      if (ramping && iter % 500 === 0) { if (el >= ramp) { ramping = false; setW(1); obj = exact(); best = obj; bestCh = new Map(choice); } else { setW(Math.max(0.002, (el / ramp) ** 2)); obj = exact(); } }
      const it = pool[Math.floor(rand() * pool.length)]; const cc = choice.get(it.key) || null;
      const opts = cc ? [null, ...it.cands.filter((c) => c !== cc)] : it.cands; const c = opts[Math.floor(rand() * opts.length)];
      const members = [[it, c]];
      if (rand() < 0.4) { const sg = sig(it); const tgt = c ? D.addDays(it.ref, c.shift) : null;
        for (const x of nb.get(it.key) || []) { if (sig(x) !== sg) continue; const k = c ? x.cands.find((y) => (free || y.routeId === c.routeId) && !y.phase === !c.phase && D.addDays(x.ref, y.shift) === tgt) : null;
          if (c ? k && choice.get(x.key) !== k : choice.get(x.key)) members.push([x, k || null]); } }
      const { removed, delta } = removeKeys(new Set(members.map(([x]) => x.key)));
      const mcd = members.reduce((a, [x, k]) => a + extra(x, k) - extra(x, choice.get(x.key)), 0);
      const d = delta + costOf(members.flatMap(([x, k]) => (k ? k.occ : x.cur))) + mcd;
      if (d < 0 || rand() < Math.exp(-d / T)) {
        for (const [x, k] of members) { place(x.key, k ? k.occ : x.cur); if (k) choice.set(x.key, k); else choice.delete(x.key); }
        obj += d; if (!ramping && obj < best - 1e-6) { best = obj; bestCh = new Map(choice); }
      } else restore(removed);
      if (++iter % 2000 === 0) { for (const dy of S.days.values()) reorder(S, dy); obj = exact(); if (!ramping && obj < best - 1e-6) { best = obj; bestCh = new Map(choice); } }
    }
    if (ramp) { setW(1); if (ramping) bestCh = new Map(choice); } // tiden løb ud under optrapningen: tag den nuværende og lad greedy rette op
    rebuild(bestCh); greedy(o.timeMs);
    }
  }
  const after = summary(S, o);
  const moves = P.items.filter((it) => choice.has(it.key)).map((it) => { const c = choice.get(it.key);
    return { key: it.key, isRoute: !!it.isRoute, n: it.n, phase: !!c.phase, agreementIds: it.agreementIds, addressId: it.addressId, customerId: it.customerId, fromRoute: it.routeId, toRoute: c.routeId, shift: c.shift,
      anchors: c.anchors ? Object.fromEntries(c.anchors) : null, fromDate: it.ref, toDate: D.addDays(it.ref, c.shift), fromDates: it.cur.map((x) => x.date), toDates: c.occ.map((x) => x.date) }; });
  return { moves, before, after, passes: pass };
}
function summary(S, o) {
  const perDate = {}; let drive = 0, over = 0, under = 0, work = 0;
  for (const [d, dy] of [...S.days].sort((a, b) => (a[0] < b[0] ? -1 : 1))) { if (!dy.tour.length) continue; const T = total(dy);
    perDate[d] = { work: Math.round(dy.work), drive: Math.round(dy.drive), n: dy.tour.length }; drive += dy.drive; work += dy.work;
    over += Math.max(0, T - o.maxDay); under += Math.max(0, o.minDay - T); }
  return { perDate, drive: Math.round(drive), work: Math.round(work), over: Math.round(over), under: Math.round(under), objective: Math.round(objective(S, o)) };
}

/** Evaluér en delmængde af flytningerne (når brugeren fjerner nogle): dagstal med kun de valgte flytninger. */
export function evaluate(P, moves) {
  const o = P.opts; const S = makeState(P); const chosen = new Map(moves.map((m) => [m.key, m]));
  for (const x of P.fixed) { const dy = S.day(x.date); dy.tour.push({ pt: x.pt, min: x.min, item: null }); dy.work += x.min; }
  for (const it of P.items) { const m = chosen.get(it.key); const c = m && it.cands.find((k) => k.routeId === m.toRoute && k.shift === m.shift);
    for (const x of c ? c.occ : it.cur) { const dy = S.day(x.date); dy.tour.push({ pt: x.pt, min: x.min, item: it.key }); dy.work += x.min; } }
  for (const dy of S.days.values()) reorder(S, dy);
  return summary(S, o);
}

/** Kvittering for det forslag, der er valgt lige nu: hvor mange dage er målt med Google, og hvor mange er over maks.? googleMin(dato) → minutter eller null (ikke målt). */
export function googleReceipt(P, ev, googleMin) {
  const out = { days: 0, missing: 0, over: 0, drive: 0 };
  for (const [d, x] of Object.entries(ev.perDate)) { if (d > P.end) continue; out.days++; const g = googleMin(d); if (g == null) { out.missing++; continue; } out.drive += g; if (x.work + g > P.opts.maxDay + 0.5) out.over++; }
  return out;
}
/** Dagens forskellige stop (ét pr. sted), eller null, hvis bare ét besøg hverken har koordinater eller adresse: så ville en måling kun dække en del af dagen. */
export function distinctStops(stops, pointOf) {
  const out = new Map(); for (const x of stops) { const p = pointOf(x); const k = ptKey(p) || p?.street?.trim(); if (!k) return null; out.set(k, p); }
  return [...out.values()];
}
/** Alle dages stop på én gang: dato → stop (som dayStops). */
export function stopsByDate(P, moves) {
  const chosen = new Map(moves.map((m) => [m.key, m])); const out = new Map(); const add = (d, x) => { if (!out.has(d)) out.set(d, []); out.get(d).push(x); };
  for (const x of P.fixed) add(x.date, { visitId: x.visitId, min: x.min });
  for (const it of P.items) { const m = chosen.get(it.key); const c = m && it.cands.find((k) => k.routeId === m.toRoute && k.shift === m.shift); for (const x of c ? c.occ : it.cur) add(x.date, { addressId: x.addressId, min: x.min }); }
  return out;
}
/** Stoppene (adresse-id'er og minutter) på en dato efter de valgte flytninger – bruges til kontrol med Google. */
export function dayStops(P, moves, date) {
  const chosen = new Map(moves.map((m) => [m.key, m])); const out = [];
  for (const x of P.fixed) if (x.date === date) out.push({ visitId: x.visitId, min: x.min });
  for (const it of P.items) { const m = chosen.get(it.key); const c = m && it.cands.find((k) => k.routeId === m.toRoute && k.shift === m.shift);
    for (const x of c ? c.occ : it.cur) if (x.date === date) out.push({ addressId: x.addressId, min: x.min }); }
  return out;
}

/**
 * Hvorfor (ikke) flyttet? For hver af kundens adresser: årsag hvis den ikke kan flyttes, ellers hver mulig flytning
 * med ændring i samlet strafværdi (negativ = bedre) og timerne på dagene før/efter – målt oven på de valgte flytninger.
 */
export function explain(P, moves, customerId) {
  const base = evaluate(P, moves); const T = (x) => (x ? x.work + x.drive : 0); const out = [];
  for (const s of P.skipped.filter((x) => x.customerId === customerId)) out.push({ addressId: s.addressId, routeId: s.routeId, why: s.why });
  for (const it of P.items.filter((x) => x.customerId === customerId)) {
    if (it.whyAll) { out.push({ addressId: it.addressId, routeId: it.routeId, why: it.whyAll }); continue; }
    const others = moves.filter((m) => m.key !== it.key); const mine = moves.find((m) => m.key === it.key);
    const stay = mine ? evaluate(P, others) : base;
    const opts = it.cands.map((c) => { const ev = mine && mine.toRoute === c.routeId && mine.shift === c.shift ? base : evaluate(P, [...others, { key: it.key, toRoute: c.routeId, shift: c.shift }]);
      const days = [...new Set([...it.cur.map((x) => x.date), ...c.occ.map((x) => x.date)])].sort().map((d) => ({ d, before: T(stay.perDate[d]), after: T(ev.perDate[d]) }));
      return { routeId: c.routeId, shift: c.shift, phase: !!c.phase, toDate: D.addDays(it.ref, c.shift), delta: Math.round(ev.objective - stay.objective + P.opts.moveCost + distCost(c.shift, P.opts) + (c.phase ? P.opts.phaseCost ?? 0 : 0)), drive: ev.drive - stay.drive, chosen: mine?.toRoute === c.routeId && mine?.shift === c.shift, days }; })
      .sort((a, b) => a.delta - b.delta);
    out.push({ addressId: it.addressId, routeId: it.routeId, ref: it.ref, moved: !!mine, opts, why: it.why });
  }
  return out;
}

/** Fase 1 (hele ruter) + fase 2 (enkeltkunder). routeShifts givet = spring fase 1 over (bruges når ruteflytninger fravælges). */
/** Kapacitet pr. 4 uger i perioden: arbejde (alle besøg der tæller) mod plads (hverdage × maks. dag). Kørsel kommer oveni. */
export function capacity(P) {
  const o = P.opts; const blocks = [];
  for (let b = 0; b * 28 < D.diffDays(P.start, P.end) + 1; b++) { const from = D.addDays(P.start, b * 28), to = D.addDays(from, 27);
    blocks.push({ from, to, days: P.dates.filter((d) => d >= from && d <= to).length, work: 0, w8: 0 }); }
  const at = (d) => blocks[Math.floor(D.diffDays(P.start, d) / 28)];
  for (const x of P.fixed) { const bl = at(x.date); if (bl) bl.work += x.min; }
  for (const it of P.items) for (const c of it.cur) { const bl = at(c.date); if (!bl) continue; bl.work += c.min; if (it.nOf && [...it.nOf.values()].every((n) => n * 2 <= Math.ceil(blocks.length))) bl.w8 += c.min; }
  return blocks.map((b) => ({ ...b, cap: b.days * o.maxDay }));
}
/** Standard for fri optimering (målt på syntetiske data, se tests): fast pris pr. brugt dag, ingen hul-straf, lineær periode på 48 uger
 *  (4/8/12/16 uger går op), LNS-søgning. early er slået fra (Jims valg 1a, #120): den gælder alle besøg i hele perioden, ikke kun starten,
 *  og kostede ca. 11 % flere dage og 20 % mere kørsel (syntetiske data) for ca. 15 timer mere i de første to uger. margin = planlægningsbuffer i min. under maks.: 0, så 9 t er 9 t (Jims valg 1/1-2027); lander kalenderens
 *  grovere skøn over grænsen, klarer udjævningen det, og Gennemfør kontrollerer hele kalenderen. minDay/underW: hvert minut under 6 t koster ½ minut, så korte
 *  dage samles. Målt på syntetiske data (uge 5–44): ingen dage under 5 t, 0–3 % flere dage og ca. samme kørsel. Dobbelt så hård straf gav 3–8 % flere dage, og en
 *  hård straf ved 5 t gav langt flere dage på 5–6 t. friFix/friMax/friW: en brugt fredag koster 60 min. ekstra og hvert minut over 7 t ½ minut, så fridage helst lægges
 *  på fredag, og fredage helst er kortere (Jims ønske 1/1-2027). swapRate: andel af søgningens træk, der bytter to hele dage i rytmen.
 *  dayFix: fast pris i minutter for hver dag, der tages i brug. 120 (før 60) giver fyldigere dage (Jims ønske 2/1-2027): i snit 3 % færre dage, 10 % flere på 8-9 t og 1 % mere kørsel (6 par, 60 s).
 *  earlierW/laterW: minutter pr. kalenderdag, en kunde flyttes tidligere/senere end sit næste besøg. Kunden holdes tæt på, og senere er dyrest, fordi det udskyder omsætning. */
export const FREE = { lns: true, overW: 400, overRamp: 0, dayFix: 120, early: 0, gap: 0, moveCost: 2, horizonDays: 336, margin: 0, minDay: 360, underW: 0.5, friFix: 60, friMax: 420, friW: 0.5, swapRate: 0.05, earlierW: 1, laterW: 2 };
/** Fri optimering: ruterne ignoreres – hver kunde må lægges på enhver hverdag i sit vindue (højst windowBack dage før / windowFwd efter
 *  næste besøg, rytmen bevares). Dagens maksimum (arbejde + kørsel) er en hård grænse. Nye ruter bygges bagefter ud fra kalenderen. */
/** Præcis det problem, motoren løser for disse data og indstillinger (fri tilstand, eller ruter med givne ruteflytninger). */
export function problemFor(db, opts, { routeShifts } = {}) {
  return opts.mode === 'free' ? buildProblem(db, { ...FREE, ...opts, maxDay: opts.maxDay - (opts.margin ?? FREE.margin), mode: 'free' }) : buildProblem(db, { ...opts, routeShifts });
}
/** Fingeraftryk af et problem: alt motoren bygger forslaget på (aftaler, besøg, rytmer, koordinater, lukkedage, indstillinger) –
 *  men ikke beregningstid/seed. Samme fingeraftryk ⇔ motoren ser præcis de samme data. Tages FØR søgningen (den ændrer ikke data, men for en sikkerheds skyld). */
export function problemHash(P) {
  const { saMs, timeMs, seed, init, lnsT0, ...o } = P.opts || {};
  const str = JSON.stringify({ ...P, opts: o }, (k, v) => (v instanceof Map ? { M: [...v.entries()] } : v instanceof Set ? { S: [...v] } : v));
  let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36) + ':' + str.length;
}
/** Samlet pris for et forslag (lavest er bedst) – til at vælge mellem flere beregninger af samme problem. */
export const score = (res) => res.after.objective + res.moves.reduce((a, m) => a + (res.P.opts.moveCost ?? 0) + distCost(m.shift, res.P.opts), 0);
export function optimizeFree(db, opts, { now } = {}) {
  const P = problemFor(db, opts); const fp = problemHash(P); const r = runOptimizer(P, { now, seed: opts.seed ?? 1 });
  return { P, fp, routeShifts: {}, routeMoves: [], moves: r.moves, before: r.before, after: r.after };
}
/**
 * Efterregn et forslag med rigtige køretider: mål alle dage, lær benenes tider, og søg kort videre fra forslaget, til ingen dag er over maks. – højst `rounds` gange.
 * first = { P, moves, after, … } · solve({ legs, legBias, init, lnsT0 }) → nyt forslag · measure(stops, dato) → { min, legs: [[nøgle, min]] }; min = null: dagen kan ikke måles (tælles i missing).
 * Dage, der allerede er over maks. med motorens eget mål (fx manuelle besøg), kan søgningen ikke rette; de udløser ikke en ny runde.
 * Returnerer det bedste MÅLTE forslag: færrest umålte dage, så færrest minutter over maks., derefter mindst samlet pris. Fejler eller stoppes det undervejs, gælder det bedste målte (eller det første, umålt).
 */
export async function refine(first, { solve, measure, rounds = 4, onStep = () => {} }) {
  const legs = {}, seen = new Map(); let cur = first, best = null, error = null, r = 0; const bin = (k, m) => { const x = (seen.get(k) || seen.set(k, [0, 0]).get(k)); x[0] += m; x[1]++; legs[k] = x[0] / x[1]; };
  const done = new Set();
  for (; ; r++) {
    const max = cur.P.opts.maxDay; const google = {}; let over = 0, drive = 0, todo = 0, missing = 0;
    try {
      const ds = Object.entries(cur.after.perDate).filter(([d]) => d <= cur.P.end); const at = stopsByDate(cur.P, cur.moves);
      const ms = []; for (let i = 0; i < ds.length; i += 4) { onStep({ round: r, i, n: ds.length, cur }); ms.push(...await Promise.all(ds.slice(i, i + 4).map(([d]) => measure(at.get(d) || [], d)))); }
      for (const [i, [d, x]] of ds.entries()) { const m = ms[i]; if (m.min == null) { missing++; continue; } google[d] = m.min; drive += m.min;
        for (const [k, min] of m.legs) { const id = m.id + '#' + k; if (m.id == null || !done.has(id)) { if (m.id != null) done.add(id); bin(k, min); } }
        const o = x.work + m.min - max; if (o > 0.5) { over += o; if (x.work + x.drive <= max + 1) todo++; } }
    } catch (e) { error = e; break; }
    const cand = { ...cur, google, missing, overMin: over, googleDrive: drive, round: r }; if (!best || missing < best.missing || (missing === best.missing && (over < best.overMin - 0.5 || (Math.abs(over - best.overMin) <= 0.5 && drive < best.googleDrive)))) best = cand;
    if (!todo || r >= rounds) break;
    onStep({ round: r + 1, solving: true, cur: best });
    try { cur = await solve({ legs: { ...legs }, legBias: legBias(legs, cur.P.opts.factor), init: cur.moves.map((m) => [m.key, m.shift]), lnsT0: 3 }); } catch (e) { error = e; break; }
  }
  return { ...(best || first), rounds: r, error };
}
export function optimizeAll(db, opts, { routeShifts, now } = {}) {
  if (opts.mode === 'free') return optimizeFree(db, opts, { now });
  let routeMoves = [], before0;
  if (!routeShifts) {
    const P1 = buildProblem(db, { ...opts, mode: 'routes', saMs: Math.round((opts.saMs || 0) / 4) }); const r1 = runOptimizer(P1, { now });
    routeMoves = r1.moves.map((m) => ({ key: m.key, routeId: m.toRoute, shift: m.shift, fromDate: m.fromDate, toDate: m.toDate, n: m.n })); before0 = r1.before;
    routeShifts = Object.fromEntries(routeMoves.map((m) => [m.key, m.shift]));
  }
  const P = problemFor(db, opts, { routeShifts }); const fp = problemHash(P); const r2 = runOptimizer(P, { now });
  if (!before0) before0 = evaluate(buildProblem(db, opts), []);
  return { P, fp, routeShifts, routeMoves, moves: r2.moves, before: before0, after: r2.after };
}
/**
 * Alle flytninger der skal gennemføres: de valgte kundeflytninger + kunder der følger med deres rute.
 * routeAnchors: ny dato for de flyttede ruter (rutens egen dato/rytme rettes, så nye kunder lander rigtigt).
 */
export function finalMoves(P, customerMoves) {
  const sel = new Map(customerMoves.map((m) => [m.key, m])); const out = []; const routeAnchors = {};
  for (const it of P.items) {
    const old = it.cur.map((x) => D.addDays(x.date, -(it.curShift || 0)));
    if (sel.has(it.key)) { out.push({ ...sel.get(it.key), fromDates: old }); continue; }
    if (!it.curShift && !it.realign) continue;
    const anchors = Object.fromEntries([...it.d0].map(([id, d]) => [id, D.addDays(d, it.curShift || 0)]));
    out.push({ key: it.key, agreementIds: it.agreementIds, addressId: it.addressId, customerId: it.customerId, fromRoute: it.routeId, toRoute: it.curShift ? it.routeId : null, shift: it.curShift || 0, anchors,
      fromDate: it.ref, toDate: D.addDays(it.ref, it.curShift), fromDates: old, toDates: it.cur.map((x) => x.date), ...(it.realign ? { realign: true } : {}) });
    if (!it.curShift) continue;
    const a0 = Object.values(anchors).sort()[0]; if (!routeAnchors[it.routeId] || a0 < routeAnchors[it.routeId]) routeAnchors[it.routeId] = a0;
  }
  return { moves: out, routeAnchors };
}
