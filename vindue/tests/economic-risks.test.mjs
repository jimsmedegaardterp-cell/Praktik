// Issue #111: farer i fakturaflowet mod en falsk e-conomic, der følger den DOKUMENTEREDE adfærd (restdocs.e-conomic.com):
//  - Idempotency-Key: et genforsøg med samme nøgle inden for 1 time giver det oprindelige svar (ikke for GET).
//  - En bogført kladde findes ikke længere som kladde (bogføring af den igen → 404 → serverfunktionen svarer alreadyBooked).
//  - references.other kan filtreres på både /invoices/drafts og /invoices/booked.
// Udokumenteret (hypotese, styres med dedupeInFlight): hvad der sker ved to SAMTIDIGE kald med samme nøgle.
// Kun syntetiske data. HUL 1–6 er alle lukket (4 og 6 af låsen på serveren, #118 valg B).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EconomicApi } from '../js/adapters.js';
import * as S from '../js/services.js';
import * as SY from '../js/sync.js';
import { seedDb, freshDb } from '../js/seed.js';
import { invoiceLock } from './helpers/invoice-lock.mjs';

const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const cfg = { layout: 21, paymentTerms: 1, vatZone: 1, customerGroup: 1, product: '1', journal: 1, cashAccount: 5800, enabled: true, autoBook: true };
const HOUR = 3600e3;
const tick = () => new Promise((r) => setImmediate(r));

