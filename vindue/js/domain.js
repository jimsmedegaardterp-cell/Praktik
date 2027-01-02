// Ren domænelogik – ingen DOM, ingen netværk, ingen lagring.
// Alt her er deterministisk og testet i tests/domain.test.mjs.

/* ---------------- Datoer (ISO 'YYYY-MM-DD', beregnet i UTC for at undgå sommertidsfejl) ---------------- */
export const toDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
export const toIso = (dt) => dt.toISOString().slice(0, 10);
export const addDays = (iso, n) => { const d = toDate(iso); d.setUTCDate(d.getUTCDate() + n); return toIso(d); };
export const diffDays = (a, b) => Math.round((toDate(b) - toDate(a)) / 86400000);
export const weekday = (iso) => (toDate(iso).getUTCDay() + 6) % 7; // 0 = mandag … 6 = søndag
export const month = (iso) => toDate(iso).getUTCMonth() + 1;
export function isoWeek(iso) {
  const d = toDate(iso); const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThu = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((d - firstThu) / 86400000 - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7);
}

/* ---------------- Danske helligdage ---------------- */
function easter(y) { // Anonym gregoriansk algoritme
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mo = Math.floor((h + l - 7 * m + 114) / 31), da = ((h + l - 7 * m + 114) % 31) + 1;
  return toIso(new Date(Date.UTC(y, mo - 1, da)));
}
const holidayCache = new Map();
export function danishHolidays(y) {
  if (holidayCache.has(y)) return holidayCache.get(y);
  const e = easter(y);
  const set = new Set([
    `${y}-01-01`, addDays(e, -3), addDays(e, -2), e, addDays(e, 1),
    addDays(e, 39), addDays(e, 49), addDays(e, 50),
    `${y}-06-05`, `${y}-12-24`, `${y}-12-25`, `${y}-12-26`, `${y}-12-31`,
  ]);
  // Store bededag er afskaffet fra 2024. Grundlovsdag, juleaften og nytårsaften er ikke lovpligtige
  // helligdage, men behandles som lukkedage her (konfigurerbart senere).
  if (y < 2024) set.add(addDays(e, 26));
  holidayCache.set(y, set);
  return set;
}
export const isClosedDay = (iso, extraClosed = []) =>
  weekday(iso) >= 5 || danishHolidays(+iso.slice(0, 4)).has(iso) || extraClosed.includes(iso);
export function nextWorkday(iso, extraClosed = []) {
  let d = iso; let guard = 0;
  while (isClosedDay(d, extraClosed)) { d = addDays(d, 1); if (++guard > 30) throw new Error('Ingen arbejdsdag fundet'); }
  return d;
}

/* ---------------- Helligdage rykker hele planen (transportbånd) ----------------
 * Fra datoen SHIFT_FROM lægges planen på hverdagene i rækkefølge: den k-te hverdag efter SHIFT_FROM (i aftalernes rytme)
 * kører på den k-te ÅBNE dag. En helligdag/lukkedag rykker altså alt efter den én dag – i stedet for at dynge besøgene
 * sammen på dagen efter. Rytmen (rhythmDate) er uændret; kun den planlagte dato følger transportbåndet.
 */
let SHIFT_FROM = null; const convCache = new Map();
export function setHolidayShift(fromIso) { if ((fromIso || null) !== SHIFT_FROM) { SHIFT_FROM = fromIso || null; convCache.clear(); } }
export const holidayShiftFrom = () => SHIFT_FROM;
function conveyor(extraClosed) {
  const key = extraClosed.join(','); let c = convCache.get(key);
  if (!c) { c = { wk: new Map(), open: [], last: addDays(SHIFT_FROM, -1), nW: 0 }; convCache.set(key, c); if (convCache.size > 20) convCache.delete(convCache.keys().next().value); }
  return c;
}
/** Planlagt dato for en rytmedato. Uden transportbånd (eller før startdatoen): næste hverdag som før. */
export function plannedFor(r, extraClosed = []) {
  if (!SHIFT_FROM || r < SHIFT_FROM) return nextWorkday(r, extraClosed);
  let d = r; while (weekday(d) >= 5) d = addDays(d, 1); // rytmedag i weekenden → mandag
  const c = conveyor(extraClosed);
  const step = () => { c.last = addDays(c.last, 1); if (weekday(c.last) >= 5) return; c.wk.set(c.last, c.nW++); if (!isClosedDay(c.last, extraClosed)) c.open.push(c.last); };
  while (c.last < d) step();
  const k = c.wk.get(d); let guard = 0; while (c.open.length <= k && guard++ < 5000) step();
  return c.open[k];
}
/** Omvendt: hvilken rytmedato giver denne planlagte dato? (bruges når en serie flyttes permanent til en valgt dato) */
export function rhythmFor(p, extraClosed = []) {
  if (!SHIFT_FROM || p < SHIFT_FROM) return p;
  const c = conveyor(extraClosed); plannedFor(p, extraClosed); // sørg for at tabellerne når datoen
  let k = c.open.indexOf(p); if (k < 0) return p; // lukkedag/weekend valgt med vilje
  for (const [d, i] of c.wk) if (i === k) return d;
  return p;
}

/** Første rytmedag, der kører på eller efter en kalenderdato. Efter lukkede dage kører båndet bagud: fx kører mandag 15/3 det, der i
 *  rytmen ligger 8/3. En beregning "fra 15/3" skal derfor begynde på rytmedagen 8/3, ellers springes dagene efter 15/3 over. */
