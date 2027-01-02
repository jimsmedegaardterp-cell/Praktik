// Supabase Edge Function: sikker bro mellem appen og e-conomic (REST API).
// Nøglerne ligger KUN her som hemmeligheder (ECONOMIC_APP_SECRET, ECONOMIC_GRANT) – aldrig i browseren.
// Kun admin (med to-trinslogin, når det er slået til) må kalde funktionen, og kun med de handlinger der er listet nedenfor.
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const API = 'https://restapi.e-conomic.com';
const ORIGINS = (Deno.env.get('APP_ORIGINS') || 'https://jimsmedegaardterp-cell.github.io,http://localhost:8765').split(',');

const cors = (origin: string | null) => ({
  'Access-Control-Allow-Origin': origin && ORIGINS.includes(origin) ? origin : ORIGINS[0],
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  Vary: 'Origin',
});

class EcoError extends Error { constructor(msg: string, public status = 400, public detail: unknown = null) { super(msg); } }

async function eco(path: string, { method = 'GET', body, idem }: { method?: string; body?: unknown; idem?: string } = {}) {
  const app = Deno.env.get('ECONOMIC_APP_SECRET'), grant = Deno.env.get('ECONOMIC_GRANT');
  if (!app || !grant) throw new EcoError('e-conomic er ikke forbundet (hemmelighederne ECONOMIC_APP_SECRET/ECONOMIC_GRANT mangler i Supabase)', 412);
  const headers: Record<string, string> = { 'X-AppSecretToken': app, 'X-AgreementGrantToken': grant, 'Content-Type': 'application/json' };
  if (idem && method !== 'GET') headers['Idempotency-Key'] = idem.slice(0, 200);
  const r = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60000) }); // højst 5 kald pr. handling, så låsen (10 min) altid varer længere end handlingen
  const text = await r.text(); let data: any = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!r.ok) {
    // e-conomic fejl: { message, errors: { felt: { errors: [{ errorMessage }] } } } – saml til en læsbar tekst
    const msgs: string[] = [];
    const walk = (o: any) => { if (!o || typeof o !== 'object') return; if (o.errorMessage) msgs.push(o.errorMessage); for (const v of Object.values(o)) walk(v); };
    walk(data?.errors);
    throw new EcoError(`e-conomic ${r.status}: ${[data?.message, ...msgs].filter(Boolean).join(' · ') || text.slice(0, 300)}`, r.status >= 500 ? 502 : 400, data);
  }
  return data;
}
const all = async (path: string) => { const out: any[] = []; let url = path + (path.includes('?') ? '&' : '?') + 'pagesize=1000';
  for (let i = 0; i < 20 && url; i++) { const d = await eco(url); out.push(...(d.collection || [])); url = d.pagination?.nextPage ? d.pagination.nextPage.replace(API, '') : ''; } return out; };

/** Filter på vores reference (SV-<link-id>). Kun sikre tegn tillades, så filtersyntaksen ikke kan brydes. */
const refFilter = (reference: unknown) => { const r = String(reference || ''); if (!/^SV-[A-Za-z0-9_-]{1,240}$/.test(r)) throw new EcoError('Ugyldig reference'); return 'references.other$eq:' + encodeURIComponent(r); };
const num = (v: unknown, name: string) => { const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > 999999999) throw new EcoError(`Ugyldigt ${name}`); return n; };
const str = (v: unknown, max: number) => (v == null ? undefined : String(v).slice(0, max) || undefined);
const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));