function fakeEconomic({ dedupeInFlight = true } = {}) {
  const st = { t: Date.parse('2026-12-01T08:00:00Z'), customers: {}, drafts: {}, booked: {}, seq: { c: 5000, d: 1, i: 100 }, cache: new Map(),
    calls: [], fail: {}, lose: {}, hang: {} };
  const lock = invoiceLock({ now: () => st.t });
  const once = (bag, op) => (bag[op] > 0 ? (bag[op]--, true) : false);
  async function withIdem(key, run) {
    const hit = key && st.cache.get(key);
    if (hit && st.t - hit.at < HOUR) return hit.p;
    const p = (async () => { await tick(); return run(); })();
    if (key && dedupeInFlight) st.cache.set(key, { at: st.t, p });
    try { const r = await p; if (key && !dedupeInFlight) st.cache.set(key, { at: st.t, p: Promise.resolve(r) }); return r; }
    catch (e) { st.cache.delete(key); throw e; }
  }
  const ops = {
    findCustomer({ number, name }) { const e = Object.entries(st.customers).map(([n, c]) => ({ customerNumber: +n, name: c.name })); return { byNumber: e.find((x) => x.customerNumber === number) || null, sameName: e.filter((x) => x.customerNumber !== number && x.name === name) }; },
    createCustomer({ customer, number }) { const n = number || ++st.seq.c; if (st.customers[n]) throw new Error('e-conomic 400: optaget'); st.customers[n] = { name: customer.name, localId: customer.id }; return { customerNumber: n }; },
    createDraft: (p) => withIdem(p.idem, () => {
      const d = st.seq.d++; const net = p.lines.reduce((s, l) => s + l.unitNetPrice * l.quantity, 0);
      st.drafts[d] = { reference: p.reference, customerNumber: p.customerNumber, net }; return { draftNumber: d, net, gross: net * 1.25 };
    }),
    // som serverfunktionen: reservér → slå op → opret → slip låsen (selve index.ts testes i economic-lock.test.mjs)
    async createInvoiceDraft(p) {
      const res = lock.invoice_reserve({ a: '1', r: p.reference, visits: p.visitIds }); if (res.state !== 'ok') return res;
      const out = ops.findBooked(p) || ops.findDraft(p) || await ops.createDraft(p); lock.invoice_done({ a: '1', r: p.reference, l: res.lease }); return out;
    },
    async releaseReference({ reference, reason }) {
      const res = lock.invoice_release_begin({ a: '1', r: reference }); if (res.state === 'released') return { released: true, reason: res.reason }; if (res.state !== 'ok') return res;
      await tick(); const found = ops.findBooked({ reference }) || ops.findDraft({ reference });
      lock.invoice_release_end({ a: '1', r: reference, l: res.lease, why: found ? null : reason }); return found ? { state: 'exists', ...found } : { released: true, reason };
    },
    book: (p) => withIdem(p.idem, () => {
      const d = st.drafts[p.draftNumber]; if (!d) return { alreadyBooked: true };
      const n = st.seq.i++; st.booked[n] = { ...d, gross: d.net * 1.25, remainder: d.net * 1.25 }; delete st.drafts[p.draftNumber];
      return { invoiceNumber: n, gross: d.net * 1.25 };
    }),
    findBooked({ reference }) { const es = Object.entries(st.booked).filter(([, b]) => b.reference === reference); if (es.length > 1) return { ambiguous: es.length }; const e = es[0]; return e ? { invoiceNumber: +e[0], gross: e[1].gross } : null; },
    findDraft({ reference }) { const es = Object.entries(st.drafts).filter(([, d]) => d.reference === reference); if (es.length > 1) return { ambiguous: es.length }; const e = es[0]; return e ? { draftNumber: +e[0], net: e[1].net, gross: e[1].net * 1.25 } : null; },
    status({ numbers }) { return Object.fromEntries(numbers.map((n) => [n, { gross: st.booked[n].gross, remainder: st.booked[n].remainder }])); },
  };
  const call = async (op, p) => {
    st.calls.push([op, p]);
    if (once(st.fail, op)) throw new Error('e-conomic 503: utilgængelig'); // nåede ikke frem
    if (st.hang[op]) { await ops[op](p); return new Promise(() => {}); } // udført, men appen lukkes før svaret
    const r = await ops[op](p);
    if (once(st.lose, op)) throw new Error('timeout'); // udført, men svaret gik tabt
    return r;
  };
  return { st, call, api: () => new EconomicApi(call, cfg) };
}
const clone = (db) => JSON.parse(JSON.stringify(db));
function done(db, n, at) {
  const vs = db.visits.filter((v) => v.status === 'planlagt').slice(0, n);
  vs.forEach((v, i) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'o' + v.id, ...(at ? { at: at[i] } : {}) }));
  return vs.map((v) => v.id);
}
function linked(db) { const c = db.customers.find((x) => x.id === db.visits.find((v) => v.status === 'planlagt').customerId); return c; }
/** Antal bogførte fakturaer pr. besøg (via vores reference SV-<link-id>). En ukendt reference er en fejl i sig selv. */
export function perVisit(booked, links) {
  const byRef = new Map(links.map((l) => ['SV-' + l.id, l.visitIds]));
  const n = {}; for (const b of Object.values(booked)) { const ids = byRef.get(b.reference); if (!ids) throw new Error('ukendt reference ' + b.reference); for (const id of ids) n[id] = (n[id] || 0) + 1; }
  return n;
}
/** Præcis de forventede besøg er bogført – hvert én gang; intet mangler, intet ekstra. */
export function assertExactlyOnce(booked, links, expected) {
  const n = perVisit(booked, links);
  assert.deepEqual(Object.keys(n).sort(), [...expected].sort(), `faktureret: ${JSON.stringify(n)}, forventet: ${JSON.stringify(expected)}`);
  for (const id of expected) assert.equal(n[id], 1, `besøg ${id} faktureret ${n[id]} gange`);
}
const draftsWith = (st, ref) => Object.values(st.drafts).filter((d) => d.reference === ref).length;

/* ---------------- Beskyttelser, der virker i dag ---------------- */

test('tabt svar på kladde, genforsøg inden for 1 time → samme kladde (dokumenteret idempotens), én faktura', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic(); f.st.lose.createInvoiceDraft = 1;
  const [l] = await S.approveAndBook(db, admin, done(db, 1), f.api());
  assert.equal(l.status, 'fejl');
  f.st.t += 30 * 60e3; await S.retryInvoice(db, admin, l.id, f.api()); await S.bookInvoice(db, admin, l.id, f.api());
  assert.equal(l.status, 'bogført'); assert.equal(Object.keys(f.st.booked).length, 1); assert.equal(draftsWith(f.st, 'SV-' + l.id), 0);
});

