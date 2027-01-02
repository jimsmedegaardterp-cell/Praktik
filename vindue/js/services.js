// Applikationslag: binder domæne + data + adaptere sammen og skriver auditlog.
// Svarer til det, der i produktion kører på serveren (med server-side adgangskontrol).
import * as D from './domain.js';
import { localOptimal, km, routeOrderBest, windowDay } from './dayplan.js';
import { sameName, cleanEan, customerPayload } from './adapters.js';
import { deleteCheck, eraseCustomer, eraseDeleted, eraseConflicts, setLoose } from './erase.js';

export const uid = (p = 'id') => p + '_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const now = () => new Date().toISOString();

export function emptyDb() {
  return { customers: [], addresses: [], agreements: [], routes: [], employees: [], visits: [], invoiceLinks: [], customerNotes: [],
    smsMessages: [], audit: [], closedDays: [], templates: {}, mock: { economic: {}, sms: {} }, settings: { commissionRate: 0.35, perCustomerInvoice: false } };
}

export function audit(db, by, action, ref, detail = {}) {
  db.audit.unshift({ id: uid('a'), at: now(), by, action, ref, detail });
  if (db.audit.length > 2000) db.audit.length = 2000;
}

/** Synk-konflikt i auditloggen med begge versioner fuldt (holdbar sammen med db; synkes til serveren). */
export function auditSyncConflict(db, by, c) {
  audit(db, by || '-', 'sync.conflict', `${c.kind}/${c.id}`, { take: c.take, note: c.note, local: c.local ?? null, server: c.server ?? null });
}

/* --------- Rolle-tjek (i produktion: på serveren for hver handling) --------- */
export function can(user, action) {
  const admin = ['customer.edit', 'agreement.edit', 'invoice.approve', 'invoice.book', 'sms.send', 'visit.correct', 'visit.move', 'audit.view', 'economy.view', 'route.edit'];
  const employee = ['visit.complete', 'route.viewOwn', 'sms.send'];
  if (user.role === 'admin') return admin.includes(action) || employee.includes(action);
  return employee.includes(action);
}
function require_(user, action) { if (!can(user, action)) throw new Error(`Ingen adgang: ${action}`); }

/* --------- Planlægning --------- */
/** Kundernes ugedage (kundekortet): (kunde-id) => dage eller null. Slås op én gang, så store lister er hurtige. */
const wishOf = (db) => { const m = new Map(); for (const c of db.customers || []) { const d = D.wishDays(c); if (d) m.set(c.id, d); } return (id) => m.get(id) || null; };
/** Aftalens gange i perioden, på kundens ugedage og tidligst `min`. */
export const visitsOf = (db, a, from, to, existing = [], min = from) => D.generateVisits(a, from, to, existing, db.closedDays, { days: D.wishDays((db.customers || []).find((c) => c.id === a.customerId)), min });
/** Hvor lander et besøg ud fra rytmen? days = kundens ugedage, base = datoen (uden udjævning), ok = må det ligge den dag? */
function landing(db) {
  const closed = db.closedDays || [], days = wishOf(db), weeks = new Map(db.agreements.map((a) => [a.id, a.intervalWeeks]));
  const of = (v) => days(v.customerId); return { days: of, next: (v, min) => D.plannedOn(D.addDays(v.rhythmDate, (weeks.get(v.agreementId) || 52) * 7), { days: of(v), weeks: weeks.get(v.agreementId), min }, closed), ok: (v, d) => !of(v) || of(v).includes(D.weekday(d)), base: (v, min = '') => D.plannedOn(v.rhythmDate, { days: of(v), weeks: weeks.get(v.agreementId), min }, closed) };
}
/** Kommende besøg, der ligger på en ugedag, kunden ikke kan (flyttet i hånden, eller ingen anden mulighed). dates = kun de datoer. */
export function wishBreaks(db, { from = '', dates = null, customerId = null } = {}) {
  const L = landing(db); return db.visits.filter((v) => isOpen(v) && v.plannedDate >= from && (!dates || dates.includes(v.plannedDate)) && (!customerId || v.customerId === customerId) && !L.ok(v, v.plannedDate)).sort((a, b) => (a.plannedDate < b.plannedDate ? -1 : 1));
}
export function planAhead(db, untilIso, fromIso) {
  let added = 0;
  for (const ag of db.agreements) {
    const mine = db.visits.filter((v) => v.agreementId === ag.id);
    // start fra sidste eksisterende indeks for at undgå at genskabe gamle besøg
    const from = mine.length ? D.addDays(mine.reduce((m, v) => (v.rhythmDate > m ? v.rhythmDate : m), ''), 1) : (fromIso || ag.anchorDate);
    const nv = visitsOf(db, ag, from < ag.anchorDate ? ag.anchorDate : from, untilIso, mine);
    db.visits.push(...nv); added += nv.length;
  }
  return added;
}

export function registerVisit(db, user, visitId, payload) {
  require_(user, 'visit.complete');
  const i = db.visits.findIndex((v) => v.id === visitId);
  if (i < 0) throw new Error('Besøg findes ikke');
  const v = db.visits[i];
  if (user.role !== 'admin' && v.routeId && !db.routes.find((r) => r.id === v.routeId && r.employeeId === user.employeeId))
    throw new Error('Ingen adgang: besøget ligger ikke på din rute');
  if (payload.price != null && payload.price !== v.price && user.role !== 'admin') {
    const maxPct = 0.2; // prisjustering > 20 % kræver admin-godkendelse
    if (Math.abs(payload.price - v.price) / v.price > maxPct) payload = { ...payload, price: v.price, note: (payload.note || '') + ` [Prisforslag ${payload.price} kr afventer godkendelse]` };
  }
  let twice = [];
  if (NOT_DONE.has(payload.result)) { // ekstraopgaverne blev heller ikke lavet: de gemmes på registreringen som en påmindelse, aldrig som noget, der faktureres
    const missed = (payload.extras ?? db.vdraft?.[visitId]?.extras ?? []).filter((x) => x?.text && x.fast?.done !== 'ok').map((x) => ({ ...x, rid: x.rid || uid('x') })); // en godkendt fast ydelse kommer af sig selv
    payload = { ...payload, extras: undefined, missed };
  } else if (payload.extras?.some((x) => x?.rid)) { // samme ekstraopgave bekræftet på to enheder: kun den første faktureres
    const billed = extraIds(db, visitId, D.isBillable); twice = payload.extras.filter((x) => billed.has(x?.rid)); if (twice.length) payload = { ...payload, extras: payload.extras.filter((x) => !twice.includes(x)) };
  }
  const r = D.completeVisit(v, { ...payload, by: user.employeeId || user.id, at: payload.at || now() });
  if (r.changed) {
    db.visits[i] = r.visit; audit(db, user.id, 'visit.' + payload.result, visitId, { opId: payload.opId, price: r.visit.price });
    const c = db.customers.find((x) => x.id === v.customerId); // "Husk næste gang" er engangsnote – den er først brugt, når arbejdet er udført (ikke ved aflyst/sprunget over/forgæves)
    if (c?.rememberNext && D.isBillable(r.visit) && !v.oneOff) { // en enkelt opgave (addTask) bruger ikke noten til næste vask
      r.visit.history.push({ at: payload.at || now(), action: 'husk', note: c.rememberNext }); c.rememberNext = ''; }
    for (const x of twice) r.visit.history.push(takenEntry(r.visit, x));
    if (NOT_DONE.has(payload.result) && db.vdraft) delete db.vdraft[visitId];
  }
  return r;
}

/* Ekstraopgaver fra besøg, der blev sprunget over, aflyst eller var forgæves (#118 punkt 14). De står på registreringen (completion.missed) og vises
 * på kundens åbne besøg på samme adresse, til en af dem er bekræftet. Om en påmindelse er brugt, udledes af ekstraopgavens rid – så en fjernet
 * ekstraopgave, en fortrydelse og synk mellem enheder giver det rigtige af sig selv. */
const NOT_DONE = new Set(['aflyst', 'forgaeves']);
const isOpen = (v) => v.status === 'planlagt' || v.status === 'udsat';
/** rid for ekstraopgaver, der er registreret eller skrevet på et (andet) besøg. */
function extraIds(db, exceptId, which = (v) => D.isBillable(v) || isOpen(v)) {
  const out = new Set(); for (const v of db.visits) if (v.id !== exceptId && which(v)) for (const x of (isOpen(v) ? db.vdraft?.[v.id]?.extras : v.extras) || []) if (x?.rid) out.add(x.rid);
  return out;
}
/** Ekstraopgaven er taget af registreringen, fordi et andet besøg har den. Opgaven gemmes i historikken, så den kan lægges tilbage, hvis det andet besøg fortrydes. */
const TAKEN = 'ekstraopgave allerede registreret på et andet besøg'; const takenEntry = (v, x) => ({ at: v.completion.at, action: TAKEN, note: x.text, x });
/**
 * Samme ekstraopgave bekræftet på flere besøg, fx på to enheder uden net: præcis ét udført besøg beholder den. Alle enheder når til det samme ud fra de
 * samme data: 1) besøget på den faktura, der har opgaven, 2) et besøg, lønnen er afregnet for, 3) det først registrerede. Fortrydes det, går opgaven til det næste.
 * Kører på admins enhed (har alle besøg) efter synk og før fakturering og lønafregning. To fakturaer med samme opgave kan kun opstå uden databasens lås og røres ikke.
 */
export function settleExtras(db) {
  const cands = new Map(); const add = (rid, c) => { if (!cands.has(rid)) cands.set(rid, []); cands.get(rid).push(c); };
  for (const v of db.visits) { if (!D.isBillable(v) || !v.completion) continue; const has = new Set();
    for (const x of v.extras || []) if (x?.rid) { has.add(x.rid); add(x.rid, { v, x, has: true }); }
    for (const h of v.history || []) if (h.action === TAKEN && h.x?.rid && h.at === v.completion.at && !has.has(h.x.rid)) { has.add(h.x.rid); add(h.x.rid, { v, x: h.x, has: false }); } }
  // et link, der endnu ikke har reserveret noget (uden rids og uden kladde), afgør ingenting
  const linkOf = (id) => db.invoiceLinks.find((l) => l.visitIds.includes(id) && l.status !== 'erstattet' && !D.isReleased(l) && (l.rids || !['fejl', 'afventer', 'kobling'].includes(l.status))); let n = 0;
  const put = (v, extras, entry) => { const i = db.visits.findIndex((w) => w.id === v.id); const w = db.visits[i]; const seen = w.history.some((h) => h.action === entry.action && h.at === entry.at && h.x?.rid === entry.x?.rid);
    const { extras: _, ...rest } = w; db.visits[i] = { ...rest, ...(extras.length ? { extras } : {}), history: seen ? w.history : [...w.history, entry] }; n++; };
  const now_ = (v) => db.visits.find((w) => w.id === v.id).extras || [];
  for (const [rid, cs] of cands) {
    for (const c of cs) { const l = linkOf(c.v.id); c.billed = !!l && (l.rids ? l.rids.includes(rid) : c.has); c.closed = !!l && !c.billed; } // closed: faktureret uden opgaven
    const billed = cs.filter((c) => c.billed); if (billed.length > 1) continue;
    const win = billed[0] || cs.filter((c) => !c.closed).sort((a, b) => !!b.v.payroll - !!a.v.payroll || a.v.completion.at.localeCompare(b.v.completion.at) || a.v.id.localeCompare(b.v.id))[0]; if (!win) continue;
    for (const c of cs) if (c !== win && c.has) put(c.v, now_(c.v).filter((x) => x?.rid !== rid), takenEntry(c.v, c.x));
    if (!win.has) put(win.v, [...now_(win.v), win.x], { at: win.v.completion.at, action: 'ekstraopgave lagt tilbage', note: win.x.text, x: win.x });
    for (const v of db.visits) { const d = isOpen(v) && db.vdraft?.[v.id]; if (!d?.extras?.some((x) => x?.rid === rid)) continue; // står den også på et åbent besøg, er den allerede lavet
      const extras = d.extras.filter((x) => x?.rid !== rid); db.vdraft[v.id] = { ...d, extras }; if (!extras.length) delete db.vdraft[v.id].extras; if (!Object.keys(db.vdraft[v.id]).length) delete db.vdraft[v.id]; n++; }
  }
  return n;
}
/** Ubekræftede påmindelser, nyeste først: [{ rid, visitId, date, status, customerId, addressId, x }] */
export function missedExtras(db) {
  const vs = db.visits.filter((v) => v.completion?.missed?.length && NOT_DONE.has(v.status)).sort((a, b) => b.plannedDate.localeCompare(a.plannedDate)); if (!vs.length) return [];
  const used = extraIds(db); const out = [];
  for (const v of vs) for (const x of v.completion.missed) if (!used.has(x.rid)) { used.add(x.rid); out.push({ rid: x.rid, visitId: v.id, date: v.plannedDate, status: v.status, customerId: v.customerId, addressId: v.addressId, x }); }
  return out;
}
/** Påmindelser, der hører til et åbent besøg. */
export const missedFor = (list, v) => (isOpen(v) ? list.filter((m) => m.customerId === v.customerId && m.addressId === v.addressId && m.date <= v.plannedDate) : []);
/** Bekræft en påmindelse: den bliver en almindelig ekstraopgave på besøget og kommer med på faktura og provision, når besøget meldes udført. */
export function takeMissed(db, user, visitId, rid) {
  require_(user, 'visit.complete'); const v = db.visits.find((x) => x.id === visitId); const m = v && missedFor(missedExtras(db), v).find((x) => x.rid === rid); if (!m) throw new Error('Påmindelsen er allerede brugt eller fjernet');
  const d = (db.vdraft ||= {})[visitId] || {}; db.vdraft[visitId] = { ...d, extras: [...(d.extras || []), m.x] }; return m.x;
}
/** Opgaven skal ikke laves alligevel (kun admin). */
export function forgetMissed(db, user, rid) {
  require_(user, 'visit.correct'); let ref = null;
  db.visits = db.visits.map((v) => { const x = v.completion?.missed?.find((y) => y.rid === rid); if (!x) return v; ref ||= v.id;
    const { missed, ...completion } = v.completion; const rest = missed.filter((y) => y.rid !== rid);
    return { ...v, completion: rest.length ? { ...completion, missed: rest } : completion, history: [...v.history, { at: now(), by: user.id, action: 'ekstraopgave fjernet', note: x.text }] }; });
  if (ref) audit(db, user.id, 'visit.extraForget', ref); return !!ref;
}

/**
 * Enkelt opgave på en kunde ("+ Ny opgave"): udført (klar til fakturering) eller planlagt. Gemmes som en aftale uden interval med ét besøg, så fakturering,
 * flytning, fortryd og løn virker som for alle andre besøg. Alt kontrolleres, før noget ændres. → besøget
 * task: { customerId, addressId, text, price, date, durationMin, routeId, done, employeeId (får provision; ellers ingen), pct }
 */
export function addTask(db, user, { customerId, addressId, text, price, date, durationMin = 60, routeId = null, done = false, employeeId = null, pct = 0, taskId = uid('ag') }, { nowIso = now() } = {}) {
  require_(user, 'agreement.edit'); const had = db.visits.find((x) => x.agreementId === taskId); if (had) return had; // samme dialog sendt to gange → samme besøg, og dermed samme faktura
  const today = D.dkDate(nowIso); const service = String(text || '').trim(); const p = D.round2(Number(price));
  if (!db.customers.some((c) => c.id === customerId && !c.deleted)) throw new Error('Kunden findes ikke længere');
  if (!db.addresses.some((a) => a.id === addressId && a.customerId === customerId)) throw new Error('Vælg en adresse');
  if (!service) throw new Error('Skriv, hvad opgaven er'); if (price === '' || price == null || !Number.isFinite(p) || p < 0) throw new Error('Skriv en pris');
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? new Date(date + 'T00:00:00Z') : null; if (!day || Number.isNaN(+day) || day.toISOString().slice(0, 10) !== date) throw new Error('Vælg en dato');
  const at = date === today ? nowIso : `${date}T11:00:00.000Z`; const from = db.settings.economic?.enabled ? db.settings.economic.invoiceFrom : null;
  if (done && date > today) throw new Error('En udført opgave kan ikke ligge i fremtiden – vælg "Skal laves"');
  if (done && from && at < from) throw new Error(`Datoen er før, e-conomic blev taget i brug (${D.dkDate(from)}). Arbejdet faktureres i SkvizBiz`);
  const ag = { id: taskId, customerId, addressId, routeId: routeId || null, service, invoiceText: '', price: p, intervalWeeks: 0, durationMin: Math.max(1, Math.round(Number(durationMin)) || 60), anchorDate: date, seasonMonths: [], active: true, oneOff: true };
  const v = { ...D.manualVisit(ag, date), oneOff: true }; db.agreements.push(ag); db.visits.push(v); audit(db, user.id, 'task.add', v.id, { price: p, date, done });
  // split med 0 % = udtrykkeligt ingen provision (en tom fordeling ville give den, der registrerer, sin sats)
  if (done) registerVisit(db, user, v.id, { result: 'udfoert', opId: uid('op'), at, split: [{ employeeId: employeeId || user.employeeId || user.id, pct: employeeId ? pct : 0 }] });
  return db.visits.find((x) => x.id === v.id);
}
/**
 * Må en registrering fortrydes uden net og uden fakturalås? Kun når den beviseligt aldrig har forladt enheden: der er intet net nu, og der har hverken været en
 * gennemført synk eller et synkforsøg siden (et forsøg kan være nået frem, selv om svaret gik tabt). Spørges ved trykket, ikke da dialogen blev åbnet.
 */
export const neverLeft = ({ at, online, syncedAt, triedAt }) => !online && !!syncedAt && Date.parse(at) > Math.max(+syncedAt, +triedAt || 0);
/** Det, brugeren har set, da fortrydelsen blev valgt: registreringen og dens lønkørsler. Er en af dem ændret imens (synk, anden enhed), gælder valget ikke længere. */
export const regKey = (v) => JSON.stringify([v?.completion?.at ?? null, D.payStamps(v).map((p) => p.run)]);
/** Det, brugeren får at vide i dialogen: øve eller rigtig, kladde eller bogføring, hvem der betaler, og hvilket regnskab. Ændrer det sig (synk), gælder svaret ikke længere. */
export function taskIntent(db, customerId, economic) {
  const c = db.customers.find((x) => x.id === customerId); const e = db.settings.economic || {}; const real = !!economic?.real;
  return { book: real && !draftsOnly(db, economic), key: JSON.stringify([real, draftsOnly(db, economic), payerOf(db, c)?.id ?? null, real ? economic.agreement : null, e.sendEmail !== false]) };
}
/**
 * "Udført – lav fakturaen nu". Opgaven skal være gemt på enheden og hos serveren, FØR e-conomic kaldes: ellers kunne den forsvinde, mens fakturaen blev stående,
 * og blive lavet igen som en ny opgave. shown = taskIntent, da dialogen blev åbnet. persist/sync → true ved succes. → { visit, link } eller { visit, queued: hvorfor }
 */
const tasksRunning = new WeakMap(); // db → Map(taskId → løfte): dobbeltklik får det første kalds svar
export function invoiceTask(db, user, task, opts) {
  if (!tasksRunning.has(db)) tasksRunning.set(db, new Map()); const running = tasksRunning.get(db); if (running.has(task.taskId)) return running.get(task.taskId);
  const p = invoiceTaskNow(db, user, task, opts).finally(() => running.delete(task.taskId)); running.set(task.taskId, p); return p;
}
async function invoiceTaskNow(db, user, task, { shown, economic, persist, sync }) {
  if (!task.taskId) throw new Error('Opgaven mangler et id');
  const same = () => taskIntent(db, task.customerId, economic()).key === shown.key;
  if (!same()) throw new Error('Opsætningen eller betaleren er ændret, mens vinduet var åbent. Luk det, og prøv igen. Intet er gemt');
  const mine = !db.visits.some((v) => v.agreementId === task.taskId); const visit = addTask(db, user, { ...task, done: true });
  const earlier = liveLinkOf(db, visit.id); if (earlier && earlier.status !== 'fejl') return { visit, link: earlier }; // genforsøg efter succes
  if (!(await persist())) {
    if (!mine) throw new Error('Kunne ikke gemme på enheden. Opgaven ligger allerede i fakturakøen. Intet er sendt'); // gemt af et tidligere forsøg: røres aldrig
    db.visits = db.visits.filter((v) => v.id !== visit.id); db.agreements = db.agreements.filter((a) => a.id !== visit.agreementId); audit(db, user.id, 'task.drop', visit.id, {}); // skærmen må ikke vise noget, der er væk ved næste start
    throw new Error('Opgaven kunne ikke gemmes på enheden. Intet er sendt'); }
  if (!(await sync())) return { visit, queued: 'der er ikke synkroniseret' };
  const eco = economic(); // "synkroniseret" er ikke nok: netop denne registrering skal kunne læses på serveren
  if (eco.real) { const row = eco.lock?.visit ? await eco.lock.visit(visit.id).catch(() => null) : null; if (row?.completion?.opId !== visit.completion?.opId) return { visit, queued: 'den kunne ikke findes på serveren endnu' }; }
  if (!same()) return { visit, queued: 'opsætningen eller betaleren er lige blevet ændret' };
  const [link] = await approveAndBook(db, user, [visit.id], economic(), { book: shown.book }); return link ? { visit, link } : { visit, queued: 'den er ændret på en anden enhed' };
}
/** Som registerVisit, men en fejl (fx besøget er fjernet på en anden enhed) bliver til en konflikt, så resten af en samlet handling fortsætter. */
export function tryRegister(db, user, visitId, payload) { try { return registerVisit(db, user, visitId, payload); } catch (e) { return { changed: false, conflict: e.message }; } }

/** Fortryd en registrering (kun admin). Ekstraopgaver og provision lægges tilbage i kladden, og "Husk næste gang" kommer tilbage. Er lønnen afregnet, giver det en modpost (payrollPending).
 * cancelTask: en enkelt opgave (addTask) aflyses i samme trin. Den slettes ikke: lønkørsler, modpost og advarslen om en gammel faktura hænger på besøget. */
export function undoRegistration(db, user, visitId, { reason = '', hold = null, cancelTask = false } = {}) {
  require_(user, 'visit.correct');
  const i = db.visits.findIndex((v) => v.id === visitId); if (i < 0) throw new Error('Besøg findes ikke');
  const v = db.visits[i]; const why = D.undoBlock(v, db.invoiceLinks); if (why) throw new Error(why);
  const { visit, draft } = D.undoVisit(v, { by: user.id, at: now(), reason, hold });
  const from = v.history.map((h) => h.action).lastIndexOf(v.status); const used = v.history.slice(from + 1).find((h) => h.action === 'husk')?.note; // noten, som netop denne registrering brugte
  const c = db.customers.find((x) => x.id === v.customerId); if (used && c && !String(c.rememberNext || '').includes(used)) c.rememberNext = [used, c.rememberNext].filter(Boolean).join(' · ');
  if (draft.extras) { const used = extraIds(db, visitId); draft.extras = draft.extras.filter((x) => !used.has(x?.rid)); if (!draft.extras.length) delete draft.extras; } // allerede bekræftet på et andet besøg
  db.visits[i] = visit; db.vdraft ||= {}; if (Object.keys(draft).length) db.vdraft[visitId] = draft; else delete db.vdraft[visitId];
  audit(db, user.id, 'visit.undo', visitId, { from: v.status, total: D.visitTotal(v), completedBy: v.completion.by, completedAt: v.completion.at, reason });
  eraseDeleted(db); // arbejde for en slettet kunde (kom ind senere fra en offline enhed) forsvinder helt, når det fortrydes
  if (!cancelTask || !visit.oneOff || !db.visits.includes(visit)) return visit;
  return registerVisit(db, user, visitId, { result: 'aflyst', opId: uid('op'), note: reason, extras: [] }).visit; // extras: [] = ingen påmindelse om opgavens ekstraarbejde
}

/**
 * Fortryd, når rigtig fakturering er slået til: besøget reserveres først i databasens fakturalås (samme lås, som serverfunktionen tager, før en
 * kladde oprettes). Så kan ingen anden enhed fakturere det – heller ikke en, der ikke har hentet fortrydelsen endnu. Er besøget allerede
 * reserveret af en faktura, afvises fortrydelsen. Reservationen består, til besøget er registreret igen og skal faktureres (se dropHold).
 * send() skriver fortrydelsen til den fælles database → true, når den står der. Lige før besøget ændres, sammenlignes både enhedens og serverens
 * kopi med det, der blev valgt (regKey). Når lønnen at blive afregnet derefter, beholder synk stemplet, og der kommer en modpost (sync.js, keepPay).
 */