export function rhythmStart(iso, extraClosed = []) { return !SHIFT_FROM || iso < SHIFT_FROM ? iso : rhythmFor(nextWorkday(iso, extraClosed), extraClosed); }

/* ---------------- Kundens ugedage (c.wish.days: 0 = mandag … 4 = fredag) ----------------
 * Rytmen er uændret. Lander en gang på en anden ugedag (fx fordi en helligdag har rykket planen), køres den på den nærmeste åbne dag, kunden kan; er to lige nær, den senere.
 */
/** Kundens ugedage, eller null, når alle hverdage er i orden. */
export const wishDays = (c) => { const d = [...new Set(c?.wish?.days || [])].filter((x) => Number.isInteger(x) && x >= 0 && x < 5).sort(); return d.length && d.length < 5 ? d : null; };
/** Klokkeslæt "8:00" ↔ minutter efter midnat (null = ikke et klokkeslæt). */
export const clockMin = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? '').trim()); return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null; };
export const clockText = (min) => { const m = Math.round(min); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };
/** Tidsrummet, kunden vil have besøg i (ankomst): { from, to } i minutter, hvor den ene kan være null. null = hele dagen. */
export const wishTime = (c) => { const from = clockMin(c?.wish?.from), to = clockMin(c?.wish?.to); return (from == null && to == null) || (from != null && to != null && to < from) ? null : { from, to }; };
export const wishTimeText = (w) => (!w ? '' : w.from != null && w.to != null ? `kl. ${clockText(w.from)}-${clockText(w.to)}` : w.from != null ? `efter kl. ${clockText(w.from)}` : `før kl. ${clockText(w.to)}`);
/** Nærmeste åbne dag til p på en af ugedagene, tidligst `min`. */
export function nearestDay(p, days, extraClosed = [], min = '') {
  for (let n = 0; n < 90; n++) for (const d of n ? [addDays(p, n), addDays(p, -n)] : [p]) if (d >= min && days.includes(weekday(d)) && !isClosedDay(d, extraClosed)) return d;
  return p < min ? nextWorkday(min, extraClosed) : p;
}
/**
 * Planlagt dato for en rytmedato hos en kunde med ugedage, tidligst `min`. Ville gangen – også på grund af `min` – lande samme dag som den næste i serien
 * (ugekunde, hvis eneste dag er lukket eller forbi), køres den på sin almindelige dag i stedet, så to gange aldrig lægges oven i hinanden.
 */
export function plannedOn(r, { days = null, weeks = 0, min = '' } = {}, extraClosed = []) {
  const p = plannedFor(r, extraClosed); if (!days) return p; const at = (x) => nearestDay(x, days, extraClosed, min); const d = at(p); if (!weeks) return d;
  const next = at(plannedFor(addDays(r, weeks * 7), extraClosed)); if (d < next) return d;
  const own = p < min ? nextWorkday(min, extraClosed) : p; return own === next ? nextWorkday(addDays(own, 1), extraClosed) : own;
}

/* ---------------- Besøgsplan ----------------
 * En aftale har en grundrytme: anchorDate + k * intervalWeeks.
 * Besøget får et deterministisk id `${agreementId}#${k}` → samme besøg kan aldrig dannes to gange.
 * Sæson: seasonMonths = [3,4,...,11]; rytmedatoer uden for sæson springes over.
 * Helligdag/lukkedag → næste arbejdsdag (grundrytmen ændres ikke).
 */
export function rhythmDate(agreement, k) { return addDays(agreement.anchorDate, k * agreement.intervalWeeks * 7); }
/** Sæson som fra–til. Går den over nytår (fx okt–mar = [10,11,12,1,2,3]), er fra > til. Tom = hele året. */
export function seasonRange(months) {
  if (!months?.length || months.length >= 12) return [1, 12];
  const has = new Set(months); const from = months.find((m) => !has.has(m === 1 ? 12 : m - 1)); let to = from; while (has.has((to % 12) + 1)) to = (to % 12) + 1;
  return [from, to];
}
export function inSeason(agreement, iso) { return !agreement.seasonMonths?.length || agreement.seasonMonths.includes(month(iso)); }

