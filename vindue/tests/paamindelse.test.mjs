// Ekstraopgaver på besøg, der springes over, følger med som en påmindelse (#118 punkt 14). Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import * as SY from '../js/sync.js';
import { seedDb, freshDb } from '../js/seed.js';
import { fakeRest, serve, cfg } from './helpers/economic-server.mjs';
import { EconomicApi } from '../js/adapters.js';

const T = '2027-01-08'; const admin = { id: 'u1', role: 'admin', employeeId: 'e1' }; const clone = (x) => structuredClone(x);
const X = { text: 'Tagrende', price: 500, min: 20 }; const SP = [{ employeeId: 'e2', pct: 35 }];
/** v og n = to besøg efter hinanden hos samme kunde på samme adresse. */
function start(extras = [X]) {
  const db = seedDb(T); db.invoiceLinks = []; const open = db.visits.filter((x) => x.status === 'planlagt').sort((a, b) => a.plannedDate.localeCompare(b.plannedDate));
  const v = open.find((x) => x.routeId === 'r1' && open.some((y) => y.agreementId === x.agreementId && y.plannedDate > x.plannedDate)); const [n, n2] = open.filter((y) => y.agreementId === v.agreementId && y.plannedDate > v.plannedDate);
  db.vdraft = { [v.id]: { extras: clone(extras), service: 'Ændret', result: 'spring' } }; const get = (id, d = db) => d.visits.find((x) => x.id === id);
  return { db, v, n, n2, get, for: (x, d = db) => S.missedFor(S.missedExtras(d), get(x.id, d)) };
}
const skip = (db, v) => S.finishRoute(db, admin, [{ visitId: v.id, result: 'aflyst', note: 'Sprunget over' }]);
const finish = (db, v) => S.finishBulk(db, admin, [v], { splitOf: () => SP });

test('Alle veje til "ikke lavet" bevarer ekstraopgaven, og den hverken faktureres eller giver provision af sig selv', () => {
  for (const [how, go] of [['spring over', skip], ['forgæves', (db, v) => S.finishRoute(db, admin, [{ visitId: v.id, result: 'forgaeves' }])], ['hele dagen', (db, v) => S.moveBulk(db, admin, [v], { mode: 'skip' })], ['aflys', (db, v) => S.registerVisit(db, admin, v.id, { result: 'aflyst', opId: 'o' })]]) {
    const s = start(); go(s.db, s.v); const done = s.get(s.v.id); assert.equal(done.extras, undefined, how); assert.equal(D.visitTotal(done), s.v.price, how); assert.equal(s.db.vdraft[s.v.id], undefined, how);
    const [m, ...rest] = s.for(s.n); assert.equal(rest.length, 0); assert.deepEqual([m.x.text, m.x.price, m.x.min, m.date], ['Tagrende', 500, 20, s.v.plannedDate], how);
    finish(s.db, s.n); const n = s.get(s.n.id); assert.equal(D.visitTotal(n), s.n.price, how + ': ubekræftet'); assert.equal(s.for(s.n2).length, 1, 'står der stadig næste gang');
    assert.deepEqual(D.invoiceQueue(s.db.visits, []).filter((x) => x.id === s.v.id), []);
  }
});

test('Bekræftet: kommer med på faktura og provision én gang, og påmindelsen forsvinder alle steder', () => {
  const { db, v, n, n2, get, for: on } = start(); skip(db, v); const [m] = on(n); db.vdraft[n.id] = { split: SP, extras: [{ text: 'Anden', price: 10 }] };
  S.takeMissed(db, admin, n.id, m.rid); assert.equal(on(n).length + on(n2).length, 0); assert.throws(() => S.takeMissed(db, admin, n2.id, m.rid), /allerede brugt/);
  finish(db, n); assert.equal(D.visitTotal(get(n.id)), n.price + 510); assert.deepEqual(D.commission([get(n.id)], { rates: {} }).e2.commission, Math.round((n.price + 510) * 35) / 100); assert.equal(on(n2).length, 0);
  assert.equal(S.undoRegistration(db, admin, n.id).status, 'planlagt'); assert.equal(db.vdraft[n.id].extras.length, 2); assert.equal(on(n2).length, 0, 'fortrudt: står igen på besøget, ikke to steder');
});