export async function undoReserved(db, user, visitId, { reason = '', economic, send, cancelTask = false } = {}) {
  require_(user, 'visit.correct');
  return serial(db, async () => {
    const find = () => db.visits.find((x) => x.id === visitId); const v = find(); const why = D.undoBlock(v, db.invoiceLinks); if (why) throw new Error(why);
    const at = v.completion.at, key = regKey(v); const a = await lockAgreement(economic); let hold, res;
    for (let n = 1; n < 20; n++) { hold = HOLD + visitId + '|' + at + (n > 1 ? '#' + n : ''); res = await economic.lock.call('invoice_reserve', { a, r: hold, visits: [visitId] });
      if (res.state === 'conflict' && res.refs.every((r) => (v.history || []).some((h) => h.hold === r))) { // reserveret af en tidligere fortrydelse
        for (const r of res.refs) if (await dropHold(db, economic, r, v) !== 'ok') throw new Error(HOLDING); n--; continue; }
      if (res.state !== 'released') break; } // et tidligere forsøg blev opgivet og er spærret → næste nummer
    if (res.state === 'conflict') throw new Error('Besøget er på en faktura, eller en faktura er ved at blive oprettet på en anden enhed. Synkronisér, og se under Fakturering.');
    if (res.state !== 'ok') throw new Error('Et tidligere forsøg er ikke afsluttet – prøv igen om 10 minutter');
    const done = () => economic.lock.call('invoice_done', { a, r: hold, l: res.lease });
    try { const row = await economic.lock.visit?.(visitId); if (regKey(find()) !== key || (row && regKey(row) !== key)) throw new Error('Besøget eller lønnen er ændret imens, måske på en anden enhed. Intet er fortrudt. Synkronisér, og se det igen.');
      undoRegistration(db, user, visitId, { reason, hold, cancelTask }); }
    catch (e) { await done().catch(() => null); await dropHold(db, economic, hold, v, true).catch(() => null); throw e; }
    // låsen slippes først, når fortrydelsen kan ses på serveren; indtil da (højst 10 min.) kan ingen anden enhed tro, at forsøget blev opgivet
    if (await send()) await done().catch(() => null);
    return find();
  });
}
const HOLD = 'FORTRYD-', HOLDING = 'Registreringen er ved at blive fortrudt på en anden enhed – prøv igen om 10 minutter';
const lockAgreement = async (economic) => { const n = (await economic.ping()).agreementNumber; if (!n) throw new Error('e-conomic oplyste ikke aftalenummeret');
  if (economic.real && !economic.agreement) throw new Error('Appen er ikke bekræftet til regnskabet – se Admin → e-conomic');
  if (economic.real && String(n) !== economic.agreement) throw new Error(`Nøglen i Supabase hører til aftale ${n}, men appen er sat op til aftale ${economic.agreement} – se Admin → e-conomic`); return String(n); };
/**
 * Frigiv en fortrydelses reservation, så besøget kan faktureres (eller fortrydes) igen. Kun når besøget er registreret på ny efter netop den
 * fortrydelse, eller når serveren viser, at fortrydelsen aldrig blev til noget. → 'ok' | 'busy' | 'undone' (fortrudt på en anden enhed; besøget er hentet)
 */
async function dropHold(db, economic, ref, visit, sure = false) {
  const has = (x) => (x?.history || []).some((h) => h.hold === ref); const a = await lockAgreement(economic); const { call } = economic.lock;
  const b = await call('invoice_release_begin', { a, r: ref }); if (b.state === 'released') return 'ok'; if (b.state !== 'ok') return 'busy';
  const end = (why) => call('invoice_release_end', { a, r: ref, l: b.lease, why });
  try { if (!sure && !has(visit)) { const row = await economic.lock.visit(visit.id);
    if (has(row)) { await end(null); const i = db.visits.findIndex((x) => x.id === visit.id); if (i >= 0) db.visits[i] = row; return 'undone'; } } }
  catch (e) { await end(null).catch(() => null); throw e; }
  return (await end('erstattet')) ? 'ok' : 'busy';
}

/**
 * Færdigmelding af en hel rute (som i SkvizBiz). entries: [{ visitId, result, cashAmount, service, note, split }]
 * result 'aaben' = ikke udført endnu (røres ikke). opId er fast pr. besøg → gentagelse giver ingen dobbeltregistrering.
 */
export function finishRoute(db, user, entries) {
  const out = { done: 0, skipped: 0, conflicts: [], failed: [] };
  for (const e of entries) {
    if (!e.result || e.result === 'aaben') { out.skipped++; continue; }
    const r = tryRegister(db, user, e.visitId, { result: e.result, opId: 'fm:' + e.visitId, cashAmount: Number(e.cashAmount) || 0, payMethod: e.payMethod, service: e.service, note: e.note, split: e.split, extras: e.extras });
    if (r.conflict) { out.conflicts.push(r.conflict); out.failed.push({ visitId: e.visitId, reason: r.conflict }); } else if (r.changed) out.done++;
  }
  audit(db, user.id, 'route.finish', '-', out);
  return out;
}

/** Det, der er skrevet på et besøg, før det er udført (kladden), og som skal følge med, når besøget flyttes: opgave og ekstraopgaver. */
export function keepDraft(draft) {
  const extras = (draft?.extras || []).filter((x) => x?.text); const out = {};
  if (draft?.service) out.service = draft.service; if (extras.length) out.extras = extras;
  return Object.keys(out).length ? out : null;
}
/** Marker flere besøg udført på én gang: ekstraopgaver, ændret opgave og provision fra kladden kommer med (faktura og løn). splitOf(v) = rutens normale provision. */
export function finishBulk(db, user, visits, { note = '', splitOf = () => undefined } = {}) {
  const out = { done: 0, conflicts: [], failed: [] }; const drafts = (db.vdraft ||= {});
  for (const v of visits) {
    const d = drafts[v.id] || {};
    const r = tryRegister(db, user, v.id, { result: 'udfoert', opId: 'bulk:' + v.id + ':' + v.plannedDate, note, ...keepDraft(d), split: d.split ?? splitOf(v) });
    if (r.conflict) { out.conflicts.push(r.conflict); out.failed.push({ visitId: v.id, reason: r.conflict }); } else { if (r.changed) out.done++; delete drafts[v.id]; }
  }
  return out;
}

/** Flyt (mode keep/shift) eller aflys (mode skip) flere besøg. Kan ét ikke (fx ændret på en anden enhed), fortsætter resten. → { done, failed } */
export function moveBulk(db, user, visits, { mode, date, note = '' }) {
  const out = { done: 0, failed: [] };
  for (const v of visits) {
    let why, changed = true;
    if (mode === 'skip') ({ conflict: why, changed } = tryRegister(db, user, v.id, { result: 'aflyst', opId: 'bulk-aflys:' + v.id + ':' + v.plannedDate, note }));
    else try { moveVisit(db, user, v.id, date, mode); } catch (e) { why = e.message; }
    if (why) out.failed.push({ visitId: v.id, reason: why }); else if (changed) out.done++;
  }
  return out;
}

/** Ret en aftale: planlagte besøg følger med. Ved ændret rytme/sæson/aktiv genplanlægges de; ellers får de ny opgave, pris og tid – og ny rute,
 * medmindre besøget "kun denne gang" er lagt på en anden rute.
 * vals.price er prisen i dag. Er den ændret (eller vals.dropNext sat), gælder den fra nu af, og kommende reguleringer bortfalder; ellers består de. */
export function updateAgreement(db, a, { price, dropNext, ...vals }, todayIso) {
  const cur = D.priceAt(a, todayIso); const newPrice = price != null && price !== cur;
  if (newPrice || dropNext) { a.price = newPrice ? price : cur; if (a.priceHistory) a.priceHistory = a.priceHistory.filter((h) => h.from <= todayIso);
    if (newPrice && a.priceHistory?.length) a.priceHistory.push({ from: todayIso, old: cur, new: price, at: now(), manual: true }); } // er aftalen reguleret før, skal historikken også kende rettelsen
  delete vals.priceHistory;
  const oldRoute = a.routeId || null; const same = (k) => JSON.stringify(a[k]) === JSON.stringify(vals[k]);
  const rhythmChanged = !['intervalWeeks', 'anchorDate', 'seasonMonths'].every(same) || a.active !== vals.active;
  Object.assign(a, vals);
  const open = (v) => v.agreementId === a.id && v.status === 'planlagt' && v.plannedDate >= todayIso;
  if (rhythmChanged) { a.idPrefix = `${a.id}~${a.anchorDate}~${a.intervalWeeks}`; db.visits = D.dropVisits(db.visits, (v) => open(v) && !v.manual, { at: now() }); }
  else for (const v of db.visits) if (open(v)) Object.assign(v, { price: D.priceAt(a, v.plannedDate), service: a.service, durationMin: a.durationMin }, (v.routeId || null) === oldRoute ? { routeId: a.routeId } : {});
  return rhythmChanged;
}

export function moveVisit(db, user, visitId, newDate, mode) {
  require_(user, 'visit.move');
  if (!db.visits.some((x) => x.id === visitId)) throw new Error('Besøg findes ikke');
  const v = db.visits.find((x) => x.id === visitId);
  const days = D.wishDays(db.customers.find((c) => c.id === v.customerId)); // kun denne gang: Jims valg gælder. Permanent: planen ville flytte kunden tilbage til en af dagene
  if (mode === 'shift' && days && !days.includes(D.weekday(newDate))) throw new Error('Kunden kan ikke den ugedag. Flyt kun denne gang, eller ret ugedagene på kundekortet.');
  const ai = db.agreements.findIndex((a) => a.id === v.agreementId);
  const r = D.moveVisit(db.visits, db.agreements[ai], visitId, newDate, mode, { by: user.id, at: now() }, db.closedDays, days);
  db.visits = r.visits; db.agreements[ai] = r.agreement; alignPrices(db, newDate, v.agreementId); // prisen følger den nye dato med det samme
  audit(db, user.id, 'visit.move', visitId, { newDate, mode });
}

/* --------- Fakturering --------- */
/**
 * Godkend & opret kladder. Rækkefølge for at undgå dobbeltfakturering:
 *  1) InvoiceLink oprettes LOKALT med status 'afventer' + idempotensnøgle (lås)
 *  2) kald e-conomic
 *  3) ved succes → 'kladde'; ved fejl → 'fejl' (kan genforsøges med SAMME nøgle)
 * Et besøg med et link i 'afventer'/'kladde'/'bogført' kan ikke komme i køen igen.
 */
/** #117 R1: fakturahandlinger på samme enhed køres én ad gangen, så to samtidige kald (automatik + klik) ikke ser den samme tomme linkliste. */
const invoiceLocks = new WeakMap();
function serial(db, fn) { const run = (invoiceLocks.get(db) || Promise.resolve()).then(() => fn()); invoiceLocks.set(db, run.catch(() => {})); return run; }

export async function approveInvoices(db, user, visitIds, economic, opts = {}) {
  require_(user, 'invoice.approve');
  return serial(db, () => approveInvoicesNow(db, user, visitIds, economic, opts));
}
async function approveInvoicesNow(db, user, visitIds, economic, { perCustomer, progress, approved } = {}) {
  settleExtras(db);
  const gone = new Set(db.customers.filter((c) => c.deleted).map((c) => c.id)); const picked = billableQueue(db).filter((v) => visitIds.includes(v.id));
  // betaler = den kunde der faktureres (kan være en anden konto end leveringskunden)
  const payerOf = (v) => db.customers.find((c) => c.id === v.customerId)?.billTo || v.customerId;
  // en slettet kunde har hverken navn eller adresse at fakturere til (arbejdet kom ind fra en offline enhed efter sletningen)
  const queue = picked.filter((v) => !gone.has(v.customerId) && !gone.has(payerOf(v)));
  if (picked.length && !queue.length) throw new Error('Kunden er slettet og kan ikke faktureres fra appen. Fakturér i e-conomic, eller fortryd registreringen.');
  const items = queue.map((v) => ({ ...v, customerId: payerOf(v), deliveryCustomerId: v.customerId }));
  const joint = new Set(db.customers.filter((c) => c.invoiceInterval === 'betaler').map((c) => c.id)); // "saml, til betalerens egen adresse er taget" er altid én faktura
  const groups = [...D.groupForInvoicing(items.filter((v) => !joint.has(v.customerId)), { perCustomer: perCustomer ?? db.settings.perCustomerInvoice }), ...D.groupForInvoicing(items.filter((v) => joint.has(v.customerId)))];
  const results = []; const stopped = (g) => { const why = stopReason(db, approved, g.map((v) => v.id)); if (why) results.push({ status: 'stoppet', customerId: g[0].customerId, visitIds: g.map((v) => v.id), error: why }); return !!why; };
  const byKey = (key) => db.invoiceLinks.find((l) => l.idempotencyKey === key && !l.archived && l.status !== 'erstattet' && !D.isReleased(l));
  for (let g of groups) {
    progress?.(results.length + 1, groups.length);
    let key = D.idempotencyKey(g.map((v) => v.id));
    let link = byKey(key);
    if (!link) {
      // #111 HUL 1: et besøg må kun høre til ét levende link. Fejlede links med de samme besøg afstemmes mod e-conomic først:
      // findes de der (kladde/bogført) eller kan det ikke afgøres, beholdes de, og deres besøg tages ud af gruppen; ellers erstattes de.
      const blocked = await settleOverlapping(db, user, g.map((v) => v.id), economic);
      if (blocked.size) { g = g.filter((v) => !blocked.has(v.id)); if (!g.length) continue; key = D.idempotencyKey(g.map((v) => v.id)); link = byKey(key); }
      // ventede vi på nettet, kan en registrering være fortrudt imens → besøget faktureres ikke
      const live = g.filter((v) => { const x = db.visits.find((y) => y.id === v.id); return x && D.isBillable(x); });
      if (live.length < g.length) { g = live; if (!g.length) continue; key = D.idempotencyKey(g.map((v) => v.id)); link = byKey(key); }
    }
    if (stopped(g)) continue; // ændret, mens vi ventede på e-conomic
    if (link && link.status !== 'fejl') { results.push(link); continue; }
    if (!link) { link = { id: newLinkId(db, key), idempotencyKey: key, customerId: g[0].customerId, visitIds: g.map((v) => v.id), status: 'afventer', pendingAt: now(), createdAt: now(), attempts: 0, ...(economic.real && economic.agreement ? { agreement: economic.agreement } : {}) }; db.invoiceLinks.push(link); }
    else Object.assign(link, { status: 'afventer', pendingAt: now() });
    await pushDraft(db, user, link, economic, approved);
    // referencen var allerede afløst på serveren (fx afbrudt gem) → samme besøg får straks et nyt link
    if (link.status === 'erstattet') { const before = g.length; g = g.filter((v) => D.isBillable(db.visits.find((y) => y.id === v.id) || v)); if (!g.length) { results.push(link); continue; }
      if (g.length < before) key = D.idempotencyKey(g.map((v) => v.id)); // et besøg var fortrudt på en anden enhed
      const id = newLinkId(db, key); link = { id, idempotencyKey: key, customerId: g[0].customerId, visitIds: g.map((v) => v.id), status: 'afventer', pendingAt: now(), createdAt: now(), attempts: 0, ...(economic.real && economic.agreement ? { agreement: economic.agreement } : {}) }; db.invoiceLinks.push(link); await pushDraft(db, user, link, economic, approved); }
    results.push(link);
  }
  return results;
}

/** Link-id ud fra besøgene. Er de faktureret før (erstattet/krediteret), bruges næste nummer – ens på alle enheder, så opslag på referencen stadig virker. */
function newLinkId(db, key) { let n = db.invoiceLinks.filter((l) => l.idempotencyKey === key).length; let id; do id = 'inv_' + fnv(n ? key + '#' + n : key); while (db.invoiceLinks.some((l) => l.id === id) && ++n); return id; }

/** Et andet levende link (afventer/kladde/bogført) end `exceptId`, der indeholder besøget. */
const liveLinkOf = (db, visitId, exceptId) => db.invoiceLinks.find((l) => l.id !== exceptId && !l.archived && D.linkHoldsVisits(l) && l.visitIds.includes(visitId));

/** Fejlede links, der deler besøg med `ids`: afstemmes via reference. Returnerer de besøg, der stadig er bundet (fundet i e-conomic eller uafklaret). */
async function settleOverlapping(db, user, ids, economic) {
  const blocked = new Set();
  for (const l of db.invoiceLinks.filter((x) => x.status === 'fejl' && !x.archived && x.visitIds.some((id) => ids.includes(id)))) {
    let found = false;
    try { found = await lookupExisting(db, user, l, economic, { strict: true }); }
    catch (e) { l.error = 'Kan ikke afstemmes endnu: ' + e.message; found = true; } // uafklaret → reservationen bevares
    if (!found) { try { found = !(await replaceLink(db, user, l, economic)); } catch (e) { l.error = 'Kan ikke frigives endnu: ' + e.message; found = true; } }
    if (!found) { if (D.isReleased(l)) l.visitIds.forEach((id) => blocked.add(id)); continue; } // krediteret/slettet på en anden enhed: kun i hånden
    else l.visitIds.forEach((id) => blocked.add(id));
  }
  return blocked;
}
/** Afløs et link, som ikke findes i e-conomic. Serveren kontrollerer det igen og spærrer referencen for altid (#118 valg B), så intet sent kald kan oprette den. */
async function replaceLink(db, user, l, economic) {
  const r = economic.releaseReference ? await economic.releaseReference('SV-' + l.id, 'erstattet') : { released: true };
  if (!r.released) { l.error = r.state === 'busy' ? BUSY : 'Fakturaen findes i e-conomic – hent betalingsstatus'; return false; }
  applyReleased(db, user, l, r.reason || 'erstattet'); return true;
}
const BUSY = 'Et andet kald er i gang med denne faktura – prøv igen om 10 minutter';
/** Serveren har spærret referencen: linket får den status, frigivelsen skyldtes (også hvis denne enhed ikke havde nået at gemme den). */
function applyReleased(db, user, l, reason) {
  Object.assign(l, { status: reason, error: null, ...(reason === 'erstattet' ? {} : { released: true }) }); delete l.missing;
  audit(db, user.id, reason === 'erstattet' ? 'invoice.replaced' : 'invoice.released', l.id, { visitIds: l.visitIds, reason });
}

/**
 * Et dokument, denne enhed ikke selv lige har oprettet, kan gælde en tidligere, fortrudt registrering af samme besøg (samme reference), og e-conomics
 * svar viser ikke hvilken – heller ikke når beløbet passer. De fortrudte besøg markeres derfor uafklaret, og linket får dokumentets eget beløb.
 */
function adopt(db, link, { net }) {
  // rettet (ikke fortrudt): samme registrering, så et andet eller ukendt beløb viser, at dokumentet er fra før rettelsen
  const sent = Object.values(link.billed || {}); const other = !Number.isFinite(net) || sent.includes(null) || Math.abs(net - sent.reduce((s, b) => s + b[0], 0)) > 0.02;
  const ids = db.visits.filter((v) => link.visitIds.includes(v.id) && ((v.history || []).some((h) => h.action === 'fortrudt') || (other && D.editedAt(v)))).map((v) => v.id); if (!ids.length) return;
  link.billed = { ...link.billed, ...Object.fromEntries(ids.map((id) => [id, null])) }; link.total = net ?? null; // oplyses netto ikke, er det ukendt – aldrig et skøn
}
const unproven = (link) => Object.values(link.billed || {}).includes(null);
/** Admin har kontrolleret i e-conomic, at fakturaen passer til den registrering, besøget har nu → advarslen og spærren for bogføring ophæves. */
export function confirmInvoice(db, user, visitId) {
  require_(user, 'invoice.approve'); const v = db.visits.find((x) => x.id === visitId); if (!v || !D.isBillable(v)) throw new Error('Besøget er ikke registreret – slet kladden, eller lav en kreditnota');
  for (const l of db.invoiceLinks) if (l.visitIds.includes(visitId) && D.linkHoldsVisits(l) && D.staleOnInvoice(v, l)) { l.billed = { ...l.billed, [visitId]: D.billedAs(v) }; l.error = null; audit(db, user.id, 'invoice.confirmed', l.id, { visit: visitId, billed: l.billed[visitId] }); }
}

/** Findes linket allerede i e-conomic (bogført eller som kladde) via referencen SV-<id>? Opdaterer linket. Flere fund → fejl (intet gæt).
 *  strict: kan kladder ikke slås op (ældre serverfunktion), er fravær ikke bevist → fejl (#117 R2), så reservationen bevares. */
/** Linket er bogført i e-conomic – fundet via referencen, fx fordi Jim selv har bogført kladden. Beløb og momszone tages fra den bogførte faktura, aldrig fra det, appen sendte:
 *  er zonen ukendt, åbner fakturaen ikke for automatikken, og oplyses netto ikke, er det ukendt (null) – samme brutto kan dække over en anden moms. */
function bookedAs(link, { invoiceNumber, gross, net, vatZone }) {
  const vatFree = Number.isFinite(net) && Number.isFinite(gross) && net ? Math.abs(gross - net) < 0.005 : !!link.vatFree;
  Object.assign(link, { status: 'bogført', invoiceNumber, gross, total: Number.isFinite(net) ? net : null, vatFree, vatZone: vatZone ?? null, payment: 'åben', error: null });
}
async function lookupExisting(db, user, link, economic, { strict = false } = {}) {
  const ref = 'SV-' + link.id;
  const booked = async () => {
    const f = economic.findBooked && await economic.findBooked(ref);
    if (f?.ambiguous) throw new Error(`${f.ambiguous} bogførte fakturaer har referencen ${ref} – kontrollér i e-conomic`);
    if (!f?.invoiceNumber) return false;
    const known = link.status === 'kladde'; bookedAs(link, f); if (!known) adopt(db, link, f); audit(db, user.id, 'invoice.found', link.id, { invoiceNumber: f.invoiceNumber }); return true;
  };
  if (await booked()) return true;
  if (economic.findDraft) {
    const d = await economic.findDraft(ref);
    if (d?.unsupported) { if (strict) throw new Error('kladder kan ikke slås op – læg den nye serverfunktion "economic" i Supabase'); return false; }
    if (d?.ambiguous) throw new Error(`${d.ambiguous} kladder har referencen ${ref} – slet de overskydende i e-conomic`);
    if (d?.draftNumber) { const isNew = link.status !== 'kladde' || link.draftNumber !== d.draftNumber; Object.assign(link, { status: 'kladde', draftNumber: d.draftNumber, error: null, ...(d.gross ? { gross: d.gross } : {}) }); if (isNew) { adopt(db, link, d); audit(db, user.id, 'invoice.draftFound', link.id, { draftNumber: d.draftNumber }); } return true; }
  }
  return strict ? booked() : false; // strict: bogført mellem de to opslag?
}

/* Kundekobling (#111 fare 10/11): appen læser eksisterende e-conomic-kunder, men overskriver dem aldrig af sig selv og opretter aldrig en dublet ved tvivl. */
class CouplingNeeded extends Error {}
const custNo = (v) => (/^\d{1,9}$/.test(String(v ?? '').trim()) ? Number(v) || null : null);
/** Kundenummeret gælder kun i det regnskab, kunden blev koblet i. */
const isLinked = (c, economic) => !!c.economicNumber && (!economic.real || (c.economicSynced === true && (c.economicAgreement ?? null) === (economic.agreement ?? null)));
const linkedTo = (db, c, number, economic) => db.customers.find((x) => x !== c && !x.deleted && isLinked(x, economic) && Number(x.economicNumber) === number);
/** Mulige kunder i e-conomic (læser kun): den med kundens nummer og dem med samme navn, som ikke allerede hører til en anden kunde i appen. */
export async function customerMatches(db, c, economic) {
  // economicSynced === false: tidligere koblet, men ændret i en ældre app-version → prøv det gamle nummer først
  const nos = [...new Set([c.economicSynced === false ? custNo(c.economicNumber) : null, custNo(c.customerNo)].filter(Boolean))]; let f;
  for (const number of nos.length ? nos : [null]) { f = await economic.findCustomer({ number, name: c.name }); if (f.byNumber) break; }
  return { byNumber: f.byNumber || null, sameName: (f.sameName || []).filter((x) => !linkedTo(db, c, x.customerNumber, economic)) };
}
function setLinked(db, user, c, number, economic, found) {
  c.economicNumber = number; if (economic.real) Object.assign(c, { economicSynced: true }, economic.agreement ? { economicAgreement: economic.agreement } : {}); delete c.economicDirty;
  if (found && c.email && String(found.email || '').trim().toLowerCase() !== c.email.trim().toLowerCase()) c.economicDirty = true; // e-conomic sender til sin egen e-mail
  audit(db, user.id, 'economic.customer', c.id, { externalId: number, linked: !!found });
}
async function ensureCustomer(db, user, c, economic, address) {
  if (isLinked(c, economic)) return;
  const { byNumber: hit, sameName: same } = await customerMatches(db, c, economic);
  if (hit && !sameName(hit.name, c.name)) throw new CouplingNeeded(`Kundenr. ${hit.customerNumber} findes i e-conomic med et andet navn – vælg kunden`);
  if (hit && linkedTo(db, c, hit.customerNumber, economic)) throw new CouplingNeeded(`Kundenr. ${hit.customerNumber} i e-conomic bruges allerede af en anden kunde i appen – vælg kunden`);
  if (hit) return setLinked(db, user, c, hit.customerNumber, economic, hit);
  if (same.length) throw new CouplingNeeded('Der findes allerede en kunde med samme navn i e-conomic – vælg kunden');
  const { externalId } = await economic.createCustomer(c, { address, number: custNo(c.customerNo) }); setLinked(db, user, c, externalId, economic);
}
/** Jims valg ved "kobling kræves": kobl til et eksisterende nummer, eller opret en ny kunde. Returnerer de fakturaer, der ventede på valget (nu klar til genforsøg). */
export async function linkCustomer(db, user, customerId, { number, create } = {}, economic) {
  require_(user, 'invoice.approve');
  return serial(db, async () => {
    const c = db.customers.find((x) => x.id === customerId);
    if (create) {
      const { byNumber } = await customerMatches(db, c, economic); const { name, ...address } = billingAddress(db, c);
      const { externalId } = await economic.createCustomer(c, { address, number: byNumber ? null : custNo(c.customerNo) }); setLinked(db, user, c, externalId, economic);
    } else {
      const n = custNo(number); if (!n) throw new Error('Skriv et kundenummer');
      const other = linkedTo(db, c, n, economic); if (other) throw new Error(`Kundenr. ${n} er allerede koblet til ${other.name} i appen`);
      const { byNumber } = await economic.findCustomer({ number: n, name: c.name }); if (!byNumber) throw new Error(`Kundenr. ${n} findes ikke i e-conomic`);
      setLinked(db, user, c, n, economic, byNumber);
    }
    const waiting = db.invoiceLinks.filter((l) => l.status === 'kobling' && !l.archived && l.customerId === c.id);
    for (const l of waiting) { Object.assign(l, { status: 'fejl', error: 'Kunden er koblet – prøves igen', attempts: 0 }); delete l.lastTry; }
    return waiting;
  });
}
/** Kundens EAN er ikke 13 cifre og sendes derfor ikke. Regnes ud hver gang, så advarslen først forsvinder, når nummeret er rettet. */
export const badEan = (c) => !!String(c.ean ?? '').trim() && !cleanEan(c.ean);
/** Kunden, som den står NU: fuld kobling (nummer, koblet, aftale) og det, der kan sendes. Ændres noget af det, gælder en visning eller kvittering ikke længere. */
function customerNow(db, customerId) {
  const c = db.customers.find((x) => x.id === customerId && !x.deleted); if (!c) return null;
  const { name, ...address } = billingAddress(db, c); const data = customerPayload(c, address);
  return { c, data, state: JSON.stringify([c.economicNumber, c.economicSynced ?? null, c.economicAgreement ?? null, data, c.ean ?? null]) };
}
const FIELDS = [['name', 'Navn'], ['address', 'Adresse'], ['zip', 'Postnr.'], ['city', 'By'], ['email', 'E-mail'], ['mobilePhone', 'Mobil'], ['phone', 'Telefon'], ['cvr', 'CVR'], ['ean', 'EAN']]; // alt i customerPayload skal stå her
async function customerPreview(db, customerId, economic) {
  const was = customerNow(db, customerId); if (!was) throw new Error('Kunden findes ikke længere'); if (!isLinked(was.c, economic)) throw new Error('Kunden er ikke koblet til e-conomic');
  const number = Number(was.c.economicNumber);
  const { byNumber: e } = await economic.findCustomer({ number, name: was.c.name }); if (!e) throw new Error(`Kundenr. ${number} findes ikke i e-conomic`);
  const now = customerNow(db, customerId); // synk kan have ændret eller udskiftet kunden under opslaget
  if (now?.state !== was.state) throw new Error('Kunden blev ændret undervejs. Intet er sendt – prøv igen');
  const old = (k) => e[k] ?? (k === 'ean' ? 'ukendt (ældre serverfunktion)' : ''); const changes = {}, expect = {}, diff = [];
  for (const [k, label] of FIELDS) { const to = now.data[k]; if (!to || String(old(k)).trim() === to) continue; changes[k] = to; expect[k] = String(old(k)); diff.push({ label, from: old(k), to }); }
  if (badEan(now.c)) diff.push({ label: 'EAN', from: old('ean'), to: `Sendes ikke: "${now.c.ean}" er ikke 13 cifre`, skip: true });
  return { number, changes, expect, diff, state: now.state, key: JSON.stringify([economic.agreement ?? null, now.state, diff]) };
}
/** Forskelle mellem appens og e-conomics kundekort (tomme felter i appen sletter intet). Skal vises for Jim og gives videre til pushCustomer. */
export async function customerDiff(db, c, economic) { const { diff, key } = await customerPreview(db, c.id, economic); return Object.defineProperty(diff, 'key', { value: key }); }
/** Send ændringerne til e-conomic – kun når Jim udtrykkeligt vælger det, og kun de felter, han har set (`shown` fra customerDiff).
 *  Er kunden, koblingen eller kortet i e-conomic ændret siden, sendes intet; serveren kontrollerer felterne igen lige før den skriver. */
