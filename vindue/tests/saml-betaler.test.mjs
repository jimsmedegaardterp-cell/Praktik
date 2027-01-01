// "Saml, til betalerens egen adresse er taget": én faktura for alle husene, når betalerens egen adresse er færdigmeldt
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import * as G from '../js/gdpr.js';
import { seedDb } from '../js/seed.js';
import { MockEconomic } from '../js/adapters.js';

const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
function setup(interval = 'betaler') {
  const db = seedDb('2026-11-02'); const [p, a, b, other] = db.customers; a.billTo = p.id; b.billTo = p.id; p.invoiceInterval = interval; const eco = new MockEconomic(db.mock.economic); let n = 0;
  const done = (c, day, result = 'udfoert') => { const v = db.visits.find((x) => x.customerId === c.id && x.status === 'planlagt'); S.registerVisit(db, admin, v.id, { result, note: 'x', opId: 'o' + n++, at: `${day}T10:00:00Z` }); return v.id; };
  const auto = (at, from = '2000-01-01') => S.autoInvoice(db, admin, eco, { from, nowMs: Date.parse(at) });
  return { db, p, a, b, other, eco, done, auto };
}
const ids = (links) => links.map((l) => [...l.visitIds].sort());

test('husene venter uger og kommer på én faktura til betaleren, dagen efter at betalerens egen adresse er taget', async () => {
  const t = setup(); const a = t.done(t.a, '2026-11-03'); const b = t.done(t.b, '2026-11-17');
  assert.equal((await t.auto('2026-12-10T08:00:00Z')).length, 0, 'venter, også hen over månedsskiftet'); const late = () => S.autoBacklog(t.db, { nowMs: Date.parse('2026-12-10T08:00:00Z') }); t.db.settings.economic = { autoFrom: '2000-01-01' };
  assert.equal(late(), 0, 'ventende er ikke et efterslæb'); t.p.invoiceInterval = 'besoeg'; assert.equal(late(), 2, 'kontrol'); t.p.invoiceInterval = 'betaler';
  const p = t.done(t.p, '2026-12-11'); assert.equal((await t.auto('2026-12-11T20:00:00Z')).length, 0, 'dagen er ikke slut');
  const r = await t.auto('2026-12-12T06:00:00Z'); assert.deepEqual(ids(r), [[a, b, p].sort()]); assert.equal(r[0].customerId, t.p.id);
  assert.equal(r[0].total, [a, b, p].reduce((s, id) => s + D.visitTotal(t.db.visits.find((v) => v.id === id)), 0)); assert.equal((await t.auto('2026-12-20T06:00:00Z')).length, 0, 'intet igen');
});

test('et hus samme dag kommer med uanset rækkefølgen; et hus dagen efter venter til næste gang', async () => {
  const t = setup(); const p = t.done(t.p, '2026-11-03'); const a = t.done(t.a, '2026-11-03'); const b = t.done(t.b, '2026-11-04');
  assert.deepEqual(ids(await t.auto('2026-11-05T06:00:00Z')), [[a, p].sort()]); assert.equal((await t.auto('2026-11-30T06:00:00Z')).length, 0);
  const p2 = t.done(t.p, '2026-12-29'); assert.deepEqual(ids(await t.auto('2026-12-30T06:00:00Z')), [[b, p2].sort()]);
});

test('et hus, der først synkroniseres, efter at den samlede faktura er lavet, faktureres straks i stedet for at vente til næste omgang', async () => {
  const t = setup(); t.done(t.p, '2026-11-04'); await t.auto('2026-11-05T06:00:00Z'); const a = t.done(t.a, '2026-11-03'); assert.deepEqual(ids(await t.auto('2026-11-05T09:00:00Z')), [[a]]);
});

test('betalerens forgæves eller aflyste besøg udløser intet, og andre kunder påvirkes ikke', async () => {
  for (const result of ['forgaeves', 'aflyst']) { const t = setup(); t.done(t.a, '2026-11-03'); const v = t.done(t.p, '2026-11-04', result); const o = t.done(t.other, '2026-11-04');
    const billable = D.isBillable(t.db.visits.find((x) => x.id === v)); assert.equal(billable, false); assert.deepEqual(ids(await t.auto('2026-11-06T06:00:00Z')), [[o]]); }
});

test('uden valget faktureres husene hver for sig gennem betaleren, som hidtil', async () => {
  const t = setup('besoeg'); const a = t.done(t.a, '2026-11-03'); const b = t.done(t.b, '2026-11-03'); const r = await t.auto('2026-11-03T11:00:00Z'); assert.deepEqual(ids(r).sort(), [[a], [b]].sort()); assert.ok(r.every((l) => l.customerId === t.p.id));
});

test('vælger Jim selv de ventende, bliver det også én faktura, selv om samlefaktura er slået fra', async () => {
  const t = setup(); const a = t.done(t.a, '2026-11-03'); const b = t.done(t.b, '2026-11-10'); const o = [t.done(t.other, '2026-11-03'), t.done(t.other, '2026-11-10')];
  const r = await S.approveInvoices(t.db, admin, [a, b, ...o], t.eco, { perCustomer: false }); assert.equal(r.length, 3); assert.deepEqual(ids(r.filter((l) => l.customerId === t.p.id)), [[a, b].sort()]);
});

test('et nyt udtræk fra SkvizBiz overskriver ikke valget eller fristen', () => {
  const db = seedDb('2026-11-02'); const c = db.customers[0]; c.customerNo = '00000018'; const files = [{ name: 'p', json: { id: 500, number: 18, name: c.name, deleted: 'no', payment_2: 35 } }];
  const ups = () => G.gdprUpdates(G.buildGdprPlan(files, db, { today: '2026-11-02' }), db)[0]?.set || {};
  Object.assign(c, { paymentDays: 8, paymentTerms: 'Netto 8 dage' }); assert.equal(ups().paymentDays, 35, 'kontrol'); c.invoiceInterval = 'betaler'; for (const k of ['invoiceInterval', 'paymentDays', 'paymentTerms']) assert.ok(!(k in ups()), k);
});