test('Fjernes den igen, eller springes det næste besøg også over, er der stadig præcis én påmindelse', () => {
  const { db, v, n, n2, for: on } = start(); skip(db, v); const rid = on(n)[0].rid; S.takeMissed(db, admin, n.id, rid); db.vdraft[n.id].extras = []; assert.equal(on(n).length, 1);
  S.takeMissed(db, admin, n.id, rid); skip(db, n); assert.deepEqual(on(n2).map((m) => [m.rid, m.date]), [[rid, n.plannedDate]]);
  assert.equal(S.forgetMissed(db, admin, rid), true); assert.deepEqual(S.missedExtras(db), [], 'fjernet på alle de oversprungne besøg'); assert.throws(() => S.forgetMissed(db, { id: 'u2', role: 'medarbejder', employeeId: 'e2' }, rid));
});

test('Fortrudt "Spring over": opgaven kommer tilbage på besøget – medmindre den er bekræftet på et andet besøg eller fjernet', () => {
  let s = start(); skip(s.db, s.v); S.undoRegistration(s.db, admin, s.v.id); assert.equal(s.db.vdraft[s.v.id].extras[0].text, 'Tagrende'); assert.equal(s.for(s.n).length, 0);
  s = start(); skip(s.db, s.v); S.takeMissed(s.db, admin, s.n.id, s.for(s.n)[0].rid); S.undoRegistration(s.db, admin, s.v.id); assert.equal(s.db.vdraft[s.v.id], undefined); assert.equal(s.db.vdraft[s.n.id].extras.length, 1);
  s = start(); skip(s.db, s.v); S.forgetMissed(s.db, admin, s.for(s.n)[0].rid); S.undoRegistration(s.db, admin, s.v.id); assert.equal(s.db.vdraft[s.v.id], undefined);
});

test('Kun samme kunde og adresse, kun åbne besøg; en godkendt fast ydelse og en tom linje giver ingen påmindelse', () => {
  const { db, v, n, get, for: on } = start([X, { text: '', price: 5 }, { ...X, text: 'Fast', fast: { mode: 'hver', weeks: 4, done: 'ok' } }, { ...X, text: 'Foreslået', fast: { mode: 'hver', weeks: 4 } }]); skip(db, v);
  const ms = on(n); assert.deepEqual(ms.map((m) => m.x.text), ['Tagrende', 'Foreslået']); assert.deepEqual(S.missedFor(ms, get(v.id)), []);
  assert.deepEqual(S.missedFor(ms, { ...n, addressId: 'andet' }), []); assert.deepEqual(S.missedFor(ms, { ...n, customerId: 'anden' }), []); assert.throws(() => S.takeMissed(db, admin, v.id, ms[0].rid));
});

test('To enheder bekræfter samme opgave på hver sit besøg: kun den første faktureres, og det kan ses i historikken', async () => {
  const backend = new SY.MemoryBackend().as('admin'); const eng = () => new SY.SyncEngine({ backend, state: { orgId: 'o' }, role: 'admin' }); const A = eng(), B = eng();
  const { db: a, v, n, n2, get, for: on } = start(); skip(a, v); await A.sync(a); const b = freshDb(); await B.sync(b); const rid = on(n, b)[0].rid; assert.equal(rid, on(n)[0].rid);
  S.takeMissed(a, admin, n.id, rid); S.takeMissed(b, admin, n2.id, rid); finish(a, n); await A.sync(a); await B.sync(b); finish(b, get(n2.id, b)); await B.sync(b); await A.sync(a);
  for (const d of [a, b]) { assert.equal(D.visitTotal(get(n.id, d)), n.price + 500); assert.equal(D.visitTotal(get(n2.id, d)), n2.price); assert.ok(get(n2.id, d).history.some((h) => /allerede registreret/.test(h.action) && h.note === 'Tagrende')); }
  assert.deepEqual(S.finishBulk(b, admin, [n2], { splitOf: () => SP }).failed, [], 'genforsøg giver ingen falsk konflikt');
});

test('Udført på en anden enhed vinder over "Spring over": ingen påmindelse tilbage', async () => {
  const backend = new SY.MemoryBackend().as('admin'); const eng = () => new SY.SyncEngine({ backend, state: { orgId: 'o' }, role: 'admin' }); const A = eng(), B = eng();
  const { db: a, v, get } = start(); await A.sync(a); const b = freshDb(); await B.sync(b); finish(b, get(v.id, b)); await B.sync(b); skip(a, v); await A.sync(a); await B.sync(b);
  for (const d of [a, b]) { assert.equal(get(v.id, d).status, 'udfoert'); assert.equal(D.visitTotal(get(v.id, d)), v.price + 500); assert.deepEqual(S.missedExtras(d), []); }
});