export async function pushCustomer(db, user, customerId, economic, shown) {
  require_(user, 'invoice.approve'); if (!shown?.key) throw new Error('Ændringerne skal vises, før de sendes');
  const p = await customerPreview(db, customerId, economic);
  if (p.key !== shown.key || customerNow(db, customerId)?.state !== p.state) throw new Error('Oplysningerne er ændret, siden du åbnede vinduet. Intet er sendt – luk, og åbn igen');
  if (!Object.keys(p.changes).length) throw new Error('Der er intet at sende');
  await economic.patchCustomer(p.number, { changes: p.changes, expect: p.expect });
  const now = customerNow(db, customerId); if (now?.state === p.state) delete now.c.economicDirty; // rettet eller koblet om imens → venter stadig
  audit(db, user.id, 'economic.customerUpdated', customerId, { fields: Object.keys(p.changes) });
}

/** Den, der får fakturaen for en kunde. Betaleren afgør også momsen. */
export const payerOf = (db, c) => (c?.billTo && db.customers.find((x) => x.id === c.billTo)) || c;
/** Det, kunden skal betale for et beløb ekskl. moms. */
export const grossOf = (db, c, net) => D.addVat(net, D.isVatFree(payerOf(db, c)));
/** Kladden, som den står i e-conomic lige nu, skal have præcis den moms, kunden skal have – ellers kastes en fejl, og der bogføres ikke (kan ikke fortrydes).
 *  Den læses altid igen: den kan være rettet i e-conomic, efter at appen sidst så den. Returnerer kladden (null i øve-udgaven uden opslag). */
async function checkDraftVat(db, link, free, economic) {
  if (!economic.findDraft) { if (economic.real || !!link.vatFree !== free) throw new Error('Kladdens moms kan ikke kontrolleres – bogfør den i e-conomic'); return null; }
  const ref = 'SV-' + link.id; const d = await economic.findDraft(ref);
  if (d?.unsupported) throw new Error('Kladdens moms kan ikke kontrolleres – læg den nye serverfunktion "economic" i Supabase');
  if (d?.ambiguous) throw new Error(`${d.ambiguous} kladder har referencen ${ref} – slet de overskydende i e-conomic`);
  if (!d?.draftNumber) throw new Error('Kladden findes ikke længere i e-conomic – opdatér, og prøv igen');
  if (d.draftNumber !== link.draftNumber) throw new Error(`Kladden i e-conomic har et andet nummer (${d.draftNumber}) – kontrollér den i e-conomic`);
  // begge beløb skal komme fra kladden selv: appens eget netto kan være forældet og få en forkert moms til at se rigtig ud (fx 80 + 20 i moms mod ventet 100)
  const { net, gross } = d; if (!Number.isFinite(gross)) throw new Error('e-conomic oplyste ikke kladdens beløb – der er ikke bogført');
  if (!Number.isFinite(net)) throw new Error('Kladdens nettobeløb mangler, så momsen kan ikke kontrolleres – læg den nye serverfunktion "economic" i Supabase, eller bogfør i e-conomic');
  // e-conomic afrunder momsen pr. linje: højst ½ øre pr. linje, og 1 øre pr. linje er rigeligt
  const n = link.visitIds.reduce((a, id) => a + 1 + (db.visits.find((v) => v.id === id)?.extras || []).length, 0); const is = (f) => Math.abs(gross - D.addVat(net, f)) <= 0.01 * n + 0.001;
  if (is(free)) return { ...d, changed: !(Math.abs(net - link.total) <= 0.01 * n + 0.001) }; // changed: beløbet er ikke det, appen sendte
  throw new Error(`${free ? 'Kunden er momsfri' : 'Kunden er momspligtig (25 %)'}, men kladden er ${is(!free) ? (free ? 'med moms' : 'uden moms') : 'med en anden moms'}. Ret momszonen på kladden i e-conomic (eller på kunden her), og prøv igen`);
}
/** Besøgets dag (dansk kalenderdag); et besøg, der ikke er udført endnu, har sin planlagte dato. */
const visitDay = (v) => D.dkDate(v.completion?.at || v.plannedDate);
/**
 * Et besøgs linjer på betalerens faktura – de samme i e-conomic og på A4-fakturaen. Som udgangspunkt kun opgavens tekst (Jims valg 2/1-2027).
 * Det, der ikke kan ses andre steder på fakturaen, skrives på: navn og adresse, når arbejdet er udført et andet sted end fakturaens adresse, og datoen, når den ikke er fakturadatoen.
 */
function invoiceLines(db, v, payer, invoiceDate) {
  const a = db.addresses.find((x) => x.id === v.addressId); const other = v.customerId !== payer.id; const { name, ...to } = billingAddress(db, payer);
  const key = (x) => [x.address, x.zip, x.city].join('|').toLowerCase().replace(/[\s,.]+/g, ''); const where = a?.street && (other || key(to) !== key(splitAddr(a)))
    ? ` – ${other ? db.customers.find((x) => x.id === v.customerId)?.name + ', ' : ''}${a.street}` : '';
  const more = where + (visitDay(v) !== invoiceDate ? ` (${D.dkDateText(v.completion?.at || v.plannedDate)})` : '');
  return [{ description: invoiceTextFor(db, v) + more, quantity: 1, unitNetPrice: v.price },
    ...(v.extras || []).filter((x) => x.text).map((x) => ({ description: `Ekstra: ${x.text}${more}`, quantity: 1, unitNetPrice: Number(x.price) || 0 }))];
}
/** Indholdet af en A4-faktura for et besøg: samme modtager, linjer og beløb som i e-conomic. `delivery` = vaskeadressen, når fakturaen sendes et andet sted hen. */
export function paperInvoice(db, v) {
  const c = db.customers.find((x) => x.id === v.customerId); const payer = payerOf(db, c);
  const { name, ...addr } = billingAddress(db, payer); const a = db.addresses.find((x) => x.id === v.addressId); const to = { name: name || payer.name, ...addr };
  const lines = invoiceLines(db, v, payer, visitDay(v)); const net = D.round2(lines.reduce((s, l) => s + l.unitNetPrice, 0)); const gross = grossOf(db, c, net);
  const other = payer !== c || JSON.stringify(addr) !== JSON.stringify(splitAddr(a));
  return { payer, to, delivery: other && a?.street ? `${c.name}, ${a.street}` : null, lines, net, vat: D.round2(gross - net), gross, days: payer.paymentDays ?? 8 };
}

/** Besked på fakturaen (c.invoiceNote = { text, every }). Står på betalerens kort, fordi det er betaleren, der får fakturaen. 250 tegn er serverfunktionens grænse. */
export const NOTE_MAX = 250;
/** Beskeden, som den næste faktura får. "Kun næste" tilhører den første faktura, der tager den (claim) – også hvis svaret fra e-conomic går tabt, eller fakturaen
 *  fejler og prøves igen. Bliver den faktura afløst, slettet eller krediteret, så besøgene kan faktureres igen, er beskeden ledig igen. */
export function activeNote(db, c) {
  const n = c?.invoiceNote; if (!n?.text) return null; if (n.every || !n.claim) return n;
  const l = db.invoiceLinks.find((x) => x.id === n.claim); return !l || l.status === 'erstattet' || D.isReleased(l) ? n : null;
}
export function setInvoiceNote(db, user, customerId, text, every) {
  require_(user, 'customer.edit'); const c = db.customers.find((x) => x.id === customerId && !x.deleted); if (!c) throw new Error('Kunden findes ikke længere');
  const t = String(text || '').replace(/\s+/g, ' ').trim(); if (t.length > NOTE_MAX) throw new Error(`Beskeden må højst være ${NOTE_MAX} tegn (den er ${t.length})`);
  if (t) c.invoiceNote = { text: t, every: !!every }; else delete c.invoiceNote; audit(db, user.id, 'customer.invoiceNote', c.id, { set: !!t, every: !!every });
}
/** Ikke betalt på bogførte fakturaer fra appen, efter e-conomics seneste svar. unknown = fakturaer, hvis betaling aldrig er oplyst; asOf = den ældste dag, status er hentet. SkvizBiz er ikke med. */
export function balanceOf(db, customerId, todayIso) {
  const all = db.invoiceLinks.filter((l) => !l.archived && l.customerId === customerId && l.status === 'bogført' && l.payment !== 'betalt'); const sum = (xs) => D.round2(xs.reduce((s, l) => s + D.invoiceRemainder(l), 0));
  const open = all.filter((l) => l.payment && l.statusAt), rest = all.filter((l) => !(l.payment && l.statusAt));
  return { open: sum(open), overdue: sum(open.filter((l) => l.dueDate && l.dueDate < todayIso)), n: open.length, asOf: open.map((l) => l.statusAt).sort()[0] || null, unknown: sum(rest), nUnknown: rest.length };
}
async function pushDraft(db, user, link, economic, approved) {
  const c = db.customers.find((x) => x.id === link.customerId);
  link.attempts++; const fresh = !link.rids; let sent = false;
  const check = () => { const why = stopReason(db, approved, link.visitIds); if (why) { if (fresh && !sent) delete link.rids; throw new Error(why); } }; // intet er reserveret endnu → opgaverne låses ikke til fakturaen
  try {
    const { name: billName, ...addr } = billingAddress(db, c); settleExtras(db);
    // ekstraopgaver fra en påmindelse reserveres sammen med besøgene, så to enheder ikke kan fakturere den samme på hvert sit besøg. Sættet ligger fast, så længe referencen er reserveret
    link.rids ||= [...new Set(link.visitIds.flatMap((id) => (db.visits.find((v) => v.id === id)?.extras || []).map((x) => x?.rid).filter(Boolean)))];
    const date = link.visitIds.map((id) => db.visits.find((x) => x.id === id)?.completion?.at).filter(Boolean).map(D.dkDate).sort().pop() || D.dkDate(now()); // fakturadatoen = det seneste besøg
    const lines = link.visitIds.flatMap((id) => invoiceLines(db, db.visits.find((x) => x.id === id), c, date));
    const total = D.round2(lines.reduce((s, l) => s + l.unitNetPrice * (l.quantity || 1), 0));
    link.billed = Object.fromEntries(link.visitIds.map((id) => [id, D.billedAs(db.visits.find((x) => x.id === id))]));
    // #111 HUL 3: findes fakturaen allerede (bogført eller som kladde, fx efter et tabt svar), bruges den – ingen ny kladde
    link.total = total; if (await lookupExisting(db, user, link, economic)) return link; // findes dokumentet, retter opslaget selv beløbet, når det er et andet
    check();
    if (c.deleted) throw new Error('Kunden er slettet. Fakturér i hånden i e-conomic, hvis arbejdet skal betales');
    // linjerne skal svare præcis til de opgaver, der er reserveret: er besøget ændret siden første forsøg (synk), sendes intet
    const have = link.visitIds.flatMap((id) => (db.visits.find((v) => v.id === id)?.extras || []).map((x) => x?.rid).filter(Boolean)); if ([...new Set(have)].sort().join() !== [...link.rids].sort().join()) throw new Error('Ekstraopgaverne på besøget er ændret, siden fakturaen blev forsøgt oprettet – synkronisér, og prøv igen');
    Object.assign(link, { vatFree: D.isVatFree(c), vatZone: economic.zoneFor?.(c) ?? null }); // efter opslaget: en kladde, der allerede findes, beholder sin egen moms og zone
    if (link.heading == null) { const n = activeNote(db, c); link.heading = n?.text || ''; if (n && !n.every) n.claim = link.id; } // ligger fast på fakturaen: et genforsøg skal sende præcis det samme
    const known = isLinked(c, economic); await ensureCustomer(db, user, c, economic, addr); if (!known) approved?.to.set(c.id, coupling(c)); // koblet af dette tryk; en anden ændring stopper i check()
    const create = () => { check(); sent = true; return economic.createDraftInvoice({ idempotencyKey: link.id, visitIds: [...link.visitIds, ...link.rids.map((x) => 'ekstra:' + x)], customerExternalId: c.economicNumber, lines,
      reference: 'SV-' + link.id, recipient: { name: billName || c.name, ...addr }, date, customer: c, heading: link.heading || undefined }); };
    let res = await create(); if (!res) throw new Error('Intet svar fra serverfunktionen');
    if (res.state === 'conflict') { // besøgene er reserveret af en anden faktura: er det et fejlet/afløst link herfra, frigives det (serveren kontrollerer) – ellers ventes på synk
      let free = true;
      for (const ref of res.refs.filter((r) => r.startsWith(HOLD))) { // reserveret af en fortrydelse
        const v = db.visits.find((x) => link.visitIds.includes(x.id) && ref.startsWith(HOLD + x.id + '|')); const s = v && economic.lock ? await dropHold(db, economic, ref, v) : 'busy';
        if (s === 'undone') { await replaceLink(db, user, link, economic); return link; } if (s !== 'ok') throw new Error(HOLDING); }
      const mine = res.refs.filter((r) => !r.startsWith(HOLD)).map((ref) => db.invoiceLinks.find((l) => 'SV-' + l.id === ref));
      for (const l of mine) free = free && !!l && (l.status === 'fejl' || l.status === 'erstattet') && await replaceLink(db, user, l, economic);
      if (free) res = await create();
    }
    if (res.state === 'conflict') delete link.rids; // intet blev reserveret: opgaven kan være gået til et andet besøg
    if (res.state === 'released') { applyReleased(db, user, link, res.reason); return link; }
    if (res.state) throw new Error(res.state === 'busy' ? BUSY : res.state === 'conflict' ? `Besøgene er allerede reserveret af en anden faktura (${res.refs.join(', ')}) – synkronisér og prøv igen` : 'Referencen bruges af andre besøg – kontakt support');
    if (res.invoiceNumber) { link.total = total; bookedAs(link, res); adopt(db, link, res); audit(db, user.id, 'invoice.found', link.id, { invoiceNumber: res.invoiceNumber }); return link; }
    const { draftNumber, gross, net } = res; if (!economic.real || res.found === false) approved?.made.add(link.id);
    Object.assign(link, { status: 'kladde', draftNumber, error: null, total, ...(gross ? { gross } : {}) });
    // en anden enhed nåede det lige før: kladden kan gælde en ældre registrering. Kun et udtrykkeligt found: false fra serveren OG det ventede beløb beviser, at den er ny
    const mismatch = net != null && Math.abs(net - total) > 0.005 * lines.length + 0.005; if (mismatch || (economic.real ? res.found !== false : res.found)) adopt(db, link, res);
    audit(db, user.id, res.found ? 'invoice.draftFound' : 'invoice.draft', link.id, { draftNumber });
  } catch (e) {
    if (e instanceof CouplingNeeded) { Object.assign(link, { status: 'kobling', error: e.message }); audit(db, user.id, 'invoice.coupling', link.id, {}); return link; }
    Object.assign(link, { status: 'fejl', error: e.message });
    audit(db, user.id, 'invoice.error', link.id, { error: e.message });
  }
  return link;
}

const fnv = (str) => { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36); };
/** Fakturaadresse: kundens egen (c.billing – kundekortet eller SkvizBiz) ellers kundens (første aktive) adresse. */
export function billingAddress(db, c) {
  const b = c.billing;
  if (b && (b.address || b.street)) { const zc = String(b.zipCity || [b.zip, b.city].filter(Boolean).join(' ')).trim(); const m = zc.match(/^(\d{4})\s+(.+)$/);
    return { ...(b.name ? { name: String(b.name).trim() } : {}), address: String(b.address || b.street).trim(), ...(m ? { zip: m[1], city: m[2].trim() } : zc ? { city: zc } : {}) }; }
  return splitAddr(db.addresses.find((a) => a.customerId === c.id && a.billing && !a.archived) || db.addresses.find((a) => a.customerId === c.id && !a.archived) || db.addresses.find((a) => a.customerId === c.id));
}
export const billingText = (b) => (b && (b.address || b.street) ? [b.address || b.street, b.zipCity || [b.zip, b.city].filter(Boolean).join(' ')].filter(Boolean).join(', ') : '');
const splitAddr = (a) => { const m = String(a?.street || '').match(/^(.*?),\s*(\d{4})\s+(.+)$/); return m ? { address: m[1].trim(), zip: m[2], city: m[3].trim() } : a?.street ? { address: a.street } : {}; };

/**
 * Automatisk fakturering: alt færdigmeldt (ældre end graceMin minutter, så fejl kan nå at rettes) faktureres.
 * Kunder med "samlet pr. måned" faktureres samlet, når måneden er slut.
 */
/**
 * #111 fare 7a / #117 R3: automatikken kører kun på den ÉNE enhed, Jim udtrykkeligt har valgt (ingen automatisk overtagelse, som to
 * enheder kunne gøre samtidig). Efter et valg eller skift venter den nye enhed AUTO_SETTLE_MS, så den gamle når at hente ændringen.
 */
export const AUTO_SETTLE_MS = 10 * 60000;
export function moveAutoRunner(settings, device, nowMs = Date.now()) { Object.assign(settings.economic, { autoDevice: device.id, autoDeviceName: device.name || 'enhed', autoDeviceAt: new Date(nowMs).toISOString() }); }
/** Slå automatikken fra på alle enheder: intet faktureres, før der trykkes. Tidspunktet gør, at valget vinder over et ældre ved synk. */
export function stopAutoRunner(settings, nowMs = Date.now()) { Object.assign(settings.economic, { autoDevice: null, autoDeviceName: null, autoDeviceAt: new Date(nowMs).toISOString() }); }
export function mayRunAuto(settings, device, nowMs = Date.now()) {
  const e = settings?.economic; return !!(e && device?.id && e.autoDevice === device.id && nowMs - (Date.parse(e.autoDeviceAt) || 0) >= AUTO_SETTLE_MS);
}
/**
 * "Saml, til betalerens egen adresse er taget" (betalerens fakturainterval = 'betaler'): besøget venter, til betalerens egen adresse er færdigmeldt samme dag
 * eller senere (en enkelt opgave, addTask, tæller ikke), og den dag er slut – så kommer huse fra samme dag med, uanset rækkefølgen. Huse, der tages på en senere dag, venter til næste gang.
 * → (besøg) => betaleren, der ventes på, eller null
 */
export function payerWait(db, nowMs = Date.now()) {
  const today = D.dkDate(nowMs); const byId = new Map(db.customers.map((c) => [c.id, c])); const last = new Map();
  for (const v of db.visits) if (!v.oneOff && byId.get(v.customerId)?.invoiceInterval === 'betaler' && D.isBillable(v) && v.completion?.at) { const d = D.dkDate(v.completion.at); if (d < today && d > (last.get(v.customerId) || '')) last.set(v.customerId, d); }
  return (v) => { const p = payerOf(db, byId.get(v.customerId)); return p?.invoiceInterval === 'betaler' && D.dkDate(v.completion.at) > (last.get(p.id) || '') ? p : null; };
}
/** Ældre apps kender ikke "saml" og ville fakturere husene enkeltvis. Valget åbnes derfor først, når serverfunktionen har oplyst, at den afviser dem (ping → minApp). */
export const jointAllowed = (db, online) => !online || Number(db.settings.economic?.minApp) >= 165;
/** Besøg, som automatikken burde have faktureret for mere end `hours` timer siden (fx fordi den valgte enhed ikke har været åben). */
export function autoBacklog(db, { nowMs = Date.now(), hours = 2, graceMin = 5 } = {}) {
  const from = db.settings.economic?.autoFrom; if (!from) return 0;
  const month = new Date(nowMs).toISOString().slice(0, 7);
  const payer = (v) => db.customers.find((c) => c.id === (db.customers.find((x) => x.id === v.customerId)?.billTo || v.customerId));
  const manual = D.releasedVisits(db.invoiceLinks); const waits = payerWait(db, nowMs);
  return billableQueue(db).filter((v) => !manual.has(v.id) && !waits(v) && v.completion.at >= from && Date.parse(v.completion.at) <= nowMs - hours * 3600e3 - graceMin * 60000
    && (payer(v)?.invoiceInterval !== 'maaned' || v.completion.at.slice(0, 7) < month)).length;
}

/** Fakturaer, der blev afbrudt (appen lukket midt i kaldet), bliver til fejl, så besøgene kommer på listen igen; genforsøget finder en evt. kladde via referencen. → antal */
export function resumeStuck(db, user, { nowMs = Date.now(), from = '' } = {}) {
  const xs = db.invoiceLinks.filter((l) => l.status === 'afventer' && !l.archived && (l.pendingAt || l.createdAt) >= from && nowMs - Date.parse(l.pendingAt || l.createdAt) > 5 * 60000);
  for (const l of xs) { Object.assign(l, { status: 'fejl', error: 'Afbrudt under oprettelse – genoptages' }); audit(db, user.id, 'invoice.resumed', l.id, {}); } return xs.length;
}