/** Passer historikken med prisen? Før #158 kunne prisen rettes i hånden, uden at en kommende regulering bortfaldt. Så er det den rettede pris, der gælder. */
export const priceChain = (a) => { const last = (a.priceHistory || []).reduce((m, h) => (!m || h.from >= m.from ? h : m), null); return !last || last.new === a.price; };
/** Aftalens pris på en dato. a.price er den seneste aftalte pris; er en regulering (priceHistory) endnu ikke trådt i kraft den dag, gælder prisen før den. */
export function priceAt(a, dateIso) { if (!priceChain(a)) return a.price; let f = null; for (const h of a.priceHistory || []) if (h.from > dateIso && (!f || h.from < f.from)) f = h; return f ? f.old : a.price; }
/** Reguleringer efter datoen: [{ from, price }] i rækkefølge. */
export const comingPrices = (a, dateIso) => !priceChain(a) ? [] : [...new Set((a.priceHistory || []).map((h) => h.from).filter((d) => d > dateIso))].sort().map((from) => ({ from, price: priceAt(a, from) }));
export function generateVisits(agreement, fromIso, toIso_, existing = [], extraClosed = [], wish = {}) {
  if (!agreement.active || !agreement.intervalWeeks) return []; // 0 = "Ikke fast"
  const have = new Set(existing.map((v) => v.id));
  // en dag, hvor aftalen allerede er registreret, får ikke et nyt planlagt besøg (fx når rytmen ændres, efter at dagens besøg er udført)
  const taken = new Set(existing.filter((v) => v.agreementId === agreement.id && v.status !== 'planlagt' && !v.payOnly).map((v) => v.plannedDate));
  const payOnly = new Set(existing.filter((v) => v.payOnly).map((v) => v.id)); // id'et er optaget af et lønspor: gangen skal stadig planlægges
  const out = [];
  const step = agreement.intervalWeeks * 7;
  let k = Math.max(0, Math.ceil(diffDays(agreement.anchorDate, fromIso) / step));
  for (; ; k++) {
    const r = rhythmDate(agreement, k);
    if (r > toIso_) break;
    if (!inSeason(agreement, r)) continue;
    let id = `${agreement.idPrefix || agreement.id}#${k}`; while (payOnly.has(id)) id += '+'; // idPrefix sættes når rytmen/startdatoen ændres, så nye besøg ikke får gamle besøgs id
    if (have.has(id)) continue;
    const plannedDate = plannedOn(r, { ...wish, weeks: agreement.intervalWeeks }, extraClosed); if (taken.has(plannedDate)) continue;
    out.push({
      id, agreementId: agreement.id, customerId: agreement.customerId, addressId: agreement.addressId,
      routeId: agreement.routeId, seriesIndex: k, rhythmDate: r, plannedDate,
      status: 'planlagt', price: priceAt(agreement, plannedDate), service: agreement.service, durationMin: agreement.durationMin ?? 15, completion: null, history: [],
    });
  }
  return out;
}

/* ---------------- Statusmaskine for besøg ---------------- */
export const RESULTS = { udfoert: 'Udført', delvis: 'Delvist udført', forgaeves: 'Forgæves besøg', udsat: 'Udsat', aflyst: 'Aflyst' };
const FINAL = new Set(['udfoert', 'delvis', 'forgaeves', 'aflyst']);
const BILLABLE = new Set(['udfoert', 'delvis']);
const DK_DAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Copenhagen', year: 'numeric', month: '2-digit', day: '2-digit' });
/** Dansk kalenderdag (åååå-mm-dd) for et tidspunkt, uanset enhedens tidszone og sommertid. */
export const dkDate = (t) => DK_DAY.format(new Date(t));
/** Dato, som den står på en faktura: 02.01.2027 (dansk kalenderdag). */
export const dkDateText = (t) => dkDate(t).split('-').reverse().join('.');
export const isBillable = (v) => BILLABLE.has(v.status);

/**
 * Registrér resultat præcis én gang. opId (genereres på klienten ved tryk) gør gentagne kald
 * (dobbelttryk, offline-genforsøg) til no-ops. Returnerer { visit, changed }.
 */
/** Besøgets samlede beløb ekskl. moms: pris + ekstra opgaver. */
/** Tid på et besøg: aftalens tid + minutter på ekstraopgaver. */
export const visitMin = (v) => (v.durationMin ?? 15) + (v.extras || []).reduce((s, x) => s + (Number(x?.min) || 0), 0);
/** En enkelt opgave uden rute ("+ Ny opgave"), der er registreret: den skal kun faktureres og står hverken i kalenderen eller i dagens tid, kørsel og optimering. Skal den laves en bestemt dag, er den åben og står der. */
export const offPlan = (v) => !!v.payOnly || !!v.oneOff && !v.routeId && v.status !== 'planlagt' && v.status !== 'udsat';
export const visitTotal = (v) => (v.price || 0) + (v.extras || []).reduce((s, x) => s + (Number(x.price) || 0), 0);

