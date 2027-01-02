// Synkronisering mellem appens lokale data (db) og den fælles database (records-tabellen).
// Appen virker lokalt (også offline); ændringer skubbes op, og andres ændringer hentes ned.
// Konflikt: hver skrivning er betinget af den version (updated_at), enheden sidst så (compare-and-swap). Er posten ændret på
// serveren imens, flettes den efter faste regler (fx: en faktisk udførelse overskrives aldrig af planlægning eller udsættelse),
// og konflikten logges med begge versioner (state.conflicts på enheden; appen skriver dem også i auditloggen på serveren).
import { undoes, payStamps, payTrace, payStub, stampPayRuns, rebuildPayRuns, editedAt } from './domain.js';
import { eraseDeleted, eraseConflicts, watchDeleted, isErasedText, mergeLoose, sharper, ERASED_NAME } from './erase.js';

// Samlinger der er lister med id
const LISTS = { customers: 'customer', addresses: 'address', agreements: 'agreement', routes: 'route', employees: 'employee', visits: 'visit',
  invoiceLinks: 'invoice', smsMessages: 'sms', audit: 'audit', customerNotes: 'note', payRuns: 'payrun' };
const LIST_KINDS = new Set(Object.values(LISTS));
// Samlinger der er objekter (nøgle → værdi)
const MAPS = { dayPlans: 'dayplan', vdraft: 'vdraft' };
// Det medarbejdere må skrive (skal matche employee_may_write i schema.sql)
export const EMPLOYEE_KINDS = new Set(['visit', 'vdraft', 'sms', 'audit', 'note']);
/** Besøgsfelter kun admin ændrer (planlægning/identitet – grundlaget for adgang) og registreringsfelter (kun på åbent besøg, i eget navn). */
export const VISIT_LOCKED = ['routeId', 'customerId', 'addressId', 'agreementId', 'plannedDate', 'rhythmDate', 'manual', 'durationMin'];
export const VISIT_REG = ['status', 'completion', 'split', 'price', 'service', 'extras'];
const IMPORT_KIND = 'import';

/**
 * Hvem (ud over admin) må se en post? emps = liste af medarbejder-id'er; null = alle i firmaet; [] = kun admin.
 * Medarbejdere ser kun kunder/adresser/aftaler/besøg på deres egne ruter (håndhæves i databasen, se schema.sql).
 */
export function scoper(db, todayIso = new Date().toISOString().slice(0, 10)) {
  const empIds = new Set((db.employees || []).map((e) => String(e.id)));
  const routeEmp = new Map((db.routes || []).map((r) => [r.id, r.employeeId || null]));
  const visitEmps = (v) => { const s = new Set(); const e = routeEmp.get(v.routeId); if (e) s.add(e); for (const x of v.split || []) if (x.employeeId) s.add(x.employeeId); if (empIds.has(v.completion?.by)) s.add(v.completion.by); return s; };
  const byCust = new Map(); const add = (cid, set) => { if (!cid) return; let c = byCust.get(cid); if (!c) byCust.set(cid, (c = new Set())); for (const e of set) c.add(e); };
  for (const a of db.agreements || []) if (a.active !== false && routeEmp.get(a.routeId)) add(a.customerId, [routeEmp.get(a.routeId)]);
  const recent = (() => { const d = new Date(todayIso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 60); return d.toISOString().slice(0, 10); })();
  const visits = new Map();
  for (const v of db.visits || []) { const s = visitEmps(v); visits.set(v.id, s); if (v.status === 'planlagt' || v.status === 'udsat' || v.plannedDate >= recent) add(v.customerId, s); }
  const arr = (s) => (s ? [...s].sort() : []);
  const cust = (cid) => arr(byCust.get(cid));
  const addrCust = new Map((db.addresses || []).map((a) => [a.id, a.customerId]));
  return (kind, data, id) => {
    switch (kind) {
      case 'customer': return cust(data.id);
      case 'address': return cust(data.customerId);
      case 'agreement': return arr(new Set(routeEmp.get(data.routeId) ? [routeEmp.get(data.routeId)] : []));
      case 'visit': return arr(visits.get(data.id) || visitEmps(data));
      case 'vdraft': return arr(visits.get(id));
      case 'invoice': case 'sms': case 'note': return cust(data.customerId || addrCust.get(data.addressId));
      case 'employee': return [String(data.id)];
      case 'route': case 'dayplan': case 'settings': return null;
      case 'audit': return data.byEmp ? [String(data.byEmp)] : []; // medarbejder ser egne logposter
      default: return []; // import m.m.: kun admin
    }
  };
}

/** db → liste af { kind, id, data, emps } */
export function toRecords(db, todayIso) {
  const out = []; const sc = scoper(db, todayIso);
  const push = (kind, id, data) => out.push({ kind, id, data, emps: sc(kind, data, id) });
  for (const [col, kind] of Object.entries(LISTS)) for (const x of db[col] || []) if (x?.id != null && !(kind === 'payrun' && x.lost && !x.void)) push(kind, String(x.id), x);
  for (const [col, kind] of Object.entries(MAPS)) for (const [k, v] of Object.entries(db[col] || {})) if (v != null) push(kind, k, v);
  for (const b of db.imports || []) push(IMPORT_KIND, String(b.batchId), b);
  push('settings', 'main', { settings: db.settings || {}, templates: db.templates || {}, closedDays: db.closedDays || [], closedInfo: db.closedInfo || {} });
  return out;
}

/** Læg modtagne poster ind i db (overskriver lokalt; deleted fjerner). En række, hvis data-id ikke er rækkens id, anvendes ikke
 * (den ville dublere/forveksle poster) – den lægges i `bad`, hvis givet. */
