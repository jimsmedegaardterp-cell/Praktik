// Applikationslag: binder domæne + data + adaptere sammen og skriver auditlog.
// Svarer til det, der i produktion kører på serveren (med server-side adgangskontrol).
import * as D from './domain.js';
import { localOptimal, km, routeOrderBest } from './dayplan.js';

export const uid = (p = 'id') => p + '_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const now = () => new Date().toISOString();

export function emptyDb() {
  return { customers: [], addresses: [], agreements: [], routes: [], employees: [], visits: [], invoiceLinks: [], customerNotes: [],
    smsMessages: [], audit: [], closedDays: [], templates: {}, mock: { economic: {}, sms: {} }, settings: { commissionRate: 0.35, perCustomerInvoice: false } };
}

export function audit(db, by, action, ref, detail = {}) {
  db.audit.unshift({ id: uid('a'), at: now(), by, action, ref, detail });
  if (db.audit.length > 2000) db.audit.length = 2000;
}

/* --------- Rolle-tjek (i produktion: på serveren for hver handling) --------- */
export function can(user, action) {
  const admin = ['customer.edit', 'agreement.edit', 'invoice.approve', 'invoice.book', 'sms.send', 'visit.correct', 'visit.move', 'audit.view', 'economy.view', 'route.edit'];
  const employee = ['visit.complete', 'route.viewOwn', 'sms.send'];
  if (user.role === 'admin') return admin.includes(action) || employee.includes(action);
  return employee.includes(action);
}
function require_(user, action) { if (!can(user, action)) throw new Error(`Ingen adgang: ${action}`); }

/* --------- Planlægning --------- */
export function planAhead(db, untilIso, fromIso) {
  let added = 0;
  for (const ag of db.agreements) {
    const mine = db.visits.filter((v) => v.agreementId === ag.id);
    // start fra sidste eksisterende indeks for at undgå at genskabe gamle besøg
    const from = mine.length ? D.addDays(mine.reduce((m, v) => (v.rhythmDate > m ? v.rhythmDate : m), ''), 1) : (fromIso || ag.anchorDate);
    const nv = D.generateVisits(ag, from < ag.anchorDate ? ag.anchorDate : from, untilIso, mine, db.closedDays);
    db.visits.push(...nv); added += nv.length;
  }
  return added;
}

export function registerVisit(db, user, visitId, payload) {
  require_(user, 'visit.complete');
  const i = db.visits.findIndex((v) => v.id === visitId);
  if (i < 0) throw new Error('Besøg findes ikke');
  const v = db.visits[i];
  if (user.role !== 'admin' && v.routeId && !db.routes.find((r) => r.id === v.routeId && r.employeeId === user.employeeId))
    throw new Error('Ingen adgang: besøget ligger ikke på din rute');
  if (payload.price != null && payload.price !== v.price && user.role !== 'admin') {
    const maxPct = 0.2; // prisjustering > 20 % kræver admin-godkendelse
    if (Math.abs(payload.price - v.price) / v.price > maxPct) payload = { ...payload, price: v.price, note: (payload.note || '') + ` [Prisforslag ${payload.price} kr afventer godkendelse]` };
  }
  const r = D.completeVisit(v, { ...payload, by: user.employeeId || user.id, at: payload.at || now() });
  if (r.changed) {
    db.visits[i] = r.visit; audit(db, user.id, 'visit.' + payload.result, visitId, { opId: payload.opId, price: r.visit.price });
    const c = db.customers.find((x) => x.id === v.customerId); // "Husk næste gang" er engangsnote
    if (c?.rememberNext && payload.result !== 'udsat') { r.visit.history.push({ at: payload.at || now(), action: 'husk', note: c.rememberNext }); c.rememberNext = ''; }
  }
  return r;
}

/**
 * Færdigmelding af en hel rute (som i SkvizBiz). entries: [{ visitId, result, cashAmount, service, note, split }]
 * result 'aaben' = ikke udført endnu (røres ikke). opId er fast pr. besøg → gentagelse giver ingen dobbeltregistrering.
 */
export function finishRoute(db, user, entries) {
  const out = { done: 0, skipped: 0, conflicts: [] };
  for (const e of entries) {
    if (!e.result || e.result === 'aaben') { out.skipped++; continue; }
    const r = registerVisit(db, user, e.visitId, { result: e.result, opId: 'fm:' + e.visitId, cashAmount: Number(e.cashAmount) || 0, payMethod: e.payMethod, service: e.service, note: e.note, split: e.split, extras: e.extras });
    if (r.conflict) out.conflicts.push(r.conflict); else if (r.changed) out.done++;
  }
  audit(db, user.id, 'route.finish', '-', out);
  return out;
}

export function moveVisit(db, user, visitId, newDate, mode) {
  require_(user, 'visit.move');
  const v = db.visits.find((x) => x.id === visitId);
  const ai = db.agreements.findIndex((a) => a.id === v.agreementId);
  const r = D.moveVisit(db.visits, db.agreements[ai], visitId, newDate, mode, { by: user.id, at: now() }, db.closedDays);
  db.visits = r.visits; db.agreements[ai] = r.agreement;
  audit(db, user.id, 'visit.move', visitId, { newDate, mode });
}

/* --------- Fakturering --------- */
/**
 * Godkend & opret kladder. Rækkefølge for at undgå dobbeltfakturering:
 *  1) InvoiceLink oprettes LOKALT med status 'afventer' + idempotensnøgle (lås)
 *  2) kald e-conomic
 *  3) ved succes → 'kladde'; ved fejl → 'fejl' (kan genforsøges med SAMME nøgle)
 * Et besøg med et link i 'afventer'/'kladde'/'bogført' kan ikke komme i køen igen.
 */
export async function approveInvoices(db, user, visitIds, economic, { perCustomer } = {}) {
  require_(user, 'invoice.approve');
  const queue = D.invoiceQueue(db.visits, db.invoiceLinks).filter((v) => visitIds.includes(v.id));
  // betaler = den kunde der faktureres (kan være en anden konto end leveringskunden)
  const payerOf = (v) => db.customers.find((c) => c.id === v.customerId)?.billTo || v.customerId;
  const groups = D.groupForInvoicing(queue.map((v) => ({ ...v, customerId: payerOf(v), deliveryCustomerId: v.customerId })), { perCustomer: perCustomer ?? db.settings.perCustomerInvoice });
  const results = [];
  for (const g of groups) {
    const key = D.idempotencyKey(g.map((v) => v.id));
    let link = db.invoiceLinks.find((l) => l.idempotencyKey === key);
    if (link && link.status !== 'fejl') { results.push(link); continue; }
    if (!link) { link = { id: 'inv_' + fnv(key), idempotencyKey: key, customerId: g[0].customerId, visitIds: g.map((v) => v.id), status: 'afventer', createdAt: now(), attempts: 0 }; db.invoiceLinks.push(link); }
    else link.status = 'afventer';
    results.push(await pushDraft(db, user, link, economic));
  }
  return results;
}

async function pushDraft(db, user, link, economic) {
  const c = db.customers.find((x) => x.id === link.customerId);
  link.attempts++;
  try {
    const { name: billName, ...addr } = billingAddress(db, c);
    if (!c.economicNumber || (economic.real && !c.economicSynced)) { const { externalId } = await economic.upsertCustomer(c, { address: addr }); c.economicNumber = externalId; if (economic.real) c.economicSynced = true; audit(db, user.id, 'economic.customer', c.id, { externalId }); }
    const lines = link.visitIds.map((id) => { const v = db.visits.find((x) => x.id === id); const a = db.addresses.find((x) => x.id === v.addressId);
      const dc = v.customerId !== c.id ? db.customers.find((x) => x.id === v.customerId)?.name + ', ' : '';
      return [{ description: `${invoiceTextFor(db, v)} – ${dc}${a?.street ?? ''} (${v.completion.at.slice(0, 10)})`, quantity: 1, unitNetPrice: v.price },
        ...(v.extras || []).filter((x) => x.text).map((x) => ({ description: `Ekstra: ${x.text} – ${a?.street ?? ''}`, quantity: 1, unitNetPrice: Number(x.price) || 0 }))]; }).flat();
    if (economic.findBooked) { const f = await economic.findBooked('SV-' + link.id);
      if (f) { Object.assign(link, { status: 'bogført', invoiceNumber: f.invoiceNumber, gross: f.gross, payment: 'åben', error: null }); audit(db, user.id, 'invoice.found', link.id, { invoiceNumber: f.invoiceNumber }); return link; } }
    const dates = link.visitIds.map((id) => db.visits.find((x) => x.id === id)?.completion?.at?.slice(0, 10)).filter(Boolean).sort();
    const { draftNumber, gross } = await economic.createDraftInvoice({ idempotencyKey: link.idempotencyKey, customerExternalId: c.economicNumber, lines,
      reference: 'SV-' + link.id, recipient: { name: billName || c.name, ...addr }, date: dates[dates.length - 1] || now().slice(0, 10), customer: c });
    Object.assign(link, { status: 'kladde', draftNumber, error: null, total: lines.reduce((s, l) => s + l.unitNetPrice * (l.quantity || 1), 0), ...(gross ? { gross } : {}) });
    audit(db, user.id, 'invoice.draft', link.id, { draftNumber });
  } catch (e) {
    Object.assign(link, { status: 'fejl', error: e.message });
    audit(db, user.id, 'invoice.error', link.id, { error: e.message });
  }
  return link;
}