/** Hvad afviger en ny registrering på fra den, besøget allerede har? Felter, der ikke er angivet, sammenlignes ikke. */
function differs(v, n) {
  const xs = (l) => JSON.stringify((l || []).map((x) => [String(x.text || '').trim(), Number(x.price) || 0, Number(x.min) || 0, x.fast ? [x.fast.mode || '', Number(x.fast.weeks) || 0] : null])); // ønsket om fast ydelse tæller med; om det er godkendt (done) gør ikke
  const sp = (l) => JSON.stringify((l || []).map((x) => [x.employeeId, Number(x.pct) || 0]).sort());
  const cash = (amount, paid, how) => JSON.stringify([Number(amount) || 0, !!paid || amount > 0, !!paid || amount > 0 ? (how === 'mobilepay' ? how : 'kontant') : '']); const c = v.completion;
  return [n.price != null && n.price !== v.price && 'pris', n.service && n.service !== v.service && 'opgave', n.extras && xs(n.extras) !== xs(v.extras) && 'ekstraopgaver',
    n.split && sp(n.split) !== sp(v.split) && 'provision', BILLABLE.has(v.status) && cash(n.cashAmount, n.cashPaid, n.payMethod) !== cash(c.cashAmount, c.cashPaid, c.payMethod) && 'kontant betaling'].filter(Boolean);
}
export function completeVisit(visit, { result, opId, by, at, note = '', price, cashPaid = false, cashAmount = 0, payMethod, service, split, extras, missed }) {
  if (!RESULTS[result]) throw new Error(`Ukendt resultat: ${result}`);
  if (visit.completion) {
    if (visit.completion.opId === opId && visit.status === result) { // samme handling gentaget – hvis indholdet også er det samme
      const other = differs(visit, { price, service, split, extras, cashPaid, cashAmount, payMethod });
      return other.length ? { visit, changed: false, conflict: `Besøget er allerede registreret som "${RESULTS[visit.status]}", men med andet indhold (${other.join(', ')})` } : { visit, changed: false };
    }
    if (FINAL.has(visit.status)) return { visit, changed: false, conflict: `Besøget er allerede registreret som "${RESULTS[visit.status]}"` };
  }
  if (result === 'udsat') {
    return { visit: { ...visit, status: 'udsat', history: [...visit.history, { at, by, action: 'udsat', note }] }, changed: true };
  }
  const p = price ?? visit.price;
  const next = {
    ...visit, status: result, price: p, service: service || visit.service, split: split ?? visit.split, extras: extras ?? visit.extras,
    completion: { opId, by, at, note, result, priceChanged: p !== visit.price, originalPrice: visit.price, cashPaid: (!!cashPaid || cashAmount > 0) && BILLABLE.has(result), cashAmount: BILLABLE.has(result) ? cashAmount : 0, ...((!!cashPaid || cashAmount > 0) && BILLABLE.has(result) ? { payMethod: payMethod === 'mobilepay' ? 'mobilepay' : 'kontant' } : {}), ...(missed?.length ? { missed } : {}) }, // missed = ekstraopgaver, der ikke blev lavet (#118 punkt 14)
    history: [...visit.history, { at, by, action: result, note, price: p }],
  };
  return { visit: next, changed: true };
}

/** Hvorfor kan registreringen ikke fortrydes? null = den kan. Et link med fejl blokerer også: ved timeout kan kladden findes i e-conomic. */
export function undoBlock(visit, invoiceLinks = []) {
  if (!visit?.completion || !FINAL.has(visit.status)) return 'Besøget er ikke registreret';
  if (visit.payOnly) return 'Besøget er fjernet fra planen og findes kun, fordi lønnen er afregnet';
  const l = invoiceLinks.find((x) => x.visitIds.includes(visit.id) && x.status !== 'erstattet' && !isReleased(x)); if (!l) return null;
  return l.status === 'fejl' ? 'En faktura for besøget fejlede, og den kan findes i e-conomic. Få den afklaret under Fakturering først.' : l.status === 'afventer' ? 'En faktura for besøget er ved at blive oprettet.' : 'Besøget er på en faktura. Ret det i e-conomic (kreditnota eller slet kladden).';
}
/** Fortryd en registrering: besøget bliver planlagt igen. Historikken gemmer præcis hvilken registrering, så synk kan skelne den fra en ny. → { visit, draft } */
export function undoVisit(visit, { by, at, reason = '', hold = null }) {
  const { completion: c, split, extras: billed, invoiceText, ...rest } = visit; const extras = [...(billed || []), ...(c.missed || [])];
  const draft = { ...(extras.length ? { extras } : {}), ...(split?.length ? { split } : {}) };
  return { draft, visit: { ...rest, status: 'planlagt', price: c.originalPrice ?? visit.price, completion: null,
    history: [...visit.history, { at, by, action: 'fortrudt', undone: visit.status, op: c.opId ?? null, opAt: c.at, price: visitTotal(visit), note: reason, ...(hold ? { hold } : {}) }] } };
}
/** Alle lønkørsler, besøget har været med i, ældste først (stemplerne er det eneste sted, de findes). */
export const payStamps = (v) => [...(v?.payrollHist || []), ...(v?.payroll ? [v.payroll] : [])];
/**
 * Fjern besøg fra planen. Et åbent besøg kan have lønstempler (registreringen blev fortrudt efter afregningen), og så mangler modposten endnu: det slettes ikke,
 * men bliver stående som aflyst (payOnly: uden for kalender og optimering), så beløbet trækkes fra præcis én gang. Det gælder også en fortrudt registrering uden
 * stempel: en anden enhed kan have afregnet den, uden at denne ved det endnu, og uden sporet ville synk hente den gamle registrering tilbage.
 */
export const payTrace = (v) => payStamps(v).length > 0 || (v.history || []).some((h) => h.action === 'fortrudt');
export const payStub = (v, { by = null, at }) => ({ ...completeVisit(v, { result: 'aflyst', opId: 'loen:' + v.id, by, at, note: 'Fjernet fra planen. Beholdt, fordi lønnen er afregnet' }).visit, payOnly: true });
export const dropVisits = (visits, hit, who) => visits.flatMap((v) => (!hit(v) ? [v] : payTrace(v) ? [v.payOnly ? v : payStub(v, who)] : []));

/* ---------------- Lønkørsler (db.payRuns) ----------------
 * Hver afregning er én post med fortløbende nummer som id, og databasens nøgle er unik: to enheder kan ikke begge oprette nummer n (services.settleShared).
 * Posten har kørslens linjer, præcis som de blev eksporteret, og ændres aldrig. Stemplerne på besøgene er en kopi, som sættes igen, hvis den mangler.
 * Afregninger uden fælles database (og fra før posterne) findes kun som stempler. void = kundedata er ryddet; kun nummeret er tilbage.
 */
