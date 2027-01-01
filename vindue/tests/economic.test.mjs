import test from 'node:test';
import assert from 'node:assert/strict';
import { EconomicApi, splitAddress } from '../js/adapters.js';
import * as S from '../js/services.js';
import * as D from '../js/domain.js';
import { seedDb } from '../js/seed.js';

const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const cfg = { layout: 21, paymentTerms: 1, vatZone: 1, customerGroup: 1, product: '1', journal: 1, cashAccount: 5800, mobilepayAccount: 5820, enabled: true, autoBook: true };
function fakeServer() {
  const st = { calls: [], customers: {}, drafts: {}, booked: {}, seq: { d: 1, i: 100 }, payments: [], loseBookReply: false };
  const call = async (op, p) => {
    st.calls.push([op, p]);
    switch (op) {
      case 'findCustomer': { const e = Object.entries(st.customers); const pick = (x) => x && { customerNumber: +x[0], name: x[1].name, email: x[1].email }; return { byNumber: pick(e.find(([n]) => +n === p.number)) || null, sameName: e.filter(([n, c]) => +n !== p.number && c.name === p.name).map(pick) }; }
      case 'createCustomer': { const n = p.number || 5000 + Object.keys(st.customers).length; st.customers[n] = p.customer; return { customerNumber: n }; }
      case 'createInvoiceDraft': { const d = st.seq.d++; const net = p.lines.reduce((s, l) => s + l.unitNetPrice * l.quantity, 0); st.drafts[d] = { ...p, net }; return { draftNumber: d, net, gross: net * 1.25 }; }
      case 'book': { const d = st.drafts[p.draftNumber]; if (!d) return { alreadyBooked: true }; const n = st.seq.i++; st.booked[n] = { ...d, sendBy: p.sendBy, gross: d.net * 1.25, remainder: d.net * 1.25 }; delete st.drafts[p.draftNumber];
        if (st.loseBookReply) { st.loseBookReply = false; throw new Error('timeout'); } return { invoiceNumber: n, gross: d.net * 1.25 }; }
      case 'findBooked': { const e = Object.entries(st.booked).find(([, b]) => b.reference === p.reference); return e ? { invoiceNumber: +e[0], gross: e[1].gross } : null; }
      case 'findDraft': { const e = Object.entries(st.drafts).find(([, d]) => d.reference === p.reference); return e ? { draftNumber: +e[0], net: e[1].net, gross: e[1].net * 1.25 } : null; }
      case 'payment': st.payments.push(p); return { voucher: st.payments.length };
      case 'status': return Object.fromEntries(p.numbers.map((n) => [n, { gross: st.booked[n].gross, remainder: st.booked[n].remainder }]));
    }
  };
  return { st, api: new EconomicApi(call, cfg) };
}
function doneVisits(db, n, extra = {}) {
  const vs = db.visits.filter((v) => v.status === 'planlagt').slice(0, n);
  for (const v of vs) S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'o' + v.id, ...extra });
  return vs.map((v) => v.id);
}

test('splitAddress', () => {
  assert.deepEqual(splitAddress('Prøvevej 4, 9870 Sindal'), { address: 'Prøvevej 4', zip: '9870', city: 'Sindal' });
  assert.deepEqual(splitAddress('Uden postnr'), { address: 'Uden postnr' });
});