test('503 ved bogføring → kladden står, bogføres senere – én faktura', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic(); f.st.fail.book = 1;
  const [l] = await S.approveAndBook(db, admin, done(db, 1), f.api());
  assert.equal(l.status, 'kladde'); assert.match(l.error, /503/);
  await S.bookInvoice(db, admin, l.id, f.api());
  assert.equal(l.status, 'bogført'); assert.equal(Object.keys(f.st.booked).length, 1);
});

test('delvis betaling → status "delvis" med restbeløb', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic();
  const [l] = await S.approveAndBook(db, admin, done(db, 1), f.api());
  const b = f.st.booked[l.invoiceNumber]; b.remainder = Math.round(b.gross * 40) / 100;
  await S.syncPayments(db, f.api());
  assert.equal(l.payment, 'delvis'); assert.equal(l.remainder, b.remainder);
});

/* ---------------- Kendte huller (fase 1) ---------------- */

test('HUL 1 (lukket): samlefaktura fejler, og en ny samlefaktura tager de samme besøg med → hvert besøg faktureres præcis én gang', async () => {
    const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic();
    const c = db.customers[0]; c.invoiceInterval = 'maaned';
    const vs = db.visits.filter((v) => v.customerId === c.id && v.status === 'planlagt').slice(0, 3);
    vs.slice(0, 2).forEach((v, i) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'm' + i, at: `2026-11-0${3 + i}T10:00:00Z` }));
    f.st.fail.createInvoiceDraft = 1; // Jim fakturerer de to besøg i hånden, mens e-conomic er nede
    const [l1] = await S.approveAndBook(db, admin, vs.slice(0, 2).map((v) => v.id), f.api(), { perCustomer: true });
    assert.equal(l1.status, 'fejl');
    S.registerVisit(db, admin, vs[2].id, { result: 'udfoert', opId: 'm2', at: '2026-11-05T10:00:00Z' }); // et tredje besøg i november
    await S.autoInvoice(db, admin, f.api(), { from: '2000-01-01', nowMs: Date.parse('2026-12-01T08:00:00Z') }); // månedsskifte
    assertExactlyOnce(f.st.booked, db.invoiceLinks, vs.map((v) => v.id));
  });

test('HUL 2 (lukket): appen lukkes, mens kladden oprettes → "afventer" genoptages efter 5 min, kladden findes via reference, én faktura', async () => {
    const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic(); f.st.hang.createInvoiceDraft = true;
    const ids = done(db, 1); const t0 = Date.parse(db.visits.find((v) => v.id === ids[0]).completion.at);
    S.approveAndBook(db, admin, ids, f.api()); await tick(); await tick(); await tick();
    const other = clone(db); // tilstanden, der nåede at blive gemt/synkroniseret, før appen blev lukket
    assert.equal(other.invoiceLinks[0].status, 'afventer');
    f.st.hang.createInvoiceDraft = false;
    for (const m of [6, 30, 120]) { f.st.t = t0 + m * 60e3; await S.autoInvoice(other, admin, f.api(), { from: '2000-01-01', nowMs: t0 + m * 60e3 }); }
    assert.equal(other.invoiceLinks[0].status, 'bogført', 'besøget blev aldrig faktureret');
    assert.equal(Object.keys(f.st.booked).length, 1); assert.equal(draftsWith(f.st, 'SV-' + other.invoiceLinks[0].id), 0, 'forældreløs kladde');
  });

test('HUL 3 (lukket): tabt svar på kladde og genforsøg efter mere end 1 time → kladden findes via reference, ingen forældreløs kladde', async () => {
    const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic(); f.st.lose.createInvoiceDraft = 1;
    const [l] = await S.approveAndBook(db, admin, done(db, 1), f.api());
    f.st.t += 2 * HOUR; await S.retryInvoice(db, admin, l.id, f.api()); await S.bookInvoice(db, admin, l.id, f.api());
    assert.equal(Object.keys(f.st.booked).length, 1);
    assert.equal(draftsWith(f.st, 'SV-' + l.id), 0, 'en forældreløs kladde ligger i e-conomic – bogføres den i hånden, faktureres kunden to gange');
  });