export const payRunList = (db) => (db.payRuns || []).filter((r) => !r.void && !r.lost).sort((a, b) => a.seq - b.seq);
export const nextPayRun = (db) => { const seq = 1 + Math.max(0, ...(db.payRuns || []).map((r) => r.seq)); return { id: 'loen-' + String(seq).padStart(6, '0'), seq }; };
export const voidPayRun = ({ id, seq, run, at }) => ({ id, seq, run, at, void: true });
/** Alle kørsler pr. besøg, ældste først: stemplerne plus de kørsler, hvis stempel mangler. → (besøg) => kæden */
export function payChains(db) {
  const by = new Map(), seq = new Map(); for (const r of payRunList(db)) { seq.set(r.run, r.seq); for (const id in r.amounts) by.set(id, [...(by.get(id) || []), r]); }
  return (v) => { const out = payStamps(v); for (const r of by.get(v.id) || []) { if (out.some((p) => p.run === r.run)) continue; const later = out.findIndex((p) => seq.get(p.run) > r.seq);
    out.splice(later < 0 ? out.length : later, 0, { run: r.run, at: r.at, to: r.to, by: r.by, no: r.seq, of: Object.keys(r.amounts).length, amounts: r.amounts[v.id] }); } return out; };
}
/** Kørsler, der er slettet på serveren (af en ældre version af appen), og som denne enhed ikke har en kopi af. Kun nummeret kendes. */
export const lostPayRuns = (db) => (db.payRuns || []).filter((r) => r.lost);
/** Genskab mistede kørsler ud fra stemplerne – kun når ALLE kørslens besøg har deres stempel (no = nummer, of = antal). → antal genskabt */
export function rebuildPayRuns(db) {
  let n = 0;
  for (const r of lostPayRuns(db)) { const hits = (db.visits || []).flatMap((v) => { const c = payStamps(v), i = c.findIndex((p) => p.no === r.seq); return i < 0 ? [] : [{ v, p: c[i], prev: c[i - 1]?.amounts || {} }]; });
    if (!hits.length || hits.length !== hits[0].p.of || new Set(hits.map((h) => h.p.run)).size !== 1) continue; const { run, at, to, by } = hits[0].p; const lines = []; const amounts = {};
    for (const { v, p, prev } of hits) { amounts[v.id] = p.amounts; for (const e of new Set([...Object.keys(p.amounts), ...Object.keys(prev)])) { const c = round2((p.amounts[e]?.com || 0) - (prev[e]?.com || 0)); if (Math.abs(c) >= 0.01) lines.push({ visitId: v.id, e, base: round2((p.amounts[e]?.base || 0) - (prev[e]?.base || 0)), com: c, pct: p.amounts[e]?.pct || 0, kind: Object.keys(prev).length ? 'rettelse' : 'ny', date: v.completion?.at?.slice(0, 10) || at.slice(0, 10) }); } }
    db.payRuns = db.payRuns.map((x) => (x === r ? { id: r.id, seq: r.seq, run, at, to, by, lines, amounts, rebuilt: true } : x)); n++; }
  return n;
}
/** Sæt manglende stempler. → antal ændrede besøg */
export function stampPayRuns(db) {
  if (!payRunList(db).length) return 0; const chain = payChains(db); let n = 0;
  for (const v of db.visits) { const c = chain(v); if (c.length === payStamps(v).length) continue; v.payroll = c.at(-1); if (c.length > 1) v.payrollHist = c.slice(0, -1); n++; }
  return n;
}
/** Er netop registreringen på b fortrudt på a? (en ny registrering har et nyt tidspunkt og er ikke ramt) */
export const undoes = (a, b) => !!a && !!b?.completion && (a.history || []).some((h) => h.action === 'fortrudt' && h.opAt === b.completion.at && h.op === (b.completion.opId ?? null));
/** Det, en registrering faktureres som: [beløb ekskl. moms, dato]. Gemmes på fakturalinket, så man kan se, hvilken registrering fakturaen gælder. */
export const billedAs = (v) => [round2(visitTotal(v)), v.completion?.at?.slice(0, 10) ?? null];
/** Hvornår registreringen sidst er rettet på faktureringslisten ('' = aldrig). Kun rettelser af netop den registrering, besøget har nu. */
export const editedAt = (v) => (v?.history || []).filter((h) => h.action === 'rettet' && h.opAt === v.completion?.at).map((h) => h.at).sort().pop() || '';
/** Gælder fakturaen en anden registrering end den, besøget har nu? (fortrudt, rettet, eller fortrudt og registreret igen med andet beløb eller anden dato) */
export const staleOnInvoice = (v, l) => { if (!(v.history || []).some((h) => h.action === 'fortrudt') && !editedAt(v)) return false; if (!isBillable(v)) return true;
  const b = l.billed?.[v.id], n = billedAs(v); return b === null || (!!b && (b[0] !== n[0] || b[1] !== n[1])); }; // null = uafklaret, undefined = link fra før #147
/** Fortrudte besøg, hvis gamle registrering alligevel er på en faktura. Vises, til kladden er slettet eller fakturaen krediteret – også efter en ny registrering. */
export const undoneInvoiced = (visits, invoiceLinks) => { const held = new Map(); for (const l of invoiceLinks) if (linkHoldsVisits(l)) for (const id of l.visitIds) held.set(id, [...(held.get(id) || []), l]);
  return visits.filter((v) => held.get(v.id)?.some((l) => staleOnInvoice(v, l))); };

