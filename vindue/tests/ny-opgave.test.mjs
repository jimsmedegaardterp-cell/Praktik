// "+ Ny opgave" på kundekortet: én opgave med pris, klar til fakturering eller planlagt
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import { EconomicApi } from '../js/adapters.js';
import { SyncEngine, MemoryBackend, resolveConflict } from '../js/sync.js';
import { freshDb } from '../js/seed.js';
import { setup as server, admin } from './helpers/economic-server.mjs';

const nowIso = '2026-11-03T12:00:00.000Z';
const setup = () => { const t = server(); t.task = (over = {}) => S.addTask(t.db, admin, { customerId: t.c.id, addressId: t.db.addresses.find((a) => a.customerId === t.c.id).id, text: ' Rens af tagrender ', price: '450', date: '2026-11-03', done: true, ...over }, { nowIso }); return t; };

test('udført opgave bliver til én kladde med opgavens tekst, dato og pris', async () => {
  const t = setup(); const v = t.task(); assert.equal(v.status, 'udfoert'); assert.deepEqual(S.billableQueue(t.db).map((x) => x.id), [v.id]);
  const [l] = await S.approveAndBook(t.db, admin, [v.id], t.api); assert.equal(l.status, 'kladde'); const [d] = Object.values(t.rest.st.drafts); assert.equal(d.lines.length, 1);
  assert.equal(d.lines[0].description, 'Rens af tagrender'); assert.equal(d.date, '2026-11-03'); assert.equal(d.netAmount, 450); assert.equal(d.grossAmount, 562.5); assert.equal(Object.keys(t.rest.st.booked).length, 0);
});

test('planlagt opgave kommer i kalenderen én gang, kan flyttes og færdigmeldes, og gentages ikke', () => {
  const t = setup(); const n = t.db.visits.length; const v = t.task({ done: false, date: '2026-11-20', routeId: t.db.routes[0].id, durationMin: 90 }); assert.equal(t.db.visits.length, n + 1); assert.deepEqual([v.status, v.routeId, v.durationMin], ['planlagt', t.db.routes[0].id, 90]);
  S.moveVisit(t.db, admin, v.id, '2026-11-23', 'keep'); assert.equal(t.db.visits.find((x) => x.id === v.id).plannedDate, '2026-11-23');
  assert.deepEqual(D.generateVisits(t.db.agreements.find((a) => a.id === v.agreementId), '2026-11-01', '2027-11-01'), []); S.registerVisit(t.db, admin, v.id, { result: 'udfoert', opId: 'x' }); assert.ok(S.billableQueue(t.db).some((x) => x.id === v.id));
});

test('en enkelt opgave bruger ikke "Husk næste gang", som hører til næste vask', () => {
  const t = setup(); t.c.rememberNext = 'Kælderruder'; t.task(); assert.equal(t.c.rememberNext, 'Kælderruder'); S.registerVisit(t.db, admin, t.v.id, { result: 'udfoert', opId: 'v' }); assert.equal(t.c.rememberNext, '', 'kontrol');
});

test('provision: ingen, medmindre en medarbejder vælges', () => {
  const pay = (over) => { const t = setup(); return D.commission([t.task(over)], { rate: 0.35 }); }; assert.deepEqual(pay(), {}); assert.deepEqual(pay({ pct: 40 }), {}, 'satsen alene giver ingen provision'); const r = pay({ employeeId: 'e2', pct: 40 }); assert.deepEqual(Object.keys(r), ['e2']); assert.equal(r.e2.commission, 180);
});

test('ugyldige oplysninger afvises, før noget ændres', () => {
  const t = setup(); t.db.settings.economic.invoiceFrom = '2026-11-02T08:00:00Z'; const snap = JSON.stringify(t.db); const other = t.db.addresses.find((a) => a.customerId !== t.c.id).id;
  for (const [over, re] of [[{ text: ' ' }, /hvad opgaven er/], [{ price: '' }, /pris/], [{ price: -1 }, /pris/], [{ price: 'x' }, /pris/], [{ price: 'Infinity' }, /pris/], [{ price: 1e999 }, /pris/], [{ date: '2026-02-31' }, /dato/], [{ date: '2026-13-01' }, /dato/], [{ date: '' }, /dato/], [{ date: '2026-11-04' }, /fremtiden/], [{ date: '2026-11-01' }, /SkvizBiz/], [{ addressId: other }, /adresse/], [{ customerId: 'væk' }, /findes ikke/]]) assert.throws(() => t.task(over), re);
  assert.throws(() => S.addTask(t.db, { id: 'm', role: 'employee', employeeId: 'e2' }, {}), /Ingen adgang/); assert.equal(JSON.stringify(t.db), snap); assert.equal(t.task({ date: '2026-11-02' }).completion.at.slice(0, 10), '2026-11-02');
});