export function applyRecords(db, rows, bad = null) {
  const byCol = Object.fromEntries(Object.entries(LISTS).map(([c, k]) => [k, c]));
  const mapCol = Object.fromEntries(Object.entries(MAPS).map(([c, k]) => [k, c]));
  for (const r of rows) {
    if (r.kind === 'settings') { if (r.deleted || !r.data) continue; const d = r.data;
      // lokale hemmeligheder/indstillinger der ikke skal overskrives af andre enheder bevares
      db.settings = { ...(db.settings || {}), ...(d.settings || {}) }; db.templates = d.templates || db.templates || {}; db.closedDays = d.closedDays || []; db.closedInfo = d.closedInfo || {}; continue; }
    if (r.kind === IMPORT_KIND) { db.imports ||= []; const i = db.imports.findIndex((x) => String(x.batchId) === r.id); if (r.deleted) { if (i >= 0) db.imports.splice(i, 1); } else if (i >= 0) db.imports[i] = r.data; else db.imports.push(r.data); continue; }
    if (mapCol[r.kind]) { const c = mapCol[r.kind]; db[c] ||= {}; if (r.deleted) delete db[c][r.id]; else db[c][r.id] = r.data; continue; }
    const col = byCol[r.kind]; if (!col) continue;
    if (!r.deleted && String(r.data?.id) !== r.id) { bad?.push(r); continue; } // inkonsistent identitet → isoleres
    db[col] ||= []; const i = db[col].findIndex((x) => String(x.id) === r.id);
    if (r.deleted) { if (i >= 0) db[col].splice(i, 1); }
    else if (i >= 0) db[col][i] = r.data; else db[col].push(r.data);
  }
  return db;
}

/** JSON med sorterede nøgler – databasen (jsonb) gemmer ikke nøglernes rækkefølge, så hashen må ikke afhænge af den. */
export function canon(v) {
  if (Array.isArray(v)) return '[' + v.map((x) => (x === undefined || typeof x === 'function' ? 'null' : canon(x))).join(',') + ']';
  if (v && typeof v === 'object') { if (typeof v.toJSON === 'function') return canon(v.toJSON());
    return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined && typeof v[k] !== 'function').map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}'; }
  return JSON.stringify(v) ?? 'null';
}
/** Hurtig, stabil hash af en værdi (FNV-1a over kanonisk JSON). */
export function hash(v) {
  const s = canon(v); let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36) + ':' + s.length;
}
const key = (r) => r.kind + '/' + r.id;

const rhash = (data, emps) => hash(data) + '|' + (emps == null ? '*' : emps.join(','));

/* ---------------- Konflikter: fletteregler ----------------
 * local = { kind, id, data, deleted } (enhedens ændring), server = rækken som den står nu.
 * Besøg rangordnes: udført/delvis (faktisk udførelse, grundlag for faktura og provision) > forgæves > aflyst > udsat > planlagt >
 * slettet. Den højeste vinder uanset rækkefølge – fx vinder en udførelse over en udsættelse eller aflysning, og en registrering
 * over planlægning og sletning. Samme rang (to forskellige registreringer): serverens (den første) beholdes, den anden logges.
 * Historik flettes altid. Alle typer: en sletning slår ikke en ændring fra en anden enhed (posten beholdes).
 * Den tabende version gemmes fuldt i konfliktloggen (og af appen i auditloggen på serveren).
 */
const RANK = { planlagt: 0, udsat: 1, aflyst: 2, forgaeves: 3, delvis: 4, udfoert: 4 };
const rank = (v) => (v ? RANK[v.status] ?? 0 : -1);
const visitRank = (d) => RANK[d?.status] ?? 0;
const isFinal = (v) => !!v && v.status !== 'planlagt';
const mergeHistory = (a = [], b = []) => { const seen = new Set(); const out = []; for (const h of [...a, ...b]) { const k = canon(h); if (!seen.has(k)) { seen.add(k); out.push(h); } }
  return out.sort((x, y) => (String(x.at) < String(y.at) ? -1 : String(x.at) > String(y.at) ? 1 : 0)); };
const autoAt = (d) => Date.parse(d?.settings?.economic?.autoDeviceAt) || 0;
/**
 * Fakturalinks: en senere fase i e-conomic må ikke rulles tilbage af en ændring på en anden enhed (ellers kan samme besøg faktureres igen).
 * krediteret (kun fra bogført) > bogført > annulleret (kladden er bevist slettet) > kladde > erstattet > afventer > fejl > kobling.
 * erstattet slår afventer/fejl, fordi serveren har spærret referencen for altid (#118 valg B): den kan ikke længere blive til en kladde.
 */
const INV_RANK = { kobling: 0, fejl: 1, afventer: 2, erstattet: 3, kladde: 4, annulleret: 5, bogført: 6, krediteret: 7 };
function mergeInvoice(L, Sv) {
  const rl = INV_RANK[L.status] ?? 0, rs = INV_RANK[Sv.status] ?? 0; const [win, other] = rs > rl ? [Sv, L] : [L, Sv]; const d = { ...win };
  if (L.archived || Sv.archived) { d.archived = true; d.archivedFrom = win.archivedFrom ?? other.archivedFrom; } // et gammelt regnskabs faktura må ikke vågne op i det nye
  for (const k of ['paymentRegistered', 'sentBy', 'invoiceNumber', 'draftNumber', 'gross']) if (d[k] == null && other[k] != null) d[k] = other[k];
  if (win.status === other.status && other.released) d.released = true; // besøgene er frigivet på den anden enhed
  const rem = mergeHistory(Sv.reminders, L.reminders); if (rem.length) d.reminders = rem;
  // to forskellige bogførte numre for samme link = mulig dobbeltfaktura: begge bevares og vises
  const alt = [...new Set([...(L.altInvoiceNumbers || []), ...(Sv.altInvoiceNumbers || []), L.invoiceNumber, Sv.invoiceNumber])].filter((n) => n != null && n !== d.invoiceNumber).sort((a, b) => a - b);
  if (alt.length) d.altInvoiceNumbers = alt;
  const note = (rl === rs ? `begge "${L.status}" – enhedens ændring vinder` : `faktura: "${win.status}" vinder over "${other.status}"`) + (alt.length ? ` – FLERE FAKTURANUMRE: ${[d.invoiceNumber, ...alt].join(', ')}` : '');
  return canon(d) === canon(Sv) ? { take: 'server', note } : { take: canon(d) === canon(L) ? 'local' : 'merge', data: d, deleted: false, note };
}
/** Er samme registrering rettet på faktureringslisten på den ene enhed, mens den anden ændrede noget andet på besøget, gælder den nyeste rettelse (pris, tekst og ekstraarbejde). */
const EDIT = ['price', 'extras', 'invoiceText'];
function keepEdit(m, local, server) {
  const L = local.deleted ? null : local.data, Sv = !server || server.deleted ? null : server.data; if (local.kind !== 'visit' || !L?.completion || !Sv?.completion) return m;
  if (L.status !== Sv.status || L.completion.at !== Sv.completion.at || L.completion.opId !== Sv.completion.opId) return m;
  const win = m.take === 'server' ? Sv : m.data, src = editedAt(L) > editedAt(Sv) ? L : editedAt(Sv) > editedAt(L) ? Sv : null; if (!src || EDIT.every((k) => canon(src[k] ?? null) === canon(win[k] ?? null))) return m;
  const data = { ...win, history: mergeHistory(Sv.history, L.history) }; for (const k of EDIT) if (src[k] === undefined) delete data[k]; else data[k] = src[k];
  return { take: 'merge', data, deleted: false, note: m.note + ' (den nyeste rettelse beholdt)' };
}
/**
 * Lønkørsler findes kun som stempler på besøgene, ældste først, og hvert stempel bygger på det forrige. Uanset hvilken version der vinder, beholdes den længste kæde, når den
 * ene side blot er kommet længere end den anden. Passer beløbet ikke længere, giver det en modpost. Har to enheder afregnet hver for sig (en forgrening), må den ene kørsel
 * ikke blive grundlag for den anden – det ville ændre beløbet i en kørsel, der allerede er eksporteret. Så gælder vinderens kæde, og den anden version står i konfliktloggen.
 */