test('godkend → kunde, kladde, bogført og sendt pr. mail; ingen dobbeltfakturering', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const { st, api } = fakeServer();
  const ids = doneVisits(db, 1); const v = db.visits.find((x) => x.id === ids[0]); const c = db.customers.find((x) => x.id === v.customerId); c.email = 'kunde@test.dk'; c.customerNo = '1234';
  const [l] = await S.approveAndBook(db, admin, ids, api);
  assert.equal(l.status, 'bogført'); assert.equal(l.sentBy, 'Email'); assert.equal(c.economicNumber, 1234);
  const cust = st.customers[1234]; assert.equal(cust.zip, '9870'); assert.equal(cust.city, 'Sindal');
  const draft = st.calls.find(([op]) => op === 'createInvoiceDraft')[1]; assert.equal(draft.reference, 'SV-' + l.id); assert.equal(draft.lines[0].productNumber, '1'); assert.match(draft.lines[0].description, /Sindal|vej|gade/i);
  assert.equal(st.booked[l.invoiceNumber].sendBy, 'Email');
  // samme besøg igen → intet nyt
  const again = await S.approveAndBook(db, admin, ids, api); assert.equal(again.length, 0);
  assert.equal(st.calls.filter(([op]) => op === 'createInvoiceDraft').length, 1);
});

test('uden e-mail → bogføres uden afsendelse; mail slået fra i opsætning respekteres', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const { st, api } = fakeServer();
  const ids = doneVisits(db, 2); for (const id of ids) db.customers.find((x) => x.id === db.visits.find((v) => v.id === id).customerId).email = '';
  const ls = await S.approveAndBook(db, admin, ids, api); assert.ok(ls.every((l) => l.status === 'bogført' && l.sentBy === 'none'));
  const db2 = seedDb('2026-11-02'); db2.settings.economic = { ...cfg, sendEmail: false }; const f2 = fakeServer();
  const ids2 = doneVisits(db2, 1); db2.customers.find((x) => x.id === db2.visits.find((v) => v.id === ids2[0]).customerId).email = 'a@b.dk';
  const [l2] = await S.approveAndBook(db2, admin, ids2, f2.api); assert.equal(l2.sentBy, 'none');
});

test('MobilePay på stedet registreres IKKE af appen (e-conomic afstemmer bank/Betalingslink)', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const { st, api } = fakeServer();
  const [l] = await S.approveAndBook(db, admin, doneVisits(db, 1, { cashAmount: 285, payMethod: 'mobilepay' }), api);
  assert.equal(l.status, 'bogført'); assert.equal(st.payments.length, 0);
});

test('kontant bogføres ikke af appen, men står på listen til manuel registrering, til den er registreret eller betalt', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const { st, api } = fakeServer();
  const [l] = await S.approveAndBook(db, admin, doneVisits(db, 1, { cashAmount: 200, payMethod: 'kontant' }), api); await S.syncPayments(db, api, admin);
  assert.equal(st.payments.length, 0); assert.equal(st.booked[l.invoiceNumber].remainder, st.booked[l.invoiceNumber].gross, 'intet registreret i e-conomic');
  assert.deepEqual(S.cashToRegister(db).map((x) => x.id), [l.id]); assert.equal(S.cashOf(db, l).amount, 200);
  l.payment = 'betalt'; assert.equal(S.cashToRegister(db).length, 0); l.payment = 'åben';
  S.markCashRegistered(db, admin, l.id); assert.equal(S.cashToRegister(db).length, 0); assert.equal(l.paymentRegistered.amount, 200);
});

test('svaret på bogføring går tabt → genoptages uden dobbelt faktura (findes via reference)', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const { st, api } = fakeServer(); st.loseBookReply = true;
  const [l] = await S.approveAndBook(db, admin, doneVisits(db, 1), api);
  assert.equal(l.status, 'kladde'); assert.match(l.error, /timeout/);
  await S.bookInvoice(db, admin, l.id, api);
  assert.equal(l.status, 'bogført'); assert.equal(Object.keys(st.booked).length, 1);
});

test('fejl ved kladde (fx manglende opsætning) → kan genforsøges', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const { st, api } = fakeServer();
  let fail = true; const orig = api.call; api.call = async (op, p) => { if (op === 'createInvoiceDraft' && fail) { fail = false; throw new Error('e-conomic 400: Ugyldig layout'); } return orig(op, p); };
  const [l] = await S.approveAndBook(db, admin, doneVisits(db, 1), api);
  assert.equal(l.status, 'fejl'); assert.match(l.error, /layout/);
  await S.retryInvoice(db, admin, l.id, api); await S.bookInvoice(db, admin, l.id, api);
  assert.equal(l.status, 'bogført');
});