/** Admin-rettelse: altid sporbar, og ikke tilladt når besøget allerede er knyttet til en faktura. */
export function correctVisit(visit, { by, at, status, price, reason }, invoiceLinks = []) {
  if (!reason) throw new Error('Rettelse kræver begrundelse');
  if (invoiceLinks.some((l) => l.visitIds.includes(visit.id) && linkHoldsVisits(l)))
    throw new Error('Besøget er faktureret – ret via kreditnota i e-conomic');
  return { ...visit, status: status ?? visit.status, price: price ?? visit.price,
    history: [...visit.history, { at, by, action: 'rettelse', from: { status: visit.status, price: visit.price }, to: { status, price }, note: reason }] };
}

/**
 * Flyt et planlagt besøg.
 * mode 'keep'  → kun dette besøg flyttes; grundrytmen bevares.
 * mode 'shift' → aftalens anker forskydes; alle senere planlagte besøg i serien flyttes tilsvarende.
 * Returnerer { visits, agreement }.
 */
/** Ord der hører til almindelig vinduesvask – alt andet i en opgavebeskrivelse markeres til tjek. */
const WINDOW_ROOT = /vindue|vindus|rude|ruder|glas|karm|ramme|sprosse|puds|poler/; // fx butiksruder, vinduespudsning, glasparti
const NOT_WINDOW = /tagrend|oven|sol|flise|facade|alge|mos|drivhus|udestue|carport|tag$/; // andet arbejde, selv om ordet indeholder "vindue"/"glas"
const FILLER = /^(vask|vaskes|ude|inde|udv\w*|indv\w*|ud|ind|udvendig\w*|indvendig\w*|begge|sider?|og|samt|af|til|for|på|alle|kun|inkl|incl|med|u|i|pr|hver|uge|uger|gang|stk|x|sal|etage|stue|kælder|\w*hus|garage|anneks|villa|lejlighed|butik|kontor|erhverv|privat|alm|almindelig|\d+)$/;
/** Ord i beskrivelsen, der ikke er almindelig vinduesvask (fx "tagrender", "ovenlys", "solceller"). */
/** Adresse nævnt i ydelsesteksten (fx "Vinduesvask Doravej 5" → "Doravej 5"), ellers null. */
const STREET_RX = /(?<!\p{L})((?:\p{L}[\p{L}\-]*)?(?:vej|gade|allé|vænge|vænget|parken|park|stræde|plads|toften|bakken|bakke|høj|højen|marken|stien|torv|haven|lunden|engen|vangen|vang|kæret|kær|mosen|dalen|holm|stranden|gården|gård|skoven|bjerget|svinget|banke|hegnet)\.?\s+\d+\s?[a-z]?)(?![\p{L}\d])/iu;
export function addrHint(text) { const m = String(text || '').match(STREET_RX); return m ? m[1].replace(/\s+/g, ' ').trim() : null; }
export function nonWindowWords(text) { return String(text || '').toLowerCase().split(/[^a-zæøå0-9]+/).filter((w) => w && (NOT_WINDOW.test(w) || !(FILLER.test(w) || WINDOW_ROOT.test(w)))); }
/** Hvorfor skal kunden tjekkes? Flere adresser, eller aftaler med andet end vinduesvask. */
export function customerFlags(c, addresses, agreements) {
  const out = []; const adrs = addresses.filter((a) => a.customerId === c.id && !a.archived); if (adrs.length > 1) out.push(`${adrs.length} adresser`);
  for (const g of agreements.filter((a) => a.customerId === c.id && a.active !== false && !a.oneOff)) { const w = nonWindowWords(g.service); if (w.length) out.push(`"${g.service}"`); }
  return [...new Set(out)];
}

export function moveVisit(visits, agreement, visitId, newDate, mode, { by, at }, extraClosed = [], days = null) {
  const v = visits.find((x) => x.id === visitId);
  if (!v) throw new Error('Besøg findes ikke');
  if (v.status !== 'planlagt' && v.status !== 'udsat') throw new Error('Kun planlagte/udsatte besøg kan flyttes');
  const delta = diffDays(v.plannedDate, newDate);
  // 'flyttet' = flyttet i hånden én gang (holdes uden for helligdags-genberegning); 'forskudt' = rytmen er ændret
  const log = (x, from) => [...x.history, { at, by, action: mode === 'keep' ? 'flyttet' : 'forskudt', from, to: x.plannedDate, mode }];
  if (mode === 'keep') {
    return { agreement, visits: visits.map((x) => x.id === visitId
      ? (() => { const n = { ...x, plannedDate: newDate, status: 'planlagt' }; n.history = log(n, x.plannedDate); return n; })() : x) };
  }
  if (mode !== 'shift') throw new Error('Ukendt flyttetype');
  const rDelta = diffDays(v.rhythmDate, rhythmFor(newDate, extraClosed)); // ny grundrytme, så besøget lander på den valgte dato
  const ag = { ...agreement, anchorDate: addDays(agreement.anchorDate, rDelta) };
  return { agreement: ag, visits: visits.map((x) => {
    if (x.agreementId !== agreement.id || x.seriesIndex < v.seriesIndex) return x;
    if (x.status !== 'planlagt' && x.status !== 'udsat') return x;
    const r = rhythmDate(ag, x.seriesIndex);
    const n = { ...x, rhythmDate: r, plannedDate: x.id === visitId ? newDate : plannedOn(r, { days, weeks: agreement.intervalWeeks, min: newDate }, extraClosed), status: 'planlagt' }; delete n.lvl; // ny rytme – fulde dage udjævnes igen
    n.history = log(n, x.plannedDate);
    return n;
  }) , delta };
}