test('betaler for flere: en enkelt opgave hos betaleren udløser ikke samlefakturaen', () => {
  const t = setup(); const kid = t.db.customers.find((c) => c.id !== t.c.id); kid.billTo = t.c.id; t.c.invoiceInterval = 'betaler'; const k = t.db.visits.find((v) => v.customerId === kid.id && v.status === 'planlagt');
  S.registerVisit(t.db, admin, k.id, { result: 'udfoert', opId: 'k', at: '2026-11-02T10:00:00Z' }); t.task(); const waits = S.payerWait(t.db, Date.parse('2026-11-05T10:00:00Z')); assert.ok(waits(t.db.visits.find((v) => v.id === k.id)));
});

/** "Lav nu" som dialogen gør det: dato i dag, og e-conomic-objektet laves på ny ved hvert kald. */
function now_(over = {}) {
  const t = setup(); const rows = t.rows = new Map(); const push = t.push = () => { for (const v of t.db.visits) if (v.agreementId === 'ag_fast') rows.set(v.id, structuredClone(v)); return true; }; // serverens kopi
  const eco = () => new EconomicApi(t.call, t.db.settings.economic, { call: async (fn, a) => t.rest.lock[fn](a), visit: async (id) => rows.get(id) || null });
  const task = { taskId: 'ag_fast', customerId: t.c.id, addressId: t.db.addresses.find((a) => a.customerId === t.c.id).id, text: 'Rens', price: '450', date: D.dkDate(Date.now()) };
  const run = (x = {}) => S.invoiceTask(t.db, admin, task, { shown: t.shown, economic: eco, persist: async () => true, sync: async () => push(), ...over, ...x });
  t.shown = S.taskIntent(t.db, t.c.id, eco()); return Object.assign(t, { eco, run, drafts: () => Object.values(t.rest.st.drafts), posts: () => t.rest.writes().length });
}
test('lav nu: gemt på enheden og synkroniseret, før e-conomic kaldes', async () => {
  const t = now_(); const seen = []; await t.run({ persist: async () => (seen.push(['gem', t.posts()]), true), sync: async () => (seen.push(['synk', t.posts()]), t.push()) }); assert.deepEqual(seen, [['gem', 0], ['synk', 0]]); assert.equal(t.drafts().length, 1);
});
test('lav nu: kan den ikke gemmes, sendes intet, og den står ikke på skærmen; næste forsøg giver én kladde', async () => {
  const t = now_(); const n = t.db.visits.length, a = t.db.agreements.length; await assert.rejects(t.run({ persist: async () => false }), /kunne ikke gemmes/); assert.deepEqual([t.posts(), t.db.visits.length, t.db.agreements.length], [0, n, a]);
  await t.run(); assert.equal(t.drafts().length, 1);
});
test('lav nu: ingen forbindelse til serveren → intet sendes, og opgaven venter i køen', async () => {
  const t = now_(); const r = await t.run({ sync: async () => false }); assert.match(r.queued, /synkroniseret/); assert.equal(t.posts(), 0); assert.ok(S.billableQueue(t.db).some((v) => v.id === r.visit.id));
});
test('lav nu: dobbeltklik, tabt svar og genforsøg giver ét besøg og én kladde', async () => {
  const t = now_(); await Promise.all([t.run(), t.run()]); await t.run(); assert.equal(t.db.visits.filter((v) => v.agreementId === 'ag_fast').length, 1); assert.equal(t.drafts().length, 1);
  const u = now_(); u.rest.st.lose['POST/invoices/drafts'] = 1; const { link } = await u.run(); assert.equal(link.status, 'fejl'); u.rest.st.now += 11 * 60e3; await S.retryInvoice(u.db, admin, link.id, u.eco()); await u.run(); assert.equal(u.db.invoiceLinks.filter((l) => l.status === 'kladde').length, 1); assert.equal(u.drafts().length, 1);
  // appen lukkes, efter at kladden er lavet, men før den er gemt: samme besøg finder den samme kladde
  const w = now_(); let snap; await w.run({ sync: async () => (snap = JSON.stringify(w.db), w.push()) }); const db = JSON.parse(snap); const v = db.visits.find((x) => x.agreementId === 'ag_fast'); await S.approveAndBook(db, admin, [v.id], w.eco()); assert.equal(w.drafts().length, 1);
});
test('lav nu: ændres opsætning eller betaler, mens dialogen er åben eller under synk, sendes intet', async () => {
  const change = [(t) => (t.db.settings.economic.autoBook = true), (t) => (t.c.billTo = t.db.customers.find((c) => c.id !== t.c.id).id), (t) => (t.db.settings.economic.confirmedAgreement = '2')];
  for (const f of change) { const t = now_(); f(t); await assert.rejects(t.run(), /ændret/); assert.equal(t.posts(), 0); assert.ok(!t.db.visits.some((v) => v.agreementId === 'ag_fast'));
    const u = now_(); const r = await u.run({ sync: async () => (f(u), u.push()) }); assert.match(r.queued, /ændret/); assert.equal(u.posts(), 0); }
});
test('lav nu: bekræftet som kladde bogføres aldrig, selv om automatisk bogføring slås til, mens kladden oprettes', async () => {
  const t = now_(); const call = t.call; t.call = async (op, p) => { const r = await call(op, p); if (op === 'createInvoiceDraft') t.db.settings.economic.autoBook = true; return r; };
  const { link } = await t.run(); assert.equal(link.status, 'kladde'); assert.equal(Object.keys(t.rest.st.booked).length, 0);
});