const fnv = (str) => { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36); };
/** Fakturaadresse: kundens egen (c.billing – kundekortet eller SkvizBiz) ellers kundens (første aktive) adresse. */
export function billingAddress(db, c) {
  const b = c.billing;
  if (b && (b.address || b.street)) { const zc = String(b.zipCity || [b.zip, b.city].filter(Boolean).join(' ')).trim(); const m = zc.match(/^(\d{4})\s+(.+)$/);
    return { ...(b.name ? { name: String(b.name).trim() } : {}), address: String(b.address || b.street).trim(), ...(m ? { zip: m[1], city: m[2].trim() } : zc ? { city: zc } : {}) }; }
  return splitAddr(db.addresses.find((a) => a.customerId === c.id && a.billing && !a.archived) || db.addresses.find((a) => a.customerId === c.id && !a.archived) || db.addresses.find((a) => a.customerId === c.id));
}
export const billingText = (b) => (b && (b.address || b.street) ? [b.address || b.street, b.zipCity || [b.zip, b.city].filter(Boolean).join(' ')].filter(Boolean).join(', ') : '');
const splitAddr = (a) => { const m = String(a?.street || '').match(/^(.*?),\s*(\d{4})\s+(.+)$/); return m ? { address: m[1].trim(), zip: m[2], city: m[3].trim() } : a?.street ? { address: a.street } : {}; };

/**
 * Automatisk fakturering: alt færdigmeldt (ældre end graceMin minutter, så fejl kan nå at rettes) faktureres.
 * Kunder med "samlet pr. måned" faktureres samlet, når måneden er slut.
 */
export async function autoInvoice(db, user, economic, { nowMs = Date.now(), graceMin = 5, from } = {}) {
  if (!from) return []; // kun besøg færdigmeldt efter automatikken blev slået til (gamle/importerede er faktureret andetsteds)
  const cutoff = nowMs - graceMin * 60000; const month = new Date(nowMs).toISOString().slice(0, 7);
  const payer = (v) => db.customers.find((c) => c.id === (db.customers.find((x) => x.id === v.customerId)?.billTo || v.customerId));
  const q = D.invoiceQueue(db.visits, db.invoiceLinks).filter((v) => Date.parse(v.completion.at) <= cutoff && v.completion.at >= from);
  const monthly = q.filter((v) => payer(v)?.invoiceInterval === 'maaned');
  const each = q.filter((v) => payer(v)?.invoiceInterval !== 'maaned').map((v) => v.id);
  const dueMonthly = monthly.filter((v) => v.completion.at.slice(0, 7) < month).map((v) => v.id);
  const out = [];
  if (each.length) out.push(...(await approveAndBook(db, user, each, economic, { perCustomer: false })));
  if (dueMonthly.length) out.push(...(await approveAndBook(db, user, dueMonthly, economic, { perCustomer: true })));
  // fejlede kladder/bogføringer prøves igen (højst hvert 10. minut pr. faktura)
  const fresh = new Set(out.map((l) => l.id)); out.forEach((l) => { if (l.status !== 'bogført') l.lastTry = nowMs; });
  for (const l of db.invoiceLinks) {
    if (!l.archived && !fresh.has(l.id) && (l.status === 'fejl' || l.status === 'kladde') && (!l.lastTry || nowMs - l.lastTry > 600000) && (l.attempts || 0) < 6) {
      l.lastTry = nowMs; if (l.status === 'fejl') await retryInvoice(db, user, l.id, economic); if (l.status === 'kladde') await bookInvoice(db, user, l.id, economic); out.push(l);
    }
  }
  return out;
}

/** Godkend → kladde → (bogfør og send) → registrér betaling på stedet. Hvert trin kan genoptages ved fejl. */
export async function approveAndBook(db, user, visitIds, economic, { book = true, perCustomer } = {}) {
  const links = await approveInvoices(db, user, visitIds, economic, { perCustomer });
  if (book) for (const l of links) { if (l.status === 'kladde') await bookInvoice(db, user, l.id, economic); }
  return links;
}

/** Fakturaen sendes pr. mail, hvis kunden vil have mail og har en adresse. */
export const sendByFor = (c) => ((c?.invoiceType || 'email') === 'email' && c?.email ? 'Email' : 'none');

/** Betalt på stedet (kontant/MobilePay) → indbetaling i e-conomic, så fakturaen ikke står åben. */
export async function registerOnSitePayment(db, user, link, economic) {
  if (link.status !== 'bogført' || link.paymentRegistered || !economic.registerPayment) return link;
  // kun kontant – MobilePay/bank afstemmes af e-conomic (Betalingslink/bankafstemning)
  const vs = link.visitIds.map((id) => db.visits.find((v) => v.id === id)).filter((v) => v?.completion?.cashPaid && v.completion.payMethod !== 'mobilepay');
  if (!vs.length) return link;
  const c = db.customers.find((x) => x.id === link.customerId);
  const all = vs.length === link.visitIds.length;
  const amount = vs.reduce((s, v) => s + (Number(v.completion.cashAmount) || 0), 0) || (all ? link.gross : 0);
  if (!amount) { link.error = 'Betalt på stedet, men beløbet kendes ikke – registrér i e-conomic'; return link; }
  const method = vs.some((v) => v.completion.payMethod === 'mobilepay') ? 'mobilepay' : 'kontant';
  try {
    await economic.registerPayment({ customerNumber: c.economicNumber, invoiceNumber: link.invoiceNumber, amount, date: vs.map((v) => v.completion.at.slice(0, 10)).sort().pop(),
      text: `${method === 'mobilepay' ? 'MobilePay' : 'Kontant'} faktura ${link.invoiceNumber}`, method, key: link.id });
    Object.assign(link, { paymentRegistered: { amount, method, at: now() }, error: null });
    audit(db, user.id, 'invoice.payment', link.id, { amount, method });
  } catch (e) { link.error = 'Betaling ikke registreret: ' + e.message; audit(db, user.id, 'invoice.error', link.id, { error: e.message }); }
  return link;
}

export async function retryInvoice(db, user, linkId, economic) {
  require_(user, 'invoice.approve');
  const link = db.invoiceLinks.find((l) => l.id === linkId);
  if (link.status !== 'fejl') return link;
  link.status = 'afventer';
  return pushDraft(db, user, link, economic);
}

export async function bookInvoice(db, user, linkId, economic) {
  require_(user, 'invoice.book');
  const link = db.invoiceLinks.find((l) => l.id === linkId);
  if (link.status !== 'kladde') throw new Error('Kun kladder kan bogføres');
  if (link.booking) return link; // lås mod dobbeltklik
  link.booking = true;
  try {
    const c = db.customers.find((x) => x.id === link.customerId); const sendBy = db.settings.economic?.sendEmail === false ? 'none' : sendByFor(c);
    const { invoiceNumber, gross } = await economic.bookInvoice(link.draftNumber, { sendBy, reference: 'SV-' + link.id });
    Object.assign(link, { status: 'bogført', invoiceNumber, payment: 'åben', sentBy: sendBy, error: null, ...(gross ? { gross } : {}) });
    audit(db, user.id, 'invoice.booked', link.id, { invoiceNumber, sendBy });
  } catch (e) { link.error = e.message; audit(db, user.id, 'invoice.error', link.id, { error: e.message }); }
  finally { delete link.booking; }
  if (link.status === 'bogført') await registerOnSitePayment(db, user, link, economic);
  return link;
}

export async function syncPayments(db, economic, user) {
  const open = db.invoiceLinks.filter((x) => !x.archived && x.status === 'bogført' && x.payment !== 'betalt');
  if (user) for (const l of open) if (!l.paymentRegistered) await registerOnSitePayment(db, user, l, economic);
  if (economic.getStatuses && open.length) {
    for (let i = 0; i < open.length; i += 100) { const part = open.slice(i, i + 100); const st = await economic.getStatuses(part.map((l) => l.invoiceNumber));
      for (const l of part) { const s = st[l.invoiceNumber]; if (!s || s.error) { l.error = s?.error || 'Ukendt faktura'; continue; }
        Object.assign(l, { remainder: s.remainder, gross: s.gross, dueDate: s.dueDate || l.dueDate, payment: s.remainder <= 0 ? 'betalt' : s.remainder < s.gross ? 'delvis' : 'åben' }); } }
    return;
  }
  for (const l of open) {
    try { const s = await economic.getInvoiceStatus(l.invoiceNumber); l.payment = s.status; l.remainder = s.remainder; l.gross = s.gross; } catch (e) { l.error = e.message; }
  }
}

/* --------- SMS --------- */
export async function sendSms(db, user, { customerId, text, kind = 'service', clientRef }, sms) {
  require_(user, 'sms.send');
  const c = db.customers.find((x) => x.id === customerId);
  if (kind === 'marketing' && !c.marketingConsent) throw new Error('Kunden har ikke givet samtykke til markedsføring');
  const to = D.normalizePhone(c.phone);
  if (!to) throw new Error('Kunden har intet gyldigt mobilnummer');
  clientRef ||= uid('sms');
  let m = db.smsMessages.find((x) => x.clientRef === clientRef);
  if (m && m.status !== 'fejlet') return m;
  const parts = D.smsParts(text);
  if (!m) { m = { id: uid('m'), clientRef, dir: 'ud', customerId, phone: to, text, kind, status: 'klargjort', at: now(), by: user.id, ...parts }; db.smsMessages.push(m); }
  try { const r = await sms.send({ to, text, clientRef }); Object.assign(m, { providerId: r.providerId, status: r.status, error: null }); }
  catch (e) { Object.assign(m, { status: 'fejlet', error: e.message }); }
  audit(db, user.id, 'sms.' + m.status, m.id, { customerId, parts: m.parts });
  return m;
}

