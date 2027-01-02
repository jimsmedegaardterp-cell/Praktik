// Sletning af en kundes persondata (GDPR) og udtræk af alt, appen har om kunden.
// Princip: det, der skal bestå af hensyn til løn, omsætning og bogføring, er opregnet her (hvidliste); alt andet fjernes – så et nyt felt på
// en kunde eller adresse ikke bliver glemt. Alle funktioner er gentagelige: kørt to gange giver det samme, og synk kan derfor køre dem igen,
// hvis en enhed, der var offline, sender noget om en slettet kunde.
import { invoiceQueue, releasedVisits, undoneInvoiced, payStamps, payTrace, payStub } from './domain.js';

export const ERASED_NAME = 'Slettet kunde';
const WORK = 'Udført arbejde', EXTRA = 'Ekstraopgave', GONE = '[slettet]';
export const isErasedText = (s) => String(s ?? '').includes(GONE);
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
/** Ens uanset nøglerækkefølge (databasen bytter rundt på nøglerne). */
const flat = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
const same = (a, b) => a === b || flat(a) === flat(b);

/**
 * Løse noter (carryObs) og flueben ligger i indstillingerne, som er én fælles post. Hver fjernet linje huskes derfor enkeltvis i settings.looseGone – kun som
 * et id eller en kontrolsum, aldrig teksten. Ved synk lægges listerne sammen minus det fjernede, så hverken ure eller rækkefølge kan hente en slettet kundes linjer
 * tilbage, og en note eller et flueben, der er tilføjet på en anden enhed, heller ikke går tabt.
 */
const LOOSE = ['carryObs', 'flagOk', 'dblOk'];
const fnv = (s, h) => { for (const ch of s) h = Math.imul(h ^ ch.codePointAt(0), 0x01000193); return (h >>> 0).toString(36); };
/** Linjens mærke: dens eget id, hvis den har et; ellers (flueben og ældre noter) to uafhængige kontrolsummer af indholdet, ens på alle enheder. */
const mark = (k, x) => x?.id || `${fnv(k + flat(x), 0x811c9dc5)}-${fnv(flat(x) + k, 0x2f0b4c47)}`;
/** Sæt en liste til `next`, og husk det, der blev fjernet. */
export function setLoose(s, k, next) { const now = new Set(next.map((x) => mark(k, x))); const gone = (s[k] || []).map((x) => mark(k, x)).filter((h) => !now.has(h)); s[k] = next; if (gone.length) s.looseGone = [...new Set([...(s.looseGone || []), ...gone])].sort(); }
/** Gendannelse: noter, der venter igen, men er koblet på siden backuppen, får et nyt id, så de ikke forveksles med de fjernede og forsvinder ved næste synk. */
export function reviveLoose(s, cur) {
  const { looseGone } = mergeLoose(s, cur); if (!looseGone) return; s.looseGone = looseGone; const t = Date.now().toString(36);
  if (s.carryObs) s.carryObs = s.carryObs.map((x, i) => (looseGone.includes(mark('carryObs', x)) ? { ...x, id: `o_${t}_${i}` } : x));
}
/** Samme løse note mærket forskelligt på to enheder: 'nr' går forud for true, som går forud for ingen markering. Indholdet er ellers x's. */
const sharp = (x) => (x?.unsure === 'nr' ? 2 : x?.unsure ? 1 : 0);
export const sharper = (x, y) => (sharp(y) > sharp(x) ? { ...x, unsure: y.unsure } : x);
/** Listerne fra to udgaver af indstillingerne lagt sammen, minus alt, der er fjernet på en af dem. */
export function mergeLoose(a = {}, b = {}) {
  const out = {}; const gone = new Set([...(a.looseGone || []), ...(b.looseGone || [])]); if (gone.size) out.looseGone = [...gone].sort();
  for (const k of LOOSE) { if (!a[k] && !b[k]) continue; const all = new Map(); for (const x of [...(a[k] || []), ...(b[k] || [])]) { const c = k === 'carryObs' ? mark(k, x) : x; // flueben: hele teksten, så to forskellige aldrig forveksles
    if (!gone.has(mark(k, x))) all.set(c, all.has(c) ? sharper(all.get(c), x) : x); } out[k] = [...all.values()]; }
  return out;
}
const nos = (c) => [c.customerNo, c.skvizbizId].filter(Boolean).map(String);
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const digits = (s) => String(s || '').replace(/\D/g, '').replace(/^(00)?45(?=\d{8}$)/, '');

