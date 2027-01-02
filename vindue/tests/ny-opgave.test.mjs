// "+ Ny opgave" på kundekortet: én opgave med pris, klar til fakturering eller planlagt
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import { EconomicApi } from '../js/adapters.js';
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

test('slet en opgave fra køen: registreringen fortrydes gennem låsen, og opgave og aftale forsvinder – også efter en slettet kladde', async () => {
  for (const drafted of [false, true]) { const t = setup(); const nv = t.db.visits.length, na = t.db.agreements.length; const v = t.task(); const rows = new Map();
    const eco = new EconomicApi(t.call, t.db.settings.economic, { call: async (fn, a) => t.rest.lock[fn](a), visit: async (id) => rows.get(id) || null }); const undo = () => S.undoReserved(t.db, admin, v.id, { economic: eco, send: async () => true });
    assert.throws(() => S.dropTask(t.db, admin, v.id), /fortryd registreringen/);
    if (drafted) { const [l] = await S.approveAndBook(t.db, admin, [v.id], eco); await assert.rejects(undo(), /på en faktura/); delete t.rest.st.drafts[l.draftNumber]; await S.releaseDraft(t.db, admin, l.id, eco); }
    await undo(); assert.throws(() => S.dropTask(t.db, { id: 'm', role: 'employee' }, v.id), /Ingen adgang/); assert.equal(S.dropTask(t.db, admin, v.id), true); assert.deepEqual([t.db.visits.length, t.db.agreements.length, S.billableQueue(t.db).length], [nv, na, 0]);
    await assert.rejects(t.call('createInvoiceDraft', { reference: 'SV-gammel', visitIds: [v.id], customerNumber: 1, lines: [{ description: 'x', quantity: 1, unitNetPrice: 1 }], settings: t.db.settings.economic, idem: 'g', knowsFound: true }).then((r) => { if (r.state) throw new Error(r.state); }), /conflict/, 'en enhed, der ikke har hørt det, kan ikke fakturere den');
    await S.syncPayments(t.db, eco, admin); assert.equal(Object.keys(t.rest.st.drafts).length, 0); }
});
test('et fast besøg slettes aldrig af dropTask', () => {
  const t = setup(); const n = t.db.visits.length; assert.equal(S.dropTask(t.db, admin, t.v.id), false); assert.equal(t.db.visits.length, n);
});

/** Opgave med 35 % provision (350 kr), afregnet i en lønkørsel. */
function paid() { const t = setup(); const v = t.task({ price: 1000, employeeId: 'e2', pct: 35 }); const run = S.settlePayroll(t.db, admin, '2026-11-30'); assert.equal(run.totals.e2.com, 350);
  t.eco = new EconomicApi(t.call, t.db.settings.economic, { call: async (fn, a) => t.rest.lock[fn](a), visit: async () => null }); return Object.assign(t, { id: v.id }); }
test('lønafregnet opgave kan ikke slettes: afvises før noget ændres, og låsen slippes', async () => {
  const t = paid(); const v = () => t.db.visits.find((x) => x.id === t.id); const snap = JSON.stringify(t.db); assert.match(S.dropBlock(v()), /afregnet/);
  await assert.rejects(S.undoReserved(t.db, admin, t.id, { economic: t.eco, send: async () => true, guard: S.dropBlock }), /afregnet/); assert.equal(JSON.stringify(t.db), snap); assert.throws(() => S.dropTask(t.db, admin, t.id), /afregnet/); assert.equal(JSON.stringify(t.db), snap);
  const [l] = await S.approveAndBook(t.db, admin, [t.id], t.eco); assert.equal(l.status, 'kladde', 'den kan stadig faktureres');
});
test('lønafregnes opgaven på en anden enhed, mens fortrydelsen venter på låsen, afvises den stadig', async () => {
  const t = setup(); const v = t.task({ price: 1000, employeeId: 'e2', pct: 35 }); const eco = new EconomicApi(t.call, t.db.settings.economic, { call: async (fn, a) => { const r = t.rest.lock[fn](a); if (fn === 'invoice_reserve') S.settlePayroll(t.db, admin, '2026-11-30'); return r; }, visit: async () => null });
  await assert.rejects(S.undoReserved(t.db, admin, v.id, { economic: eco, send: async () => true, guard: S.dropBlock }), /afregnet/); assert.equal(t.db.visits.find((x) => x.id === v.id).status, 'udfoert'); assert.equal(S.payrollRuns(t.db)[0].totals.e2.com, 350);
});
test('den anviste vej – fortryd og aflys – bevarer lønkørslen og giver præcis én modpost', async () => {
  const t = paid(); await S.undoReserved(t.db, admin, t.id, { economic: t.eco, send: async () => true }); assert.throws(() => S.dropTask(t.db, admin, t.id), /afregnet/, 'heller ikke efter fortrydelsen'); S.registerVisit(t.db, admin, t.id, { result: 'aflyst', opId: 'a', note: 'x', at: '2026-11-04T10:00:00Z' });
  const p = S.payrollPending(t.db, '2026-12-31'); assert.equal(p.length, 1); const r = S.settlePayroll(t.db, admin, '2026-12-31'); assert.equal(r.totals.e2.com, -350); assert.equal(S.payrollPending(t.db, '2026-12-31').length, 0); assert.deepEqual(S.payrollRuns(t.db).map((x) => x.totals.e2.com).sort((a, b) => a - b), [-350, 350]);
});