/** Webhook-handler (i produktion: verificér signatur før dette kaldes). Dubletter ignoreres på providerId. */
export function receiveSms(db, { providerId, from, text, at }) {
  if (db.smsMessages.some((m) => m.providerId === providerId)) return { duplicate: true };
  const customerId = D.matchInbound(from, db.customers);
  const m = { id: uid('m'), providerId, dir: 'ind', customerId, phone: D.normalizePhone(from) || from, text, at: at || now(), status: 'modtaget', read: false };
  db.smsMessages.push(m);
  audit(db, 'system', 'sms.inbound', m.id, { matched: !!customerId });
  return { message: m };
}

export function attachInbound(db, user, messageId, customerId) {
  require_(user, 'customer.edit');
  const m = db.smsMessages.find((x) => x.id === messageId); m.customerId = customerId;
  audit(db, user.id, 'sms.attach', messageId, { customerId });
}

export function markDelivered(db, providerId, status) {
  const m = db.smsMessages.find((x) => x.providerId === providerId);
  if (m && m.status !== 'leveret') m.status = status;
}

/* --------- GDPR --------- */
export function exportCustomer(db, customerId) {
  return {
    customer: db.customers.find((c) => c.id === customerId),
    addresses: db.addresses.filter((a) => a.customerId === customerId),
    agreements: db.agreements.filter((a) => a.customerId === customerId),
    visits: db.visits.filter((v) => v.customerId === customerId),
    sms: db.smsMessages.filter((m) => m.customerId === customerId),
    invoiceLinks: db.invoiceLinks.filter((l) => l.customerId === customerId),
  };
}
/** Sletning: persondata fjernes; fakturalinks bevares anonymiseret (bogføringsloven – faktura ligger i e-conomic). */
export function deleteCustomer(db, user, customerId) {
  require_(user, 'customer.edit');
  const c = db.customers.find((x) => x.id === customerId);
  Object.assign(c, { name: 'Slettet kunde', phone: '', email: '', notes: '', deleted: true });
  db.addresses.filter((a) => a.customerId === customerId).forEach((a) => Object.assign(a, { street: 'Slettet', access: '', lat: null, lng: null }));
  db.agreements.filter((a) => a.customerId === customerId).forEach((a) => (a.active = false));
  db.visits = db.visits.filter((v) => v.customerId !== customerId || v.status !== 'planlagt');
  db.smsMessages = db.smsMessages.filter((m) => m.customerId !== customerId);
  audit(db, user.id, 'customer.delete', customerId);
}

/* --------- Prisregulering --------- */
/**
 * Beregn (og evt. gennemfør) en prisregulering af aktive aftaler.
 *   mode 'pct' (fx 3 = +3 %) eller 'kr' (fx 10 = +10 kr), filter { type: 'all'|'group'|'route', value }, from (dato), round 1|5|0 (0 = ingen afrunding)
 * Ved apply: aftalens pris ændres, historik gemmes, og planlagte besøg fra datoen får den nye pris.
 */
export function priceAdjust(db, user, { mode = 'pct', value = 0, filter = { type: 'all' }, from, round = 1, apply = false }) {
  if (apply) require_(user, 'agreement.edit');
  const custOf = (a) => db.customers.find((c) => c.id === a.customerId);
  const hit = db.agreements.filter((a) => a.active !== false && custOf(a) && !custOf(a).deleted
    && (filter.type === 'all' || (filter.type === 'customers' && (filter.ids || []).includes(a.customerId)) || (filter.type === 'group' && (custOf(a).group || 'Privat kunder') === filter.value) || (filter.type === 'route' && a.routeId === filter.value)));
  const rnd = (x) => (round ? Math.round(x / round) * round : Math.round(x * 100) / 100);
  const rows = hit.map((a) => { const nw = Math.max(0, rnd(mode === 'pct' ? a.price * (1 + value / 100) : a.price + value)); return { a, c: custOf(a), old: a.price, new: nw }; }).filter((r) => r.new !== r.old);
  const yearly = (r, p) => D.annualRevenue({ ...r.a, price: p });
  const sum = { n: rows.length, oldYear: rows.reduce((s, r) => s + yearly(r, r.old), 0), newYear: rows.reduce((s, r) => s + yearly(r, r.new), 0) };
  if (apply) {
    let visits = 0;
    for (const r of rows) {
      (r.a.priceHistory ||= []).push({ from, old: r.old, new: r.new, at: now(), by: user.id });
      r.a.price = r.new;
      for (const v of db.visits) if (v.agreementId === r.a.id && v.status === 'planlagt' && v.plannedDate >= from && v.price === r.old) { v.price = r.new; visits++; }
    }
    audit(db, user.id, 'price.adjust', '-', { mode, value, filter, from, n: rows.length, visits });
    sum.visits = visits;
  }
  return { rows, sum };
}

/* --------- Flyt aftaler til en anden rute --------- */
/**
 * Aftalerne flyttes til ruten; fremtidige planlagte besøg planlægges om på rutens dage fra næste gang ruten kører.
 * Udførte og tidligere besøg røres ikke. Adresserne sættes sidst i rutens faste rækkefølge.
 */
export function moveToRoute(db, user, agreementIds, routeId, todayIso, untilIso) {
  require_(user, 'agreement.edit');
  const r = db.routes.find((x) => x.id === routeId); if (!r) throw new Error('Ukendt rute');
  const anchor = D.nextRouteDate(r, todayIso); if (!anchor) throw new Error('Ruten har ingen næste dato');
  let moved = 0, visits = 0;
  for (const a of db.agreements.filter((x) => agreementIds.includes(x.id))) {
    if (a.routeId === routeId) continue;
    a.routeId = routeId;
    if (a.intervalWeeks) {
      a.anchorDate = anchor; a.idPrefix = `${a.id}~${anchor}`;
      db.visits = db.visits.filter((v) => !(v.agreementId === a.id && v.status === 'planlagt' && !v.manual && v.plannedDate >= todayIso));
      const nv = D.generateVisits(a, anchor, untilIso, db.visits.filter((v) => v.agreementId === a.id), db.closedDays); db.visits.push(...nv); visits += nv.length;
    }
    for (const v of db.visits) if (v.agreementId === a.id && v.status === 'planlagt' && v.manual && v.plannedDate >= todayIso) v.routeId = routeId;
    r.order = [...(r.order || []).filter((x) => x !== a.addressId), a.addressId];
    moved++;
  }
  audit(db, user.id, 'agreements.moveRoute', routeId, { n: moved, visits });
  return { moved, visits, anchor };
}

/** Sæt en adresse ind i rutens faste rækkefølge, hvor den giver mindst omvej (luftlinje). */
export function insertIntoRouteOrder(db, r, addressId) {
  const addrOf = (id) => db.addresses.find((a) => a.id === id);
  const dist = (x, y) => { const a = addrOf(x), b = addrOf(y); if (a?.lat == null || b?.lat == null) return 0; const dx = (a.lng - b.lng) * Math.cos(a.lat * Math.PI / 180), dy = a.lat - b.lat; return Math.hypot(dx, dy); };
  const o = (r.order || []).filter((x) => x !== addressId); let at = o.length, best = Infinity;
  for (let i = 0; i <= o.length; i++) { const c = (i ? dist(o[i - 1], addressId) : 0) + (i < o.length ? dist(addressId, o[i]) : 0) - (i && i < o.length ? dist(o[i - 1], o[i]) : 0); if (c < best) { best = c; at = i; } }
  o.splice(at, 0, addressId); r.order = o;
}
/**
 * Træk en kunde over i en anden rute i kalenderen.
 * permanent=false: kun dette besøg køres med ruten den dag. permanent=true: aftalen flyttes til ruten, og serien rykkes, så besøget lander på dagen.
 */
export function moveVisitToRoute(db, user, visitId, routeId, dateIso, permanent) {
  require_(user, 'visit.move');
  const v = db.visits.find((x) => x.id === visitId); if (!v) throw new Error('Besøg findes ikke');
  const r = db.routes.find((x) => x.id === routeId); if (!r) throw new Error('Ukendt rute');
  const a = db.agreements.find((x) => x.id === v.agreementId);
  if (!permanent || !a?.intervalWeeks) { moveVisit(db, user, visitId, dateIso, 'keep'); const nv = db.visits.find((x) => x.id === visitId); nv.routeId = routeId; audit(db, user.id, 'visit.moveRoute', visitId, { routeId, date: dateIso, permanent: false }); return nv; }
  const oldRoute = a.routeId;
  moveVisit(db, user, visitId, dateIso, 'shift');
  const a2 = db.agreements.find((x) => x.id === v.agreementId); a2.routeId = routeId;
  for (const x of db.visits) if (x.agreementId === a2.id && (x.status === 'planlagt' || x.status === 'udsat') && x.plannedDate >= dateIso) x.routeId = routeId;
  insertIntoRouteOrder(db, r, a2.addressId);
  const or = db.routes.find((x) => x.id === oldRoute);
  if (or?.order && !db.agreements.some((x) => x.routeId === or.id && x.addressId === a2.addressId)) or.order = or.order.filter((x) => x !== a2.addressId);
  audit(db, user.id, 'visit.moveRoute', visitId, { routeId, date: dateIso, permanent: true });
  return db.visits.find((x) => x.id === visitId);
}
/**
 * Ruteoptimering: flyt kunder til ny rute + ny dato (moves fra optimizer.runOptimizer).
 * Fremtidige planlagte (ikke-manuelle) besøg fra startIso fjernes og dannes igen ud fra den nye ankerdato.
 * Adressen sættes ind i den nye rutes faste rækkefølge der, hvor den giver mindst omvej (luftlinje).
 */