/** Intet tilbage, der peger på personen – heller ikke kundenummeret i e-conomic. En bogført faktura findes på sit fakturanummer. */
const bareCustomer = (c) => ({ id: c.id, name: ERASED_NAME, phone: '', email: '', notes: '', deleted: true, ...pick(c, ['vatLiable', 'group']) });
const bareAddress = (a) => ({ id: a.id, customerId: a.customerId, street: 'Slettet', access: '', lat: null, lng: null, archived: true });
const bareAgreement = (a) => ({ ...pick(a, ['id', 'idPrefix', 'customerId', 'addressId', 'routeId', 'price', 'intervalWeeks', 'durationMin', 'anchorDate', 'seasonMonths']), service: WORK, active: false });
const bareHistory = (hs) => { const seen = new Set(); return (hs || []).filter((h) => h.action !== 'husk').map((h) => { const { note, x: opgave, ...rest } = h; return rest; }).filter((h) => { const k = JSON.stringify(h); return !seen.has(k) && seen.add(k); }); };
/** Registreret arbejde: hvem, hvornår, hvor meget og til hvilken pris består (løn, omsætning, faktura); al fri tekst fjernes. */
function bareVisit(v) {
  const x = pick(v, ['id', 'agreementId', 'customerId', 'addressId', 'routeId', 'seriesIndex', 'plannedDate', 'rhythmDate', 'status', 'price', 'durationMin', 'manual', 'split', 'payroll', 'payrollHist', 'payOnly', 'importBatch', 'completion']);
  if (x.completion) { const { note, missed, ...c } = x.completion; x.completion = { ...c, note: '' }; }
  if (v.extras) x.extras = v.extras.map((e) => ({ ...pick(e, ['price', 'min']), text: EXTRA }));
  return { ...x, service: WORK, history: bareHistory(v.history) };
}
/** Åbent arbejde for en slettet kunde skal ikke køres. */
const open = (v) => v.status === 'planlagt' || v.status === 'udsat';

/** Navn, telefon, adresse m.m. – til at finde kunden i loggens og importens fritekst. */
export function identityOf(db, id) {
  const c = (db.customers || []).find((x) => x.id === id); if (!c) return { nos: [], name: '', phone: '', texts: [] };
  const t = c.name === ERASED_NAME ? [] : [c.name]; t.push(c.contact, c.email, c.phone, c.landline, c.cvr, c.billing?.name, c.billing?.address);
  for (const a of db.addresses || []) if (a.customerId === id && a.street !== 'Slettet') t.push(a.street, String(a.street || '').split(',')[0]);
  for (const p of [c.phone, c.landline]) { const d = digits(p); if (d.length === 8) t.push(d, '+45' + d); }
  return { nos: nos(c), name: c.name === ERASED_NAME ? '' : norm(c.name), phone: digits(c.phone), texts: [...new Set(t.map((s) => String(s || '').trim()).filter((s) => s.length >= 4))].sort((a, b) => b.length - a.length) };
}
function redactor(texts) {
  if (!texts.length) return (x) => x;
  const re = new RegExp('(?<![\\p{L}\\p{N}])(?:' + texts.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')).join('|') + ')(?![\\p{L}\\p{N}])', 'giu');
  const go = (x) => (typeof x === 'string' ? x.replace(re, GONE) : Array.isArray(x) ? x.map(go) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, go(v)])) : x);
  return go;
}

/**
 * Løse noter/OBS fra før en ny import har kun et kundenummer og/eller et navn. Nummeret afgør, når der er et; navnet bruges kun uden nummer, og kun når
 * ingen anden kunde hedder det samme. `unsure`: samme navn, men kan ikke henføres sikkert – hverken slettet eller udleveret, kun nævnt.
 * Slettes den ene af to navnebrødre, mærkes det tvetydige (x.unsure), for bagefter ser det ellers ud til entydigt at tilhøre den anden.
 */
