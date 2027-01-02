// Integrationsadaptere. Prototypen bruger KUN mocks – ingen rigtige fakturaer eller SMS.
// I produktion ligger de rigtige adaptere på serveren (nøgler må aldrig i browseren).
// Grænsefladerne her er de kontrakter resten af appen kender; udbydere kan skiftes uden ændringer andre steder.

/** Samme kundenavn? Store/små bogstaver og ekstra mellemrum ignoreres. */
const normName = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
export const sameName = (a, b) => normName(a) === normName(b);

/**
 * AccountingProvider
 *  findCustomer({ number, name }) -> { byNumber, sameName[] }   (læser kun)
 *  createCustomer(customer, { number }) -> { externalId }        (kun nye kunder)
 *  patchCustomer(number, { changes, expect })                    (kun viste felter, efter udtrykkeligt valg)
 *  createDraftInvoice({ idempotencyKey, customerExternalId, lines[] }) -> { draftNumber }
 *  bookInvoice(draftNumber) -> { invoiceNumber }
 *  getInvoiceStatus(invoiceNumber) -> { status: 'åben'|'betalt'|'forfalden', remainder }
 *
 * Rigtig e-conomic-adapter (SKAL VERIFICERES mod aktuel dokumentation før brug):
 *  - Auth via headers X-AppSecretToken + X-AgreementGrantToken (kun server-side).
 *  - REST: /customers, /invoices/drafts, /invoices/booked. e-conomic opfordrer til de nyere
 *    versionerede OpenAPI-API'er; legacy REST er i "feature freeze" (iflg. sekundær kilde, 2026).
 *  - Idempotens: e-conomic er ikke antaget at understøtte idempotensnøgler → vi låser lokalt
 *    (InvoiceLink oprettes FØR kaldet) og slår op på 'references.other' = idempotensnøgle ved genforsøg.
 */
export class MockEconomic {
  constructor(state) { this.s = state; this.s.customers ||= {}; this.s.drafts ||= {}; this.s.booked ||= {}; this.s.byKey ||= {}; this.s.seq ||= { cust: 1000, draft: 1, inv: 20260001 }; this.failNext = 0; }
  async _net() { await new Promise((r) => setTimeout(r, 150)); if (this.failNext > 0) { this.failNext--; throw new Error('Mock: timeout mod e-conomic'); } }
  async findCustomer({ number, name }) {
    await this._net(); const all = Object.values(this.s.customers); const byNumber = all.find((x) => x.number === number) || null;
    const pick = (x) => x && { customerNumber: x.number, name: x.name, email: x.email };
    return { byNumber: pick(byNumber), sameName: all.filter((x) => x !== byNumber && sameName(x.name, name)).map(pick) };
  }
  async createCustomer(c, { number } = {}) {
    await this._net();
    if (number && this.s.customers[number]) throw new Error('Mock: kundenummeret er optaget');
    while (!number && this.s.customers[++this.s.seq.cust]); const n = number || this.s.seq.cust;
    this.s.customers[n] = { number: n, localId: c.id, name: c.name, email: c.email || '' }; return { externalId: n };
  }
  async patchCustomer(number, { changes }) { await this._net(); const x = this.s.customers[number]; if (!x) throw new Error('Mock: kunden findes ikke'); Object.assign(x, changes); }
  async createDraftInvoice({ idempotencyKey, customerExternalId, lines, customer }) {
    // Genforsøg med samme nøgle returnerer den eksisterende kladde (simulerer opslag på reference).
    if (this.s.byKey[idempotencyKey]) return { draftNumber: this.s.byKey[idempotencyKey], reused: true };
    await this._net();
    const draftNumber = this.s.seq.draft++;
    this.s.drafts[draftNumber] = { draftNumber, customerExternalId, lines, idempotencyKey, vatFree: customer?.vatLiable === false };
    this.s.byKey[idempotencyKey] = draftNumber;
    return { draftNumber };
  }
  async bookInvoice(draftNumber) {
    await this._net();
    const d = this.s.drafts[draftNumber];
    if (!d) { const b = Object.values(this.s.booked).find((x) => x.draftNumber === draftNumber); if (b) return { invoiceNumber: b.invoiceNumber, reused: true }; throw new Error('Kladde findes ikke'); }
    const invoiceNumber = this.s.seq.inv++;
    const total = d.lines.reduce((s, l) => s + l.unitNetPrice * l.quantity, 0);
    this.s.booked[invoiceNumber] = { invoiceNumber, draftNumber, total, gross: d.vatFree ? total : Math.round(total * 125) / 100, paid: 0 };
    delete this.s.drafts[draftNumber];
    return { invoiceNumber };
  }
  async getInvoiceStatus(invoiceNumber) {
    await this._net();
    const b = this.s.booked[invoiceNumber]; if (!b) throw new Error('Ukendt faktura');
    const remainder = Math.round((b.gross - b.paid) * 100) / 100;
    return { status: remainder <= 0 ? 'betalt' : 'åben', remainder, gross: b.gross };
  }
  /** Kun demo: simuler at kunden betaler (sker i virkeligheden i bank/e-conomic). */
  simulatePayment(invoiceNumber) { const b = this.s.booked[invoiceNumber]; if (b) b.paid = b.gross; }
}

