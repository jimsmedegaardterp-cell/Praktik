import test from 'node:test'; import assert from 'node:assert/strict';
import * as S from '../js/services.js'; import * as D from '../js/domain.js'; import { MockEconomic } from '../js/adapters.js';
import { admin, setup, done } from './helpers/economic-server.mjs';
const FREE = { vatZoneFree: 2, autoBook: true }; // den falske e-conomic: zone 2 = uden moms
const drafts = (rest) => rest.to('POST', '/invoices/drafts'); const books = (rest) => rest.to('POST', '/invoices/booked');
const draft = async (t) => { done(t.db, t.v); await S.approveInvoices(t.db, admin, [t.v.id], t.api); return t.db.invoiceLinks.at(-1); };

test('momsfri kunde: kunde, kladde og faktura i e-conomic er uden moms; andre kunder er uændret', async () => {
  const t = setup(FREE); t.c.vatLiable = false; const l = await draft(t);
  assert.equal(l.status, 'kladde', l.error); assert.equal(drafts(t.rest)[0][2].recipient.vatZone.vatZoneNumber, 2); assert.equal(t.rest.to('POST', '/customers')[0][2].vatZone.vatZoneNumber, 2);
  await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'bogført', l.error); assert.equal(l.gross, l.total);
  const u = setup(FREE); delete u.c.vatLiable; const m = await draft(u); // intet valg = momspligtig
  assert.equal(drafts(u.rest)[0][2].recipient.vatZone.vatZoneNumber, 1); await S.bookInvoice(u.db, admin, m.id, u.api); assert.equal(m.status, 'bogført', m.error); assert.equal(m.gross, D.round2(m.total * 1.25));
});

test('momsfri kunde uden valgt momszone (eller med den almindelige): intet oprettes i e-conomic', async () => {
  for (const zone of [undefined, null, 1]) { const t = setup({ vatZoneFree: zone }); t.c.vatLiable = false; const l = await draft(t);
    assert.equal(l.status, 'fejl'); assert.match(l.error, /momsfri.*momszone/i); assert.equal(t.rest.writes().length, 0);
    t.db.settings.economic.vatZoneFree = 2; await S.retryInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'kladde', l.error); assert.equal(l.gross, l.total); }
});

test('betaleren afgør momsen', async () => {
  for (const free of [true, false]) { const t = setup(FREE); const payer = { id: 'bet', name: 'Ejendom ApS', customerNo: '77', vatLiable: !free }; t.db.customers.push(payer); t.c.billTo = 'bet'; t.c.vatLiable = free;
    await draft(t); assert.equal(drafts(t.rest)[0][2].recipient.vatZone.vatZoneNumber, free ? 2 : 1); assert.equal(S.grossOf(t.db, t.c, 100), free ? 100 : 125); assert.equal(S.paperInvoice(t.db, t.v).vat === 0, free); }
});

test('kladdens moms kontrolleres før bogføring: kunden er ændret, eller momszonen lægger alligevel moms på', async () => {
  let t = setup(FREE); let l = await draft(t); t.c.vatLiable = false; await S.bookInvoice(t.db, admin, l.id, t.api);
  assert.equal(l.status, 'kladde'); assert.match(l.error, /med moms/); assert.equal(books(t.rest).length, 0);
  const d = t.rest.st.drafts[l.draftNumber]; d.grossAmount = d.netAmount; await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'bogført', 'kladden er rettet i e-conomic'); assert.equal(l.gross, l.total);
  t = setup(FREE); t.c.vatLiable = false; l = await draft(t); t.c.vatLiable = true; await S.bookInvoice(t.db, admin, l.id, t.api); assert.match(l.error, /uden moms/); assert.equal(books(t.rest).length, 0);
  t = setup({ ...FREE, vatZoneFree: 3 }); t.c.vatLiable = false; l = await draft(t); await S.bookInvoice(t.db, admin, l.id, t.api); assert.match(l.error, /med moms/); assert.equal(books(t.rest).length, 0);
});

test('øve-udgaven og skøn over beløb inkl. moms følger kunden', async () => {
  const t = setup(); t.c.vatLiable = false; t.db.settings.economic = { enabled: false }; const eco = new MockEconomic(t.db.mock.economic); done(t.db, t.v); await S.approveInvoices(t.db, admin, [t.v.id], eco);
  const l = t.db.invoiceLinks.at(-1); assert.equal(D.invoiceGross(l), l.total); await S.bookInvoice(t.db, admin, l.id, eco); assert.equal(l.status, 'bogført', l.error); assert.equal((await eco.getInvoiceStatus(l.invoiceNumber)).gross, l.total);
});

