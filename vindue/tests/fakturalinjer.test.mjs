// Teksten på fakturaens linjer: kun opgaven, medmindre noget ikke kan ses andre steder på fakturaen
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/services.js';
import { setup as server, admin } from './helpers/economic-server.mjs';

function setup() {
  const t = server(); const { db, c } = t; for (const x of db.addresses) if (x.customerId === c.id) x.archived = true; let n = 0;
  t.adr = (cust, street) => { const a = { id: 'adr' + n++, customerId: cust.id, street }; db.addresses.push(a); return a; };
  t.home = t.adr(c, 'Prøvevej 4, 9870 Sindal');
  t.do = (cust, a, at = '2026-11-03T10:00:00Z', extras) => { const id = 'v' + n++; db.visits.push({ id, customerId: cust.id, addressId: a.id, service: 'Vinduesvask', price: 80, status: 'planlagt', plannedDate: at.slice(0, 10), history: [] }); S.registerVisit(db, admin, id, { result: 'udfoert', opId: id, at, extras }); return id; };
  t.bill = async (ids) => { await S.approveAndBook(db, admin, ids, t.api, { perCustomer: true }); const [d] = Object.values(t.rest.st.drafts); return { lines: d.lines.map((l) => l.description), date: d.date }; };
  t.kid = () => { const k = db.customers.find((x) => x.id !== c.id); k.name = 'Hus To'; k.billTo = c.id; return [k, t.adr(k, 'Andenvej 7, 9850 Hirtshals')]; };
  return t;
}

test('almindelig faktura: kun opgavens tekst – også på ekstraopgaver', async () => {
  const t = setup(); assert.deepEqual(await t.bill([t.do(t.c, t.home, undefined, [{ text: 'Kælder', price: 20 }])]), { lines: ['Vinduesvask', 'Ekstra: Kælder'], date: '2026-11-03' });
});
test('faktureret gennem en anden konto: huset står med navn og adresse, betalerens eget gør ikke', async () => {
  const t = setup(); const [k, a] = t.kid(); assert.deepEqual((await t.bill([t.do(t.c, t.home), t.do(k, a, undefined, [{ text: 'Kælder', price: 20 }])])).lines, ['Vinduesvask', 'Vinduesvask – Hus To, Andenvej 7, 9850 Hirtshals', 'Ekstra: Kælder – Hus To, Andenvej 7, 9850 Hirtshals']);
});
test('arbejdet er et andet sted end fakturaens adresse (sommerhus, særskilt fakturaadresse): adressen står på', async () => {
  const t = setup(); assert.deepEqual((await t.bill([t.do(t.c, t.home), t.do(t.c, t.adr(t.c, 'Strandvej 1, 9850 Hirtshals'))])).lines, ['Vinduesvask', 'Vinduesvask – Strandvej 1, 9850 Hirtshals']);
  const u = setup(); u.c.billing = { address: 'Kontorvej 2', zipCity: '9800 Hjørring' }; assert.deepEqual((await u.bill([u.do(u.c, u.home)])).lines, ['Vinduesvask – Prøvevej 4, 9870 Sindal']);
  const w = setup(); w.c.billing = { address: 'prøvevej  4', zipCity: '9870 Sindal' }; assert.deepEqual((await w.bill([w.do(w.c, w.home)])).lines, ['Vinduesvask'], 'samme adresse skrevet lidt anderledes');
});
test('samlefaktura med flere dage: kun de dage, der ikke er fakturadatoen, skrives på linjen', async () => {
  const t = setup(); assert.deepEqual(await t.bill([t.do(t.c, t.home, '2026-11-03T10:00:00Z'), t.do(t.c, t.home, '2026-11-24T10:00:00Z')]), { lines: ['Vinduesvask (03.11.2026)', 'Vinduesvask'], date: '2026-11-24' });
});
test('fakturadato og linjedato er den danske dag, også lige efter midnat', async () => {
  for (const [at, date, text] of [['2027-01-01T23:30:00Z', '2027-01-02', '02.01.2027'], ['2026-06-30T22:30:00Z', '2026-07-01', '01.07.2026'], ['2026-06-30T21:30:00Z', '2026-06-30', '30.06.2026']]) {
    const t = setup(); assert.deepEqual(await t.bill([t.do(t.c, t.home, at)]), { lines: ['Vinduesvask'], date }); const u = setup(); assert.equal((await u.bill([u.do(u.c, u.home, at), u.do(u.c, u.home, '2027-02-01T10:00:00Z')])).lines[0], `Vinduesvask (${text})`); }
});