const fnv = (str) => { let h = 0x811c9dc5; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36); };
/** Fakturaadresse ud fra kundens første adresse ("Vej 4, 9870 Sindal"). */
export function splitAddress(street = '') {
  const m = String(street).match(/^(.*?),\s*(\d{4})\s+(.+)$/);
  return m ? { address: m[1].trim(), zip: m[2], city: m[3].trim() } : { address: String(street).trim() };
}

/**
 * Rigtig e-conomic via serverfunktionen i Supabase. Samme grænseflade som MockEconomic (+ opslag).
 *   call(op, params) → serverfunktionen; cfg = db.settings.economic (layout, betalingsbetingelse, momszone, vare …)
 */
/** Sendes med hvert kald: 164 sender aftalenummeret med, 165 kender "saml, til egen adresse er taget". Serverfunktionen afviser ældre apps helt, også forbindelsestesten, som de bruger, før de rører databasens lås. */
export const ECO_APP = 165;
/** EAN uden mellemrum, når det er præcis 13 cifre – ellers null. Et ugyldigt EAN sendes aldrig; det afkortes ikke til noget andet (#160). */
export const cleanEan = (v) => { const t = String(v ?? '').replace(/\s+/g, ''); return /^\d{13}$/.test(t) ? t : null; };
/** Præcis de kontaktoplysninger, der sendes. Forhåndsvisningen (customerDiff) bruger de samme, så det viste er det sendte. Længderne er serverfunktionens (contactBody). */
export function customerPayload(c, address) {
  const t = (v, max) => (v == null ? undefined : String(v).trim().slice(0, max));
  return { name: t(c.name, 255), address: t(address?.address, 510), zip: t(address?.zip, 30), city: t(address?.city, 50), email: t(c.email, 255), mobilePhone: t(c.phone, 50), phone: t(c.landline, 255), cvr: t(c.cvr, 40), ean: cleanEan(c.ean) ?? undefined };
}
export class EconomicApi {
  /** lock (kun med fælles database): { call(fn, args) → databasens låsefunktioner, visit(id) → besøget, som det står på serveren } */
  constructor(call, cfg, lock = null) {
    // hvert kald bærer aftalenummeret på det regnskab, appen er bekræftet til. Serveren afviser alt, når nøglen hører til et andet (eller appen er ældre og ikke sender det)
    // Nummeret fastlåses, når objektet laves: skifter opsætningen undervejs (synk), stopper handlingen i stedet for at sende gamle data med et nyt nummer eller mærke et svar forkert
    this.cfg = cfg || {}; const start = this.cfg.confirmedAgreement ?? null; Object.defineProperty(this, 'agreement', { value: start, enumerable: true });
    this.call = async (op, p = {}) => {
      if (op === 'ping' || op === 'options') return call(op, { ...p, app: ECO_APP });
      if ((this.cfg.confirmedAgreement ?? null) !== start) throw new Error('e-conomic-opsætningen blev ændret undervejs – prøv igen. Intet mere er sendt');
      return call(op, { ...p, app: ECO_APP, agreement: start }); }; this.real = true; this.lock = lock; }
  ping() { return this.call('ping'); }
  options() { return this.call('options'); }
  /** Betalingsbetingelse i e-conomic for en kunde: kundens antal dage (fra SkvizBiz) → valgt betingelse; ellers standard. */
  termFor(c) { return (c && this.cfg.termByDays?.[String(c.paymentDays ?? 8)]) || this.cfg.paymentTerms; }
  /** Momszone: momsfri kunder får deres egen. Er den ikke valgt, oprettes intet (ellers fik de moms). */
  zoneFor(c) { if (c?.vatLiable !== false) return this.cfg.vatZone; const z = this.cfg.vatZoneFree;
    if (!z || String(z) === String(this.cfg.vatZone)) throw new Error('Kunden er momsfri – vælg først en momszone til momsfri kunder under Admin → e-conomic'); return z; }
  /** Kundekobling (#111 fare 10/11). Ældre serverfunktion uden handlingerne → fejl: den gamle upsertCustomer overskriver kunder og laver dubletter, så den bruges aldrig. */
  async customerCall(op, p) { try { return await this.call(op, p); } catch (e) { if (/Ukendt handling/.test(e.message)) throw new Error('Læg den nye serverfunktion "economic" i Supabase, før nye kunder kan faktureres'); throw e; } }
  customerData(c, address) { return { id: c.id, customerNo: c.customerNo, ...customerPayload(c, address) }; }
  findCustomer({ number, name }) { return this.customerCall('findCustomer', { number: number || null, name }); }
  async createCustomer(c, { address, number } = {}) {
    const r = await this.customerCall('createCustomer', { number: number || null, customer: this.customerData(c, address), settings: { ...this.cfg, paymentTerms: this.termFor(c), vatZone: this.zoneFor(c) } });
    return { externalId: r.customerNumber };
  }
/** Ret kun `changes`, og kun hvis e-conomic stadig har `expect`. Ældre serverfunktion → fejl: dens updateCustomer overskriver også felter, der ikke er vist. */
  async patchCustomer(number, { changes, expect }) {
    try { return await this.call('patchCustomer', { number, changes, expect }); } catch (e) { if (/Ukendt handling/.test(e.message)) throw new Error('Intet er sendt. Læg den nye serverfunktion "economic" i Supabase, før kunder kan rettes i e-conomic'); throw e; }
  }
  /** Serveren reserverer besøgene først (#118 valg B). Svaret er en kladde, en allerede bogført faktura eller { state: busy | conflict | released | mismatch }. */
  async createDraftInvoice({ customerExternalId, lines, reference, recipient, date, heading, customer, visitIds }) {
    const body = { customerNumber: customerExternalId, lines: lines.map((l) => ({ ...l, productNumber: l.productNumber || this.cfg.product })), reference, recipient, date, heading, settings: { ...this.cfg, paymentTerms: this.termFor(customer), vatZone: this.zoneFor(customer) } };
    // samme indhold → samme nøgle (e-conomic afviser dubletter i 1 time); ændret indhold (fx rettet opsætning) → ny nøgle
    return this.lockCall('createInvoiceDraft', { ...body, visitIds, knowsFound: true, idem: 'draft:' + reference + ':' + fnv(JSON.stringify(body)) });
  }
  /** Ældre serverfunktion uden lås → fejl. Der oprettes aldrig en kladde uden reservation. */
  async lockCall(op, p) { try { return await this.call(op, p); } catch (e) { if (/Ukendt handling/.test(e.message)) throw new Error('Læg den nye serverfunktion "economic" i Supabase – låsen mod dobbeltfakturering mangler'); throw e; } }
  /** Frigiv en references besøg på serveren. { released, reason } | { state: busy | exists | missing } */
  releaseReference(reference, reason) { return this.lockCall('releaseReference', { reference, reason }); }
  async bookInvoice(draftNumber, { sendBy, reference } = {}) {
    const r = await this.call('book', { draftNumber, sendBy, idem: 'book:' + reference });
    if (r.alreadyBooked) { const f = await this.call('findBooked', { reference }); if (f?.ambiguous) throw new Error(`${f.ambiguous} bogførte fakturaer har referencen ${reference} – kontrollér i e-conomic`); if (!f) throw new Error('Kladden findes ikke længere, og ingen bogført faktura har referencen ' + reference); return { invoiceNumber: f.invoiceNumber, gross: f.gross, net: f.net, vatZone: f.vatZone, recovered: true }; }
    return { invoiceNumber: r.invoiceNumber, gross: r.gross };
  }
  findBooked(reference) { return this.call('findBooked', { reference }); }
  /** Ældre serverfunktion uden findDraft ("Ukendt handling") → { unsupported } – IKKE bevis for, at kladden mangler (#117 R2). */
  async findDraft(reference) { try { return await this.call('findDraft', { reference }); } catch (e) { if (/Ukendt handling/.test(e.message)) return { unsupported: true }; throw e; } }
  async getStatuses(numbers) { return this.call('status', { numbers }); }
  async getInvoiceStatus(n) { const s = (await this.getStatuses([n]))[n]; if (s?.error) throw new Error(s.error); return { status: s.remainder <= 0 ? 'betalt' : s.remainder < s.gross ? 'delvis' : 'åben', remainder: s.remainder, gross: s.gross }; }
}

