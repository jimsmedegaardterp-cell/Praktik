// Issue #111/#118, fase 1b: kundekobling, ingen overskrivning, kun kladder, krediteret, kontant i hånden og e-conomics egne beløb.
// Serverfunktionen testes med den RIGTIGE kildetekst (index.ts) mod en falsk e-conomic-REST. Kun syntetiske data, ingen netværk.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EconomicApi, MockEconomic } from '../js/adapters.js';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import { seedDb } from '../js/seed.js';
import { admin, cfg, fakeRest, serve, setup, done, later } from './helpers/economic-server.mjs';

const other = (over = {}) => ({ customerNumber: 1234, name: 'En Helt Anden', email: 'anden@example.com', customerGroup: { customerGroupNumber: 7 }, vatZone: { vatZoneNumber: 3 }, layout: { layoutNumber: 99 }, paymentTerms: { paymentTermsNumber: 5 }, ...over });

/* ---------------- Fare 10: kobling ---------------- */
test('fare 10 (mock): kundenummeret findes med et andet navn → "kobling", ingen ny kunde og ingen kladde', async () => {
  const db = seedDb('2026-11-02'); const eco = new MockEconomic(db.mock.economic); const v = db.visits.find((x) => x.status === 'planlagt'); const c = db.customers.find((x) => x.id === v.customerId);
  c.customerNo = '1234'; db.mock.economic.customers[1234] = { number: 1234, name: 'En Helt Anden' }; done(db, v);
  const [l] = await S.approveInvoices(db, admin, [v.id], eco);
  assert.equal(l.status, 'kobling'); assert.equal(Object.keys(db.mock.economic.customers).length, 1); assert.equal(Object.keys(db.mock.economic.drafts).length, 0); assert.ok(!c.economicNumber);
});

test('fare 10 (rigtig serverkode): navnekonflikt → intet skrives; automatikken gentager det ikke; efter Jims valg faktureres præcis én gang', async () => {
  const { db, rest, api, v, c } = setup(); rest.st.customers[1234] = other(); done(db, v);
  const opt = (min) => ({ from: '2000-01-01', nowMs: later(db, v, min) });
  const [l] = await S.autoInvoice(db, admin, api, opt(6)); assert.equal(l.status, 'kobling'); assert.match(l.error, /1234/);
  assert.equal(rest.writes().length, 0, 'der blev skrevet i e-conomic'); const n = rest.st.log.length;
  await S.autoInvoice(db, admin, api, opt(60)); assert.equal(rest.st.log.length, n, 'nye kald uden at Jim har valgt');
  assert.equal(D.invoiceQueue(db.visits, db.invoiceLinks).length, 0, 'besøget er stadig reserveret');
  rest.st.customers[555] = other({ customerNumber: 555, name: 'Rigtig Kunde', email: c.email });
  await assert.rejects(S.linkCustomer(db, admin, c.id, { number: 777 }, api), /findes ikke/); assert.equal(l.status, 'kobling');
  assert.deepEqual(await S.linkCustomer(db, admin, c.id, { number: 555 }, api), [l]);
  await S.autoInvoice(db, admin, api, opt(61)); assert.equal(l.status, 'kladde');
  assert.equal(Object.values(rest.st.drafts).length, 1); assert.equal(rest.st.drafts[1].customer.customerNumber, 555); assert.equal(rest.to('POST', '/customers').length, 0);
});

test('fare 10: samme navn under et andet nummer → kobling; "opret ny" laver én kunde, også når svaret tabes', async () => {
  const { db, rest, api, v, c } = setup(); rest.st.customers[88] = other({ customerNumber: 88, name: c.name.toUpperCase() }); done(db, v);
  const [l] = await S.approveInvoices(db, admin, [v.id], api); assert.equal(l.status, 'kobling'); assert.equal(rest.writes().length, 0);
  assert.deepEqual((await S.customerMatches(db, c, api)).sameName.map((x) => x.customerNumber), [88]);
  rest.st.lose['POST/customers'] = 1; await assert.rejects(S.linkCustomer(db, admin, c.id, { create: true }, api), /timeout/); assert.equal(l.status, 'kobling');
  rest.st.idem.clear(); // over en time senere: idempotensen er udløbet, men nummeret findes nu med samme navn
  const m = await S.customerMatches(db, c, api); assert.equal(m.byNumber.customerNumber, 1234);
  await S.linkCustomer(db, admin, c.id, { number: 1234 }, api); await S.retryInvoice(db, admin, l.id, api);
  assert.equal(l.status, 'kladde'); assert.equal(Object.keys(rest.st.customers).length, 2);
});