test('Slet kunde fjerner også teksten i påmindelsen', () => {
  const { db, v } = start([{ ...X, text: 'Hemmelig trappe' }]); skip(db, v); S.deleteCustomer(db, admin, v.customerId); assert.doesNotMatch(JSON.stringify(db), /Hemmelig trappe/); assert.deepEqual(S.missedExtras(db), []);
});

/** To admin-enheder uden net: A bekræfter og udfører på n, B på n2. Ingen af dem kender den andens registrering. */
async function offline({ first = 'a' } = {}) {
  const backend = new SY.MemoryBackend().as('admin'); const eng = () => new SY.SyncEngine({ backend, state: { orgId: 'o' }, role: 'admin' }); const A = eng(), B = eng();
  const s = start(); const a = s.db; skip(a, s.v); await A.sync(a); const b = freshDb(); await B.sync(b); const rid = s.for(s.n)[0].rid; S.takeMissed(a, admin, s.n.id, rid); S.takeMissed(b, admin, s.n2.id, rid);
  const reg = (db, v, at) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'op' + v.id, at, extras: db.vdraft[v.id].extras, split: SP });
  reg(a, s.n, first === 'a' ? '2027-02-01T08:00:00Z' : '2027-02-01T09:00:00Z'); reg(b, s.n2, first === 'a' ? '2027-02-01T09:00:00Z' : '2027-02-01T08:00:00Z');
  const sync = async (rounds = 3) => { for (let i = 0; i < rounds; i++) for (const [E, d] of [[A, a], [B, b]]) { await E.sync(d); S.settleExtras(d); } }; // som doSync i appen
  const tot = (d) => [s.n, s.n2].map((x) => D.visitTotal(s.get(x.id, d)) - x.price); return { ...s, a, b, A, B, rid, sync, tot };
}
const com = (d, ids) => D.commission(d.visits.filter((v) => ids.includes(v.id)), { rates: {} }).e2.commission;

test('To enheder registrerer samme opgave uden net: efter synk står den på ét besøg – samme sted på begge enheder – i fakturakø og provision', async () => {
  for (const first of ['a', 'b']) { const o = await offline({ first }); assert.deepEqual([o.tot(o.a), o.tot(o.b)], [[500, 0], [0, 500]], 'før synk ved de intet om hinanden'); await o.sync();
    for (const d of [o.a, o.b]) { assert.deepEqual(o.tot(d), first === 'a' ? [500, 0] : [0, 500]); const q = D.invoiceQueue(d.visits, d.invoiceLinks).filter((v) => [o.n.id, o.n2.id].includes(v.id)); assert.equal(q.reduce((x, v) => x + D.visitTotal(v), 0), o.n.price + o.n2.price + 500);
      assert.equal(com(d, [o.n.id, o.n2.id]), Math.round((o.n.price + o.n2.price + 500) * 35) / 100); assert.equal(S.settleExtras(d), 0, 'falder til ro'); }
    assert.deepEqual(o.get(o.n.id, o.a), o.get(o.n.id, o.b)); assert.deepEqual(o.get(o.n2.id, o.a), o.get(o.n2.id, o.b)); }
});

test('Fortrydes den registrering, der beholdt opgaven, går den til det andet besøg; findes det ikke, kommer påmindelsen frem igen', async () => {
  const o = await offline(); await o.sync(); S.undoRegistration(o.a, admin, o.n.id); delete o.a.vdraft[o.n.id]; await o.sync(); for (const d of [o.a, o.b]) assert.deepEqual(o.tot(d), [0, 500]);
  const k = await offline(); await k.sync(); S.undoRegistration(k.a, admin, k.n.id); S.settleExtras(k.a); assert.equal(k.a.vdraft[k.n.id]?.extras, undefined, 'ikke også på det åbne besøg'); await k.sync();
  const again = k.get(k.n.id, k.a); S.registerVisit(k.a, admin, again.id, { result: 'udfoert', opId: 'igen', at: '2027-02-02T08:00:00Z', extras: [{ ...X, rid: k.rid }] }); await k.sync(); for (const d of [k.a, k.b]) assert.deepEqual(k.tot(d), [0, 500], 'registreret igen: stadig kun én');
  S.undoRegistration(k.a, admin, k.n2.id); S.undoRegistration(k.a, admin, k.n.id); k.a.vdraft = {}; await k.sync(); assert.equal(S.missedExtras(k.a).length, 1, 'ingen har den: påmindelsen er synlig igen');
});