/** Kun et helt EAN på 13 cifre (mellemrum fjernes). Alt andet udelades – det må aldrig afkortes til et andet nummer. */
const eanOf = (v: unknown) => { const t = String(v ?? '').replace(/\s+/g, ''); return /^\d{13}$/.test(t) ? t : undefined; };
/** Kontaktfelter fra appen → e-conomic (kun det nødvendige; tomme felter udelades, så de ikke sletter noget). */
const contactBody = (c: any) => clean({
  name: str(c.name, 255), address: str(c.address, 510), zip: str(c.zip, 30), city: str(c.city, 50),
  email: str(c.email, 255), mobilePhone: str(c.mobilePhone, 50), telephoneAndFaxNumber: str(c.phone, 255), corporateIdentificationNumber: str(c.cvr, 40), ean: eanOf(c.ean),
});
/** Ny kunde: kontaktfelter + standardopsætningen. */
const customerBody = (c: any, s: any) => ({ name: 'Uden navn', ...contactBody(c), country: 'Danmark', currency: 'DKK',
  customerGroup: { customerGroupNumber: num(s.customerGroup, 'kundegruppe') }, paymentTerms: { paymentTermsNumber: num(s.paymentTerms, 'betalingsbetingelse') },
  vatZone: { vatZoneNumber: num(s.vatZone, 'momszone') }, ...(s.layout ? { layout: { layoutNumber: num(s.layout, 'layout') } } : {}) });
const normName = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const sameName = (a: unknown, b: unknown) => normName(a) === normName(b);
/** Ældste app, der må bruge e-conomic. Ældre ville sende uden aftalenummer (før 164) eller fakturere samlede huse enkeltvis (før 165). */
const MIN_APP = 165;
/** Filtersyntaks: specialtegn escapes med $ (restdocs → "Escaping special characters"). */
const filterText = (v: string) => encodeURIComponent(v.replace(/[$()*,[\]]/g, (ch) => '$' + ch));
const pickCustomer = (c: any) => ({ customerNumber: c.customerNumber, name: c.name, address: c.address, zip: c.zip, city: c.city, email: c.email, mobilePhone: c.mobilePhone, phone: c.telephoneAndFaxNumber, cvr: c.corporateIdentificationNumber,
  ean: c.ean ?? '' }); // altid med: mangler feltet i svaret, ved appen, at serverfunktionen er ældre
async function lookupCustomer(number: unknown, name: unknown) {
  let byNumber = null;
  if (number) { try { byNumber = pickCustomer(await eco(`/customers/${num(number, 'kundenummer')}`)); } catch (e) { if (!(e instanceof EcoError) || !/^e-conomic 404:/.test(e.message)) throw e; } }
  const q = str(String(name ?? '').trim(), 255);
  const same = q ? ((await eco(`/customers?filter=name$eq:${filterText(q)}&pagesize=20`)).collection || []).map(pickCustomer) : [];
  return { byNumber, sameName: same.filter((x: any) => x.customerNumber !== byNumber?.customerNumber) };
}
async function createCustomer(customer: any, settings: any, number: unknown) {
  const n = number ? num(number, 'kundenummer') : undefined;
  const d = await eco('/customers', { method: 'POST', body: { ...customerBody(customer, settings), ...(n ? { customerNumber: n } : {}) }, idem: `cust:${customer.id}:${n || 'ny'}` });
  return { customerNumber: d.customerNumber };
}