export function applyRouteMoves(db, user, moves, startIso, untilIso, routeAnchors = {}) {
  require_(user, 'agreement.edit');
  const addrOf = (id) => db.addresses.find((a) => a.id === id);
  const dist = (x, y) => { const a = addrOf(x), b = addrOf(y); if (a?.lat == null || b?.lat == null) return 0; const dx = (a.lng - b.lng) * Math.cos(a.lat * Math.PI / 180), dy = a.lat - b.lat; return Math.hypot(dx, dy); };
  let moved = 0, visits = 0;
  for (const m of moves) {
    const r = m.toRoute ? db.routes.find((x) => x.id === m.toRoute) : null; if (m.toRoute && !r) continue; // fri optimering: kun ny dato, ruten bygges bagefter
    const ags = db.agreements.filter((a) => m.agreementIds.includes(a.id)); if (!ags.length) continue;
    const oldRoute = ags[0].routeId;
    for (const a of ags) {
      const anchor = m.anchors[a.id]; if (!anchor) continue;
      // husk kundens oprindelige dato, så en senere optimering ikke kan flytte kunden længere end vinduet i alt
      // (hverdagsnormaliseret: en lørdagsrytme køres om mandagen – vinduet regnes fra den faktiske hverdag)
      const orig = a.optBase?.at === a.anchorDate ? a.optBase.orig : wkdayOf(a.anchorDate); a.optBase = { orig, at: anchor };
      if (r) a.routeId = r.id; a.anchorDate = anchor; a.idPrefix = `${a.id}~${anchor}`;
      db.visits = db.visits.filter((v) => !(v.agreementId === a.id && v.status === 'planlagt' && !v.manual && v.plannedDate >= startIso));
      const nv = D.generateVisits(a, startIso, untilIso, db.visits.filter((v) => v.agreementId === a.id), db.closedDays); db.visits.push(...nv); visits += nv.length;
      if (r) for (const v of db.visits) if (v.agreementId === a.id && v.manual && v.status === 'planlagt' && v.plannedDate >= startIso) v.routeId = r.id;
    }
    if (!r || oldRoute === r.id) { moved++; continue; } // samme rute, ny dato – rækkefølgen er uændret
    const o = (r.order || []).filter((x) => x !== m.addressId); let at = o.length, best = Infinity;
    for (let i = 0; i <= o.length; i++) { const c = (i ? dist(o[i - 1], m.addressId) : 0) + (i < o.length ? dist(m.addressId, o[i]) : 0) - (i && i < o.length ? dist(o[i - 1], o[i]) : 0); if (c < best) { best = c; at = i; } }
    o.splice(at, 0, m.addressId); r.order = o;
    const or = db.routes.find((x) => x.id === oldRoute);
    if (or?.order && !db.agreements.some((a) => a.routeId === or.id && a.addressId === m.addressId)) or.order = or.order.filter((x) => x !== m.addressId);
    moved++;
  }
  for (const [rid, d] of Object.entries(routeAnchors)) { const r = db.routes.find((x) => x.id === rid); if (r) { r.anchorDate = d; delete r.anchorUnknown; } }
  audit(db, user.id, 'routes.optimize', '-', { moved, visits, start: startIso, routes: Object.keys(routeAnchors).length });
  return { moved, visits };
}

/* --------- Fortryd optimering/rutebygning uden at miste nyere data (plan-delta) ---------
 * Ved Gennemfør gemmes kopien FØR og planlægningens tilstand lige EFTER (planState). Fortryd fører kun det tilbage, som
 * stadig står præcis som optimeringen efterlod det: aftalers rute/dato, ruter, planlagte besøg og dagsplaner. Er noget
 * ændret siden (af Jim, en medarbejder eller en anden enhed), bevares den nyere ændring og vises som konflikt.
 * Alt andet bevares altid: udførte/betalte/udsatte/aflyste besøg, nye kunder, aftaler og manuelle besøg, noter,
 * fakturaer, provision og indstillinger. En gang fra kopien planlægges ikke igen, hvis aftalen allerede har et bevaret
 * besøg inden for et halvt interval (den gang er håndteret), eller hvis aftalen er slettet/stoppet siden.
 * Uden efter-tilstand (kopier fra før denne version) antages, at intet er ændret siden.
 */
const AG_PLAN = ['routeId', 'anchorDate', 'optBase', 'idPrefix'];
const ROUTE_PLAN = ['name', 'intervalWeeks', 'anchorDate', 'anchorUnknown', 'order', 'employeeId'];
const VISIT_PLAN = ['plannedDate', 'routeId', 'rhythmDate', 'lvl'];
const cp = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, cp(o[k])]));
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const setFields = (to, from, keys) => { for (const k of keys) { if (from[k] === undefined) delete to[k]; else to[k] = cp(from[k]); } };
const isOpen = (v) => v.status === 'planlagt';
/** Planlægningens tilstand (gemmes lige efter Gennemfør/rutebygning). */
export function planState(db) {
  return { ag: Object.fromEntries(db.agreements.map((a) => [a.id, pick(a, AG_PLAN)])), rt: Object.fromEntries(db.routes.map((r) => [r.id, pick(r, ROUTE_PLAN)])),
    open: Object.fromEntries(db.visits.filter(isOpen).map((v) => [v.id, pick(v, VISIT_PLAN)])), dp: cp(db.dayPlans || {}) };
}
export function undoPlan(db, snap, user, todayIso, after = null) {
  require_(user, 'agreement.edit');
  const out = { agreements: 0, routes: 0, restored: 0, dropped: 0, keptDone: 0, skipped: [], conflicts: [] };
  const sAg = new Map(snap.agreements.map((a) => [a.id, a])); const sR = new Map(snap.routes.map((r) => [r.id, r])); const sV = new Map(snap.visits.map((v) => [v.id, v]));
  const unchanged = (map, id, cur, keys) => !after || (map[id] !== undefined && same(pick(cur, keys), map[id]));
  // 1) aftaler: kun dem, der står som optimeringen efterlod dem; de andre (og deres besøg) røres ikke
  const free = new Set();
  for (const a of db.agreements) { const s = sAg.get(a.id); if (!s) continue;
    if (!unchanged(after?.ag, a.id, a, AG_PLAN)) { out.conflicts.push({ kind: 'aftale', id: a.id }); continue; }
    setFields(a, s, AG_PLAN); free.add(a.id); out.agreements++; }
  for (const r of db.routes) { const s = sR.get(r.id); if (!s) continue;
    if (!unchanged(after?.rt, r.id, r, ROUTE_PLAN)) { out.conflicts.push({ kind: 'rute', id: r.id }); continue; }
    setFields(r, s, ROUTE_PLAN); out.routes++; }
  // 2) besøg
  const ags = new Map(db.agreements.map((a) => [a.id, a])); const visits = [];
  for (const v of db.visits) {
    const s = sV.get(v.id);
    if (!isOpen(v)) { visits.push(v); if (s && isOpen(s)) out.keptDone++; continue; } // fakta bevares altid
    if (v.agreementId && !free.has(v.agreementId) && sAg.has(v.agreementId)) { visits.push(v); continue; } // aftalen er ændret siden → dens plan røres ikke
    const untouched = unchanged(after?.open, v.id, v, VISIT_PLAN);
    if (s && isOpen(s)) { if (untouched) setFields(v, s, VISIT_PLAN); else out.conflicts.push({ kind: 'besøg', id: v.id }); visits.push(v); continue; }
    if (s) { visits.push(v); continue; }
    if (after?.open[v.id] !== undefined && !untouched) { out.conflicts.push({ kind: 'besøg', id: v.id }); visits.push(v); continue; } // optimeringens besøg, flyttet i hånden siden
    if (!v.manual && free.has(v.agreementId)) { out.dropped++; continue; } // dannet ud fra optimeringens datoer → erstattes af kopiens plan
    visits.push(v); // nyt manuelt besøg eller ny aftale siden kopien
  }
  const have = new Set(visits.map((v) => v.id));
  for (const s of snap.visits) {
    if (!isOpen(s) || have.has(s.id) || s.plannedDate < todayIso) continue;
    if (s.manual || !s.agreementId || !free.has(s.agreementId)) continue; // manuelle besøg slettes ikke af optimeringen; ændrede/slettede aftaler røres ikke
    const a = ags.get(s.agreementId); if (a.active === false) continue;
    const half = Math.max(1, Math.round(((a?.intervalWeeks || 0) * 7) / 2));
    const kept = visits.find((v) => v.agreementId === s.agreementId && (!isOpen(v) || !sV.has(v.id)) && Math.abs(D.diffDays(v.plannedDate, s.plannedDate)) <= half);
    if (kept) { out.skipped.push({ visitId: s.id, date: s.plannedDate, keptId: kept.id }); continue; }
    visits.push(cp(s)); have.add(s.id); out.restored++;
  }
  db.visits = visits;
  // 3) ruter, som aftalerne peger på igen, men som er slettet siden → genskabes; ruter oprettet siden, som intet bruger → fjernes
  for (const a of db.agreements) if (a.routeId && !db.routes.some((r) => r.id === a.routeId) && sR.has(a.routeId)) db.routes.push(cp(sR.get(a.routeId)));
  db.routes = db.routes.filter((r) => sR.has(r.id) || db.agreements.some((a) => a.routeId === r.id) || db.visits.some((v) => v.routeId === r.id));
  // 4) dagsplaner fra i dag: kun hvor dagens plan stadig er, som optimeringen efterlod den
  const days = new Set([...Object.keys(snap.dayPlans || {}), ...Object.keys(db.dayPlans || {})]);
  for (const d of days) { if (d < todayIso) continue; const cur = db.dayPlans?.[d];
    if (after && !same(cur, after.dp?.[d])) { if (!same(cur, snap.dayPlans?.[d])) out.conflicts.push({ kind: 'dagsplan', id: d }); continue; }
    if (snap.dayPlans?.[d]) (db.dayPlans ||= {})[d] = cp(snap.dayPlans[d]); else if (db.dayPlans) delete db.dayPlans[d]; }
  audit(db, user.id, 'routes.optimize.undoPlan', '-', { ...out, skipped: out.skipped.length, conflicts: out.conflicts.length });
  return out;
}