test('færdigmelding af ruten bevarer betalingsmåde', () => {
  const db = seedDb('2026-11-02'); const v = db.visits.find((x) => x.status === 'planlagt');
  S.finishRoute(db, admin, [{ visitId: v.id, result: 'udfoert', cashAmount: 300, payMethod: 'mobilepay' }]);
  const c = db.visits.find((x) => x.id === v.id).completion; assert.equal(c.cashPaid, true); assert.equal(c.payMethod, 'mobilepay');
});

test('automatisk fakturering: venter 5 min, fakturerer derefter hvert besøg for sig', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const { st, api } = fakeServer();
  const ids = doneVisits(db, 3); const t = Date.parse(db.visits.find((v) => v.id === ids[0]).completion.at);
  assert.equal((await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: t + 60000 })).length, 0, 'for tidligt');
  const r = await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: t + 6 * 60000 });
  assert.equal(r.length, 3); assert.ok(r.every((l) => l.status === 'bogført'));
  assert.equal((await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: t + 60 * 60000 })).length, 0, 'intet igen');
});

test('automatisk: kunder med "samlet pr. måned" faktureres samlet efter månedens udløb', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const { st, api } = fakeServer();
  const c = db.customers[0]; c.invoiceInterval = 'maaned';
  const vs = db.visits.filter((v) => v.customerId === c.id && v.status === 'planlagt').slice(0, 2);
  vs.forEach((v, i) => S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'm' + i, at: '2026-11-0' + (3 + i) + 'T10:00:00Z' }));
  assert.equal((await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: Date.parse('2026-11-20T10:00:00Z') })).length, 0, 'ikke før måneden er slut');
  const r = await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: Date.parse('2026-12-01T08:00:00Z') });
  assert.equal(r.length, 1); assert.equal(r[0].visitIds.length, 2);
});

test('to admin-enheder fakturerer samme besøg → kun én faktura (fundet via reference)', async () => {
  const a = seedDb('2026-11-02'); a.settings.economic = cfg; const { st, api } = fakeServer();
  const ids = doneVisits(a, 1); const b = JSON.parse(JSON.stringify(a));
  const t = Date.parse(a.visits.find((v) => v.id === ids[0]).completion.at) + 6 * 60000;
  await S.autoInvoice(a, admin, api, { from: '2000-01-01', nowMs: t }); const [lb] = await S.autoInvoice(b, admin, api, { from: '2000-01-01', nowMs: t });
  assert.equal(Object.keys(st.booked).length, 1); assert.equal(lb.status, 'bogført'); assert.equal(lb.invoiceNumber, a.invoiceLinks[0].invoiceNumber);
});

test('automatisk: fejl prøves igen senere', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const { api } = fakeServer();
  let fail = true; const orig = api.call; api.call = async (op, p) => { if (op === 'createInvoiceDraft' && fail) { fail = false; throw new Error('timeout'); } return orig(op, p); };
  const ids = doneVisits(db, 1); const t = Date.parse(db.visits.find((v) => v.id === ids[0]).completion.at) + 6 * 60000;
  const [l] = await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: t }); assert.equal(l.status, 'fejl');
  await S.autoInvoice(db, admin, api, { from: '2000-01-01', nowMs: t + 11 * 60000 }); assert.equal(l.status, 'bogført');
});

test('automatisk fakturerer ikke besøg fra før automatikken blev slået til', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const { api } = fakeServer();
  const ids = doneVisits(db, 2); const at = db.visits.find((v) => v.id === ids[0]).completion.at;
  assert.equal((await S.autoInvoice(db, admin, api, { nowMs: Date.parse(at) + 1e7 })).length, 0, 'uden startdato: intet');
  assert.equal((await S.autoInvoice(db, admin, api, { from: new Date(Date.parse(at) + 1000).toISOString(), nowMs: Date.parse(at) + 1e7 })).length, 0, 'ældre end start: intet');
});