/** Fakturakladdens indhold. */
function draftBody({ customerNumber, recipient, lines, reference, date, heading, settings }: any) {
  if (!Array.isArray(lines) || !lines.length || lines.length > 200) throw new EcoError('Ugyldige linjer');
  return clean({
    date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : new Date().toISOString().slice(0, 10), currency: 'DKK',
    customer: { customerNumber: num(customerNumber, 'kundenummer') }, paymentTerms: { paymentTermsNumber: num(settings.paymentTerms, 'betalingsbetingelse') },
    layout: { layoutNumber: num(settings.layout, 'layout') },
    recipient: clean({ name: str(recipient?.name, 250) || 'Kunde', address: str(recipient?.address, 250), zip: str(recipient?.zip, 50), city: str(recipient?.city, 250), vatZone: { vatZoneNumber: num(settings.vatZone, 'momszone') } }),
    references: clean({ other: str(reference, 250) }), notes: heading ? { heading: str(heading, 250) } : undefined,
    lines: lines.map((l: any, i: number) => clean({ lineNumber: i + 1, sortKey: i + 1, description: str(l.description, 2500) || 'Vinduespolering',
      quantity: Number(l.quantity) || 1, unitNetPrice: Math.round(Number(l.unitNetPrice) * 100) / 100, product: { productNumber: String(l.productNumber || settings.product) } })),
  });
}
/** Lås mod dobbeltfakturering (#118 valg B): databasen reserverer besøgene, før e-conomic kaldes. Bruger brugerens egen session. */
type Ctx = { rpc: (fn: string, args: Record<string, unknown>) => Promise<any> };
const agreementOf = new Map<string, string>(); // pr. nøgle, så et skift af regnskab aldrig bruger det gamle nummer
/** Regnskabets aftalenummer – fra e-conomic selv, ikke fra appen. */
const agreement = async () => { const k = Deno.env.get('ECONOMIC_GRANT') || ''; if (!agreementOf.has(k)) { const n = (await eco('/self')).agreementNumber; if (!n) throw new EcoError('e-conomic oplyste ikke aftalenummeret'); agreementOf.set(k, String(n)); } return agreementOf.get(k)!; };
const findBy = async (kind: 'drafts' | 'booked', reference: unknown) => {
  const xs = (await eco(`/invoices/${kind}?filter=${refFilter(reference)}`)).collection || [];
  if (xs.length > 1) throw new EcoError(`${xs.length} ${kind === 'drafts' ? 'kladder' : 'bogførte fakturaer'} har referencen ${reference} – kontrollér i e-conomic`);
  return xs[0] || null;
};
const bookedOut = (x: any) => ({ invoiceNumber: x.bookedInvoiceNumber, net: x.netAmount, gross: x.grossAmount, remainder: x.remainder, vatZone: x.recipient?.vatZone?.vatZoneNumber ?? null });
const draftOut = (x: any) => ({ draftNumber: x.draftInvoiceNumber, net: x.netAmount, gross: x.grossAmount });
/** Har e-conomic med sikkerhed afvist kaldet? Timeout, 408 og 5xx er uafklarede: så beholdes låsen, til den udløber. */
const rejected = (e: unknown) => e instanceof EcoError && /^e-conomic 4(?!08)\d\d:/.test(e.message);