test('HUL 4 (lukket): to admin-enheder fakturerer samme gruppe samtidig, og e-conomic deduplikerer ikke samtidige kald → én faktura', async () => {
    const a = seedDb('2026-11-02'); a.settings.economic = cfg; const f = fakeEconomic({ dedupeInFlight: false });
    const c = linked(a); f.st.customers[7001] = { name: c.name }; c.economicNumber = 7001; c.economicSynced = true;
    const ids = done(a, 1); const b = clone(a); const t = Date.parse(a.visits.find((v) => v.id === ids[0]).completion.at) + 6 * 60e3;
    await Promise.all([S.approveAndBook(a, admin, ids, f.api()), S.approveAndBook(b, admin, ids, f.api())]); void t;
    assertExactlyOnce(f.st.booked, [...a.invoiceLinks, ...b.invoiceLinks], ids);
  });

test('HUL 5 (lukket): en fejlet faktura prøves højst hvert 10. minut – også når køen samler fejlede besøg op', async () => {
    const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic(); f.st.fail.createInvoiceDraft = 99;
    const ids = done(db, 1); const t = Date.parse(db.visits.find((v) => v.id === ids[0]).completion.at) + 6 * 60e3;
    await S.autoInvoice(db, admin, f.api(), { from: '2000-01-01', nowMs: t });
    const n0 = f.st.calls.filter(([op]) => op === 'createInvoiceDraft').length;
    for (let m = 1; m <= 5; m++) await S.autoInvoice(db, admin, f.api(), { from: '2000-01-01', nowMs: t + m * 60e3 });
    assert.equal(f.st.calls.filter(([op]) => op === 'createInvoiceDraft').length, n0, 'nye kald inden for 10 minutter');
  });

test('HUL 6 (lukket): to enheder fakturerer samtidig OVERLAPPENDE grupper ([a,b] og [a,b,c]) → hvert besøg præcis én gang, når enhederne har synket', async () => {
    const a = seedDb('2026-11-02'); a.settings.economic = cfg; const f = fakeEconomic({ dedupeInFlight: true });
    const c = a.customers[0]; f.st.customers[7001] = { name: c.name }; c.economicNumber = 7001; c.economicSynced = true;
    const vs = a.visits.filter((v) => v.customerId === c.id && v.status === 'planlagt').slice(0, 3);
    vs.forEach((v, i) => S.registerVisit(a, admin, v.id, { result: 'udfoert', opId: 'p' + i, at: `2026-11-0${3 + i}T10:00:00Z` }));
    const b = clone(a); const ids = vs.map((v) => v.id);
    // enhed A har kun set de to første besøg, enhed B alle tre (synk-forsinkelse); begge fakturerer samlet for kunden
    await Promise.all([S.approveAndBook(a, admin, ids.slice(0, 2), f.api(), { perCustomer: true }), S.approveAndBook(b, admin, ids, f.api(), { perCustomer: true })]);
    const all = () => [...a.invoiceLinks, ...b.invoiceLinks]; assertExactlyOnce(f.st.booked, all(), ids.slice(0, 2)); // B fik intet: c venter
    assert.match(b.invoiceLinks[0].error, /allerede reserveret/);
    b.invoiceLinks.push(clone(a.invoiceLinks[0])); await S.autoInvoice(b, admin, f.api(), { from: '2000-01-01', nowMs: Date.parse('2026-12-01T08:00:00Z') });
    await S.approveAndBook(b, admin, [ids[2]], f.api(), { perCustomer: true }); assertExactlyOnce(f.st.booked, all(), ids);
  });