test('fare 10: to kunder i appen med samme navn, hvor den ene allerede er koblet → den anden oprettes uden spørgsmål', async () => {
  const { db, rest, api, v, c } = setup(); const twin = db.customers.find((x) => x !== c); Object.assign(twin, { name: c.name, economicNumber: 88, economicSynced: true, economicAgreement: '1' });
  rest.st.customers[88] = other({ customerNumber: 88, name: c.name }); done(db, v);
  const [l] = await S.approveInvoices(db, admin, [v.id], api); assert.equal(l.status, 'kladde'); assert.equal(c.economicNumber, 1234);
  await assert.rejects(S.linkCustomer(db, admin, c.id, { number: 88 }, api), /allerede koblet/);
});

test('kundenavn med filtertegn slås korrekt op', async () => {
  const { db, rest, api, c } = setup(); c.name = 'Ø (Nord), A*B & Søn [$]'; c.customerNo = ''; rest.st.customers[5] = other({ customerNumber: 5, name: c.name });
  assert.deepEqual((await S.customerMatches(db, c, api)).sameName.map((x) => x.customerNumber), [5]);
});

test('kompatibilitet: ny app mod gammel serverfunktion → ukendt kunde standses uden upsertCustomer; ingen kladde uden lås', async () => {
  const { db, rest, call, v, c } = setup(); done(db, v); const ops = [];
  const old = new EconomicApi((op, p) => { ops.push(op); if (['findCustomer', 'createCustomer', 'updateCustomer', 'createInvoiceDraft', 'releaseReference'].includes(op)) throw new Error('Ukendt handling'); return call(op, p); }, db.settings.economic);
  const [l] = await S.approveInvoices(db, admin, [v.id], old); assert.equal(l.status, 'fejl'); assert.match(l.error, /nye serverfunktion/); assert.ok(!ops.includes('upsertCustomer')); assert.equal(rest.writes().length, 0);
  rest.st.customers[1234] = other({ name: c.name }); Object.assign(c, { economicNumber: 1234, economicSynced: true, economicAgreement: '1' });
  await S.retryInvoice(db, admin, l.id, old); assert.equal(l.status, 'fejl'); assert.match(l.error, /låsen mod dobbeltfakturering mangler/); assert.ok(!ops.includes('createDraft')); assert.equal(rest.writes().length, 0);
});

test('kompatibilitet: gammel app (upsertCustomer, payment) mod ny serverfunktion → ingen PUT, ingen dublet, ingen kassepostering', async () => {
  const rest = fakeRest(); const call = serve(rest); rest.st.customers[1234] = other(); const customer = { id: 'k1', customerNo: '1234', name: 'Ny Kunde' };
  await assert.rejects(call('upsertCustomer', { customer, settings: cfg }), /Kobling kræves/);
  assert.deepEqual(await call('upsertCustomer', { customer, settings: cfg, number: 1234 }), { customerNumber: 1234 });
  assert.equal((await call('upsertCustomer', { customer: { ...customer, name: 'en helt  anden' }, settings: cfg })).linked, true);
  await assert.rejects(call('payment', { journal: 1, account: 5800, customerNumber: 1234, invoiceNumber: 1, amount: 5 }), /i hånden/);
  assert.equal(rest.writes().length, 0);
  assert.deepEqual(await call('upsertCustomer', { customer: { ...customer, customerNo: '4321' }, settings: cfg }), { customerNumber: 4321 });
});