const OPS: Record<string, (p: any, ctx: Ctx) => Promise<unknown>> = {
  /** Test forbindelsen */
  async ping() { const d = await eco('/self'); return { minApp: MIN_APP, agreementNumber: d.agreementNumber, company: d.company?.name, userName: d.userName }; },
  /** Lister til opsætningen i appen */
  async options() {
    const [layouts, paymentTerms, vatZones, customerGroups, products, journals, accounts] = await Promise.all([
      all('/layouts'), all('/payment-terms'), all('/vat-zones'), all('/customer-groups'), all('/products'), all('/journals'), all('/accounts')]);
    const pick = (xs: any[], id: string, label = 'name') => xs.map((x) => ({ id: x[id], name: x[label] }));
    return { layouts: pick(layouts, 'layoutNumber'), paymentTerms: pick(paymentTerms, 'paymentTermsNumber'), vatZones: pick(vatZones, 'vatZoneNumber'),
      customerGroups: pick(customerGroups, 'customerGroupNumber'), products: products.map((x) => ({ id: x.productNumber, name: x.name, price: x.salesPrice })),
      journals: pick(journals, 'journalNumber'), accounts: accounts.filter((a) => a.accountType === 'status' || a.accountType === 'profitAndLoss').map((a) => ({ id: a.accountNumber, name: a.name, type: a.accountType })) };
  },
  /** Læs kunden med nummeret og kunder med samme navn. Ændrer intet (#111 fare 10/11). */
  async findCustomer({ number, name }) { return lookupCustomer(number, name); },
  /** Opret en NY kunde. Er nummeret optaget, afviser e-conomic det – eksisterende kunder røres aldrig her. */
  async createCustomer({ customer, settings, number }) { return createCustomer(customer, settings, number); },
  /** Ret KUN de felter, Jim har set og godkendt (`changes`), og kun hvis e-conomic stadig har de værdier, han så (`expect`). Alt andet på kortet beholdes, som det står nu.
   *  Tilbage er kun tiden mellem denne læsning og PUT: REST-API'et har ingen versionskontrol, vi kender. */
  async patchCustomer({ number, changes, expect }) {
    const n = num(number, 'kundenummer'); const keys = Object.keys(changes || {}); const body = contactBody(changes || {});
    if (!keys.length || Object.keys(body).length !== keys.length) throw new EcoError('Ugyldige ændringer'); // ukendte, tomme eller ugyldige felter
    const cur = await eco(`/customers/${n}`); const now: any = pickCustomer(cur); const t = (v: unknown) => String(v ?? '').trim();
    if (keys.some((k) => typeof expect?.[k] !== 'string' || t(now[k]) !== t(expect[k]))) throw new EcoError('Kunden er ændret i e-conomic, siden du åbnede vinduet. Intet er sendt – luk, og åbn igen', 409);
    await eco(`/customers/${n}`, { method: 'PUT', body: { ...cur, ...body } }); return { customerNumber: n };
  },
  /** Ældre app-versioner: ret kontaktfelterne på en eksisterende kunde – kun efter Jims udtrykkelige valg i appen. Kundegruppe, momszone, layout og betalingsbetingelse røres ikke. */
  async updateCustomer({ customer, number }) {
    const n = num(number, 'kundenummer'); const cur = await eco(`/customers/${n}`);
    await eco(`/customers/${n}`, { method: 'PUT', body: { ...cur, ...contactBody(customer) } }); return { customerNumber: n };
  },
  /** Ældre app-versioner: samme sikre regler – overskriver aldrig en kunde og opretter aldrig en dublet ved tvivl. */
  async upsertCustomer({ customer, settings, number }) {
    if (number) { const n = num(number, 'kundenummer'); await eco(`/customers/${n}`); return { customerNumber: n }; }
    const wanted = /^\d{1,9}$/.test(String(customer.customerNo || '')) ? Number(customer.customerNo) || undefined : undefined;
    const f = await lookupCustomer(wanted, customer.name);
    if (f.byNumber && sameName(f.byNumber.name, customer.name)) return { customerNumber: wanted, linked: true };
    if (f.byNumber || f.sameName.length) throw new EcoError('Kobling kræves: kundenummeret eller navnet findes allerede i e-conomic – opdatér appen og vælg kunden under Fakturering');
    return createCustomer(customer, settings, wanted);
  },
  /** Ældre app-versioner kender ikke låsen og må derfor ikke oprette kladder. */
  async createDraft() { throw new EcoError('Opdatér appen – denne version kan ikke længere oprette fakturaer'); },
  /** Reservér besøgene, kontrollér e-conomic, og opret først derefter kladden. { state: busy | conflict | released | mismatch } → intet er oprettet. */
  async createInvoiceDraft({ visitIds, ...p }, ctx) {
    if (!Array.isArray(visitIds) || !visitIds.length) throw new EcoError('Besøg mangler');
    refFilter(p.reference); const a = await agreement(); const body = draftBody(p);
    const res = await ctx.rpc('invoice_reserve', { a, r: p.reference, visits: visitIds.map(String) });
    if (res?.state !== 'ok') return { state: res?.state || 'busy', until: res?.until, refs: res?.refs, reason: res?.reason };
    const done = () => ctx.rpc('invoice_done', { a, r: p.reference, l: res.lease }).catch(() => null); // mislykkes det, udløber låsen selv
    let out; let sent = false;
    try {
      // opslag EFTER låsen: en anden enhed kan være blevet færdig lige inden
      const b = await findBy('booked', p.reference); const d = b ? null : await findBy('drafts', p.reference);
      // found: dokumentet fandtes i forvejen og kan gælde en ældre registrering af besøget (#118 punkt 15)
      // apps før #163 kender ikke feltet og kunne bogføre den som ny: de får en fejl i stedet
      if ((b || d) && p.knowsFound !== true) throw new EcoError('Opdatér appen på denne enhed – fakturaen findes allerede i e-conomic og skal kontrolleres');
      if (b || d) out = { ...(b ? bookedOut(b) : draftOut(d)), found: true };
      else { sent = true; out = { ...draftOut(await eco('/invoices/drafts', { method: 'POST', body, idem: p.idem })), found: false }; }
    } catch (e) { if (!sent || rejected(e)) await done(); throw e; }
    await done(); return out;
  },
  /** Frigiv besøgene fra en reference. Kun når e-conomic viser, at der hverken er kladde eller faktura – eller at en BOGFØRT faktura er krediteret af Jim. */
  async releaseReference({ reference, reason }, ctx) {
    if (!['erstattet', 'annulleret', 'krediteret'].includes(reason)) throw new EcoError('Ugyldig årsag');
    refFilter(reference); const a = await agreement(); const res = await ctx.rpc('invoice_release_begin', { a, r: reference });
    if (res?.state === 'released') return { released: true, reason: res.reason };
    if (res?.state !== 'ok') return { state: 'busy', until: res?.until };
    const end = (why: string | null) => ctx.rpc('invoice_release_end', { a, r: reference, l: res.lease, why });
    let found;
    try {
      const b = await findBy('booked', reference);
      if (reason === 'krediteret') { if (!b) found = { state: 'missing' }; }
      else { const d = b ? null : await findBy('drafts', reference); const b2 = b || (d ? null : await findBy('booked', reference)); if (b2) found = { state: 'exists', ...bookedOut(b2) }; else if (d) found = { state: 'exists', ...draftOut(d) }; }
    } catch (e) { await end(null).catch(() => null); throw e; }
    if (found) { await end(null); return found; }
    if (!(await end(reason))) return { state: 'busy' };
    return { released: true, reason };
  },

  /** Bogfør kladde (og send pr. mail, hvis valgt) */
  async book({ draftNumber, sendBy, idem }) {
    const n = num(draftNumber, 'kladdenummer');
    const body = clean({ draftInvoice: { draftInvoiceNumber: n }, sendBy: sendBy === 'Email' ? 'Email' : undefined });
    try { const d = await eco('/invoices/booked', { method: 'POST', body, idem }); return { invoiceNumber: d.bookedInvoiceNumber, gross: d.grossAmount, remainder: d.remainder }; }
    catch (e) {
      // allerede bogført (fx genforsøg efter netværksfejl) → find fakturaen via kladdens reference
      if (e instanceof EcoError && /404|not found|findes ikke/i.test(e.message)) return { alreadyBooked: true };
      throw e;
    }
  },
  /** Find bogført faktura ud fra vores reference (tabt svar, anden enhed). Flere med samme reference → { ambiguous } (appen gætter ikke). */
  async findBooked({ reference }) {
    const xs = (await eco(`/invoices/booked?filter=${refFilter(reference)}`)).collection || [];
    if (xs.length > 1) return { ambiguous: xs.length };
    return xs[0] ? bookedOut(xs[0]) : null;
  },
  /** Find kladde ud fra vores reference (#111: tabt svar på oprettelse efter mere end 1 time, afbrudt app). */
  async findDraft({ reference }) {
    const xs = (await eco(`/invoices/drafts?filter=${refFilter(reference)}`)).collection || [];
    if (xs.length > 1) return { ambiguous: xs.length };
    const x = xs[0]; return x ? { draftNumber: x.draftInvoiceNumber, net: x.netAmount, gross: x.grossAmount, vatZone: x.recipient?.vatZone?.vatZoneNumber ?? null } : null;
  },
  /** Status (restbeløb) for bogførte fakturaer */
  async status({ numbers }) {
    if (!Array.isArray(numbers) || numbers.length > 200) throw new EcoError('Ugyldig liste');
    const out: Record<string, unknown> = {};
    for (const n of numbers) { try { const d = await eco(`/invoices/booked/${num(n, 'fakturanummer')}`); out[n] = { gross: d.grossAmount, remainder: d.remainder, dueDate: d.dueDate }; } catch (e) { out[n] = { error: (e as Error).message }; } }
    return out;
  },
  /** Slået fra (#111 fare 14): kontant betaling registreres i hånden i e-conomic. Handlingen findes kun, så ældre app-versioner får en klar besked. */
  async payment() { throw new EcoError('Kontant registreres i hånden i e-conomic – opdatér appen, så vises listen under Fakturering'); },
};