const edit = (t, l, x) => Object.assign(t.rest.st.drafts[l.draftNumber], x);
/** findDraft uden nettobeløb: udeladt (serverfunktionen fra før denne ændring) eller null. Returnerer en funktion, der slår det fra igen. */
const noNet = (t, v) => { const f = t.api.findDraft; t.api.findDraft = async (r) => { const d = await f.call(t.api, r); if (d) { if (v === undefined) delete d.net; else d.net = v; } return d; }; return () => { t.api.findDraft = f; }; };

test('kladden læses altid igen før bogføring: rettet i e-conomic, efter at appen så den rigtige moms (begge retninger)', async () => {
  for (const free of [true, false]) { const t = setup(FREE); t.c.vatLiable = !free; const l = await draft(t); assert.equal(l.gross, D.addVat(l.total, free), 'appens egen kopi er rigtig');
    edit(t, l, { grossAmount: D.addVat(l.total, !free) }); await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'kladde'); assert.match(l.error, free ? /med moms/ : /uden moms/); assert.equal(books(t.rest).length, 0);
    edit(t, l, { grossAmount: D.addVat(l.total, free) }); await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'bogført', l.error); }
});

test('forkert sats, manglende beløb eller manglende opslag: der bogføres ikke', async () => {
  for (const free of [true, false]) { const t = setup(FREE); t.c.vatLiable = !free; const l = await draft(t); const no = async (re) => { await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'kladde'); assert.match(l.error, re); assert.equal(books(t.rest).length, 0); };
    edit(t, l, { grossAmount: D.round2(l.total * 1.05) }); await no(/anden moms/); edit(t, l, { grossAmount: undefined }); await no(/beløb/); edit(t, l, { grossAmount: null }); await no(/beløb/);
    const d = t.rest.st.drafts[l.draftNumber]; delete t.rest.st.drafts[l.draftNumber]; await no(/findes ikke længere/); t.rest.st.drafts[l.draftNumber] = d;
    const f = t.api.findDraft; t.api.findDraft = async () => { throw new Error('e-conomic 503'); }; await no(/503/); t.api.findDraft = async () => ({ unsupported: true }); await no(/serverfunktion/); t.api.findDraft = async () => ({ draftNumber: 999, net: 1, gross: 1 }); await no(/andet nummer/); t.api.findDraft = f;
    edit(t, l, { grossAmount: D.addVat(l.total, free) }); await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'bogført', l.error); }
});

test('øreafrunding pr. linje og nulbeløb afvises ikke; et beløb rettet med vilje kan bogføres, når serveren oplyser netto', async () => {
  let t = setup(FREE); t.v.price = 99.99; t.v.extras = [{ text: 'a', price: 0.55 }, { text: 'b', price: 0.55 }, { text: 'c', price: 0.55 }]; let l = await draft(t); await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'bogført', l.error);
  for (const free of [true, false]) { t = setup(FREE); t.c.vatLiable = !free; t.v.price = 0; l = await draft(t); await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'bogført', l.error); }
  t = setup(FREE); l = await draft(t); edit(t, l, { netAmount: 200, grossAmount: 250 }); await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'bogført', l.error); assert.equal(l.gross, 250);
});

test('uden kladdens eget netto bogføres der aldrig – heller ikke når brutto ligner det ventede, eller beløbet er 0', async () => {
  for (const v of [undefined, null]) for (const [free, price, net, gross] of [[true, 100, 80, 100], [false, 100, 125, 125], [true, 0, 0, 0], [false, 0, 0, 0]]) {
    const t = setup(FREE); t.c.vatLiable = !free; t.v.price = price; const l = await draft(t); edit(t, l, { netAmount: net, grossAmount: gross }); const undo = noNet(t, v);
    await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'kladde'); assert.match(l.error, /nettobeløb mangler/); assert.equal(books(t.rest).length, 0);
    undo(); await S.bookInvoice(t.db, admin, l.id, t.api); // med netto: forkert moms afvises stadig, nulbeløb bogføres
    if (price) { assert.equal(l.status, 'kladde'); assert.match(l.error, free ? /med (moms|en anden moms)/ : /uden moms/); assert.equal(books(t.rest).length, 0); } else assert.equal(l.status, 'bogført', l.error); }
});

