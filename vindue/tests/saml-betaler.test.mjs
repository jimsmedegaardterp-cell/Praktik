// "Saml, til betalerens egen adresse er taget": én faktura for alle husene, når betalerens egen adresse er færdigmeldt
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import * as G from '../js/gdpr.js';
import { seedDb } from '../js/seed.js';
import { MockEconomic, EconomicApi } from '../js/adapters.js';
import { setup as server } from './helpers/economic-server.mjs';

const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
function setup(interval = 'betaler') {
  const db = seedDb('2026-11-02'); const [p, a, b, other] = db.customers; a.billTo = p.id; b.billTo = p.id; p.invoiceInterval = interval; const eco = new MockEconomic(db.mock.economic); let n = 0;
  const done = (c, day, result = 'udfoert') => { const v = db.visits.find((x) => x.customerId === c.id && x.status === 'planlagt'); S.registerVisit(db, admin, v.id, { result, note: 'x', opId: 'o' + n++, at: `${day}T10:00:00Z` }); return v.id; };
  const auto = (at, from = '2000-01-01') => S.autoInvoice(db, admin, eco, { from, nowMs: typeof at === 'number' ? at : Date.parse(at) });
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

test('dansk kalenderdag afgør det omkring midnat, både sommer og vinter', async () => {
  for (const [t, d] of [['2027-07-01T21:59:59Z', '2027-07-01'], ['2027-07-01T22:00:00Z', '2027-07-02'], ['2027-01-01T22:59:59Z', '2027-01-01'], ['2027-01-01T23:00:00Z', '2027-01-02'], ['2027-03-28T22:00:00Z', '2027-03-29'], ['2027-10-31T22:30:00Z', '2027-10-31']]) assert.equal(D.dkDate(t), d, t);
  for (const [early, late, before, after] of [['2027-06-30T22:30:00Z', '2027-07-01T20:00:00Z', '2027-07-01T21:59:00Z', '2027-07-01T22:01:00Z'], ['2027-01-04T23:30:00Z', '2027-01-05T20:00:00Z', '2027-01-05T22:59:00Z', '2027-01-05T23:01:00Z']]) {
    const t = setup(); const reg = (c, at, opId) => { const v = t.db.visits.find((x) => x.customerId === c.id && x.status === 'planlagt'); S.registerVisit(t.db, admin, v.id, { result: 'udfoert', opId, at }); return v.id; };
    const p = reg(t.p, early, 'p'); const a = reg(t.a, late, 'a'); reg(t.b, new Date(Date.parse(after) + 60e3).toISOString(), 'b'); // b: lige efter dansk midnat = næste dag, så den venter
    assert.equal((await t.auto(before)).length, 0, 'samme danske dag er ikke slut'); assert.deepEqual(ids(await t.auto(Date.parse(after) + 20 * 60e3)), [[a, p].sort()]); }
});

test('to enheder med forskellig kø samtidig: hvert besøg på præcis én faktura, også når den ene mangler et hus', async () => {
  for (const order of ['samtidig', 'den med færrest først', 'den med flest først']) { const t = server(); const { db } = t; const [p, a, b] = db.customers; a.billTo = b.billTo = p.id; p.invoiceInterval = 'betaler'; p.customerNo = '1234';
    const reg = (d, c) => { const v = d.visits.find((x) => x.customerId === c.id && x.status === 'planlagt'); S.registerVisit(d, admin, v.id, { result: 'udfoert', opId: 'z' + v.id, at: '2026-11-03T10:00:00Z' }); return v.id; };
    const all = [reg(db, p), reg(db, a)]; const few = JSON.parse(JSON.stringify(db)); all.push(reg(db, b));
    const run = (d, at) => S.autoInvoice(d, admin, new EconomicApi(t.call, d.settings.economic), { from: '2000-01-01', nowMs: Date.parse(at) }); const at = '2026-11-04T08:00:00Z';
    if (order === 'samtidig') await Promise.all([run(db, at), run(few, at)]); else for (const d of order === 'den med færrest først' ? [few, db] : [db, few]) await run(d, at);
    // synk: enhederne får hinandens fakturaer; det manglende hus når frem til den anden
    const links = new Map(); for (const l of [...few.invoiceLinks, ...db.invoiceLinks]) if (!links.has(l.id) || l.status === 'kladde') links.set(l.id, l); db.invoiceLinks = [...links.values()];
    await run(db, '2026-11-04T09:00:00Z'); await run(db, '2026-11-04T10:00:00Z');
    const live = db.invoiceLinks.filter((l) => l.status === 'kladde'); assert.deepEqual(live.flatMap((l) => l.visitIds).sort(), [...all].sort(), order); assert.equal(Object.keys(t.rest.st.drafts).length, live.length, 'ingen ukendte kladder i e-conomic'); assert.ok(live.length <= 2);
    assert.equal(S.billableQueue(db).length, 0); }
});

test('valget er låst, til serverfunktionen selv oplyser, at den afviser ældre apps', async () => {
  const t = server(); const r = await t.api.ping(); assert.equal(r.minApp, 165); await assert.rejects(t.call('ping', { app: r.minApp - 1 }), /for gammel/);
  const db = { settings: {} }; assert.equal(S.jointAllowed(db, true), false); db.settings.economic = { minApp: null }; assert.equal(S.jointAllowed(db, true), false); db.settings.economic.minApp = r.minApp; assert.equal(S.jointAllowed(db, true), true); assert.equal(S.jointAllowed({ settings: {} }, false), true, 'øve-udgaven');
});