/* ---------------- Fare 11: ingen overskrivning ---------------- */
const push = async (db, c, api) => S.pushCustomer(db, admin, c.id, api, await S.customerDiff(db, c, api));
test('fare 11: samme nummer og navn → kobles uden PUT; ændringer sendes kun efter valg og rører ikke gruppe, moms, layout og betalingsbetingelse', async () => {
  const { db, rest, api, v, c } = setup(); rest.st.customers[1234] = other({ name: c.name, email: 'gammel@example.com' }); const before = structuredClone(rest.st.customers[1234]); done(db, v);
  const [l] = await S.approveInvoices(db, admin, [v.id], api); assert.equal(l.status, 'kladde'); assert.deepEqual(rest.st.customers[1234], before);
  assert.equal(c.economicDirty, true, 'anden e-mail i e-conomic skal vises'); assert.ok((await S.customerDiff(db, c, api)).some((d) => d.label === 'E-mail' && d.from === 'gammel@example.com'));
  assert.equal(rest.to('PUT', '/customers').length, 0);
  await push(db, c, api); const x = rest.st.customers[1234]; assert.equal(x.email, 'a@example.com'); assert.ok(!c.economicDirty);
  for (const k of ['customerGroup', 'vatZone', 'layout', 'paymentTerms']) assert.deepEqual(x[k], before[k], k);
});

const linked = (c, ean) => Object.assign(c, { economicNumber: 1234, economicSynced: true, economicAgreement: '1', ean });
test('fare 11: EAN vises før afsendelse – ændret, ny, ens og tomt i appen', async () => {
  const { db, rest, api, c } = setup(); const ean = async () => (await S.customerDiff(db, c, api)).filter((d) => d.label === 'EAN');
  linked(c, '5790000000002'); rest.st.customers[1234] = other({ name: c.name, ean: '5790000000001' });
  assert.deepEqual(await ean(), [{ label: 'EAN', from: '5790000000001', to: '5790000000002' }]);
  delete rest.st.customers[1234].ean; assert.deepEqual(await ean(), [{ label: 'EAN', from: '', to: '5790000000002' }], 'e-conomic har intet EAN');
  await push(db, c, api); assert.equal(rest.st.customers[1234].ean, '5790000000002'); assert.deepEqual(await ean(), []);
  c.ean = ''; c.email = 'b@example.com'; assert.deepEqual(await ean(), [], 'tomt felt i appen sletter intet');
  await push(db, c, api); assert.equal(rest.st.customers[1234].ean, '5790000000002');
});

test('fare 11: alt, der ændres i e-conomic, er vist i forskellen først', async () => {
  const { db, rest, api, c } = setup(); linked(c, '5790000000002');
  Object.assign(c, { phone: '+4511111111', landline: '98000000', cvr: '12345678', billing: { address: 'Testvej 1', zipCity: '9800 Hjørring' } });
  const before = other({ name: 'Gammelt Navn', address: 'Gammel 1', zip: '1000', city: 'Gammelby', mobilePhone: '1', telephoneAndFaxNumber: '2', corporateIdentificationNumber: '3', ean: '5790000000001' }); rest.st.customers[1234] = before;
  const diff = await S.customerDiff(db, c, api); await S.pushCustomer(db, admin, c.id, api, diff); const after = rest.st.customers[1234];
  const changed = Object.keys(after).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k])); assert.equal(changed.length, 9);
  assert.deepEqual(diff.map((d) => [d.from, d.to]).sort(), changed.map((k) => [before[k], after[k]]).sort());
});

test('fare 11: ældre serverfunktion oplyser ikke EAN → vises som ukendt, ikke som tomt', async () => {
  const { db, rest, call, c } = setup(); linked(c, '5790000000002'); rest.st.customers[1234] = other({ name: c.name, ean: '5790000000002' });
  const old = new EconomicApi(async (op, p) => { const r = await call(op, p); if (op === 'findCustomer') delete r.byNumber?.ean; return r; }, db.settings.economic);
  const d = (await S.customerDiff(db, c, old)).find((x) => x.label === 'EAN'); assert.match(d.from, /ukendt/); assert.equal(d.to, '5790000000002');
});

const puts = (rest) => rest.to('PUT', '/customers').map(([, , b]) => b);
test('#160: EAN med mellemrum vises og sendes ens, også når kun e-mailen er ændret', async () => {
  for (const raw of [' 5790000000001', '5790 0000 00001', '5790000000001 ']) {
    const { db, rest, api, c } = setup(); linked(c, raw); rest.st.customers[1234] = other({ name: c.name, ean: '5790000000001' });
    const d = await S.customerDiff(db, c, api); assert.ok(!d.some((x) => x.label === 'EAN'), raw); await S.pushCustomer(db, admin, c.id, api, d);
    assert.equal(puts(rest)[0].ean, '5790000000001', raw); assert.equal(puts(rest)[0].email, 'a@example.com');
    rest.st.customers[1234].ean = '5790000000009'; const d2 = await S.customerDiff(db, c, api); assert.deepEqual([...d2], [{ label: 'EAN', from: '5790000000009', to: '5790000000001' }]);
  }
});