test('fakturatekst: aftalens tekst bruges på fakturalinjen, ellers opgaven', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const { st, api } = fakeServer();
  const ids = doneVisits(db, 1); const v = db.visits.find((x) => x.id === ids[0]); const ag = db.agreements.find((a) => a.id === v.agreementId);
  ag.invoiceText = 'Vinduespolering udvendig';
  assert.equal(S.invoiceTextFor(db, v), 'Vinduespolering udvendig');
  await S.approveAndBook(db, admin, ids, api);
  assert.match(st.calls.find(([op]) => op === 'createInvoiceDraft')[1].lines[0].description, /^Vinduespolering udvendig – /);
  ag.invoiceText = ''; assert.equal(S.invoiceTextFor(db, v), ag.service);
});

test('skift til det rigtige regnskab: gamle fakturaer arkiveres, kundenumre glemmes, intet gammelt prøves igen', async () => {
  const db = seedDb('2026-11-07'); db.settings.economic = { ...cfg, agreementNumber: '2470886', autoFrom: '2026-01-01T00:00:00Z' };
  const { st, api } = fakeServer(); const ids = doneVisits(db, 3);
  await S.approveAndBook(db, admin, ids, api, { perCustomer: false });
  db.invoiceLinks[0].status = 'fejl'; // en fejlet faktura i prøveregnskabet
  const cs = db.customers.filter((c) => c.economicNumber).length; assert.ok(cs > 0);
  const r = S.switchEconomicAgreement(db, admin, '9876543');
  assert.equal(r.links, db.invoiceLinks.length); assert.ok(db.invoiceLinks.every((l) => l.archived));
  assert.ok(!db.customers.some((c) => c.economicNumber), 'kundenumre fra prøveregnskabet glemt');
  const e = db.settings.economic; assert.equal(e.enabled, false); assert.equal(e.layout, null); assert.equal(e.agreementNumber, '9876543'); assert.equal(e.autoFrom, null);
  // arkiverede prøves ikke igen og hentes ikke status på
  const before = st.calls.length;
  await S.autoInvoice(db, admin, api, { nowMs: Date.now() + 1e9, graceMin: 5, from: '2026-01-01T00:00:00Z' });
  await S.syncPayments(db, api, admin);
  assert.ok(!st.calls.slice(before).some(([op]) => op === 'createInvoiceDraft' || op === 'book' || op === 'status'), 'intet sendt for gamle fakturaer');
  // besøgene der blev bogført i prøveregnskabet kommer ikke i køen igen
  const booked = db.invoiceLinks.filter((l) => l.status === 'bogført').flatMap((l) => l.visitIds);
  const q = new Set(D.invoiceQueue(db.visits, db.invoiceLinks).map((v) => v.id)); assert.ok(booked.length && booked.every((id) => !q.has(id)));
});

test('betalingsbetingelse pr. kunde: kundens antal dage → valgt betingelse i e-conomic, ellers standard', async () => {
  const db = seedDb('2026-11-07'); const { st } = fakeServer();
  const api = new EconomicApi(async (op, p) => { st.calls.push([op, p]); if (op === 'findCustomer') return { byNumber: null, sameName: [] }; if (op === 'createCustomer') return { customerNumber: 7000 + st.calls.length }; if (op === 'createInvoiceDraft') return { draftNumber: st.calls.length, net: 1, gross: 1.25 }; if (op === 'book') return { invoiceNumber: 900 + st.calls.length, gross: 1.25 }; if (op === 'findBooked') return null; return {}; }, { ...cfg, paymentTerms: 1, termByDays: { 30: 3 } });
  const seen = new Set(); const pickV = db.visits.filter((v) => v.status === 'planlagt' && !seen.has(v.customerId) && seen.add(v.customerId)).slice(0, 2);
  for (const v of pickV) S.registerVisit(db, admin, v.id, { result: 'udfoert', opId: 'o' + v.id }); const ids = pickV.map((v) => v.id); const vs = pickV;
  db.customers.find((c) => c.id === vs[0].customerId).paymentDays = 30; db.customers.find((c) => c.id === vs[1].customerId).paymentDays = 8;
  await S.approveAndBook(db, admin, ids, api, { perCustomer: false });
  const drafts = st.calls.filter(([op]) => op === 'createInvoiceDraft').map(([, p]) => p.settings.paymentTerms).sort();
  const custs = st.calls.filter(([op]) => op === 'createCustomer').map(([, p]) => p.settings.paymentTerms).sort();
  assert.deepEqual(drafts, [1, 3]); assert.deepEqual(custs, [1, 3]);
});