test('automatikken bogfører ikke den første momsfri faktura; når den er bogført i hånden, kører den selv', async () => {
  const t = setup(FREE); t.c.vatLiable = false; done(t.db, t.v); const [l] = await S.approveAndBook(t.db, admin, [t.v.id], t.api, { auto: true }); assert.equal(l.status, 'kladde'); assert.match(l.error, /i hånden/); assert.equal(books(t.rest).length, 0);
  await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'bogført', l.error);
  const v2 = t.db.visits.find((x) => x.status === 'planlagt'); v2.customerId = t.c.id; done(t.db, v2); const [m] = await S.approveAndBook(t.db, admin, [v2.id], t.api, { auto: true }); assert.equal(m.status, 'bogført', m.error);
  const u = setup(FREE); done(u.db, u.v); const [k] = await S.approveAndBook(u.db, admin, [u.v.id], u.api, { auto: true }); assert.equal(k.status, 'bogført', k.error); // momspligtige er uændrede
});

test('skiftes momszonen til momsfri kunder, skal den første faktura i den nye zone igen bogføres i hånden', async () => {
  const t = setup(FREE); t.c.vatLiable = false; const l = await draft(t); await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'bogført', l.error);
  const auto = async () => { const v = t.db.visits.find((x) => x.status === 'planlagt'); v.customerId = t.c.id; done(t.db, v); return (await S.approveAndBook(t.db, admin, [v.id], t.api, { auto: true }))[0]; };
  assert.equal((await auto()).status, 'bogført', 'samme zone'); const n = books(t.rest).length;
  t.db.settings.economic.vatZoneFree = 4; const m = await auto(); assert.equal(m.status, 'kladde'); assert.match(m.error, /i hånden/); assert.equal(books(t.rest).length, n);
  t.db.settings.economic.vatZoneFree = 2; await S.bookInvoice(t.db, admin, m.id, t.api, { auto: true }); assert.equal(m.status, 'kladde', 'kladden er stadig lavet med zone 4'); assert.equal(books(t.rest).length, n);
});

const autoRetry = (t) => S.autoInvoice(t.db, admin, t.api, { from: '2000-01-01', nowMs: Date.parse('2027-06-01T08:00:00Z') });

test('beløbet rettet i e-conomic efter et mislykket opslag: automatikken bogfører ikke, men du kan selv – og oversigten får kladdens beløb', async () => {
  for (const free of [false, true]) { const t = setup(FREE); t.c.vatLiable = !free; if (free) t.db.invoiceLinks.push({ id: 'før', customerId: t.c.id, visitIds: [], status: 'bogført', payment: 'betalt', invoiceNumber: 1, vatFree: true, vatZone: 2 }); // zonen er godkendt
    t.v.price = 100; done(t.db, t.v); const f = t.api.findDraft; const [l] = await S.approveInvoices(t.db, admin, [t.v.id], t.api); t.api.findDraft = async () => { throw new Error('e-conomic 503'); };
    await S.bookInvoice(t.db, admin, l.id, t.api, { auto: true }); assert.match(l.error, /503/); t.api.findDraft = f;
    edit(t, l, { netAmount: 200, grossAmount: D.addVat(200, free) }); await autoRetry(t); assert.equal(l.status, 'kladde'); assert.match(l.error, /Beløbet på kladden er ændret/); assert.equal(books(t.rest).length, 0);
    await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'bogført', l.error); assert.deepEqual([l.total, l.gross, books(t.rest).length], [200, D.addVat(200, free), 1]); }
  const u = setup(FREE); const k = await draft(u); await autoRetry(u); assert.equal(k.status, 'bogført', k.error); // uændret kladde: automatikken bogfører som før
});

test('momszonen rettet i e-conomic (samme beløb) eller ukendt: automatikken bogfører ikke; bogført i hånden er det den faktiske zone, der er godkendt', async () => {
  for (const zone of [5, undefined]) { const t = setup(FREE); t.c.vatLiable = false; const first = await draft(t); await S.bookInvoice(t.db, admin, first.id, t.api); assert.equal(first.vatZone, 2);
    const v = t.db.visits.find((x) => x.status === 'planlagt'); v.customerId = t.c.id; done(t.db, v); const [l] = await S.approveInvoices(t.db, admin, [v.id], t.api); const d = t.rest.st.drafts[l.draftNumber]; d.recipient = { ...d.recipient, vatZone: zone && { vatZoneNumber: zone } };
    await autoRetry(t); assert.equal(l.status, 'kladde'); assert.match(l.error, /Momszonen på kladden/); assert.equal(books(t.rest).length, 1);
    await S.bookInvoice(t.db, admin, l.id, t.api); assert.equal(l.status, 'bogført', l.error); assert.equal(l.vatZone, zone ?? null); assert.equal(books(t.rest).length, 2); }
});