test('#160: et ugyldigt EAN afkortes ikke – det sendes aldrig, og det står i forskellen', async () => {
  for (const raw of ['57900000000012', '579000000000', '579000000000X']) {
    const { db, rest, api, v, c } = setup(); linked(c, raw); rest.st.customers[1234] = other({ name: c.name, ean: '5790000000009' });
    const d = await S.customerDiff(db, c, api); const row = d.find((x) => x.label === 'EAN'); assert.ok(row.skip); assert.match(row.to, /Sendes ikke/); assert.ok(row.to.includes(raw));
    await S.pushCustomer(db, admin, c.id, api, d); assert.equal(rest.st.customers[1234].ean, '5790000000009', raw); assert.equal(rest.st.customers[1234].email, 'a@example.com');
    // ny kunde: oprettes uden EAN, og kundekortet beder om et kig
    for (const k of ['economicNumber', 'economicSynced', 'economicAgreement']) delete c[k]; c.customerNo = '4321'; rest.st.customers = {}; done(db, v);
    const [l] = await S.approveInvoices(db, admin, [v.id], api); assert.equal(l.status, 'kladde'); assert.ok(!('ean' in rest.st.customers[4321])); assert.ok(S.badEan(c), 'advarslen står på kundekortet');
  }
});

test('#160: kun det viste sendes – ændring i appen, koblingen eller e-conomic efter visningen stopper afsendelsen', async () => {
  const change = {
    'EAN i appen': ({ c }) => { c.ean = '5790000000003'; }, 'e-mail i appen': ({ c }) => { c.email = 'ny@example.com'; },
    'synk udskifter kunden': ({ db, c }) => { db.customers[db.customers.indexOf(c)] = { ...structuredClone(c), phone: '+4522222222' }; },
    'koblet til en anden': ({ rest, c }) => { rest.st.customers[77] = { ...structuredClone(rest.st.customers[1234]), customerNumber: 77 }; c.economicNumber = 77; },
    'rettet i e-conomic': ({ rest }) => { rest.st.customers[1234].ean = '5790000000007'; },
  };
  for (const [name, f] of Object.entries(change)) {
    const t = setup(); const { db, rest, api, c } = t; linked(c, '5790000000002'); c.economicDirty = true; rest.st.customers[1234] = other({ name: c.name, ean: '5790000000001' });
    const d = await S.customerDiff(db, c, api); f(t); await assert.rejects(S.pushCustomer(db, admin, c.id, api, d), /Intet er sendt/, name);
    assert.equal(puts(rest).length, 0, name); assert.ok(db.customers.find((x) => x.id === c.id).economicDirty, name);
    await push(db, c, api); assert.equal(puts(rest).length, 1, name + ': kan sendes efter ny visning');
  }
  const { db, rest, api, c } = setup(); linked(c, '5790000000002'); rest.st.customers[1234] = other({ name: c.name }); await assert.rejects(S.pushCustomer(db, admin, c.id, api), /skal vises/); assert.equal(puts(rest).length, 0);
});

test('#160: ændres kunden, mens der sendes, går det viste afsted, og kunden venter stadig på at blive sendt', async () => {
  for (const at of ['findCustomer', 'patchCustomer']) {
    const { db, rest, call, c } = setup(); linked(c, '5790000000002'); c.economicDirty = true; rest.st.customers[1234] = other({ name: c.name }); let on = false;
    const api = new EconomicApi(async (op, p) => { const r = await call(op, p); if (on && op === at) c.ean = '5790000000003'; return r; }, db.settings.economic);
    const d = await S.customerDiff(db, c, api); on = true; const r = S.pushCustomer(db, admin, c.id, api, d);
    if (at === 'findCustomer') { await assert.rejects(r, /Intet er sendt/); assert.equal(puts(rest).length, 0); } else { await r; assert.equal(puts(rest)[0].ean, '5790000000002'); }
    assert.equal(c.economicDirty, true, at);
  }
});

