// Faktureringslisten: ret en linje, og fakturér det valgte med ét tryk. Kun syntetiske data; rigtig serverkode mod falsk e-conomic.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import { resolveConflict, SyncEngine, MemoryBackend } from '../js/sync.js';
import { freshDb } from '../js/seed.js';
import { EconomicApi } from '../js/adapters.js';
import { setup, admin } from './helpers/economic-server.mjs';

const clone = (x) => structuredClone(x); const AT = '2026-11-03T12:00:00.000Z', NOW = Date.parse('2026-11-04T10:00:00Z');
const X = { text: 'Kælderruder', price: 50, min: 5, rid: 'x1' };
function start(over = {}) { const t = setup(over); t.at = (v, extra = {}) => { S.registerVisit(t.db, admin, v.id, { result: 'udfoert', opId: 'o' + v.id, at: AT, ...extra }); return v.id; }; t.get = (id = t.v.id, d = t.db) => d.visits.find((x) => x.id === id);
  t.edit = (o = {}, id = t.v.id) => { const v = t.get(id); return S.editBilling(t.db, admin, id, { price: v.price, text: S.invoiceTextFor(t.db, v), extras: (v.extras || []).map((x, i) => ({ i, text: x.text, price: x.price })), ...o }); }; t.drafts = () => Object.values(t.rest.st.drafts); return t; }
const other = (t, n = 1) => t.db.visits.filter((v) => v.status === 'planlagt' && v.customerId !== t.c.id && !t.db.customers.find((c) => c.id === v.customerId).billTo).filter((v, i, a) => a.findIndex((w) => w.customerId === v.customerId) === i).slice(0, n);