/** Fingeraftryk af det, en optimering bygger på. Ændrer det sig mellem beregning og Gennemfør (synk fra en anden enhed,
 *  et udført besøg, en ny lukkedag …), er forslaget beregnet på forældede data og må ikke gennemføres. */
export function planFingerprint(db, opts = {}) {
  const by = (xs) => xs.sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
  const { saMs, timeMs, seed, ...o } = opts; // beregningstid påvirker ikke, hvad forslaget bygger på
  return fnv(JSON.stringify([o,
    by(db.agreements.map((a) => [a.id, a.active, a.routeId, a.anchorDate, a.intervalWeeks, a.durationMin, a.addressId, a.seasonMonths, a.optBase])),
    by(db.visits.filter((v) => v.status === 'planlagt' || v.status === 'udsat').map((v) => [v.id, v.status, v.plannedDate, v.routeId, v.durationMin, v.manual, v.addressId, v.agreementId])),
    by(db.routes.map((r) => [r.id, r.anchorDate, r.intervalWeeks])), by(db.addresses.map((a) => [a.id, a.lat, a.lng])), [...(db.closedDays || [])].sort(),
  ]));
}

/**
 * Hent kunderne igen fra SkvizBiz: alt om kunder ryddes (kunder, adresser, aftaler, ruter, besøg, noter, SMS-log, fakturaer, dagsplaner),
 * men opsætningen bevares (medarbejdere og logins, indstillinger, e-conomic, Google, startadresse, skabeloner, lukkedage, auditlog).
 */
export function clearCustomerData(db, user) {
  require_(user, 'customer.edit');
  // noter skrevet i appen (fx af medarbejdere) findes ikke i SkvizBiz → gemmes og kobles på igen via kundenr. (ellers navn) efter importen
  const cust = new Map(db.customers.map((c) => [c.id, c])); const street = new Map(db.addresses.map((a) => [a.id, a.street]));
  const notes = (db.customerNotes || []).filter((x) => cust.has(x.customerId) || x.carryName).map((x) => (x.carryName ? x : { ...x, customerId: null, addressId: null,
    carryNo: cust.get(x.customerId).customerNo || cust.get(x.customerId).skvizbizId || null, carryName: cust.get(x.customerId).name, carryStreet: street.get(x.addressId) || null }));
  // OBS (særlig opmærksomhed) og "husk næste gang" findes heller ikke i SkvizBiz
  const no = (c) => c.customerNo || c.skvizbizId || null;
  const obs = [...db.addresses.filter((a) => a.obs && cust.has(a.customerId)).map((a) => ({ no: no(cust.get(a.customerId)), name: cust.get(a.customerId).name, street: a.street, obs: a.obs })),
    ...db.customers.filter((c) => c.rememberNext).map((c) => ({ no: no(c), name: c.name, rememberNext: c.rememberNext }))];
  db.settings.carryObs = [...(db.settings.carryObs || []), ...obs];
  const n = { customers: db.customers.length, visits: db.visits.length, routes: db.routes.length, notes: notes.length, obs: obs.length };
  for (const k of ['customers', 'addresses', 'agreements', 'routes', 'visits', 'invoiceLinks', 'smsMessages', 'imports']) db[k] = [];
  db.customerNotes = notes; db.dayPlans = {}; db.vdraft = {};
  db.settings.dblOk = (db.settings.dblOk || []).filter((k) => String(k).startsWith('s:')); db.settings.realData = true; // "Det er i orden" (kunde+opgaver) huskes
  audit(db, user.id, 'data.clearCustomers', '-', n);
  return n;
}

/**
 * Transportbåndets startdato ved import i en tom kalender: SkvizBiz' datoer tager allerede højde for en igangværende
 * ferie/helligdage, så båndet starter først efter den sidste lukkedag inden for de næste 3 uger (ellers i dag).
 */
export function freshShiftFrom(db, todayIso) {
  let last = null; for (let d = todayIso, i = 0; i < 21; d = D.addDays(d, 1), i++) if (D.weekday(d) < 5 && D.isClosedDay(d, db.closedDays || [])) last = d;
  return last ? D.nextWorkday(D.addDays(last, 1), db.closedDays || []) : todayIso;
}

/** Efter import: kobl gemte noter og OBS (clearCustomerData) på de nye kunder – kundenr. først, ellers entydigt navn. */
export function relinkCarriedNotes(db) {
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); let n = 0;
  const live = db.customers.filter((c) => !c.deleted);
  const find = (no, name) => { const byNo = no ? live.filter((c) => c.customerNo === no || c.skvizbizId === no) : []; const byName = live.filter((c) => norm(c.name) === norm(name));
    return byNo.length === 1 ? byNo[0] : byName.length === 1 ? byName[0] : null; };
  const addrOf = (c, street) => { const st = norm(String(street || '').split(',')[0]); return st ? db.addresses.find((a) => a.customerId === c.id && norm(a.street.split(',')[0]) === st) : null; };
  for (const x of db.customerNotes || []) {
    if (x.customerId || !x.carryName) continue;
    const c = find(x.carryNo, x.carryName); if (!c) continue;
    x.customerId = c.id; x.addressId = addrOf(c, x.carryStreet)?.id || null;
    delete x.carryNo; delete x.carryName; delete x.carryStreet; n++;
  }
  const left = [];
  for (const x of db.settings.carryObs || []) {
    const c = find(x.no, x.name); const a = c && (x.street ? addrOf(c, x.street) || db.addresses.find((y) => y.customerId === c.id) : null);
    if (!c || (x.obs && !a)) { left.push(x); continue; }
    if (x.obs && !String(a.obs || '').includes(x.obs)) a.obs = [a.obs, x.obs].filter(Boolean).join(' · ');
    if (x.rememberNext && !String(c.rememberNext || '').includes(x.rememberNext)) c.rememberNext = [c.rememberNext, x.rememberNext].filter(Boolean).join(' · ');
    n++;
  }
  if (left.length) db.settings.carryObs = left; else delete db.settings.carryObs;
  return n;
}

/** Slet en aftale: fremtidige planlagte besøg fjernes; udførte besøg (historik, provision, fakturaer) bevares. */
/** Slet en af kundens adresser. Aftaler flyttes til moveTo (med planlagte besøg) eller stoppes.
 * Har adressen historik (udførte besøg/fakturaer), arkiveres den i stedet for at blive fjernet. */
export function removeAddress(db, user, addressId, { moveTo = null, today }) {
  require_(user, 'agreement.edit');
  const a = db.addresses.find((x) => x.id === addressId); if (!a) throw new Error('Adressen findes ikke');
  const others = db.addresses.filter((x) => x.customerId === a.customerId && x.id !== a.id && !x.archived);
  if (!others.length) throw new Error('Kunden skal have mindst én adresse');
  const to = moveTo ? others.find((x) => x.id === moveTo) || null : null;
  const open = (v) => v.status === 'planlagt' || v.status === 'udsat';
  let moved = 0, stopped = 0, visitsMoved = 0;
  for (const g of db.agreements.filter((x) => x.addressId === a.id)) {
    if (to) { g.addressId = to.id; moved++; } else { deleteAgreement(db, user, g.id, today); stopped++; }
  }
  if (to) for (const v of db.visits) if (v.addressId === a.id && open(v)) { v.addressId = to.id; visitsMoved++; }
  db.visits = db.visits.filter((v) => !(v.addressId === a.id && open(v) && v.plannedDate >= today));
  for (const r of db.routes) if (r.order?.includes(a.id)) r.order = to && !r.order.includes(to.id) ? r.order.map((x) => (x === a.id ? to.id : x)) : r.order.filter((x) => x !== a.id);
  for (const n of db.customerNotes || []) if (n.addressId === a.id) n.addressId = (to || others[0]).id;
  const archived = db.visits.some((v) => v.addressId === a.id);
  if (archived) a.archived = true; else db.addresses = db.addresses.filter((x) => x.id !== a.id);
  audit(db, user.id, 'address.remove', a.id, { street: a.street, moveTo: to?.id || null, moved, stopped, visitsMoved, archived });
  return { moved, stopped, visitsMoved, archived };
}
export function deleteAgreement(db, user, agreementId, todayIso) {
  require_(user, 'agreement.edit');
  const a = db.agreements.find((x) => x.id === agreementId); if (!a) throw new Error('Aftalen findes ikke');
  const before = db.visits.length;
  db.visits = db.visits.filter((v) => !(v.agreementId === a.id && (v.status === 'planlagt' || v.status === 'udsat') && v.plannedDate >= todayIso));
  db.agreements = db.agreements.filter((x) => x.id !== a.id);
  const r = db.routes.find((x) => x.id === a.routeId);
  if (r?.order && !db.agreements.some((x) => x.routeId === r.id && x.addressId === a.addressId)) r.order = r.order.filter((x) => x !== a.addressId);
  audit(db, user.id, 'agreement.delete', a.id, { service: a.service, removedVisits: before - db.visits.length });
  return { removedVisits: before - db.visits.length };
}