test('To enheder fakturerer, før de har synket: databasens lås giver præcis én faktura med opgaven, og den anden faktureres uden efter synk', async () => {
  for (const order of ['samtidig', 'b først']) { const o = await offline(); const rest = fakeRest(); const call = serve(rest); const api = (d) => { d.settings.economic = { ...cfg }; return new EconomicApi(call, d.settings.economic); }; const c = o.a.customers.find((x) => x.id === o.n.customerId); for (const d of [o.a, o.b]) Object.assign(d.customers.find((x) => x.id === c.id), { economicNumber: 9100, economicSynced: true, economicAgreement: '1', billTo: null }); rest.st.customers[9100] = { customerNumber: 9100, name: c.name };
    const run = { a: () => S.approveInvoices(o.a, admin, [o.n.id], api(o.a)), b: () => S.approveInvoices(o.b, admin, [o.n2.id], api(o.b)) }; if (order === 'samtidig') await Promise.all([run.a(), run.b()]); else { await run.b(); await run.a(); }
    const withX = () => Object.values(rest.st.drafts).filter((d) => d.lines.some((l) => /Tagrende/.test(l.description))).length; assert.equal(withX(), 1); const links = [o.a.invoiceLinks.at(-1), o.b.invoiceLinks.at(-1)]; assert.deepEqual(links.map((l) => l.status).sort(), ['fejl', 'kladde'], JSON.stringify(links.map((l) => l.error)));
    await o.sync(); for (const d of [o.a, o.b]) { const won = d.invoiceLinks.find((l) => l.status === 'kladde' && l.rids.length).visitIds[0]; assert.deepEqual(o.tot(d), won === o.n.id ? [500, 0] : [0, 500], 'den fakturerede beholder opgaven'); }
    const l = o.a.invoiceLinks.find((x) => x.status === 'fejl'); await S.retryInvoice(o.a, admin, l.id, api(o.a)); assert.equal(l.status, 'kladde', l.error); assert.equal(withX(), 1); const net = Object.values(rest.st.drafts).reduce((x, d) => x + d.netAmount, 0); assert.equal(net, o.n.price + o.n2.price + 500); await o.sync(); assert.deepEqual(o.tot(o.a), o.tot(o.b)); }
});

test('Afregnet løn beholder opgaven, og den lægges tilbage, hvis en faktura med den først ses senere', async () => {
  const o = await offline(); S.settlePayroll(o.b, admin, '2027-12-31'); await o.sync(); for (const d of [o.a, o.b]) assert.deepEqual(o.tot(d), [0, 500], 'lønnen for n2 er afregnet');
  const k = await offline(); await k.sync(); assert.deepEqual(k.tot(k.a), [500, 0]); k.a.invoiceLinks.push({ id: 'f', visitIds: [k.n2.id], status: 'bogført', rids: [k.rid] }); S.settleExtras(k.a); assert.deepEqual(k.tot(k.a), [0, 500]);
  const u = await offline(); u.a.invoiceLinks.push({ id: 'g', visitIds: [u.n.id], status: 'bogført', rids: [] }); await u.A.sync(u.a); await u.B.sync(u.b); await u.A.sync(u.a); S.settleExtras(u.a); assert.equal(u.tot(u.a)[1], 500, 'et besøg, der er faktureret uden opgaven, får den ikke');
});

test('Slet kunde fjerner også opgavens tekst fra historikken', async () => {
  const o = await offline(); await o.sync(); assert.match(JSON.stringify(o.a.visits.map((v) => v.history)), /Tagrende/); o.a.invoiceLinks.push({ id: 'f', customerId: o.v.customerId, visitIds: [o.n.id, o.n2.id], status: 'bogført', payment: 'betalt', invoiceNumber: 1, rids: [o.rid] }); S.deleteCustomer(o.a, admin, o.v.customerId); assert.doesNotMatch(JSON.stringify(o.a.visits), /Tagrende/);
});

/** Løn i alt for de to besøg: det, der er afregnet på begge enheder, plus det, der venter (modposter). */
const paid = (o, d) => { const mine = (l) => [o.n.id, o.n2.id].includes(l.visitId) && l.e === 'e2'; const sum = (xs) => Math.round(xs.filter(mine).reduce((a, l) => a + l.com, 0) * 100) / 100; const pend = S.payrollPending(d, '2027-12-31'); return { settled: sum(S.payrollRuns(d).flatMap((r) => r.lines)), pending: sum(pend), kinds: pend.filter(mine).map((l) => l.kind) }; };