test('kontrol af selve tjekket: manglende besøg, dobbelt besøg og ukendt reference afvises', () => {
  const links = [{ id: 'L1', visitIds: ['a', 'b'] }, { id: 'L2', visitIds: ['c'] }];
  assert.doesNotThrow(() => assertExactlyOnce({ 1: { reference: 'SV-L1' }, 2: { reference: 'SV-L2' } }, links, ['a', 'b', 'c']));
  assert.throws(() => assertExactlyOnce({ 1: { reference: 'SV-L1' } }, links, ['a', 'b', 'c']), /forventet/, 'c mangler');
  assert.throws(() => assertExactlyOnce({}, links, ['a', 'b', 'c']), /forventet/, 'tomt resultat');
  assert.throws(() => assertExactlyOnce({ 1: { reference: 'SV-L1' }, 2: { reference: 'SV-L1' }, 3: { reference: 'SV-L2' } }, links, ['a', 'b', 'c']), /2 gange/, 'dobbelt');
  assert.throws(() => assertExactlyOnce({ 1: { reference: 'SV-L1' }, 2: { reference: 'SV-L2' }, 3: { reference: 'SV-X' } }, links, ['a', 'b', 'c']), /ukendt reference/);
});

// ---------- Fase 1 (valg A): beskyttelser ud over HUL 1–5 ----------
const devA = { id: 'dev_a', name: 'iPhone A' }, devB = { id: 'dev_b', name: 'Mac B' };

test('fare 7a: automatikken kører kun på den valgte enhed – den anden laver ingen kald; kan flyttes', async () => {
  const a = seedDb('2026-11-02'); a.settings.economic = { ...cfg }; const f = fakeEconomic({ dedupeInFlight: false });
  const ids = done(a, 1); const t = Date.parse(a.visits.find((v) => v.id === ids[0]).completion.at) + 16 * 60e3;
  S.moveAutoRunner(a.settings, devA, t - 11 * 60e3); const b = clone(a); // B har hentet valget af A
  await Promise.all([S.autoInvoice(a, admin, f.api(), { from: '2000-01-01', nowMs: t, device: devA }), S.autoInvoice(b, admin, f.api(), { from: '2000-01-01', nowMs: t, device: devB })]);
  assertExactlyOnce(f.st.booked, [...a.invoiceLinks, ...b.invoiceLinks], ids);
  assert.equal(b.invoiceLinks.length, 0, 'enhed B må ikke fakturere');
  S.moveAutoRunner(b.settings, devB, t); assert.equal(S.mayRunAuto(b.settings, devA, t + 11 * 60e3), false); assert.equal(S.mayRunAuto(b.settings, devB, t + 11 * 60e3), true);
});

test('fare 7a: advarsel, når automatikken ikke har kørt (besøg venter i over 2 timer); månedskunder først efter månedsskifte', () => {
  const db = seedDb('2026-11-02'); db.settings.economic = { ...cfg, autoFrom: '2000-01-01' };
  const ids = done(db, 2); const t = Date.parse('2026-11-10T10:00:00Z'); // fast tidspunkt: med det rigtige ur fejler månedskravet de sidste 3 timer af en måned
  for (const id of ids) db.visits.find((v) => v.id === id).completion.at = new Date(t).toISOString();
  assert.equal(S.autoBacklog(db, { nowMs: t + 60 * 60e3 }), 0);
  assert.equal(S.autoBacklog(db, { nowMs: t + 3 * 3600e3 }), 2);
  db.customers.forEach((c) => (c.invoiceInterval = 'maaned')); assert.equal(S.autoBacklog(db, { nowMs: t + 3 * 3600e3 }), 0);
});