/** Tekst på fakturaen for et besøg: aftalens fakturatekst (eller en anden af kundens aftaler, hvis opgaven er skiftet); ellers opgaven. */
export function invoiceTextFor(db, v) {
  const ag = db.agreements.find((a) => a.id === v.agreementId);
  if (ag && (!v.service || v.service === ag.service)) return ag.invoiceText || ag.service || v.service;
  const other = db.agreements.find((a) => a.customerId === v.customerId && a.service === v.service);
  return other?.invoiceText || v.service || ag?.invoiceText || '';
}

/* --------- Find og fjern en tekst i beskrivelser (fx "opkøb Bjergby") --------- */
const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Regex for en frase: ordene i rækkefølge, endelser tilladt (opkøb → opkøbt), op til 15 tegn imellem (fx "opkøbt fra"). */
export function phraseRegex(phrase) {
  const ws = String(phrase || '').trim().split(/\s+/).filter(Boolean).map(reEsc); if (!ws.length) return null;
  return new RegExp(`[\\s,;:/–-]*\\(?\\s*${ws.join('[\\p{L}\\d]*[^\\n]{0,15}?')}[\\p{L}\\d]*\\s*\\)?`, 'giu');
}
export function stripPhrase(text, re) {
  if (!text || !re) return text; re.lastIndex = 0; if (!re.test(text)) return text; re.lastIndex = 0;
  return text.replace(re, ' ').replace(/[ \t]{2,}/g, ' ').replace(/ +([,.;:])/g, '$1').replace(/^[\s,.;:–-]+|[\s,;:–-]+$/g, '').replace(/^[ \t,.;:–-]+|[ \t,;:–-]+$/gm, '');
}
const PHRASE_FIELDS = [['addresses', 'access', 'Beskrivelse'], ['addresses', 'obs', 'Særlig opmærksomhed'], ['customers', 'notes', 'Kundenote'], ['customers', 'rememberNext', 'Kun denne gang'],
  ['agreements', 'service', 'Opgave'], ['agreements', 'invoiceText', 'Fakturatekst'], ['customerNotes', 'text', 'Note']];
/** Alle steder frasen findes: [{col, id, field, label, customerId, before, after}] – ændrer intet. */
export function findPhrase(db, phrase) {
  const re = phraseRegex(phrase); if (!re) return []; const out = [];
  for (const [col, field, label] of PHRASE_FIELDS) for (const x of db[col] || []) { const t = x[field]; if (typeof t !== 'string' || !t) continue;
    const after = stripPhrase(t, re); if (after !== t) out.push({ col, id: x.id, field, label, customerId: col === 'customers' ? x.id : x.customerId, before: t, after }); }
  return out;
}
export function removePhrase(db, user, phrase, onlyIds) {
  require_(user, 'customer.edit'); const hits = findPhrase(db, phrase).filter((h) => !onlyIds || onlyIds.has(h.col + '/' + h.id + '/' + h.field));
  for (const h of hits) { const x = db[h.col].find((y) => y.id === h.id); if (x) x[h.field] = h.after; }
  audit(db, user.id, 'text.removePhrase', '-', { phrase, n: hits.length });
  return hits.length;
}

/* --------- Byg nye faste ruter ud fra kalenderen (efter ruteoptimering) ---------
 * Hver kunde hører til den "rutedag" hendes næste besøg ligger på: samme ugedag i samme uge af rytmen (4 uger for 4/8/12 …-ugers kunder).
 * Én rute pr. rutedag. Eksisterende ruter genbruges, hvor de fleste kunder kommer fra (navn og historik bevares); ellers ny rute med områdenavn.
 * Datoerne ændres ikke – kun hvilken rute kunderne står på, rutens rytme/dato og rækkefølge.
 */
const cityOf = (street) => ((String(street || '').match(/\b\d{4}\s+([^,]+)$/) || [])[1] || '').trim();
export function cycleFor(intervalWeeks) { const i = intervalWeeks; return i % 4 === 0 ? 4 : i % 2 === 0 ? 2 : i; }
const wkdayOf = (d) => { const w = D.weekday(d); return w === 5 ? D.addDays(d, 2) : w === 6 ? D.addDays(d, 1) : d; }; // lør/søn → mandag (som plannedFor)
export function planRoutesFromCalendar(db, { fromIso, excludeRouteIds = [], startPoint = null, defaultEmployeeId = null } = {}) {
  const excl = new Set([...excludeRouteIds, ...db.routes.filter(freeRoute).map((r) => r.id)]); const BASE = '2000-01-03';
  const addrOf = (id) => db.addresses.find((a) => a.id === id);
  const groups = new Map(); let untouched = 0;
  for (const a of db.agreements) {
    if (!a.active || !a.intervalWeeks || (a.routeId && excl.has(a.routeId))) continue; // også aftaler uden rute (fri optimering kan have flyttet dem)
    const v = db.visits.filter((x) => x.agreementId === a.id && !x.manual && (x.status === 'planlagt' || x.status === 'udsat') && x.plannedDate >= fromIso).sort((x, y) => (x.plannedDate < y.plannedDate ? -1 : 1))[0];
    if (!v) { untouched++; continue; }
    const rd = wkdayOf(v.rhythmDate); // den hverdag besøget faktisk køres (weekend-rytme → mandag), ikke en egen weekend-rute
    const C = cycleFor(a.intervalWeeks); const P = C * 7; const slot = ((D.diffDays(BASE, rd) % P) + P) % P;
    const k = C + '@' + slot; if (!groups.has(k)) groups.set(k, { key: k, C, anchor: rd, agreementIds: [], from: {} });
    const g = groups.get(k); g.agreementIds.push(a.id); if (rd < g.anchor) g.anchor = rd; if (a.routeId) g.from[a.routeId] = (g.from[a.routeId] || 0) + 1;
  }
  const list = [...groups.values()].sort((x, y) => (x.anchor < y.anchor ? -1 : x.anchor > y.anchor ? 1 : x.C - y.C));
  // genbrug ruter: størst overlap først
  const pairs = list.flatMap((g) => Object.entries(g.from).map(([rid, n]) => ({ g, rid, n }))).sort((x, y) => y.n - x.n);
  const usedR = new Set();
  for (const { g, rid, n } of pairs) { if (g.reuse || usedR.has(rid) || !db.routes.some((r) => r.id === rid)) continue; g.reuse = rid; g.keepName = n * 2 >= g.agreementIds.length; usedR.add(rid); }
  const taken = new Set(db.routes.filter((r) => excl.has(r.id) || list.some((g) => g.reuse === r.id && g.keepName)).map((r) => r.name));
  for (const g of list) {
    const ags = g.agreementIds.map((id) => db.agreements.find((a) => a.id === id));
    const addrIds = [...new Set(ags.map((a) => a.addressId))];
    const cnt = {}; for (const id of addrIds) { const c = cityOf(addrOf(id)?.street); if (c) cnt[c] = (cnt[c] || 0) + 1; }
    const top = Object.entries(cnt).sort((x, y) => y[1] - x[1]); g.towns = top.map(([c, n]) => `${c} (${n})`).join(', ');
    if (g.keepName) g.name = db.routes.find((r) => r.id === g.reuse).name;
    else { let base = top.length ? top[0][0] + (top[1] && top[1][1] * 4 >= addrIds.length ? '/' + top[1][0] : '') : 'Rute'; let nm = base, i = 2; while (taken.has(nm)) nm = `${base} ${i++}`; g.name = nm; }
    taken.add(g.name);
    const pts = addrIds.map((id) => ({ id, a: addrOf(id) })); const withLL = pts.filter((p) => p.a?.lat != null);
    g.order = [...localOptimal(withLL, (p) => p.a, startPoint), ...pts.filter((p) => p.a?.lat == null).map((p) => p.id)];
    const emp = {}; for (const a of ags) { const e = db.routes.find((r) => r.id === a.routeId)?.employeeId; if (e) emp[e] = (emp[e] || 0) + 1; }
    g.employeeId = g.reuse ? db.routes.find((r) => r.id === g.reuse).employeeId : defaultEmployeeId || Object.entries(emp).sort((x, y) => y[1] - x[1])[0]?.[0] || null;
    g.n = addrIds.length; g.min = ags.reduce((s, a) => s + (a.durationMin ?? 15), 0);
  }
  const involved = new Set(list.flatMap((g) => Object.keys(g.from)));
  const emptied = db.routes.filter((r) => involved.has(r.id) && !usedR.has(r.id)).map((r) => r.id);
  return { groups: list, untouched, emptied };
}
export function applyRouteRebuild(db, user, plan, todayIso) {
  require_(user, 'route.edit');
  const newIds = [];
  for (const g of plan.groups) {
    let r = g.reuse && db.routes.find((x) => x.id === g.reuse);
    if (!r) { r = { id: uid('r') }; db.routes.push(r); newIds.push(r.id); }
    Object.assign(r, { name: g.name, intervalWeeks: g.C, anchorDate: g.anchor, order: [...g.order], employeeId: g.employeeId ?? r.employeeId ?? null }); delete r.anchorUnknown;
    const ids = new Set(g.agreementIds);
    for (const a of db.agreements) if (ids.has(a.id)) a.routeId = r.id;
    for (const v of db.visits) if (ids.has(v.agreementId) && (v.status === 'planlagt' || v.status === 'udsat') && v.plannedDate >= todayIso) v.routeId = r.id;
  }
  audit(db, user.id, 'routes.rebuild', '-', { routes: plan.groups.length, created: newIds.length, emptied: plan.emptied.length });
  return { routes: plan.groups.length, created: newIds.length };
}

