// Issue #111: farer i fakturaflowet mod en falsk e-conomic, der følger den DOKUMENTEREDE adfærd (restdocs.e-conomic.com):
//  - Idempotency-Key: et genforsøg med samme nøgle inden for 1 time giver det oprindelige svar (ikke for GET).
//  - En bogført kladde findes ikke længere som kladde (bogføring af den igen → 404 → serverfunktionen svarer alreadyBooked).
//  - references.other kan filtreres på både /invoices/drafts og /invoices/booked.
// Udokumenteret (hypotese, styres med dedupeInFlight): hvad der sker ved to SAMTIDIGE kald med samme nøgle.
// Kun syntetiske data. Tests med `todo` er kendte huller, som fase 1 i docs/economic-integration.md skal lukke –
// de fejler i dag (det viser, at de skelner) og tæller ikke som fejl i CI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EconomicApi } from '../js/adapters.js';
import * as S from '../js/services.js';
import { seedDb } from '../js/seed.js';

const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const cfg = { layout: 21, paymentTerms: 1, vatZone: 1, customerGroup: 1, product: '1', journal: 1, cashAccount: 5800, enabled: true };
const HOUR = 3600e3;
const tick = () => new Promise((r) => setImmediate(r));

function fakeEconomic({ dedupeInFlight = true } = {}) {
  const st = { t: Date.parse('2026-12-01T08:00:00Z'), customers: {}, drafts: {}, booked: {}, seq: { c: 5000, d: 1, i: 100 }, cache: new Map(),
    calls: [], fail: {}, lose: {}, hang: {} };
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
    upsertCustomer({ customer, number }) {
      if (number) { if (!st.customers[number]) throw new Error('e-conomic 404: kunde findes ikke'); return { customerNumber: number }; }
      const n = ++st.seq.c; st.customers[n] = { name: customer.name, localId: customer.id }; return { customerNumber: n };
    },
    createDraft: (p) => withIdem(p.idem, () => {
      const d = st.seq.d++; const net = p.lines.reduce((s, l) => s + l.unitNetPrice * l.quantity, 0);
      st.drafts[d] = { reference: p.reference, customerNumber: p.customerNumber, net }; return { draftNumber: d, net, gross: net * 1.25 };
    }),
    book: (p) => withIdem(p.idem, () => {
      const d = st.drafts[p.draftNumber]; if (!d) return { alreadyBooked: true };
      const n = st.seq.i++; st.booked[n] = { ...d, gross: d.net * 1.25, remainder: d.net * 1.25 }; delete st.drafts[p.draftNumber];
      return { invoiceNumber: n, gross: d.net * 1.25 };
    }),
    findBooked({ reference }) { const e = Object.entries(st.booked).find(([, b]) => b.reference === reference); return e ? { invoiceNumber: +e[0], gross: e[1].gross } : null; },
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
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic(); f.st.lose.createDraft = 1;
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

test('HUL 1: samlefaktura fejler, og en ny samlefaktura tager de samme besøg med → besøgene faktureres to gange',
  { todo: 'fase 1: et besøg må kun høre til ét levende link; et fejlet link, hvis besøg er faktureret andetsteds, erstattes og prøves ikke igen' }, async () => {
    const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic();
    const c = db.customers[0]; c.invoiceInterval = 'maaned';
    const vs = db.visits.filter((v) => v.customerId === c.id && v.status === 'planlagt').slice(0, 3);
    vs.slice(0, 2).forEach((v, i) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'm' + i, at: `2026-11-0${3 + i}T10:00:00Z` }));
    f.st.fail.createDraft = 1; // Jim fakturerer de to besøg i hånden, mens e-conomic er nede
    const [l1] = await S.approveAndBook(db, admin, vs.slice(0, 2).map((v) => v.id), f.api(), { perCustomer: true });
    assert.equal(l1.status, 'fejl');
    S.registerVisit(db, admin, vs[2].id, { result: 'udfoert', opId: 'm2', at: '2026-11-05T10:00:00Z' }); // et tredje besøg i november
    await S.autoInvoice(db, admin, f.api(), { from: '2000-01-01', nowMs: Date.parse('2026-12-01T08:00:00Z') }); // månedsskifte
    assertExactlyOnce(f.st.booked, db.invoiceLinks, vs.map((v) => v.id));
  });

test('HUL 2: appen lukkes, mens kladden oprettes → linket hænger i "afventer", og besøget faktureres aldrig',
  { todo: 'fase 1: "afventer" ældre end få minutter genoptages; kladden findes via reference i stedet for at oprette en ny' }, async () => {
    const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic(); f.st.hang.createDraft = true;
    const ids = done(db, 1); const t0 = Date.parse(db.visits.find((v) => v.id === ids[0]).completion.at);
    S.approveAndBook(db, admin, ids, f.api()); await tick(); await tick(); await tick();
    const other = clone(db); // tilstanden, der nåede at blive gemt/synkroniseret, før appen blev lukket
    assert.equal(other.invoiceLinks[0].status, 'afventer');
    f.st.hang.createDraft = false;
    for (const m of [6, 30, 120]) { f.st.t = t0 + m * 60e3; await S.autoInvoice(other, admin, f.api(), { from: '2000-01-01', nowMs: t0 + m * 60e3 }); }
    assert.equal(other.invoiceLinks[0].status, 'bogført', 'besøget blev aldrig faktureret');
    assert.equal(Object.keys(f.st.booked).length, 1); assert.equal(draftsWith(f.st, 'SV-' + other.invoiceLinks[0].id), 0, 'forældreløs kladde');
  });