function keepPay(m, local, server) {
  const L = local.deleted ? null : local.data, Sv = !server || server.deleted ? null : server.data; if (local.kind !== 'visit' || !L || !Sv) return m;
  const win = m.take === 'server' ? Sv : m.data, a = payStamps(win);
  const [x, y] = [payStamps(L), payStamps(Sv)].sort((p, q) => q.length - p.length); // længste først
  if (y.some((p, i) => p.run !== x[i].run)) return { ...m, note: m.note + ' – LØN AFREGNET PÅ TO ENHEDER SAMTIDIG: kun den ene kørsel står på besøget' };
  if (a.length === x.length) return m; const { payrollHist, ...rest } = win;
  return { take: 'merge', data: { ...rest, payroll: x.at(-1), ...(x.length > 1 ? { payrollHist: x.slice(0, -1) } : {}) }, deleted: false, note: m.note + ' (lønafregning beholdt)' };
}
export const resolveConflict = (local, server) => keepPay(keepEdit(resolve(local, server), local, server), local, server);
function resolve(local, server) {
  const L = local.deleted ? null : local.data; const Sv = !server || server.deleted ? null : server.data;
  if (!Sv && !L) return { take: 'server', note: 'slettet begge steder' };
  // en lønkørsel er eksporteret og ændres aldrig: serverens gælder (kun "ryd kundedata" tømmer den)
  // er en mistet kørsel opgivet (void + lost), vinder en rigtig kopi alligevel, hvis den dukker op
  if (local.kind === 'payrun') return Sv && !(Sv.lost && !L?.lost) && (!L?.void || L.lost) ? { take: 'server', note: 'lønkørslen findes allerede' } : { take: 'local', data: L, deleted: false, note: 'lønkørslen er beholdt' };
  if (local.kind === 'visit') {
    if (undoes(L, Sv)) return { take: 'local', data: { ...L, history: mergeHistory(Sv.history, L.history) }, deleted: false, note: `registreringen "${Sv.status}" er fortrudt af admin` };
    if (undoes(Sv, L)) return { take: 'server', note: `registreringen "${L.status}" er fortrudt af admin` };
    const rl = rank(L), rs = rank(Sv);
    const withHist = (win, other) => ({ ...win, history: mergeHistory(other?.history, win.history) });
    if (rl === rs && rl >= 2) return canon(Sv.completion) === canon(L.completion) && Sv.status === L.status
      ? { take: 'local', data: withHist(L, Sv), deleted: false, note: 'samme registrering' }
      : { take: 'server', note: 'to forskellige registreringer – den første er beholdt, den anden er gemt i loggen' };
    if (rs > rl) { const d = withHist(Sv, L); const note = !L ? 'besøget er registreret – ikke slettet' : `"${Sv.status}" vinder over "${L.status}"`;
      return canon(d.history) === canon(Sv.history || []) ? { take: 'server', note } : { take: 'merge', data: d, deleted: false, note: note + ' (historik flettet)' }; }
    if (rl > rs) return { take: 'local', data: withHist(L, Sv), deleted: false, note: !Sv ? 'registreret besøg genskabt (var slettet/omplanlagt)' : `"${L.status}" vinder over "${Sv.status}"` };
    return { take: 'local', data: withHist(L, Sv), deleted: false, note: `begge "${L.status}" – enhedens ændring vinder` };
  }
  // GDPR: en slettet kunde får aldrig sine persondata igen, uanset hvad en anden enhed har ændret
  if (local.kind === 'customer' && Sv?.deleted) return { take: 'server', note: 'kunden er slettet' };
  if (!L) return { take: 'server', note: 'ændret på en anden enhed – ikke slettet' };
  if (local.kind === 'invoice' && Sv) return mergeInvoice(L, Sv);
  // indstillingerne er én post: et nyere skift af automatik-enhed må ikke rulles tilbage af en anden ændring på den gamle enhed (#117 R4)
  if (local.kind === 'settings' && Sv) { const settings = { ...L.settings }; const kept = [];
    if (autoAt(Sv) > autoAt(L)) { const { autoDevice, autoDeviceName, autoDeviceAt } = Sv.settings.economic; settings.economic = { ...settings.economic, autoDevice, autoDeviceName, autoDeviceAt }; kept.push('det nyeste valg af automatik-enhed'); }
    const loose = mergeLoose(L.settings, Sv.settings); // løse noter og flueben kan nævne en slettet kunde: det, der er fjernet på en enhed, kommer ikke igen fra en anden
    if (Object.keys(loose).some((k) => canon(loose[k]) !== canon(settings[k] ?? null))) { Object.assign(settings, loose); kept.push('tilføjede og fjernede løse noter og flueben fra begge'); }
    if (kept.length) return { take: 'merge', data: { ...L, settings }, deleted: false, note: `ændret begge steder – enhedens ændring vinder, men ${kept.join(' og ')} er beholdt` }; }
  // koblet på én enhed og fundet usikker på en anden: usikker vinder; er nummeret entydigt, kobles den på igen ved næste import
  if (local.kind === 'note' && Sv && L.unsure && Sv.customerId) return { take: 'local', data: L, deleted: false, note: 'noten er markeret usikker og kobles ikke på' };
  if (local.kind === 'note' && Sv?.unsure && L.customerId) return { take: 'server', note: 'noten er markeret usikker og kobles ikke på' };
  if (local.kind === 'note' && Sv && !L.customerId && !Sv.customerId) { const d = sharper(L, Sv); if (d !== L) return { take: 'merge', data: d, deleted: false, note: 'ændret begge steder – enhedens ændring vinder, men markeringen som usikker er beholdt' }; }
  // det, der er fjernet om en slettet kunde i en import, kommer ikke igen fra den anden side
  if (local.kind === 'import' && Sv) { const d = { ...L };
    if (L.issues?.length && L.issues.length === Sv.issues?.length) d.issues = L.issues.map((x, k) => (isErasedText(Sv.issues[k].msg) && !isErasedText(x.msg) ? { ...x, line: Sv.issues[k].line, msg: Sv.issues[k].msg } : x));
    if (L.old && Sv.old) d.old = Object.fromEntries(Object.entries(L.old).map(([k, x]) => [k, Sv.old[k]?.[1] === ERASED_NAME ? Sv.old[k] : x]));
    if (canon(d) !== canon(L)) return { take: 'merge', data: d, deleted: false, note: 'ændret begge steder – enhedens ændring vinder, men slettede persondata er ikke hentet tilbage' }; }
  return { take: 'local', data: L, deleted: false, note: Sv ? 'ændret begge steder – enhedens ændring vinder' : 'slettet på en anden enhed – genskabt' };
}
const dayNo = (iso) => Math.round(Date.parse(iso + 'T00:00:00Z') / 864e5);
/**
 * Et registreret besøg fra en ældre rytme kommer tilbage (enheden havde det ikke længere, fx efter en optimering), og den nye rytme
 * har en planlagt gang for samme aftale højst et halvt interval væk:
 *  - udført/delvis/forgæves/aflyst: gangen er brugt → den nye planlagte gang er en dublet og fjernes;
 *  - udsat: gangen er stadig åben → den nye planlagte gang BEHOLDES og overtager udsættelsen (historik med den gamle gangs id og dato);
 *    den gamle, udsatte gang fjernes, så kunden ikke står dobbelt;
 *  - to lige nære kandidater: intet ændres, konflikt logges (admin afgør).
 * Returnerer null eller { removed?: id, twin?: id, note }.
 */