/* --------- Lønafregning: provision siden sidste afregning ---------
 * Hvert besøg stemples, når det afregnes (v.payroll = { run, at, amounts }). Næste afregning tager alle fakturerbare besøg,
 * der ikke er afregnet endnu (også sent registrerede), plus rettelser: er et afregnet besøg siden ændret (pris, ekstra opgaver,
 * aflyst, andet fordelingsforhold), kommer forskellen med som en rettelseslinje. Intet afregnes to gange.
 */
export function visitCommission(db, v) {
  if (!D.isBillable(v) || !v.completion) return {};
  const rate = (id) => db.employees.find((e) => e.id === id)?.commissionRate ?? db.settings.commissionRate ?? 0;
  const base = D.visitTotal(v) * (db.settings.commissionInclVat ? 1.25 : 1); const out = {};
  const split = v.split?.length ? v.split : [{ employeeId: v.completion.by, pct: rate(v.completion.by) * 100 }];
  for (const sp of split) { if (!sp.pct || !sp.employeeId) continue; const o = (out[sp.employeeId] ||= { base: 0, com: 0, pct: 0 }); o.base += base; o.com += base * sp.pct / 100; o.pct += sp.pct; }
  for (const k in out) { out[k].base = Math.round(out[k].base * 100) / 100; out[k].com = Math.round(out[k].com * 100) / 100; }
  return out;
}
export function payrollPending(db, toIso) {
  const from = db.settings.payrollFrom || '0000'; const lines = [];
  for (const v of db.visits) {
    const d = v.completion?.at?.slice(0, 10); const cur = visitCommission(db, v);
    if (!v.payroll) { if (!d || d < from || d > toIso) continue; for (const [e, x] of Object.entries(cur)) lines.push({ visitId: v.id, e, base: x.base, com: x.com, pct: x.pct, kind: 'ny', date: d }); continue; }
    const prev = v.payroll.amounts || {};
    for (const e of new Set([...Object.keys(cur), ...Object.keys(prev)])) { const db_ = Math.round(((cur[e]?.base || 0) - (prev[e]?.base || 0)) * 100) / 100; const dc = Math.round(((cur[e]?.com || 0) - (prev[e]?.com || 0)) * 100) / 100;
      if (Math.abs(dc) >= 0.01) lines.push({ visitId: v.id, e, base: db_, com: dc, pct: cur[e]?.pct || 0, kind: 'rettelse', date: d || v.payroll.at.slice(0, 10) }); }
  }
  return lines;
}
export function payrollTotals(lines) {
  const t = {}; for (const l of lines) { const o = (t[l.e] ||= { n: 0, base: 0, com: 0, fix: 0 }); if (l.kind === 'ny') o.n++; else o.fix += l.com; o.base += l.base; o.com += l.com; }
  for (const k in t) for (const f of ['base', 'com', 'fix']) t[k][f] = Math.round(t[k][f] * 100) / 100;
  return t;
}
export function settlePayroll(db, user, toIso) {
  require_(user, 'economy.view');
  const lines = payrollPending(db, toIso); if (!lines.length) throw new Error('Intet at afregne');
  const run = { run: uid('pay'), at: now(), to: toIso, by: user.id };
  // stemplet ligger på besøgene (ingen ny posttype) – tidligere stempler gemmes i payrollHist, så historikken kan genskabes
  for (const id of new Set(lines.map((l) => l.visitId))) { const v = db.visits.find((x) => x.id === id); if (v.payroll) (v.payrollHist ||= []).push(v.payroll); v.payroll = { ...run, amounts: visitCommission(db, v) }; }
  audit(db, user.id, 'payroll.settle', run.run, { to: toIso, lines: lines.length });
  return { id: run.run, at: run.at, to: toIso, lines, totals: payrollTotals(lines) };
}
/** Tidligere afregninger, genskabt fra stemplerne på besøgene (nyeste først). */
export function payrollRuns(db) {
  const runs = new Map();
  for (const v of db.visits) { const st = [...(v.payrollHist || []), ...(v.payroll ? [v.payroll] : [])]; let prev = {};
    for (const e of st) { const r = runs.get(e.run) || { id: e.run, at: e.at, to: e.to, lines: [] }; runs.set(e.run, r);
      for (const k of new Set([...Object.keys(e.amounts || {}), ...Object.keys(prev)])) { const c = Math.round(((e.amounts?.[k]?.com || 0) - (prev[k]?.com || 0)) * 100) / 100; if (Math.abs(c) < 0.01) continue;
        r.lines.push({ visitId: v.id, e: k, base: Math.round(((e.amounts?.[k]?.base || 0) - (prev[k]?.base || 0)) * 100) / 100, com: c, pct: e.amounts?.[k]?.pct || 0, kind: Object.keys(prev).length ? 'rettelse' : 'ny', date: v.completion?.at?.slice(0, 10) || e.at.slice(0, 10) }); }
      prev = e.amounts || {}; } }
  return [...runs.values()].map((r) => ({ ...r, totals: payrollTotals(r.lines) })).sort((a, b) => (a.at < b.at ? 1 : -1));
}

/* --------- Helligdage: transportbånd (se domain.plannedFor) ---------
 * Planlagte besøg (ikke manuelle, ikke flyttet i hånden) får deres dato beregnet ud fra rytmen igen –
 * kaldes når lukkedage ændres eller ved opstart. Idempotent: ændrer kun det, der ikke allerede passer.
 */
/* --------- Ekstraopgaver --------- */
/**
 * Fast ydelse oprettet fra ruten: en ny aftale på samme adresse og rute. mode 'hver' = samme rytme og sæson som besøgets aftale,
 * 'interval' = hver `weeks`. uge regnet fra dette besøg. Første gang er næste omgang – i dag faktureres den som ekstraopgave på besøget.
 */
export function addFixedExtra(db, user, visit, { text, price, min = 0, mode = 'hver', weeks = 0 }, todayIso, horizonDays = 120) {
  const closed = db.closedDays || []; const parent = db.agreements.find((a) => a.id === visit.agreementId);
  const r = visit.rhythmDate || D.rhythmFor(visit.plannedDate, closed);
  const iw = mode === 'hver' ? (parent?.intervalWeeks || db.routes.find((x) => x.id === visit.routeId)?.intervalWeeks || 4) : Math.max(1, Number(weeks) || 4);
  const ag = { id: uid('ag'), customerId: visit.customerId, addressId: visit.addressId, routeId: parent?.routeId ?? visit.routeId ?? null, service: String(text || '').trim(), invoiceText: '',
    price: Number(price) || 0, intervalWeeks: iw, durationMin: Math.max(0, Math.round(Number(min) || 0)), anchorDate: D.addDays(r, iw * 7),
    seasonMonths: mode === 'hver' ? [...(parent?.seasonMonths || [])] : [], active: true, fromVisit: visit.id };
  db.agreements.push(ag);
  db.visits.push(...D.generateVisits(ag, ag.anchorDate, D.addDays(todayIso, horizonDays), [], closed));
  audit(db, user.id, 'agreement.fixedExtra', ag.id, { visit: visit.id, mode, intervalWeeks: iw, price: ag.price });
  return ag;
}
/** Fortryd en fast ydelse: aftalen stoppes, og dens kommende planlagte besøg fjernes. */
export function removeFixedExtra(db, user, agreementId, todayIso) {
  const ag = db.agreements.find((a) => a.id === agreementId); if (!ag) return 0;
  ag.active = false; const n = db.visits.length;
  db.visits = db.visits.filter((v) => !(v.agreementId === ag.id && v.status === 'planlagt' && v.plannedDate >= todayIso));
  audit(db, user.id, 'agreement.fixedExtraUndo', ag.id); return n - db.visits.length;
}
/** Forslag til ekstraopgaver: kundens egne (seneste pris/tid) og dem, der ofte bruges hos andre kunder. */
export function extraSuggestions(db, customerId, max = 8) {
  const all = []; for (const v of db.visits) for (const x of v.extras || []) if (x?.text?.trim()) all.push({ x, v, at: (v.completion?.at || v.plannedDate || '').slice(0, 10) });
  all.sort((a, b) => b.at.localeCompare(a.at));
  const key = (t) => t.trim().toLowerCase().replace(/\s+/g, ' '); const item = (x, at) => ({ text: x.text.trim(), price: Number(x.price) || 0, min: Number(x.min) || 0, at, n: 1 });
  const own = new Map(); for (const { x, v, at } of all) if (v.customerId === customerId && !own.has(key(x.text))) own.set(key(x.text), item(x, at));
  const common = new Map(); for (const { x, at } of all) { const k = key(x.text); if (own.has(k)) continue; const c = common.get(k); if (c) c.n++; else common.set(k, item(x, at)); }
  return { own: [...own.values()].slice(0, max), common: [...common.values()].filter((c) => c.n >= 2).sort((a, b) => b.n - a.n).slice(0, max) };
}