/* --------- Faktureringslisten: ret, og fakturér det valgte med ét tryk --------- */
/** Skal besøget ikke vælges på forhånd? → (besøg) => null eller { why: 'betaler'|'maaned'|'tidligere'|'nul', payer }. Det kan stadig vælges i hånden. */
export function billWait(db, nowMs = Date.now()) {
  const waits = payerWait(db, nowMs), manual = D.releasedVisits(db.invoiceLinks), month = D.dkDate(nowMs).slice(0, 7); const byId = new Map(db.customers.map((c) => [c.id, c]));
  return (v) => { const payer = payerOf(db, byId.get(v.customerId)); const why = waits(v) ? 'betaler' : manual.has(v.id) ? 'tidligere' : payer?.invoiceInterval === 'maaned' && D.dkDate(v.completion.at).slice(0, 7) >= month ? 'maaned' : !(D.visitTotal(v) > 0) ? 'nul' : null; return why && { why, payer }; };
}
/** Alt, der afgør, hvad kunden får på fakturaen for besøget. Er det ændret, siden listen blev vist, må et tryk på "Fakturér" ikke gælde det nye. */
export const billKey = (db, v) => { const c = v && db.customers.find((x) => x.id === v.customerId); return v && JSON.stringify([regKey(v), v.status, v.price, invoiceTextFor(db, v), (v.extras || []).map((x) => [x.text, Number(x.price) || 0]), recipient(db, payerOf(db, c))]); };
const recipient = (db, p) => p && [p.id, p.name, sendByFor(p), p.email || '', D.isVatFree(p), billingAddress(db, p), p.paymentDays ?? 8, p.invoiceNote?.text || '', !!p.invoiceNote?.every, p.cvr || '', p.ean || ''];
/** Kundens kobling i e-conomic, og den opsætning, der afgør betalingsfrist, moms, vare og udseende. De vises ikke på listen, men må heller ikke skifte, efter der er trykket. */
const coupling = (p) => JSON.stringify([p?.economicNumber ?? null, p?.economicAgreement ?? null]);
const setupKey = (e) => JSON.stringify([...['layout', 'paymentTerms', 'vatZone', 'vatZoneFree', 'product', 'customerGroup'].map((k) => e[k] ?? null), Object.entries(e.termByDays || {})]);
const payerOfVisit = (db, id) => payerOf(db, db.customers.find((c) => c.id === db.visits.find((v) => v.id === id)?.customerId));
/** Ret det, der kommer på fakturaen, før den laves: pris, tekst og ekstraarbejde. Gælder kun dette besøg; aftalen ændres ikke. key = billKey, da det blev vist. */
export function editBilling(db, user, visitId, { price, text, extras = [] }, key) {
  require_(user, 'visit.correct'); const i = db.visits.findIndex((x) => x.id === visitId); const v = db.visits[i];
  if (!v || !D.isBillable(v) || (key && billKey(db, v) !== key)) throw new Error('Besøget er ændret imens. Luk, og se det igen.');
  const why = D.undoBlock(v, db.invoiceLinks); if (why) throw new Error(why);
  const amount = (x) => { const n = D.round2(Number(x)); if (x === '' || x == null || !Number.isFinite(n) || n < 0) throw new Error('Skriv en pris'); return n; };
  const p = amount(price), t = String(text || '').trim(); if (!t) throw new Error('Skriv, hvad kunden skal betale for');
  const xs = extras.map(({ i: at, text: xt, price: xp }) => ({ ...(at != null ? v.extras[at] : { rid: uid('x'), min: 0 }), text: String(xt || '').trim(), price: amount(xp) })); if (xs.some((x) => !x.text)) throw new Error('Skriv, hvad ekstraarbejdet er');
  const { invoiceText, extras: old, ...rest } = v; const next = { ...rest, price: p, ...(xs.length || old ? { extras: xs } : {}) }; if (invoiceTextFor(db, next) !== t) next.invoiceText = t;
  if (billKey(db, next) === billKey(db, v)) return v;
  next.history = [...v.history, { at: now(), by: user.id, action: 'rettet', opAt: v.completion.at, from: D.visitTotal(v), to: D.visitTotal(next) }]; db.visits[i] = next;
  audit(db, user.id, 'visit.billEdit', visitId, { from: D.visitTotal(v), to: D.visitTotal(next) }); return next;
}
/** Hvad et tryk på "Fakturér" siger ja til: indholdet, som det blev vist (keys: besøg → billKey), regnskabet, og om der bogføres og sendes mail. */
export function approval(db, { ids, keys, real }) {
  const e = db.settings.economic || {}; const book = !!real && e.autoBook === true;
  return { keys: new Map(ids.map((id) => [id, keys?.get(id)])), nets: new Map(ids.map((id) => [id, D.visitTotal(db.visits.find((v) => v.id === id) || {})])), book, mail: book && e.sendEmail !== false, agreement: real ? String(e.confirmedAgreement ?? '') : null,
    setup: setupKey(e), to: new Map(ids.map((id) => payerOfVisit(db, id)).filter(Boolean).map((p) => [p.id, coupling(p)])), made: new Set() }; // made: de kladder, netop dette tryk har oprettet
}
/** Er noget af det ændret (synk fra en anden enhed)? → grunden til at stoppe, ellers null. Spørges der til kladder, bogføres der aldrig, uanset hvad indstillingen skifter til. */
export function stopReason(db, ok, ids) {
  if (!ok) return null; const e = db.settings.economic || {};
  if (ok.agreement != null && String(e.confirmedAgreement ?? '') !== ok.agreement) return 'Stoppet: forbindelsen til e-conomic er ændret imens';
  if (ok.book && (e.autoBook !== true || (e.sendEmail !== false) !== ok.mail)) return 'Stoppet: indstillingen for bogføring eller mail er ændret imens';
  if (setupKey(e) !== ok.setup) return 'Stoppet: opsætningen af e-conomic er ændret imens';
  if (ids.some((id) => { const p = payerOfVisit(db, id); return !p || ok.to.get(p.id) !== coupling(p); })) return 'Stoppet: modtageren eller kundens kobling til e-conomic er ændret imens';
  return ids.some((id) => !ok.keys.get(id) || billKey(db, db.visits.find((v) => v.id === id)) !== ok.keys.get(id)) ? 'Stoppet: pris, tekst eller modtager er ændret, efter du så listen' : null;
}
/** Fakturér det valgte. Kunder med "samlet pr. måned" får altid én faktura, også når der trykkes i hånden. */
export async function billVisits(db, user, ids, economic, { book = true, progress, approved } = {}) {
  const monthly = new Set(db.visits.filter((v) => ids.includes(v.id) && payerOf(db, db.customers.find((c) => c.id === v.customerId))?.invoiceInterval === 'maaned').map((v) => v.id)); const out = [];
  for (const [xs, perCustomer] of [[ids.filter((x) => !monthly.has(x)), undefined], [[...monthly], true]]) if (xs.length) out.push(...await approveAndBook(db, user, xs, economic, { book: approved ? approved.book : book, perCustomer, progress, approved }));
  return out;
}

export async function autoInvoice(db, user, economic, { nowMs = Date.now(), graceMin = 5, from, device } = {}) {
  if (!from) return []; // kun besøg færdigmeldt efter automatikken blev slået til (gamle/importerede er faktureret andetsteds)
  if (device && !mayRunAuto(db.settings, device, nowMs)) return []; // ikke den valgte automatik-enhed (eller venter efter skift)
  // #111 HUL 2: et link, der har stået i 'afventer' i over 5 min, blev afbrudt (appen lukket midt i kaldet) → genoptages som fejl;
  // genforsøget finder en evt. oprettet kladde via referencen
  resumeStuck(db, user, { nowMs, from });
  const cutoff = nowMs - graceMin * 60000; const month = new Date(nowMs).toISOString().slice(0, 7);
  const payer = (v) => db.customers.find((c) => c.id === (db.customers.find((x) => x.id === v.customerId)?.billTo || v.customerId));
  // #111 HUL 5: fejlede links venter mindst 10 min og højst 6 forsøg – også når køen samler deres besøg op
  const cooling = new Set(db.invoiceLinks.filter((l) => l.status === 'fejl' && !l.archived && ((l.lastTry && nowMs - l.lastTry <= 600000) || (l.attempts || 0) >= 6)).flatMap((l) => l.visitIds));
  // krediteret/slettet kladde: kun i hånden, så prisen kan nå at blive rettet. Besøg fra et tidligere regnskabs fakturaer: også kun i hånden
  const manual = new Set([...D.releasedVisits(db.invoiceLinks), ...db.invoiceLinks.filter((l) => l.archived).flatMap((l) => l.visitIds)]);
  const waits = payerWait(db, nowMs);
  const q = billableQueue(db).filter((v) => !manual.has(v.id) && !waits(v) && Date.parse(v.completion.at) <= cutoff && v.completion.at >= from && !cooling.has(v.id));
  const monthly = q.filter((v) => payer(v)?.invoiceInterval === 'maaned');
  const each = q.filter((v) => payer(v)?.invoiceInterval !== 'maaned').map((v) => v.id);
  const dueMonthly = monthly.filter((v) => v.completion.at.slice(0, 7) < month).map((v) => v.id);
  const out = [];
  if (each.length) out.push(...(await approveAndBook(db, user, each, economic, { perCustomer: false, auto: true })));
  if (dueMonthly.length) out.push(...(await approveAndBook(db, user, dueMonthly, economic, { perCustomer: true, auto: true })));
  // fejlede kladder/bogføringer prøves igen (højst hvert 10. minut pr. faktura)
  const fresh = new Set(out.map((l) => l.id)); out.forEach((l) => { if (l.status !== 'bogført') l.lastTry = nowMs; });
  const book = !draftsOnly(db, economic);
  for (const l of db.invoiceLinks) {
    if (!l.archived && !fresh.has(l.id) && (l.status === 'fejl' || (book && l.status === 'kladde')) && (!l.lastTry || nowMs - l.lastTry > 600000) && (l.attempts || 0) < 6) {
      l.lastTry = nowMs; if (l.status === 'fejl') await retryInvoice(db, user, l.id, economic); if (book && l.status === 'kladde') await bookInvoice(db, user, l.id, economic, { auto: true }); out.push(l);
    }
  }
  return out;
}

/** Godkend → kladde → (bogfør og send, medmindre "kun kladder"). Hvert trin kan genoptages ved fejl. */
export async function approveAndBook(db, user, visitIds, economic, { book = true, perCustomer, auto = false, progress, approved } = {}) {
  const links = await approveInvoices(db, user, visitIds, economic, { perCustomer, progress, approved });
  if (book && !draftsOnly(db, economic)) for (const l of links) { if (l.status === 'kladde') await bookInvoice(db, user, l.id, economic, { auto, approved }); }
  return links;
}

/** Fakturaen sendes pr. mail, hvis kunden vil have mail og har en adresse. */
export const sendByFor = (c) => ((c?.invoiceType || 'email') === 'email' && c?.email ? 'Email' : 'none');

/**
 * Kontant på stedet (#111 fare 14): appen bogfører det ALDRIG – Jim registrerer det i hånden i e-conomic ud fra listen.
 * MobilePay/bank afstemmes af e-conomic. amount = null, når beløbet ikke kendes (samlefaktura uden angivet beløb).
 */
export function cashOf(db, link) {
  const vs = link.visitIds.map((id) => db.visits.find((v) => v.id === id)).filter((v) => v?.completion?.cashPaid && v.completion.payMethod !== 'mobilepay');
  if (!vs.length) return null;
  const known = vs.every((v) => Number(v.completion.cashAmount) > 0);
  return { amount: known ? D.round2(vs.reduce((s, v) => s + Number(v.completion.cashAmount), 0)) : vs.length === link.visitIds.length ? D.invoiceGross(link) : null, date: vs.map((v) => v.completion.at.slice(0, 10)).sort().pop() };
}
/** Bogførte fakturaer med kontant modtaget, som endnu ikke er registreret (forsvinder også, når e-conomic melder fakturaen betalt). */
export const cashToRegister = (db) => db.invoiceLinks.filter((l) => !l.archived && l.status === 'bogført' && l.payment !== 'betalt' && !l.paymentRegistered && cashOf(db, l));
export function markCashRegistered(db, user, linkId) {
  require_(user, 'invoice.book');
  const l = db.invoiceLinks.find((x) => x.id === linkId); const c = l && cashOf(db, l); if (!c || l.paymentRegistered) return l;
  l.paymentRegistered = { amount: c.amount, method: 'kontant', at: now(), manual: true }; audit(db, user.id, 'invoice.cashRegistered', l.id, { amount: c.amount }); return l;
}

/** "Krediteret i e-conomic" (#111 fare 12): Jim har selv lavet kreditnotaen. release → besøgene kan faktureres igen, men kun i hånden (serveren frigiver dem først). */
export async function markCredited(db, user, linkId, { release = false, economic } = {}) {
  require_(user, 'invoice.book');
  const l = db.invoiceLinks.find((x) => x.id === linkId);
  if (l?.status !== 'bogført' && !(l?.status === 'krediteret' && !l.released)) throw new Error('Kun bogførte fakturaer kan markeres som krediteret');
  if (release && economic?.releaseReference) { const r = await economic.releaseReference('SV-' + l.id, 'krediteret');
    if (!r.released) throw new Error(r.state === 'busy' ? BUSY : `Fakturaen med referencen SV-${l.id} findes ikke som bogført i e-conomic`); }
  Object.assign(l, { status: 'krediteret', creditedAt: l.creditedAt || now(), released: !!release, error: null });
  audit(db, user.id, 'invoice.credited', l.id, { invoiceNumber: l.invoiceNumber, release: !!release }); return l;
}
/** Fortryd en forkert markering – ikke når besøgene er frigivet (referencen er da spærret for altid). */
export function undoCredited(db, user, linkId) {
  require_(user, 'invoice.book');
  const l = db.invoiceLinks.find((x) => x.id === linkId); if (l?.status !== 'krediteret') throw new Error('Fakturaen er ikke markeret som krediteret');
  if (l.released) throw new Error('Besøgene er lagt i køen igen – markeringen kan ikke fortrydes');
  l.status = 'bogført'; delete l.released; delete l.creditedAt; audit(db, user.id, 'invoice.creditUndone', l.id, {}); return l;
}

/** "Kun kladder" (standard): appen opretter kladder, og Jim bogfører i e-conomic. Bogføring fra appen kræver et udtrykkeligt valg (autoBook). */
export const draftsOnly = (db, economic) => !!economic?.real && db.settings.economic?.autoBook !== true;

/** Opdager via referencen, om kladder er bogført (eller slettet) i e-conomic. En forsvundet kladde ændres ikke af sig selv – Jim afgør det. */
export async function refreshDrafts(db, user, economic) {
  if (!economic.findBooked || !economic.findDraft) return;
  return serial(db, async () => {
    for (const l of db.invoiceLinks.filter((x) => x.status === 'kladde' && !x.archived && !x.booking)) {
      try {
        if (await lookupExisting(db, user, l, economic, { strict: true })) { delete l.missing; continue; }
        if (l.status === 'kladde' && !l.booking) Object.assign(l, { missing: true, error: `Kladde ${l.draftNumber ?? ''} findes ikke længere i e-conomic, og ingen bogført faktura har referencen SV-${l.id}` });
      } catch (e) { if (l.status === 'kladde') l.error = e.message; }
    }
  });
}
/** Kladden er slettet i e-conomic: kontrollér igen, og læg derefter besøgene tilbage i køen (kun fakturering i hånden). */
export async function releaseDraft(db, user, linkId, economic) {
  require_(user, 'invoice.approve');
  return serial(db, async () => {
    const l = db.invoiceLinks.find((x) => x.id === linkId);
    if (l?.status !== 'kladde') throw new Error('Kun kladder kan frigives');
    if (!economic.findBooked || !economic.findDraft) throw new Error('Kladden kan ikke slås op');
    if (await lookupExisting(db, user, l, economic, { strict: true })) { delete l.missing; throw new Error(l.status === 'bogført' ? `Kladden er bogført som faktura ${l.invoiceNumber}` : 'Kladden findes stadig i e-conomic'); }
    if (economic.releaseReference) { const r = await economic.releaseReference('SV-' + l.id, 'annulleret'); if (!r.released) throw new Error(r.state === 'busy' ? BUSY : 'Kladden eller fakturaen findes stadig i e-conomic'); }
    Object.assign(l, { status: 'annulleret', released: true, error: null }); delete l.missing;
    audit(db, user.id, 'invoice.draftReleased', l.id, { draftNumber: l.draftNumber }); return l;
  });
}

export async function retryInvoice(db, user, linkId, economic) {
  require_(user, 'invoice.approve');
  return serial(db, () => retryInvoiceNow(db, user, linkId, economic));
}
async function retryInvoiceNow(db, user, linkId, economic) {
  const link = db.invoiceLinks.find((l) => l.id === linkId);
  if (link.status !== 'fejl') return link;
  // #111 HUL 1: er besøgene faktureret i et andet link, må dette ikke prøves igen
  if (link.visitIds.some((id) => liveLinkOf(db, id, link.id))) { try { await replaceLink(db, user, link, economic); } catch (e) { link.error = 'Kan ikke frigives endnu: ' + e.message; } return link; }
  Object.assign(link, { status: 'afventer', pendingAt: now() });
  return pushDraft(db, user, link, economic);
}

export async function bookInvoice(db, user, linkId, economic, { auto = false, approved } = {}) {
  require_(user, 'invoice.book');
  const link = db.invoiceLinks.find((l) => l.id === linkId);
  if (link.status !== 'kladde') throw new Error('Kun kladder kan bogføres');
  if (draftsOnly(db, economic)) throw new Error('"Kun kladder" er slået til – bogfør kladden i e-conomic');
  if (link.booking) return link; // lås mod dobbeltklik
  // gælder kladden en registrering, der er fortrudt, bogføres den aldrig (kan ikke fortrydes) – heller ikke automatisk
  if (db.visits.some((v) => link.visitIds.includes(v.id) && D.staleOnInvoice(v, link))) { link.error = 'Kladden kan gælde en registrering, der er fortrudt eller rettet. Se advarslen øverst under Fakturering.'; return link; }
  const c = db.customers.find((x) => x.id === link.customerId); const free = D.isVatFree(c);
  // den første momsfri faktura i hver momszone bogføres i hånden, så netop den zone er set efter, før automatikken bruger den
  if (auto && free && !db.invoiceLinks.some((l) => !l.archived && l.vatFree && l.invoiceNumber && (l.vatZone ?? null) === (link.vatZone ?? null) && (!economic.real || l.vatZone))) { link.error = 'Den første momsfri faktura med den valgte momszone skal bogføres i hånden: se kladden efter i e-conomic, og tryk Bogfør her'; return link; }
  link.booking = true;
  try {
    const sendBy = db.settings.economic?.sendEmail === false ? 'none' : sendByFor(c);
    // #111: er en faktura med vores reference allerede bogført (anden enhed, tabt svar), bogføres der ikke igen
    if (economic.findBooked) { const f = await economic.findBooked('SV-' + link.id);
      if (f?.ambiguous) throw new Error(`${f.ambiguous} bogførte fakturaer har referencen SV-${link.id} – kontrollér i e-conomic`);
      if (f?.invoiceNumber) { bookedAs(link, f); audit(db, user.id, 'invoice.found', link.id, { invoiceNumber: f.invoiceNumber }); return link; } }
    const d = await checkDraftVat(db, link, free, economic);
    if (d) {
      // automatikken bogfører kun det, appen selv har sendt: er beløbet eller momszonen ændret i e-conomic (eller zonen ukendt), skal et menneske se kladden
      const why = !auto ? null : d.changed ? `Beløbet på kladden er ændret i e-conomic (${d.net} kr ekskl. moms, appen sendte ${link.total} kr)` : free && (d.vatZone == null || String(d.vatZone) !== String(link.vatZone)) ? 'Momszonen på kladden er ændret i e-conomic eller kan ikke læses' : null;
      if (why) { link.error = why + ' – se kladden efter, og tryk Bogfør, hvis den er rigtig'; return link; }
      Object.assign(link, { total: d.net, gross: d.gross, vatZone: d.vatZone ?? null }); // oversigten og beviset for zonen følger den kladde, der faktisk bogføres
    }
    // der bogføres kun det, der blev trykket ja til: samme indhold, modtager, beløb og mailvalg
    // en kladde, der fandtes i forvejen, kan have en anden modtager eller tekst: beløbet alene beviser ikke, at det er den, der blev trykket ja til
    const stop = stopReason(db, approved, link.visitIds) || (approved && !approved.made.has(link.id) ? 'Kladden fandtes allerede i e-conomic. Se den efter dér, og tryk Bogfør, hvis den er rigtig' : null) || (approved && Math.abs((d ? d.net : link.total) - link.visitIds.reduce((s, id) => s + approved.nets.get(id), 0)) > 0.02 ? 'Beløbet på kladden er et andet end på listen – se den efter i e-conomic' : null); if (stop) { link.error = stop; return link; }
    link.vatFree = free;
    const { invoiceNumber, gross, recovered, ...doc } = await economic.bookInvoice(link.draftNumber, { sendBy, reference: 'SV-' + link.id });
    if (recovered) { bookedAs(link, { ...doc, invoiceNumber, gross }); audit(db, user.id, 'invoice.found', link.id, { invoiceNumber }); return link; } // en anden nåede at bogføre den
    Object.assign(link, { status: 'bogført', invoiceNumber, payment: 'åben', sentBy: sendBy, error: null, ...(gross ? { gross } : {}) });
    audit(db, user.id, 'invoice.booked', link.id, { invoiceNumber, sendBy });
  } catch (e) { link.error = e.message; audit(db, user.id, 'invoice.error', link.id, { error: e.message }); }
  finally { delete link.booking; }
  return link;
}

export async function syncPayments(db, economic, user) {
  if (user) await refreshDrafts(db, user, economic); // kladder, som Jim har bogført i e-conomic
  const open = db.invoiceLinks.filter((x) => !x.archived && x.status === 'bogført' && x.payment !== 'betalt');
  if (economic.getStatuses && open.length) {
    for (let i = 0; i < open.length; i += 100) { const part = open.slice(i, i + 100); const st = await economic.getStatuses(part.map((l) => l.invoiceNumber));
      for (const l of part) { const s = st[l.invoiceNumber]; if (!s || s.error) { l.error = s?.error || 'Ukendt faktura'; continue; }
        Object.assign(l, { statusAt: D.dkDate(Date.now()), error: null, remainder: s.remainder, gross: s.gross, dueDate: s.dueDate || l.dueDate, payment: s.remainder <= 0 ? 'betalt' : s.remainder < s.gross ? 'delvis' : 'åben' }); } }
    return;
  }
  for (const l of open) {
    try { const s = await economic.getInvoiceStatus(l.invoiceNumber); l.statusAt = D.dkDate(Date.now()); l.payment = s.status; l.remainder = s.remainder; l.gross = s.gross; } catch (e) { l.error = e.message; }
  }
}

/* --------- SMS --------- */
export async function sendSms(db, user, { customerId, text, kind = 'service', clientRef }, sms) {
  require_(user, 'sms.send');
  const c = db.customers.find((x) => x.id === customerId);
  if (kind === 'marketing' && !c.marketingConsent) throw new Error('Kunden har ikke givet samtykke til markedsføring');
  const to = D.normalizePhone(c.phone);
  if (!to) throw new Error('Kunden har intet gyldigt mobilnummer');
  clientRef ||= uid('sms');
  let m = db.smsMessages.find((x) => x.clientRef === clientRef);
  if (m && m.status !== 'fejlet') return m;
  const parts = D.smsParts(text);
  if (!m) { m = { id: uid('m'), clientRef, dir: 'ud', customerId, phone: to, text, kind, status: 'klargjort', at: now(), by: user.id, ...parts }; db.smsMessages.push(m); }
  try { const r = await sms.send({ to, text, clientRef }); Object.assign(m, { providerId: r.providerId, status: r.status, error: null }); }
  catch (e) { Object.assign(m, { status: 'fejlet', error: e.message }); }
  audit(db, user.id, 'sms.' + m.status, m.id, { customerId, parts: m.parts });
  return m;
}

/** Webhook-handler (i produktion: verificér signatur før dette kaldes). Dubletter ignoreres på providerId. */
export function receiveSms(db, { providerId, from, text, at }) {
  if (db.smsMessages.some((m) => m.providerId === providerId)) return { duplicate: true };
  const customerId = D.matchInbound(from, db.customers);
  const m = { id: uid('m'), providerId, dir: 'ind', customerId, phone: D.normalizePhone(from) || from, text, at: at || now(), status: 'modtaget', read: false };
  db.smsMessages.push(m);
  audit(db, 'system', 'sms.inbound', m.id, { matched: !!customerId });
  return { message: m };
}

export function attachInbound(db, user, messageId, customerId) {
  require_(user, 'customer.edit');
  const m = db.smsMessages.find((x) => x.id === messageId); m.customerId = customerId;
  audit(db, user.id, 'sms.attach', messageId, { customerId });
}

export function markDelivered(db, providerId, status) {
  const m = db.smsMessages.find((x) => x.providerId === providerId);
  if (m && m.status !== 'leveret') m.status = status;
}

/* --------- GDPR --------- */
export { exportCustomer, deleteCheck, setLoose } from './erase.js';
/** Sletning: persondata fjernes; registreret arbejde og fakturalinks bevares anonymiseret (løn og bogføringsloven – fakturaen ligger i e-conomic). */
export function deleteCustomer(db, user, customerId, { conflicts } = {}) {
  require_(user, 'customer.edit');
  const c = db.customers.find((x) => x.id === customerId); if (!c) throw new Error('Kunden findes ikke længere'); if (c.deleted) return;
  const { block } = deleteCheck(db, customerId); if (block.length) throw new Error('Kunden kan ikke slettes endnu: ' + block.join(' '));
  for (const x of db.customers) if (x.billTo === customerId) { delete x.billTo; delete x.billingSkvizId; } // står som advarsel i dialogen: de betaler selv fremover
  eraseCustomer(db, customerId); if (conflicts) eraseConflicts(conflicts, db); // enhedens egen konfliktliste
  audit(db, user.id, 'customer.delete', customerId);
}

/* --------- Prisregulering --------- */
/**
 * Beregn (og evt. gennemfør) en prisregulering af aktive aftaler.
 *   mode 'pct' (fx 3 = +3 %) eller 'kr' (fx 10 = +10 kr), filter { type: 'all'|'group'|'route', value }, from (dato), round 1|5|0 (0 = ingen afrunding)
 * Ved apply: aftalens pris ændres fra datoen (D.priceAt), og planlagte besøg fra datoen får den nye pris. Der regnes fra prisen på datoen; reguleringer, der allerede er aftalt til senere, reguleres med.
 */