function looseNotes(db, id, { nos: own, name }) {
  const self = { nos: own, name }; const all = [self, ...(db.customers || []).filter((c) => c.id !== id && !c.deleted).map((c) => ({ nos: nos(c), name: norm(c.name) }))];
  const has = (no) => no != null && no !== ''; const named = (c, m) => !!c.name && c.name === norm(m);
  /** Dem, linjen kan tilhøre. Har flere kunder nummeret (kundenr. eller det gamle fra importen), afgør navnet det – hvis det kan. Er linjen allerede usikker (u), er navnet netop ikke til at stole på. */
  const owners = (no, m, u) => { if (!has(no)) return all.filter((c) => named(c, m)); const c = all.filter((x) => x.nos.includes(String(no))); const n = u ? [] : c.filter((x) => named(x, m)); return c.length > 1 && n.length ? n : c; };
  const mine = (no, m, u) => { const c = owners(no, m, u); return c.length === 1 && c[0] === self; };
  const unsure = (no, m, u) => { const c = owners(no, m, u); return c.length ? c.length > 1 && c.includes(self) : named(self, m); };
  /** 'nr' = selve nummeret er tvetydigt, så linjen må heller ikke senere kobles på via nummeret. */
  return { mine, unsure, mark: (no, m, u) => (has(no) && owners(no, m, u).length > 1 ? 'nr' : true), near: (no, m) => named(self, m) || (has(no) && own.includes(String(no))) };
}
const looseOf = (db) => [...(db.customerNotes || []).filter((x) => !x.customerId && x.carryName).map((x) => [x.carryNo, x.carryName, x.unsure]), ...(db.settings?.carryObs || []).map((x) => [x.no, x.name, x.unsure])];
/** Antal tvetydige noter. Ved udtræk (marked) også dem, der blev mærket, da en navnebror blev slettet. */
const unsureLoose = (db, id, marked = false) => { const { unsure, near } = looseNotes(db, id, identityOf(db, id)); return looseOf(db).filter(([no, m, x]) => unsure(no, m, x) || (marked && x && near(no, m))).length; };
/** SMS'er uden kunde fra kundens nummer: sikre, hvis ingen anden kunde har (eller har haft) nummeret; ellers tvetydige. */
function looseSms(db, id, phone) {
  const all = phone?.length === 8 ? (db.smsMessages || []).filter((m) => !m.customerId && digits(m.phone) === phone) : []; const shared = db.customers.some((c) => c.id !== id && !c.deleted && digits(c.phone) === phone);
  return { all, shared, sure: new Set(shared ? [] : all.filter((m) => !m.unsure)) };
}

/** Hører en post (type + id + evt. indhold) til kunden? */
function owner(db, id) {
  const ids = (col) => new Set((db[col] || []).filter((x) => x.customerId === id).map((x) => x.id));
  const adr = ids('addresses'), vis = ids('visits'), ags = (db.agreements || []).filter((a) => a.customerId === id); const own = new Set([id, ...adr, ...vis, ...ags.map((a) => a.id)]);
  const pre = ags.flatMap((a) => [a.id, a.idPrefix]).filter(Boolean).map((p) => p + '#');
  return (ref, data) => data?.customerId === id || own.has(ref) || (ref != null && pre.some((p) => String(ref).startsWith(p)));
}
/** Den tabende/vindende version i en synk-konflikt. Registreret arbejde bevares uden persondata (det kan være det eneste spor af arbejdet). */
const bareSide = (kind, d) => (!d ? d : kind === 'visit' ? (open(d) ? null : bareVisit(d)) : kind === 'customer' ? bareCustomer(d) : null);
/** Indstillinger og importer kan nævne kunder (løse noter, flueben, importadvarsler). Det hører ikke hjemme i en konfliktlog, hvor det ikke kan findes igen. */
const slimSide = (kind, d) => { if (!d) return d; if (kind === 'import') { const { issues, old, ...x } = d; return x; } const { carryObs, flagOk, dblOk, ...settings } = d.settings || {}; return { ...d, settings }; };
function slimConflict(c, kind) { const y = { ...c, local: slimSide(kind, c.local) ?? null, server: slimSide(kind, c.server) ?? null }; return same(y, c) ? c : y; }
function bareConflict(c, kind, ref, owns) {
  if (kind === 'settings' || kind === 'import') return slimConflict(c, kind);
  if (!['customer', 'address', 'agreement', 'visit', 'vdraft', 'sms', 'note'].includes(kind) || !(owns(ref, c.local) || owns(ref, c.server))) return c;
  const y = { ...c, local: bareSide(kind, c.local) ?? null, server: bareSide(kind, c.server) ?? null }; return same(y, c) ? c : y;
}
const INFO = ['address.edit', 'address.remove', 'agreement.save', 'agreement.delete', 'agreement.fixedExtra']; // logposter med kundens egne oplysninger i detaljerne
function bareAudit(a, owns, redact) {
  if (a.action === 'sync.conflict') { const [kind, ...r] = String(a.ref).split('/'); const d = bareConflict(a.detail || {}, kind, r.join('/'), owns); return d === a.detail ? a : { ...a, detail: d }; }
  let d = a.detail; if (!d) return a;
  if (INFO.includes(a.action) && owns(a.ref)) d = {};
  if (a.action === 'visit.undo' && owns(a.ref) && d.reason) { const { reason, ...x } = d; d = x; }
  if (a.action === 'visit.stranded' && d.visit && owns(d.visit.id, d.visit)) d = { ...d, visit: bareVisit(d.visit) };
  d = redact(d); return same(d, a.detail) ? a : { ...a, detail: d };
}