/** Dobbeltbooking: samme adresse planlagt mere end én gang samme dag. */
/**
 * Mistænkelige dobbeltbookinger: samme adresse samme dag, hvor enten opgaven er den samme to gange,
 * eller besøgene ligger på forskellige ruter. Flere forskellige opgaver på samme rute (fx vinduer + orangeri) er normalt.
 */
export function findDoubleBookings(visits) {
  const m = new Map();
  for (const v of visits) { if (v.status === 'aflyst' || v.status === 'forgaeves') continue; const k = `${v.addressId}|${v.plannedDate}`; m.set(k, [...(m.get(k) || []), v]); }
  const norm = (x) => String(x || '').toLowerCase().trim();
  return [...m.values()].filter((vs) => vs.length > 1 && (new Set(vs.map((v) => norm(v.service))).size < vs.length || new Set(vs.map((v) => v.routeId || '')).size > 1)).map((vs) => vs.map((v) => v.id));
}

/* ---------------- Faktureringskø ---------------- */
/** Besøg der er udført, men endnu ikke (succesfuldt) knyttet til en faktura. */
/** Binder linket sine besøg? Fejlede og erstattede links gør ikke (#111). Krediterede fakturaer og slettede kladder gør, indtil besøgene udtrykkeligt frigives. */
export const linkHoldsVisits = (l) => l.status !== 'fejl' && l.status !== 'erstattet' && !isReleased(l);
export const isReleased = (l) => (l.status === 'krediteret' || l.status === 'annulleret') && !!l.released;
/** Besøg, der er frigivet fra en krediteret faktura eller en slettet kladde: faktureres kun i hånden, aldrig automatisk. */
export const releasedVisits = (invoiceLinks) => new Set(invoiceLinks.filter(isReleased).flatMap((l) => l.visitIds));
export const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
/** Momsfri kun, når det udtrykkeligt er valgt på kunden. Det er betaleren, der afgør momsen (se services.payerOf). */
export const isVatFree = (c) => c?.vatLiable === false;
export const addVat = (net, vatFree) => round2(net * (vatFree ? 1 : 1.25));
/** Beløb inkl. moms: altid e-conomics eget tal, når det kendes; ellers et skøn (kun øve-udgave og gamle links). */
export const invoiceGross = (l) => l.gross ?? addVat(l.total || 0, l.vatFree);
export const invoiceRemainder = (l) => l.remainder ?? invoiceGross(l);
export function invoiceQueue(visits, invoiceLinks) {
  const linked = new Set(invoiceLinks.filter(linkHoldsVisits).flatMap((l) => l.visitIds));
  return visits.filter((v) => isBillable(v) && !linked.has(v.id));
}

/** Idempotensnøgle: afhænger kun af hvilke besøg der faktureres – samme besøg → samme nøgle. */
export const idempotencyKey = (visitIds) => 'inv:' + [...visitIds].sort().join(',');

/** Grupper køen pr. kunde (samlefaktura pr. kunde – kan slås fra). */
export function groupForInvoicing(queue, { perCustomer = true } = {}) {
  if (!perCustomer) return queue.map((v) => [v]);
  const g = new Map();
  for (const v of queue) g.set(v.customerId, [...(g.get(v.customerId) || []), v]);
  return [...g.values()];
}

/* ---------------- Telefonnumre / SMS ---------------- */
export function normalizePhone(raw) {
  if (!raw) return null;
  let s = String(raw).replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (/^\d{8}$/.test(s)) s = '+45' + s;
  if (/^45\d{8}$/.test(s)) s = '+' + s;
  return /^\+\d{8,15}$/.test(s) ? s : null;
}

/** GSM-7 vs. Unicode og antal SMS-dele (påvirker prisen). */
const GSM7 = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM7_EXT = '^{}\\[~]|€';
export function smsParts(text) {
  let len = 0; let unicode = false;
  for (const ch of text) { if (GSM7.includes(ch)) len += 1; else if (GSM7_EXT.includes(ch)) len += 2; else { unicode = true; break; } }
  if (unicode) { const n = [...text].length; return { encoding: 'UCS-2', parts: n <= 70 ? 1 : Math.ceil(n / 67), chars: n }; }
  return { encoding: 'GSM-7', parts: len <= 160 ? 1 : Math.ceil(len / 153), chars: len };
}

export function renderTemplate(tpl, vars) {
  return tpl.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? `{${k}}`));
}

/** Varsel-skabelonen siger "i morgen". Er besøget ikke i morgen (fx fredag → mandag), står der kun datoen. */
export const warnTemplate = (tpl, dateIso, todayIso) => (dateIso === addDays(todayIso, 1) ? tpl : tpl.replace(/i morgen[\s,–-]*(\(\{dato\}\)|\{dato\})/gi, '{dato}').replace(/i morgen/gi, '{dato}'));