test('lav nu: samtidige kald, hvor gemning går godt for det ene og dårligt for det andet, fjerner aldrig en gemt opgave', async () => {
  const later = (x) => new Promise((r) => setTimeout(() => r(x), 5));
  for (const [first, second] of [[true, false], [false, true]]) { const t = now_(); const rs = await Promise.allSettled([t.run({ persist: () => later(first) }), t.run({ persist: async () => second })]);
    assert.deepEqual(rs.map((r) => r.status), first ? ['fulfilled', 'fulfilled'] : ['rejected', 'rejected'], 'andet kald får det førstes svar'); assert.equal(t.db.visits.filter((v) => v.agreementId === 'ag_fast').length, first ? 1 : 0); assert.equal(t.drafts().length, first ? 1 : 0);
    const r = await t.run(); assert.equal(r.link.status, 'kladde'); assert.equal(t.drafts().length, 1); }
});
test('lav nu: genforsøg efter succes eller afbrudt synk, hvor gemning nu fejler, rører hverken opgave, aftale eller kladde', async () => {
  const t = now_(); const a = await t.run(); const b = await t.run({ persist: async () => false }); assert.equal(b.link.id, a.link.id); assert.equal(t.drafts().length, 1); assert.ok(t.db.agreements.some((x) => x.id === 'ag_fast'));
  const u = now_(); await u.run({ sync: async () => false }); await assert.rejects(u.run({ persist: async () => false }), /allerede i fakturakøen/); assert.ok(u.db.visits.some((v) => v.agreementId === 'ag_fast')); assert.ok(u.db.agreements.some((x) => x.id === 'ag_fast')); assert.equal(u.posts(), 0);
});
test('lav nu: melder synk "ok", men opgaven ikke står på serveren (eller i en anden udgave), sendes intet', async () => {
  const t = now_(); assert.match((await t.run({ sync: async () => true })).queued, /serveren/); assert.equal(t.posts(), 0);
  const u = now_(); assert.match((await u.run({ sync: async () => { u.push(); for (const r of u.rows.values()) r.completion.opId = 'anden'; return true; } })).queued, /serveren/); assert.equal(u.posts(), 0);
  const w = now_({ economic: () => new EconomicApi(w.call, w.db.settings.economic) }); assert.match((await w.run()).queued, /serveren/); assert.equal(w.posts(), 0, 'uden adgang til serverens kopi');
  assert.equal((await t.run()).link.status, 'kladde', 'næste forsøg, når opgaven er på serveren');
});