/** Fjern alt om kunden. Returnerer true, hvis noget blev ændret. `ident` = navn m.m. fra før sletningen (ellers læses det af posterne). */
export function eraseCustomer(db, id, ident = identityOf(db, id)) {
  const i = (db.customers || []).findIndex((c) => c.id === id); if (i < 0) return false; let n = 0;
  const owns = owner(db, id); const redact = redactor(ident.texts);
  const each = (col, hit, fn) => { if (!db[col]) return; let hits = false; const out = []; for (const x of db[col]) { const y = hit(x) ? fn(x) : x; if (y !== x && !same(y, x)) { hits = true; n++; if (y) out.push(y); } else out.push(x); } if (hits) db[col] = out; };
  const mine = (x) => x.customerId === id; const drop = () => null;
  // kladder først: de kendes kun på besøgets id
  for (const k of Object.keys(db.vdraft || {})) if (owns(k)) { delete db.vdraft[k]; n++; }
  each('visits', mine, (v) => (!open(v) ? bareVisit(v) : payTrace(v) ? bareVisit(payStub(v, { at: payStamps(v).at(-1)?.at || v.history.filter((h) => h.action === 'fortrudt').at(-1).at })) : null)); // fortrudt og måske afregnet: modposten mangler endnu
  const c = db.customers[i], bare = bareCustomer(c); if (!same(bare, c)) { for (const k of Object.keys(c)) delete c[k]; Object.assign(c, bare); n++; }
  each('addresses', mine, bareAddress); each('agreements', mine, bareAgreement);
  const loose = looseNotes(db, id, ident); const carried = (x) => loose.mine(x.no, x.name, x.unsure);
  const adr = new Set((db.addresses || []).filter(mine).map((a) => a.id));
  each('customerNotes', (x) => mine(x) || (x.addressId && adr.has(x.addressId)) || (!x.customerId && x.carryName && carried({ no: x.carryNo, name: x.carryName, unsure: x.unsure })), drop);
  const doubt = (x, no, m) => x.unsure !== 'nr' && loose.unsure(no, m, x.unsure) && loose.mark(no, m, x.unsure) !== x.unsure; // true kan skærpes til 'nr', aldrig omvendt
  each('customerNotes', (x) => !x.customerId && x.carryName && doubt(x, x.carryNo, x.carryName), (x) => ({ ...x, unsure: loose.mark(x.carryNo, x.carryName, x.unsure) }));
  const sms = looseSms(db, id, ident.phone), texts = new Set(sms.all);
  each('smsMessages', (m) => mine(m) || texts.has(m), (m) => (sms.shared && !mine(m) ? { ...m, unsure: true } : null));
  each('invoiceLinks', (l) => mine(l) && !!l.heading, (l) => { const { heading, ...x } = l; return x; }); // besked på fakturaen er fri tekst
  each('invoiceLinks', (l) => !!l.error, (l) => ({ ...l, error: redact(l.error) }));
  each('audit', () => true, (a) => bareAudit(a, owns, redact));
  each('imports', () => true, (b) => { const o = b.old?.[id]; if (!o && !(b.issues && ident.texts.length)) return b; return { ...b, ...(b.issues ? { issues: redact(b.issues) } : {}), ...(o ? { old: { ...b.old, [id]: [null, ERASED_NAME] } } : {}) }; });
  const s = db.settings || {};
  if (s.carryObs?.some(carried)) { setLoose(s, 'carryObs', s.carryObs.filter((x) => !carried(x))); n++; }
  const tell = (x) => doubt(x, x.no, x.name); // linjen beholder sit mærke som id, så markeret, skærpet og fjernet på forskellige enheder er samme linje
  if (s.carryObs?.some(tell)) { setLoose(s, 'carryObs', s.carryObs.map((x) => (tell(x) ? { ...x, id: mark('carryObs', x), unsure: loose.mark(x.no, x.name, x.unsure) } : x))); n++; }
  const keys = [...ident.nos, ident.name].filter(Boolean); const key = (k) => keys.some((x) => norm(k).startsWith(`f:${norm(x)}|`) || norm(k).startsWith(`s:${norm(x)}|`));
  for (const k of ['flagOk', 'dblOk']) if (s[k]?.some(key)) { setLoose(s, k, s[k].filter((x) => !key(x))); n++; }
  return n > 0;
}
/** Kør sletningen igen for alle slettede kunder (efter synk, gendannelse og fortrydelse). Returnerer true, hvis noget blev ændret. */
export function eraseDeleted(db) { let any = false; for (const c of [...(db.customers || [])]) if (c.deleted && eraseCustomer(db, c.id)) any = true; return any; }
/**
 * Husk, hvem kunderne er, før synk. Returnerer en funktion, der bagefter rydder alt om dem, der viste sig at være slettet på en anden enhed – også det,
 * som kun fandtes her (fx et nyt flueben), og som ikke kan genkendes, når navn og nummer er væk.
 */