test('kompatibilitet: ny app mod ældre serverfunktion uden lås → ingen kladde, men en tydelig besked; andre fejl ved opslag ignoreres ikke', async () => {
  const db = seedDb('2026-11-02'); db.settings.economic = cfg; const { st, api } = fakeServer();
  const old = new EconomicApi(async (op, p) => { if (['findDraft', 'createInvoiceDraft', 'releaseReference'].includes(op)) throw new Error('Ukendt handling'); return api.call(op, p); }, cfg);
  const [l] = await S.approveAndBook(db, admin, doneVisits(db, 1), old);
  assert.equal(l.status, 'fejl'); assert.match(l.error, /låsen mod dobbeltfakturering mangler/); assert.equal(Object.keys(st.drafts).length + Object.keys(st.booked).length, 0);
  const bad = new EconomicApi(async (op, p) => { if (op === 'findDraft') throw new Error('e-conomic 503'); return api.call(op, p); }, cfg);
  const [l2] = await S.approveAndBook(db, admin, doneVisits(db, 1), bad); assert.equal(l2.status, 'fejl'); assert.match(l2.error, /503/);
});

test('data fra en tidligere opsætning opdages, også når appen ikke har set regnskabet skifte, og forsvinder først, når der er ryddet og slået til', () => {
  const db = seedDb('2026-11-02'); for (const c of db.customers) { delete c.economicNumber; delete c.economicSynced; } db.invoiceLinks = []; db.settings.economic = { ...cfg, enabled: false, agreementNumber: '2' }; assert.equal(S.economicLeftovers(db), null, 'helt ny opsætning: intet at rydde');
  db.settings.economic.autoFrom = '2026-11-03T00:00:00Z'; assert.deepEqual(S.economicLeftovers(db), { links: 0, customers: 0 }, 'gammel startdato');
  db.invoiceLinks = [{ id: 'a', visitIds: [], status: 'bogført' }, { id: 'b', visitIds: [], status: 'kladde', archived: true }]; db.customers[0].economicNumber = 7; db.customers[1].economicSynced = true; assert.deepEqual(S.economicLeftovers(db), { links: 1, customers: 2 });
  const visits = JSON.stringify(db.visits), ags = JSON.stringify(db.agreements); S.switchEconomicAgreement(db, admin, '2'); assert.equal(S.economicLeftovers(db), null); assert.equal(JSON.stringify(db.visits), visits); assert.equal(JSON.stringify(db.agreements), ags); assert.equal(db.settings.economic.enabled, false); assert.equal(db.settings.economic.setInvoiceFrom, true, 'skæringsdatoen sættes, når der slås til');
  db.invoiceLinks.push({ id: 'øve', visitIds: [], status: 'bogført' }); assert.deepEqual(S.economicLeftovers(db), { links: 1, customers: 0 }, 'øve-faktura lavet efter oprydningen');
  Object.assign(db.settings.economic, { enabled: true, invoiceFrom: '2027-01-02T00:00:00Z' }); assert.equal(S.economicLeftovers(db), null, 'i drift: rigtige fakturaer kan ikke ryddes væk herfra');
  assert.throws(() => S.switchEconomicAgreement(db, { id: 'x', role: 'medarbejder' }, '2'));
});