export function priceAdjust(db, user, { mode = 'pct', value = 0, filter = { type: 'all' }, from, round = 1, apply = false, today = now().slice(0, 10) }) {
  if (apply) require_(user, 'agreement.edit');
  const custOf = (a) => db.customers.find((c) => c.id === a.customerId);
  const hit = db.agreements.filter((a) => a.active !== false && custOf(a) && !custOf(a).deleted
    && (filter.type === 'all' || (filter.type === 'customers' && (filter.ids || []).includes(a.customerId)) || (filter.type === 'group' && (custOf(a).group || 'Privat kunder') === filter.value) || (filter.type === 'route' && a.routeId === filter.value)));
  const rnd = (x) => (round ? Math.round(x / round) * round : Math.round(x * 100) / 100);
  const adj = (p) => Math.max(0, rnd(mode === 'pct' ? p * (1 + value / 100) : p + value));
  const rows = hit.map((a) => { const old = D.priceAt(a, from); return { a, c: custOf(a), old, new: adj(old) }; }).filter((r) => r.new !== r.old);
  const yearly = (r, p) => D.annualRevenue({ ...r.a, price: p });
  const sum = { n: rows.length, oldYear: rows.reduce((s, r) => s + yearly(r, r.old), 0), newYear: rows.reduce((s, r) => s + yearly(r, r.new), 0) };
  if (apply) {
    let visits = 0;
    for (const r of rows) {
      const was = { price: r.a.price, priceHistory: (r.a.priceHistory || []).filter((h) => D.priceChain(r.a) || (h.from <= today && h.from <= from)) }; // en kommende regulering, der er overhalet af en rettelse i hånden, tæller ikke
      r.a.priceHistory = [...was.priceHistory.map((h) => (h.from > from ? { ...h, old: adj(h.old), new: adj(h.new) } : h)), { from, old: r.old, new: r.new, at: now(), by: user.id }];
      r.a.price = adj(r.a.price);
      for (const v of db.visits) if (v.agreementId === r.a.id && v.status === 'planlagt' && v.plannedDate >= from && v.price === D.priceAt(was, v.plannedDate)) { v.price = D.priceAt(r.a, v.plannedDate); visits++; }
    }
    audit(db, user.id, 'price.adjust', '-', { mode, value, filter, from, n: rows.length, visits });
    sum.visits = visits;
  }
  return { rows, sum };
}

/** Planlagte besøg, der er flyttet hen over en regulerings dato (i hånden, af helligdage eller optimering), får prisen for deres nye dato. Besøg med en særlig pris røres ikke. */
export function alignPrices(db, todayIso, only = null) {
  const ags = new Map(db.agreements.filter((a) => a.priceHistory?.length && (!only || a.id === only)).map((a) => [a.id, a])); let n = 0; if (!ags.size) return 0;
  for (const v of db.visits) { const a = ags.get(v.agreementId); if (!a || v.status !== 'planlagt' || v.plannedDate < todayIso) continue; const p = D.priceAt(a, v.plannedDate);
    if (v.price !== p && (v.price === a.price || a.priceHistory.some((h) => h.old === v.price || h.new === v.price))) { v.price = p; n++; } }
  return n;
}

/* --------- Flyt aftaler til en anden rute --------- */
/**
 * Aftalerne flyttes til ruten; fremtidige planlagte besøg planlægges om på rutens dage fra næste gang ruten kører.
 * Udførte og tidligere besøg røres ikke. Adresserne sættes sidst i rutens faste rækkefølge.
 */
export function moveToRoute(db, user, agreementIds, routeId, todayIso, untilIso) {
  require_(user, 'agreement.edit');
  const r = db.routes.find((x) => x.id === routeId); if (!r) throw new Error('Ukendt rute');
  const anchor = D.nextRouteDate(r, todayIso); if (!anchor) throw new Error('Ruten har ingen næste dato');
  let moved = 0, visits = 0;
  for (const a of db.agreements.filter((x) => agreementIds.includes(x.id))) {
    if (a.routeId === routeId) continue;
    a.routeId = routeId;
    if (a.intervalWeeks) {
      a.anchorDate = anchor; a.idPrefix = `${a.id}~${anchor}`;
      db.visits = D.dropVisits(db.visits, (v) => v.agreementId === a.id && v.status === 'planlagt' && !v.manual && v.plannedDate >= todayIso, { by: user.id, at: now() });
      const nv = visitsOf(db, a, anchor, untilIso, db.visits.filter((v) => v.agreementId === a.id), todayIso); db.visits.push(...nv); visits += nv.length;
    }
    for (const v of db.visits) if (v.agreementId === a.id && v.status === 'planlagt' && v.manual && v.plannedDate >= todayIso) v.routeId = routeId;
    r.order = [...(r.order || []).filter((x) => x !== a.addressId), a.addressId];
    moved++;
  }
  audit(db, user.id, 'agreements.moveRoute', routeId, { n: moved, visits });
  return { moved, visits, anchor };
}

/** Sæt en adresse ind i rutens faste rækkefølge, hvor den giver mindst omvej (luftlinje). */
export function insertIntoRouteOrder(db, r, addressId) {
  const addrOf = (id) => db.addresses.find((a) => a.id === id);
  const dist = (x, y) => { const a = addrOf(x), b = addrOf(y); if (a?.lat == null || b?.lat == null) return 0; const dx = (a.lng - b.lng) * Math.cos(a.lat * Math.PI / 180), dy = a.lat - b.lat; return Math.hypot(dx, dy); };
  const o = (r.order || []).filter((x) => x !== addressId); let at = o.length, best = Infinity;
  for (let i = 0; i <= o.length; i++) { const c = (i ? dist(o[i - 1], addressId) : 0) + (i < o.length ? dist(addressId, o[i]) : 0) - (i && i < o.length ? dist(o[i - 1], o[i]) : 0); if (c < best) { best = c; at = i; } }
  o.splice(at, 0, addressId); r.order = o;
}
/**
 * Træk en kunde over i en anden rute i kalenderen.
 * permanent=false: kun dette besøg køres med ruten den dag. permanent=true: aftalen flyttes til ruten, og serien rykkes, så besøget lander på dagen.
 */
export function moveVisitToRoute(db, user, visitId, routeId, dateIso, permanent) {
  require_(user, 'visit.move');
  const v = db.visits.find((x) => x.id === visitId); if (!v) throw new Error('Besøg findes ikke');
  const r = db.routes.find((x) => x.id === routeId); if (!r) throw new Error('Ukendt rute');
  const a = db.agreements.find((x) => x.id === v.agreementId);
  if (!permanent || !a?.intervalWeeks) { moveVisit(db, user, visitId, dateIso, 'keep'); const nv = db.visits.find((x) => x.id === visitId); nv.routeId = routeId; audit(db, user.id, 'visit.moveRoute', visitId, { routeId, date: dateIso, permanent: false }); return nv; }
  const oldRoute = a.routeId;
  moveVisit(db, user, visitId, dateIso, 'shift');
  const a2 = db.agreements.find((x) => x.id === v.agreementId); a2.routeId = routeId;
  for (const x of db.visits) if (x.agreementId === a2.id && (x.status === 'planlagt' || x.status === 'udsat') && x.plannedDate >= dateIso) x.routeId = routeId;
  insertIntoRouteOrder(db, r, a2.addressId);
  const or = db.routes.find((x) => x.id === oldRoute);
  if (or?.order && !db.agreements.some((x) => x.routeId === or.id && x.addressId === a2.addressId)) or.order = or.order.filter((x) => x !== a2.addressId);
  audit(db, user.id, 'visit.moveRoute', visitId, { routeId, date: dateIso, permanent: true });
  return db.visits.find((x) => x.id === visitId);
}
/**
 * Ruteoptimering: flyt kunder til ny rute + ny dato (moves fra optimizer.runOptimizer).
 * Fremtidige planlagte (ikke-manuelle) besøg fra startIso fjernes og dannes igen ud fra den nye ankerdato.
 * Adressen sættes ind i den nye rutes faste rækkefølge der, hvor den giver mindst omvej (luftlinje).
 */
export function applyRouteMoves(db, user, moves, startIso, untilIso, routeAnchors = {}) {
  require_(user, 'agreement.edit');
  const addrOf = (id) => db.addresses.find((a) => a.id === id);
  const dist = (x, y) => { const a = addrOf(x), b = addrOf(y); if (a?.lat == null || b?.lat == null) return 0; const dx = (a.lng - b.lng) * Math.cos(a.lat * Math.PI / 180), dy = a.lat - b.lat; return Math.hypot(dx, dy); };
  let moved = 0, visits = 0; const fromR = D.rhythmStart(startIso, db.closedDays || []); // besøg dannes ud fra rytmen: første rytmedag, der kører fra startIso
  for (const m of moves) {
    const r = m.toRoute ? db.routes.find((x) => x.id === m.toRoute) : null; if (m.toRoute && !r) continue; // fri optimering: kun ny dato, ruten bygges bagefter
    const ags = db.agreements.filter((a) => m.agreementIds.includes(a.id)); if (!ags.length) continue;
    const oldRoute = ags[0].routeId;
    for (const a of ags) {
      const anchor = m.anchors[a.id]; if (!anchor) continue;
      // husk kundens oprindelige dato, så en senere optimering ikke kan flytte kunden længere end vinduet i alt
      // (hverdagsnormaliseret: en lørdagsrytme køres om mandagen – vinduet regnes fra den faktiske hverdag)
      const orig = a.optBase?.at === a.anchorDate ? a.optBase.orig : wkdayOf(a.anchorDate); a.optBase = { orig, at: anchor };
      if (r) a.routeId = r.id; a.anchorDate = anchor; a.idPrefix = `${a.id}~${anchor}`;
      // en gang fra før startdatoen, som udjævningen har skubbet hen over den, hører til den gamle plan og bliver (se carried i optimizer.js)
      db.visits = D.dropVisits(db.visits, (v) => v.agreementId === a.id && v.status === 'planlagt' && !v.manual && v.plannedDate >= startIso && wkdayOf(v.rhythmDate || v.plannedDate) >= fromR, { by: user.id, at: now() });
      const nv = visitsOf(db, a, fromR, untilIso, db.visits.filter((v) => v.agreementId === a.id), startIso); db.visits.push(...nv); visits += nv.length;
      if (r) for (const v of db.visits) if (v.agreementId === a.id && v.manual && v.status === 'planlagt' && v.plannedDate >= startIso) v.routeId = r.id;
    }
    if (!r || oldRoute === r.id) { moved++; continue; } // samme rute, ny dato – rækkefølgen er uændret
    const o = (r.order || []).filter((x) => x !== m.addressId); let at = o.length, best = Infinity;
    for (let i = 0; i <= o.length; i++) { const c = (i ? dist(o[i - 1], m.addressId) : 0) + (i < o.length ? dist(m.addressId, o[i]) : 0) - (i && i < o.length ? dist(o[i - 1], o[i]) : 0); if (c < best) { best = c; at = i; } }
    o.splice(at, 0, m.addressId); r.order = o;
    const or = db.routes.find((x) => x.id === oldRoute);
    if (or?.order && !db.agreements.some((a) => a.routeId === or.id && a.addressId === m.addressId)) or.order = or.order.filter((x) => x !== m.addressId);
    moved++;
  }
  for (const [rid, d] of Object.entries(routeAnchors)) { const r = db.routes.find((x) => x.id === rid); if (r) { r.anchorDate = d; delete r.anchorUnknown; } }
  audit(db, user.id, 'routes.optimize', '-', { moved, visits, start: startIso, routes: Object.keys(routeAnchors).length });
  return { moved, visits };
}

/* --------- Fortryd optimering/rutebygning: præcis ændringslog pr. operation ---------
 * planDelta tages SYNKRONT lige omkring ændringen (kopi før → db lige efter, ingen await imellem) og gemmer for hver post,
 * hvad operationen selv ændrede: felt for felt før/efter, oprettede og slettede poster. Fortryd vender kun disse ændringer, og
 * kun hvor posten stadig står som operationen efterlod den (efter-værdien er forudsætningen). Alt andet – poster oprettet
 * bagefter, ændringer mellem to optimeringer, udførte besøg, noter, fakturaer – røres ikke; afvigelser bevares og rapporteres
 * som konflikt. Flere operationer fortrydes i omvendt rækkefølge (undoOps).
 * Besøg: operationen sletter en aftales kommende besøg og opretter nye i den nye rytme. Gamle og nye parres én-til-én (samme
 * aftale, i rækkefølge, højst et halvt interval fra hinanden). Er det nye besøg siden udført/flyttet/ændret, bevares det, og
 * det gamle kommer ikke igen (gangen er håndteret). Pris/varighed/tillæg/adresse, der er ændret på det nye besøg siden (fx
 * prisregulering), føres over på det gamle. Planlagt dato og udjævning følger rytmen og regnes igen.
 */
const DELTA_COLS = ['agreements', 'routes', 'visits'];
const cp = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const V_DERIVED = new Set(['plannedDate', 'lvl']); // følger rytmen/udjævningen – regnes igen
const V_CARRY = ['price', 'service', 'durationMin', 'extras', 'addressId', 'customerId']; // senere ændringer føres over på det gamle besøg
const AG_CARRY = ['price', 'service', 'durationMin', 'addressId', 'customerId'];
const sameExcept = (x, y, skip) => { const ks = new Set([...Object.keys(x || {}), ...Object.keys(y || {})]); for (const k of ks) if (!skip.has(k) && !same(x?.[k], y?.[k])) return false; return true; };
function diffRecs(bs, as) {
  const B = new Map(bs.map((x) => [x.id, x])); const A = new Map(as.map((x) => [x.id, x])); const out = [];
  for (const [id, a] of A) { const b = B.get(id); if (!b) { out.push({ id, add: cp(a) }); continue; }
    const ks = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((k) => !same(b[k], a[k])); if (!ks.length) continue;
    out.push({ id, ks, b: cp(Object.fromEntries(ks.filter((k) => k in b).map((k) => [k, b[k]]))), a: cp(Object.fromEntries(ks.filter((k) => k in a).map((k) => [k, a[k]]))) }); }
  for (const [id, b] of B) if (!A.has(id)) out.push({ id, del: cp(b) });
  return out;
}
/** Hvad en operation ændrede (kald synkront: before = kopi lige før ændringen, db = lige efter). */
export function planDelta(before, db) {
  const d = { v: 2 }; for (const c of DELTA_COLS) d[c] = diffRecs(before[c] || [], db[c] || []);
  const vNow = new Map(db.visits.map((v) => [v.id, v])); for (const e of d.visits) if (e.ks) { const v = vNow.get(e.id); e.hl = (v.history || []).length; e.st = v.status; } // til at se, om besøget er flyttet i hånden/udført siden
  // aftalernes pris/varighed/adresse på tidspunktet (til at føre senere ændringer, fx prisregulering, over på gamle besøg, der kommer igen)
  const agIds = new Set(d.visits.map((e) => (e.add || e.del)?.agreementId).filter(Boolean));
  d.agAt = Object.fromEntries(db.agreements.filter((a) => agIds.has(a.id)).map((a) => [a.id, cp(Object.fromEntries(AG_CARRY.map((k) => [k, a[k]])))]));
  const bp = before.dayPlans || {}, ap = db.dayPlans || {}; d.dayPlans = [...new Set([...Object.keys(bp), ...Object.keys(ap)])].filter((k) => !same(bp[k], ap[k])).map((k) => ({ id: k, b: cp(bp[k]), a: cp(ap[k]) }));
  return d;
}
const setKey = (o, k, src) => { if (k in src) o[k] = cp(src[k]); else delete o[k]; };
/** Fortryd én operation (se ovenfor). Returnerer optælling og konflikter. */
export function undoDelta(db, delta, todayIso, out = { reverted: 0, restored: 0, removed: 0, regenerated: 0, conflicts: [] }) {
  if (delta?.v !== 2) throw new Error('Fortryd-punktet er fra en ældre version og kan ikke fortrydes sikkert – brug backup-filen');
  const conflict = (kind, id, why) => out.conflicts.push({ kind, id, why });
  // 1) aftaler: felt for felt med efter-værdien som forudsætning
  const agBlocked = new Set(); const agPrefix = new Map(); // aftaler hvis rytme ikke kunne føres tilbage → deres besøg røres ikke
  const agById = new Map(db.agreements.map((a) => [a.id, a]));
  // en nyere sletning/stop er autoritativ: aftaler, hvis kunde er slettet, aftale stoppet/slettet eller adresse væk, føres ikke tilbage,
  // og deres gamle besøg kommer ikke igen
  const custById = new Map((db.customers || []).map((c) => [c.id, c])); const addrById = new Map((db.addresses || []).map((a) => [a.id, a]));
  const gone = (agId) => { const a = agById.get(agId); if (!a || a.active === false) return 'aftalen er stoppet/slettet siden';
    const c = custById.get(a.customerId); if (!c || c.deleted) return 'kunden er slettet siden';
    const ad = addrById.get(a.addressId); if (!ad || ad.customerId !== a.customerId) return 'adressen er ændret/slettet siden'; return null; };
  const agIdsInDelta = new Set([...delta.agreements.map((e) => e.id), ...delta.visits.map((e) => (e.add || e.del)?.agreementId).filter(Boolean)]);
  for (const id of agIdsInDelta) { const why = gone(id); if (why) { conflict('aftale', id, why); agBlocked.add(id); } }
  for (const e of delta.agreements) {
    if (agBlocked.has(e.id) && !e.add && !e.del) continue;
    const cur = agById.get(e.id);
    if (e.add) { if (cur && same(cur, e.add)) { db.agreements = db.agreements.filter((x) => x !== cur); out.reverted++; } else if (cur) { conflict('aftale', e.id, 'ændret siden'); agBlocked.add(e.id); } continue; }
    if (e.del) { if (!cur) { db.agreements.push(cp(e.del)); out.reverted++; } continue; }
    if (!cur) { conflict('aftale', e.id, 'slettet siden'); agBlocked.add(e.id); continue; }
    const bad = e.ks.filter((k) => !same(cur[k], e.a[k]));
    if (bad.length) { conflict('aftale', e.id, 'ændret siden: ' + bad.join(', ')); if (bad.some((k) => k === 'anchorDate' || k === 'idPrefix' || k === 'intervalWeeks')) { agBlocked.add(e.id); continue; } }
    for (const k of e.ks) if (!bad.includes(k)) setKey(cur, k, e.b);
    if (e.ks.includes('idPrefix') && !bad.includes('idPrefix') && e.a.idPrefix) agPrefix.set(e.id, e.a.idPrefix);
    out.reverted++;
  }
  // 2) besøg
  const ags = new Map(db.agreements.map((a) => [a.id, a]));
  const vById = new Map(db.visits.map((v) => [v.id, v])); const drop = new Set(); const push = [];
  const half = (agId) => Math.max(1, Math.round(((ags.get(agId)?.intervalWeeks || 0) * 7) / 2));
  const key = (v) => v.rhythmDate || v.plannedDate;
  // et nyt besøg fra operationen står "urørt", hvis kun planlagt dato/udjævning og felter fulgt med aftalen er ændret siden
  const untouched = (cur, add) => cur && cur.status === 'planlagt' && sameExcept(cur, add, new Set([...V_DERIVED, ...V_CARRY]));
  const adds = new Map(), dels = new Map();
  for (const e of delta.visits) {
    if (e.add) { (adds.get(e.add.agreementId) || adds.set(e.add.agreementId, []).get(e.add.agreementId)).push(e); continue; }
    if (e.del) { (dels.get(e.del.agreementId) || dels.set(e.del.agreementId, []).get(e.del.agreementId)).push(e); continue; }
    // ændret på stedet (fx rute ved rutebygning): felt for felt; planlagt dato/udjævning følger med, medmindre besøget er flyttet i hånden
    const cur = vById.get(e.id); if (!cur) { conflict('besøg', e.id, 'slettet siden'); continue; }
    if (e.st && cur.status !== e.st) { out.keptDone = (out.keptDone || 0) + 1; continue; } // udført/aflyst siden: historik ændres ikke
    if (agBlocked.has(cur.agreementId)) { conflict('besøg', e.id, 'aftalen er ændret siden'); continue; }
    const handMoved = (cur.history || []).length > (e.hl ?? 0) || cur.manual;
    const bad = e.ks.filter((k) => !same(cur[k], e.a[k]) && !(V_DERIVED.has(k) && !handMoved));
    if (bad.length) conflict('besøg', e.id, 'ændret siden: ' + bad.join(', '));
    for (const k of e.ks) if (!bad.includes(k)) setKey(cur, k, e.b);
    out.reverted++;
  }
  for (const agId of new Set([...adds.keys(), ...dels.keys()])) {
    const A = (adds.get(agId) || []).sort((x, y) => (key(x.add) < key(y.add) ? -1 : 1)); const Dl = (dels.get(agId) || []).sort((x, y) => (key(x.del) < key(y.del) ? -1 : 1));
    if (agBlocked.has(agId)) { conflict('besøg', agId, `aftalen er ændret siden – ${A.length} besøg bevaret`); continue; }
    // én-til-én parring i rækkefølge (rytmen er forskudt med en fast forskydning)
    const pair = new Map(); const h = half(agId);
    for (let i = 0, j = 0; i < A.length && j < Dl.length;) { const dd = D.diffDays(key(Dl[j].del), key(A[i].add)); if (Math.abs(dd) <= h) { pair.set(A[i], Dl[j]); i++; j++; } else if (dd > 0) j++; else i++; }
    const paired = new Set(pair.values());
    for (const e of A) {
      const cur = vById.get(e.id); const old = pair.get(e);
      if (untouched(cur, e.add)) {
        drop.add(e.id); out.removed++;
        if (old && !vById.has(old.id)) { const r = cp(old.del); for (const k of V_CARRY) if (!same(cur[k], e.add[k])) setKey(r, k, cur); delete r.lvl; push.push(r); out.restored++; }
      } else conflict('besøg', e.id, cur ? (cur.status !== 'planlagt' ? `${cur.status} siden` : 'ændret siden') : 'slettet siden');
    }
    // uparret gammelt besøg (kanten af perioden): kommer igen; ændringer på aftalen siden (fx prisregulering) føres over som i appen
    const at = delta.agAt?.[agId]; const ag = ags.get(agId);
    for (const e of Dl) if (!paired.has(e) && !vById.has(e.id)) { const r = cp(e.del); delete r.lvl;
      if (at && ag) for (const k of AG_CARRY) { const was = k === 'durationMin' ? (at[k] ?? 15) : at[k]; if (same(r[k], was) && !same(ag[k], at[k])) setKey(r, k, ag); }
      push.push(r); out.restored++; }
  }
  // besøg dannet bagefter ud fra operationens rytme (fx "Planlæg mere"): har de stadig operationens id-præfiks og er urørte,
  // dannes de igen ud fra den tilbageførte rytme
  const inDelta = new Set(delta.visits.map((e) => e.id));
  for (const v of db.visits) { const pre = agPrefix.get(v.agreementId); if (!pre || drop.has(v.id) || inDelta.has(v.id) || !v.id.startsWith(pre + '#')) continue;
    const a = ags.get(v.agreementId); const gen = new Set(['id', 'agreementId', 'customerId', 'addressId', 'routeId', 'seriesIndex', 'rhythmDate', 'plannedDate', 'status', 'price', 'service', 'durationMin', 'completion', 'history', 'lvl']);
    const pristine = v.status === 'planlagt' && !v.manual && !v.completion && !(v.history || []).length && Object.keys(v).every((k) => gen.has(k)) && a && v.price === D.priceAt(a, v.plannedDate) && v.service === a.service && v.durationMin === (a.durationMin ?? 15);
    if (pristine) { drop.add(v.id); out.removed++; } else conflict('besøg', v.id, 'dannet efter optimeringen og ændret siden');
  }
  // vinduet, som besøg dannet BAGEFTER i operationens rytme (fx "Planlæg mere") dækker for hver aftale – fyldes nedenfor i den gamle rytme.
  // Operationens egne besøg er allerede ført tilbage én til én ovenfor (så et hul, der fandtes før operationen, består)
  // Både fjernede (urørte) og bevarede (flyttede/afsluttede) besøg dannet bagefter tæller med – horisonten, de udgjorde, må ikke delvis gå tabt
  const later = (v) => !inDelta.has(v.id) && agPrefix.has(v.agreementId) && v.id.startsWith(agPrefix.get(v.agreementId) + '#');
  const win = new Map(); for (const v of db.visits) if (later(v) && v.agreementId && !agBlocked.has(v.agreementId)) { const d = key(v), w = win.get(v.agreementId);
    if (!w) win.set(v.agreementId, { lo: d, hi: d }); else { if (d < w.lo) w.lo = d; if (d > w.hi) w.hi = d; } }
  // gange slettet efter operationen må ikke komme igen: operationens egne besøg, der mangler nu, og huller i serien dannet i dens rytme
  const tomb = new Map(); const addT = (agId, d) => (tomb.get(agId) || tomb.set(agId, []).get(agId)).push(d);
  for (const e of delta.visits) if (e.add && !vById.has(e.id)) addT(e.add.agreementId, key(e.add));
  for (const [agId, pre] of agPrefix) {
    const a = ags.get(agId), ae = delta.agreements.find((x) => x.id === agId && x.ks); if (!a || !ae) continue;
    const after = { ...a }; for (const k of ae.ks) setKey(after, k, ae.a); // aftalen, som operationen efterlod den
    const ids = new Set(delta.visits.map((e) => e.add?.id).filter(Boolean)); for (const v of db.visits) ids.add(v.id);
    const ks = [...ids].filter((id) => id.startsWith(pre + '#')).map((id) => Number(id.slice(pre.length + 1).replace(/\++$/, ''))).filter(Number.isInteger);
    if (ks.length && after.intervalWeeks) { const have = new Set(ks); for (let k = Math.min(...ks); k < Math.max(...ks); k++) if (!have.has(k)) { const r = D.rhythmDate(after, k); if (D.inSeason(after, r)) addT(agId, r); } }
  }
  const oldEnd = new Map(); for (const e of delta.visits) if (e.del) { const d = key(e.del), m = oldEnd.get(e.del.agreementId); if (!m || d > m) oldEnd.set(e.del.agreementId, d); }
  db.visits = db.visits.filter((v) => !drop.has(v.id)).concat(push);
  // samme undo: aftalens gange i den tilbageførte rytme over det vindue – hver gang dækkes af præcis ét besøg (samme id,
  // ellers det nærmeste inden for en halv periode: bevaret, flyttet, afsluttet eller slettet siden); kun udækkede gange dannes, så der
  // hverken mangler eller står dobbelte gange efter fortryd eller efter genindlæsning
  for (const [agId, w] of win) {
    const a = db.agreements.find((x) => x.id === agId); if (!a?.active || !a.intervalWeeks) continue;
    // fra lige efter den gamle plans sidste gang (som operationen fjernede) – så et hul, der fandtes før operationen, består,
    // mens horisonten, operationen og "Planlæg mere" bagefter udvidede, fyldes uden mellemrum
    const h = half(agId); const end = oldEnd.get(agId); const lo = end ? D.addDays(end, 1) : D.addDays(w.lo, 1 - h), hi = D.addDays(w.hi, h - 1);
    const covers = [...db.visits.filter((v) => v.agreementId === agId).map((v) => ({ id: v.id, d: key(v) })), ...(tomb.get(agId) || []).map((d) => ({ id: null, d }))];
    const occ = visitsOf(db, a, lo < a.anchorDate ? a.anchorDate : lo, hi, [], todayIso); const used = new Set(); const rest = [];
    for (const o of occ) { const c = covers.find((x) => x.id === o.id); if (c) used.add(c); else rest.push(o); }
    for (const o of rest) { let best = null, bd = h + 1; for (const c of covers) { if (used.has(c)) continue; const dd = Math.abs(D.diffDays(c.d, o.rhythmDate)); if (dd < bd) { best = c; bd = dd; } }
      if (best) used.add(best); else { db.visits.push(o); out.regenerated++; } }
  }
  // 3) ruter: felt for felt; ruter oprettet af operationen fjernes kun, hvis de er urørte og intet bruger dem
  const used = (id) => db.agreements.some((a) => a.routeId === id) || db.visits.some((v) => v.routeId === id);
  const rById = new Map(db.routes.map((r) => [r.id, r]));
  for (const e of delta.routes) {
    const cur = rById.get(e.id);
    if (e.add) { if (!cur) continue; if (sameExcept(cur, e.add, new Set(['order'])) && !used(e.id)) { db.routes = db.routes.filter((x) => x !== cur); out.reverted++; } else conflict('rute', e.id, used(e.id) ? 'i brug' : 'ændret siden'); continue; }
    if (e.del) { if (!cur) { db.routes.push(cp(e.del)); out.reverted++; } continue; }
    if (!cur) { conflict('rute', e.id, 'slettet siden'); continue; }
    const bad = e.ks.filter((k) => !same(cur[k], e.a[k])); if (bad.length) conflict('rute', e.id, 'ændret siden: ' + bad.join(', '));
    for (const k of e.ks) if (!bad.includes(k)) setKey(cur, k, e.b); out.reverted++;
  }
  // aftaler, der igen peger på en rute, som er slettet siden → ruten genskabes fra operationens kopi
  for (const a of db.agreements) if (a.routeId && !db.routes.some((r) => r.id === a.routeId)) { const e = delta.routes.find((x) => x.id === a.routeId && (x.del || x.b)); if (e?.del) db.routes.push(cp(e.del)); }
  // 4) dagsplaner
  for (const e of delta.dayPlans || []) { const cur = db.dayPlans?.[e.id];
    if (!same(cur, e.a)) { conflict('dagsplan', e.id, 'ændret siden'); continue; }
    if (e.b === undefined || e.b === null) { if (db.dayPlans) delete db.dayPlans[e.id]; } else (db.dayPlans ||= {})[e.id] = cp(e.b); }
  return out;
}
/** Fortryd flere operationer – nyeste først. */
export function undoOps(db, user, ops, todayIso) {
  require_(user, 'agreement.edit');
  const out = { reverted: 0, restored: 0, removed: 0, regenerated: 0, conflicts: [] };
  for (const op of [...ops].reverse()) undoDelta(db, op.delta, todayIso, out);
  audit(db, user.id, 'routes.optimize.undoOps', '-', { ops: ops.map((o) => o.at), restored: out.restored, removed: out.removed, regenerated: out.regenerated, conflicts: out.conflicts.length });
  return out;
}