export function watchDeleted(db) {
  const was = { customers: (db.customers || []).filter((c) => !c.deleted), addresses: [...(db.addresses || [])] }; const old = new Map(was.customers.map((c) => [c.id, c]));
  return () => { let any = false; for (const c of [...(db.customers || [])]) if (c.deleted && old.has(c.id) && old.get(c.id) !== c && eraseCustomer(db, c.id, identityOf(was, c.id))) any = true; return any; };
}
/** Enhedens egen konfliktliste (ligger uden for de fælles data). */
export function eraseConflicts(list, db) { for (const c of db.customers || []) if (c.deleted) { const owns = owner(db, c.id); list.forEach((x, i) => { const y = bareConflict(x, x.kind, x.id, owns); if (y !== x) list[i] = y; }); } return list; }

/** Hvad står i vejen for at slette kunden, og hvad skal man vide? → { block: [tekst], warn: [tekst] } */
export function deleteCheck(db, id) {
  const block = [], warn = []; const own = new Set(db.visits.filter((v) => v.customerId === id).map((v) => v.id)); const n = (x, en, fl) => `${x} ${x === 1 ? en : fl}`;
  const links = db.invoiceLinks.filter((l) => !l.archived && (l.customerId === id || l.visitIds.some((x) => own.has(x)))); const rel = releasedVisits(db.invoiceLinks);
  const queue = invoiceQueue(db.visits, db.invoiceLinks).filter((v) => own.has(v.id)); const todo = queue.filter((v) => !rel.has(v.id) && !links.some((l) => l.status === 'fejl' && l.visitIds.includes(v.id))).length;
  if (todo) block.push(`${n(todo, 'udført besøg er', 'udførte besøg er')} ikke faktureret. Fakturér dem, eller fortryd registreringen.`);
  const busy = links.filter((l) => ['afventer', 'kladde', 'fejl', 'kobling'].includes(l.status)).length;
  if (busy) block.push(`${n(busy, 'faktura er', 'fakturaer er')} ikke færdig (kladde, fejl eller under oprettelse). Afslut dem under Fakturering.`);
  // ellers forsvandt advarslen sammen med besøget, og den forkerte faktura blev aldrig krediteret
  const undone = undoneInvoiced(db.visits, links).filter((v) => own.has(v.id)).length; if (undone) block.push(`${n(undone, 'fortrudt besøg er', 'fortrudte besøg er')} stadig på en faktura. Se advarslen øverst under Fakturering.`);
  const kids = db.customers.filter((c) => c.billTo === id && !c.deleted);
  if (kids.length) warn.push(`Kunden betaler for ${kids.slice(0, 5).map((c) => c.name).join(', ')}${kids.length > 5 ? ` og ${kids.length - 5} flere` : ''}. De får selv fakturaen fremover.`);
  const due = links.filter((l) => l.status === 'bogført' && l.payment !== 'betalt').length; if (due) warn.push(`${n(due, 'faktura står', 'fakturaer står')} som ubetalt. Du kan ikke sende påmindelser fra appen bagefter.`);
  const freed = queue.filter((v) => rel.has(v.id)).length; if (freed) warn.push(`${n(freed, 'besøg', 'besøg')} fra en krediteret faktura eller slettet kladde bliver ikke faktureret igen.`);
  const loose = unsureLoose(db, id); if (loose) warn.push(`${n(loose, 'løs note', 'løse noter')} fra en tidligere import står under samme navn eller nummer, men kan tilhøre en anden kunde og slettes ikke. Se dem under Import.`);
  const sms = looseSms(db, id, identityOf(db, id).phone); if (sms.shared && sms.all.length) warn.push(`${n(sms.all.length, 'SMS', 'SMS\'er')} fra samme telefonnummer som en anden kunde slettes ikke, fordi afsenderen er usikker. Se dem under Beskeder.`);
  return { block, warn };
}