test('ret pris, tekst og ekstraarbejde: kladden får det rettede, aftalen og registreringen er uændret, og ændringen kan spores', async () => {
  const t = start(); t.at(t.v, { extras: [X, { text: 'Tagvindue', price: 80, min: 0 }] }); const ag = clone(t.db.agreements), comp = clone(t.get().completion), before = D.visitTotal(t.get());
  t.edit({ price: '199.50', text: ' Vinduer og karme ', extras: [{ i: 0, text: 'Kælderruder (4)', price: 60 }, { text: 'Spejl', price: '25' }] });
  const v = t.get(); assert.deepEqual([v.price, v.invoiceText, v.extras.map((x) => [x.text, x.price])], [199.5, 'Vinduer og karme', [['Kælderruder (4)', 60], ['Spejl', 25]]]); assert.deepEqual([v.extras[0].rid, v.extras[0].min], ['x1', 5], 'samme ekstraopgave'); assert.ok(v.extras[1].rid);
  assert.deepEqual(t.db.agreements, ag); assert.deepEqual(v.completion, comp); assert.deepEqual(v.history.filter((h) => h.action === 'rettet').map((h) => [h.from, h.to]), [[before, 284.5]]); assert.ok(t.db.audit.some((a) => a.action === 'visit.billEdit'));
  const [l] = await S.billVisits(t.db, admin, [v.id], t.api); assert.equal(l.status, 'kladde', l.error); const [d] = t.drafts(); assert.deepEqual(d.lines.map((x) => x.unitNetPrice), [199.5, 60, 25]); assert.ok(d.lines[0].description.startsWith('Vinduer og karme')); assert.equal(Object.keys(t.rest.st.booked).length, 0, 'kun kladde'); assert.deepEqual(D.undoneInvoiced(t.db.visits, t.db.invoiceLinks), []);
});
test('ugyldige rettelser, andre end admin, og besøg på en faktura: intet ændres', async () => {
  const t = start(); t.at(t.v, { extras: [X] }); const snap = JSON.stringify(t.db); for (const [o, re] of [[{ price: '' }, /pris/], [{ price: -1 }, /pris/], [{ price: 'x' }, /pris/], [{ text: ' ' }, /betale for/], [{ extras: [{ text: '', price: 5 }] }, /ekstraarbejdet/], [{ extras: [{ text: 'a', price: '' }] }, /pris/]]) assert.throws(() => t.edit(o), re);
  assert.throws(() => S.editBilling(t.db, { id: 'm', role: 'medarbejder', employeeId: 'e2' }, t.v.id, { price: 1, text: 'x' })); assert.throws(() => S.editBilling(t.db, admin, t.v.id, { price: 1, text: 'x' }, 'gammel nøgle'), /ændret imens/); t.edit(); assert.equal(JSON.stringify(t.db), snap, 'uden ændring gemmes intet');
  await S.billVisits(t.db, admin, [t.v.id], t.api); assert.throws(() => t.edit({ price: 1 }), /på en faktura/);
});
test('rettet pris følger med i provisionen; er lønnen afregnet, reguleres den én gang', () => {
  const t = start(); t.at(t.v, { split: [{ employeeId: 'e2', pct: 35 }] }); t.edit({ price: 1000 }); const sum = () => S.payrollPending(t.db, '2099-01-01').filter((l) => l.visitId === t.v.id).map((l) => l.com); assert.deepEqual(sum(), [350]); S.settlePayroll(t.db, admin, '2099-01-01'); assert.deepEqual(sum(), []); t.edit({ price: 800 }); assert.deepEqual(sum(), [-70]);
});
test('fortrydes en rettet registrering, følger rettelsen ikke med til den næste', () => {
  const t = start(); const price = t.v.price, text = S.invoiceTextFor(t.db, t.v); t.at(t.v); t.edit({ price: 999, text: 'Kun i dag' }); S.undoRegistration(t.db, admin, t.v.id); assert.deepEqual([t.get().price, S.invoiceTextFor(t.db, t.get())], [price, text]); t.at(t.v, { at: '2026-11-05T10:00:00.000Z' }); assert.equal(D.editedAt(t.get()), '');
});
test('ét tryk: alle valgte kunder får hver sin kladde, også når en af dem fejler, og næste tryk laver kun den manglende', async () => {
  const t = start(); const ids = [t.v, ...other(t, 4)].map((v) => t.at(v)); t.rest.st.reject = 1; const steps = []; const r = await S.billVisits(t.db, admin, ids, t.api, { progress: (i, n) => steps.push([i, n]) }); const count = (s) => r.filter((l) => l.status === s).length;
  assert.equal(count('kladde') + count('kobling') + count('fejl'), 5); assert.equal(count('fejl'), 1); assert.deepEqual(steps.at(-1), [5, 5]); const n = t.drafts().length; const left = S.billableQueue(t.db).map((v) => v.id).filter((id) => ids.includes(id)); assert.equal(left.length, 1); t.rest.st.now += 601e3;
  await S.billVisits(t.db, admin, left, t.api); assert.equal(t.drafts().length, n + 1); await S.billVisits(t.db, admin, ids, t.api); assert.equal(t.drafts().length, n + 1, 'igen: intet nyt');
});
test('månedskunder: ikke valgt på forhånd før den 1., og altid samlet på én faktura – også når der trykkes i hånden', async () => {
  const t = start(); const [o] = other(t); t.c.invoiceInterval = 'maaned'; const w = t.db.visits.find((x) => x.status === 'planlagt' && x.customerId === t.c.id && x.id !== t.v.id); const ids = [t.at(t.v), t.at(w), t.at(o)];
  const nov = S.billWait(t.db, NOW), dec = S.billWait(t.db, Date.parse('2026-12-01T08:00:00Z')); assert.deepEqual(ids.map((id) => nov(t.get(id))?.why ?? null), ['maaned', 'maaned', null]); assert.deepEqual(ids.map((id) => dec(t.get(id))), [null, null, null]);
  assert.equal(t.db.settings.perCustomerInvoice ?? false, false); const r = await S.billVisits(t.db, admin, ids, t.api); assert.deepEqual(r.map((l) => l.visitIds.length).sort(), [1, 2]);
});
test('ikke valgt på forhånd: før faktureret, 0 kr, og huse, der venter på betaleren', async () => {
  const t = start(); const [o, z] = other(t, 2); t.at(t.v); t.at(z); t.edit({ price: 0 }, z.id); t.db.customers.find((c) => c.id === o.customerId).billTo = z.customerId; t.db.customers.find((c) => c.id === z.customerId).invoiceInterval = 'betaler'; t.at(o, { at: '2026-11-04T08:00:00.000Z' });
  const [l] = await S.billVisits(t.db, admin, [t.v.id], t.api); t.rest.st.drafts = {}; await S.releaseDraft(t.db, admin, l.id, t.api); const w = S.billWait(t.db, NOW); assert.deepEqual([t.v, z, o].map((v) => w(t.get(v.id))?.why), ['tidligere', 'nul', 'betaler']);
});
test('billKey fanger alt, der ændrer fakturaen', () => {
  const t = start(); t.at(t.v, { extras: [X] }); const k = () => S.billKey(t.db, t.get()); const k0 = k(); t.get().history.push({ at: 'x', action: 'note' }); assert.equal(k(), k0);
  for (const f of [(v) => (v.price += 1), (v) => (v.extras = []), (v) => (v.invoiceText = 'nyt'), (v) => (v.completion.at = AT + '1'), (v) => (v.status = 'delvis'), (v) => (delete v.invoiceText), () => (t.db.agreements.find((a) => a.id === t.v.agreementId).invoiceText = 'Ny aftaletekst'), () => (t.c.billTo = other(t)[0].customerId)]) { const b = k(); f(t.get()); assert.notEqual(k(), b, String(f)); }
});
test('automatikken slået fra på én enhed gælder på alle, også mod en ældre ændring på den gamle automatik-enhed', () => {
  const s = { economic: {} }; S.moveAutoRunner(s, { id: 'd1' }, NOW); assert.ok(S.mayRunAuto(s, { id: 'd1' }, NOW + 3600e3)); const old = clone(s); S.stopAutoRunner(s, NOW + 1000); assert.equal(S.mayRunAuto(s, { id: 'd1' }, NOW + 3600e3), false);
  old.andet = 1; const m = resolveConflict({ kind: 'settings', id: 'main', data: { settings: old } }, { data: { settings: s } }); assert.equal(m.data.settings.economic.autoDevice, null); assert.equal(m.data.settings.andet, 1);
});
test('afbrudt midt i et tryk: besøget kommer på listen igen efter 5 minutter, og næste tryk giver kun én kladde', async () => {
  const t = start(); t.at(t.v); const [l] = await S.billVisits(t.db, admin, [t.v.id], t.api); Object.assign(l, { status: 'afventer', draftNumber: null, pendingAt: new Date(NOW).toISOString() }); assert.equal(S.resumeStuck(t.db, admin, { nowMs: NOW + 4 * 60e3 }), 0); assert.equal(S.billableQueue(t.db).length, 0); assert.equal(S.resumeStuck(t.db, admin, { nowMs: NOW + 6 * 60e3 }), 1);
  await S.billVisits(t.db, admin, S.billableQueue(t.db).map((v) => v.id), t.api); assert.equal(l.status, 'kladde'); assert.equal(t.drafts().length, 1);
});
/* to enheder */
async function two(t) { const srv = new MemoryBackend(); const dev = (db) => { const e = new SyncEngine({ backend: srv.as('admin'), state: { orgId: 'o' }, role: 'admin' }); return { db, sync: () => e.sync(db) }; }; const A = dev(t.db); await A.sync(); const B = dev(freshDb()); await B.sync(); return { A, B }; }
test('to enheder: en rettelse overlever, at den anden enhed samtidig afregner løn, i begge synkrækkefølger; den nyeste af to rettelser gælder', async () => {
  for (const first of ['A', 'B']) { const t = start(); t.at(t.v, { split: [{ employeeId: 'e2', pct: 35 }], extras: [X] }); const s = await two(t); t.edit({ price: 1000, text: 'Rettet', extras: [] }); S.settlePayroll(s.B.db, admin, '2099-01-01'); const [p, q] = first === 'A' ? [s.A, s.B] : [s.B, s.A]; await p.sync(); await q.sync(); await p.sync();
    for (const d of [s.A.db, s.B.db]) { const v = t.get(t.v.id, d); assert.deepEqual([v.price, v.invoiceText, v.extras, !!v.payroll], [1000, 'Rettet', [], true], first); assert.ok(D.editedAt(v)); } }
  for (const first of ['A', 'B']) { const t = start(); t.at(t.v); const s = await two(t); t.edit({ price: 500 }); await new Promise((r) => setTimeout(r, 3)); S.editBilling(s.B.db, admin, t.v.id, { price: 600, text: 'B' }); const [p, q] = first === 'A' ? [s.A, s.B] : [s.B, s.A]; await p.sync(); await q.sync(); await p.sync(); for (const d of [s.A.db, s.B.db]) assert.deepEqual([t.get(t.v.id, d).price, t.get(t.v.id, d).invoiceText], [600, 'B']); }
});
test('faktureret til den gamle pris på en anden enhed, mens der rettes: det vises, og kladden bogføres ikke', async () => {
  const t = start({ autoBook: true }); t.at(t.v); const b = clone(t.db); const api = new EconomicApi(t.call, b.settings.economic, t.api.lock); b.settings.economic.autoBook = false; const [l] = await S.billVisits(b, admin, [t.v.id], api); assert.equal(l.status, 'kladde'); t.edit({ price: 777 });
  const join = { ...t.db, invoiceLinks: [clone(l)] }; assert.deepEqual(D.undoneInvoiced(join.visits, join.invoiceLinks).map((v) => v.id), [t.v.id]); await S.bookInvoice(join, admin, l.id, t.api); assert.match(join.invoiceLinks[0].error, /rettet/);
  const [m] = await S.billVisits(t.db, admin, [t.v.id], t.api); assert.equal(t.drafts().length + Object.keys(t.rest.st.booked).length, 1); assert.equal(m.status, 'kladde', 'finder den gamle kladde og bogfører den ikke'); assert.deepEqual(D.undoneInvoiced(t.db.visits, t.db.invoiceLinks).map((v) => v.id), [t.v.id]);
});
test('ingen falsk alarm: rettet, kladden oprettet, og svaret gik tabt', async () => {
  const t = start(); t.at(t.v); t.edit({ price: 777 }); t.rest.st.lose['POST/invoices/drafts'] = 1; const [l] = await S.billVisits(t.db, admin, [t.v.id], t.api); assert.equal(l.status, 'fejl'); t.rest.st.now += 601e3; await S.billVisits(t.db, admin, [t.v.id], t.api); assert.equal(l.status, 'kladde', l.error); assert.equal(t.drafts().length, 1); assert.deepEqual(D.undoneInvoiced(t.db.visits, t.db.invoiceLinks), []);
});
test('en udført opgave uden aftale fylder ikke i dagens tid eller kørsel; skal den laves en bestemt dag, tæller den med, til den er udført', () => {
  const t = start(); const day = t.db.visits.find((v) => v.status === 'planlagt').plannedDate; const sum = () => JSON.stringify(S.dayTotals(t.db, day, day)); const before = sum(); const task = (done) => S.addTask(t.db, admin, { customerId: t.c.id, addressId: t.db.addresses.find((a) => a.customerId === t.c.id).id, text: 'Ordre', price: 500, date: day, durationMin: 90, done }, { nowIso: day + 'T12:00:00.000Z' });
  const v = task(true); assert.equal(D.offPlan(v), true); assert.equal(sum(), before); assert.ok(S.billableQueue(t.db).some((x) => x.id === v.id), 'men den skal faktureres');
  const p = task(false); assert.equal(D.offPlan(p), false); assert.notEqual(sum(), before); S.registerVisit(t.db, admin, p.id, { result: 'udfoert', opId: 'p' }); assert.equal(sum(), before);
  assert.equal(D.offPlan(t.v), false); assert.equal(D.offPlan({ ...v, routeId: 'r1' }), false, 'på en rute hører den til dagen'); S.undoRegistration(t.db, admin, v.id, { cancelTask: true }); assert.equal(D.offPlan(t.get(v.id)), true, 'aflyst fra køen');
});
/* det, der blev trykket ja til, må ikke ændre sig undervejs (synk fra en anden enhed, mens der ventes på e-conomic) */
const ok = (t, ids) => S.approval(t.db, { ids, keys: new Map(ids.map((id) => [id, S.billKey(t.db, t.get(id))])), real: true });
const during = (t, op, fn, nth = 1) => { const f = t.api[op].bind(t.api); let n = 0; t.api[op] = async (...a) => { const r = await f(...a); if (++n === nth) fn(); return r; }; };
const booked = (t) => Object.values(t.rest.st.booked);
test('almindelig kunde og månedskunde: ændres månedskundens pris, mens den første laves, stoppes kun den, og den nye pris faktureres ikke', async () => {
  for (const op of ['createDraftInvoice', 'findBooked']) { const t = start({ autoBook: true }); const [o] = other(t); t.db.customers.find((c) => c.id === o.customerId).invoiceInterval = 'maaned'; const ids = [t.at(t.v), t.at(o)]; const a = ok(t, ids); during(t, op, () => (t.get(o.id).price = 900));
    const r = await S.billVisits(t.db, admin, ids, t.api, { approved: a }); assert.deepEqual(r.map((l) => l.status), ['bogført', 'stoppet'], op); assert.match(r[1].error, /ændret/); assert.equal(booked(t).length, 1); assert.equal(t.drafts().length, 0); assert.deepEqual(S.billableQueue(t.db).map((v) => v.id).filter((id) => ids.includes(id)), [o.id]); }
});
test('ændres pris, modtager eller mailadresse lige før kladden sendes, sendes intet, og det kan faktureres bagefter – også med ændret ekstraarbejde', async () => {
  for (const op of ['findBooked', 'createCustomer']) for (const f of [(t) => (t.get().price = 900), (t) => (t.c.email = 'ny@example.com'), (t) => (t.c.billing = { address: 'Nyvej 1', zipCity: '9870 Sindal' }), (t) => (t.get().extras = [{ ...X, text: 'Andet', rid: 'x2' }])]) { const t = start({ autoBook: true }); t.at(t.v, { extras: [X] }); const a = ok(t, [t.v.id]); during(t, op, () => f(t));
    const [l] = await S.billVisits(t.db, admin, [t.v.id], t.api, { approved: a }); assert.equal(l.status, 'fejl', String(f)); assert.match(l.error, /Stoppet/); assert.equal(t.drafts().length + booked(t).length, 0); const [m] = await S.billVisits(t.db, admin, [t.v.id], t.api, { approved: ok(t, [t.v.id]) }); assert.equal(m.status, 'bogført', m.error); assert.equal(booked(t)[0].netAmount, D.visitTotal(t.get())); }
});
test('ændres noget efter kladden, men før bogføringen, bogføres der ikke: pris, mailvalg, regnskab eller "kun kladder"', async () => {
  for (const f of [(t) => (t.get().price = 900), (t) => (t.db.settings.economic.sendEmail = true), (t) => (t.db.settings.economic.confirmedAgreement = '2'), (t) => (t.db.settings.economic.autoBook = false)]) { const t = start({ autoBook: true, sendEmail: false }); t.at(t.v); const a = ok(t, [t.v.id]); assert.deepEqual([a.book, a.mail], [true, false]); during(t, 'createDraftInvoice', () => f(t));
    const [l] = await S.billVisits(t.db, admin, [t.v.id], t.api, { approved: a }); assert.equal(l.status, 'kladde', String(f)); if (t.db.settings.economic.autoBook) assert.match(l.error, /Stoppet|ændret undervejs/, String(f)); assert.equal(booked(t).length, 0); assert.equal(t.drafts().length, 1); }
  { const t = start(); t.at(t.v); const a = ok(t, [t.v.id]); assert.equal(S.stopReason(t.db, a, [t.v.id]), null); t.db.settings.economic.confirmedAgreement = '2'; assert.match(S.stopReason(t.db, a, [t.v.id]), /forbindelsen/, 'et andet regnskab, også ved kladder'); }
  // også i det allersidste opslag før selve bogføringen
  const t = start({ autoBook: true, sendEmail: false }); t.at(t.v); const a = ok(t, [t.v.id]); during(t, 'findBooked', () => (t.db.settings.economic.sendEmail = true), 2); const [l] = await S.billVisits(t.db, admin, [t.v.id], t.api, { approved: a }); assert.equal(l.status, 'kladde'); assert.match(l.error, /mail/); assert.equal(booked(t).length, 0);
});
test('trykket gjaldt kladder: slås bogføring til undervejs, bliver det ved kladder', async () => {
  const t = start(); const ids = [t.v, ...other(t, 2)].map((v) => t.at(v)); const a = ok(t, ids); assert.equal(a.book, false); during(t, 'createDraftInvoice', () => (t.db.settings.economic.autoBook = true)); const r = await S.billVisits(t.db, admin, ids, t.api, { book: true, approved: a }); assert.deepEqual(r.map((l) => l.status), ['kladde', 'kladde', 'kladde']); assert.equal(booked(t).length, 0);
});
test('er kladdens beløb rettet i e-conomic, bogføres den ikke ud fra et tryk på listen', async () => {
  const t = start({ autoBook: true }); t.at(t.v); const a = ok(t, [t.v.id]); during(t, 'createDraftInvoice', () => { const d = t.drafts()[0]; d.netAmount += 100; d.grossAmount += 125; }); const [l] = await S.billVisits(t.db, admin, [t.v.id], t.api, { approved: a }); assert.equal(l.status, 'kladde'); assert.match(l.error, /andet end på listen/); assert.equal(booked(t).length, 0);
});
test('kobling, betalingsfrist, besked eller opsætning ændres efter trykket: før kladden sendes intet, og efter den bogføres der ikke', async () => {
  const e = (t) => t.db.settings.economic; const fs = { nummer: (t) => (t.c.economicNumber = 4242), 'kobling fjernet': (t) => { delete t.c.economicNumber; delete t.c.economicSynced; }, regnskab: (t) => (t.c.economicAgreement = '9'), frist: (t) => (t.c.paymentDays = 30), besked: (t) => (t.c.invoiceNote = { text: 'Ny besked', every: true }), cvr: (t) => (t.c.cvr = '12345678'),
    layout: (t) => (e(t).layout = 99), vare: (t) => (e(t).product = '9'), momszone: (t) => (e(t).vatZone = 3), betingelse: (t) => (e(t).termByDays = { 8: 7 }) };
  for (const [name, f] of Object.entries(fs)) for (const [op, drafts] of [['findBooked', 0], ['createDraftInvoice', 1]]) { const t = start({ autoBook: true }); t.at(t.v); Object.assign(t.c, { economicNumber: 1234, economicSynced: true, economicAgreement: '1' }); t.rest.st.customers[1234] = { customerNumber: 1234, name: t.c.name }; const a = ok(t, [t.v.id]); during(t, op, () => f(t));
    const [l] = await S.billVisits(t.db, admin, [t.v.id], t.api, { approved: a }); assert.match(l.error || '', /Stoppet/, name + op); assert.equal(booked(t).length, 0, name + op); assert.equal(t.drafts().length, drafts, name + op); }
});
test('kunden kobles af trykket selv, og rækkefølgen af frister fra databasen betyder intet: der bogføres som normalt; skifter koblingen lige efter, sendes intet', async () => {
  const t = start({ autoBook: true, termByDays: { 8: 1, 30: 2 } }); const o = other(t)[0]; const c2 = t.db.customers.find((c) => c.id === o.customerId); const ids = [t.at(t.v), t.at(o)]; t.c.invoiceNote = { text: 'Kun næste', every: false }; const a = ok(t, ids); t.db.settings.economic.termByDays = Object.fromEntries([[30, 2], [8, 1]]);
  const r = await S.billVisits(t.db, admin, ids, t.api, { approved: a }); assert.deepEqual(r.map((l) => [l.status, l.error ?? null]), [['bogført', null], ['bogført', null]]); assert.ok(t.c.economicNumber && c2.economicNumber);
  const u = start({ autoBook: true }); u.at(u.v); const b = ok(u, [u.v.id]); const zone = u.api.createDraftInvoice; let sent = 0; u.api.createDraftInvoice = (...x) => { sent++; return zone.apply(u.api, x); }; during(u, 'createCustomer', () => { const i = u.db.customers.indexOf(u.c); u.db.customers[i] = { ...clone(u.c), economicNumber: 777 }; }); const [l] = await S.billVisits(u.db, admin, [u.v.id], u.api, { approved: b }); assert.match(l.error, /kobling/); assert.equal(sent, 0);
});
test('en kladde, der fandtes i forvejen med samme beløb, men en anden modtager, bogføres ikke ud fra listen; i hånden kan den', async () => {
  for (const how of ['tabt svar', 'samtidig']) { const t = start({ autoBook: true }); t.at(t.v); const q = clone(t.db); const first = S.approval(q, { ids: [t.v.id], keys: new Map([[t.v.id, S.billKey(q, t.get(t.v.id, q))]]), real: true }); const other1 = new EconomicApi(t.call, q.settings.economic);
    const make = async () => { await S.billVisits(q, admin, [t.v.id], other1, { approved: { ...first, book: false } }); t.drafts()[0].recipient.name = 'En anden'; }; if (how === 'tabt svar') await make(); else { const f = t.api.createCustomer.bind(t.api), g = t.api.findCustomer.bind(t.api); t.api.findCustomer = async (...a) => { const r = await g(...a); await make(); t.rest.st.customers = {}; return r; }; t.api.createCustomer = f; }
    const [l] = await S.billVisits(t.db, admin, [t.v.id], t.api, { approved: ok(t, [t.v.id]) }); assert.equal(l.status, 'kladde', how + l.error); assert.match(l.error, /fandtes allerede/, how); assert.equal(booked(t).length, 0); assert.equal(t.drafts().length, 1); await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'bogført', l.error); }
});