/** findBooked som den gamle serverfunktion: uden netto og zone. */
const oldBooked = (t) => { const f = t.api.findBooked; t.api.findBooked = async (r) => { const b = await f.call(t.api, r); if (b) { delete b.net; delete b.vatZone; } return b; }; };
const nextFree = async (t) => { const v = t.db.visits.find((x) => x.status === 'planlagt'); v.customerId = t.c.id; done(t.db, v); return (await S.approveAndBook(t.db, admin, [v.id], t.api, { auto: true }))[0]; };

test('bogført direkte i e-conomic i en anden zone: den valgte zone er ikke godkendt, og automatikken bogfører ikke', async () => {
  for (const [zone, old, opens] of [[5, false, false], [5, true, false], [2, true, false], [2, false, true]]) { // kun en kendt, rigtig zone åbner
    const t = setup(FREE); if (old) oldBooked(t); t.c.vatLiable = false; t.v.price = 100; const l = await draft(t); const d = t.rest.st.drafts[l.draftNumber]; d.recipient = { ...d.recipient, vatZone: { vatZoneNumber: zone } };
    t.rest.book(l.draftNumber); await S.refreshDrafts(t.db, admin, t.api); assert.deepEqual([l.status, l.total, l.gross, l.vatZone], ['bogført', old ? null : 100, 100, old ? null : zone]);
    const n = await nextFree(t); assert.equal(n.status, opens ? 'bogført' : 'kladde', n.error); assert.equal(books(t.rest).length, opens ? 1 : 0); }
});

test('beløbet rettet og bogført direkte i e-conomic: oversigten får fakturaens netto, eller netto er ukendt – aldrig det gamle', async () => {
  for (const old of [false, true]) { const t = setup(FREE); if (old) oldBooked(t); t.v.price = 100; const l = await draft(t); edit(t, l, { netAmount: 200, grossAmount: 250 }); t.rest.book(l.draftNumber); await S.refreshDrafts(t.db, admin, t.api);
    assert.deepEqual([l.status, l.total, l.gross], ['bogført', old ? null : 200, 250]); assert.equal(D.invoiceGross(l), 250); }
});

test('samme regel ved de øvrige genfund: bogført inden oprettelse, lige før bogføring og midt i bogføringen', async () => {
  const change = (t, l) => { const d = t.rest.st.drafts[l.draftNumber]; Object.assign(d, { netAmount: 200, grossAmount: 200, recipient: { ...d.recipient, vatZone: { vatZoneNumber: 5 } } }); return t.rest.book(l.draftNumber); };
  for (const how of ['før', 'midt', 'opret']) { const t = setup(FREE); t.c.vatLiable = false; t.v.price = 100; const l = await draft(t);
    if (how === 'før') { change(t, l); await S.bookInvoice(t.db, admin, l.id, t.api); }
    if (how === 'midt') { const b = t.api.bookInvoice; t.api.bookInvoice = async (...a) => { change(t, l); return b.apply(t.api, a); }; await S.bookInvoice(t.db, admin, l.id, t.api); t.api.bookInvoice = b; }
    if (how === 'opret') { change(t, l); Object.assign(l, { status: 'fejl', draftNumber: null }); await S.retryInvoice(t.db, admin, l.id, t.api); }
    assert.deepEqual([l.status, l.total, l.gross, l.vatZone], ['bogført', 200, 200, 5], how + ': ' + l.error); const n = await nextFree(t); assert.equal(n.status, 'kladde', how); }
});

test('samme brutto med en anden moms, bogført i e-conomic: netto er fakturaens eget eller ukendt – også når besøget er fortrudt og registreret igen', async () => {
  for (const undone of [false, true]) for (const old of [false, true]) for (const [free, net, gross] of [[false, 125, 125], [true, 80, 100], [false, 100, 125], [true, 100, 100]]) {
    const t = setup(FREE); if (old) oldBooked(t); t.c.vatLiable = !free; t.v.price = 100; const l = await draft(t); if (undone) { t.db.visits.find((x) => x.id === t.v.id).history.push({ action: 'fortrudt' }); l.status = 'fejl'; }
    edit(t, l, { netAmount: net, grossAmount: gross }); t.rest.book(l.draftNumber); if (undone) await S.retryInvoice(t.db, admin, l.id, t.api); else await S.refreshDrafts(t.db, admin, t.api);
    assert.deepEqual([l.status, l.total, l.gross], ['bogført', old ? null : net, gross], JSON.stringify({ undone, old, free, net })); if (undone) assert.equal(l.billed[t.v.id], null, 'stadig uafklaret'); }
});