/** Fri rute (fx Tagrenderens – udføres af en anden): påvirkes ikke af optimering, udjævning, helligdagsflytning eller ruteopbygning. */
export const freeRoute = (r) => !!r && (r.free ?? /tagrende/i.test(r.name || ''));
const movableVisit = (v) => v.status === 'planlagt' && !v.manual && v.rhythmDate && !(v.history || []).some((h) => h.action === 'flyttet'); // flyttet i hånden – rør ikke
const nextOpen = (d, closed) => D.nextWorkday(D.addDays(d, 1), closed);
const addOpen = (d, n, closed) => { let x = d; for (let i = 0; i < n; i++) x = nextOpen(x, closed); return x; };
const openBetween = (a, b, closed) => { let n = 0; for (let x = a; x < b && n < 400; x = nextOpen(x, closed)) n++; return n; };
/** Første dag, fulde dage må udjævnes fra: i dag og næste arbejdsdag ligger fast (SMS er sendt, dagen er planlagt). */
export const levelFrom = (todayIso, closed = []) => nextOpen(nextOpen(todayIso, closed), closed);
/**
 * Planlagt dato = rytmedato → transportbånd for helligdage → + v.lvl åbne dage (udjævning af fulde dage).
 * level = { capMin, start, isOther, factor, stopMin }: fulde dage udjævnes (se levelDays); null = ingen udjævning.
 */
export function replanHolidays(db, todayIso, level = null) {
  let n = 0; const closed = db.closedDays || []; const from = levelFrom(todayIso, closed);
  const free = new Set(db.routes.filter(freeRoute).map((r) => r.id));
  for (const v of db.visits) {
    if (!movableVisit(v) || v.plannedDate < todayIso || free.has(v.routeId)) continue; // fri rute: datoerne sættes frit
    const b = D.plannedFor(v.rhythmDate, closed);
    if (!level && v.lvl && v.plannedDate >= from) delete v.lvl; // udjævning slået fra
    if (level?.fromIso && v.lvl && b < level.fromIso && b >= from) delete v.lvl; // skulle have været kørt før startdatoen: som planlagt
    const p = addOpen(b, v.lvl || 0, closed); if (p !== v.plannedDate) { v.plannedDate = p; n++; }
  }
  if (level) n += levelDays(db, todayIso, level);
  return n;
}
const levelSig = new WeakMap();
/**
 * Fulde dage (transportbånd med kapacitet): er der mere end capMin minutter på en dag (arbejde + skønnet kørsel fra og til start),
 * rykkes slutningen af dagens tur til næste arbejdsdag. Den dag kører først resten fra i går, derefter sin egen rute – og er den så
 * for fuld, rykkes dens slutning videre. Planen skubbes, til der er luft, og har så indhentet sig selv. Rytmen ændres ikke:
 * næste gang kommer kunden på sin normale dag. Besøg, der er flyttet i hånden, og besøg i dag/i morgen ligger fast (men tæller med).
 */
export function levelDays(db, todayIso, { capMin = 540, start = null, isOther = () => false, factor = 1, stopMin = 0, maxSlide = 5, tol = 15, fromIso = null } = {}) {
  const closed = db.closedDays || []; let from = levelFrom(todayIso, closed); if (fromIso && fromIso > from) from = D.nextWorkday(fromIso, closed); // først fra en valgt dato
  const free = new Set(db.routes.filter(freeRoute).map((r) => r.id));
  const live = db.visits.filter((v) => v.plannedDate >= from && v.status !== 'aflyst' && v.status !== 'forgaeves' && !isOther(v) && !free.has(v.routeId));
  const mov = live.filter(movableVisit); const fixed = live.filter((v) => !movableVisit(v));
  // samme input → samme resultat; spring beregningen over, når intet er ændret (kører ved hver visning)
  const sigOf = () => [from, capMin, factor, stopMin, start?.lat, start?.lng, closed.join(), db.routes.map((r) => r.id + ':' + (r.order || []).join(',')).join(';'),
    mov.map((v) => `${v.id}@${v.rhythmDate}>${v.plannedDate}:${v.durationMin}:${v.addressId}:${v.routeId}`).join(), fixed.map((v) => `${v.id}@${v.plannedDate}:${v.durationMin}:${v.addressId}`).join()].join('|');
  if (levelSig.get(db) === sigOf()) return 0;
  const addr = new Map(db.addresses.map((a) => [a.id, a])); const A = (v) => addr.get(v.addressId) || {};
  const leg = (a, b) => { const k = km(a, b); return k == null ? 0 : (k * 1.3) / 50 * 60 * factor; };
  const base = (v) => { const b = D.plannedFor(v.rhythmDate, closed); return b < from ? from : b; };
  const byBase = new Map(); for (const v of mov) { const b = base(v); if (!byBase.has(b)) byBase.set(b, []); byBase.get(b).push(v); }
  const fixedBy = new Map(); for (const v of fixed) { if (!fixedBy.has(v.plannedDate)) fixedBy.set(v.plannedDate, []); fixedBy.get(v.plannedDate).push(v); }
  const last = [...byBase.keys()].sort().pop(); const out = new Map(); let backlog = [];
  for (let d = from, g = 0; last && (d <= last || backlog.length) && g < 800; d = nextOpen(d, closed), g++) {
    const own = byBase.get(d) || []; const byId = new Map(own.map((v) => [v.id, v]));
    const queue = [...backlog, ...routeOrderBest(own, db.routes, A, start).map((id) => byId.get(id))];
    const groups = []; for (const v of queue) { const gl = groups[groups.length - 1]; if (gl && gl[0].addressId === v.addressId) gl.push(v); else groups.push([v]); }
    // dagens tur bygges op ved billigste indsættelse (som kalenderens skøn: bedste rækkefølge, ikke nødvendigvis rutens)
    let work = 0, drive = 0; const tour = []; const seen = new Set();
    const ins = (a) => { if (a.lat == null) return { c: 0, at: tour.length }; let best = Infinity, at = 0; for (let k = 0; k <= tour.length; k++) { const p = k ? tour[k - 1] : start, q = k < tour.length ? tour[k] : start; const c = leg(p, a) + leg(a, q) - leg(p, q); if (c < best) { best = c; at = k; } } return { c: best, at }; };
    const stop = (vs) => { const a = A(vs[0]); const w = vs.reduce((s, v) => s + (v.durationMin ?? 15), 0) + (seen.has(vs[0].addressId) ? 0 : stopMin); return { a, w, ...ins(a) }; };
    const put = (vs, x) => { work += x.w; drive += x.c; if (x.a.lat != null) tour.splice(x.at, 0, x.a); seen.add(vs[0].addressId); };
    const fx = fixedBy.get(d) || [];
    for (const v of fx) put([v], stop([v]));
    let i = 0;
    for (; i < groups.length; i++) {
      const gs = groups[i]; const x = stop(gs); const tot = work + x.w + drive + x.c;
      const forced = gs.some((v) => openBetween(base(v), d, closed) >= maxSlide); // ingen kunde skubbes mere end maxSlide dage
      if (tot > capMin + tol && !forced && (i > 0 || fx.length)) break; // et kvarter over er i orden (ellers skubbes en hel uge for småting); en tom dag tager altid mindst ét stop
      for (const v of gs) out.set(v, d); put(gs, x);
    }
    backlog = groups.slice(i).flat();
  }
  let n = 0;
  for (const [v, d] of out) { const k = openBetween(D.plannedFor(v.rhythmDate, closed), d, closed); if (k) v.lvl = k; else delete v.lvl; if (v.plannedDate !== d) { v.plannedDate = d; n++; } }
  levelSig.set(db, sigOf()); return n; // tilstanden efter udjævningen – næste visning springer beregningen over, til noget ændres
}
/** Perioder med lukkede hverdage (til visning). */
export function holidayPeriods(db, fromIso, toIso) {
  const isWk = (d) => D.weekday(d) < 5; const days = []; for (let d = fromIso; d <= toIso; d = D.addDays(d, 1)) if (isWk(d) && D.isClosedDay(d, db.closedDays || [])) days.push(d);
  const out = []; for (const d of days) { const p = out[out.length - 1]; if (p && D.diffDays(p.days[p.days.length - 1], d) <= 7) p.days.push(d); else out.push({ days: [d] }); }
  return out.map((p) => ({ start: p.days[0], end: p.days[p.days.length - 1], days: p.days, n: p.days.length }));
}

/**
 * Skift fra prøveregnskab til det rigtige regnskab (ny aftale i e-conomic):
 * gamle fakturaer arkiveres (vises ikke, ingen betalingsstatus), kundernes e-conomic-numre glemmes (oprettes igen i det nye regnskab),
 * opsætningen skal vælges igen, og automatisk fakturering starter først, når den slås til igen – fra det tidspunkt (skæringsdato).
 */
export function switchEconomicAgreement(db, user, agreementNumber) {
  require_(user, 'invoice.book');
  const cfg = (db.settings.economic ||= {}); const old = cfg.agreementNumber || 'prøveregnskab';
  let links = 0, custs = 0;
  for (const l of db.invoiceLinks) if (!l.archived) { l.archived = true; l.archivedFrom = old; links++; }
  for (const c of db.customers) if (c.economicNumber || c.economicSynced) { delete c.economicNumber; delete c.economicSynced; custs++; }
  for (const k of ['layout', 'paymentTerms', 'vatZone', 'customerGroup', 'product', 'journal', 'cashAccount', 'autoFrom', 'invoiceFrom', 'termByDays']) cfg[k] = null;
  cfg.enabled = false; cfg.agreementNumber = String(agreementNumber); cfg.setInvoiceFrom = true;
  audit(db, user.id, 'economic.switchAgreement', String(agreementNumber), { from: old, links, customers: custs });
  return { links, customers: custs };
}