/**
 * Hent kunderne igen fra SkvizBiz: alt om kunder ryddes (kunder, adresser, aftaler, ruter, besøg, noter, SMS-log, fakturaer, dagsplaner),
 * men opsætningen bevares (medarbejdere og logins, indstillinger, e-conomic, Google, startadresse, skabeloner, lukkedage, auditlog).
 */
export function clearCustomerData(db, user) {
  require_(user, 'customer.edit');
  // noter skrevet i appen (fx af medarbejdere) findes ikke i SkvizBiz → gemmes og kobles på igen via kundenr. (ellers navn) efter importen
  const cust = new Map(db.customers.map((c) => [c.id, c])); const street = new Map(db.addresses.map((a) => [a.id, a.street]));
  const notes = (db.customerNotes || []).filter((x) => cust.has(x.customerId) || x.carryName).map((x) => (x.carryName ? x : { ...x, customerId: null, addressId: null,
    carryNo: cust.get(x.customerId).customerNo || cust.get(x.customerId).skvizbizId || null, carryName: cust.get(x.customerId).name, carryStreet: street.get(x.addressId) || null }));
  // OBS (særlig opmærksomhed) og "husk næste gang" findes heller ikke i SkvizBiz
  const no = (c) => c.customerNo || c.skvizbizId || null;
  const obs = [...db.addresses.filter((a) => a.obs && cust.has(a.customerId)).map((a) => ({ id: uid('o'), no: no(cust.get(a.customerId)), name: cust.get(a.customerId).name, street: a.street, obs: a.obs })),
    ...db.customers.filter((c) => c.rememberNext).map((c) => ({ id: uid('o'), no: no(c), name: c.name, rememberNext: c.rememberNext })),
    ...db.customers.filter((c) => c.wish && !c.deleted).map((c) => ({ id: uid('o'), no: no(c), name: c.name, wish: c.wish }))];
  db.settings.carryObs = [...(db.settings.carryObs || []), ...obs]; // id: samme note kan gemmes igen senere, selv om en tidligere er koblet på (setLoose)
  const n = { customers: db.customers.length, visits: db.visits.length, routes: db.routes.length, notes: notes.length, obs: obs.length };
  // hvem de gamle kunde-id'er var (kundenr., ellers navn): kommer der senere arbejde ind fra en enhed, der var offline, kan det genkendes
  const cleared = [...(db.imports || []).filter((b) => b.kind === 'ryddet'), { batchId: uid('ryd'), at: now(), kind: 'ryddet', done: [], old: Object.fromEntries(db.customers.map((c) => [c.id, no(c) ? [no(c)] : [null, c.name]])) }];
  for (const k of ['customers', 'addresses', 'agreements', 'routes', 'visits', 'invoiceLinks', 'smsMessages', 'imports']) db[k] = [];
  db.imports = cleared; if (db.payRuns) db.payRuns = db.payRuns.map((r) => D.voidPayRun(r)); // numrene er brugt og må ikke genbruges
  db.customerNotes = notes; db.dayPlans = {}; db.vdraft = {};
  db.settings.dblOk = (db.settings.dblOk || []).filter((k) => String(k).startsWith('s:')); db.settings.realData = true; // "Det er i orden" (kunde+opgaver) huskes
  audit(db, user.id, 'data.clearCustomers', '-', n);
  return n;
}

/**
 * Transportbåndets startdato ved import i en tom kalender: SkvizBiz' datoer tager allerede højde for en igangværende
 * ferie/helligdage, så båndet starter først efter den sidste lukkedag inden for de næste 3 uger (ellers i dag).
 */
export function freshShiftFrom(db, todayIso) {
  let last = null; for (let d = todayIso, i = 0; i < 21; d = D.addDays(d, 1), i++) if (D.weekday(d) < 5 && D.isClosedDay(d, db.closedDays || [])) last = d;
  return last ? D.nextWorkday(D.addDays(last, 1), db.closedDays || []) : todayIso;
}

/** Kunden med kundenr. (ellers entydigt navn), eller null ved tvivl. */
function findByNo(live, no, name) { const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const byNo = no ? live.filter((c) => [c.customerNo, c.skvizbizId].some((x) => x && String(x) === String(no))) : []; // flere med nummeret: kun navnet på en af dem kan afgøre det
  const byName = name ? (byNo.length > 1 ? byNo : live).filter((c) => norm(c.name) === norm(name)) : [];
  return byNo.length === 1 ? byNo[0] : byName.length === 1 ? byName[0] : null; }

/**
 * Arbejde registreret på en enhed, der var offline, da kundedata blev ryddet: hører til en kunde fra før rydningen. Enten kom besøget selv
 * tilbage, eller også afviste databasen det (medarbejder), og det ligger i konfliktloggen. Det faktureres ikke, før admin har taget stilling.
 * → [{ visit, inLog, customer (den nye, hvis entydig), target (planlagt besøg, det ser ud til at være), label }]
 */
export function strandedWork(db) {
  const recs = (db.imports || []).filter((b) => b.kind === 'ryddet'); if (!recs.length) return [];
  const old = Object.assign({}, ...recs.map((b) => b.old)); const done = new Set(recs.flatMap((b) => b.done || [])); const held = new Set(db.invoiceLinks.filter(D.linkHoldsVisits).flatMap((l) => l.visitIds));
  const ok = (v) => v && old[v.customerId] && v.status && v.status !== 'planlagt' && !done.has(v.id) && !held.has(v.id); const found = new Map();
  for (const v of db.visits) if (ok(v)) found.set(v.id, { visit: v, inLog: false });
  for (const a of db.audit) if (a.action === 'sync.conflict' && String(a.ref).startsWith('visit/')) { const v = a.detail?.local; if (ok(v) && !found.has(v.id)) found.set(v.id, { visit: v, inLog: true }); }
  const live = db.customers.filter((c) => !c.deleted && !old[c.id]); const used = new Set();
  return [...found.values()].map((x) => { const [no, name] = old[x.visit.customerId]; const customer = findByNo(live, no, name || db.customers.find((c) => c.id === x.visit.customerId)?.name);
    const gap = (v) => Math.abs(Date.parse(v.plannedDate) - Date.parse(x.visit.plannedDate)) / 864e5 + (v.service === x.visit.service ? 0 : 0.5);
    const target = customer ? db.visits.filter((v) => v.customerId === customer.id && v.status === 'planlagt' && !v.payroll && !used.has(v.id) && gap(v) <= 14).sort((p, q) => gap(p) - gap(q))[0] || null : null; if (target) used.add(target.id);
    return { ...x, customer, target, label: customer?.name || name || `Kundenr. ${no}` }; });
}
/** Admins afgørelse: 'overfoer' = registreringen flyttes til den nye kunde (det planlagte besøg bliver til det udførte); 'slet' = den kasseres. */
export function resolveStranded(db, user, visitId, how) {
  require_(user, 'invoice.approve'); const x = strandedWork(db).find((s) => s.visit.id === visitId); if (!x) throw new Error('Registreringen findes ikke længere'); const v = x.visit;
  if (how === 'overfoer') { if (!x.customer) throw new Error('Kunden findes ikke (entydigt) i de nye data');
    const base = x.target || { id: uid('v'), customerId: x.customer.id, addressId: db.addresses.find((a) => a.customerId === x.customer.id)?.id || null, agreementId: null, routeId: null, plannedDate: v.plannedDate, durationMin: v.durationMin, manual: true };
    const nv = { ...base, history: [...(base.history || []), ...(v.history || []), { at: now(), action: 'overført', from: v.id, by: user.id }] };
    for (const k of ['status', 'completion', 'price', 'service', 'extras', 'split', 'payroll', 'payrollHist']) if (v[k] !== undefined) nv[k] = v[k]; // er lønnen afregnet, følger den med
    db.visits = db.visits.filter((w) => w.id !== nv.id); db.visits.push(nv); }
  db.visits = db.visits.filter((w) => w.id !== v.id); (db.imports.find((b) => b.kind === 'ryddet' && b.old[v.customerId]).done ||= []).push(v.id);
  // den gamle kunde fjernes, hvis enheden havde genskabt den, og intet længere hører til den
  if (![...db.visits, ...db.invoiceLinks, ...db.agreements].some((r) => r.customerId === v.customerId)) { db.customers = db.customers.filter((c) => c.id !== v.customerId); db.addresses = db.addresses.filter((a) => a.customerId !== v.customerId); }
  audit(db, user.id, 'visit.stranded', v.id, { how, to: how === 'overfoer' ? x.target?.id || x.customer.id : null, visit: v });
}
/** Fakturakøen uden arbejde, der mangler admins afgørelse (se strandedWork). */
export function billableQueue(db) { const q = D.invoiceQueue(db.visits, db.invoiceLinks); const s = new Set(strandedWork(db).map((x) => x.visit.id)); return s.size ? q.filter((v) => !s.has(v.id)) : q; }

/** Efter import: kobl gemte noter og OBS (clearCustomerData) på de nye kunder – på kundenr.; kun noter uden nummer kobles på et entydigt navn. */
export function relinkCarriedNotes(db) {
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); let n = 0;
  const live = db.customers.filter((c) => !c.deleted);
  // har noten et nummer, er det nummeret, der gælder (samme regel som looseNotes i erase.js): navnet bruges kun uden nummer, eller når flere kunder deler nummeret.
  // En tvetydig note (unsure) kobles aldrig på navnet, og kun på nummeret, hvis det er entydigt
  const known = (no) => live.some((c) => [c.customerNo, c.skvizbizId].some((x) => x && String(x) === String(no)));
  const match = (x, no, name) => (x.unsure === 'nr' || (no && !known(no)) ? null : findByNo(live, no, x.unsure ? null : name));
  const addrOf = (c, street) => { const st = norm(String(street || '').split(',')[0]); return st ? db.addresses.find((a) => a.customerId === c.id && norm(a.street.split(',')[0]) === st) : null; };
  for (const x of db.customerNotes || []) {
    if (x.customerId || !x.carryName) continue;
    const c = match(x, x.carryNo, x.carryName); if (!c) continue;
    x.customerId = c.id; x.addressId = addrOf(c, x.carryStreet)?.id || null;
    delete x.carryNo; delete x.carryName; delete x.carryStreet; delete x.unsure; n++;
  }
  const left = [];
  for (const x of db.settings.carryObs || []) {
    const c = match(x, x.no, x.name); const a = c && (x.street ? addrOf(c, x.street) || db.addresses.find((y) => y.customerId === c.id) : null);
    if (!c || (x.obs && !a)) { left.push(x); continue; }
    if (x.obs && !String(a.obs || '').includes(x.obs)) a.obs = [a.obs, x.obs].filter(Boolean).join(' · ');
    if (x.rememberNext && !String(c.rememberNext || '').includes(x.rememberNext)) c.rememberNext = [c.rememberNext, x.rememberNext].filter(Boolean).join(' · ');
    if (x.wish && !c.wish) c.wish = x.wish;
    n++;
  }
  if (db.settings.carryObs) setLoose(db.settings, 'carryObs', left); // tom liste, ikke delete: indstillinger flettes ved synk, så en fjernet nøgle kommer igen fra de andre enheder
  return n;
}

/** Slet en aftale: fremtidige planlagte besøg fjernes; udførte besøg (historik, provision, fakturaer) bevares. */
/** Slet en af kundens adresser. Aftaler flyttes til moveTo (med planlagte besøg) eller stoppes.
 * Har adressen historik (udførte besøg/fakturaer), arkiveres den i stedet for at blive fjernet. */
export function removeAddress(db, user, addressId, { moveTo = null, today }) {
  require_(user, 'agreement.edit');
  const a = db.addresses.find((x) => x.id === addressId); if (!a) throw new Error('Adressen findes ikke');
  const others = db.addresses.filter((x) => x.customerId === a.customerId && x.id !== a.id && !x.archived);
  if (!others.length) throw new Error('Kunden skal have mindst én adresse');
  const to = moveTo ? others.find((x) => x.id === moveTo) || null : null;
  const open = (v) => v.status === 'planlagt' || v.status === 'udsat';
  let moved = 0, stopped = 0, visitsMoved = 0;
  for (const g of db.agreements.filter((x) => x.addressId === a.id)) {
    if (to) { g.addressId = to.id; moved++; } else { deleteAgreement(db, user, g.id, today); stopped++; }
  }
  if (to) for (const v of db.visits) if (v.addressId === a.id && open(v)) { v.addressId = to.id; visitsMoved++; }
  db.visits = D.dropVisits(db.visits, (v) => v.addressId === a.id && open(v) && v.plannedDate >= today, { by: user.id, at: now() });
  for (const r of db.routes) if (r.order?.includes(a.id)) r.order = to && !r.order.includes(to.id) ? r.order.map((x) => (x === a.id ? to.id : x)) : r.order.filter((x) => x !== a.id);
  for (const n of db.customerNotes || []) if (n.addressId === a.id) n.addressId = (to || others[0]).id;
  const archived = db.visits.some((v) => v.addressId === a.id);
  if (archived) a.archived = true; else db.addresses = db.addresses.filter((x) => x.id !== a.id);
  audit(db, user.id, 'address.remove', a.id, { street: a.street, moveTo: to?.id || null, moved, stopped, visitsMoved, archived });
  return { moved, stopped, visitsMoved, archived };
}
export function deleteAgreement(db, user, agreementId, todayIso) {
  require_(user, 'agreement.edit');
  const a = db.agreements.find((x) => x.id === agreementId); if (!a) throw new Error('Aftalen findes ikke');
  const hit = (v) => v.agreementId === a.id && (v.status === 'planlagt' || v.status === 'udsat') && v.plannedDate >= todayIso; const removedVisits = db.visits.filter(hit).length;
  db.visits = D.dropVisits(db.visits, hit, { by: user.id, at: now() });
  db.agreements = db.agreements.filter((x) => x.id !== a.id);
  const r = db.routes.find((x) => x.id === a.routeId);
  if (r?.order && !db.agreements.some((x) => x.routeId === r.id && x.addressId === a.addressId)) r.order = r.order.filter((x) => x !== a.addressId);
  audit(db, user.id, 'agreement.delete', a.id, { service: a.service, removedVisits });
  return { removedVisits };
}

/** Tekst på fakturaen for et besøg: aftalens fakturatekst (eller en anden af kundens aftaler, hvis opgaven er skiftet); ellers opgaven. */
export function invoiceTextFor(db, v) {
  if (v.invoiceText) return v.invoiceText; // rettet på faktureringslisten: kun denne gang
  const ag = db.agreements.find((a) => a.id === v.agreementId);
  if (ag && (!v.service || v.service === ag.service)) return ag.invoiceText || ag.service || v.service;
  const other = db.agreements.find((a) => a.customerId === v.customerId && a.service === v.service);
  return other?.invoiceText || v.service || ag?.invoiceText || '';
}

/* --------- Find og fjern en tekst i beskrivelser (fx "opkøb Bjergby") --------- */
const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Regex for en frase: ordene i rækkefølge, endelser tilladt (opkøb → opkøbt), op til 15 tegn imellem (fx "opkøbt fra"). */
export function phraseRegex(phrase) {
  const ws = String(phrase || '').trim().split(/\s+/).filter(Boolean).map(reEsc); if (!ws.length) return null;
  return new RegExp(`[\\s,;:/–-]*\\(?\\s*${ws.join('[\\p{L}\\d]*[^\\n]{0,15}?')}[\\p{L}\\d]*\\s*\\)?`, 'giu');
}
export function stripPhrase(text, re) {
  if (!text || !re) return text; re.lastIndex = 0; if (!re.test(text)) return text; re.lastIndex = 0;
  return text.replace(re, ' ').replace(/[ \t]{2,}/g, ' ').replace(/ +([,.;:])/g, '$1').replace(/^[\s,.;:–-]+|[\s,;:–-]+$/g, '').replace(/^[ \t,.;:–-]+|[ \t,;:–-]+$/gm, '');
}
const PHRASE_FIELDS = [['addresses', 'access', 'Beskrivelse'], ['addresses', 'obs', 'Særlig opmærksomhed'], ['customers', 'notes', 'Kundenote'], ['customers', 'rememberNext', 'Kun denne gang'],
  ['agreements', 'service', 'Opgave'], ['agreements', 'invoiceText', 'Fakturatekst'], ['customerNotes', 'text', 'Note']];
/** Alle steder frasen findes: [{col, id, field, label, customerId, before, after}] – ændrer intet. */
export function findPhrase(db, phrase) {
  const re = phraseRegex(phrase); if (!re) return []; const out = [];
  for (const [col, field, label] of PHRASE_FIELDS) for (const x of db[col] || []) { const t = x[field]; if (typeof t !== 'string' || !t) continue;
    const after = stripPhrase(t, re); if (after !== t) out.push({ col, id: x.id, field, label, customerId: col === 'customers' ? x.id : x.customerId, before: t, after }); }
  return out;
}
export function removePhrase(db, user, phrase, onlyIds) {
  require_(user, 'customer.edit'); const hits = findPhrase(db, phrase).filter((h) => !onlyIds || onlyIds.has(h.col + '/' + h.id + '/' + h.field));
  for (const h of hits) { const x = db[h.col].find((y) => y.id === h.id); if (x) x[h.field] = h.after; }
  audit(db, user.id, 'text.removePhrase', '-', { phrase, n: hits.length });
  return hits.length;
}

/* --------- Byg nye faste ruter ud fra kalenderen (efter ruteoptimering) ---------
 * Hver kunde hører til den "rutedag" hendes næste besøg ligger på: samme ugedag i samme uge af rytmen (4 uger for 4/8/12 …-ugers kunder).
 * Én rute pr. rutedag. Eksisterende ruter genbruges, hvor de fleste kunder kommer fra (navn og historik bevares); ellers ny rute med områdenavn.
 * Datoerne ændres ikke – kun hvilken rute kunderne står på, rutens rytme/dato og rækkefølge.
 */
const cityOf = (street) => ((String(street || '').match(/\b\d{4}\s+([^,]+)$/) || [])[1] || '').trim();
export function cycleFor(intervalWeeks) { const i = intervalWeeks; return i % 4 === 0 ? 4 : i % 2 === 0 ? 2 : i; }
const wkdayOf = (d) => { const w = D.weekday(d); return w === 5 ? D.addDays(d, 2) : w === 6 ? D.addDays(d, 1) : d; }; // lør/søn → mandag (som plannedFor)
export function planRoutesFromCalendar(db, { fromIso, excludeRouteIds = [], startPoint = null, defaultEmployeeId = null } = {}) {
  const excl = new Set([...excludeRouteIds, ...db.routes.filter(freeRoute).map((r) => r.id)]); const BASE = '2000-01-03';
  const addrOf = (id) => db.addresses.find((a) => a.id === id);
  const groups = new Map(); let untouched = 0; const L = landing(db);
  for (const a of db.agreements) {
    if (!a.active || !a.intervalWeeks || (a.routeId && excl.has(a.routeId))) continue; // også aftaler uden rute (fri optimering kan have flyttet dem)
    const v = db.visits.filter((x) => x.agreementId === a.id && !x.manual && (x.status === 'planlagt' || x.status === 'udsat') && x.plannedDate >= fromIso).sort((x, y) => (x.plannedDate < y.plannedDate ? -1 : 1))[0];
    if (!v) { untouched++; continue; }
    const rd = wkdayOf(L.days(v) ? D.rhythmFor(L.base(v), db.closedDays || []) : v.rhythmDate); // den hverdag besøget faktisk køres (weekend-rytme → mandag), ikke en egen weekend-rute
    const C = cycleFor(a.intervalWeeks); const P = C * 7; const slot = ((D.diffDays(BASE, rd) % P) + P) % P;
    const k = C + '@' + slot; if (!groups.has(k)) groups.set(k, { key: k, C, anchor: rd, agreementIds: [], from: {} });
    const g = groups.get(k); g.agreementIds.push(a.id); if (rd < g.anchor) g.anchor = rd; if (a.routeId) g.from[a.routeId] = (g.from[a.routeId] || 0) + 1;
  }
  const list = [...groups.values()].sort((x, y) => (x.anchor < y.anchor ? -1 : x.anchor > y.anchor ? 1 : x.C - y.C));
  // genbrug ruter: størst overlap først
  const pairs = list.flatMap((g) => Object.entries(g.from).map(([rid, n]) => ({ g, rid, n }))).sort((x, y) => y.n - x.n);
  const usedR = new Set();
  for (const { g, rid, n } of pairs) { if (g.reuse || usedR.has(rid) || !db.routes.some((r) => r.id === rid)) continue; g.reuse = rid; g.keepName = n * 2 >= g.agreementIds.length; usedR.add(rid); }
  const taken = new Set(db.routes.filter((r) => excl.has(r.id) || list.some((g) => g.reuse === r.id && g.keepName)).map((r) => r.name));
  for (const g of list) {
    const ags = g.agreementIds.map((id) => db.agreements.find((a) => a.id === id));
    const addrIds = [...new Set(ags.map((a) => a.addressId))];
    const cnt = {}; for (const id of addrIds) { const c = cityOf(addrOf(id)?.street); if (c) cnt[c] = (cnt[c] || 0) + 1; }
    const top = Object.entries(cnt).sort((x, y) => y[1] - x[1]); g.towns = top.map(([c, n]) => `${c} (${n})`).join(', ');
    if (g.keepName) g.name = db.routes.find((r) => r.id === g.reuse).name;
    else { let base = top.length ? top[0][0] + (top[1] && top[1][1] * 4 >= addrIds.length ? '/' + top[1][0] : '') : 'Rute'; let nm = base, i = 2; while (taken.has(nm)) nm = `${base} ${i++}`; g.name = nm; }
    taken.add(g.name);
    const pts = addrIds.map((id) => ({ id, a: addrOf(id) })); const withLL = pts.filter((p) => p.a?.lat != null);
    g.order = [...localOptimal(withLL, (p) => p.a, startPoint), ...pts.filter((p) => p.a?.lat == null).map((p) => p.id)];
    const emp = {}; for (const a of ags) { const e = db.routes.find((r) => r.id === a.routeId)?.employeeId; if (e) emp[e] = (emp[e] || 0) + 1; }
    g.employeeId = g.reuse ? db.routes.find((r) => r.id === g.reuse).employeeId : defaultEmployeeId || Object.entries(emp).sort((x, y) => y[1] - x[1])[0]?.[0] || null;
    g.n = addrIds.length; g.min = ags.reduce((s, a) => s + (a.durationMin ?? 15), 0);
  }
  const involved = new Set(list.flatMap((g) => Object.keys(g.from)));
  const emptied = db.routes.filter((r) => involved.has(r.id) && !usedR.has(r.id)).map((r) => r.id);
  return { groups: list, untouched, emptied };
}
export function applyRouteRebuild(db, user, plan, todayIso) {
  require_(user, 'route.edit');
  const newIds = [];
  for (const g of plan.groups) {
    let r = g.reuse && db.routes.find((x) => x.id === g.reuse);
    if (!r) { r = { id: uid('r') }; db.routes.push(r); newIds.push(r.id); }
    Object.assign(r, { name: g.name, intervalWeeks: g.C, anchorDate: g.anchor, order: [...g.order], employeeId: g.employeeId ?? r.employeeId ?? null }); delete r.anchorUnknown;
    const ids = new Set(g.agreementIds);
    for (const a of db.agreements) if (ids.has(a.id)) a.routeId = r.id;
    for (const v of db.visits) if (ids.has(v.agreementId) && (v.status === 'planlagt' || v.status === 'udsat') && v.plannedDate >= todayIso) v.routeId = r.id;
  }
  audit(db, user.id, 'routes.rebuild', '-', { routes: plan.groups.length, created: newIds.length, emptied: plan.emptied.length });
  return { routes: plan.groups.length, created: newIds.length };
}