/** Kør `f` lige før eller efter handlingen `at` i pushCustomer. */
const during = (t, at, f, when = 'før') => { let on = false; const api = new EconomicApi(async (op, p) => { if (on && op === at && when === 'før') f(); const r = await t.call(op, p); if (on && op === at && when === 'efter') f(); return r; }, t.db.settings.economic); return { api, start: () => { on = true; } }; };
test('#160: rettes e-conomic mellem opslaget og serverens egen læsning, beholdes felter, der ikke er vist, og et vist felt stopper afsendelsen', async () => {
  for (const [field, value, sent] of [['mobilePhone', '222', true], ['name', 'Nyt Navn', true], ['email', 'tredje@example.com', false]]) {
    const t = setup(); const { db, rest, c } = t; linked(c, ''); Object.assign(c, { phone: '111', economicDirty: true }); rest.st.customers[1234] = other({ name: c.name, mobilePhone: '111', email: 'gammel@example.com' });
    const { api, start } = during(t, 'patchCustomer', () => { rest.st.customers[1234] = { ...rest.st.customers[1234], [field]: value }; });
    const d = await S.customerDiff(db, c, api); assert.ok(!d.some((x) => ['Mobil', 'Navn'].includes(x.label))); start(); const r = S.pushCustomer(db, admin, c.id, api, d);
    if (sent) { await r; assert.equal(rest.st.customers[1234].email, 'a@example.com'); } else { await assert.rejects(r, /Intet er sendt/); assert.equal(puts(rest).length, 0); assert.equal(c.economicDirty, true); }
    assert.equal(rest.st.customers[1234][field], value, field);
  }
});

test('#160: samme kundenummer, men koblingen skifter regnskab eller ophæves → intet sendes under opslaget, og en ny kobling kvitteres aldrig', async () => {
  for (const f of [(c) => { c.economicAgreement = '2'; }, (c) => { c.economicSynced = false; }]) {
    for (const at of ['findCustomer', 'patchCustomer']) {
      const t = setup(); const { db, rest, c } = t; linked(c, '5790000000002'); c.economicDirty = true; rest.st.customers[1234] = other({ name: c.name });
      const { api, start } = during(t, at, () => f(c), 'efter'); const d = await S.customerDiff(db, c, api); start(); const r = S.pushCustomer(db, admin, c.id, api, d);
      if (at === 'findCustomer') { await assert.rejects(r, /Intet er sendt/); assert.equal(puts(rest).length, 0); } else { await r; assert.equal(puts(rest).length, 1); }
      assert.equal(c.economicDirty, true, at);
    }
  }
});

test('#160: serveren afviser ændringer uden de viste gamle værdier, ukendte felter og tomme felter; en ældre serverfunktion får intet sendt', async () => {
  const { db, rest, call, c } = setup(); linked(c, '5790000000002'); c.economicDirty = true; rest.st.customers[1234] = other({ name: c.name });
  for (const p of [{ changes: { email: 'x@example.com' } }, { changes: { email: 'x@example.com' }, expect: { zip: '' } }, { changes: {}, expect: {} }, { changes: { vatZone: 2 }, expect: { vatZone: '' } }, { changes: { email: '' }, expect: { email: 'anden@example.com' } }, { changes: { ean: '579' }, expect: { ean: '' } }]) await assert.rejects(call('patchCustomer', { number: 1234, ...p }), /Intet er sendt|Ugyldige ændringer/, JSON.stringify(p));
  const ops = []; const old = new EconomicApi((op, p) => { ops.push(op); if (op === 'patchCustomer') throw new Error('Ukendt handling'); return call(op, p); }, db.settings.economic);
  await assert.rejects(push(db, c, old), /Læg den nye serverfunktion/); assert.ok(!ops.includes('updateCustomer')); assert.equal(rest.writes().length, 0); assert.equal(c.economicDirty, true);
});