export function dropReplacedOccurrence(db, v) {
  if (!isFinal(v) || v.payOnly || v.manual || !v.agreementId || !v.rhythmDate) return null;
  const a = (db.agreements || []).find((x) => x.id === v.agreementId); if (!a?.intervalWeeks) return null;
  const adr = (db.addresses || []).find((x) => x.id === v.addressId);
  if (a.customerId !== v.customerId || (v.addressId && adr?.customerId !== v.customerId)) // aftale/adresse hører ikke til besøgets kunde
    return { note: `"${v.status}" besøg ${v.id}: aftale/adresse hører ikke til besøgets kunde – ingen anden gang ændret` };
  const pre = a.idPrefix || a.id; if (String(v.id).startsWith(pre + '#')) return null; // samme rytme som nu → ingen afløser
  const half = Math.max(1, Math.round((a.intervalWeeks * 7) / 2)); const dist = (w) => Math.abs(dayNo(w.rhythmDate) - dayNo(v.rhythmDate));
  const cands = (db.visits || []).filter((w) => w.id !== v.id && w.agreementId === v.agreementId && w.customerId === v.customerId && w.status === 'planlagt' && !w.manual && String(w.id).startsWith(pre + '#')
    && !(w.history || []).some((h) => h.action === 'flyttet') && w.rhythmDate && dist(w) <= half).sort((x, y) => dist(x) - dist(y));
  if (!cands.length) return null;
  if (cands.length > 1 && dist(cands[1]) === dist(cands[0]))
    return { note: `"${v.status}" besøg ${v.id} (${v.plannedDate}) fra en ældre rytme – to lige nære planlagte gange (${cands[0].id}, ${cands[1].id}); intet ændret, afgør i kalenderen` };
  const twin = cands[0];
  if (v.status === 'udsat') {
    const moved = (v.history || []).filter((h) => h.action === 'udsat').map((h) => ({ ...h, from: v.id, fromDate: v.plannedDate, note: `${h.note ? h.note + ' – ' : ''}overført fra udsat gang ${v.plannedDate}` }));
    db.visits = db.visits.map((w) => (w === twin ? { ...w, history: mergeHistory(w.history, moved.length ? moved : [{ at: new Date().toISOString(), action: 'udsat', from: v.id, fromDate: v.plannedDate, note: `overført fra udsat gang ${v.plannedDate}` }]) } : w))
      .flatMap((w) => (w.id !== v.id ? [w] : payTrace(w) ? [payStub(w, { at: new Date().toISOString() })] : []));
    return { removed: v.id, twin: twin.id, note: `udsat gang ${v.id} (${v.plannedDate}) fra en ældre rytme er overført til den planlagte gang ${twin.id} (${twin.plannedDate}), som er beholdt` };
  }
  db.visits = db.visits.flatMap((w) => (w !== twin ? [w] : payTrace(w) ? [payStub(w, { at: new Date().toISOString() })] : []));
  return { removed: twin.id, note: `planlagt gang ${twin.id} (${twin.plannedDate}) fjernet – afløst af "${v.status}" besøg ${v.id}` };
}
const STATE_V = 3; // v2: adgangsliste (emps); v3: hash uafhængig af nøglerækkefølge
const MAX_CONFLICTS = 100;

/**
 * SyncEngine
 *   backend: { pull(orgId, sinceIso) → rows[{kind,id,data,deleted,emps,updated_at}],
 *              pushCas(orgId, rows[{kind,id,data,deleted,emps,ver}]) → [{ ok, updated_at } | { ok:false, server: row|null }] }
 *            ver = den updated_at, enheden sidst så (null = ny post → indsæt, aldrig overskriv). Uden pushCas: push (sidste vinder).
 *   state:   { v, orgId, lastPull, hashes: { 'kind/id': hash }, ver: { 'kind/id': updated_at }, conflicts: [...] } – gemmes af kalderen
 *   role:    'admin' | 'medarbejder' (medarbejder skubber kun tilladte typer)
 * Første synk på en enhed (eller efter formatskift) henter FØR den skubber, så en ny/tom enhed ikke overskriver firmaets data.
 * Medarbejdere laver en fuld afstemning første gang pr. opstart: poster de ikke længere har adgang til, fjernes lokalt.
 */