/* --------- Lønafregning: provision siden sidste afregning ---------
 * Hvert besøg stemples, når det afregnes (v.payroll = { run, at, amounts }). Næste afregning tager alle fakturerbare besøg,
 * der ikke er afregnet endnu (også sent registrerede), plus rettelser: er et afregnet besøg siden ændret (pris, ekstra opgaver,
 * aflyst, andet fordelingsforhold), kommer forskellen med som en rettelseslinje. Intet afregnes to gange.
 */
export function visitCommission(db, v) {
  if (!D.isBillable(v) || !v.completion) return {};
  const rate = (id) => db.employees.find((e) => e.id === id)?.commissionRate ?? db.settings.commissionRate ?? 0;
  const base = D.visitTotal(v) * (db.settings.commissionInclVat ? 1.25 : 1); const out = {};
  const split = v.split?.length ? v.split : [{ employeeId: v.completion.by, pct: rate(v.completion.by) * 100 }];
  for (const sp of split) { if (!sp.pct || !sp.employeeId) continue; const o = (out[sp.employeeId] ||= { base: 0, com: 0, pct: 0 }); o.base += base; o.com += base * sp.pct / 100; o.pct += sp.pct; }
  for (const k in out) { out[k].base = Math.round(out[k].base * 100) / 100; out[k].com = Math.round(out[k].com * 100) / 100; }
  return out;
}
export function payrollPending(db, toIso) {
  const from = db.settings.payrollFrom || '0000'; const lines = []; const chain = D.payChains(db);
  for (const v of db.visits) {
    const d = v.completion?.at?.slice(0, 10); const cur = visitCommission(db, v); const last = chain(v).at(-1);
    if (!last) { if (!d || d < from || d > toIso) continue; for (const [e, x] of Object.entries(cur)) lines.push({ visitId: v.id, e, base: x.base, com: x.com, pct: x.pct, kind: 'ny', date: d }); continue; }
    const prev = last.amounts || {};
    for (const e of new Set([...Object.keys(cur), ...Object.keys(prev)])) { const db_ = Math.round(((cur[e]?.base || 0) - (prev[e]?.base || 0)) * 100) / 100; const dc = Math.round(((cur[e]?.com || 0) - (prev[e]?.com || 0)) * 100) / 100;
      if (Math.abs(dc) >= 0.01) lines.push({ visitId: v.id, e, base: db_, com: dc, pct: cur[e]?.pct || 0, kind: 'rettelse', date: d || last.at.slice(0, 10) }); }
  }
  return lines;
}
export function payrollTotals(lines) {
  const t = {}; for (const l of lines) { const o = (t[l.e] ||= { n: 0, base: 0, com: 0, fix: 0 }); if (l.kind === 'ny') o.n++; else o.fix += l.com; o.base += l.base; o.com += l.com; }
  for (const k in t) for (const f of ['base', 'com', 'fix']) t[k][f] = Math.round(t[k][f] * 100) / 100;
  return t;
}
/** Mangler en kørsel, kan der ikke afregnes nogen steder: ellers kan samme løn komme med igen. Gælder begge veje herunder. */
const requireRuns = (db) => { const lost = D.lostPayRuns(db); if (lost.length) throw new Error(`Lønafregning nr. ${lost.map((r) => r.seq).join(', ')} mangler: en ældre version af appen har slettet den. Åbn appen på den enhed, der afregnede, så lægges den tilbage. Intet er afregnet.`); };
/** Afregn uden fælles database (kun denne enhed). Er lønnen før afregnet i den fælles database, skal det fortsat ske dér (settleShared), ellers opdages en afregning på en anden enhed ikke. */
export function settlePayroll(db, user, toIso) {
  require_(user, 'economy.view'); requireRuns(db); if (D.payRunList(db).length) throw new Error('Lønnen afregnes i den fælles database. Log ind, og prøv igen. Intet er afregnet.');
  settleExtras(db); const lines = payrollPending(db, toIso); if (!lines.length) throw new Error('Intet at afregne');
  const run = { run: uid('pay'), at: now(), to: toIso, by: user.id };
  // stemplet ligger på besøgene (ingen ny posttype) – tidligere stempler gemmes i payrollHist, så historikken kan genskabes
  for (const id of new Set(lines.map((l) => l.visitId))) { const v = db.visits.find((x) => x.id === id); if (v.payroll) (v.payrollHist ||= []).push(v.payroll); v.payroll = { ...run, amounts: visitCommission(db, v) }; }
  audit(db, user.id, 'payroll.settle', run.run, { to: toIso, lines: lines.length });
  return { id: run.run, at: run.at, to: toIso, lines, totals: payrollTotals(lines) };
}
/** Det, brugeren ser, før der afregnes. Er det ændret ved synk, gælder svaret ikke længere. */
export const payKey = (db, toIso) => JSON.stringify(payrollPending(db, toIso).map((l) => [l.visitId, l.e, l.base, l.com]).sort());
/**
 * Afregn med fælles database. Kørslen oprettes som nummer n hos serveren, FØR den findes på enheden eller kan hentes som fil. Har en anden enhed afregnet, siden denne
 * sidst hentede, er nummeret optaget, og intet sker her. At synke først er ikke nok: to enheder kan begge nå at hente, før den første skriver.
 * seen = payKey, da brugeren sagde ja. sync → true ved succes, claim(run) → true/false (sync.js). → som settlePayroll
 */
export async function settleShared(db, user, toIso, { seen, sync, claim }) {
  require_(user, 'economy.view'); if (!(await sync())) throw new Error('Kræver net: appen skal først tjekke, om lønnen er afregnet på en anden enhed. Intet er afregnet.');
  requireRuns(db); settleExtras(db); const lines = payrollPending(db, toIso); if (!lines.length) throw new Error('Intet at afregne'); if (payKey(db, toIso) !== seen) throw new Error('Beløbene er ændret på en anden enhed. Intet er afregnet. Se dem igen.');
  const amounts = {}; for (const id of new Set(lines.map((l) => l.visitId))) amounts[id] = visitCommission(db, db.visits.find((v) => v.id === id));
  const run = { ...D.nextPayRun(db), run: uid('pay'), at: now(), to: toIso, by: user.id, lines, amounts }; let mine;
  try { mine = await claim(run); } catch { throw new Error('Forbindelsen røg, mens lønnen blev afregnet. Synkronisér: Står afregningen under "Tidligere afregninger", er den gennemført, og filen hentes der. Ellers er intet afregnet.'); }
  if (!mine) { await sync(); throw new Error('Lønnen er lige blevet afregnet på en anden enhed. Intet er afregnet her. Se beløbene igen.'); }
  if (!(db.payRuns ||= []).some((r) => r.id === run.id)) db.payRuns.push(run); D.stampPayRuns(db);
  audit(db, user.id, 'payroll.settle', run.run, { to: toIso, lines: lines.length, no: run.seq });
  return { id: run.run, at: run.at, to: toIso, lines, totals: payrollTotals(lines) };
}
/** Tidligere afregninger (nyeste først): kørslernes egne linjer, og for afregninger uden post genskabt fra stemplerne på besøgene.
 *  Mangler posten, og er kun nogle af dens stempler bevaret, kendes beløbet ikke: kørslen er så kun med, når `partial` er sat (til visning, aldrig til løn), med incomplete: true. */
export function payrollRuns(db, { partial = false } = {}) {
  const runs = new Map(D.payRunList(db).map((r) => [r.run, { id: r.run, at: r.at, to: r.to, lines: r.lines }])); const fixed = new Set(runs.keys()); const chain = D.payChains(db); const stamped = new Map();
  for (const v of db.visits) { let prev = {};
    for (const e of chain(v)) { if (fixed.has(e.run)) { prev = e.amounts || {}; continue; } const r = runs.get(e.run) || { id: e.run, at: e.at, to: e.to, lines: [] }; runs.set(e.run, r); if (e.no != null) { const c = stamped.get(e.run) || { n: 0, of: e.of }; c.n++; stamped.set(e.run, c); }
      for (const k of new Set([...Object.keys(e.amounts || {}), ...Object.keys(prev)])) { const c = Math.round(((e.amounts?.[k]?.com || 0) - (prev[k]?.com || 0)) * 100) / 100; if (Math.abs(c) < 0.01) continue;
        r.lines.push({ visitId: v.id, e: k, base: Math.round(((e.amounts?.[k]?.base || 0) - (prev[k]?.base || 0)) * 100) / 100, com: c, pct: e.amounts?.[k]?.pct || 0, kind: Object.keys(prev).length ? 'rettelse' : 'ny', date: v.completion?.at?.slice(0, 10) || e.at.slice(0, 10) }); }
      prev = e.amounts || {}; } }
  const broken = (r) => { const c = stamped.get(r.id); return !!c && c.n !== c.of; };
  return [...runs.values()].filter((r) => partial || !broken(r)).map((r) => ({ ...r, totals: payrollTotals(r.lines), ...(broken(r) ? { incomplete: true } : {}) })).sort((a, b) => (a.at < b.at ? 1 : -1));
}

/* --------- Helligdage: transportbånd (se domain.plannedFor) ---------
 * Planlagte besøg (ikke manuelle, ikke flyttet i hånden) får deres dato beregnet ud fra rytmen igen –
 * kaldes når lukkedage ændres eller ved opstart. Idempotent: ændrer kun det, der ikke allerede passer.
 */
/* --------- Ekstraopgaver --------- */
/**
 * Fast ydelse oprettet fra ruten: en ny aftale på samme adresse og rute. mode 'hver' = samme rytme og sæson som besøgets aftale,
 * 'interval' = hver `weeks`. uge regnet fra dette besøg. Første gang er næste omgang – i dag faktureres den som ekstraopgave på besøget.
 */
export function addFixedExtra(db, user, visit, { text, price, min = 0, mode = 'hver', weeks = 0 }, todayIso, horizonDays = 120) {
  const closed = db.closedDays || []; const parent = db.agreements.find((a) => a.id === visit.agreementId);
  const r = visit.rhythmDate || D.rhythmFor(visit.plannedDate, closed);
  const iw = mode === 'hver' ? (parent?.intervalWeeks || db.routes.find((x) => x.id === visit.routeId)?.intervalWeeks || 4) : Math.max(1, Number(weeks) || 4);
  const ag = { id: uid('ag'), customerId: visit.customerId, addressId: visit.addressId, routeId: parent?.routeId ?? visit.routeId ?? null, service: String(text || '').trim(), invoiceText: '',
    price: Number(price) || 0, intervalWeeks: iw, durationMin: Math.max(0, Math.round(Number(min) || 0)), anchorDate: D.addDays(r, iw * 7),
    seasonMonths: mode === 'hver' ? [...(parent?.seasonMonths || [])] : [], active: true, fromVisit: visit.id };
  db.agreements.push(ag);
  db.visits.push(...visitsOf(db, ag, ag.anchorDate, D.addDays(todayIso, horizonDays), [], todayIso));
  audit(db, user.id, 'agreement.fixedExtra', ag.id, { visit: visit.id, mode, intervalWeeks: iw, price: ag.price });
  return ag;
}
/** Fortryd en fast ydelse: aftalen stoppes, og dens kommende planlagte besøg fjernes. */
export function removeFixedExtra(db, user, agreementId, todayIso) {
  const ag = db.agreements.find((a) => a.id === agreementId); if (!ag) return 0;
  ag.active = false; const hit = (v) => v.agreementId === ag.id && v.status === 'planlagt' && v.plannedDate >= todayIso; const n = db.visits.filter(hit).length;
  db.visits = D.dropVisits(db.visits, hit, { by: user.id, at: now() });
  audit(db, user.id, 'agreement.fixedExtraUndo', ag.id); return n;
}
/** Forslag til ekstraopgaver: kundens egne (seneste pris/tid) og dem, der ofte bruges hos andre kunder. */
export function extraSuggestions(db, customerId, max = 8) {
  const all = []; for (const v of db.visits) for (const x of v.extras || []) if (x?.text?.trim()) all.push({ x, v, at: (v.completion?.at || v.plannedDate || '').slice(0, 10) });
  all.sort((a, b) => b.at.localeCompare(a.at));
  const key = (t) => t.trim().toLowerCase().replace(/\s+/g, ' '); const item = (x, at) => ({ text: x.text.trim(), price: Number(x.price) || 0, min: Number(x.min) || 0, at, n: 1 });
  const own = new Map(); for (const { x, v, at } of all) if (v.customerId === customerId && !own.has(key(x.text))) own.set(key(x.text), item(x, at));
  const common = new Map(); for (const { x, at } of all) { const k = key(x.text); if (own.has(k)) continue; const c = common.get(k); if (c) c.n++; else common.set(k, item(x, at)); }
  return { own: [...own.values()].slice(0, max), common: [...common.values()].filter((c) => c.n >= 2).sort((a, b) => b.n - a.n).slice(0, max) };
}

/** Fri rute (fx Tagrenderens – udføres af en anden): påvirkes ikke af optimering, udjævning, helligdagsflytning eller ruteopbygning. */
export const freeRoute = (r) => !!r && (r.free ?? /tagrende/i.test(r.name || ''));
const movableVisit = (v) => v.status === 'planlagt' && !v.manual && v.rhythmDate && !(v.history || []).some((h) => h.action === 'flyttet'); // flyttet i hånden – rør ikke
const nextOpen = (d, closed) => D.nextWorkday(D.addDays(d, 1), closed);
const addOpen = (d, n, closed) => { let x = d; for (let i = 0; i < n; i++) x = nextOpen(x, closed); return x; };
const openBetween = (a, b, closed) => { let n = 0; for (let x = a; x < b && n < 400; x = nextOpen(x, closed)) n++; return n; };
/** Første dag, fulde dage må udjævnes fra: i dag og næste arbejdsdag ligger fast (SMS er sendt, dagen er planlagt). */
export const levelFrom = (todayIso, closed = []) => nextOpen(nextOpen(todayIso, closed), closed);
/**
 * Planlagt dato = rytmedato → transportbånd for helligdage → + v.lvl åbne dage (udjævning af fulde dage).
 * level = { capMin, start, isOther, factor, stopMin }: fulde dage udjævnes (se levelDays); null = ingen udjævning.
 */
export function replanHolidays(db, todayIso, level = null) {
  let n = 0; const closed = db.closedDays || []; const from = levelFrom(todayIso, closed);
  const free = new Set(db.routes.filter(freeRoute).map((r) => r.id)); const L = landing(db);
  /** Næste åbne dag efter en fastholdt dag, der er lukket: på kundens dage, hvis der er valgt nogen, og aldrig oven i en anden gang på samme aftale. */
  const reopen = (v, days, after = v.plannedDate) => { const taken = new Set(db.visits.filter((x) => x !== v && x.agreementId === v.agreementId && (x.status === 'planlagt' || x.status === 'udsat')).flatMap((x) => (movableVisit(x) && !x.held ? [L.base(x), x.plannedDate] : [x.plannedDate])));
    for (let d = nextOpen(after, closed), first = d, k = 0; ; d = nextOpen(d, closed), k++) { if (k > 30) return first; if (!taken.has(d) && (k > 15 || !days || days.includes(D.weekday(d)))) return d; } };
  /** Ligger gangen før på samme aftale allerede den dag (også hvis den er udført)? */
  let byAg = null; const before = (v, d) => { if (!byAg) { byAg = new Map(); for (const x of db.visits) { const l = byAg.get(x.agreementId); l ? l.push(x) : byAg.set(x.agreementId, [x]); } }
    return !!v.agreementId && byAg.get(v.agreementId).some((x) => x !== v && x.plannedDate === d && x.rhythmDate < v.rhythmDate && x.status !== 'aflyst' && x.status !== 'forgaeves'); };
  for (const v of db.visits) {
    if (!movableVisit(v) || v.plannedDate < todayIso || free.has(v.routeId)) continue; // fri rute: datoerne sættes frit
    if (D.heldVisit(v, closed)) continue; const days = L.days(v);
    if (v.held && v.held === v.plannedDate) { v.held = v.plannedDate = reopen(v, days); n++; continue; } // dagen er blevet lukket: videre derfra, ikke tilbage til rytmedagen
    delete v.held; if (days && v.plannedDate < from && !D.isClosedDay(v.plannedDate, closed)) continue; // ugedage flytter intet i dag og næste arbejdsdag (SMS er sendt)
    const b = L.base(v);
    if (!level && v.lvl && v.plannedDate >= from) delete v.lvl; // udjævning slået fra
    if (level?.fromIso && v.lvl && b < level.fromIso && b >= from) delete v.lvl; // skulle have været kørt før startdatoen: som planlagt
    let p = addOpen(b, v.lvl || 0, closed); if (days && p < from) p = L.base(v, from);
    if (p < todayIso) p = D.nextWorkday(v.plannedDate, closed); // et kommende besøg lægges aldrig tilbage i fortiden
    if (p < from && before(v, p)) p = reopen(v, days, p); // en lukkedag, der er gået, er fjernet: ikke tilbage oven i gangen før, som ligger fast i dag eller næste arbejdsdag
    if (p !== v.plannedDate) { v.plannedDate = p; n++; }
  }
  if (level) n += levelDays(db, todayIso, level);
  return n;
}
/**
 * Ret kundens ugedage (tom = alle dage), og læg de kommende besøg på plads. Besøg i dag og næste arbejdsdag bliver, hvor de er – også når ønsket fjernes, for uden
 * ønsket peger rytmen på en anden dag, måske en, der er forbi, og kunden har fået SMS. Låsen står på besøget, så den også gælder ved næste visning og på andre enheder.
 */
export function setWishDays(db, customerId, days, todayIso, level = null) {
  const c = db.customers.find((x) => x.id === customerId); const { days: _d, ...wish } = c.wish || {}; if (days?.length && days.length < 5) wish.days = days;
  const closed = db.closedDays || [], from = levelFrom(todayIso, closed); const mine = db.visits.filter((v) => v.customerId === customerId && movableVisit(v) && v.plannedDate >= todayIso && !D.isClosedDay(v.plannedDate, closed));
  for (const v of mine) if (v.plannedDate < from) v.held = v.plannedDate;
  if (Object.keys(wish).length) c.wish = wish; else delete c.wish;
  const L = landing(db); for (const v of mine) if (!L.days(v) && L.base(v) < from) v.held = v.plannedDate; // rytmedagen er forbi eller for tæt på: besøget bliver, hvor ønsket havde lagt det
  return replanHolidays(db, todayIso, level);
}
const levelSig = new WeakMap();
/**
 * Fulde dage (transportbånd med kapacitet): er der mere end capMin minutter på en dag (arbejde + skønnet kørsel fra og til start),
 * rykkes slutningen af dagens tur til næste arbejdsdag. Den dag kører først resten fra i går, derefter sin egen rute – og er den så
 * for fuld, rykkes dens slutning videre. Planen skubbes, til der er luft, og har så indhentet sig selv. Rytmen ændres ikke:
 * næste gang kommer kunden på sin normale dag. Besøg, der er flyttet i hånden, og besøg i dag/i morgen ligger fast (men tæller med).
 */
export function levelDays(db, todayIso, { capMin = 540, start = null, isOther = () => false, factor = 1, stopMin = 0, maxSlide = 5, tol = 15, fromIso = null } = {}) {
  const closed = db.closedDays || []; let from = levelFrom(todayIso, closed); if (fromIso && fromIso > from) from = D.nextWorkday(fromIso, closed); // først fra en valgt dato
  const free = new Set(db.routes.filter(freeRoute).map((r) => r.id));
  const live = db.visits.filter((v) => v.plannedDate >= from && v.status !== 'aflyst' && v.status !== 'forgaeves' && !isOther(v) && !D.offPlan(v) && !free.has(v.routeId));
  const L = landing(db); const canMove = (v) => movableVisit(v) && !D.heldVisit(v, closed); const mov = live.filter(canMove); const fixed = live.filter((v) => !canMove(v));
  // samme input → samme resultat; spring beregningen over, når intet er ændret (kører ved hver visning)
  const sigOf = () => [from, capMin, factor, stopMin, start?.lat, start?.lng, closed.join(), db.routes.map((r) => r.id + ':' + (r.order || []).join(',')).join(';'),
    mov.map((v) => `${v.id}@${v.rhythmDate}>${v.plannedDate}:${v.durationMin}:${v.addressId}:${v.routeId}:${L.days(v) || ''}`).join(), fixed.map((v) => `${v.id}@${v.plannedDate}:${v.durationMin}:${v.addressId}`).join()].join('|');
  if (levelSig.get(db) === sigOf()) return 0;
  const addr = new Map(db.addresses.map((a) => [a.id, a])); const A = (v) => addr.get(v.addressId) || {};
  const leg = (a, b) => { const k = km(a, b); return k == null ? 0 : (k * 1.3) / 50 * 60 * factor; };
  const base = (v) => { const b = L.base(v); return b >= from ? b : L.days(v) ? L.base(v, from) : from; };
  // kan kunden køres på en senere dag inden for maxSlide? Ellers skal besøget med i dag og går forud for dem, der kan vente
  const canWait = (v, d) => { if (!L.days(v)) return true; for (let x = nextOpen(d, closed), n = openBetween(base(v), x, closed); n <= maxSlide; x = nextOpen(x, closed), n++) if (L.ok(v, x)) return x < L.next(v, from) && !(nextOf.get(v) <= x); return false; }; // aldrig oven i kundens næste gang
  const byBase = new Map(); for (const v of mov) { const b = base(v); if (!byBase.has(b)) byBase.set(b, []); byBase.get(b).push(v); }
  // en gang skubbes aldrig ind på samme aftales næste gang (en ugekunde kunne ellers få to besøg samme dag)
  const nextOf = new Map(), prevOf = new Map(); for (const d of [...byBase.keys()].sort().reverse()) for (const v of byBase.get(d)) { if (!v.agreementId) continue; const x = prevOf.get(v.agreementId); if (x && x > d) nextOf.set(v, x); prevOf.set(v.agreementId, d); }
  const fixedBy = new Map(); for (const v of fixed) { if (!fixedBy.has(v.plannedDate)) fixedBy.set(v.plannedDate, []); fixedBy.get(v.plannedDate).push(v); }
  const last = [...byBase.keys()].sort().pop(); const out = new Map(); let backlog = [];
  for (let d = from, g = 0; last && (d <= last || backlog.length) && g < 800; d = nextOpen(d, closed), g++) {
    const own = byBase.get(d) || []; const byId = new Map(own.map((v) => [v.id, v]));
    const hold = backlog.filter((v) => !L.ok(v, d)); // venter på en af kundens dage
    const ready = backlog.filter((v) => L.ok(v, d)); const queue = [...ready, ...routeOrderBest(own, db.routes, A, start).map((id) => byId.get(id))];
    const groups = []; for (const v of queue) { const gl = groups[groups.length - 1]; if (gl && gl[0].addressId === v.addressId) gl.push(v); else groups.push([v]); }
    const must = (gs) => gs.some((v) => openBetween(base(v), d, closed) >= maxSlide || nextOf.get(v) <= nextOpen(d, closed) || !canWait(v, d)); // ingen kunde skubbes mere end maxSlide dage eller ind på sin egen næste gang
    if (groups.some(must)) groups.sort((a, b) => must(b) - must(a)); // de skal med i dag – også når dagen bliver fuld før deres plads i køen
    // dagens tur bygges op ved billigste indsættelse (som kalenderens skøn: bedste rækkefølge, ikke nødvendigvis rutens)
    let work = 0, drive = 0; const tour = []; const seen = new Set();
    const ins = (a) => { if (a.lat == null) return { c: 0, at: tour.length }; let best = Infinity, at = 0; for (let k = 0; k <= tour.length; k++) { const p = k ? tour[k - 1] : start, q = k < tour.length ? tour[k] : start; const c = leg(p, a) + leg(a, q) - leg(p, q); if (c < best) { best = c; at = k; } } return { c: best, at }; };
    const stop = (vs) => { const a = A(vs[0]); const w = vs.reduce((s, v) => s + (v.durationMin ?? 15), 0) + (seen.has(vs[0].addressId) ? 0 : stopMin); return { a, w, ...ins(a) }; };
    const put = (vs, x) => { work += x.w; drive += x.c; if (x.a.lat != null) tour.splice(x.at, 0, x.a); seen.add(vs[0].addressId); };
    const fx = fixedBy.get(d) || [];
    for (const v of fx) put([v], stop([v]));
    // dagens egen plan må være et kvarter over (ellers skubbes en hel uge for småting), men en dag, der får besøg skubbet over på sig, må ikke komme over grænsen
    const limit = ready.length ? capMin : capMin + tol;
    // den billigste indsættelse undervejs kan give en længere tur end dagens bedste rækkefølge: kan hele dagen nås i den (samme mål som dayTotals), skubbes intet
    const real = () => { const vs = [...fx, ...queue], ids = [...new Set(vs.map((v) => v.addressId))]; const pts = localOptimal(ids.map((id) => ({ id, a: addr.get(id) || {} })), (x) => x.a, start).map((id) => addr.get(id) || {}).filter((a) => a.lat != null);
      let t = vs.reduce((n, v) => n + D.visitMin(v), 0) + ids.length * stopMin, p = start; for (const a of pts) { if (p?.lat != null) t += leg(p, a); p = a; } return p?.lat != null && start?.lat != null && pts.length ? t + leg(p, start) : t; };
    let i = 0, whole = null;
    for (; i < groups.length; i++) {
      const gs = groups[i]; const x = stop(gs); const tot = work + x.w + drive + x.c;
      const forced = must(gs);
      if (tot > limit && !forced && (i > 0 || fx.length) && !(whole ??= real() <= limit)) break; // en tom dag tager altid mindst ét stop
      for (const v of gs) out.set(v, d); put(gs, x);
    }
    backlog = [...hold, ...groups.slice(i).flat()];
  }
  let n = 0;
  for (const [v, d] of out) { const k = openBetween(L.base(v), d, closed); if (k) v.lvl = k; else delete v.lvl; if (v.plannedDate !== d) { v.plannedDate = d; n++; } }
  levelSig.set(db, sigOf()); return n; // tilstanden efter udjævningen – næste visning springer beregningen over, til noget ændres
}
/**
 * Den færdige kalender pr. dag: arbejde (inkl. tillæg) + stopMin pr. adresse + skønnet kørsel (luftlinje × 1,3 ved 50 km/t ×
 * kørselsfaktor) i bedste rækkefølge fra og til start – som kalenderens eget dagsskøn uden Google-tal. Bruges af regressionsmålingen
 * og til at afvise forslag, der giver dage over maks.
 * Med dayStart (minutter efter midnat) får dage, hvor en kunde har et tidsrum, også span (afgang til hjemkomst inkl. ventetid), wait, late (den største forsinkelse), og lates (pr. kunde med tidsrum); total er stadig arbejde + kørsel.
 */
