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