export class SyncEngine {
  constructor({ backend, state, role, onConflict = null, now = Date.now }) {
    this.now = now; this.b = backend; this.s = state; this.role = role; this.onConflict = onConflict; // (db, konflikt) → fx auditlog i db (holdbar sammen med db)
    if (this.s.v !== STATE_V) { this.s.v = STATE_V; this.s.lastPull = null; this.s.hashes = {}; }
    this.s.hashes ||= {}; this.reconciled = false;
    // versioner til betinget skrivning; mangler de (ældre version), hentes alt først, så de kendes, før der skrives
    if (!this.s.ver) { this.s.ver = {}; if (this.s.lastPull) { this.s.lastPull = null; this.pullFirst = true; } }
    this.s.conflicts ||= []; this.newConflicts = [];
    this.s.sent ||= {}; // skrivninger uden kvittering (forbindelsen røg): { hash, tidspunkt, kendt version } – ryddes ved svar
  }
  logConflict(c, db) { if (db && this.onConflict) this.onConflict(db, c); this.newConflicts.push(c); this.s.conflicts.push(c); if (this.s.conflicts.length > MAX_CONFLICTS) this.s.conflicts.splice(0, this.s.conflicts.length - MAX_CONFLICTS); }
  /** Hvad er ændret lokalt siden sidste synk? */
  pending(db) {
    const now = toRecords(db); const seen = new Set(); const changed = [];
    const admin = this.role === 'admin';
    for (const r of now) {
      const k = key(r); seen.add(k); const old = this.s.hashes[k]; let h = rhash(r.data, r.emps);
      if (old === h) continue;
      if (!admin) {
        // medarbejder: kun egne dataændringer skubbes; adgangslisten styres af admin (lokalt kendes ikke alt)
        if (old && old.split('|')[0] === h.split('|')[0]) continue;
        // eksisterende post: skriv med den adgangsliste, serveren sidst viste (kun admin ændrer adgang – håndhæves også i databasen)
        if (old) { const prev = old.split('|')[1]; r.emps = prev === '*' ? null : prev ? prev.split(',') : []; h = rhash(r.data, r.emps); }
      }
      changed.push({ ...r, _h: h });
    }
    for (const k of Object.keys(this.s.hashes)) if (!seen.has(k) && !k.startsWith('payrun/')) { const [kind, ...rest] = k.split('/'); const e = this.s.hashes[k].split('|')[1]; changed.push({ kind, id: rest.join('/'), data: null, deleted: true, emps: e == null || e === '*' ? null : e ? e.split(',') : [], _h: null }); }
    // medarbejder planlægger aldrig: nye planlagte besøg (fx fra planAhead på enheden) og sletninger af besøg skubbes ikke
    // (databasen håndhæver det samme, se records_guard i schema.sql)
    return admin ? changed : changed.filter((r) => EMPLOYEE_KINDS.has(r.kind)
      && !(r.kind === 'visit' && (r.deleted || (!this.s.hashes[key(r)] && (r.data?.status || 'planlagt') === 'planlagt'))));
  }
  async push(db) {
    if (this.b.pushCas) return this.pushCas(db);
    const out = this.pending(db); let pushed = 0;
    for (let i = 0; i < out.length; i += 400) {
      const batch = out.slice(i, i + 400);
      await this.b.push(this.s.orgId, batch.map(({ kind, id, data, deleted, emps }) => ({ kind, id, data, deleted: !!deleted, emps: emps ?? null })));
      for (const r of batch) { const k = key(r); if (r.deleted) delete this.s.hashes[k]; else this.s.hashes[k] = r._h; }
      pushed += batch.length;
    }
    return pushed;
  }
  /** Betinget skrivning pr. post; konflikter flettes (resolveConflict), skrives igen mod serverens nye version, og logges. */
  async pushCas(db) {
    let queue = this.pending(db).map((r) => ({ ...r, ver: this.s.ver[key(r)] ?? null })); let pushed = 0;
    for (let round = 0; queue.length; round++) {
      if (round >= 4) throw new Error(`Synk: ${queue.length} post(er) blev ved med at være i konflikt – prøv igen`);
      const retry = [];
      for (let i = 0; i < queue.length; i += 400) {
        const batch = queue.slice(i, i + 400);
        const lost = new Map(batch.map((r) => [key(r), this.s.sent[key(r)]])); // kun TIDLIGERE forsøg uden svar
        const at = this.now(); for (const r of batch) { const k = key(r), h = r.deleted ? null : hash(r.data); if (this.s.sent[k]?.h !== h) this.s.sent[k] = { h, at, ver: r.ver }; }
        const res = await this.b.pushCas(this.s.orgId, batch.map(({ kind, id, data, deleted, emps, ver }) => ({ kind, id, data, deleted: !!deleted, emps: emps ?? null, ver })));
        // Under ventetiden kan posten være ændret lokalt (fx færdigmeldt). En kvittering gælder kun det sendte øjebliksbillede (nyere
        // lokale ændringer forbliver usynkede); alt andet – fletning, server-vinder, sletning – afgøres mod den AKTUELLE lokale post.
        let nowMap = null; const current = (k) => { if (!nowMap) nowMap = new Map(this.pending(db).map((p) => [key(p), p])); return nowMap.get(k) || null; };
        batch.forEach((s0, j) => {
          const x = res[j]; const k = key(s0); delete this.s.sent[k];
          if (x.ok) { if (s0.deleted) delete this.s.hashes[k]; else this.s.hashes[k] = s0._h; this.s.ver[k] = x.updated_at; pushed++; return; }
          const cur = current(k); // null: ingen usynkede lokale ændringer (længere)
          if (!cur) {
            if (x.server) { const sv = x.server; applyRecords(db, [sv]); this.s.ver[k] = sv.updated_at; if (sv.deleted) delete this.s.hashes[k]; else this.s.hashes[k] = rhash(sv.data, sv.emps ?? null); }
            else if (this.role !== 'admin') { applyRecords(db, [{ kind: s0.kind, id: s0.id, deleted: true }]); delete this.s.hashes[k]; delete this.s.ver[k]; }
            return;
          }
          const r = { ...cur, ver: s0.ver };
          if (x.denied) { // databasen afviste skrivningen (fx genskabelse på en rute, der ikke længere er medarbejderens): intet tabes uset
            const sv = x.server;
            this.logConflict({ at: new Date().toISOString(), kind: r.kind, id: r.id, take: 'server', note: 'afvist af databasen – den lokale version er gemt i loggen', local: r.deleted ? null : r.data, server: sv && !sv.deleted ? sv.data : null }, db);
            if (sv) { applyRecords(db, [sv]); this.s.ver[k] = sv.updated_at; if (sv.deleted) delete this.s.hashes[k]; else this.s.hashes[k] = rhash(sv.data, sv.emps ?? null); }
            else { applyRecords(db, [{ kind: r.kind, id: r.id, deleted: true }]); delete this.s.hashes[k]; delete this.s.ver[k]; }
            return;
          }
          if (!x.server) {
            if (this.role === 'admin') { delete this.s.ver[k]; retry.push({ ...r, ver: null }); return; } // rækken findes ikke → indsæt
            // medarbejder: posten ses ikke længere (adgang ændret af admin). Ændringen kasseres ikke uset: den gemmes fuldt i
            // konfliktloggen (appen lægger den i auditloggen, som admin ser), og posten fjernes fra enheden.
            this.logConflict({ at: new Date().toISOString(), kind: r.kind, id: r.id, take: 'server', note: 'adgangen er ændret – den usynkede ændring er gemt i loggen', local: r.deleted ? null : r.data, server: null }, db);
            applyRecords(db, [{ kind: r.kind, id: r.id, deleted: true }]); delete this.s.hashes[k]; delete this.s.ver[k]; return;
          }
          const sv = x.server;
          if (!sv.deleted && LIST_KINDS.has(r.kind) && String(sv.data?.id) !== r.id) { // serverrækken er inkonsistent → isolér, skriv lokal version
            this.logConflict({ at: new Date().toISOString(), kind: r.kind, id: r.id, take: 'local', note: `rækken på serveren har et andet id i data (${String(sv.data?.id)}) – erstattet`, local: r.deleted ? null : r.data, server: sv.data }, db);
            retry.push({ ...r, ver: sv.updated_at }); return; }
          // adgangen styres af admin: en medarbejder skriver altid med serverens aktuelle adgangsliste (aldrig en forældet lokal)
          const emps = this.role === 'admin' ? r.emps ?? null : sv.emps ?? null;
          // svaret på en tidligere skrivning gik tabt: serveren har allerede præcis enhedens version → ingen konflikt
          if (!!sv.deleted === !!r.deleted && (r.deleted || hash(sv.data) === hash(r.data)) && (this.role !== 'admin' || canon(sv.emps ?? null) === canon(r.emps ?? null))) {
            if (r.deleted) delete this.s.hashes[k]; else this.s.hashes[k] = rhash(sv.data, sv.emps ?? null); this.s.ver[k] = sv.updated_at; pushed++; return; }
          // serverens data er uændret siden enheden sidst så posten (kun versionen/adgangen er ny) → skriv igen uden konflikt
          const base = this.s.hashes[k]?.split('|')[0];
          if (base && !sv.deleted && hash(sv.data) === base) { retry.push({ ...r, emps, _h: r.deleted ? r._h : rhash(r.data, emps), ver: sv.updated_at }); return; }
          // svaret på enhedens forrige skrivning gik tabt, og en anden enhed har ændret posten siden: enheden har intet nyere → serverens
          // version beholdes. (Kendes posten ikke fra før, er rækken på serveren enhedens egen; ellers afgør tidspunktet.) Et registreret
          // besøg viger dog aldrig for et lavere trin, og fakturaer følger altid deres egen regel.
          const w = lost.get(k); const newer = w && !r.deleted && !r.data?.deleted && w.h === hash(r.data) && r.kind !== 'invoice' && (!w.ver || Date.parse(sv.updated_at) > w.at)
            && (r.kind !== 'visit' || !undoes(r.data, sv.data)) && (r.kind !== 'visit' || visitRank(sv.deleted ? null : sv.data) >= visitRank(r.data));
          const m = newer ? keepPay(keepEdit({ take: 'server', note: 'svaret på enhedens skrivning gik tabt – en nyere ændring fra en anden enhed er beholdt' }, r, sv), r, sv) : resolveConflict(r, sv);
          this.logConflict({ at: new Date().toISOString(), kind: r.kind, id: r.id, take: m.take, note: m.note, local: r.deleted ? null : r.data, server: sv.deleted ? null : sv.data }, db);
          if (m.take === 'server') {
            const had = this.role === 'admin' && r.kind === 'visit' && r.deleted; applyRecords(db, [sv]); this.s.ver[k] = sv.updated_at;
            if (sv.deleted) delete this.s.hashes[k]; else this.s.hashes[k] = rhash(sv.data, sv.emps ?? null);
            if (had && !sv.deleted) { const g = dropReplacedOccurrence(db, sv.data); if (g) { if (g.removed) { this._dropped = true; nowMap = null; } this.logConflict({ at: new Date().toISOString(), kind: 'visit', id: g.removed || r.id, take: 'server', note: g.note }, db); } }
            return;
          }
          applyRecords(db, [{ kind: r.kind, id: r.id, data: m.data, deleted: m.deleted }]);
          retry.push({ ...r, data: m.data, deleted: m.deleted, emps, _h: rhash(m.data, emps), ver: sv.updated_at });
        });
      }
      queue = retry;
    }
    // en afløser er fjernet lokalt → fjernelsen skrives med det samme (ellers henter pull den straks igen)
    if (this._dropped) { this._dropped = false; pushed += await this.pushCas(db); }
    return pushed;
  }
  async pull(db) {
    const full = !this.s.lastPull || (this.role !== 'admin' && !this.reconciled);
    // hent med lidt overlap, så samtidige skrivninger ikke tabes
    const since = full ? null : new Date(new Date(this.s.lastPull).getTime() - 60000).toISOString();
    const rows0 = await this.b.pull(this.s.orgId, since);
    // lokale ændringer, der endnu ikke er skrevet, overskrives aldrig af en hentning: de skrives bagefter betinget (konflikt → fletning).
    // Deres version opdateres heller ikke, så den betingede skrivning opdager serverens nyere ændring. (Kun på en enhed, der har synket før.)
    const pend = this.b.pushCas && Object.keys(this.s.hashes).length ? new Set(this.pending(db).map(key)) : new Set();
    const rows = rows0.filter((r) => !pend.has(key(r)));
    const local = new Map(toRecords(db).map((r) => [key(r), hash(r.data)]));
    const settingsAfter = (d) => { const t = applyRecords({ settings: db.settings, templates: db.templates, closedDays: db.closedDays, closedInfo: db.closedInfo }, [{ kind: 'settings', id: 'main', data: d }]);
      return hash({ settings: t.settings || {}, templates: t.templates || {}, closedDays: t.closedDays || [], closedInfo: t.closedInfo || {} }); };
    const haveRun = new Set((db.payRuns || []).filter((x) => !x.lost).map((x) => x.id)); // en rigtig kopi overskrives ikke af en opgivet kørsel
    // indstillinger flettes med lokale felter → kun "ny" hvis fletningen faktisk ændrer noget
    const incoming = rows.filter((r) => (r.deleted ? local.has(key(r)) && r.kind !== 'payrun' : r.kind === 'payrun' && r.data?.lost && haveRun.has(r.id) ? false : r.kind === 'settings' ? settingsAfter(r.data) !== local.get(key(r)) : local.get(key(r)) !== hash(r.data)));
    if (full && this.role !== 'admin') {
      // afstemning: alt lokalt som serveren ikke (længere) viser denne medarbejder, fjernes – men usynkede ændringer og nye poster
      // (pending) bliver: de skrives bagefter; ses en post reelt ikke længere, gemmes ændringen i loggen ved skrivningen (pushCas)
      const there = new Set(rows0.map(key));
      for (const k of local.keys()) if (!there.has(k) && !pend.has(k) && !k.startsWith('settings/')) { const [kind, ...rest] = k.split('/'); incoming.push({ kind, id: rest.join('/'), deleted: true }); delete this.s.hashes[k]; }
      this.reconciled = true;
    }
    // færdigmeldte besøg fra en ældre rytme, som enheden ikke havde (slettet ved optimering): deres afløser i den nye rytme fjernes
    // (kun admin, og kun besøg admin har kendt og selv fjernet – ikke ved første hentning eller ændret adgang)
    // identitet valideres én gang, før en række kan påvirke noget (anvendelse, rytmeafløser, versionsbogføring)
    const bad = incoming.filter((r) => !r.deleted && LIST_KINDS.has(r.kind) && String(r.data?.id) !== r.id);
    const good = bad.length ? incoming.filter((r) => !bad.includes(r)) : incoming;
    const back = this.role !== 'admin' ? [] : good.filter((r) => r.kind === 'visit' && !r.deleted && isFinal(r.data) && !local.has(key(r)) && this.s.ver[key(r)]);
    applyRecords(db, good, bad);
    for (const r of bad) this.logConflict({ at: new Date().toISOString(), kind: r.kind, id: r.id, take: 'local', note: `rækken på serveren har et andet id i data (${String(r.data?.id)}) – ikke anvendt`, local: null, server: r.data }, db);
    for (const r of back) { const g = dropReplacedOccurrence(db, r.data); if (!g) continue; if (g.removed) this._dropped = true; this.logConflict({ at: new Date().toISOString(), kind: 'visit', id: g.removed || r.id, take: 'server', note: g.note }, db); }
    // isolerede rækker noteres ikke som kendt (næste lokale skrivning konflikter og erstatter dem) – heller ikke, når hentningen
    // ikke regnede dem som "nye" (fx samme data som lokalt, bortset fra id)
    const badK = new Set([...bad, ...rows.filter((r) => !r.deleted && LIST_KINDS.has(r.kind) && String(r.data?.id) !== r.id)].map(key));
    for (const r of rows) { const k = key(r); if (badK.has(k)) continue; this.s.ver[k] = r.updated_at; if (r.deleted) delete this.s.hashes[k]; else this.s.hashes[k] = rhash(r.data, r.emps ?? null); }
    if (this.role === 'admin') for (const r of rows) { if (r.kind !== 'payrun' || local.has(key(r)) || !r.deleted || !/^loen-\d{6}$/.test(r.id)) continue;
      if (!(db.payRuns ||= []).some((x) => x.id === r.id)) db.payRuns.push({ id: r.id, seq: Number(r.id.slice(5)), lost: true }); } // ingen kopi her: nummeret er brugt, og der må ikke afregnes uden videre
    // en ældre version af appen kender ikke lønkørsler og skriver dem som slettet: den kopi, enheden har, lægges tilbage
    if (this.role === 'admin' && rows.some((r) => r.kind === 'payrun' && ((r.deleted && local.has(key(r))) || (r.data?.lost && haveRun.has(r.id))))) this._dropped = true;
    for (const r of rows0) if (!this.s.lastPull || r.updated_at > this.s.lastPull) this.s.lastPull = r.updated_at;
    if (!this.s.lastPull) this.s.lastPull = new Date(0).toISOString();
    return incoming.length;
  }
  /**
   * Opret en post, hvis id ingen anden må have brugt (fx lønkørsel nummer n). Databasen afgør det: kun ét INSERT med samme nøgle lykkes.
   * → true = oprettet (eller allerede oprettet af netop dette kald, hvis svaret gik tabt), false = optaget. Kaster ved netfejl: så er udfaldet ukendt, og næste synk viser det.
   */
  async claim(kind, data, same, emps = []) {
    const [x] = await this.b.pushCas(this.s.orgId, [{ kind, id: data.id, data, deleted: false, emps, ver: null }]); const sv = x.server;
    if (!x.ok && !(sv && !sv.deleted && same(sv.data))) return false;
    const k = kind + '/' + data.id; this.s.hashes[k] = rhash(data, emps); this.s.ver[k] = x.ok ? x.updated_at : sv.updated_at; return true;
  }
  /** Skub lokale ændringer op og hent andres ned. Returnerer { pushed, pulled }. */
  async sync(db) {
    const clean = this.role === 'admin' ? watchDeleted(db) : () => false; let r, gone;
    try { r = await this.syncOnce(db); } finally { gone = clean(); } // også når nettet ryger midtvejs: bagefter kendes kunden ikke længere
    // GDPR: kom der noget om en slettet kunde (fra en enhed, der var offline, eller i konfliktloggen), fjernes det igen – også på serveren
    if (this.role === 'admin' && (eraseDeleted(db) || gone)) r.pushed += await this.push(db);
    if (this.role === 'admin' && rebuildPayRuns(db) + stampPayRuns(db)) r.pushed += await this.push(db); // en anden enhed oprettede lønkørslen, men nåede ikke at stemple besøgene
    eraseConflicts(this.s.conflicts, db); return r;
  }
  async syncOnce(db) {
    // mangler en kendt lønkørsel på enheden, hentes alt igen (den slettes aldrig på serveren)
    if (this.role === 'admin') { const have = new Set((db.payRuns || []).map((r) => 'payrun/' + r.id)); if (Object.keys(this.s.hashes).some((k) => k.startsWith('payrun/') && !have.has(k))) this.s.lastPull = null; }
    if (!this.s.lastPull || this.pullFirst) { const pulled = await this.pull(db); this.pullFirst = false; const pushed = await this.push(db); return { pushed, pulled }; }
    let pushed;
    try { pushed = await this.push(db); }
    catch (e) {
      // medarbejder har fx mistet adgang til et besøg (ruten flyttet): afstem først næste gang, så posten fjernes lokalt
      if (this.role !== 'admin') { this.reconciled = false; this.pullFirst = true; }
      throw e;
    }
    const pulled = await this.pull(db);
    if (this._dropped) { this._dropped = false; pushed += await this.push(db); } // afløsere fjernet ved hentningen → skriv fjernelsen
    return { pushed, pulled };
  }
}