/** Importadvarsler, der med sikkerhed handler om kunden (navn, adresse eller telefon, som ingen anden kunde har). Andre kunders oplysninger streges ud. */
function issuesOf(db, id, ident) {
  const all = (db.imports || []).flatMap((b) => (b.issues || []).map((i) => ({ at: b.at, line: i.line, msg: i.msg }))); if (!all.length) return [];
  const low = (s) => s.toLowerCase(); const theirs = new Map(db.customers.filter((c) => c.id !== id && !c.deleted).flatMap((c) => identityOf(db, c.id).texts).map((t) => [low(t), t])); const own = new Set(ident.texts.map(low));
  const mine = redactor(ident.texts.filter((t) => !theirs.has(low(t)))), rest = redactor([...theirs].filter(([k]) => !own.has(k)).map(([, t]) => t).sort((a, b) => b.length - a.length));
  return all.filter((i) => mine(String(i.msg)) !== String(i.msg)).map((i) => rest(i));
}
/** Alt, appen har om kunden (indsigt/dataudtræk). Andre kunders navne og oplysninger er ikke med. */
export function exportCustomer(db, id) {
  const c = db.customers.find((x) => x.id === id); const owns = owner(db, id); const mine = (x) => x.customerId === id; const own = new Set(db.visits.filter(mine).map((v) => v.id)); const ident = identityOf(db, id); const loose = looseNotes(db, id, ident); const unsure = unsureLoose(db, id, true);
  const adr = new Set(db.addresses.filter(mine).map((a) => a.id)); const sms = looseSms(db, id, ident.phone), smsUnsure = sms.all.length - sms.sure.size;
  return {
    customer: c, addresses: db.addresses.filter(mine), agreements: db.agreements.filter(mine), visits: db.visits.filter(mine),
    drafts: Object.fromEntries(Object.entries(db.vdraft || {}).filter(([k]) => owns(k))),
    notes: (db.customerNotes || []).filter((x) => mine(x) || (x.addressId && adr.has(x.addressId)) || (!x.customerId && x.carryName && !x.unsure && loose.mine(x.carryNo, x.carryName))),
    carried: (db.settings?.carryObs || []).filter((x) => !x.unsure && loose.mine(x.no, x.name)), ...(unsure ? { uncertainLooseNotes: unsure } : {}), importIssues: issuesOf(db, id, ident),
    sms: db.smsMessages.filter((m) => mine(m) || sms.sure.has(m)), ...(smsUnsure ? { uncertainSms: smsUnsure } : {}),
    // på en samlefaktura er kun kundens egne besøg med
    invoiceLinks: db.invoiceLinks.filter((l) => mine(l) || l.visitIds.some((x) => own.has(x))).map((l) => (mine(l) && !l.visitIds.some((x) => !own.has(x)) ? l : { ...pick(l, ['id', 'status', 'createdAt', 'invoiceNumber', 'payment']), visitIds: l.visitIds.filter((x) => own.has(x)) })),
    log: (db.audit || []).filter((a) => { if (a.action !== 'sync.conflict') return owns(a.ref); const [, ...r] = String(a.ref).split('/'); return owns(r.join('/'), a.detail?.local || a.detail?.server); }),
  };
}
