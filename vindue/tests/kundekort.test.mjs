// Kundekortet: besked på faktura og det, kunden skylder
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/services.js';
import * as E from '../js/erase.js';
import { setup, done, admin } from './helpers/economic-server.mjs';

const drafts = (t) => Object.values(t.rest.st.drafts); const visits = (t, n) => t.db.visits.filter((v) => v.customerId === t.c.id && v.status === 'planlagt').slice(0, n).map((v) => (done(t.db, v), v.id));
const bill = (t, ids) => S.approveAndBook(t.db, admin, ids, t.api, { perCustomer: false });

test('besked på næste faktura kommer på én kladde og forsvinder; "alle fakturaer" bliver ved', async () => {
  const t = setup(); S.setInvoiceNote(t.db, admin, t.c.id, ' Ny bil,\nny pris ', false); await bill(t, visits(t, 2)); assert.deepEqual(drafts(t).map((d) => d.notes?.heading), ['Ny bil, ny pris', undefined]); assert.equal(t.c.invoiceNote, undefined);
  const u = setup(); S.setInvoiceNote(u.db, admin, u.c.id, 'Rekv. 42', true); await bill(u, visits(u, 2)); assert.deepEqual(drafts(u).map((d) => d.notes?.heading), ['Rekv. 42', 'Rekv. 42']); S.setInvoiceNote(u.db, admin, u.c.id, '', true); assert.equal(u.c.invoiceNote, undefined);
});
test('betalerens besked bruges, når et andet hus faktureres via betaleren', async () => {
  const t = setup(); const p = t.db.customers.find((c) => c.id !== t.c.id); p.customerNo = '77'; t.c.billTo = p.id; S.setInvoiceNote(t.db, admin, p.id, 'Til betaler', false); S.setInvoiceNote(t.db, admin, t.c.id, 'Ikke denne', true);
  await bill(t, visits(t, 1)); assert.equal(drafts(t)[0].notes.heading, 'Til betaler');
});
test('fejler oprettelsen, beholdes beskeden, og genforsøget sender præcis det samme', async () => {
  const t = setup(); S.setInvoiceNote(t.db, admin, t.c.id, 'Første', false); t.rest.st.reject = 1; const [l] = await bill(t, visits(t, 1)); assert.equal(l.status, 'fejl'); assert.equal(t.c.invoiceNote.text, 'Første');
  S.setInvoiceNote(t.db, admin, t.c.id, 'Anden', false); await S.retryInvoice(t.db, admin, l.id, t.api); assert.equal(drafts(t)[0].notes.heading, 'Første'); assert.equal(t.c.invoiceNote.text, 'Anden', 'den nye besked er ikke brugt endnu');
});
test('for lang besked og manglende rettighed afvises', () => {
  const t = setup(); S.setInvoiceNote(t.db, admin, t.c.id, 'x'.repeat(250), false); assert.throws(() => S.setInvoiceNote(t.db, admin, t.c.id, 'x'.repeat(251), false), /250/); assert.equal(t.c.invoiceNote.text.length, 250); assert.throws(() => S.setInvoiceNote(t.db, { id: 'm', role: 'employee' }, t.c.id, 'x', false), /Ingen adgang/);
});
test('saldo: kun bogførte, ikke betalte fakturaer for kunden selv', () => {
  const t = setup(); const l = (o) => ({ id: 'l' + Math.random(), customerId: t.c.id, visitIds: [], status: 'bogført', gross: 100, remainder: 100, dueDate: '2026-11-10', payment: 'åben', ...o });
  t.db.invoiceLinks = [l(), l({ remainder: 40.5, payment: 'delvis', dueDate: '2026-11-20' }), l({ dueDate: '2026-11-15' }), l({ payment: 'betalt', remainder: 0 }), l({ status: 'kladde' }), l({ status: 'krediteret' }), l({ archived: true }), l({ customerId: 'anden' })];
  assert.deepEqual(S.balanceOf(t.db, t.c.id, '2026-11-15'), { open: 240.5, overdue: 100, n: 3 });
});
test('slettes kunden, er beskeden væk fra både kundekort og fakturaer', async () => {
  const t = setup(); S.setInvoiceNote(t.db, admin, t.c.id, 'Hemmelig tekst', true); const ids = visits(t, 1); await bill(t, ids); t.rest.book(1); await S.refreshDrafts(t.db, admin, t.api); t.db.invoiceLinks.forEach((l) => Object.assign(l, { payment: 'betalt', remainder: 0 }));
  t.c.deleted = true; E.eraseCustomer(t.db, t.c.id); assert.ok(!JSON.stringify(t.db).includes('Hemmelig tekst'));
});