/* ---- "Fjern valgte" i fakturakøen: to enheder med hver sin database, rigtig synk (sync.js), rigtig serverkode og efterlignet lås ---- */
const clone = (x) => structuredClone(x); const TODAY = '2026-11-30', NEXT = '2026-12-31';
async function two(over = {}) {
  const t = setup(); const v = t.task({ price: 1000, employeeId: 'e2', pct: 35, ...over }); const srv = new MemoryBackend(); const dev = (db) => { const d = { db, net: true, lose: false }; const b = srv.as('admin');
    const backend = { pull: async (...a) => { if (!d.net) throw new Error('intet net'); return b.pull(...a); }, pushCas: async (...a) => { if (!d.net) throw new Error('intet net'); const r = await b.pushCas(...a); if (d.lose) { d.net = false; throw new Error('svaret gik tabt'); } return r; } };
    d.e = new SyncEngine({ backend, state: { orgId: 'o' }, role: 'admin' }); d.sync = () => d.e.sync(d.db).then(() => true, () => false); d.v = () => d.db.visits.find((x) => x.id === v.id); d.runs = () => S.payrollRuns(d.db).map((r) => r.totals.e2?.com);
    d.lock = { call: async (fn, a) => t.rest.lock[fn](a), visit: async (id) => clone(srv.store.rows['o|visit/' + id]?.data || null) }; Object.defineProperty(d, 'eco', { get: () => new EconomicApi(t.call, db.settings.economic, d.lock) }); // som i appen: læses ved hvert kald (synk skifter indstillingerne ud)
    d.drop = (send = d.sync) => S.undoReserved(d.db, admin, v.id, { economic: d.eco, send, reason: 'Fjernet fra fakturakøen', cancelTask: true }); d.bill = () => S.approveAndBook(d.db, admin, [v.id], d.eco); return d; };
  const A = dev(t.db); assert.ok(await A.sync()); const B = dev(freshDb()); assert.ok(await B.sync()); const fresh = async () => { const d = dev(freshDb()); assert.ok(await d.sync()); return d; };
  assert.equal(B.eco.agreement, '1', 'B er bekræftet til regnskabet og kan reelt fakturere'); return { t, v, A, B, fresh, warn: (d) => D.undoneInvoiced(d.db.visits, d.db.invoiceLinks).map((x) => x.id), drafts: () => Object.keys(t.rest.st.drafts).length };
}
test('fjern en opgave fra køen: fortrudt og aflyst i ét trin på alle enheder, også efter en slettet kladde, og en gammel enhed kan ikke fakturere den', async () => {
  for (const drafted of [false, true]) { const s = await two({ employeeId: null }); s.t.db.vdraft = {};
    if (drafted) { const [l] = await s.A.bill(); await assert.rejects(s.A.drop(), /på en faktura/); assert.equal(s.A.v().status, 'udfoert'); delete s.t.rest.st.drafts[l.draftNumber]; await S.releaseDraft(s.A.db, admin, l.id, s.A.eco); }
    await s.A.drop(); assert.equal(s.A.v().status, 'aflyst'); assert.equal(S.billableQueue(s.A.db).length, 0); assert.equal(s.B.v().status, 'udfoert', 'B har ikke hørt det'); await s.B.bill(); assert.equal(s.drafts(), 0); await s.B.sync(); await s.A.sync();
    for (const d of [s.A, s.B, await s.fresh()]) { assert.equal(d.v().status, 'aflyst'); assert.deepEqual(s.warn(d), []); } }
});
test('fjern en opgave med ekstraarbejde: ingen påmindelse bagefter; et fast besøg bliver kun planlagt igen', () => {
  const t = setup(); const p = t.task({ done: false }); const X = { text: 'Kvist', price: 50 }; S.registerVisit(t.db, admin, p.id, { result: 'udfoert', opId: 'p', extras: [X] }); S.undoRegistration(t.db, admin, p.id, { cancelTask: true }); assert.equal(t.db.visits.find((x) => x.id === p.id).status, 'aflyst'); assert.equal(S.missedExtras(t.db).length, 0); assert.equal(t.db.vdraft?.[p.id], undefined);
  S.registerVisit(t.db, admin, t.v.id, { result: 'udfoert', opId: 'f' }); S.undoRegistration(t.db, admin, t.v.id, { cancelTask: true }); assert.equal(t.db.visits.find((x) => x.id === t.v.id).status, 'planlagt');
});
test('B afregner lønnen, mens A venter på låsen: A afvises ud fra serverens kopi, intet er ændret, og låsen er sluppet', async () => {
  const s = await two(); const call = s.A.lock.call; s.A.lock.call = async (fn, a) => { const r = await call(fn, a); if (fn === 'invoice_reserve') { S.settlePayroll(s.B.db, admin, TODAY); assert.ok(await s.B.sync()); } return r; };
  const before = JSON.stringify(s.A.db); await assert.rejects(s.A.drop(), /lønnen er ændret/); assert.equal(JSON.stringify(s.A.db), before); s.A.lock.call = call; await s.A.sync();
  for (const d of [s.A, s.B, await s.fresh()]) { assert.equal(d.v().status, 'udfoert'); assert.deepEqual(d.runs(), [350]); assert.equal(S.payrollPending(d.db, NEXT).length, 0); }
  const [l] = await s.A.bill(); assert.equal(l.status, 'kladde', 'den kan stadig faktureres');
});
test('lønnen afregnes på enheden selv (eller hentes ved synk), mens fortrydelsen venter på låsen: afvises, også når serverens kopi ikke viser det endnu', async () => {
  const s = await two(); const call = s.A.lock.call; s.A.lock.call = async (fn, a) => { const r = await call(fn, a); if (fn === 'invoice_reserve') S.settlePayroll(s.A.db, admin, TODAY); return r; };
  await assert.rejects(s.A.drop(), /lønnen er ændret/); assert.equal(s.A.v().status, 'udfoert'); assert.deepEqual(s.A.runs(), [350]);
});
test('B afregner lønnen i det sidste øjeblik (efter kontrollen, før A skriver): kørslen består, og der kommer præcis én modpost', async () => {
  const s = await two(); await s.A.drop(async () => { S.settlePayroll(s.B.db, admin, TODAY); assert.ok(await s.B.sync()); return s.A.sync(); }); await s.B.sync();
  for (const d of [s.A, s.B, await s.fresh()]) { assert.equal(d.v().status, 'aflyst'); assert.deepEqual(d.runs(), [350]); const p = S.payrollPending(d.db, NEXT); assert.deepEqual(p.map((x) => x.com), [-350]); }
  S.settlePayroll(s.A.db, admin, NEXT); await s.A.sync(); const f = await s.fresh(); assert.deepEqual(f.runs().sort((a, b) => a - b), [-350, 350]); assert.equal(S.payrollPending(f.db, '2027-12-31').length, 0);
});
test('B har afregnet, men synker først efter at A har fjernet opgaven: samme resultat', async () => {
  const s = await two(); S.settlePayroll(s.B.db, admin, TODAY); await s.A.drop(); await s.B.sync(); await s.A.sync();
  for (const d of [s.A, s.B, await s.fresh()]) { assert.equal(d.v().status, 'aflyst'); assert.deepEqual(d.runs(), [350]); assert.deepEqual(S.payrollPending(d.db, NEXT).map((x) => x.com), [-350]); }
});
test('afregnet opgave fjernes fra køen: kørslen består, og beløbet trækkes fra én gang', async () => {
  const s = await two(); S.settlePayroll(s.A.db, admin, TODAY); await s.A.sync(); await s.A.drop(); const f = await s.fresh(); assert.equal(f.v().status, 'aflyst'); assert.deepEqual(f.runs(), [350]); assert.deepEqual(S.payrollPending(f.db, NEXT).map((x) => x.com), [-350]);
});
test('nettet ryger efter reservationen, og B fakturerer efter 601 sekunder: opgaven findes stadig, og fakturaen vises som forkert, når nettet er tilbage', async () => {
  const s = await two(); let sent; await s.A.drop(async () => { s.A.net = false; return (sent = await s.A.sync()); }); assert.equal(sent, false); assert.equal(s.A.v().status, 'aflyst');
  await s.B.bill(); assert.equal(s.drafts(), 0, 'låsen gælder stadig'); s.t.rest.st.now += 601e3; const l = await S.retryInvoice(s.B.db, admin, s.B.db.invoiceLinks[0].id, s.B.eco); assert.equal(l.status, 'kladde', l.error); assert.equal(s.drafts(), 1);
  await s.B.sync(); s.A.net = true; await s.A.sync(); await s.B.sync(); for (const d of [s.A, s.B, await s.fresh()]) { assert.equal(d.v().status, 'aflyst'); assert.deepEqual(s.warn(d), [s.v.id]); }
  s.B.db.settings.economic.autoBook = true; await S.bookInvoice(s.B.db, admin, l.id, s.B.eco); assert.equal(Object.keys(s.t.rest.st.booked).length, 0, 'bogføres ikke uafklaret');
  s.t.rest.st.drafts = {}; await S.releaseDraft(s.A.db, admin, l.id, s.A.eco); assert.deepEqual(s.warn(s.A), [], 'afklaret, når kladden er slettet');
});
test('serveren fik fortrydelsen, men svaret gik tabt: B kan ikke fakturere, heller ikke efter 601 sekunder, og næste synk er uden konflikt', async () => {
  const s = await two(); s.A.lose = true; let sent; await s.A.drop(async () => (sent = await s.A.sync())); assert.equal(sent, false); s.t.rest.st.now += 601e3; await s.B.bill(); assert.equal(s.drafts(), 0);
  Object.assign(s.A, { net: true, lose: false }); assert.ok(await s.A.sync()); await s.B.sync(); for (const d of [s.A, s.B, await s.fresh()]) { assert.equal(d.v().status, 'aflyst'); assert.deepEqual(s.warn(d), []); } assert.equal(s.A.e.s.conflicts.length, 0);
});
test('synk: lønstempler fra begge sider beholdes, uanset hvem der vinder', () => {
  const pay = (run, at) => ({ run, at, to: at, amounts: { e2: { base: 1, com: 1, pct: 1 } } }); const P = pay('p1', '2026-11-30'), Q = pay('p2', '2026-12-31'); const base = { id: 'v', status: 'udfoert', price: 1, completion: { opId: 'o', at: '1' }, history: [] }; const r = (l, s) => resolveConflict({ kind: 'visit', id: 'v', data: l }, { data: s }); const runs = (m, s) => D.payStamps(m.take === 'server' ? s : m.data).map((x) => x.run);
  const other = { ...base, completion: { opId: 'x', at: '2' } }, plan = { ...base, status: 'planlagt', completion: null };
  for (const [l, s] of [[base, base], [base, other], [plan, base], [base, plan], [plan, plan]]) for (const [pl, ps, want] of [[{}, { payroll: P }, ['p1']], [{ payroll: P }, {}, ['p1']], [{ payroll: P }, { payroll: P }, ['p1']], [{ payroll: P }, { payrollHist: [P], payroll: Q }, ['p1', 'p2']], [{ payrollHist: [P], payroll: Q }, { payroll: P }, ['p1', 'p2']], [{}, {}, []]]) {
    const a = { ...l, ...pl }, b = { ...s, ...ps }; const m = r(a, b); assert.deepEqual(runs(m, b), want, JSON.stringify([a, b])); assert.equal((m.take === 'server' ? b : m.data).status, (() => { const q = r(l, s); return (q.take === 'server' ? s : q.data).status; })(), 'samme vinder som uden løn'); }
});
test('to enheder afregner samtidig med hver sin sats: den kørsel, der står tilbage, har præcis det beløb, der blev eksporteret, og konflikten står i loggen', async () => {
  for (const first of ['A', 'B']) { const t = setup(); const srv = new MemoryBackend(); const dev = async (db) => { const e = new SyncEngine({ backend: srv.as('admin'), state: { orgId: 'o' }, role: 'admin' }); await e.sync(db); return { db, e, sync: () => e.sync(db) }; };
    S.registerVisit(t.db, admin, t.v.id, { result: 'udfoert', opId: 'o', at: '2026-11-03T10:00:00.000Z', price: 1000 }); const A = await dev(t.db), B = await dev(freshDb()); A.db.employees.find((e) => e.id === 'e1').commissionRate = 0.4; B.db.employees.find((e) => e.id === 'e1').commissionRate = 0.35;
    const amount = (r) => r?.lines.find((l) => l.visitId === t.v.id)?.com; const a = S.settlePayroll(A.db, admin, TODAY); await new Promise((r) => setTimeout(r, 3)); const b = S.settlePayroll(B.db, admin, TODAY); assert.deepEqual([amount(a), amount(b)], [400, 350]);
    const [x, y] = first === 'A' ? [A, B] : [B, A]; await x.sync(); await y.sync(); await x.sync(); const f = await dev(freshDb()); const runs = S.payrollRuns(f.db); const seen = [a, b].map((r) => amount(runs.find((q) => q.id === r.id))); assert.deepEqual(seen, first === 'A' ? [undefined, 350] : [400, undefined]);
    assert.ok(y.e.s.conflicts.some((c) => c.id === t.v.id && /TO ENHEDER/.test(c.note) && c.local.payroll && c.server.payroll)); }
});