test('fare 6: findes fakturaen allerede som bogført (anden enhed), bogføres kladden ikke igen', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic();
  const [l] = await S.approveInvoices(db, admin, done(db, 1), f.api()); assert.equal(l.status, 'kladde');
  const other = clone(db); await S.bookInvoice(other, admin, l.id, f.api()); // en anden enhed bogførte den
  f.st.drafts[99] = { reference: 'SV-' + l.id, net: 1 }; const bookCalls = () => f.st.calls.filter(([op]) => op === 'book').length; const n0 = bookCalls();
  l.draftNumber = 99; await S.bookInvoice(db, admin, l.id, f.api()); // fx en forældreløs kladde med samme reference
  assert.equal(bookCalls(), n0, 'bogføring kaldt igen'); assert.equal(l.status, 'bogført'); assert.equal(Object.keys(f.st.booked).length, 1);
});

test('fare 5: to kladder med samme reference → "tvetydig", ingen ny kladde og ingen bogføring', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic(); f.st.fail.createInvoiceDraft = 1;
  const [l] = await S.approveAndBook(db, admin, done(db, 1), f.api()); assert.equal(l.status, 'fejl');
  f.st.drafts[50] = { reference: 'SV-' + l.id, net: 1 }; f.st.drafts[51] = { reference: 'SV-' + l.id, net: 1 };
  await S.retryInvoice(db, admin, l.id, f.api());
  assert.equal(l.status, 'fejl'); assert.match(l.error, /2 kladder har referencen/);
  assert.equal(Object.keys(f.st.drafts).length, 2, 'ny kladde oprettet'); assert.equal(Object.keys(f.st.booked).length, 0);
});

test('HUL 1: kan det fejlede link ikke afstemmes (e-conomic nede), bevares reservationen – besøgene kommer ikke med i en ny gruppe', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic();
  const c = db.customers[0]; const vs = db.visits.filter((v) => v.customerId === c.id && v.status === 'planlagt').slice(0, 3);
  vs.forEach((v, i) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'r' + i, at: `2026-11-0${3 + i}T10:00:00Z` }));
  f.st.lose.createInvoiceDraft = 1; // kladden blev oprettet, men svaret gik tabt → linket står som fejl
  const [l1] = await S.approveAndBook(db, admin, vs.slice(0, 2).map((v) => v.id), f.api(), { perCustomer: true }); assert.equal(l1.status, 'fejl');
  f.st.fail.findBooked = 1; // afstemningen kan ikke gennemføres lige nu
  const r = await S.approveAndBook(db, admin, vs.map((v) => v.id), f.api(), { perCustomer: true });
  assert.deepEqual(r.flatMap((l) => l.visitIds), [vs[2].id], 'kun det tredje besøg må faktureres nu'); assert.equal(l1.status, 'fejl');
  f.st.t += 2 * HOUR; await S.retryInvoice(db, admin, l1.id, f.api()); await S.bookInvoice(db, admin, l1.id, f.api()); // senere: kladden findes og bogføres
  assertExactlyOnce(f.st.booked, db.invoiceLinks, vs.map((v) => v.id));
});

test('HUL 2: gamle "afventer"-links fra før automatikken blev slået til genoptages ikke', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic();
  db.invoiceLinks.push({ id: 'inv_old', idempotencyKey: 'k', customerId: db.customers[0].id, visitIds: ['x'], status: 'afventer', createdAt: '2026-01-01T00:00:00Z', attempts: 1 });
  await S.autoInvoice(db, admin, f.api(), { from: '2026-06-01T00:00:00Z', nowMs: Date.parse('2026-12-01T08:00:00Z') });
  assert.equal(db.invoiceLinks[0].status, 'afventer'); assert.equal(f.st.calls.length, 0);
});