export function dayTotals(db, fromIso, toIso, { start = null, factor = 1, stopMin = 0, isOther = () => false, only = () => true, dayStart = null } = {}) {
  const win = new Map(); if (dayStart != null) for (const c of db.customers || []) { const w = D.wishTime(c); if (w) win.set(c.id, w); }
  const free = new Set(db.routes.filter(freeRoute).map((r) => r.id)); const addr = new Map(db.addresses.map((a) => [a.id, a]));
  const leg = (a, b) => { const k = km(a, b); return k == null ? 0 : (k * 1.3) / 50 * 60 * factor; };
  const by = new Map();
  for (const v of db.visits) { if (v.plannedDate < fromIso || v.plannedDate > toIso || isOther(v) || D.offPlan(v) || free.has(v.routeId) || v.status === 'aflyst' || v.status === 'forgaeves' || !only(v)) continue;
    if (!by.has(v.plannedDate)) by.set(v.plannedDate, []); by.get(v.plannedDate).push(v); }
  const out = {};
  for (const [d, vs] of by) {
    const ids = [...new Set(vs.map((v) => v.addressId))]; const ord = localOptimal(ids.map((id) => ({ id, a: addr.get(id) || {} })), (x) => x.a, start);
    const pts = ord.map((id) => addr.get(id) || {}).filter((a) => a.lat != null); let drive = 0; let prev = start;
    for (const a of pts) { if (prev?.lat != null) drive += leg(prev, a); prev = a; } if (prev?.lat != null && start?.lat != null && pts.length) drive += leg(prev, start);
    const work = vs.reduce((s, v) => s + D.visitMin(v), 0) + ids.length * stopMin; // som kalenderens dagsskøn (tillæg tæller med)
    out[d] = { work: Math.round(work), drive: Math.round(drive), total: Math.round(work + drive), n: vs.length, ags: vs.map((v) => v.agreementId) }; if (vs.length === 1) out[d].solo = vs[0].customerId;
    if (vs.some((v) => win.has(v.customerId))) { const m = new Map(vs.map((v) => [v.id, { a: addr.get(v.addressId) || {}, key: v.addressId || v.id, min: D.visitMin(v), win: win.get(v.customerId) || null }]));
      const w = windowDay(vs, db.routes, (id) => m.get(id), start, { at: dayStart, stopMin, factor }); Object.assign(out[d], { span: Math.round(w.span), wait: Math.round(w.wait), late: Math.max(0, ...w.late.values()), lates: vs.filter((v) => win.has(v.customerId)).map((v) => ({ agreementId: v.agreementId, customerId: v.customerId, late: w.late.get(v.id) }))}); }
  }
  return out;
}
/** Dagens længde mod grænsen: på dage med tidsrum fra afgang til hjemkomst inkl. ventetid, ellers arbejde + kørsel. */
const spanOf = (x) => x?.span ?? x?.total ?? 0;
/** Den hårde grænse pr. dag: aldrig over 9 t, heller ikke hvis en højere maks. er valgt (aftalt regel). */
export const hardCapMin = (maxH) => Math.min(540, Math.round((Number(maxH) || 9) * 60));
/**
 * Kontrol før Gennemfør (#107): flytningerne anvendes på en KOPI, helligdagsbåndet og udjævningen køres, og hele den færdige
 * kalender fra startdatoen måles (alle berørte datoer, også efter beregningsperioden og spillover). Det samme gøres uden
 * flytningerne (grundlinje). En dag er et brud, hvis den er over grænsen OG forslaget gør den værre end i dag (ny dag over
 * grænsen, eller mere arbejde på en dag, der allerede er over). Dage, der allerede er over uden forslaget, er en særskilt
 * diagnose (fx fulde af manuelle besøg) – de blokerer ikke, så længe forslaget ikke lægger noget til.
 * solo: en dag med ét eneste besøg, hvis arbejde og kørsel alene er over grænsen (fx en opgave på 10 t). En dag med den opgave kan aldrig blive kortere,
 * så den må flyttes, men lå opgaven ikke på dagen i forvejen, skal det siges, før der gennemføres. Undtagelsen gælder ikke ventetid: den kommer af starttidspunktet, ikke af opgaven.
 * Grænsen gælder også hele dagen fra afgang til hjemkomst, når kunder har tidsrum (window: true på bruddet, med dagens aftaler). Optimeringen kender ikke
 * tidsrummene, så en ny beregning hjælper ikke; de flytninger, der giver bruddet, skal fravælges.
 * windows: kunder, der efter forslaget nås senere i forhold til deres tidsrum end i dag. Det er et ønske og blokerer ikke, men skal siges, før der gennemføres.
 */
export function optApplyCheck(db, user, fm, { startIso, untilIso, todayIso, level, measure, capMin }) {
  const run = (moves) => { const sim = JSON.parse(JSON.stringify(db)); if (moves) applyRouteMoves(sim, user, moves, startIso, untilIso, fm.routeAnchors); replanHolidays(sim, todayIso, level);
    return dayTotals(sim, startIso, '9999-12-31', measure || level || {}); };
  const after = run(fm.moves); const base = run(null);
  const violations = [], diag = [], solo = [];
  for (const [d, x] of Object.entries(after)) {
    const plain = x.total > capMin, span = spanOf(x); if (!plain && span <= capMin) continue; const b = base[d]?.total || 0, bs = spanOf(base[d]);
    if (x.n === 1 && plain && !x.wait) (base[d]?.ags.includes(x.ags[0]) ? diag : solo).push({ d, total: span, work: x.work, customerId: x.solo });
    else if (x.n > 1 && plain && (b <= capMin || x.total > b)) violations.push({ d, total: x.total, base: b });
    else if (span > capMin && (bs <= capMin || span > bs)) violations.push({ d, total: span, base: bs, wait: x.wait, window: true, agreementIds: x.ags });
    else diag.push({ d, total: span });
  }
  // forsinkelsen sammenlignes gang for gang: med aftalens nærmeste gang i den nuværende plan (et flyttet besøg får nyt id)
  const byAg = new Map(); for (const [d, x] of Object.entries(base)) for (const l of x.lates || []) byAg.set(l.agreementId, [...(byAg.get(l.agreementId) || []), { d, late: l.late }]);
  const lateWas = (l, d) => (byAg.get(l.agreementId) || []).reduce((m, y) => (!m || Math.abs(D.diffDays(y.d, d)) < Math.abs(D.diffDays(m.d, d)) ? y : m), null)?.late ?? 0;
  const windows = Object.entries(after).map(([d, x]) => ({ d, lates: (x.lates || []).filter((l) => l.late > 0.5 && l.late > lateWas(l, d) + 0.5).map((l) => ({ customerId: l.customerId, late: Math.round(l.late) })) })).filter((x) => x.lates.length).sort((p, q) => (p.d < q.d ? -1 : 1));
  return { windows, solo: solo.sort((p, q) => (p.d < q.d ? -1 : 1)), violations: violations.sort((p, q) => (p.d < q.d ? -1 : 1)), diag: diag.sort((p, q) => (p.d < q.d ? -1 : 1)), after, base };
}

/** #114: øjebliksbillede af besøgenes datoer før et manuelt valg; changedDates giver bagefter de datoer, valget faktisk har lagt
 *  planlagte/udsatte besøg på (flyttede og nye besøg – også senere besøg ved en permanent flytning). */
export const dateSnap = (db) => new Map(db.visits.map((v) => [v.id, v.plannedDate]));
export const changedDates = (db, snap) => [...new Set(db.visits.filter((v) => (v.status === 'planlagt' || v.status === 'udsat') && snap.get(v.id) !== v.plannedDate).map((v) => v.plannedDate))].sort();
/** #114: bevidste manuelle valg må gå over grænsen – appen advarer uden at blokere. De af `dates`, hvis tid (arbejde + kørsel,
 *  samme mål som kapacitetskontrollen; på dage med tidsrum også ventetid) er over capMin: [{ d, total, over, wait? }]. measure.lenOf(dato) → { total, wait }: kalenderens egen længde, når den kendes. */
export function overCapDays(db, dates, capMin, measure = {}) {
  const out = [];
  for (const d of [...new Set(dates)].filter(Boolean).sort()) { const own = measure.lenOf?.(d), x = own ? null : dayTotals(db, d, d, measure)[d], t = Math.round(own ? own.total : spanOf(x)), wait = Math.round((own || x)?.wait || 0); if (t > capMin) out.push({ d, total: t, over: t - capMin, ...(wait ? { wait } : {}) }); }
  return out;
}

/** Dagenes besøg, som de tæller i kalenderen (uden aflyste og uden ruter, der udføres af andre). */
function liveDays(db, fromIso, toIso, { isOther = () => false } = {}) {
  const free = new Set(db.routes.filter(freeRoute).map((r) => r.id)); const by = new Map();
  for (const v of db.visits) { if (v.plannedDate < fromIso || v.plannedDate > toIso || v.status === 'aflyst' || v.status === 'forgaeves' || isOther(v) || D.offPlan(v) || free.has(v.routeId)) continue; if (!by.has(v.plannedDate)) by.set(v.plannedDate, []); by.get(v.plannedDate).push(v); }
  return by;
}
/** Må besøget samles på en anden dag? Ikke, hvis det er lagt eller flyttet i hånden, meldt udsat eller registreret. */
const looseOn = (db) => { const ags = new Set(db.agreements.map((a) => a.id)); return (v) => v.status === 'planlagt' && !v.manual && !v.flag && !D.handMoved(v) && ags.has(v.agreementId); };
/**
 * Korte dage, der kan samles på tidligere dage KUN DENNE GANG (rytmen ændres ikke). En kort dag foreslås kun, hvis hele dagen kan tømmes: hvert besøg
 * rykkes højst `back` kalenderdage frem i planen til en åben dag, der i forvejen har arbejde, og ingen modtagerdag kommer over capMin. Helst én modtagerdag.
 * Dage med besøg, der er lagt eller flyttet i hånden, meldt udsat eller registreret, røres ikke. Forslagene er uafhængige: en modtagerdag tømmes ikke selv,
 * og kapaciteten er regnet, som om alle tidligere forslag er godkendt. → [{ date, total, save, parts: [{ to, ids, before, after }] }]. Ændrer intet.
 */
export function shortDayProposals(db, { fromIso, toIso, minDay = 360, capMin = 540, back = 4, measure = {} }) {
  const closed = db.closedDays || []; const by = liveDays(db, fromIso, toIso, measure);
  // køretiden er det dyre: samme dag med de samme besøg regnes kun én gang, og kan arbejdet alene ikke være på dagen, regnes den slet ikke
  const near = { ...db, routes: db.routes, addresses: [] }, used = new Map(db.addresses.map((a) => [a.id, a])), memo = new Map(), stop = measure.stopMin || 0;
  const X = (vs, d) => { const k = d + '|' + vs.map((v) => v.id).join(); if (!memo.has(k)) memo.set(k, dayTotals({ ...near, addresses: [...new Set(vs.map((v) => v.addressId))].map((id) => used.get(id)).filter(Boolean), visits: vs.map((v) => (v.plannedDate === d ? v : { ...v, plannedDate: d })) }, d, d, measure)[d] || { total: 0 }); return memo.get(k); };
  const T = (vs, d) => X(vs, d).total; // arbejde + kørsel; grænsen måles med ventetid
  const fits = (vs, d) => Math.round(vs.reduce((s, v) => s + D.visitMin(v), 0) + new Set(vs.map((v) => v.addressId)).size * stop) <= capMin && spanOf(X(vs, d)) <= capMin ? T(vs, d) : Infinity;
  const loose = looseOn(db), L = landing(db);
  const out = [];
  for (const d of [...by.keys()].sort()) { // stigende dato: en modtagerdag er altid behandlet før og tømmes derfor ikke selv bagefter
    const vs = by.get(d); const total = T(vs, d); if (total >= minDay || !vs.every(loose)) continue;
    const to = [...by.keys()].filter((t) => t < d && D.diffDays(t, d) <= back && !D.isClosedDay(t, closed)).sort(); if (!to.length) continue;
    const was = new Map(to.map((t) => [t, T(by.get(t), t)])); let plan = null;
    for (const t of to) { if (!vs.every((v) => L.ok(v, t))) continue; const after = fits([...by.get(t), ...vs], t); if (after <= capMin && (!plan || after - was.get(t) < plan.cost)) plan = { cost: after - was.get(t), days: new Map([[t, vs]]) }; }
    if (!plan) { // del dagen: den længste adresse først, hver på den dag, hvor den koster mindst
      const grp = new Map(); for (const v of vs) grp.set(v.addressId, [...(grp.get(v.addressId) || []), v]); const days = new Map(); let ok = true, cost = 0; const w = (g) => g.reduce((s, v) => s + D.visitMin(v), 0);
      for (const g of [...grp.values()].sort((a, b) => w(b) - w(a))) { let best = null;
        for (const t of to) { if (!g.every((v) => L.ok(v, t))) continue; const now = [...by.get(t), ...(days.get(t) || [])]; const b = T(now, t), a = fits([...now, ...g], t); if (a <= capMin && (!best || a - b < best.c)) best = { t, c: a - b }; }
        if (!best) { ok = false; break; } days.set(best.t, [...(days.get(best.t) || []), ...g]); cost += best.c; }
      if (ok) plan = { cost, days };
    }
    if (!plan || plan.cost > total) continue; // samlet må det ikke tage længere tid end den korte dag selv
    const parts = [...plan.days].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([t, xs]) => { const old = by.get(t), all = [...old, ...xs.map((v) => ({ ...v, plannedDate: t }))]; by.set(t, all); return { to: t, ids: xs.map((v) => v.id), before: spanOf(X(old, t)), after: spanOf(X(all, t)) }; });
    by.delete(d); out.push({ date: d, total, save: Math.round(total - plan.cost), parts });
  }
  return out;
}
/** Gennemfør ét forslag. Kontrollerer først mod kalenderen, som den er nu; er noget ændret, sker der intet (fejl). Returnerer fortryd-data. */
export function collectShortDay(db, user, p, opts) {
  require_(user, 'visit.move'); const day = p.parts.flatMap((q) => q.ids).map((id) => db.visits.find((v) => v.id === id));
  // samme krav som i forslaget: netop disse besøg udgør hele dagen, de må flyttes, og hver modtagerdag er åben, inden for grænsen, i brug og ikke for fuld
  const by = liveDays(db, opts.fromIso, opts.toIso, opts.measure); const src = by.get(p.date) || [], all = new Set(day.map((v) => v?.id)), loose = looseOn(db), L = landing(db);
  const ok = src.length === day.length && src.every((v) => all.has(v.id) && loose(v)) && p.parts.every((q) => { const ids = new Set(q.ids);
    return by.has(q.to) && day.every((v) => !ids.has(v.id) || L.ok(v, q.to)) && q.to < p.date && D.diffDays(q.to, p.date) <= (opts.back ?? 4) && !D.isClosedDay(q.to, db.closedDays || []) && spanOf((dayTotals({ ...db, visits: db.visits.map((v) => (ids.has(v.id) ? { ...v, plannedDate: q.to } : v)) }, q.to, q.to, opts.measure)[q.to])) <= (opts.capMin ?? 540); });
  if (!ok) throw new Error('Kalenderen er ændret imens – se forslagene igen');
  const before = day.map((v) => structuredClone(v)); for (const q of p.parts) for (const id of q.ids) moveVisit(db, user, id, q.to, 'keep');
  for (const d of [p.date, ...p.parts.map((q) => q.to)]) if (db.dayPlans?.[d]) delete db.dayPlans[d];
  audit(db, user.id, 'day.collect', p.date, { to: p.parts.map((q) => q.to), n: day.length });
  return { date: p.date, before, after: before.map((v) => JSON.stringify(db.visits.find((x) => x.id === v.id))) };
}
/** Fortryd en samling: kun besøg, der ikke er ændret siden, lægges tilbage. → antal lagt tilbage */
export function undoCollect(db, user, u) {
  require_(user, 'visit.move'); let n = 0; const days = new Set([u.date]);
  u.before.forEach((v, k) => { const i = db.visits.findIndex((x) => x.id === v.id); if (i < 0 || JSON.stringify(db.visits[i]) !== u.after[k]) return; days.add(db.visits[i].plannedDate); db.visits[i] = v; n++; });
  for (const d of days) if (db.dayPlans?.[d]) delete db.dayPlans[d]; audit(db, user.id, 'day.collectUndo', u.date, { n }); return n;
}

/** Faktiske datoer i [fromIso, toIso], hvor arbejdet FØR kørsel allerede er over capMin (fx bevidste manuelle valg). Det er tilladt –
 *  appen advarer uden at blokere, og optimeringen må ikke gøre dem værre (optApplyCheck). Samme mål som kalenderens dagsskøn
 *  (dayTotals: tillæg tæller med, ét stop pr. adresse). [{ date, work, over }] */
export function overWorkDays(db, fromIso, toIso, capMin, measure = {}) {
  return Object.entries(dayTotals(db, fromIso, toIso, { ...measure, start: null })).filter(([, x]) => x.work > capMin)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([date, x]) => ({ date, work: x.work, over: x.work - capMin }));
}

/** Perioder med lukkede hverdage (til visning). */
export function holidayPeriods(db, fromIso, toIso) {
  const isWk = (d) => D.weekday(d) < 5; const days = []; for (let d = fromIso; d <= toIso; d = D.addDays(d, 1)) if (isWk(d) && D.isClosedDay(d, db.closedDays || [])) days.push(d);
  const out = []; for (const d of days) { const p = out[out.length - 1]; if (p && D.diffDays(p.days[p.days.length - 1], d) <= 7) p.days.push(d); else out.push({ days: [d] }); }
  return out.map((p) => ({ start: p.days[0], end: p.days[p.days.length - 1], days: p.days, n: p.days.length }));
}

/**
 * Skift fra prøveregnskab til det rigtige regnskab (ny aftale i e-conomic):
 * gamle fakturaer arkiveres (vises ikke, ingen betalingsstatus), kundernes e-conomic-numre glemmes (oprettes igen i det nye regnskab),
 * opsætningen skal vælges igen, og automatisk fakturering starter først, når den slås til igen – fra det tidspunkt (skæringsdato).
 */
const sameAg = (x, ag) => !!ag && x === ag;
/** Fakturaer og kundekoblinger, der IKKE hører til det regnskab, appen er bekræftet til (fx fra et prøveregnskab, øve-udgaven eller en enhed, der var bagud), eller en
 *  opsætning, der aldrig er bekræftet. Så længe der er noget, må der ikke faktureres. Afgøres på mærket, ikke på tid eller skæringsdato. null = alt hører til. */
export function economicLeftovers(db) {
  const cfg = db.settings.economic || {}; const ag = cfg.confirmedAgreement;
  const links = db.invoiceLinks.filter((l) => !l.archived && !sameAg(l.agreement, ag)).length, customers = db.customers.filter((c) => (c.economicNumber || c.economicSynced) && !sameAg(c.economicAgreement, ag)).length;
  return links || customers || (!ag && (cfg.autoFrom || cfg.enabled)) ? { links, customers } : null;
}
/** Helt ny opsætning uden gamle data: appen bekræftes til regnskabet uden videre. */
export function confirmAgreement(db, agreementNumber) {
  const cfg = (db.settings.economic ||= {}); if (cfg.confirmedAgreement || economicLeftovers(db)) return false;
  cfg.confirmedAgreement = cfg.agreementNumber = String(agreementNumber); if (!cfg.invoiceFrom) cfg.setInvoiceFrom = true; return true;
}
/** Bekræft appen til regnskabet. Alt, der hører til et andet, arkiveres/glemmes; det, der allerede hører til dette, røres ikke – heller ikke opsætningen, hvis regnskabet er det samme. */
export function switchEconomicAgreement(db, user, agreementNumber) {
  require_(user, 'invoice.book'); const ag = String(agreementNumber);
  const cfg = (db.settings.economic ||= {}); const old = cfg.confirmedAgreement || cfg.agreementNumber || 'prøveregnskab';
  let links = 0, custs = 0;
  for (const l of db.invoiceLinks) if (!l.archived && !sameAg(l.agreement, ag)) { l.archived = true; l.archivedFrom = l.agreement || old; links++; }
  for (const c of db.customers) if ((c.economicNumber || c.economicSynced) && !sameAg(c.economicAgreement, ag)) { for (const k of ['economicNumber', 'economicSynced', 'economicDirty', 'economicAgreement']) delete c[k]; custs++; }
  if (cfg.confirmedAgreement !== ag) {
    for (const k of ['layout', 'paymentTerms', 'vatZone', 'vatZoneFree', 'customerGroup', 'product', 'journal', 'cashAccount', 'autoFrom', 'invoiceFrom', 'termByDays']) cfg[k] = null;
    Object.assign(cfg, { enabled: false, autoBook: false, agreementNumber: ag, confirmedAgreement: ag, setInvoiceFrom: true });
  }
  audit(db, user.id, 'economic.switchAgreement', String(agreementNumber), { from: old, links, customers: custs });
  return { links, customers: custs };
}
/** Søgning under Kunder: navn, kundenr., telefon, adresse eller (fra 3 tegn) opgaven i en aktiv aftale. → Map kunde-id → { own, tasks }.
 *  own = kunden er fundet på sine egne oplysninger; kun tasks = fundet på opgaven alene, så listen kan vise dem sidst ("vind" rammer både navne og al vinduesvask). */
export function searchCustomers(db, text) {
  const q = String(text || '').toLowerCase(), task = q.trim(), tel = q.replace(/\s/g, ''), out = new Map();
  const street = new Set(), tasks = new Map();
  if (q) for (const a of db.addresses) if (String(a.street || '').toLowerCase().includes(q)) street.add(a.customerId);
  if (task.length > 2) {
    const hits = db.agreements.filter((a) => a.active && String(a.service || '').toLowerCase().includes(task));
    const open = hits.some((a) => a.oneOff) ? new Set(db.visits.filter((v) => v.status === 'planlagt' || v.status === 'udsat').map((v) => v.agreementId)) : null;
    for (const a of hits) if (!a.oneOff || open.has(a.id)) { const l = tasks.get(a.customerId); l ? l.push(a) : tasks.set(a.customerId, [a]); } // en udført enkeltopgave står kun under Besøg
  }
  for (const c of db.customers) { if (c.deleted) continue;
    const own = !q || c.name.toLowerCase().includes(q) || String(c.customerNo || c.skvizbizId || '').includes(q) || (c.phone || '').replace(/\s/g, '').includes(tel) || street.has(c.id);
    if (own || tasks.has(c.id)) out.set(c.id, { own, tasks: tasks.get(c.id) || [] }); }
  return out;
}
/** Kunder, "Vælg alle viste" må tage med: aldrig dem, der kun er fundet på opgaven, for massehandlinger (rute, pris) gælder alle kundens aftaler. */
export const bulkIds = (found) => [...found].filter(([, x]) => x.own).map(([id]) => id);
/** Aktive faste aftaler med tagrender, som optimeringen regner med som eget arbejde, fordi de ligger på en rute, der ikke er sat til "udføres af en anden". Den længste først.
 *  Tom, når ingen rute er tagrenderute: så udfører firmaet dem selv, og der er intet at advare om. */
export function guttersOutside(db, ignoreRouteIds = []) {
  const ign = new Set(ignoreRouteIds); if (!ign.size && !db.routes.some((r) => /tagrende/i.test(r.name || ''))) return [];
  const gone = new Set(db.customers.filter((c) => c.deleted).map((c) => c.id));
  return db.agreements.filter((a) => a.active && !a.oneOff && /tagrende/i.test(a.service || '') && !gone.has(a.customerId) && !ign.has(a.routeId)).sort((a, b) => (b.durationMin ?? 15) - (a.durationMin ?? 15));
}