test('#160: en gammel åben fane mod den nye server → kunderettelsen afvises uden PUT, og fakturering virker stadig', async () => {
  const { db, rest, call, api, v, c } = setup(); linked(c, ''); rest.st.customers[1234] = other({ name: c.name, mobilePhone: '222' }); const before = structuredClone(rest.st.customers[1234]);
  await assert.rejects(call('updateCustomer', { number: 1234, customer: { id: c.id, name: c.name, mobilePhone: '111', email: 'a@example.com' } }), /Intet er sendt. Genindlæs appen/);
  assert.equal(rest.writes().length, 0); done(db, v); const [l] = await S.approveInvoices(db, admin, [v.id], api); assert.equal(l.status, 'kladde');
  assert.equal(rest.to('POST', '/invoices/drafts').length, 1); assert.equal(puts(rest).length, 0); assert.deepEqual(rest.st.customers[1234], before);
});

test('#160: et ugyldigt EAN bliver ved med at advare, efter at resten er sendt', async () => {
  const { db, rest, api, c } = setup(); linked(c, '579'); c.economicDirty = true; rest.st.customers[1234] = other({ name: c.name }); await push(db, c, api);
  assert.equal(c.economicDirty, undefined); assert.ok(S.badEan(c)); const d = await S.customerDiff(db, c, api); assert.deepEqual(d.map((x) => [x.label, x.skip]), [['EAN', true]]);
  await assert.rejects(S.pushCustomer(db, admin, c.id, api, d), /intet at sende/); assert.equal(puts(rest).length, 1); c.ean = '5790000000002'; assert.ok(!S.badEan(c));
});

test('kunde ændret i en ældre app-version (economicSynced = false) → kobles igen via det gamle nummer, uden PUT', async () => {
  const { db, rest, api, v, c } = setup(); Object.assign(c, { customerNo: '', economicNumber: 42, economicSynced: false }); rest.st.customers[42] = other({ customerNumber: 42, name: c.name }); done(db, v);
  const [l] = await S.approveInvoices(db, admin, [v.id], api); assert.equal(l.status, 'kladde'); assert.equal(c.economicSynced, true); assert.equal(rest.st.drafts[1].customer.customerNumber, 42); assert.equal(rest.to('PUT', '/customers').length + rest.to('POST', '/customers').length, 0);
});

/* ---------------- Kun kladder ---------------- */
test('kun kladder (standard): appen bogfører aldrig; når Jim bogfører i e-conomic, opdages det via referencen med betalingsstatus', async () => {
  const { db, rest, api, v } = setup(); done(db, v);
  for (const m of [6, 20, 40]) await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: later(db, v, m) });
  const [l] = db.invoiceLinks; assert.equal(l.status, 'kladde'); await assert.rejects(S.bookInvoice(db, admin, l.id, api), /Kun kladder/); assert.equal(rest.to('POST', '/invoices/booked').length, 0);
  const audits = db.audit.length; await S.syncPayments(db, api, admin); assert.equal(l.status, 'kladde'); assert.ok(!l.missing); assert.equal(db.audit.length, audits, 'opslag uden ændring må ikke fylde loggen');
  rest.st.drafts[l.draftNumber].grossAmount = 321.5; const n = rest.book(l.draftNumber); // Jim retter beløbet og bogfører
  await S.syncPayments(db, api, admin); assert.equal(l.status, 'bogført'); assert.equal(l.invoiceNumber, n); assert.equal(l.gross, 321.5); assert.equal(l.payment, 'åben'); assert.equal(l.dueDate, '2026-12-01');
});

test('bogføring fra appen kræver autoBook === true; skift af regnskab slår den fra', async () => {
  const { db, api, v } = setup({ autoBook: true }); done(db, v); const [l] = await S.approveAndBook(db, admin, [v.id], api); assert.equal(l.status, 'bogført');
  S.switchEconomicAgreement(db, admin, '999'); assert.equal(S.draftsOnly(db, api), true);
});