/** → (besøg) => har kunden fået varsel om den dato, besøget ligger på nu? Varsler fra før #207 har ingen dato og gælder besøget, uanset hvor det ligger. */
export function warnedFor(messages) {
  const m = new Map();
  for (const x of messages) if (x.clientRef?.startsWith('varsel:')) { const id = x.clientRef.slice(7); if (!m.has(id)) m.set(id, new Set()); m.get(id).add(x.forDate || '*'); }
  return (v) => { const s = m.get(v.id); return !!s && (s.has('*') || s.has(v.plannedDate)); };
}
/** Beskeder fra den tidligere testknap blev aldrig sendt, selv om status er "afsendt"/"leveret". */
export const isMockSms = (m) => m.dir === 'ud' && String(m.providerId || '').startsWith('mock-');
export const smsStatus = (m) => (isMockSms(m) ? 'test, ikke sendt' : m.status);

/** Indgående SMS → kunde via normaliseret nummer. Flere kunder med samme nummer → manuel. */
export function matchInbound(phone, customers) {
  const p = normalizePhone(phone);
  const hits = customers.filter((c) => normalizePhone(c.phone) === p);
  return hits.length === 1 ? hits[0].id : null;
}

/* ---------------- Provision ---------------- */
/**
 * Provision pr. medarbejder. Har besøget en fordeling (visit.split = [{employeeId, pct}]) bruges den
 * (som "Fordeling af kunde" i SkvizBiz – resten tilfalder firmaet). Ellers: udførende medarbejder × sats.
 * Grundlag: udført beløb ekskl. moms (konfigurerbart), periode efter udførelsesdato.
 */
export function commission(visits, { rate = 0.35, rates = {}, from, to, inclVat = false, vatRate = 0.25 } = {}) {
  const per = {};
  for (const v of visits) {
    if (!isBillable(v) || !v.completion) continue;
    const d = v.completion.at.slice(0, 10);
    if ((from && d < from) || (to && d > to)) continue;
    const base = inclVat ? visitTotal(v) * (1 + vatRate) : visitTotal(v);
    const split = v.split?.length ? v.split : [{ employeeId: v.completion.by, pct: (rates[v.completion.by] ?? rate) * 100 }];
    for (const sp of split) {
      if (!sp.pct) continue;
      const e = (per[sp.employeeId] ||= { base: 0, visits: 0, commission: 0 });
      e.base += base; e.visits += 1; e.commission += base * sp.pct / 100;
    }
  }
  for (const k in per) { per[k].commission = Math.round(per[k].commission * 100) / 100; per[k].rate = per[k].base ? per[k].commission / per[k].base : 0; }
  return per;
}

/* ---------------- Ruter ----------------
 * En rute kører hver route.intervalWeeks uge fra route.anchorDate (fx "Bindslev", hver 4. uge, næste 11/11).
 * Kunder på ruten har interval = et multiplum af rutens (4u, 8u, 12u …). Som i SkvizBiz.
 */
export function routeRuns(route, iso) {
  if (!route?.anchorDate || !route.intervalWeeks) return false;
  const d = diffDays(route.anchorDate, iso); const step = route.intervalWeeks * 7;
  return ((d % step) + step) % step === 0;
}
export function nextRouteDate(route, fromIso) {
  if (!route?.anchorDate || !route.intervalWeeks) return null;
  const step = route.intervalWeeks * 7; const d = diffDays(route.anchorDate, fromIso);
  return addDays(fromIso, (((-d % step) + step) % step));
}
export function agreementFitsRoute(agreement, route) {
  if (!route || !agreement.intervalWeeks) return true;
  return routeRuns(route, agreement.anchorDate) && agreement.intervalWeeks % route.intervalWeeks === 0;
}
/** Blev besøget fastholdt på sin dato, da kundens ugedage blev ændret (services.setWishDays)? Så bliver det dér, til dagen er kørt. Kun en lukkedag ophæver det. */
export const heldVisit = (v, closed = []) => !!v.held && v.held === v.plannedDate && !isClosedDay(v.plannedDate, closed);
/** Besøg flyttet i hånden "kun denne gang" (moveVisit keep / ferieflytning): datoen er et bevidst valg og ligger fast (som services.movableVisit). */
export const handMoved = (v) => (v.history || []).some((h) => h.action === 'flyttet');
/** Enkeltbesøg ("Ikke fast"-kunder eller ekstra besøg). Id indeholder dato → samme dag kan ikke bookes to gange. */
export function manualVisit(agreement, dateIso, existing = []) {
  const id = `${agreement.id}@${dateIso}`;
  if (existing.some((v) => v.id === id)) throw new Error('Der er allerede booket et besøg den dag');
  return { id, agreementId: agreement.id, customerId: agreement.customerId, addressId: agreement.addressId, routeId: agreement.routeId,
    seriesIndex: -1, rhythmDate: dateIso, plannedDate: dateIso, status: 'planlagt', price: priceAt(agreement, dateIso), service: agreement.service,
    durationMin: agreement.durationMin ?? 15, completion: null, history: [], manual: true };
}
export const hm = (min) => `${Math.floor(min / 60)}:${String(Math.round(min % 60)).padStart(2, '0')}`;
/** Antal besøg pr. år for en aftale (52 uger / interval × andel af året i sæson). */
export const visitsPerYear = (ag) => (ag.active && ag.intervalWeeks ? (52 / ag.intervalWeeks) * (ag.seasonMonths?.length ? ag.seasonMonths.length / 12 : 1) : 0);
export const annualRevenue = (ag) => (ag.active && ag.intervalWeeks ? (ag.price * 52) / ag.intervalWeeks * (ag.seasonMonths?.length ? ag.seasonMonths.length / 12 : 1) : 0);