test('HUL 1 på tværs af enheder: et fejlet link prøves ikke igen, når en anden enhed har faktureret besøgene i et nyt link', async () => {
  const a = seedDb('2026-11-02'); a.settings.economic = cfg; const f = fakeEconomic();
  const c = a.customers[0]; const vs = a.visits.filter((v) => v.customerId === c.id && v.status === 'planlagt').slice(0, 3);
  vs.forEach((v, i) => S.registerVisit(a, admin, v.id, { result: 'udfoert', opId: 'x' + i, at: `2026-11-0${3 + i}T10:00:00Z` }));
  f.st.fail.createInvoiceDraft = 1; const [l1] = await S.approveAndBook(a, admin, vs.slice(0, 2).map((v) => v.id), f.api(), { perCustomer: true }); assert.equal(l1.status, 'fejl');
  const b = clone(a); const [l2] = await S.approveAndBook(b, admin, vs.map((v) => v.id), f.api(), { perCustomer: true }); assert.equal(l2.status, 'bogført');
  a.invoiceLinks.push(clone(l2)); // A har hentet B's nye link, men endnu ikke B's ændring af l1
  await S.autoInvoice(a, admin, f.api(), { from: '2000-01-01', nowMs: Date.parse('2026-12-01T08:00:00Z') });
  assert.equal(l1.status, 'erstattet'); assertExactlyOnce(f.st.booked, b.invoiceLinks, vs.map((v) => v.id));
});

// ---------- #117 review (ChatGPT 8251191328) ----------
const oldServer = (f) => new EconomicApi(async (op, p) => { if (op === 'findDraft') throw new Error('Ukendt handling'); return f.call(op, p); }, cfg);

test('#117 R1: samme enhed, to samtidige faktureringer [a,b] og [a,b,c] (fx automatik + klik) → hvert besøg præcis én gang', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic();
  const c = db.customers[0]; const vs = db.visits.filter((v) => v.customerId === c.id && v.status === 'planlagt').slice(0, 3);
  vs.forEach((v, i) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 's' + i, at: `2026-11-0${3 + i}T10:00:00Z` }));
  const ids = vs.map((v) => v.id);
  await Promise.all([S.approveAndBook(db, admin, ids.slice(0, 2), f.api(), { perCustomer: true }), S.approveAndBook(db, admin, ids, f.api(), { perCustomer: true })]);
  assertExactlyOnce(f.st.booked, db.invoiceLinks, ids);
});

test('#117 R2: gammel serverfunktion (intet kladdeopslag) + tabt svar på [a,b] → reservationen bevares, ingen forældreløs kladde', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic();
  const c = db.customers[0]; const vs = db.visits.filter((v) => v.customerId === c.id && v.status === 'planlagt').slice(0, 3);
  vs.forEach((v, i) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'o' + i, at: `2026-11-0${3 + i}T10:00:00Z` }));
  const ids = vs.map((v) => v.id); f.st.lose.createInvoiceDraft = 1;
  const [l1] = await S.approveAndBook(db, admin, ids.slice(0, 2), oldServer(f), { perCustomer: true }); assert.equal(l1.status, 'fejl');
  const r = await S.approveAndBook(db, admin, ids, oldServer(f), { perCustomer: true });
  assert.deepEqual(r.flatMap((l) => l.visitIds), [ids[2]], 'a og b må ikke tages med, når det ikke kan afgøres, om deres kladde findes'); assert.equal(l1.status, 'fejl');
  await S.retryInvoice(db, admin, l1.id, oldServer(f)); await S.bookInvoice(db, admin, l1.id, oldServer(f)); // inden for 1 time: samme nøgle → samme kladde
  // #143: uden kladdeopslag kan momsen ikke kontrolleres, så der bogføres intet, før den nye serverfunktion er lagt ind
  assert.equal(Object.keys(f.st.booked).length, 0); for (const l of [l1, ...r]) { assert.equal(l.status, 'kladde'); assert.match(l.error, /serverfunktion/); await S.bookInvoice(db, admin, l.id, f.api()); }
  assertExactlyOnce(f.st.booked, db.invoiceLinks, ids); assert.equal(Object.keys(f.st.drafts).length, 0, 'forældreløs kladde');
});

