// Gendannelse af backup må ikke slette arbejde og fakturaer, der er kommet til siden. Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { restoreBackup } from '../js/restore.js';
import * as SY from '../js/sync.js';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import { seedDb, freshDb } from '../js/seed.js';

const admin = { id: 'u1', role: 'admin', employeeId: 'e1' }; const clone = (x) => structuredClone(x);
function setup() { const db = seedDb('2026-11-02'); db.settings.realData = true; const vs = db.visits.filter((v) => v.status === 'planlagt').slice(0, 4); return { db, bk: clone(db), vs }; }
const done = (db, v, extra) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'o' + v.id, ...extra });
const get = (db, col, id) => db[col].find((x) => x.id === id);
const bill = (db, v, over = {}) => { const l = { id: 'L' + v.id, customerId: v.customerId, visitIds: [v.id], status: 'bogført', invoiceNumber: 7, ...over }; db.invoiceLinks.push(l); return l; };

test('to enheder: gendannelse på den ene sletter hverken nyere registrering eller faktura på den anden – og besøget kommer ikke i køen igen', async () => {
  const srv = new SY.MemoryBackend(); const eng = (state) => new SY.SyncEngine({ backend: srv.as('admin'), state, role: 'admin' }); const sa = { orgId: 'o' }, sb = { orgId: 'o' };
  let { db: a, vs: [v] } = setup(); await eng(sa).sync(a); const bk = clone(a); done(a, v); bill(a, v); await eng(sa).sync(a); const b = freshDb(); await eng(sb).sync(b);
  const c = a.customers[0]; bk.customers.find((x) => x.id === c.id).name = 'Navn i backup';
  const r = restoreBackup(a, bk); assert.deepEqual(r.kept, { visits: 1, invoices: 1, deleted: 0 }); a = r.db; await eng(sa).sync(a); await eng(sb).sync(b);
  for (const d of [a, b]) { assert.equal(get(d, 'visits', v.id).status, 'udfoert'); assert.equal(d.invoiceLinks[0].status, 'bogført'); assert.ok(!D.invoiceQueue(d.visits, d.invoiceLinks).some((x) => x.id === v.id)); assert.equal(get(d, 'customers', c.id).name, 'Navn i backup'); }
});
test('fakturastatus rulles ikke tilbage; en ældre lokal kopi ruller heller ikke backuppen tilbage', () => {
  const { db, vs: [v, w] } = setup(); done(db, v); done(db, w); const l = bill(db, v, { status: 'kladde' }); const bk = clone(db); Object.assign(l, { status: 'krediteret', released: true });
  assert.equal(restoreBackup(db, bk).db.invoiceLinks[0].status, 'krediteret'); assert.equal(restoreBackup(bk, db).db.invoiceLinks[0].status, 'krediteret');
  const old = clone(bk); Object.assign(get(old, 'visits', w.id), { status: 'planlagt', completion: null }); assert.equal(get(restoreBackup(old, bk).db, 'visits', w.id).status, 'udfoert', 'backuppens registrering beholdes');
});
test('begge registreret: den seneste rettelse vinder', () => {
  const { db, vs: [v] } = setup(); done(db, v); const bk = clone(db); const i = db.visits.findIndex((x) => x.id === v.id); db.visits[i] = D.correctVisit(db.visits[i], { by: 'u1', at: '2099-01-01T00:00:00Z', price: 777, reason: 'x' }, []);
  assert.equal(get(restoreBackup(db, bk).db, 'visits', v.id).price, 777); assert.equal(get(restoreBackup(bk, db).db, 'visits', v.id).price, 777);
});
test('kunde oprettet efter backuppen: følger med, når der er registreret arbejde – ellers ikke', () => {
  const { db, bk, vs: [v, w] } = setup(); const other = db.visits.find((x) => x.customerId !== v.customerId).customerId;
  for (const d of [v.customerId, other]) for (const [col, f] of [['customers', 'id'], ['addresses', 'customerId'], ['agreements', 'customerId'], ['visits', 'customerId']]) bk[col] = bk[col].filter((x) => x[f] !== d);
  done(db, v); const r = restoreBackup(db, bk).db; const x = get(r, 'visits', v.id); assert.equal(x.status, 'udfoert');
  assert.ok(get(r, 'customers', x.customerId) && get(r, 'addresses', x.addressId) && get(r, 'agreements', x.agreementId) && get(r, 'routes', x.routeId)); assert.ok(!get(r, 'customers', other)); void w;
});
test('GDPR: en kunde slettet efter backuppen kommer ikke tilbage med persondata', () => {
  const { db, bk, vs: [v] } = setup(); const c = get(bk, 'customers', v.customerId); Object.assign(c, { name: 'Hemmelig Person', email: 'hemmelig@example.com' }); bk.addresses.filter((a) => a.customerId === c.id).forEach((a) => (a.street = 'Hemmeligvej 1'));
  bk.smsMessages.push({ id: 's1', customerId: c.id, text: 'Hemmelig sms' }); S.deleteCustomer(db, admin, c.id); const r = restoreBackup(db, bk); const t = JSON.stringify(r.db);
  assert.equal(r.kept.deleted, 1); assert.ok(!/Hemmelig/i.test(t)); assert.ok(!r.db.visits.some((x) => x.customerId === c.id && x.status === 'planlagt'));
});
test('e-conomic: opsætning og kundenumre rulles ikke tilbage; efter skift af regnskab arkiveres backuppens fakturaer', () => {
  const { db, vs: [v, w] } = setup(); db.settings.economic = { agreementNumber: '1', enabled: true, autoDevice: 'gammel' }; const c = get(db, 'customers', v.customerId); Object.assign(c, { economicNumber: 55, economicSynced: true }); done(db, v); done(db, w); const bk = clone(db); bill(bk, w);
  Object.assign(db.settings.economic, { autoDevice: 'ny' }); c.economicNumber = 66; let r = restoreBackup(db, bk).db; assert.equal(r.settings.economic.autoDevice, 'ny'); assert.equal(get(r, 'customers', c.id).economicNumber, 66); assert.ok(!r.invoiceLinks[0].archived);
  db.settings.economic.agreementNumber = '2'; delete c.economicNumber; delete c.economicSynced; r = restoreBackup(db, bk).db; assert.equal(r.settings.economic.agreementNumber, '2'); assert.equal(get(r, 'customers', c.id).economicNumber, undefined); assert.equal(r.invoiceLinks[0].archived, true);
});
test('efter "Ryd kundedata" gendannes alt; testdata på enheden blandes aldrig ind; input ændres ikke; gentagelse er stabil', () => {
  const { db, bk, vs: [v, w] } = setup(); done(bk, v); const wiped = clone(bk); S.clearCustomerData(wiped, admin); const r = restoreBackup(wiped, bk).db;
  for (const k of ['customers', 'addresses', 'agreements', 'routes', 'visits']) assert.deepEqual(r[k], bk[k], k);
  const demo = seedDb('2026-11-02'); delete demo.settings.realData; done(demo, demo.visits.find((x) => x.status === 'planlagt')); assert.deepEqual(restoreBackup(demo, bk).db, bk);
  done(db, w); const s1 = JSON.stringify(db), s2 = JSON.stringify(bk); const once = restoreBackup(db, bk).db; assert.equal(JSON.stringify(db), s1); assert.equal(JSON.stringify(bk), s2);
  const twice = restoreBackup(once, bk); assert.deepEqual(new Set(twice.db.visits.map((x) => x.id + x.status)), new Set(once.visits.map((x) => x.id + x.status))); assert.equal(new Set(once.visits.map((x) => x.id)).size, once.visits.length);
});
test('ufaktureret arbejde: beløb og kundegrundlag (modtager, adresse, betaler) er som før gendannelsen; andre kunder følger backuppen', () => {
  const { db, vs: [v] } = setup(); const c = get(db, 'customers', v.customerId), other = db.customers.find((x) => x.id !== c.id); done(db, v, { price: 432 }); const early = clone(db); // også arbejde, der allerede stod i backuppen
  for (const bk of [setup().db, early]) { if (bk !== early) Object.assign(bk, clone(early), { visits: early.visits.map((x) => (x.id === v.id ? { ...clone(x), status: 'planlagt', completion: null, price: 1 } : clone(x))) });
    Object.assign(c, { name: 'Nyt navn', email: 'ny@example.com', billTo: 'betaler' }); get(db, 'addresses', v.addressId).street = 'Ny Vej 1'; if (!get(db, 'customers', 'betaler')) db.customers.push({ id: 'betaler', name: 'Betaler' }); other.name = 'Rettet siden';
    const r = restoreBackup(db, bk).db; const x = get(r, 'visits', v.id); assert.deepEqual([x.status, x.price], ['udfoert', 432]); assert.deepEqual(get(r, 'customers', c.id), c); assert.equal(get(r, 'customers', 'betaler').name, 'Betaler');
    assert.equal(get(r, 'addresses', v.addressId).street, 'Ny Vej 1'); assert.notEqual(get(r, 'customers', other.id).name, 'Rettet siden'); }
});