test('Løn afregnet på begge enheder før synk: det afregnede ændres ikke, og næste afregning trækker opgaven fra én gang', async () => {
  const o = await offline(); const right = Math.round((o.n.price + o.n2.price + 500) * 35) / 100; for (const d of [o.a, o.b]) S.settlePayroll(d, admin, '2027-12-31');
  const before = [o.get(o.n.id, o.a).payroll, o.get(o.n2.id, o.b).payroll]; await o.sync(); assert.deepEqual(o.tot(o.a), [500, 0]);
  for (const d of [o.a, o.b]) { const p = paid(o, d); assert.equal(p.settled, right + 175, 'begge afregninger står, som de blev lavet'); assert.equal(p.pending, -175); assert.equal(p.kinds.length, 1); assert.notEqual(p.kinds[0], 'ny'); }
  assert.deepEqual([o.get(o.n.id, o.b).payroll, o.get(o.n2.id, o.a).payroll], before, 'historiske beløb er urørte');
  S.settlePayroll(o.a, admin, '2027-12-31'); await o.sync(); for (const d of [o.a, o.b]) { const p = paid(o, d); assert.deepEqual([p.settled, p.pending], [right, 0]); }
});

test('Løn afregnet på A og fakturaen lavet på B før synk: fakturaen beholder opgaven, og lønnen rettes med poster på begge besøg', async () => {
  const o = await offline(); S.settlePayroll(o.a, admin, '2027-12-31'); o.b.invoiceLinks.push({ id: 'f', customerId: o.n2.customerId, visitIds: [o.n2.id], status: 'bogført', payment: 'åben', rids: [o.rid], createdAt: '2027-02-01T10:00:00Z' }); await o.sync();
  const right = Math.round((o.n.price + o.n2.price + 500) * 35) / 100; for (const d of [o.a, o.b]) { assert.deepEqual(o.tot(d), [0, 500]); const p = paid(o, d); assert.equal(Math.round((p.settled + p.pending) * 100) / 100, right); }
  S.settlePayroll(o.b, admin, '2027-12-31'); await o.sync(); for (const d of [o.a, o.b]) assert.deepEqual([paid(o, d).settled, paid(o, d).pending], [right, 0]);
});

test('Genforsøg efter synk: fakturaens linjer svarer altid til de reserverede opgaver, ellers sendes intet', async () => {
  const mk = async () => { const o = await offline(); const rest = fakeRest(); const call = serve(rest); const api = (d) => { d.settings.economic = { ...cfg }; return new EconomicApi(call, d.settings.economic); }; for (const d of [o.a, o.b]) Object.assign(d.customers.find((x) => x.id === o.n.customerId), { economicNumber: 9100, economicSynced: true, economicAgreement: '1', billTo: null }); rest.st.customers[9100] = { customerNumber: 9100, name: 'x' };
    rest.st.reject = 1; await S.approveInvoices(o.b, admin, [o.n2.id], api(o.b)); const l = o.b.invoiceLinks.at(-1); assert.equal(l.status, 'fejl'); assert.deepEqual(l.rids, [o.rid]); return { o, rest, api, l }; };
  const { o, rest, api } = await mk(); // A kender ikke forsøget og giver opgaven til n, som er først; derefter synk begge veje
  await o.B.sync(o.b); o.b.invoiceLinks.at(-1); await o.A.sync(o.a); const hidden = o.a.invoiceLinks; o.a.invoiceLinks = []; S.settleExtras(o.a); assert.deepEqual(o.tot(o.a), [500, 0]); o.a.invoiceLinks = hidden; await o.sync();
  const l = o.b.invoiceLinks.find((x) => x.visitIds.includes(o.n2.id)); await S.retryInvoice(o.b, admin, l.id, api(o.b)); assert.equal(l.status, 'kladde', l.error); const d = Object.values(rest.st.drafts); assert.equal(d.length, 1); assert.equal(d[0].lines.filter((x) => /Tagrende/.test(x.description)).length, 1); assert.equal(d[0].netAmount, o.n2.price + 500);
  const k = await mk(); const v = k.o.get(k.o.n2.id, k.o.b); k.o.b.visits = k.o.b.visits.map((x) => (x.id === v.id ? { ...x, extras: undefined } : x)); await S.retryInvoice(k.o.b, admin, k.l.id, k.api(k.o.b)); assert.equal(k.l.status, 'fejl'); assert.match(k.l.error, /er ændret/); assert.equal(Object.keys(k.rest.st.drafts).length, 0);
});