/**
 * SmsProvider
 *  send({ to, text, clientRef }) -> { providerId, status }
 *  parseInbound(httpRequest) -> { providerId, from, text, at }   (verificér signatur!)
 *  parseStatus(httpRequest)  -> { providerId, status }
 *
 * Kandidat: GatewayAPI (dansk, EU) med lejet dansk nummer → kunden kan svare direkte.
 *  Afsender = nummer (ikke firmanavn), firmanavn skrives i teksten. Priser SKAL VERIFICERES.
 */
export class MockSms {
  constructor(state) { this.s = state; this.s.seq ||= 1; this.s.sentRefs ||= {}; }
  async send({ to, text, clientRef }) {
    if (this.s.sentRefs[clientRef]) return { providerId: this.s.sentRefs[clientRef], status: 'afsendt', reused: true };
    await new Promise((r) => setTimeout(r, 120));
    if (!/^\+\d{8,15}$/.test(to)) throw new Error('Ugyldigt nummer');
    const providerId = 'mock-' + this.s.seq++;
    this.s.sentRefs[clientRef] = providerId;
    return { providerId, status: 'afsendt' };
  }
}

/* ---------------- Kort ----------------
 * Gratis: links der åbner Google Maps-appen (ingen API-nøgle, ingen omkostning).
 * Betalt (senere, efter behov): Google Routes API / Route Optimization til køretider – SKAL VERIFICERES pris.
 */