Deno.serve(async (req) => {
  const h = { ...cors(req.headers.get('origin')), 'Content-Type': 'application/json' };
  if (req.method === 'OPTIONS') return new Response('ok', { headers: h });
  try {
    if (req.method !== 'POST') throw new EcoError('Kun POST', 405);
    // Hvem kalder? Brug brugerens egen session, så databasens adgangsregler (inkl. to-trinslogin) gælder.
    const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') || '' } }, auth: { persistSession: false } });
    const { data: u } = await sb.auth.getUser(); if (!u?.user) throw new EcoError('Ikke logget ind', 401);
    const { data: m } = await sb.from('members').select('org_id, role').eq('user_id', u.user.id).maybeSingle();
    if (!m) throw new EcoError('Ingen adgang', 403);
    const { data: ok } = await sb.rpc('is_admin', { o: m.org_id }); if (!ok) throw new EcoError('Kun admin (med to-trinslogin) kan bruge e-conomic', 403);
    const { op, ...p } = await req.json();
    const ctx: Ctx = { rpc: async (name, args) => { const { data, error } = await sb.rpc(name, { o: m.org_id, ...args });
      if (error) throw new EcoError(/PGRST202|Could not find the function/i.test(`${error.code} ${error.message}`) ? 'Kør den nye schema.sql i Supabase – låsen mod dobbeltfakturering mangler' : 'Lås mod dobbeltfakturering: ' + error.message, 409); return data; } };
    const fn = Object.hasOwn(OPS, op) ? OPS[op] : undefined; if (!fn) throw new EcoError('Ukendt handling', 400);
    if (!(Number(p.app) >= MIN_APP)) throw new EcoError('Opdatér appen på denne enhed (genindlæs den) – den er for gammel til at bruge e-conomic. Intet er sendt'); // også ping: ældre apps henter aftalenummeret dér, før de bruger databasens lås
    // Alt andet end forbindelsestest og lister kræver, at appen er bekræftet til netop det regnskab, nøglen hører til.
    if (op !== 'ping' && op !== 'options') {
      if (!p.agreement) throw new EcoError('Appen på denne enhed er ikke bekræftet til regnskabet – genindlæs appen, og se Admin → e-conomic. Intet er sendt');
      const a = await agreement(); if (String(p.agreement) !== a) throw new EcoError(`Nøglen i Supabase hører til aftale ${a}, men appen er sat op til aftale ${str(p.agreement, 20)} – se Admin → e-conomic. Intet er sendt`);
    }
    return new Response(JSON.stringify({ ok: true, data: await fn(p, ctx) }), { headers: h });
  } catch (e) {
    const st = e instanceof EcoError ? e.status : 500;
    return new Response(JSON.stringify({ ok: false, error: (e as Error).message, detail: e instanceof EcoError ? e.detail : null }), { status: 200, headers: { ...h, 'X-Status': String(st) } });
  }
});
