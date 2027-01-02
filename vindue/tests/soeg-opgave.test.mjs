// Søgning under Kunder: også på opgaven i en aktiv aftale. Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/services.js';

function base() {
  const db = S.emptyDb(); const add = (id, name, street, x = {}) => { db.customers.push({ id, name, phone: '11 22 33 4' + id, customerNo: '90' + id, ...x }); db.addresses.push({ id: 'a' + id, customerId: id, street }); };
  const ag = (id, customerId, service, x = {}) => db.agreements.push({ id, customerId, addressId: 'a' + customerId, service, active: true, intervalWeeks: 8, ...x });
  add('1', 'Vindum Prøve', 'Testvej 1'); ag('g1', '1', 'Udvendig');
  add('2', 'Anna Prøve', 'Testvej 2'); ag('g2', '2', 'Vinduespolering'); ag('g2b', '2', 'Rens af Tagrender', { intervalWeeks: 52 });
  add('3', 'Bo Prøve', 'Tagrendevej 3'); ag('g3', '3', 'Tagrender', { active: false });
  add('4', 'Slettet', 'Testvej 4', { deleted: true }); ag('g4', '4', 'Tagrender');
  return { db, ag };
}
const show = (m) => Object.fromEntries([...m].map(([id, x]) => [id, [x.own, x.tasks.map((a) => a.id)]]));

test('opgaven findes uanset store bogstaver og mellemrum omkring; inaktive aftaler og slettede kunder er ikke med', () => {
  const { db } = base(); for (const q of ['tagrender', 'TAGRENDER', ' tagrender ']) assert.deepEqual(show(S.searchCustomers(db, q)), { 2: [false, ['g2b']] }, q);
});
test('kundens egne oplysninger adskilles fra fund på opgaven alene', () => {
  const { db } = base(); assert.deepEqual(show(S.searchCustomers(db, 'vind')), { 1: [true, []], 2: [false, ['g2']] });
  assert.deepEqual(show(S.searchCustomers(db, 'tagrende')), { 2: [false, ['g2b']], 3: [true, []] });
});
test('under tre tegn søges der ikke på opgaven; tom søgning viser alle', () => {
  const { db } = base(); assert.deepEqual(show(S.searchCustomers(db, 'vi')), { 1: [true, []] }); assert.deepEqual([...S.searchCustomers(db, '').keys()], ['1', '2', '3']);
});
test('navn, kundenr., telefon med mellemrum og adresse virker som før', () => {
  const { db } = base(); for (const q of ['anna', '902', '1122 3342', 'testvej 2']) assert.deepEqual([...S.searchCustomers(db, q).keys()], ['2'], q);
});
test('en enkeltopgave findes, til den er udført', () => {
  const { db, ag } = base(); ag('g5', '1', 'Algerens', { oneOff: true, intervalWeeks: 0 }); const v = { id: 'v', agreementId: 'g5', customerId: '1', status: 'planlagt', oneOff: true }; db.visits.push(v);
  assert.deepEqual([...S.searchCustomers(db, 'algerens').keys()], ['1']); v.status = 'udført'; assert.equal(S.searchCustomers(db, 'algerens').size, 0);
});
test('"Vælg alle" tager ikke dem med, der kun er fundet på opgaven: massehandlinger ville også ramme kundens andre aftaler', () => {
  const { db } = base(); assert.deepEqual(S.bulkIds(S.searchCustomers(db, 'tagrender')), []); assert.deepEqual(S.bulkIds(S.searchCustomers(db, 'vind')), ['1']);
  assert.deepEqual(S.bulkIds(S.searchCustomers(db, 'anna')), ['2']); assert.deepEqual(S.bulkIds(S.searchCustomers(db, '')), ['1', '2', '3']);
});
