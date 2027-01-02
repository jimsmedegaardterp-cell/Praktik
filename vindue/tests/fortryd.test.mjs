// Fortryd en registrering (#118 punkt 7). Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as SY from '../js/sync.js';
import { restoreBackup } from '../js/restore.js';
import { seedDb, freshDb } from '../js/seed.js';
import { setup as eco, done, later } from './helpers/economic-server.mjs';

const T = '2027-01-08'; const admin = { id: 'u1', role: 'admin', employeeId: 'e1' }; const clone = (x) => structuredClone(x);
const X = { text: 'Tagrende', price: 500, min: 20 }; const SP = [{ employeeId: 'e2', pct: 35 }];
const start = () => { const db = seedDb(T); db.invoiceLinks = []; const v = db.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt'); return { db, v, now: (d = db) => d.visits.find((x) => x.id === v.id) }; };
const reg = (db, v, over = {}) => S.finishRoute(db, admin, [{ visitId: v.id, result: 'udfoert', extras: [X], split: SP, ...over }]);

test('Fortryd: planlagt igen, oprindelig pris, ekstraopgave og provision i kladden, og kan registreres igen', () => {
  const { db, v, now } = start(); const price = v.price; const c = db.customers.find((x) => x.id === v.customerId); c.rememberNext = 'Tag stige';
  S.registerVisit(db, admin, v.id, { result: 'delvis', opId: 'o1', price: 100, extras: [X], split: SP, cashAmount: 50 }); assert.equal(c.rememberNext, '');
  S.undoRegistration(db, admin, v.id, { reason: 'Forkert tryk' }); const u = now();
  assert.deepEqual([u.status, u.completion, u.price, u.extras, u.split], ['planlagt', null, price, undefined, undefined]); assert.deepEqual(db.vdraft[v.id], { extras: [X], split: SP });
  assert.equal(c.rememberNext, 'Tag stige'); assert.equal(D.invoiceQueue(db.visits, []).some((x) => x.id === v.id), false);
  assert.ok(u.history.some((h) => h.action === 'fortrudt' && h.note === 'Forkert tryk')); assert.ok(db.audit.some((a) => a.action === 'visit.undo'));
  assert.equal(S.finishBulk(db, admin, [u]).done, 1); assert.deepEqual([now().status, now().extras, now().split], ['udfoert', [X], SP]); assert.equal(c.rememberNext, '');
});

test('Samme knap igen efter fortrydelse registrerer på ny (samme opId)', () => {
  const { db, v, now } = start(); assert.equal(reg(db, v).done, 1); S.undoRegistration(db, admin, v.id); assert.equal(reg(db, v).done, 1); assert.equal(now().status, 'udfoert');
  for (const result of ['aflyst', 'forgaeves']) { const s = start(); reg(s.db, s.v, { result }); S.undoRegistration(s.db, admin, s.v.id); assert.equal(s.now().status, 'planlagt', result); }
});

test('Gammel "husk"-note fra en tidligere registrering kommer ikke tilbage', () => {
  const { db, v } = start(); const c = db.customers.find((x) => x.id === v.customerId); c.rememberNext = 'Gammel'; reg(db, v); S.undoRegistration(db, admin, v.id);
  c.rememberNext = ''; reg(db, v); S.undoRegistration(db, admin, v.id); assert.equal(c.rememberNext, '');
});

test('Kun admin, kun registrerede besøg, og ikke når en faktura findes eller kan findes', () => {
  const { db, v, now } = start(); assert.throws(() => S.undoRegistration(db, admin, v.id), /ikke registreret/); reg(db, v);
  assert.throws(() => S.undoRegistration(db, { id: 'u2', role: 'medarbejder', employeeId: 'e2' }, v.id));
  for (const [l, ok] of [[{ status: 'afventer' }], [{ status: 'fejl' }], [{ status: 'kladde' }], [{ status: 'bogført' }], [{ status: 'bogført', archived: true }], [{ status: 'krediteret' }], [{ status: 'annulleret' }], [{ status: 'kobling' }],
    [{ status: 'erstattet' }, 1], [{ status: 'krediteret', released: true }, 1], [{ status: 'annulleret', released: true }, 1]]) {
    db.invoiceLinks = [{ id: 'l', visitIds: [v.id], ...l }]; assert.equal(D.undoBlock(now(), db.invoiceLinks) === null, !!ok, JSON.stringify(l)); if (!ok) assert.throws(() => S.undoRegistration(db, admin, v.id)); }
  assert.equal(now().status, 'udfoert');
});

test('Afregnet løn: fortrydelse giver en modpost, og ny registrering udligner den', () => {
  const { db, v } = start(); reg(db, v); const day = new Date().toISOString().slice(0, 10); const sum = () => S.payrollTotals(S.payrollPending(db, '2099-01-01').filter((l) => l.visitId === v.id)).e2?.com || 0;
  const com = sum(); assert.ok(com > 0); S.settlePayroll(db, admin, day); assert.equal(sum(), 0);
  S.undoRegistration(db, admin, v.id); assert.equal(sum(), -com); reg(db, v); assert.equal(sum(), 0);
});

test('Synk: fortrydelsen vinder over netop den registrering – begge veje – men ikke over en ny', () => {
  const { db, v, now } = start(); reg(db, v); const old = clone(now()); S.undoRegistration(db, admin, v.id); const undone = clone(now());
  const edited = { ...old, extras: [{ ...X, fast: { mode: 'hver', done: 'ok' } }] }; const rec = (data) => ({ kind: 'visit', id: v.id, data });
  const a = SY.resolveConflict(rec(undone), rec(edited)); assert.equal(a.take, 'local'); assert.equal(a.data.status, 'planlagt');
  assert.equal(SY.resolveConflict(rec(edited), rec(undone)).take, 'server');
  const fresh = { ...old, completion: { ...old.completion, at: '2099-01-01T10:00:00.000Z' } };
  assert.equal(SY.resolveConflict(rec(fresh), rec(undone)).data.status, 'udfoert'); assert.notEqual(SY.resolveConflict(rec(undone), rec(fresh)).take, 'local');
  const again = { ...undone, status: 'udfoert', completion: fresh.completion }; assert.equal(SY.resolveConflict(rec(again), rec(old)).take, 'local'); // registreret igen før synk
});

test('Synk ende til ende: admin fortryder, medarbejderen ser det og kan registrere igen; en gammel version ruller det ikke tilbage', async () => {
  const srv = new SY.MemoryBackend(); const eng = (backend, role) => new SY.SyncEngine({ backend, state: { orgId: 'o' }, role });
  const { db, v, now } = start(); const A = eng(srv.as('admin'), 'admin'); await A.sync(db);
  const emp = { id: 'u2', role: 'medarbejder', employeeId: 'e2' }; const e = freshDb(); const B = eng(srv.as('medarbejder', 'e2'), 'medarbejder'); await B.sync(e);
  const regEmp = async () => { S.finishRoute(e, emp, [{ visitId: v.id, result: 'udfoert', extras: [X], split: SP }]); e.audit.forEach((x) => (x.byEmp ??= 'e2')); await B.sync(e); }; // byEmp sættes af appen før synk
  assert.ok(now(e)); await regEmp(); await A.sync(db); assert.equal(now().status, 'udfoert');
  S.undoRegistration(db, admin, v.id); now(e).extras = [{ ...X, price: 501 }]; // usynket ændring på medarbejderens enhed
  await A.sync(db); await B.sync(e); await A.sync(db); assert.deepEqual([now().status, now(e).status], ['planlagt', 'planlagt']);
  await new Promise((r) => setTimeout(r, 2)); await regEmp(); await A.sync(db); assert.equal(now().status, 'udfoert');
});

test('Gendannelse af en ældre backup genopliver ikke den fortrudte registrering', () => {
  const { db, v, now } = start(); db.settings.realData = true; reg(db, v); const bk = clone(db); S.undoRegistration(db, admin, v.id);
  const r = restoreBackup(db, bk).db; assert.equal(now(r).status, 'planlagt'); assert.deepEqual(r.vdraft[v.id].extras, [X]);
});

test('Fortrudt, mens faktureringen venter på nettet: besøget faktureres ikke', async () => {
  const { db, api, rest, v } = eco(); done(db, v); const w = db.visits.find((x) => x.status === 'planlagt' && x.customerId === v.customerId && x.id !== v.id) || null; if (w) done(db, w);
  db.invoiceLinks.push({ id: 'inv_gl', idempotencyKey: 'x', customerId: v.customerId, visitIds: [v.id, 'andet'], status: 'fejl', attempts: 1 });
  const rel = api.releaseReference.bind(api); api.releaseReference = async (...a) => { const r = await rel(...a); db.invoiceLinks.find((l) => l.id === 'inv_gl').status = 'erstattet'; S.undoRegistration(db, admin, v.id); return r; };
  const out = await S.approveInvoices(db, admin, [v.id, ...(w ? [w.id] : [])], api, { perCustomer: true });
  assert.equal(db.visits.find((x) => x.id === v.id).status, 'planlagt'); assert.ok(out.every((l) => !l.visitIds.includes(v.id))); assert.equal(Object.keys(rest.st.drafts).length, w ? 1 : 0);
});

test('Faktureret på en anden enhed samtidig: vises til admin, og ny registrering giver ikke dobbelt faktura', () => {
  const { db, v, now } = start(); reg(db, v); S.undoRegistration(db, admin, v.id); db.invoiceLinks = [{ id: 'l', visitIds: [v.id], status: 'kladde' }];
  assert.deepEqual(D.undoneInvoiced(db.visits, db.invoiceLinks).map((x) => x.id), [v.id]); reg(db, v);
  assert.equal(now().status, 'udfoert'); assert.deepEqual(D.undoneInvoiced(db.visits, db.invoiceLinks), []); assert.ok(!S.billableQueue(db).some((x) => x.id === v.id));
});

/* ---- Reservation på serveren: kapløb mellem fortrydelse og fakturering (rigtig serverfunktion, efterlignet lås, to enheder) ---- */
const two = () => {
  const s = eco({ autoBook: true }); const rows = {}; const mk = (rest = s.rest) => { const api = Object.assign(Object.create(Object.getPrototypeOf(s.api)), s.api); api.lock = { call: async (fn, a) => { await new Promise((r) => setImmediate(r)); return rest.lock[fn](a); }, visit: async (id) => clone(rows[id] || null) }; return api; };
  done(s.db, s.v); const b = clone(s.db); const put = (db) => { for (const v of db.visits) if (v.id === s.v.id) rows[v.id] = clone(v); }; put(s.db);
  return { ...s, a: s.db, b, A: mk(), B: mk(), rows, put, get: (d) => d.visits.find((x) => x.id === s.v.id), undo: (db, api, send = async () => { put(db); return true; }) => S.undoReserved(db, admin, s.v.id, { economic: api, send }), bill: (db, api) => S.approveInvoices(db, admin, [s.v.id], api), docs: () => Object.keys(s.rest.st.drafts).length };
};

test('Kapløb: en enhed, der ikke har hentet fortrydelsen, kan ikke fakturere besøget; efter ny registrering faktureres det én gang', async () => {
  const t = two(); await t.undo(t.a, t.A); await t.bill(t.b, t.B); assert.equal(t.docs(), 0, 'ingen kladde'); assert.equal(t.get(t.b).status, 'planlagt', 'fortrydelsen er hentet'); assert.equal(D.invoiceQueue(t.b.visits, t.b.invoiceLinks).some((x) => x.id === t.v.id), false); assert.ok(!t.b.invoiceLinks.some(D.linkHoldsVisits));
  done(t.b, t.v, { opId: 'igen' }); t.put(t.b); const [l] = await t.bill(t.b, t.B); assert.equal(l.status, 'kladde'); assert.equal(t.docs(), 1);
});

test('Kapløb omvendt: er besøget ved at blive faktureret på en anden enhed, afvises fortrydelsen, og intet ændres', async () => {
  const t = two(); await t.bill(t.b, t.B); const before = JSON.stringify(t.a); await assert.rejects(() => t.undo(t.a, t.A), /på en faktura/); assert.equal(JSON.stringify(t.a), before); assert.equal(t.docs(), 1);
});

test('Samtidigt i alle rækkefølger: aldrig både fortrudt og faktureret', async () => {
  for (let lag = 0; lag < 14; lag++) for (const first of ['undo', 'bill']) { const t = two(); const wait = async () => { for (let i = 0; i < lag; i++) await new Promise((r) => setImmediate(r)); };
    const U = (async () => { if (first === 'bill') await wait(); await t.undo(t.a, t.A).catch(() => null); })(), F = (async () => { if (first === 'undo') await wait(); await t.bill(t.b, t.B); })(); await Promise.all([U, F]);
    assert.equal((t.get(t.a).status === 'planlagt') + t.docs(), 1, `${first} ${lag}`); }
});

test('Afbrudt fortrydelse spærrer ikke besøget for altid, og en igangværende kan ikke overhales', async () => {
  const t = two(); const real = t.A.lock.call; t.A.lock.call = async (fn, a) => { const r = await real(fn, a); if (fn === 'invoice_reserve') throw new Error('net'); return r; }; await assert.rejects(() => t.undo(t.a, t.A), /net/); assert.equal(t.get(t.a).status, 'udfoert');
  const [l] = await t.bill(t.b, t.B); assert.equal(l.status, 'fejl'); assert.match(l.error, /ved at blive fortrudt/); assert.equal(t.docs(), 0);
  t.rest.st.now += 601e3; assert.equal((await S.retryInvoice(t.b, admin, l.id, t.B)).status, 'kladde'); assert.equal(t.docs(), 1);
  const o = two(), L = o.rest.lock, r = `FORTRYD-${o.v.id}|${o.get(o.a).completion.at}`; L.invoice_reserve({ a: '1', r, visits: [o.v.id] }); o.rest.st.now += 601e3; L.invoice_release_end({ a: '1', r, l: L.invoice_release_begin({ a: '1', r }).lease, why: 'erstattet' }); await o.undo(o.a, o.A); assert.equal(o.get(o.a).status, 'planlagt', 'nyt nummer efter et opgivet forsøg');
  const u = two(); await u.undo(u.a, u.A, async () => false); await u.bill(u.b, u.B); assert.equal(u.docs(), 0, 'ikke nået serveren endnu → stadig spærret');
});

test('Fortryd, registrér og fortryd igen', async () => {
  const t = two(); await t.undo(t.a, t.A); done(t.a, t.v, { opId: 'to', at: '2026-11-03T10:00:00.000Z' }); t.put(t.a); await t.undo(t.a, t.A); assert.equal(t.get(t.a).status, 'planlagt'); assert.equal(t.get(t.a).history.filter((h) => h.hold).length, 2);
  done(t.a, t.v, { opId: 'tre', at: '2026-11-04T10:00:00.000Z' }); t.put(t.a); assert.equal((await t.bill(t.a, t.A))[0].status, 'kladde'); assert.equal(t.docs(), 1);
});

test('Samlefaktura: kun det fortrudte besøg tages ud, resten faktureres', async () => {
  const t = two(); const w = t.b.visits.find((x) => x.status === 'planlagt' && x.customerId === t.v.customerId && x.id !== t.v.id); done(t.b, w); await t.undo(t.a, t.A); t.b.settings.perCustomerInvoice = true;
  await S.approveInvoices(t.b, admin, [t.v.id, w.id], t.B, { perCustomer: true }); const live = t.b.invoiceLinks.filter(D.linkHoldsVisits); assert.deepEqual(live.map((l) => [l.status, l.visitIds, l.idempotencyKey]), [['kladde', [w.id], D.idempotencyKey([w.id])]]); assert.equal(t.docs(), 1);
});

/* ---- Fortrydelsen nåede ikke serveren i 10 min., og den anden enhed fakturerede den gamle registrering (ChatGPT, #130) ---- */
const AT = '2026-11-03T10:00:00.000Z'; const warn = (d) => D.undoneInvoiced(d.visits, d.invoiceLinks).map((x) => x.id); const join = (t) => { t.b.visits = t.b.visits.map((x) => (x.id === t.v.id ? clone(t.get(t.a)) : x)); return t.b; };
const late = async () => { const t = two(); await t.undo(t.a, t.A, async () => false); t.rest.st.now += 601e3; const [l] = await t.bill(t.b, t.B); assert.equal(l.status, 'kladde'); return { ...t, l, old: Object.values(t.rest.st.drafts)[0].netAmount }; };

test('Gammel registrering faktureret, besøget registreret igen til en anden pris: advarslen bliver, og kladden bogføres ikke, før den er afklaret', async () => {
  const t = await late(); done(t.a, t.v, { opId: 'ny', at: AT, price: t.old + 50 }); const d = join(t); assert.deepEqual(warn(d), [t.v.id]); assert.equal(t.docs(), 1);
  await S.bookInvoice(d, admin, t.l.id, t.B); assert.equal(t.l.status, 'kladde'); assert.match(t.l.error, /fortrudt/); assert.equal(Object.keys(t.rest.st.booked).length, 0);
  t.rest.st.drafts = {}; await S.releaseDraft(d, admin, t.l.id, t.B); assert.deepEqual(warn(d), [], 'afklaret'); const [n] = await t.bill(d, t.B); assert.equal(n.status, 'kladde'); assert.equal(Object.values(t.rest.st.drafts)[0].netAmount, t.old + 50); assert.deepEqual(warn(d), []);
});

test('Samme forløb, men enheden med den nye registrering fakturerer selv før synk: den finder den gamle kladde og advarer', async () => {
  const t = await late(); done(t.a, t.v, { opId: 'ny', at: AT, price: t.old + 50 }); const [l] = await t.bill(t.a, t.A); assert.equal(t.docs(), 1); assert.equal(l.total, t.old, 'kladdens eget beløb'); assert.deepEqual(warn(t.a), [t.v.id]);
  for (const [x, y] of [[t.l, l], [l, t.l]]) { const m = SY.resolveConflict({ kind: 'invoice', id: l.id, data: clone(x) }, { data: clone(y) }); const w = m.take === 'server' ? y : m.data; assert.deepEqual(D.undoneInvoiced(t.a.visits, [w]).map((v) => v.id), [t.v.id], 'også efter synk'); }
  const g = await late(); done(g.a, g.v, { opId: 'ny', at: AT, price: g.old * 1.25 }); g.rest.book(Object.keys(g.rest.st.drafts)[0]); const [y] = await g.bill(g.a, g.A); assert.deepEqual([y.status, y.total, warn(g.a)], ['bogført', g.old, [g.v.id]], 'ny netto = gammel brutto');
  const k = await late(); done(k.a, k.v, { opId: 'ny', at: AT, price: k.old + 50 }); k.rest.book(Object.keys(k.rest.st.drafts)[0]); await k.bill(k.a, k.A); assert.deepEqual(warn(k.a), [k.v.id], 'allerede bogført');
});

test('Ingen falsk alarm: almindelig ny kladde, samme pris og dag igen, tabt svar og links fra før denne version', async () => {
  const t = two(); await t.undo(t.a, t.A); done(t.a, t.v, { opId: 'ny', at: AT, price: 999, extras: [X, { text: '', price: 5 }] }); t.put(t.a); const [l] = await t.bill(t.a, t.A); assert.equal(l.status, 'kladde'); assert.deepEqual(warn(t.a), []); await S.bookInvoice(t.a, admin, l.id, t.A); assert.equal(l.status, 'bogført');
  const s = await late(); done(s.a, s.v, { opId: 'ny', at: s.get(s.b).completion.at }); assert.deepEqual(warn(join(s)), []);
  const e = await late(); done(e.a, e.v, { opId: 'ny', at: AT }); assert.deepEqual(warn(join(e)), [e.v.id], 'samme pris, men fakturaen har den gamle dato');
  const r = two(); r.rest.st.lose['POST/invoices/drafts'] = 1; const [f] = await r.bill(r.a, r.A); assert.equal(f.status, 'fejl'); r.rest.st.now += 601e3; await S.retryInvoice(r.a, admin, f.id, r.A); assert.equal(f.status, 'kladde'); assert.deepEqual(warn(r.a), []);
  delete f.billed; assert.deepEqual(warn(r.a), []);
});

test('Fundet dokument efter en fortrydelse er uafklaret, også ved samme beløb – uanset hvordan det findes – til admin har kontrolleret det', async () => {
  for (const booked of [false, true]) { const t = await late(); done(t.a, t.v, { opId: 'ny', at: AT }); if (booked) t.rest.book(Object.keys(t.rest.st.drafts)[0]); const [l] = await t.bill(t.a, t.A); assert.deepEqual([l.status, l.total, warn(t.a)], [booked ? 'bogført' : 'kladde', t.old, [t.v.id]], 'samme pris, anden dato');
    if (!booked) { await S.bookInvoice(t.a, admin, l.id, t.A); assert.equal(l.status, 'kladde'); }
    assert.throws(() => S.confirmInvoice(t.a, { id: 'u2', role: 'medarbejder', employeeId: 'e2' }, t.v.id)); S.confirmInvoice(t.a, admin, t.v.id); assert.deepEqual(warn(t.a), []); assert.ok(t.a.audit.some((x) => x.action === 'invoice.confirmed'));
    if (!booked) { await S.bookInvoice(t.a, admin, l.id, t.A); assert.equal(l.status, 'bogført'); assert.deepEqual(warn(t.a), []); } }
  // fundet under afstemning af et fejlet link (ikke ved selve oprettelsen)
  const t = await late(); done(t.a, t.v, { opId: 'ny', at: AT }); const w = t.a.visits.find((x) => x.status === 'planlagt' && x.customerId === t.v.customerId && x.id !== t.v.id); done(t.a, w); t.a.invoiceLinks.push({ ...clone(t.l), status: 'fejl', draftNumber: null, billed: { [t.v.id]: D.billedAs(t.get(t.a)) } });
  await S.approveInvoices(t.a, admin, [t.v.id, w.id], t.A, { perCustomer: true }); assert.deepEqual(warn(t.a), [t.v.id]);
  // et besøg, der er planlagt igen, kan ikke bekræftes
  const p = await late(); const d = join(p); assert.throws(() => S.confirmInvoice(d, admin, p.v.id), /ikke registreret/);
});

test('Den gamle registrering faktureres i samme øjeblik, som den nye er ved at blive det: kladdens beløb gælder, og der advares', async () => {
  const t = two(); const old = D.visitTotal(t.get(t.a)); await t.undo(t.a, t.A, async () => false); t.rest.st.now += 601e3; done(t.a, t.v, { opId: 'ny', at: AT, price: old + 50 });
  const create = t.A.createDraftInvoice.bind(t.A); t.A.createDraftInvoice = async (p) => { t.A.createDraftInvoice = create; await t.bill(t.b, t.B); return create(p); };
  const [l] = await t.bill(t.a, t.A); assert.deepEqual([t.docs(), l.status, l.total, warn(t.a)], [1, 'kladde', old, [t.v.id]]);
});

test('I samme øjeblik og til samme beløb: serveren oplyser, at kladden fandtes, så den gamle dato ikke overses (#118 punkt 15)', async () => {
  for (const [server, booked] of [['ny', false], ['ny', true], ['gammel', false]]) {
    const t = two(); await t.undo(t.a, t.A, async () => false); t.rest.st.now += 601e3; done(t.a, t.v, { opId: 'ny', at: AT }); const old = D.visitTotal(t.get(t.b)); assert.equal(D.visitTotal(t.get(t.a)), old);
    const create = t.A.createDraftInvoice.bind(t.A); t.A.createDraftInvoice = async (p) => { t.A.createDraftInvoice = create; await t.bill(t.b, t.B); if (booked) t.rest.book(Object.keys(t.rest.st.drafts)[0]); const r = await create(p); if (server === 'gammel') delete r.found; return r; };
    const [l] = await t.bill(t.a, t.A); const why = `${server} serverfunktion, ${booked ? 'bogført' : 'kladde'}`; assert.deepEqual([t.docs() + Object.keys(t.rest.st.booked).length, l.status, l.total], [1, booked ? 'bogført' : 'kladde', old], why);
    assert.deepEqual(warn(t.a), [t.v.id], why); // en ældre serverfunktion kan ikke skelne: så er fakturaen også uafklaret
    if (!booked) { await S.bookInvoice(t.a, admin, l.id, t.A); assert.equal(l.status, 'kladde', 'bogføres ikke uafklaret'); if (server === 'ny') assert.ok(t.a.audit.some((x) => x.action === 'invoice.draftFound' && x.ref === l.id)); }
  }
});

test('Fortrudt og registreret igen: kun found = false OG det ventede beløb beviser, at kladden er ny', async () => {
  for (const [found, amount, clear] of [[false, 0, true], [false, 50, false], [true, 0, false], [undefined, 0, false], [undefined, 50, false], [null, 0, false]]) {
    const t = two(); await t.undo(t.a, t.A, async () => false); t.rest.st.now += 601e3; done(t.a, t.v, { opId: 'ny', at: AT });
    const create = t.A.createDraftInvoice.bind(t.A); t.A.createDraftInvoice = async (p) => { const r = { ...(await create(p)), found }; if (found === undefined) delete r.found; r.net += amount; return r; };
    const [l] = await t.bill(t.a, t.A); assert.equal(l.status, 'kladde', l.error); assert.deepEqual(warn(t.a), clear ? [] : [t.v.id], JSON.stringify({ found, amount })); await S.bookInvoice(t.a, admin, l.id, t.A); assert.equal(l.status, clear ? 'bogført' : 'kladde', l.error);
  }
});

test('fortryd uden net og lås: kun når registreringen beviseligt aldrig har forladt enheden', () => {
  const t = Date.parse('2027-01-04T10:00:00Z'); const ask = (o) => S.neverLeft({ at: new Date(t).toISOString(), online: false, syncedAt: t - 1000, triedAt: t - 1000, ...o }); assert.equal(ask(), true);
  assert.equal(ask({ online: true }), false, 'med net: altid synk og lås'); assert.equal(ask({ syncedAt: null }), false, 'aldrig synket: ukendt'); assert.equal(ask({ syncedAt: t + 1 }), false, 'synket siden – også efter at dialogen blev åbnet'); assert.equal(ask({ triedAt: t + 1 }), false, 'et forsøg, hvor svaret gik tabt, kan være nået frem');
});