test('#117 R3: ingen automatisk overtagelse – to enheder uden valgt automatik-enhed fakturerer ikke; ny ejer venter 10 min; gammel ejer stopper efter synk', async () => {
  const a = seedDb('2026-11-02'); a.settings.economic = { ...cfg }; const f = fakeEconomic({ dedupeInFlight: false });
  const ids = done(a, 1); const t = Date.parse(a.visits.find((v) => v.id === ids[0]).completion.at) + 6 * 60e3;
  const b = clone(a); // indstillingerne klones FØR nogen enhed er valgt
  await Promise.all([S.autoInvoice(a, admin, f.api(), { from: '2000-01-01', nowMs: t, device: devA }), S.autoInvoice(b, admin, f.api(), { from: '2000-01-01', nowMs: t, device: devB })]);
  assert.equal(f.st.calls.length, 0, 'ingen enhed må fakturere uden et udtrykkeligt valg');
  S.moveAutoRunner(a.settings, devA, t); const b2 = clone(a); // A vælges; B henter valget
  await S.autoInvoice(a, admin, f.api(), { from: '2000-01-01', nowMs: t + 5 * 60e3, device: devA }); assert.equal(f.st.calls.length, 0, 'ny ejer venter 10 min');
  await Promise.all([S.autoInvoice(a, admin, f.api(), { from: '2000-01-01', nowMs: t + 11 * 60e3, device: devA }), S.autoInvoice(b2, admin, f.api(), { from: '2000-01-01', nowMs: t + 11 * 60e3, device: devB })]);
  assertExactlyOnce(f.st.booked, [...a.invoiceLinks, ...b2.invoiceLinks], ids); assert.equal(b2.invoiceLinks.length, 0);
  S.moveAutoRunner(b2.settings, devB, t + 20 * 60e3); a.settings.economic = { ...b2.settings.economic }; // flyttet til B; A har synkroniseret
  assert.equal(S.mayRunAuto(a.settings, devA, t + 40 * 60e3), false, 'gammel ejer stopper');
  assert.equal(S.mayRunAuto(b2.settings, devB, t + 25 * 60e3), false, 'B venter 10 min efter skiftet');
  assert.equal(S.mayRunAuto(b2.settings, devB, t + 31 * 60e3), true);
});

test('#117 R4: valget af automatik-enhed når den anden enhed gennem synken – også når den gamle ejer har en usynket ændring i indstillingerne', async () => {
  for (const pending of [false, true]) {
    const server = new SY.MemoryBackend(); const engine = () => new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: 'o' }, role: 'admin' }); const t = Date.parse('2026-12-01T08:00:00Z'); const min = 60e3;
    const a = seedDb('2026-11-02'); a.settings.economic = { ...cfg }; S.moveAutoRunner(a.settings, devA, t); const aS = engine(); await aS.sync(a);
    const b = freshDb(); const bS = engine(); await bS.sync(b); assert.equal(b.settings.economic.autoDevice, devA.id);
    S.moveAutoRunner(b.settings, devB, t + 60 * min); await bS.sync(b); // B overtager
    if (pending) { a.settings.stopMin = 7; a.settings.economic.sendEmail = false; } // A har ikke hentet skiftet og har ændret noget andet
    await aS.sync(a);
    assert.equal(S.mayRunAuto(a.settings, devA, t + 75 * min), false, `gammel ejer stopper efter synk (usynket ændring: ${pending})`);
    await bS.sync(b); const c = freshDb(); await engine().sync(c); // c = ny app-session, der kun har serverens data
    for (const d of [a, b, c]) { assert.equal(d.settings.economic.autoDevice, devB.id); assert.equal(d.settings.economic.autoDeviceAt, new Date(t + 60 * min).toISOString());
      if (pending) { assert.equal(d.settings.stopMin, 7, 'A\'s anden ændring er bevaret'); assert.equal(d.settings.economic.sendEmail, false); } }
    assert.equal(S.mayRunAuto(b.settings, devB, t + 75 * min), true);
  }
});

test('#117 R4: et nyere lokalt valg af automatik-enhed vinder over et ældre på serveren', () => {
  const rec = (dev, at) => { const s = { economic: { ...cfg } }; S.moveAutoRunner(s, dev, at); return { kind: 'settings', id: 'main', data: { settings: s } }; };
  const m = SY.resolveConflict(rec(devA, 2000), rec(devB, 1000)); assert.equal(m.data.settings.economic.autoDevice, devA.id);
});