export const mapsDirections = (addr) => `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(addr)}&travelmode=driving`;
export function mapsRoute(addrs) {
  if (!addrs.length) return null;
  const dest = addrs[addrs.length - 1]; const way = addrs.slice(0, -1).slice(0, 9); // Maps-URL tillader op til 9 waypoints
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}&travelmode=driving` + (way.length ? `&waypoints=${encodeURIComponent(way.join('|'))}` : '');
}
/** Gratis manuel SMS via egen telefon (svar lander på telefonen, ikke i appen). */
export const smsLink = (phone, text) => `sms:${phone}?&body=${encodeURIComponent(text)}`;

/** Simpel ruteforslag uden betalt API: nærmeste-nabo på koordinater (luftlinje). Kun forslag. */
export function suggestOrder(stops, start) {
  const rest = stops.filter((s) => s.lat != null); const none = stops.filter((s) => s.lat == null);
  const out = []; let cur = start || rest[0];
  const dist = (a, b) => { const R = 6371, t = Math.PI / 180, dLa = (b.lat - a.lat) * t, dLo = (b.lng - a.lng) * t;
    const h = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * t) * Math.cos(b.lat * t) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };
  let km = 0;
  while (rest.length) { let bi = 0; for (let i = 1; i < rest.length; i++) if (dist(cur, rest[i]) < dist(cur, rest[bi])) bi = i;
    km += cur === rest[bi] ? 0 : dist(cur, rest[bi]); cur = rest.splice(bi, 1)[0]; out.push(cur); }
  return { order: [...out, ...none], km: Math.round(km * 10) / 10 };
}
export function routeKm(stops) {
  let km = 0; for (let i = 1; i < stops.length; i++) { const a = stops[i - 1], b = stops[i]; if (a.lat == null || b.lat == null) continue;
    const t = Math.PI / 180, dLa = (b.lat - a.lat) * t, dLo = (b.lng - a.lng) * t;
    km += 2 * 6371 * Math.asin(Math.sqrt(Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * t) * Math.cos(b.lat * t) * Math.sin(dLo / 2) ** 2)); }
  return Math.round(km * 10) / 10;
}