test('HUL 3: tabt svar på kladde og genforsøg efter mere end 1 time → en ekstra, forældreløs kladde med samme reference',
  { todo: 'fase 1: slå kladde op på references.other før oprettelse' }, async () => {
    const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic(); f.st.lose.createDraft = 1;
    const [l] = await S.approveAndBook(db, admin, done(db, 1), f.api());
    f.st.t += 2 * HOUR; await S.retryInvoice(db, admin, l.id, f.api()); await S.bookInvoice(db, admin, l.id, f.api());
    assert.equal(Object.keys(f.st.booked).length, 1);
    assert.equal(draftsWith(f.st, 'SV-' + l.id), 0, 'en forældreløs kladde ligger i e-conomic – bogføres den i hånden, faktureres kunden to gange');
  });

test('HUL 4: to admin-enheder fakturerer samtidig, og e-conomic deduplikerer ikke samtidige kald (udokumenteret) → to fakturaer',
  { todo: 'fase 1: kun én enhed kører automatikken (lås med udløb) + slå bogført faktura op lige før bogføring; fase 2: lås på serveren' }, async () => {
    const a = seedDb('2026-11-02'); a.settings.economic = cfg; const f = fakeEconomic({ dedupeInFlight: false });
    const c = linked(a); f.st.customers[7001] = { name: c.name }; c.economicNumber = 7001; c.economicSynced = true;
    const ids = done(a, 1); const b = clone(a); const t = Date.parse(a.visits.find((v) => v.id === ids[0]).completion.at) + 6 * 60e3;
    await Promise.all([S.autoInvoice(a, admin, f.api(), { from: '2000-01-01', nowMs: t }), S.autoInvoice(b, admin, f.api(), { from: '2000-01-01', nowMs: t })]);
    assert.equal(Object.keys(f.st.booked).length, 1, 'kunden har fået to fakturaer for samme besøg');
  });

test('HUL 5: en fejlet faktura prøves igen hvert minut via køen, ikke højst hvert 10. minut',
  { todo: 'fase 1: samme ventetid (og grænse for antal forsøg) gælder også, når køen samler fejlede besøg op' }, async () => {
    const db = seedDb('2026-11-02'); db.settings.economic = cfg; const f = fakeEconomic(); f.st.fail.createDraft = 99;
    const ids = done(db, 1); const t = Date.parse(db.visits.find((v) => v.id === ids[0]).completion.at) + 6 * 60e3;
    await S.autoInvoice(db, admin, f.api(), { from: '2000-01-01', nowMs: t });
    const n0 = f.st.calls.filter(([op]) => op === 'createDraft').length;
    for (let m = 1; m <= 5; m++) await S.autoInvoice(db, admin, f.api(), { from: '2000-01-01', nowMs: t + m * 60e3 });
    assert.equal(f.st.calls.filter(([op]) => op === 'createDraft').length, n0, 'nye kald inden for 10 minutter');
  });

test('HUL 6: to enheder fakturerer samtidig OVERLAPPENDE grupper ([a,b] og [a,b,c]) → a og b faktureres to gange, også med perfekt deduplikering',
  { todo: 'valg B før fase 3: atomisk reservation pr. (org, besøg) for hele gruppen, før e-conomic kaldes' }, async () => {
    const a = seedDb('2026-11-02'); a.settings.economic = cfg; const f = fakeEconomic({ dedupeInFlight: true });
    const c = a.customers[0]; f.st.customers[7001] = { name: c.name }; c.economicNumber = 7001; c.economicSynced = true;
    const vs = a.visits.filter((v) => v.customerId === c.id && v.status === 'planlagt').slice(0, 3);
    vs.forEach((v, i) => S.registerVisit(a, admin, v.id, { result: 'udfoert', opId: 'p' + i, at: `2026-11-0${3 + i}T10:00:00Z` }));
    const b = clone(a); const ids = vs.map((v) => v.id);
    // enhed A har kun set de to første besøg, enhed B alle tre (synk-forsinkelse); begge fakturerer samlet for kunden
    await Promise.all([S.approveAndBook(a, admin, ids.slice(0, 2), f.api(), { perCustomer: true }), S.approveAndBook(b, admin, ids, f.api(), { perCustomer: true })]);
    assertExactlyOnce(f.st.booked, [...a.invoiceLinks, ...b.invoiceLinks], ids);
  });

test('kontrol af selve tjekket: manglende besøg, dobbelt besøg og ukendt reference afvises', () => {
  const links = [{ id: 'L1', visitIds: ['a', 'b'] }, { id: 'L2', visitIds: ['c'] }];
  assert.doesNotThrow(() => assertExactlyOnce({ 1: { reference: 'SV-L1' }, 2: { reference: 'SV-L2' } }, links, ['a', 'b', 'c']));
  assert.throws(() => assertExactlyOnce({ 1: { reference: 'SV-L1' } }, links, ['a', 'b', 'c']), /forventet/, 'c mangler');
  assert.throws(() => assertExactlyOnce({}, links, ['a', 'b', 'c']), /forventet/, 'tomt resultat');
  assert.throws(() => assertExactlyOnce({ 1: { reference: 'SV-L1' }, 2: { reference: 'SV-L1' }, 3: { reference: 'SV-L2' } }, links, ['a', 'b', 'c']), /2 gange/, 'dobbelt');
  assert.throws(() => assertExactlyOnce({ 1: { reference: 'SV-L1' }, 2: { reference: 'SV-L2' }, 3: { reference: 'SV-X' } }, links, ['a', 'b', 'c']), /ukendt reference/);
});