/** Som PostgreSQL jsonb: nøgler sorteres (korteste først), værdier bevares. */
function jsonb(v) {
  if (Array.isArray(v)) return v.map(jsonb);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)).filter((k) => v[k] !== undefined).map((k) => [k, jsonb(v[k])]));
  return v;
}
/** Database i hukommelsen med samme regler som Supabase (til test og demo uden server). */
export class MemoryBackend {
  constructor(store = { rows: {}, clock: 0 }) { this.store = store; this.role = 'admin'; this.emp = null; }
  as(role, emp = null) { const b = new MemoryBackend(this.store); b.role = role; b.emp = emp; return b; }
  sees(r) { return this.role === 'admin' || r.emps == null || r.emps.includes(this.emp); }
  /** Som records_guard i databasen: hvad en medarbejder faktisk kan skrive på en række (null = afvist). */
  guard(orgId, r, old) {
    const as = (x) => ({ emps: x.emps ?? null, deleted: !!x.deleted, data: x.data ?? null });
    if (this.role !== 'admin' && r.data && (r.kind === 'visit' || 'id' in r.data) && String(r.data.id) !== r.id) return null; // identitet
    if (this.role === 'admin' || r.kind !== 'visit') return old ? { ...as(r), emps: this.role === 'admin' ? r.emps ?? null : old.emps ?? null } : as(r);
    const rowOf = (kind, id) => this.store.rows[orgId + '|' + kind + '/' + id];
    const linked = (d) => { const ag = d?.agreementId ? rowOf('agreement', d.agreementId) : null; const ad = d?.addressId ? rowOf('address', d.addressId) : null;
      return (!d?.agreementId || (ag && !ag.deleted && ag.data?.customerId === d.customerId)) && (!d?.addressId || (ad && !ad.deleted && ad.data?.customerId === d.customerId)); };
    const okNew = (d) => { if (!linked(d)) return false; const route = this.store.rows[orgId + '|route/' + d?.routeId]; const cust = this.store.rows[orgId + '|customer/' + d?.customerId];
      return !!route && !route.deleted && route.data?.employeeId === this.emp && !!cust && !cust.deleted && (cust.emps == null || cust.emps.includes(this.emp))
        && (d?.completion?.by == null || d.completion.by === this.emp); };
    if (!old) return okNew(r.data) && visitRank(r.data) > 0 ? as(r) : null; // medarbejder planlægger ikke
    const keep = as(old);
    if (r.deleted) return keep; // medarbejder sletter ikke besøg
    if (old.deleted || !old.data) return okNew(r.data) && visitRank(r.data) > 0 ? { ...as(r), emps: old.emps ?? null } : null; // genskabt med registrering – ellers afvist
    const data = { ...r.data }; const put = (k) => { if (k in old.data) data[k] = old.data[k]; else delete data[k]; };
    VISIT_LOCKED.forEach(put);
    if (!(visitRank(r.data) > visitRank(old.data) && (canon(r.data.completion ?? null) === canon(old.data.completion ?? null) || r.data.completion?.by === this.emp))) VISIT_REG.forEach(put);
    return { emps: old.emps ?? null, deleted: false, data };
  }
  async push(orgId, rows) {
    for (const r of rows) {
      const k = orgId + '|' + r.kind + '/' + r.id; const old = this.store.rows[k];
      const g = this.guard(orgId, r, old); // som records_guard i databasen
      if (this.role !== 'admin' && (!g || !EMPLOYEE_KINDS.has(r.kind) || (old && !this.sees(old)) || !(g.emps || []).includes(this.emp)))
        throw new Error('new row violates row-level security policy');
      const t = new Date(Date.UTC(2026, 0, 1) + ++this.store.clock * 1000).toISOString();
      this.store.rows[k] = { ...JSON.parse(JSON.stringify(r)), ...g, data: jsonb(g.data), org_id: orgId, updated_at: t };
    }
  }
  /** Som Supabase: betinget opdatering (updated_at = ver), indsæt uden overskrivning; 0 rækker → serverens række (hvis synlig). */
  async pushCas(orgId, rows) {
    const out = [];
    for (const r of rows) {
      const k = orgId + '|' + r.kind + '/' + r.id; const old = this.store.rows[k];
      if (old && !this.sees(old)) { out.push({ ok: false, server: null }); continue; } // RLS: rækken ses ikke → 0 rækker, intet at hente
      if (old ? r.ver !== old.updated_at : r.ver) { out.push({ ok: false, server: old ? JSON.parse(JSON.stringify(old)) : null }); continue; }
      const g = this.guard(orgId, r, old); // som records_guard i databasen
      if (this.role !== 'admin' && !old && !g) { out.push({ ok: false, server: null }); continue; } // 42501 ved indsættelse → som usynlig
      if (this.role !== 'admin' && old && !g) { out.push({ ok: false, server: JSON.parse(JSON.stringify(old)), denied: true }); continue; } // 42501 ved opdatering
      if (this.role !== 'admin' && (!g || !EMPLOYEE_KINDS.has(r.kind) || !(g.emps || []).includes(this.emp))) throw new Error('new row violates row-level security policy');
      const t = new Date(Date.UTC(2026, 0, 1) + ++this.store.clock * 1000).toISOString();
      const { ver, ...row } = r; this.store.rows[k] = { ...JSON.parse(JSON.stringify(row)), ...g, data: jsonb(g.data), org_id: orgId, updated_at: t };
      out.push({ ok: true, updated_at: t });
    }
    return out;
  }
  async pull(orgId, since) {
    return Object.values(this.store.rows).filter((r) => r.org_id === orgId && (!since || r.updated_at > since) && this.sees(r)).map((r) => JSON.parse(JSON.stringify(r)));
  }
}
