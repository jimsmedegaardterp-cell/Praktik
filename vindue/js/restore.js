// Gendannelse af en backup-fil uden at tabe det, der er sket siden (en gendannelse synkes til ALLE enheder).
// Planlægning, kunder, aftaler og indstillinger kommer fra backuppen. Disse beholdes fra de nuværende data:
//  - registrerede besøg og fakturaer (ellers kan arbejde gå tabt, og et faktureret besøg komme i køen igen)
//  - kunder/adresser/aftaler/ruter, som de hører til, hvis backuppen ikke har dem
//  - GDPR-sletninger (persondata må ikke komme tilbage), log, noter og SMS samt opsætningen af e-conomic
import { resolveConflict, dropReplacedOccurrence } from './sync.js';
import { linkHoldsVisits, undoes, payStamps, voidPayRun, stampPayRuns } from './domain.js';
import { eraseCustomer, eraseDeleted, identityOf, reviveLoose } from './erase.js';

const registered = (v) => !!v && v.status !== 'planlagt';
const lastAt = (v) => [v.completion?.at, ...(v.history || []).map((h) => h.at)].filter(Boolean).map(String).sort().pop() || '';
const byId = (xs) => new Map((xs || []).map((x) => [x.id, x]));

/** → { db, kept: { visits, invoices, deleted, removedVisits } }. `cur` og `backup` ændres ikke. Er de nuværende data testdata, gendannes backuppen, som den er. */
export function restoreBackup(cur, backup) {
  const db = structuredClone(backup); const kept = { visits: 0, invoices: 0, deleted: 0 };
  // lønkørsler tages aldrig om igen: de nuværende gælder. Er de nuværende data testdata, er kun numrene brugt
  const real = !!cur?.settings?.realData; const runs = new Map((db.payRuns || []).map((r) => [r.id, r])); for (const r of cur?.payRuns || []) if ((real && !(r.lost && runs.has(r.id))) || !runs.has(r.id)) runs.set(r.id, real ? r : voidPayRun(r));
  if (runs.size) db.payRuns = structuredClone([...runs.values()]);
  if (!real) return { db, kept };
  cur = structuredClone(cur);
  for (const k of ['customers', 'addresses', 'agreements', 'routes', 'employees', 'visits', 'invoiceLinks', 'customerNotes', 'smsMessages', 'audit']) db[k] ||= [];
  const add = (col, x) => { if (x && !db[col].some((y) => y.id === x.id)) db[col].push(x); };
  const put = (col, x) => { const i = db[col].findIndex((y) => y.id === x.id); if (i >= 0) db[col][i] = x; else db[col].push(x); };

  // fakturaer: den status, der er nået længst, vinder (samme regel som ved synk)
  const bl = byId(db.invoiceLinks);
  for (const l of cur.invoiceLinks || []) { const b = bl.get(l.id); const m = b && resolveConflict({ kind: 'invoice', id: l.id, data: l }, { data: b }); const x = !b ? l : m.take === 'server' ? b : m.data;
    if (!b || x.status !== b.status) kept.invoices++; put('invoiceLinks', x); }

  // besøg: en registrering tabes ikke; er begge registreret, vinder den seneste
  const bv = byId(db.visits); const cv = byId(cur.visits); const billed = new Set(db.invoiceLinks.flatMap((l) => l.visitIds || [])); const late = [];
  for (const v of cur.visits || []) { const b = bv.get(v.id);
    if (undoes(v, b)) { bv.set(v.id, v); if (cur.vdraft?.[v.id]) (db.vdraft ||= {})[v.id] = cur.vdraft[v.id]; continue; } // fortrudt siden backuppen
    if (registered(v) ? !registered(b) || lastAt(v) >= lastAt(b) : !b && (billed.has(v.id) || payStamps(v).length)) { if (!registered(b)) { kept.visits++; late.push(v); } bv.set(v.id, v); } }
  for (const [id, b] of bv) { const v = cv.get(id); if (v && v !== b && payStamps(v).length > payStamps(b).length) bv.set(id, { ...b, payroll: v.payroll, ...(v.payrollHist ? { payrollHist: v.payrollHist } : {}) }); }
  db.visits = [...bv.values()]; stampPayRuns(db);

  // det, de beholdte poster hører til
  const cc = byId(cur.customers), ca = byId(cur.addresses), cg = byId(cur.agreements), cr = byId(cur.routes);
  for (const v of late) { add('customers', cc.get(v.customerId)); add('addresses', ca.get(v.addressId)); add('routes', cr.get(v.routeId)); const g = cg.get(v.agreementId); add('agreements', g); if (g) add('routes', cr.get(g.routeId)); }
  for (const l of cur.invoiceLinks || []) add('customers', cc.get(l.customerId));
  for (const c of [...db.customers]) if (c.billTo) add('customers', cc.get(c.billTo));
  for (const e of cur.employees || []) add('employees', e);

  // udført arbejde, der ikke er faktureret, faktureres med de nuværende kundeoplysninger (modtager, adresse, betaler) – ikke backuppens
  const held = new Set(db.invoiceLinks.filter(linkHoldsVisits).flatMap((l) => l.visitIds || []));
  for (const v of cur.visits || []) if (registered(v) && !held.has(v.id)) { const c = cc.get(v.customerId); for (const x of [c, cc.get(c?.billTo)]) if (x) put('customers', x); const a = ca.get(v.addressId); if (a) put('addresses', a); }

  // GDPR: kunder slettet siden backuppen forbliver slettet
  const gone = new Set((cur.customers || []).filter((c) => c.deleted && !db.customers.find((b) => b.id === c.id)?.deleted).map((c) => c.id));
  if (gone.size) { kept.deleted = gone.size;
    for (const id of gone) if (byId(backup.customers).has(id) || db.customers.some((c) => c.id === id)) put('customers', cc.get(id));
    for (const col of ['addresses', 'agreements']) { const now = byId(cur[col]); db[col] = db[col].filter((x) => !gone.has(x.customerId) || now.has(x.id)).map((x) => (gone.has(x.customerId) ? now.get(x.id) : x)); }
    db.visits = db.visits.filter((v) => !gone.has(v.customerId) || cv.has(v.id));
    db.smsMessages = db.smsMessages.filter((m) => !gone.has(m.customerId)); const nn = byId(cur.customerNotes); db.customerNotes = db.customerNotes.filter((n) => !gone.has(n.customerId) || nn.has(n.id)); }

  // log, noter og SMS lægges sammen
  const has = byId(db.customers);
  for (const col of ['audit', 'smsMessages', 'customerNotes']) for (const x of cur[col] || []) if (col === 'audit' || !x.customerId || has.has(x.customerId)) add(col, x);
  db.audit.sort((a, b) => String(b.at).localeCompare(String(a.at)));

  // en gang i backuppens plan, som en beholdt registrering allerede dækker, må ikke stå dobbelt
  for (const v of late) if (v.status !== 'udsat') dropReplacedOccurrence(db, v);

  // opsætningen af e-conomic (regnskab, automatik-enhed, skæringsdato) rulles aldrig tilbage
  db.settings = { ...db.settings, realData: true }; for (const k of ['economic', 'lastBackupAt']) if (cur.settings[k] !== undefined) db.settings[k] = cur.settings[k];
  // kundenumre i e-conomic følger de nuværende data; er regnskabet skiftet siden, gælder backuppens numre og fakturaer ikke længere
  const from = backup.settings?.economic?.agreementNumber, to = db.settings.economic?.agreementNumber; const switched = !!from && String(from) !== String(to ?? '');
  for (const c of db.customers) { const n = cc.get(c.id); if (!n && !switched) continue; for (const k of ['economicNumber', 'economicSynced', 'economicDirty', 'economicAgreement']) { if (n?.[k] !== undefined) c[k] = n[k]; else delete c[k]; } }
  const cl = byId(cur.invoiceLinks); if (switched) for (const l of db.invoiceLinks) if (!cl.has(l.id) && !l.archived) Object.assign(l, { archived: true, archivedFrom: from });
  for (const id of gone) eraseCustomer(db, id, identityOf(backup, id)); eraseDeleted(db); // også i backuppens log, importadvarsler og noter
  reviveLoose(db.settings, cur.settings);
  return { db, kept };
}