test('kladden er slettet i e-conomic → markeres, men genskabes ikke; frigivelse kontrollerer igen, og besøget faktureres kun i hånden', async () => {
  const { db, rest, api, v } = setup(); done(db, v); const [l] = await S.approveAndBook(db, admin, [v.id], api);
  await assert.rejects(S.releaseDraft(db, admin, l.id, api), /findes stadig/); assert.equal(l.status, 'kladde');
  delete rest.st.drafts[l.draftNumber]; await S.syncPayments(db, api, admin); assert.equal(l.missing, true); assert.equal(D.invoiceQueue(db.visits, db.invoiceLinks).length, 0);
  await S.releaseDraft(db, admin, l.id, api); assert.equal(l.status, 'annulleret');
  assert.equal((await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: later(db, v, 600) })).length, 0); assert.equal(S.autoBacklog({ ...db, settings: { economic: { autoFrom: '2000-01-01' } } }, { nowMs: later(db, v, 600) }), 0);
  const [l2] = await S.approveAndBook(db, admin, [v.id], api); assert.notEqual(l2.id, l.id); assert.equal(l2.status, 'kladde'); assert.equal(Object.keys(rest.st.drafts).length, 1);
});

test('kladden bogføres, mens Jim frigiver den → frigives ikke', async () => {
  const { db, rest, api, v } = setup(); done(db, v); const [l] = await S.approveAndBook(db, admin, [v.id], api);
  const find = api.findDraft.bind(api); api.findDraft = async (ref) => { rest.book(l.draftNumber); return find(ref); }; // mellem de to opslag
  await assert.rejects(S.releaseDraft(db, admin, l.id, api), /bogført som faktura/); assert.equal(l.status, 'bogført'); assert.equal(D.invoiceQueue(db.visits, db.invoiceLinks).length, 0);
});

/* ---------------- Fare 12: krediteret ---------------- */
test('fare 12: krediteret → tæller ikke som betalt/åben, besøget er låst indtil valg, faktureres derefter i hånden med rettet pris og NY reference', async () => {
  const { db, rest, api, v } = setup({ autoBook: true }); done(db, v); const [l] = await S.approveAndBook(db, admin, [v.id], api);
  rest.st.booked[l.invoiceNumber].remainder = 0; await S.syncPayments(db, api, admin); assert.equal(l.payment, 'betalt', 'sådan ser en krediteret faktura ud i e-conomic');
  const visit = () => db.visits.find((x) => x.id === v.id); const fix = () => D.correctVisit(visit(), { by: 'u1', at: 'x', price: 111, reason: 'forkert pris' }, db.invoiceLinks);
  await S.markCredited(db, admin, l.id); assert.equal(D.invoiceQueue(db.visits, db.invoiceLinks).length, 0); assert.throws(fix, /faktureret/);
  S.undoCredited(db, admin, l.id); assert.equal(l.status, 'bogført'); await S.markCredited(db, admin, l.id); await S.markCredited(db, admin, l.id, { release: true, economic: api });
  assert.equal((await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: later(db, v, 600) })).length, 0, 'automatikken må ikke fakturere igen');
  db.visits[db.visits.indexOf(visit())] = fix();
  const [l2] = await S.approveAndBook(db, admin, [v.id], api); assert.equal(l2.status, 'bogført'); assert.notEqual(l2.id, l.id); assert.notEqual(l2.invoiceNumber, l.invoiceNumber);
  assert.equal(rest.st.booked[l2.invoiceNumber].netAmount, 111); assert.throws(() => S.undoCredited(db, admin, l.id), /kan ikke fortrydes/); assert.equal(l.status, 'krediteret');
});

/* ---------------- Fare 14/15: kontant og beløb ---------------- */
test('fare 14: kontant giver aldrig en postering i e-conomic; ukendt beløb på en samlefaktura gættes ikke', async () => {
  const { db, rest, api, c } = setup({ autoBook: true }); const vs = db.visits.filter((x) => x.customerId === c.id && x.status === 'planlagt').slice(0, 2);
  done(db, vs[0], { cashAmount: 250.5, payMethod: 'kontant' }); done(db, vs[1]);
  const [l] = await S.approveAndBook(db, admin, vs.map((x) => x.id), api, { perCustomer: true }); await S.syncPayments(db, api, admin);
  assert.ok(rest.st.log.every(([, p]) => !p.startsWith('/journals'))); assert.deepEqual(S.cashToRegister(db), [l]); assert.equal(S.cashOf(db, l).amount, 250.5);
  db.visits.find((x) => x.id === vs[0].id).completion.cashAmount = null; db.visits.find((x) => x.id === vs[0].id).completion.cashPaid = true; assert.equal(S.cashOf(db, l).amount, null);
});

