import test from 'node:test'; import assert from 'node:assert/strict';
import * as S from '../js/services.js'; import { MockEconomic } from '../js/adapters.js'; import { seedDb } from '../js/seed.js';
const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const setup = () => { const db = seedDb('2027-01-04'); const v = db.visits.find((x) => x.status === 'planlagt' && x.agreementId); const c = db.customers.find((x) => x.id === v.customerId); const a = db.addresses.find((x) => x.id === v.addressId); a.street = 'Vaskevej 2, 9870 Sindal'; v.price = 200; delete v.extras; return { db, v, c, a }; };

test('A4-faktura: kundens fakturaadresse og navn, med vaskeadressen som leveringssted', () => {
  const { db, v, c } = setup(); let p = S.paperInvoice(db, v); assert.deepEqual([p.to, p.delivery], [{ name: c.name, address: 'Vaskevej 2', zip: '9870', city: 'Sindal' }, null], 'uden fakturaadresse: vaskeadressen');
  c.billing = { address: 'Kontorvej 1', zipCity: '9800 Hjørring' }; p = S.paperInvoice(db, v); assert.deepEqual(p.to, { name: c.name, address: 'Kontorvej 1', zip: '9800', city: 'Hjørring' }); assert.equal(p.delivery, `${c.name}, Vaskevej 2, 9870 Sindal`);
  c.billing.name = 'Boligforeningen'; assert.equal(S.paperInvoice(db, v).to.name, 'Boligforeningen');
});

test('A4-faktura: betales den af en anden, bruges betalerens fakturaadresse og betalingsfrist; slettede adresser bruges ikke', () => {
  const { db, v, c } = setup(); const payer = { id: 'bet', name: 'Ejendom ApS', customerNo: '77', paymentDays: 30 }; db.customers.push(payer); c.billTo = 'bet';
  db.addresses.push({ id: 'g', customerId: 'bet', street: 'Gammelvej 9, 9800 Hjørring', archived: true }, { id: 'n', customerId: 'bet', street: 'Nyvej 3, 9900 Frederikshavn' });
  let p = S.paperInvoice(db, v); assert.deepEqual([p.to, p.payer.id, p.days, p.delivery], [{ name: 'Ejendom ApS', address: 'Nyvej 3', zip: '9900', city: 'Frederikshavn' }, 'bet', 30, `${c.name}, Vaskevej 2, 9870 Sindal`]);
  payer.billing = { address: 'Postboks 5', zipCity: '9850 Hirtshals' }; assert.equal(S.paperInvoice(db, v).to.address, 'Postboks 5');
});

test('A4-faktura og e-conomic-kladde har samme modtager, linjer og beløb', async () => {
  for (const other of [false, true]) { const { db, v, c } = setup(); let payer = c; if (other) { payer = { id: 'bet', name: 'Ejendom ApS', paymentDays: 8 }; db.customers.push(payer); c.billTo = 'bet'; }
    payer.billing = { name: 'Regnskab', address: 'Kontorvej 1', zipCity: '9800 Hjørring' }; db.agreements.find((g) => g.id === v.agreementId).invoiceText = 'Vinduespolering efter aftale'; v.extras = [{ text: 'Tagrende', price: 99.95 }, { text: '', price: 10 }];
    const p = S.paperInvoice(db, v); assert.deepEqual([p.net, p.vat, p.gross], [299.95, 74.99, 374.94]); assert.match(p.lines[0].description, /^Vinduespolering efter aftale – /);
    S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: '1', at: v.plannedDate + 'T09:00:00Z' }); const eco = new MockEconomic(db.mock.economic); let sent; const create = eco.createDraftInvoice.bind(eco); eco.createDraftInvoice = (x) => { sent = x; return create(x); };
    await S.approveInvoices(db, admin, [v.id], eco); assert.deepEqual(sent.lines, p.lines); assert.deepEqual(sent.recipient, p.to); assert.equal(db.invoiceLinks.at(-1).total, p.net); }
});