test('fare 15: decimalpriser → e-conomics bruttobeløb vises og bruges, ikke total × 1,25', async () => {
  const { db, api, c } = setup({ autoBook: true }); const vs = db.visits.filter((x) => x.customerId === c.id && x.status === 'planlagt').slice(0, 3);
  for (const x of vs) { x.price = 99.99; x.extras = []; done(db, x); } // moms pr. linje 25,00 (24,9975) → 374,97; skønnet 299,97 × 1,25 = 374,96
  const [l] = await S.approveAndBook(db, admin, vs.map((x) => x.id), api, { perCustomer: true });
  assert.equal(l.total, 299.97); assert.equal(l.gross, 374.97); assert.equal(D.invoiceGross(l), 374.97); assert.notEqual(D.invoiceGross(l), D.invoiceGross({ total: l.total }));
  await S.syncPayments(db, api, admin); assert.equal(D.invoiceRemainder(l), 374.97); assert.equal(l.payment, 'åben'); assert.equal(D.invoiceRemainder({ gross: 5, remainder: 0 }), 0);
});

/* ---------------- Invariant ---------------- */
test('invariant: tilfældige forløb med fejl, tabte svar, sletning, bogføring i hånden og kreditering → ingen besøg på to levende fakturaer', async () => {
  for (let seed = 1; seed <= 25; seed++) {
    let x = seed * 7919; const rnd = (n) => (x = (x * 48271) % 2147483647) % n;
    const { db, rest, call } = setup({ autoBook: seed % 2 === 0 }); let bad = 0;
    const api = new EconomicApi(async (op, p) => { const k = bad ? rnd(5) : 9; if (k === 0) throw new Error('e-conomic 503'); const r = await call(op, p); if (k === 1) throw new Error('timeout'); return r; }, db.settings.economic);
    const vs = db.visits.filter((v) => v.status === 'planlagt').slice(0, 6); vs.forEach((v) => done(db, v)); let t = later(db, vs[0], 10);
    for (let step = 0; step < 25; step++) {
      bad = step < 20; t += 11 * 60e3; rest.st.now = t; if (bad && rnd(6) === 0) rest.st.lose['POST/invoices/drafts'] = 1; if (rnd(4) === 0) rest.st.idem.clear();
      const pick = (s) => { const ls = db.invoiceLinks.filter((l) => l.status === s); return ls[rnd(Math.max(1, ls.length))]; };
      const act = bad ? rnd(7) : 0; const quiet = async (f) => { try { await f(); } catch {} };
      if (act <= 1) await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: t });
      if (act === 2) await quiet(() => S.approveAndBook(db, admin, D.invoiceQueue(db.visits, db.invoiceLinks).map((v) => v.id).slice(0, 1 + rnd(4)), api, { perCustomer: rnd(2) === 0 }));
      if (act === 3) await quiet(() => S.syncPayments(db, api, admin));
      if (act === 4 && Object.keys(rest.st.drafts).length) rest.book(Object.keys(rest.st.drafts)[0]);
      if (act === 5) { const l = pick('kladde'); if (l) { delete rest.st.drafts[l.draftNumber]; await quiet(() => S.releaseDraft(db, admin, l.id, api)); } }
      if (act === 6) { const l = pick('bogført'); if (l) await quiet(() => S.markCredited(db, admin, l.id, { release: true, economic: api })); }
    }
    const byRef = new Map(db.invoiceLinks.map((l) => ['SV-' + l.id, l.visitIds])); const n = {}; const credited = { has: (r) => rest.lock.refs.get('1|' + r)?.reason === 'krediteret' };
    for (const f of [...Object.values(rest.st.booked), ...Object.values(rest.st.drafts)]) if (!credited.has(f.references.other)) for (const id of byRef.get(f.references.other)) n[id] = (n[id] || 0) + 1;
    assert.ok(Object.values(n).every((k) => k === 1), `frø ${seed}: ${JSON.stringify(n)}`);
    const free = D.releasedVisits(db.invoiceLinks); const lost = vs.filter((v) => !n[v.id] && !free.has(v.id) && !db.invoiceLinks.some((l) => l.visitIds.includes(v.id) && l.status !== 'erstattet')); assert.deepEqual(lost, [], `frø ${seed}: glemt besøg`);
  }
});
