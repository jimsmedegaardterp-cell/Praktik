// UI for prototypen. Al forretningslogik ligger i domain.js / services.js.
import * as D from './domain.js';
import * as S from './services.js';
import { MockEconomic, EconomicApi, ECO_APP, MockSms, mapsDirections, mapsRoute, smsLink, suggestOrder, routeKm } from './adapters.js';
import { seedDb, freshDb, DEFAULT_TEMPLATES } from './seed.js';
import * as I from './import.js';
import * as G from './gdpr.js';
import * as SD from './stamdata.js';
import * as RS from './rutesedel.js';
import * as DP from './dayplan.js';
import * as PL from './places.js';
import * as SY from './sync.js';
import * as PU from './push.js';
import { SupabaseCloud, MemoryCloud } from './cloud.js';
import { SUPABASE } from './config.js';
import { showRouteMap } from './map.js';
import * as KV from './store.js';
import * as O from './optimizer.js';
import { restoreBackup } from './restore.js';

export const VERSION = '2027-01-02 #206';
const KEY = 'vindue-demo-v3'; // v3: ruter med egen rytme
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
let db = await load();
db.customerNotes ||= [];
let eco = new MockEconomic(db.mock.economic);
let sms = new MockSms(db.mock.sms);
/** Rigtig e-conomic når den er slået til og man er admin i den fælles database; ellers øve-udgaven (mock). */
/** Fakturaer fra et tidligere regnskab (prøveregnskabet) er arkiveret: de vises ikke og hentes ikke status på. */
const liveLinks = () => db.invoiceLinks.filter((l) => !l.archived);
/** Faktureringskø – uden besøg fra før skæringsdatoen (dem fakturerede SkvizBiz). */
const invQueue = () => { const from = ecoReal() ? db.settings.economic?.invoiceFrom : null; return S.billableQueue(db).filter((v) => !from || v.completion.at >= from); };
const ecoReal = () => !!(db.settings.economic?.enabled && cloud?.economic && member?.role === 'admin');
/** Forfaldne fakturaer – ikke dem, hvor kunden har betalt kontant, og Jim blot mangler at registrere det. */
const overdueLinks = () => { const t = todayIso(); const cash = new Set(S.cashToRegister(db).map((l) => l.id)); return liveLinks().filter((l) => l.status === 'bogført' && l.payment !== 'betalt' && l.dueDate && l.dueDate < t && !cash.has(l.id)); };
/** Knapper, der kalder e-conomic. Spærret, så længe der ligger data fra en tidligere opsætning (S.economicLeftovers). */
const ECO_ACTS = new Set(['approve', 'retry', 'book', 'syncPay', 'draftGone', 'creditRelease', 'ecoLink', 'ecoPush', 'undoReg', 'queueDrop']);
const onlyDrafts = () => S.draftsOnly(db, ecoApi());
const ecoApi = () => (ecoReal() ? new EconomicApi((op, p) => cloud.economic(op, p), db.settings.economic, cloud.invoiceLock ? { call: (fn, a) => cloud.invoiceLock(member.orgId, fn, a), visit: (id) => cloud.visitRow(member.orgId, id) } : null) : eco);
function setDb(nd) { db = nd; db.customerNotes ||= []; db.mock ||= { economic: {}, sms: {} }; eco = new MockEconomic(db.mock.economic); sms = new MockSms(db.mock.sms); }
/* ---------- Fælles database (login + synkronisering) ---------- */
let cloud = null;      // forbindelse (SupabaseCloud / MemoryCloud) – null = kun lokalt
let member = null;     // { userId, email, orgId, orgName, role, employeeId }
let gate = null;       // login-skærm der vises i stedet for appen: 'login' | 'confirm' | 'onboard' | 'firstdata' | 'recovery' | 'loading'
let syncer = null, syncTimer = null; const syncInfo = { status: 'off', at: null, error: null };
const cloudConf = () => { try { const o = JSON.parse(localStorage.getItem('vindue-cloudconf')); if (o?.url) return o; } catch {} return SUPABASE.url ? SUPABASE : null; };
// Brugere = medarbejdere i appen (prototype: ingen login – vælg bruger i topbjælken)
const LEGACY = { e1: 'u1', e2: 'u2' };
const users = () => member ? [{ id: member.userId, name: `${emp(member.employeeId)?.name || member.email}${member.role === 'admin' ? ' (admin)' : ''}`, role: member.role, employeeId: member.employeeId }] : db.employees.filter((e) => !e.inactive).map((e) => ({ id: LEGACY[e.id] || 'u_' + e.id, name: `${e.name}${e.role === 'admin' ? ' (admin)' : ''}`, role: e.role === 'admin' ? 'admin' : 'medarbejder', employeeId: e.id }));
const userName = (id) => { const u = users().find((x) => x.id === id); if (u) return u.name; const e = db.employees.find((x) => 'u_' + x.id === id || LEGACY[x.id] === id); return e?.name ?? id; };
const ui = { tab: 'kalender', user: null, weekStart: mondayOf(todayIso()), day: todayIso(), customer: null, route: 'r1', q: '', offline: false, outbox: [], sel: new Set() };
try { Object.assign(ui, JSON.parse(localStorage.getItem(KEY + '-ui')) || {}); } catch {}
ui.user = users().find((u) => u.id === ui.user?.id) || users().find((u) => u.role === 'admin') || users()[0];

async function load() {
  const d = await KV.get(KEY); KV.persist();
  return d && Array.isArray(d.customers) ? d : seedDb(todayIso());
}
// Gemmer hele db i IndexedDB. Flere gem lige efter hinanden slås sammen; rækkefølgen bevares.
let saving = null, again = false;
let dbKey = KEY; // indlogget: hver bruger har sine egne lokale data (KEY:brugerid)
/** → true, når det er gemt på enheden */
function persist() {
  if (saving) { again = true; return saving; }
  saving = (async () => {
    try { do { again = false; await KV.set(dbKey, db); } while (again); return true; }
    catch (e) { toast('⚠️ Kunne ikke gemme på enheden (' + (e?.name === 'QuotaExceededError' ? 'lageret er fuldt' : e?.message || e) + '). Tag en backup under Admin.'); console.error(e); return false; }
    finally { saving = null; }
  })();
  return saving;
}
function save() {
  if (syncer) scheduleSync();
  try { localStorage.setItem(KEY + '-ui', JSON.stringify({ tab: ui.tab, user: { id: ui.user.id }, route: ui.route, outbox: ui.outbox })); } catch {}
  return persist();
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') persist(); });
function mondayOf(iso) { return D.addDays(iso, -D.weekday(iso)); }
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const kr = (n) => (n ?? 0).toLocaleString('da-DK', { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + ' kr';
const DAYS = ['man', 'tir', 'ons', 'tor', 'fre', 'lør', 'søn'];
const fmt = (iso) => { const d = D.toDate(iso); return `${DAYS[D.weekday(iso)]}. ${d.getUTCDate()}/${d.getUTCMonth() + 1}`; };
const fmtTs = (ts) => new Date(ts).toLocaleString('da-DK', { dateStyle: 'short', timeStyle: 'short' });
const cust = (id) => db.customers.find((c) => c.id === id);
/** Inkl. moms, som kunden (eller betaleren) skal have det: momsfri kunder uden moms. */
const withVat = (customerId, net) => S.grossOf(db, cust(customerId), net);
const visitGross = (v) => withVat(v.customerId, D.visitTotal(v));
const yearGross = (ags) => ags.reduce((s, a) => s + withVat(a.customerId, D.annualRevenue(a)), 0);
const addr = (id) => db.addresses.find((a) => a.id === id);
const route = (id) => db.routes.find((r) => r.id === id);
const routeWhen = (r) => `hver ${r.intervalWeeks}. uge · næste ${fmt(D.nextRouteDate(r, todayIso()) || todayIso())}`;
/** Første dag (fra i dag) hvor ruten har planlagte besøg; ellers rutens beregnede dato. */
/** Dage hvor ruten har planlagte/udsatte besøg (sorteret). */
const routeDays = (r) => [...new Set(db.visits.filter((v) => v.routeId === r.id && (v.status === 'planlagt' || v.status === 'udsat')).map((v) => v.plannedDate))].sort();
/** Den dag ruten skal åbne på: første fremtidige dag med besøg; ellers seneste dag med åbne (ikke færdigmeldte) besøg; ellers rytmen. */
const nextRouteDay = (r, from = todayIso()) => { const ds = routeDays(r); return ds.find((d) => d >= from) || ds.filter((d) => d < from).pop() || D.nextRouteDate(r, from); };
const openPastDay = (r, from = todayIso()) => routeDays(r).filter((d) => d < from).pop() || null;
/** Tidsforbrug: arbejdstid + fast ekstra tid pr. adresse pr. dag (parkering, gå til døren, stige, betaling – Admin → "Ekstra tid pr. adresse"). */
const mins = (vs) => { const live = vs.filter((v) => v.status !== 'aflyst'); const extra = Number(db.settings.stopMin) || 0;
  return live.reduce((s, v) => s + D.visitMin(v), 0) + (extra ? new Set(live.map((v) => v.addressId + '|' + v.plannedDate)).size * extra : 0); };
const agrDesc = (a) => a.intervalWeeks ? `Hver ${a.intervalWeeks}. uge` : 'Ikke fast';
const emp = (id) => db.employees.find((e) => e.id === id);
const isAdmin = () => ui.user.role === 'admin';
const STATUS = { planlagt: ['Planlagt', ''], ...Object.fromEntries(Object.entries(D.RESULTS).map(([k, v]) => [k, [v, ['udfoert', 'delvis'].includes(k) ? 'ok' : k === 'udsat' ? 'warn' : 'bad']])) };
const pill = (st) => `<span class="pill ${STATUS[st]?.[1] ?? ''}">${esc(STATUS[st]?.[0] ?? st)}</span>`;
const PAY = { bank: 'Bankoverførsel', mobilepay: 'MobilePay', betalingsservice: 'Betalingsservice', kontant: 'Kontant' };
const INV = { afventer: 'warn', kladde: '', bogført: 'ok', fejl: 'bad', kobling: 'bad', krediteret: 'mute', annulleret: 'mute', erstattet: 'mute' };
const INVT = { kobling: 'kobling kræves', annulleret: 'kladde slettet' };
const DONE_INV = ['bogført', 'krediteret', 'annulleret', 'erstattet'];

function toast(msg) { const t = document.getElementById('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), msg.includes('⚠️') ? 9000 : 3200); }
const $view = document.getElementById('view');
/** Brede tabeller (class="stack") vises som kort på telefon (style.css); her får hver celle sin kolonnes navn med. */
function labelTables() {
  for (const tb of document.querySelectorAll('table.stack')) { const hd = [...tb.rows].find((r) => r.querySelector(':scope > th')); if (!hd) continue; hd.classList.add('hd'); const names = [...hd.cells].map((c) => c.textContent.replace('▲', '').replace('▼', '').trim());
    for (const r of tb.rows) { if (r === hd || r.dataset.lab) continue; r.dataset.lab = 1; let i = 0; for (const c of r.cells) { if (i && c.colSpan === 1 && names[i] && c.textContent.trim() + (c.querySelector('input,select') ? '1' : '')) c.dataset.l = names[i]; i += c.colSpan; } } }
}
new MutationObserver(labelTables).observe(document.body, { childList: true, subtree: true });

/* ---------------- Faner ---------------- */
const TABS = [
  ['kalender', 'Kalender', false], ['kunder', 'Kunder', true], ['mobil', 'Dagsrute', false], ['faktura', 'Fakturering', true],
  ['okonomi', 'Økonomi', true], ['sms', 'Beskeder', true], ['mig', 'Mig', false], ['import', 'Import', true], ['admin', 'Admin', true],
];
const TABICON = { kalender: '📅', kunder: '👥', mobil: '🚐', faktura: '🧾', okonomi: '📊', sms: '💬', mig: '🙂', import: '📥', admin: '⚙️' };
const TABSHORT = { faktura: 'Faktura', sms: 'Beskeder' };
const isPhone = () => window.matchMedia?.('(max-width: 820px)').matches;
const PHONE_TABS = { admin: ['kalender', 'kunder', 'okonomi', 'mig'], emp: ['mobil', 'kalender', 'mig'] };
let wasPhone = isPhone(); window.addEventListener('resize', () => { if (isPhone() !== wasPhone) { wasPhone = isPhone(); render(); } });
function renderTabs() {
  const tabs = TABS.filter(([, , adm]) => !adm || isAdmin());
  if (ui.tab === 'overblik') ui.tab = 'kalender';
  if (!tabs.some(([k]) => k === ui.tab) && !((ui.tab === 'ruter' || ui.tab === 'dag' || ui.tab === 'print') && isAdmin())) ui.tab = tabs[0][0];
  let active = ui.tab === 'ruter' ? 'kunder' : (ui.tab === 'dag' || ui.tab === 'print') ? 'kalender' : ui.tab;
  let navTabs = tabs;
  if (isPhone()) { const keep = PHONE_TABS[isAdmin() ? 'admin' : 'emp']; navTabs = keep.map((k) => tabs.find(([t]) => t === k)).filter(Boolean);
    active = { faktura: 'okonomi', sms: 'mig', admin: 'mig', import: 'mig', mobil: isAdmin() ? 'kalender' : 'mobil' }[active] || active; }
  const unread = db.smsMessages.filter((m) => m.dir === 'ind' && !m.read).length;
  document.getElementById('tabs').innerHTML = navTabs.map(([k, n]) => `<button data-tab="${k}" class="${active === k ? 'on' : ''}"><span class="ti">${TABICON[k] || ''}</span><span class="tl">${n}</span><span class="ts">${TABSHORT[k] || n}</span>${k === 'sms' && unread ? ` <span class="pill bad">${unread}</span>` : ''}</button>`).join('');
}
function render() {
  flagIdx = null; missedAll = null; renderNet();
  if (gate) return renderGate();
  document.getElementById('tabs').hidden = false;
  if (!users().some((u) => u.id === ui.user?.id)) ui.user = users().find((u) => u.role === 'admin') || users()[0];
  // helligdage/lukkedage rykker hele planen (transportbånd) – standard fra den dag funktionen kom
  if (db?.settings && !gate) { if (isAdmin() && db.settings.holidayShift !== false && !db.settings.holidayShiftFrom) db.settings.holidayShiftFrom = todayIso();
    D.setHolidayShift(db.settings.holidayShift === false ? null : db.settings.holidayShiftFrom || null);
    if (isAdmin() && db.settings.levelStart === undefined) db.settings.levelStart = '2027-01-06'; // aftalt: ny plan (udjævning/optimering) gælder fra 6/1
    if (isAdmin() && S.replanHolidays(db, todayIso(), levelOpts())) save();
    if (isAdmin() && S.alignPrices(db, todayIso())) save(); } // flyttede besøg gemmes og synkroniseres
  renderUserSelect();
  renderTabs();
  const tag = document.querySelector('.tag'); if (tag) tag.textContent = (db.settings.realData ? 'PROTOTYPE' : 'PROTOTYPE · testdata') + ' · version ' + VERSION;
  ({ overblik, kunder, kalender, ruter, dag: dagsplan, print: printView, mobil, faktura, okonomi, mig, sms: beskeder, import: importView, admin })[ui.tab]();
  const rm = document.getElementById('routeMap'); if (rm && ui._routeMapArgs) showRouteMap(rm, ui._routeMapArgs).catch(() => {});
  fitTimeline();
  save();
}

/* ---------------- Overblik ---------------- */
function overblik() {
  const t = todayIso(); const ws = mondayOf(t); const we = D.addDays(ws, 6);
  const today = db.visits.filter((v) => v.plannedDate === t);
  const week = db.visits.filter((v) => v.plannedDate >= ws && v.plannedDate <= we);
  const q = invQueue();
  const unread = db.smsMessages.filter((m) => m.dir === 'ind' && !m.read);
  const open = liveLinks().filter((l) => l.status === 'bogført' && l.payment !== 'betalt');
  const errs = liveLinks().filter((l) => l.status === 'fejl').length + db.smsMessages.filter((m) => m.status === 'fejlet').length;
  const dbl = dblGroups();
  const overdue = db.visits.filter((v) => (v.status === 'planlagt' || v.status === 'udsat') && v.plannedDate < t);
  $view.innerHTML = `
  <div class="grid">
    <div class="card"><div class="mute">I dag</div><div class="kpi">${today.filter((v) => v.status !== 'planlagt').length}/${today.length}</div><div class="small mute">besøg registreret</div></div>
    <div class="card"><div class="mute">Denne uge (uge ${D.isoWeek(t)})</div><div class="kpi">${week.length}</div><div class="small mute">${kr(week.reduce((s, v) => s + (v.status === 'aflyst' ? 0 : D.visitTotal(v)), 0))} ekskl. moms</div></div>
    <div class="card" data-tab="faktura" style="cursor:pointer"><div class="mute">Klar til fakturering</div><div class="kpi">${q.length}</div><div class="small mute">${kr(q.reduce((s, v) => s + D.visitTotal(v), 0))}</div></div>
    <div class="card" data-tab="sms" style="cursor:pointer"><div class="mute">Ulæste SMS</div><div class="kpi">${unread.length}</div><div class="small mute">${db.smsMessages.filter((m) => m.dir === 'ind' && !m.customerId).length} fra ukendte numre</div></div>
    <div class="card"><div class="mute">Åbne fakturaer</div><div class="kpi">${open.length}</div><div class="small mute">${kr(open.reduce((s, l) => s + D.invoiceRemainder(l), 0))} inkl. moms</div></div>
  </div>
  ${errs ? `<div class="warnbox">⚠️ ${errs} integrationsfejl – se Fakturering/Beskeder.</div>` : ''}
  ${dbl.length ? `<div class="warnbox">⚠️ ${dbl.length} mulige dobbeltbookinger (samme adresse samme dag – samme opgave to gange eller to forskellige ruter). <button data-act="showDbl">Vis</button></div>` : ''}
  ${(() => { const n = dataCheck().slice(0, 2).reduce((s, [, it]) => s + it.length, 0); return n ? `<div class="warnbox">📋 ${n} ting at tjekke i kunde- og rutedata (kunder uden kundenr., ruter uden dato …). <button data-act="showCheck">Vis</button></div>` : ''; })()}
  ${overdue.length ? `<div class="warnbox">⚠️ ${overdue.length} besøg i fortiden er ikke registreret. <button data-act="showOverdue">Vis</button></div>` : ''}
  ${varselCard()}
  <div class="card"><h2>Dagens ruter – ${fmt(t)}</h2>${dayTable(today)}</div>
  <div class="card"><h2>Kommende 7 dage</h2>${dayTable(db.visits.filter((v) => v.plannedDate > t && v.plannedDate <= D.addDays(t, 7)).sort((a, b) => a.plannedDate.localeCompare(b.plannedDate)), true)}</div>`;
}
function varselCard() {
  const nd = D.nextWorkday(D.addDays(todayIso(), 1), db.closedDays);
  const vs = db.visits.filter((v) => v.plannedDate === nd && v.status === 'planlagt' && cust(v.customerId)?.smsBefore);
  if (!vs.length) return '';
  const sent = new Set(db.smsMessages.filter((m) => m.clientRef?.startsWith('varsel:')).map((m) => m.clientRef.slice(7)));
  const left = vs.filter((v) => !sent.has(v.id)).length;
  return `<div class="card"><h2>SMS før besøg – ${fmt(nd)} ${left ? `<span class="pill warn">${left} mangler</span>` : '<span class="pill ok">alle sendt</span>'}</h2>
    ${vs.map((v) => { const c = cust(v.customerId); const tel = D.normalizePhone(c.phone); const text = D.renderTemplate(D.warnTemplate(db.templates.varsel, nd, todayIso()), { navn: c.name.split(' ')[0], dato: fmt(nd) });
      return `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0"><div class="sp"><b>${esc(c.name)}</b> <span class="small mute">${esc(addr(v.addressId)?.street)}</span></div>${sent.has(v.id) ? '<span class="pill ok">✓ Sendt</span>' : tel ? `<a class="btn pri" data-varsel="${v.id}" data-text="${esc(text)}" href="${smsLink(tel, text)}">📱 Send varsel</a>` : '<span class="pill bad">intet mobilnr.</span>'}</div>`; }).join('')}</div>`;
}
function dayTable(vs, withDate) {
  if (!vs.length) return '<p class="mute">Ingen besøg.</p>';
  return `<table><tr>${withDate ? '<th>Dato</th>' : ''}<th>Kunde</th><th class="hide-m">Adresse</th><th>Rute</th><th>Pris</th><th>Status</th></tr>${vs.map((v) => `<tr>${withDate ? `<td>${fmt(v.plannedDate)}</td>` : ''}<td><a href="#" data-cust="${v.customerId}">${esc(cust(v.customerId)?.name)}</a></td><td class="hide-m">${esc(addr(v.addressId)?.street)}</td><td>${esc(route(v.routeId)?.name)}</td><td>${kr(D.visitTotal(v))}</td><td>${pill(v.status)}</td></tr>`).join('')}</table>`;
}

/** Skalér billede ned (maks 1280 px, JPEG) så det fylder ca. 100–200 KB i browserens lager. */
function shrinkImage(file, max = 1280, q = 0.72) {
  return new Promise((res, rej) => { const img = new Image(); const url = URL.createObjectURL(file);
    img.onload = () => { const k = Math.min(1, max / Math.max(img.width, img.height)); const cv = document.createElement('canvas'); cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height); URL.revokeObjectURL(url); res(cv.toDataURL('image/jpeg', q)); };
    img.onerror = rej; img.src = url; });
}
/* ---------------- Kunder ---------------- */
const ecoTabs = () => `<div class="seg subtabs"><button data-tab="okonomi" class="${ui.tab === 'okonomi' ? 'on' : ''}">Oversigt</button><button data-tab="faktura" class="${ui.tab === 'faktura' ? 'on' : ''}">Fakturering</button></div>`;
const kTabs = () => `<div class="seg subtabs"><button data-act="kview" data-v="kunder" class="${ui.kView !== 'ruter' ? 'on' : ''}">Kunder</button><button data-act="kview" data-v="ruter" class="${ui.kView === 'ruter' ? 'on' : ''}">Faste ruter</button></div>`;
function kunder() {
  if (ui.customer && cust(ui.customer)) return kundekort(cust(ui.customer));
  if (ui.kView === 'ruter') return ruteOversigt();
  if (ui.kView === 'opt') return optimView();
  const t = todayIso(); ui.kSel ||= new Set(); ui.kSort ||= { k: 'name', d: 1 }; ui.kF ||= {};
  // næste besøg pr. kunde i ét gennemløb
  const nextOf = new Map(); for (const v of db.visits) if (v.status === 'planlagt' && v.plannedDate >= t) { const n = nextOf.get(v.customerId); if (!n || v.plannedDate < n) nextOf.set(v.customerId, v.plannedDate); }
  // søg også på opgaven (fx "tagrender"); aftalen vises under navnet med tid og rute
  const found = S.searchCustomers(db, ui.q); const taskHits = (c) => found.get(c.id)?.tasks || []; const own = (x) => found.get(x.c.id).own;
  const rows = db.customers.filter((c) => found.has(c.id))
    .map((c) => { const ags = db.agreements.filter((a) => a.customerId === c.id && a.active); const a0 = db.addresses.find((a) => a.customerId === c.id && !a.archived) || db.addresses.find((a) => a.customerId === c.id);
      const zip = (a0?.street.match(/\b(\d{4})\b/) || [])[1] || ''; const routes = [...new Set(ags.map((a) => route(a.routeId)?.name).filter(Boolean))];
      return { c, ags, a0, zip, routes, interval: ags.length ? Math.min(...ags.map((a) => a.intervalWeeks || 999)) : 1000, next: nextOf.get(c.id) || '', year: ags.reduce((s2, a) => s2 + D.annualRevenue(a), 0) }; })
    .filter((x) => !ui.kF.flag || (ui.kF.flag === 'adr' ? adrFix(x.c).length > 0 : flagsOf(x.c).length > 0))
    .filter((x) => (!ui.kF.group || (x.c.group || 'Privat kunder') === ui.kF.group) && (!ui.kF.route || (ui.kF.route === '-' ? !x.routes.length : x.ags.some((a) => a.routeId === ui.kF.route))) && (!ui.kF.int || x.ags.some((a) => String(a.intervalWeeks) === ui.kF.int)));
  const SK = { no: (x) => Number(x.c.customerNo || x.c.skvizbizId) || 0, name: (x) => x.c.name.toLowerCase(), street: (x) => (x.a0?.street || '').toLowerCase(), zip: (x) => x.zip, interval: (x) => x.interval, route: (x) => x.routes[0] || '~', next: (x) => x.next || '9999', year: (x) => -x.year };
  const kf = SK[ui.kSort.k] || SK.name; rows.sort((a, b) => { const A = kf(a), B = kf(b); return own(b) - own(a) || (A < B ? -1 : A > B ? 1 : 0) * ui.kSort.d || a.c.name.localeCompare(b.c.name); });
  const th = (k, label, cls = '') => `<th class="${cls} sortable" data-act="kSort" data-k="${k}">${label}${ui.kSort.k === k ? (ui.kSort.d > 0 ? ' ▲' : ' ▼') : ''}</th>`;
  const bulk = new Set(S.bulkIds(found)); const pick = rows.filter((x) => bulk.has(x.c.id)); const allSel = pick.length && pick.every((x) => ui.kSel.has(x.c.id)); const nTask = rows.length - pick.length;
  const selAll = [...ui.kSel].map((id) => cust(id)).filter((c) => c && !c.deleted);
  const sAgs = db.agreements.filter((a) => a.active && ui.kSel.has(a.customerId)); const sYear = sAgs.reduce((s2, a) => s2 + D.annualRevenue(a), 0); const sMin = sAgs.reduce((s2, a) => s2 + (a.durationMin ?? 15), 0);
  const sRev = sAgs.reduce((s2, a) => s2 + D.priceAt(a, todayIso()), 0);
  // pr. år: tid og provision vægtes med antal besøg pr. år (som SkvizBiz)
  const sYearMin = sAgs.reduce((s2, a) => s2 + (a.durationMin ?? 15) * D.visitsPerYear(a), 0);
  const sYearProv = sAgs.reduce((s2, a) => s2 + D.annualRevenue(a) * wageRate(a.routeId), 0);
  const ints = [...new Set(db.agreements.filter((a) => a.active).map((a) => a.intervalWeeks))].sort((a, b) => a - b);
  $view.innerHTML = kTabs() + `<div class="card"><div class="row"><input id="q" placeholder="Søg navn, kundenr., telefon, adresse eller opgave (fx tagrender)" value="${esc(ui.q)}" class="sp"><button data-act="fitCustomer">📍 Hvor passer en ny kunde ind?</button><button class="pri" data-act="newCustomer">+ Ny kunde</button></div>
    <div class="row small" style="margin-top:8px"><select data-kf="group"><option value="">Alle grupper</option>${GROUPS.map((g) => `<option ${ui.kF.group === g ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select>
      <select data-kf="route"><option value="">Alle ruter</option><option value="-" ${ui.kF.route === '-' ? 'selected' : ''}>Uden rute</option>${db.routes.map((r) => `<option value="${r.id}" ${ui.kF.route === r.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select>
      <select data-kf="int"><option value="">Alle intervaller</option>${ints.map((n) => `<option value="${n}" ${ui.kF.int === String(n) ? 'selected' : ''}>${n ? 'Hver ' + n + '. uge' : 'Ikke fast'}</option>`).join('')}</select>
      <select data-kf="flag"><option value="">Alle kunder</option><option value="1" ${ui.kF.flag === '1' ? 'selected' : ''}>⚑ Tjek: flere adresser / andet end vinduesvask (${db.customers.filter((c) => !c.deleted && flagsOf(c).length).length})</option><option value="adr" ${ui.kF.flag === 'adr' ? 'selected' : ''}>⚑ Anden adresse i aftalen – ret før optimering (${db.customers.filter((c) => !c.deleted && adrFix(c).length).length})</option></select>
      ${ui.kF.group || ui.kF.route || ui.kF.int || ui.kF.flag ? '<button class="small" data-act="kFclear">Nulstil filtre</button>' : ''}</div></div>
  ${selAll.length ? `<div class="card selbar"><div class="row"><b>${selAll.length} valgt</b><span>${sAgs.length} aftaler</span><span>Oms./år <b>${kr(Math.round(sYear))}</b> (${kr(Math.round(yearGross(sAgs)))} inkl. moms)</span><span>Tid/år <b>${D.hm(Math.round(sYearMin))}</b> t</span>${sYearMin ? `<span title="Omsætning pr. år / arbejdstid pr. år (uden kørsel)">Oms./time <b>${kr(Math.round(sYear / (sYearMin / 60)))}</b></span><span title="Omsætning × medarbejdersats ÷ arbejdstid pr. år (uden kørsel). Ruter på ejeren regnes med standardsatsen.">Timeløn <b>${kr(Math.round(sYearProv / (sYearMin / 60)))}</b></span>` : ''}<span class="small mute">Pr. gang ${kr(Math.round(sRev))} · ${D.hm(sMin)} t</span><span class="sp"></span>${ui.kF.flag ? `<button class="small" data-act="flagOkSel">✓ Det er i orden (${selAll.filter((c) => flagsOf(c).length).length})</button>` : ''}<button class="small" data-act="kSelClear">Ryd valg</button></div>
    <div class="row" style="margin-top:6px"><button data-act="kBulk" data-v="sms">📱 SMS</button><button data-act="kBulk" data-v="price">💰 Prisregulering</button><button data-act="kBulk" data-v="route">🗺 Flyt til rute</button><button data-act="kBulk" data-v="group">👥 Kundegruppe</button><button data-act="kBulk" data-v="interval">🧾 Fakturainterval</button><button data-act="kBulk" data-v="remember">📝 Husk næste gang</button><button data-act="kBulk" data-v="csv">⬇ Eksportér</button></div></div>` : ''}
  <div class="card"><div class="small mute" style="margin-bottom:6px">${rows.length} kunder${nTask ? ` · ${nTask} er kun fundet på opgaven${pick.length ? ', står nederst' : ''} og vælges enkeltvis` : ''} · klik på en kolonne for at sortere</div><table class="clickable"><tr><th class="w1"><input type="checkbox" data-ksel="__all" ${allSel ? 'checked' : ''} ${pick.length ? '' : 'disabled'} title="${nTask ? 'Vælger kun dem, der er fundet på navn, nummer, telefon eller adresse' : 'Vælg alle viste'}"></th>${th('no', 'Kundenr.')}${th('name', 'Navn / firma')}${th('street', 'Adresse')}${th('zip', 'Postnr.', 'hide-m')}${th('interval', 'Interval', 'hide-m')}${th('route', 'Rute', 'hide-m')}${th('next', 'Næste besøg', 'hide-m')}${th('year', 'Oms./år', 'hide-m')}</tr>
  ${rows.slice(0, 1000).map((x) => { const c = x.c;
    return `<tr data-cust="${c.id}" class="${ui.kSel.has(c.id) ? 'ksel' : ''}"><td><input type="checkbox" data-ksel="${c.id}" ${ui.kSel.has(c.id) ? 'checked' : ''}></td><td class="small">${esc(c.customerNo || c.skvizbizId || '')}</td><td><b>${esc(c.name)}</b>${(() => { const f = flagsOf(c); return f.length ? ` <span class="pill warn" title="${esc(f.join(' · '))}">⚑</span>${ui.kF.flag ? `<div class="small warn-t">${esc(f.join(' · '))}</div>` : ''}` : ''; })()}${taskHits(c).map((a) => `<div class="small">${esc(a.service)} · ${D.hm(a.durationMin ?? 15)} t · rute: <b>${esc(route(a.routeId)?.name || 'ingen')}</b></div>`).join('')}</td><td class="small">${esc(x.a0?.street)}${db.addresses.filter((a) => a.customerId === c.id && !a.archived).length > 1 ? ' <span class="pill">+1</span>' : ''}</td><td class="hide-m small">${esc(x.zip)}</td><td class="hide-m small">${x.ags.map(agrDesc).join(', ') || '–'}</td><td class="hide-m small">${esc(x.routes.join(', '))}</td><td class="hide-m small">${x.next ? fmt(x.next) : ''}</td><td class="hide-m small" style="text-align:right">${x.year ? kr(Math.round(x.year)) : ''}</td></tr>`; }).join('')}</table>${rows.length > 1000 ? '<p class="small mute">Viser de første 1000 – brug søgning/filter.</p>' : ''}</div>`;
  ui._kRows = pick.map((x) => x.c.id);
  $view.querySelectorAll('[data-kf]').forEach((x) => (x.onchange = () => { ui.kF[x.dataset.kf] = x.value; render(); }));
  const qi = document.getElementById('q'); qi.oninput = () => { ui.q = qi.value; const pos = qi.selectionStart; kunder(); const n = document.getElementById('q'); n.focus(); n.setSelectionRange(pos, pos); };
}
function kundekort(c) {
  const adrs = db.addresses.filter((a) => a.customerId === c.id && !a.archived);
  const ags = db.agreements.filter((a) => a.customerId === c.id && (!a.oneOff || nextOpen(a.id))); // en udført enkeltopgave står kun under Besøg
  const vs = db.visits.filter((v) => v.customerId === c.id).sort((a, b) => b.plannedDate.localeCompare(a.plannedDate));
  const t = todayIso();
  const msgs = db.smsMessages.filter((m) => m.customerId === c.id).sort((a, b) => a.at.localeCompare(b.at));
  msgs.forEach((m) => (m.read = true));
  const invs = liveLinks().filter((l) => l.customerId === c.id);
  $view.innerHTML = `<div class="row" style="margin-bottom:10px"><button data-act="back">← Kunder</button><span class="sp"></span>${isAdmin() ? `<button class="pri" data-act="newTask" data-id="${c.id}">+ Ny opgave</button>` : ''}${c.email ? `<a class="btn" href="mailto:${esc(encodeURIComponent(c.email.trim()).replace(/%40/g, '@'))}">✉️ E-mail</a>` : ''}${isAdmin() ? `<button data-act="invNote" data-id="${c.id}">🧾 Besked på faktura</button>` : ''}<button data-act="editCustomer" data-id="${c.id}">Rediger</button><button data-act="exportCustomer" data-id="${c.id}">Hent data (GDPR)</button><button class="bad" data-act="deleteCustomer" data-id="${c.id}">Slet</button></div>
  <div class="grid">
    <div class="card"><h2>${esc(c.name)} ${c.customerNo || c.skvizbizId ? `<span class="small mute">#${esc(c.customerNo || c.skvizbizId)}</span>` : ''}</h2>
      <div>📞 <a href="tel:${esc(D.normalizePhone(c.phone) || '')}">${esc(c.phone)}</a></div>
      ${c.email ? `<div>✉️ ${esc(c.email)}</div>` : ''}
      <div class="small mute">${esc(PAY[c.paymentMethod] ?? 'Bankoverførsel')} · ${esc(c.paymentTerms)} · ${D.isVatFree(c) ? 'Momsfri' : 'Momspligtig'} · e-conomic kundenr.: ${c.economicNumber ?? '<i>ikke oprettet</i>'}${ecoReal() ? ` <button class="small" data-act="ecoLink" data-id="${c.id}">${c.economicSynced ? 'Ret kobling' : 'Kobl'}</button>${c.economicSynced ? ` <button class="small ${c.economicDirty ? 'pri' : ''}" data-act="ecoPush" data-id="${c.id}">${c.economicDirty ? 'Send ændringer til e-conomic' : 'Sammenlign med e-conomic'}</button>` : ''}` : ''}${S.badEan(c) ? `<br><b style="color:var(--bad)">⚠️ EAN "${esc(c.ean)}" er ikke 13 cifre og sendes ikke til e-conomic</b>` : ''}</div>
      <div class="small mute">${esc(c.group || 'Privat kunder')} · ${esc(INVTYPE[c.invoiceType || 'email'])} · ${{ maaned: 'samlet pr. måned', betaler: 'samlet, når egen adresse er taget' }[c.invoiceInterval] || 'faktura ved hvert besøg'}${c.cvr ? ' · CVR ' + esc(c.cvr) : ''}</div>
      <div class="row small" style="margin-top:4px">${c.callBefore ? '<span class="pill warn">📞 Ring før besøg</span>' : ''}${c.smsBefore ? '<span class="pill">SMS før besøg</span>' : ''}${c.smsAfter ? '<span class="pill">SMS efter besøg</span>' : ''}</div>
      ${S.billingText(c.billing) && !c.billTo ? `<div class="small" style="margin-top:4px">🧾 Faktura sendes til: ${c.billing.name ? esc(c.billing.name) + ', ' : ''}${esc(S.billingText(c.billing))}</div>` : ''}
      ${c.billTo && cust(c.billTo) ? `<div class="small" style="margin-top:4px">💳 Faktureres via: <a href="#" data-cust="${c.billTo}">${esc(cust(c.billTo).name)}</a></div>` : ''}
      ${(() => { const kids = db.customers.filter((x) => x.billTo === c.id && !x.deleted); return kids.length ? `<div class="small" style="margin-top:4px">💳 Betaler for ${kids.length}: ${kids.slice(0, 12).map((k) => `<a href="#" data-cust="${k.id}">${esc(k.name)}</a>`).join(', ')}${kids.length > 12 ? ' …' : ''}</div>` : ''; })()}
      ${(() => { const n = S.activeNote(db, c); return n ? `<div class="small" style="margin-top:4px">🧾 Besked på ${n.every ? 'alle fakturaer' : 'næste faktura'}: <i>${esc(n.text)}</i></div>` : ''; })()}
      ${isAdmin() ? (() => { const b = S.balanceOf(db, c.id, t); return (b.n ? `<div style="margin-top:4px">💰 Ikke betalt: <b>${kr(b.open)}</b>${b.overdue ? ` · <b style="color:var(--bad)">forfaldent ${kr(b.overdue)}</b>` : ''} <span class="small mute">(${b.n} faktura${b.n > 1 ? 'er' : ''} fra appen · e-conomic pr. ${fmt(b.asOf)})</span></div>` : '')
        + (b.nUnknown ? `<div class="small mute">❔ ${b.nUnknown} faktura${b.nUnknown > 1 ? 'er' : ''} (${kr(b.unknown)}) uden hentet betalingsstatus – tryk "Hent betalingsstatus" under Fakturering</div>` : ''); })() : ''}
      ${D.wishTime(c) ? `<div style="margin-top:4px">🕗 Besøg <b>${esc(D.wishTimeText(D.wishTime(c)))}</b></div>` : ''}
      ${D.wishDays(c) ? `<div style="margin-top:4px">🗓 Kun <b>${dayNames(D.wishDays(c))}</b></div>${(() => { const w = S.wishBreaks(db, { from: t, customerId: c.id }); return w.length ? `<div class="warnbox">⚠️ Ligger på en anden ugedag: ${w.slice(0, 5).map((v) => fmt(v.plannedDate)).join(', ')}${w.length > 5 ? ' …' : ''}. Det er besøg i dag eller næste arbejdsdag, besøg lagt eller flyttet i hånden, eller dage uden anden mulighed.</div>` : ''; })()}` : ''}
      ${c.rememberNext ? `<div class="warnbox">Husk næste gang: ${esc(c.rememberNext)}</div>` : ''}
      ${S.missedExtras(db).filter((m) => m.customerId === c.id).map((m) => `<div class="warnbox">⏰ Ekstraopgave: ${missedTxt(m)}${missedForget(m)}</div>`).join('')}
      ${(() => { const f = flagsOf(c); return f.length ? `<div class="warnbox">⚑ Tjek: ${esc(f.join(' · '))} ${adrFix(c).map(({ g }) => `<button class="small" data-act="agrAddr" data-id="${g.id}">📍 Flyt "${esc(g.service)}" til egen adresse</button> `).join('')}<button class="small" data-act="flagOk" data-id="${c.id}">✓ Det er i orden</button></div>` : ''; })()}
      ${c.notes ? `<p>${esc(c.notes)}</p>` : ''}
    </div>
    <div class="card"><h2>Adresser</h2>${adrs.map((a) => `<div style="margin-bottom:8px"><b>${esc(a.street)}</b> <a class="small" target="_blank" rel="noopener" href="${mapsDirections(a.street)}">Kør hertil ↗</a> <button class="link small" data-act="editAddress" data-a="${a.id}">✏ Ret adresse</button>${a.lat == null ? ' <span class="pill warn" title="Mangler koordinater – Ret adresse og vælg fra listen">📍?</span>' : ''}${infoBoxes(a, c)}<button class="link small" data-act="obsEdit" data-a="${a.id}" data-c="${c.id}">✏ Beskrivelse og OBS</button>
      <div class="thumbs">${(a.photos || []).map((ph) => `<span class="th"><img src="${ph.src}" data-act="photo" data-src="${ph.id}" data-a="${a.id}" alt=""><button type="button" class="x" data-act="photoDel" data-a="${a.id}" data-p="${ph.id}" title="Slet">✕</button></span>`).join('')}
      <label class="btn small">📷 Tilføj billede<input type="file" accept="image/*" multiple data-photo="${a.id}" hidden></label></div></div>`).join('')}<button data-act="addAddress" data-id="${c.id}">+ Adresse</button></div>
  </div>
  <div class="card"><h2>Serviceaftaler</h2><table class="stack"><tr><th>Ydelse</th><th>Adresse</th><th>Interval</th><th>Sæson</th><th>Rute</th><th>Pris</th><th>Næste gang</th></tr>
    ${ags.map((a) => `<tr class="rowlink" data-act="editAgreement" data-id="${a.id}" title="Klik for at rette aftalen"><td>${esc(a.service)}${a.active ? '' : ' <span class="pill">inaktiv</span>'}<div class="small mute">🧾 Faktura: ${esc(a.invoiceText || a.service)}</div></td><td>${esc(addr(a.addressId)?.street)}</td><td>${agrDesc(a)} · ${D.hm(a.durationMin ?? 15)} t</td><td class="small">${a.seasonMonths?.length ? `md. ${D.seasonRange(a.seasonMonths).join('–')}` : 'Hele året'}</td><td>${esc(route(a.routeId)?.name ?? '–')}</td><td>${kr(D.priceAt(a, todayIso()))}${D.comingPrices(a, todayIso()).length ? `<div class="small mute">${comingTxt(a)}</div>` : ''}</td><td class="small" style="white-space:nowrap">${(() => { const nv = nextOpen(a.id); return nv ? (nv.plannedDate < todayIso() ? `<span style="color:var(--bad)">${fmt(nv.plannedDate)} ikke færdigmeldt</span>` : 'næste ' + fmt(nv.plannedDate)) : '<span class="mute">ingen planlagt</span>'; })()} <span class="mute">›</span></td></tr>`).join('')}
  </table><button data-act="addAgreement" data-id="${c.id}" style="margin-top:8px">+ Aftale</button></div>
  <div class="grid">
    <div class="card"><h2>SMS</h2><div class="msgs">${msgs.map(msgHtml).join('') || '<p class="mute">Ingen beskeder</p>'}</div>
      <div class="row" style="margin-top:8px"><select id="tpl"><option value="">Skabelon…</option>${Object.keys(db.templates).map((k) => `<option>${k}</option>`).join('')}</select></div>
      <textarea id="smsText" placeholder="Skriv besked …"></textarea><div class="row"><span id="smsInfo" class="small mute"></span><span class="sp"></span>
      <button data-act="sendSms" data-id="${c.id}" title="Kun test – kræver SMS-gateway">Gateway (test)</button>
      <a class="btn pri" id="smsOwn" href="#">📱 Send fra min telefon</a></div>
      <p class="small mute">Gratis: åbner telefonens SMS-app med teksten. Beskeden logges her; kundens svar kommer på din telefon.</p></div>
    <div class="card"><h2>Besøg</h2><div style="max-height:380px;overflow:auto"><table><tr><th>Dato</th><th>Ydelse</th><th>Pris</th><th>Status</th></tr>
      ${vs.map((v) => `<tr style="${v.plannedDate === t ? 'font-weight:600' : ''}"><td>${fmt(v.plannedDate)} ${v.plannedDate.slice(0, 4)}${v.plannedDate !== v.rhythmDate ? ' <span class="small mute" title="Grundrytme">(' + fmt(v.rhythmDate) + ')</span>' : ''}</td><td class="small">${esc(v.service)}<br><span class="mute">${esc(addr(v.addressId)?.street)}</span>${v.completion?.note ? `<br>💬 ${esc(v.completion.note)}` : ''}</td><td>${kr(D.visitTotal(v))}</td><td>${pill(v.status)} ${v.status === 'planlagt' || v.status === 'udsat' ? `<button class="small" data-act="visit" data-id="${v.id}">…</button>` : D.offPlan(v) && canUndo(v) ? `<button class="small" data-act="undoReg" data-id="${v.id}">Fortryd</button>` : ''}</td></tr>`).join('')}
    </table></div>
    ${invs.length ? `<h3>Fakturaer</h3>${invs.map((l) => `<div class="small">${l.invoiceNumber ? 'Faktura ' + l.invoiceNumber : 'Kladde ' + (l.draftNumber ?? '–')} · ${l.gross ? `${kr(l.gross)} inkl. moms` : `${kr(l.total)} ekskl. moms`} · <span class="pill ${INV[l.status]}">${INVT[l.status] || l.status}</span> ${invPay(l)}${l.status === 'bogført' && l.payment !== 'betalt' && l.dueDate ? ` <span class="mute">mangler ${kr(D.invoiceRemainder(l))}, forfald ${fmt(l.dueDate)}</span>` : ''}</div>`).join('')}` : ''}</div>
  </div>`;
  $view.querySelectorAll('[data-photo]').forEach((inp) => (inp.onchange = async () => { const a = addr(inp.dataset.photo); a.photos ||= [];
    for (const f of inp.files) { try { a.photos.push({ id: S.uid('ph'), src: await shrinkImage(f), at: new Date().toISOString() }); } catch (err) { toast('Kunne ikke læse billedet'); } }
    S.audit(db, ui.user.id, 'address.photo', a.id); save(); render(); }));
  const tx = document.getElementById('smsText'), info = document.getElementById('smsInfo'), own = document.getElementById('smsOwn');
  const upd = () => { const p = D.smsParts(tx.value); info.textContent = tx.value ? `${p.chars} tegn · ${p.parts} SMS · ${p.encoding}` : ''; own.href = smsLink(D.normalizePhone(c.phone) || '', tx.value); };
  tx.oninput = upd; upd();
  own.onclick = (e) => { if (!tx.value.trim()) { e.preventDefault(); return toast('Skriv en besked først'); }
    logManualSms(c, tx.value.trim()); setTimeout(render, 300); };
  document.getElementById('tpl').onchange = (e) => { const tpl = db.templates[e.target.value]; if (!tpl) return; const nv = vs.filter((v) => v.status === 'planlagt' && v.plannedDate >= t).sort((a, b) => a.plannedDate.localeCompare(b.plannedDate))[0];
    tx.value = D.renderTemplate(tpl, { navn: c.name.split(' ')[0], dato: nv ? fmt(nv.plannedDate) : '', tid: '', nydato: '' }); upd(); };
}
const msgHtml = (m) => `<div class="msg ${m.dir}">${esc(m.text)}<div class="meta">${fmtTs(m.at)} · ${m.dir === 'ud' ? esc(m.status) + (m.parts > 1 ? ` · ${m.parts} dele` : '') + (m.error ? ' · ' + esc(m.error) : '') : esc(m.phone)}</div></div>`;

const GROUPS = ['Privat kunder', 'Erhverv', 'Offentlig', 'Boligforening'];
const INVTYPE = { email: 'Email PDF (A4-faktura)', sms: 'Faktura på SMS', ean: 'EAN (offentlig)', print: 'Papir (A4-faktura udleveres)' };
const timeVal = (s) => { const m = D.clockMin(s); return m == null ? '' : D.clockText(m).padStart(5, '0'); };
const yn = (name, val) => `<select name="${name}"><option value="0" ${!val ? 'selected' : ''}>Nej</option><option value="1" ${val ? 'selected' : ''}>Ja</option></select>`;
function customerForm(c, preset = null) {
  const isNew = !c; c ||= { name: '', phone: '', email: '', notes: '', paymentTerms: 'Netto 8 dage', paymentDays: 8, vatLiable: true, marketingConsent: false, group: 'Privat kunder', invoiceType: 'email', invoiceInterval: 'besoeg' };
  openDlg(`<h2>${isNew ? 'Ny kunde' : 'Rediger kunde'}</h2>
    <h3>Stamoplysninger</h3>
    <div class="row"><label><span>Kundenr.</span><input name="customerNo" value="${esc(c.customerNo || c.skvizbizId || '')}" style="width:120px"></label><label><span>Kundegruppe</span><select name="group">${GROUPS.map((g) => `<option ${g === (c.group || 'Privat kunder') ? 'selected' : ''}>${g}</option>`).join('')}</select></label></div>
    <label><span>Navn / firma *</span><input name="name" required value="${esc(c.name)}"></label>
    ${isNew ? addrField({ label: 'Adresse *', value: preset?.street || '', lat: preset?.lat, lng: preset?.lng }) : ''}
    <div class="row"><label><span>Mobilnr. *</span><input name="phone" required value="${esc(c.phone)}" inputmode="tel"></label><label><span>Fastnet nr.</span><input name="landline" value="${esc(c.landline || '')}" inputmode="tel"></label></div>
    <label><span>E-mail</span><input name="email" type="email" value="${esc(c.email)}"></label>
    <div class="row"><label><span>CVR nr.</span><input name="cvr" value="${esc(c.cvr || '')}" style="width:120px"></label><label><span>Kontaktperson</span><input name="contact" value="${esc(c.contact || '')}"></label></div>
    <h3>Fakturering og betaling</h3>
    <div class="row"><label><span>Fakturatype</span><select name="invoiceType">${Object.entries(INVTYPE).map(([k, v]) => `<option value="${k}" ${k === (c.invoiceType || 'email') ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
    <label><span>Fakturainterval</span><select name="invoiceInterval"><option value="besoeg">Ved hvert besøg</option><option value="maaned" ${c.invoiceInterval === 'maaned' ? 'selected' : ''}>Samlet pr. måned</option><option value="betaler" ${c.invoiceInterval === 'betaler' ? 'selected' : S.jointAllowed(db, !!cloud?.economic) ? '' : 'disabled'}>Saml, til egen adresse er taget</option></select></label>
    <label><span>Betalingsbetingelser: d.d. +</span><input name="paymentDays" type="number" min="0" value="${c.paymentDays ?? 8}" style="width:70px"> dage</label></div>
    <p class="small mute">"Saml, til egen adresse er taget" er til kunder, der betaler for flere adresser: alle husene kommer på én faktura, dagen efter at kundens egen adresse er taget. Fristen regnes derfra, så 8 dage er normalt nok.${S.jointAllowed(db, !!cloud?.economic) ? '' : ' <b>Kan vælges, når den nye serverfunktion er lagt ind i Supabase, og Admin → e-conomic har været åbnet.</b>'}</p>
    <div class="row"><label><span>Betaling</span><select name="paymentMethod">${Object.entries(PAY).map(([k, v]) => `<option value="${k}" ${k === (c.paymentMethod || 'bank') ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
    <label><input type="checkbox" name="vatLiable" ${D.isVatFree(c) ? '' : 'checked'}> Momspligtig</label></div>
    ${c.billTo && cust(c.billTo) ? `<p class="small">💳 Faktureres via <b>${esc(cust(c.billTo).name)}</b> – fakturaen går til betalerens adresse, og betalerens kundekort afgør, om der er moms på.</p>` : ''}
    <label><span>Fakturaadresse</span><select name="billMode"><option value="">Samme som vaskeadressen</option><option value="other" ${S.billingText(c.billing) ? 'selected' : ''}>Anden adresse</option></select></label>
    <div id="billBox" ${S.billingText(c.billing) ? '' : 'hidden'}><label><span>Navn på fakturaen (kun hvis det ikke er kunden)</span><input name="billName" value="${esc(c.billing?.name && c.billing.name !== c.name ? c.billing.name : '')}" placeholder="${esc(c.name || 'fx boligforening, administrator')}"></label>
      ${addrField({ name: 'billStreet', label: 'Fakturaadresse (vej nr, postnr by)', value: S.billingText(c.billing), required: false })}</div>
    <h3>Hvornår kan kunden?</h3>
    <div class="row">${['Man', 'Tir', 'Ons', 'Tor', 'Fre'].map((n, d) => `<label><input type="checkbox" name="wd${d}" ${D.wishDays(c)?.includes(d) ? 'checked' : ''}> ${n}</label>`).join('')}</div>
    <p class="small mute">Ingen valgt = alle hverdage. Kommende besøg flyttes til den nærmeste af dagene, også når en helligdag rykker ruterne. Besøg i dag, næste arbejdsdag og besøg flyttet i hånden bliver liggende.</p>
    <div class="row"><label><span>Tidligst kl.</span><input type="time" name="wFrom" value="${esc(timeVal(c.wish?.from))}"></label><label><span>Senest kl.</span><input type="time" name="wTo" value="${esc(timeVal(c.wish?.to))}"></label></div>
    <p class="small mute">Hvornår vi må komme (ankomst), fx 8:00 til 10:00. Lad stå tomt, hvis det er lige meget. Dagens rækkefølge lægges efter det, når det kan lade sig gøre; ellers vises en advarsel på dagsplanen.</p>
    <h3>Bemærkninger og notater</h3>
    <div class="row"><label><span>Ring før besøg</span>${yn('callBefore', c.callBefore)}</label><label><span>SMS før besøg</span>${yn('smsBefore', c.smsBefore)}</label><label><span>SMS efter besøg</span>${yn('smsAfter', c.smsAfter)}</label><label><input type="checkbox" name="marketingConsent" ${c.marketingConsent ? 'checked' : ''}> Samtykke til markedsførings-SMS</label></div>
    ${isNew ? `<label><span>Husk hver gang (udskrives på ruteplan)</span><input name="access" placeholder="Alt på huset, nøgle under potte …"></label>` : '<p class="small mute">"Husk hver gang" står på hver adresse (ret under Adresser).</p>'}
    <label><span>Husk næste gang (udskrives på ruteplan én gang, slettes ved færdigmelding)</span><input name="rememberNext" value="${esc(c.rememberNext || '')}"></label>
    <label><span>Internt notat (udskrives ikke – undgå følsomme oplysninger)</span><textarea name="notes">${esc(c.notes)}</textarea></label>
    ${isNew ? `<h3>Første aftale</h3>${preset?.routeId ? `<p class="small">📍 Lægges på <b>${esc(route(preset.routeId)?.name)}</b> ${preset.afterName ? `efter ${esc(preset.afterName)}` : 'først'} (rækkefølgen kan rettes under ruten → ↕ Rækkefølge).</p>` : ''}${agreementFields({ routeId: preset?.routeId, durationMin: preset?.durationMin })}` : ''}`,
  (f) => {
    // alt kontrolleres, før noget ændres: en afvist dialog, der annulleres, må ikke have rettet kunden (#118 punkt 3)
    if (!D.normalizePhone(f.phone)) return 'Ugyldigt mobilnummer';
    let billing = null; if (f.billMode === 'other') { const m = (f.billStreet || '').trim().match(/^(.*?),\s*(\d{4})\s+(.+)$/);
      if (!m) return 'Skriv fakturaadressen med postnr. og by (fx Vej 1, 9800 Hjørring) – eller vælg den fra listen';
      billing = { ...(f.billName.trim() ? { name: f.billName.trim() } : {}), address: m[1].trim(), zipCity: `${m[2]} ${m[3].trim()}` }; }
    if (f.wFrom && f.wTo && f.wTo < f.wFrom) return '"Senest kl." skal være efter "Tidligst kl."';
    if (isNew && !(Number(f.price) >= 0)) return 'Ugyldig pris';
    if (!isNew) { const nu = cust(c.id); if (!nu || nu.deleted) return 'Kunden er slettet på en anden enhed'; c = nu; } // synk kan have udskiftet posten, mens dialogen var åben
    const dup = db.customers.find((x) => x !== c && !x.deleted && D.normalizePhone(x.phone) === D.normalizePhone(f.phone));
    if (dup && !confirm(`${dup.name} har samme nummer. Gem alligevel?`)) return false;
    const contact = () => JSON.stringify([c.name, c.phone, c.landline, c.email, c.cvr, S.billingText(c.billing)]); const before = contact();
    Object.assign(c, { customerNo: f.customerNo.trim(), group: f.group, name: f.name.trim(), phone: f.phone.trim(), landline: f.landline.trim(), email: f.email.trim(), cvr: f.cvr.trim(), contact: f.contact.trim(),
      invoiceType: f.invoiceType, invoiceInterval: f.invoiceInterval, paymentDays: Math.max(0, +f.paymentDays || 0), paymentTerms: `Netto ${Math.max(0, +f.paymentDays || 0)} dage`, paymentMethod: f.paymentMethod, vatLiable: !!f.vatLiable,
      callBefore: f.callBefore === '1', smsBefore: f.smsBefore === '1', smsAfter: f.smsAfter === '1', marketingConsent: !!f.marketingConsent, rememberNext: f.rememberNext.trim(), notes: f.notes });
    c.billing = billing; const was = JSON.stringify(D.wishDays(c)), wd = [0, 1, 2, 3, 4].filter((d) => f['wd' + d]); const { from: _f, to: _t, ...wish } = c.wish || {}; if (f.wFrom) wish.from = f.wFrom; if (f.wTo) wish.to = f.wTo; if (isNew && wd.length && wd.length < 5) wish.days = wd; if (Object.keys(wish).length) c.wish = wish; else delete c.wish; // ugedagene på en kendt kunde rettes i setWishDays
    if (c.economicSynced && contact() !== before) c.economicDirty = true; // sendes kun til e-conomic, når Jim vælger det på kundekortet (#111 fare 11)
    if (isNew) {
      c.id = S.uid('c'); db.customers.push(c);
      const same = preset && f.street.trim() === preset.street;
      const a = { id: S.uid('adr'), customerId: c.id, street: f.street.trim(), lat: same ? preset.lat : num(f.lat), lng: same ? preset.lng : num(f.lng), access: f.access || '' }; db.addresses.push(a);
      const err = saveAgreement(null, c.id, a.id, f); if (err) return err;
      if (preset?.routeId && f.routeId === preset.routeId) { const r = route(preset.routeId); const o = (r.order || []).filter((x) => x !== a.id); const i = preset.afterAddressId ? o.indexOf(preset.afterAddressId) + 1 : 0; o.splice(i, 0, a.id); r.order = o; }
      ui.customer = c.id; ui.tab = 'kunder';
    }
    if (!isNew && JSON.stringify(D.wishDays({ wish: { days: wd } })) !== was) { const sn = S.dateSnap(db); S.setWishDays(db, c.id, wd, todayIso(), levelOpts()); const ds = S.changedDates(db, sn); toast((ds.length ? 'Kundens ugedage er gemt, og kommende besøg er flyttet' : 'Kundens ugedage er gemt') + overCapNote(ds)); }
    S.audit(db, ui.user.id, isNew ? 'customer.create' : 'customer.edit', c.id);
  });
  const bm = document.querySelector('#dlgBody [name=billMode]'); if (bm) bm.onchange = () => { document.getElementById('billBox').hidden = !bm.value; if (bm.value) document.querySelector('#dlgBody [name=billStreet]').focus(); };
}
/** "Hvor passer kunden ind?": billigste indsættelse i hver fast rute (luftlinje), de bedste regnes efter med Google. */
function fitDialog() {
  if (!db.settings.googleKey) return toast('Kræver Google-nøgle (Admin → Kørsel og Google Maps)');
  openDlg(`<h2>📍 Hvor passer en ny kunde ind?</h2>${addrField({ autofocus: true })}
    <label><span>Forventet tid hos kunden (min)</span><input name="dur" type="number" min="1" value="20" style="width:90px"></label><div id="fitOut"></div>`, async (f) => {
    const out = document.getElementById('fitOut'); out.innerHTML = '<p class="mute">Finder adressen …</p>';
    const [pt] = num(f.lat) != null ? [{ lat: num(f.lat), lng: num(f.lng) }] : await DP.googleGeocode(db.settings.googleKey, [f.street.trim()]); if (!pt) return 'Google kunne ikke finde adressen – tjek stavning og postnr.';
    const np = { ...pt, street: f.street.trim() }; const st = startPoint(); const km = (a, b) => (DP.km(a, b) ?? 50) * 1.3;
    const cands = [];
    for (const r of db.routes) {
      const live = new Set(db.agreements.filter((a) => a.routeId === r.id && a.active !== false).map((a) => a.addressId));
      const seq = [...(r.order || []).filter((id) => live.has(id)), ...[...live].filter((id) => !(r.order || []).includes(id))].map((id) => addr(id)).filter((a) => a?.lat != null);
      if (!seq.length) continue;
      const ends = st?.lat != null ? [st, ...seq, st] : seq; let best = null;
      for (let i = 0; i <= ends.length - (st?.lat != null ? 2 : 0); i++) {
        const prev = ends[i - 1], next = ends[i]; if (!prev && !next) continue;
        const c = (prev ? km(prev, np) : 0) + (next ? km(np, next) : 0) - (prev && next ? km(prev, next) : 0);
        if (!best || c < best.c) best = { c, pos: st?.lat != null ? i - 1 : i };
      }
      cands.push({ r, seq, ...best });
    }
    if (!cands.length) return 'Ingen ruter med koordinater – brug "Hent koordinater" under Admin først';
    cands.sort((a, b) => a.c - b.c); const top = cands.slice(0, 4);
    out.innerHTML = '<p class="mute">Beregner køretid med Google …</p>';
    const res = [];
    for (const x of top) {
      const without = x.seq; const withNew = [...x.seq.slice(0, x.pos), np, ...x.seq.slice(x.pos)];
      try { const [a, b] = await Promise.all([DP.googleDay(db.settings.googleKey, { start: st, stops: without, optimize: false }), DP.googleDay(db.settings.googleKey, { start: st, stops: withNew, optimize: false })]);
        const sa = DP.sumLegs(a.legs), sb = DP.sumLegs(b.legs); res.push({ ...x, extraMin: Math.round((sb.sec - sa.sec) / 60), extraKm: (sb.m - sa.m) / 1000, driveMin: Math.round(sb.sec / 60) }); }
      catch (e) { res.push({ ...x, error: e.message }); }
    }
    res.sort((a, b) => (a.extraMin ?? 999) - (b.extraMin ?? 999)); ui._fit = { np, dur: +f.dur || 20, res };
    const work = (r) => db.agreements.filter((a) => a.routeId === r.id && a.active !== false).reduce((t, a) => t + (a.durationMin ?? 15), 0);
    out.innerHTML = `<table class="stack"><tr><th>Rute</th><th>Kører</th><th>Ekstra kørsel</th><th>Ny rutetid</th><th></th></tr>${res.map((x, i) => { const nd = D.nextRouteDate(x.r, todayIso());
      const after = x.pos > 0 ? x.seq[x.pos - 1] : null;
      return `<tr><td><b>${esc(x.r.name)}</b><div class="small mute">${after ? 'efter ' + esc(cust(after.customerId)?.name) : 'som første'}</div></td><td class="small">hver ${x.r.intervalWeeks}. uge${nd ? ' · næste ' + fmt(nd) : ''}<br>${esc(emp(x.r.employeeId)?.name || '')}</td>
        <td>${x.error ? `<span class="warn-t small">${esc(x.error)}</span>` : `<b>+${x.extraMin} min</b><div class="small mute">+${x.extraKm.toFixed(1)} km</div>`}</td>
        <td class="small">${x.error ? '' : D.hm(work(x.r) + (+f.dur || 20) + x.driveMin) + ' t'}</td><td><button type="button" class="${i === 0 ? 'pri' : ''}" data-act="fitPick" data-i="${i}">Opret kunde her</button></td></tr>`; }).join('')}</table>
      <p class="small mute">Placeringen er der, hvor kunden giver mindst omvej i rutens faste rækkefølge. Ny rutetid = arbejde + kørsel (Google).</p>`;
    return false;
  }, 'Luk');
  const ok = document.querySelector('#dlgBody button[value=ok]'); if (ok) ok.textContent = 'Find bedste rute';
}
/** Fælles handlinger på valgte kunder */
function bulkCustomers(kind) {
  const cs = [...ui.kSel].map((id) => cust(id)).filter((c) => c && !c.deleted); if (!cs.length) return;
  const ids = cs.map((c) => c.id); const n = cs.length;
  if (kind === 'price') return priceDialog({ type: 'customers', ids });
  if (kind === 'csv') { const rows = [['Kundenr', 'Navn', 'Adresse', 'Telefon', 'E-mail', 'Gruppe', 'Ydelse', 'Pris ekskl. moms', 'Interval (uger)', 'Rute']];
    for (const c of cs) { const a0 = db.addresses.find((a) => a.customerId === c.id && !a.archived) || db.addresses.find((a) => a.customerId === c.id); const ags = db.agreements.filter((a) => a.customerId === c.id && a.active);
      for (const ag of ags.length ? ags : [null]) rows.push([c.customerNo || '', c.name, a0?.street || '', c.phone || '', c.email || '', c.group || '', ag?.service || '', ag ? String(D.priceAt(ag, todayIso())).replace('.', ',') : '', ag?.intervalWeeks ?? '', route(ag?.routeId)?.name || '']); }
    const csv = rows.map((r) => r.map((x) => `"${String(x).replace(/"/g, '""')}"`).join(';')).join('\r\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' })); a.download = `kunder-${todayIso()}.csv`; a.click(); S.audit(db, ui.user.id, 'customers.export', '-', { n }); return; }
  if (kind === 'sms') return openDlg(`<h2>📱 SMS til ${n} kunder</h2><label><span>Besked ({navn} = fornavn)</span><textarea name="text" required rows="4">Hej {navn}. </textarea></label><p class="small mute">Næste skridt: tryk på hver kunde – telefonens SMS-app åbner med teksten.</p>`, (f) => {
    ui._smsList = cs.filter((c) => D.normalizePhone(c.phone)).map((c) => ({ c, text: D.renderTemplate(f.text, { navn: c.name.split(' ')[0] }) }));
    setTimeout(() => openDlg(`<h2>Send SMS (${ui._smsList.length})</h2>${ui._smsList.map((x, i) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0"><div class="sp"><b>${esc(x.c.name)}</b><div class="small mute">${esc(x.text)}</div></div><a class="btn pri" data-smsi="${i}" href="${smsLink(D.normalizePhone(x.c.phone), x.text)}">📱 Send</a></div>`).join('')}`, null, 'Luk'), 50); });
  if (kind === 'group') return openDlg(`<h2>👥 Kundegruppe for ${n} kunder</h2><label><span>Ny gruppe</span><select name="g">${GROUPS.map((g) => `<option>${esc(g)}</option>`).join('')}</select></label>`, (f) => { cs.forEach((c) => (c.group = f.g)); S.audit(db, ui.user.id, 'customers.group', '-', { n, group: f.g }); toast(`${n} kunder flyttet til ${f.g}`); });
  if (kind === 'interval') return openDlg(`<h2>🧾 Fakturainterval for ${n} kunder</h2><label><span>Faktura</span><select name="iv"><option value="besoeg">Ved hvert besøg</option><option value="maaned">Samlet pr. måned</option>${S.jointAllowed(db, !!cloud?.economic) ? '<option value="betaler">Saml, til egen adresse er taget</option>' : ''}</select></label>`, (f) => { cs.forEach((c) => (c.invoiceInterval = f.iv)); S.audit(db, ui.user.id, 'customers.invoiceInterval', '-', { n, v: f.iv }); toast('Fakturainterval opdateret'); });
  if (kind === 'remember') return openDlg(`<h2>📝 Husk næste gang – ${n} kunder</h2><label><span>Tekst (udskrives på ruteseddel én gang)</span><input name="t" required></label>`, (f) => { cs.forEach((c) => (c.rememberNext = f.t.trim())); S.audit(db, ui.user.id, 'customers.remember', '-', { n }); toast('Gemt på ' + n + ' kunder'); });
  if (kind === 'route') { const ags = db.agreements.filter((a) => a.active && ids.includes(a.customerId));
    return openDlg(`<h2>🗺 Flyt ${n} kunder til rute</h2><label><span>Rute</span><select name="r">${db.routes.map((r) => `<option value="${r.id}">${esc(r.name)} (hver ${r.intervalWeeks}. uge · næste ${fmt(D.nextRouteDate(r, todayIso()) || todayIso())})</option>`).join('')}</select></label>
      <p class="small"><b>Alle aftaler for de valgte kunder flyttes (${ags.length}):</b></p><div class="small" style="max-height:200px;overflow:auto"><table><tr><th>Kunde</th><th>Ydelse</th><th>Rute nu</th></tr>${ags.map((a) => `<tr><td>${esc(cust(a.customerId)?.name)}</td><td>${esc(a.service)}</td><td>${esc(route(a.routeId)?.name || 'ingen')}</td></tr>`).join('')}</table></div>
      <p class="small">Skal kun én af kundens aftaler flyttes, så ret den på kundekortet. Fremtidige besøg planlægges om på rutens dage fra næste gang den kører. Udførte besøg røres ikke. Kunderne sættes sidst i rutens rækkefølge (ret under ruten → ↕ Rækkefølge).</p>`, (f) => {
      const r = S.moveToRoute(db, ui.user, ags.map((a) => a.id), f.r, todayIso(), D.addDays(todayIso(), 120)); toast(`${r.moved} aftaler flyttet · ${r.visits} besøg planlagt fra ${fmt(r.anchor)}`); }); }
}
/** Prisregulering med forhåndsvisning */
function priceDialog(preset) {
  const d = new Date(); const next1 = new Date(d.getFullYear(), d.getMonth() + 1, 1); const iso = `${next1.getFullYear()}-${String(next1.getMonth() + 1).padStart(2, '0')}-01`;
  openDlg(`<h2>💰 Prisregulering</h2>
    <div class="row"><label><span>Ændring</span><input name="value" type="number" step="0.1" value="3" style="width:90px"></label><label><span>&nbsp;</span><select name="mode"><option value="pct">%</option><option value="kr">kr (ekskl. moms)</option></select></label>
      <label><span>Afrunding</span><select name="round"><option value="1">hele kr</option><option value="5">nærmeste 5 kr</option><option value="0">ingen</option></select></label><label><span>Fra dato</span><input name="from" type="date" value="${iso}"></label></div>
    <label><span>Gælder</span><select name="filter">${preset?.type === 'customers' ? `<option value="customers|">Valgte kunder (${preset.ids.length})</option>` : ''}<option value="all|">Alle aktive aftaler</option>${GROUPS.map((g) => `<option value="group|${esc(g)}">Kundegruppe: ${esc(g)}</option>`).join('')}${db.routes.map((r) => `<option value="route|${r.id}">Rute: ${esc(r.name)}</option>`).join('')}</select></label>
    <div id="pvOut"></div>`, (f) => {
    const opt = optsOf(f); if (!opt.from) return 'Vælg en dato'; const { rows } = S.priceAdjust(db, ui.user, opt); if (!rows.length) return 'Ingen aftaler ændres';
    if (!confirm(`Ændr prisen på ${rows.length} aftaler fra ${fmt(opt.from)}? Besøg fra datoen får den nye pris. Besøg før datoen beholder den gamle, også hvis de bookes senere.`)) return false;
    const r = S.priceAdjust(db, ui.user, { ...opt, apply: true }); save();
    toast(`${r.sum.n} aftaler og ${r.sum.visits} planlagte besøg opdateret`);
    setTimeout(() => priceSmsDialog(r.rows, opt.from), 50);
  });
  const optsOf = (f) => { const [type, value] = String(f.filter).split('|'); return { mode: f.mode, value: Number(f.value) || 0, round: Number(f.round), from: f.from, filter: { type, value, ids: preset?.ids } }; };
  const body = document.getElementById('dlgBody');
  const pv = () => { const f = Object.fromEntries(new FormData(body)); const { rows, sum } = S.priceAdjust(db, ui.user, optsOf(f));
    document.getElementById('pvOut').innerHTML = `<p><b>${sum.n}</b> aftaler · årlig omsætning <b>${kr(Math.round(sum.oldYear))}</b> → <b>${kr(Math.round(sum.newYear))}</b> (${sum.newYear >= sum.oldYear ? '+' : ''}${kr(Math.round(sum.newYear - sum.oldYear))})</p>
      <div style="max-height:260px;overflow:auto"><table><tr><th>Kunde</th><th>Ydelse</th><th style="text-align:right">Før</th><th style="text-align:right">Efter</th></tr>${rows.slice(0, 200).map((r) => `<tr class="small"><td>${esc(r.c.name)}</td><td>${esc(r.a.service)}</td><td style="text-align:right">${kr(r.old)}</td><td style="text-align:right"><b>${kr(r.new)}</b></td></tr>`).join('')}</table></div>`; };
  body.oninput = () => document.getElementById('pvOut') && pv(); pv();
  const ok = body.querySelector('button[value=ok]'); if (ok) ok.textContent = 'Gennemfør';
}
function priceSmsDialog(rows, from) {
  const byC = new Map(); for (const r of rows) if (D.normalizePhone(r.c.phone)) byC.set(r.c.id, [...(byC.get(r.c.id) || []), r]);
  ui._smsList = [...byC.values()].map((rs) => { const c = rs[0].c; const pr = rs.map((r) => `${r.a.service}: ${kr(withVat(c.id, r.new))}`).join(', '); const vatTxt = D.isVatFree(S.payerOf(db, c)) ? '' : ' inkl. moms';
    return { c, text: `Hej ${c.name.split(' ')[0]}. Fra ${fmt(from)} ${from.slice(0, 4)} er prisen ${pr}${vatTxt}. Har du spørgsmål, så ring endelig. Mvh. Sindal Vinduespolering` }; });
  if (!ui._smsList.length) return;
  openDlg(`<h2>Giv kunderne besked (${ui._smsList.length})</h2><p class="small mute">Tryk på hver kunde – telefonens SMS-app åbner med teksten. Ret teksten i SMS-appen, hvis du vil.</p>
    ${ui._smsList.map((x, i) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0"><div class="sp"><b>${esc(x.c.name)}</b><div class="small mute">${esc(x.text)}</div></div><a class="btn pri" data-smsi="${i}" href="${smsLink(D.normalizePhone(x.c.phone), x.text)}">📱 Send</a></div>`).join('')}`, null, 'Luk');
}
/** Næste åbne (planlagte/udsatte) besøg for en aftale */
const nextOpen = (agId) => db.visits.filter((v) => v.agreementId === agId && (v.status === 'planlagt' || v.status === 'udsat')).sort((x, y) => x.plannedDate.localeCompare(y.plannedDate))[0] || null;
/** Kommende priser på en aftale, fx "222 kr fra man. 1/2 2027" */
const comingTxt = (a) => D.comingPrices(a, todayIso()).map((x) => `${kr(x.price)} fra ${fmt(x.from)} ${x.from.slice(0, 4)}`).join(', ');
function agreementFields(a) {
  const dm = a.durationMin ?? 15;
  return `<label style="display:block"><span>Opgave (beskrivelse af arbejdet – vises i dagsruten)</span><input name="service" value="${esc(a.service ?? 'Vinduespudsning ude')}" style="width:100%;box-sizing:border-box"></label>
  <label style="display:block"><span>🧾 Tekst på faktura (tom = samme som opgaven)</span><input name="invoiceText" value="${esc(a.invoiceText || '')}" placeholder="Vinduesvask" style="width:100%;box-sizing:border-box"></label>
  <div class="row"><label><span>Pris ekskl. moms</span><input name="price" type="number" min="0" step="any" value="${a.id ? D.priceAt(a, todayIso()) : a.price ?? 300}" style="width:110px"></label>${a.id ? `<input type="hidden" name="priceWas" value="${D.priceAt(a, todayIso())}">` : ''}
  <label><span>Interval</span><select name="intervalWeeks">${[0, 1, 2, 3, 4, 6, 8, 10, 12, 16, 26, 52].map((n) => `<option value="${n}" ${n === (a.intervalWeeks ?? 4) ? 'selected' : ''}>${n ? 'Hver ' + n + '. uge' : 'Ikke fast'}</option>`).join('')}</select></label>
  <label><span>Tid</span><span class="row" style="gap:4px;align-items:center"><input name="durH" type="number" min="0" max="99" value="${Math.floor(dm / 60)}" style="width:64px"> t <input name="durM" type="number" min="0" max="59" step="1" value="${dm % 60}" style="width:64px"> min</span></label>
  <label><span>Rute</span><select name="routeId"><option value="">Ingen</option>${db.routes.map((r) => `<option value="${r.id}" ${r.id === a.routeId ? 'selected' : ''}>${esc(r.name)} (hver ${r.intervalWeeks}. uge)</option>`).join('')}</select></label></div>
  ${a.id && D.comingPrices(a, todayIso()).length ? `<div class="warnbox small">💰 Ny pris: ${comingTxt(a)}. Ændrer du prisen ovenfor, gælder den med det samme, og den nye pris bortfalder.<label class="chk"><input type="checkbox" name="dropNext"> Fjern den nye pris</label></div>` : ''}
  <div class="row">${a.id ? `<input type="hidden" name="anchorDate" value="${a.anchorDate ?? ''}">` : `<label><span>Første besøg (tom = næste gang ruten kører)</span><input name="anchorDate" type="date" value="${a.anchorDate ?? ''}"></label>`}
  <label><span>Sæson fra–til (måned)</span><input name="sFrom" type="number" min="1" max="12" value="${D.seasonRange(a.seasonMonths)[0]}" style="width:60px"> – <input name="sTo" type="number" min="1" max="12" value="${D.seasonRange(a.seasonMonths)[1]}" style="width:60px"></label></div>
  ${a.id ? `<label><input type="checkbox" name="active" ${a.active ? 'checked' : ''}> Aktiv</label>` : `<label><span>Adgangsforhold</span><input name="access" placeholder="Nøgle, kode, hund …"></label>`}`;
}
function saveAgreement(a, customerId, addressId, f) {
  const price = Number(f.price); if (!(price >= 0)) return 'Ugyldig pris';
  const sf = +f.sFrom, st = +f.sTo; const months = []; for (let m = sf; ; m = (m % 12) + 1) { months.push(m); if (m === st || months.length > 12) break; }
  const anchorDate = f.anchorDate || D.nextRouteDate(route(f.routeId), todayIso()) || todayIso();
  const dur = f.durH != null || f.durM != null ? (+f.durH || 0) * 60 + (+f.durM || 0) : +f.durationMin;
  const vals = { service: f.service.trim(), invoiceText: (f.invoiceText || '').trim(), price, intervalWeeks: +f.intervalWeeks, durationMin: Math.max(1, dur || 15), routeId: f.routeId || null, anchorDate, seasonMonths: months.length >= 12 ? [] : months };
  if (!a) { a = { id: S.uid('ag'), customerId, addressId, active: true, ...vals }; db.agreements.push(a); }
  else S.updateAgreement(db, a, { ...vals, price: price === Number(f.priceWas) ? undefined : price, dropNext: !!f.dropNext, active: !!f.active }, todayIso()); // urørt prisfelt ændrer ikke prisen
  if (a.active) { const mine = db.visits.filter((v) => v.agreementId === a.id); db.visits.push(...S.visitsOf(db, a, todayIso() > a.anchorDate ? todayIso() : a.anchorDate, D.addDays(todayIso(), 120), mine)); }
  S.audit(db, ui.user.id, 'agreement.save', a.id, vals);
  if (!D.agreementFitsRoute(a, route(a.routeId))) setTimeout(() => toast(`Bemærk: aftalen følger ikke rutens rytme (${routeWhen(route(a.routeId))}). Tjek interval/startdato.`), 50);
}

/* ---------------- Kalender (uge) ---------------- */
/** Advarsler øverst i kalenderen (erstatter Overblik). */
/** Driftspåmindelser i appen (vises fra datoen og indtil "Klaret"). Se vindue/docs/DRIFT.md. */
const DRIFT = [
  { id: 'google-trial', from: '2027-01-10', text: 'Google Cloud-prøven udløber ca. 31/1 – opgradér til fuld konto (Billing → Upgrade), ellers stopper Google-køretiderne.' },
  { id: 'supabase-pro', from: '2027-01-10', text: 'Supabase: køb Pro-planen før rigtig drift (gratis-projekter pauses efter 7 dage uden brug).' },
];
function alertsStrip() {
  const t = todayIso(); const out = [];
  const overdue = db.visits.filter((v) => (v.status === 'planlagt' || v.status === 'udsat') && v.plannedDate < t);
  if (overdue.length && isAdmin()) out.push(`<span class="alert">⏰ ${overdue.length} besøg i fortiden er ikke færdigmeldt <button data-act="showOverdue">Vis</button></span>`);
  const nd = D.nextWorkday(D.addDays(t, 1), db.closedDays); const tm = db.visits.filter((v) => v.plannedDate === nd && v.status === 'planlagt');
  const sent = new Set(db.smsMessages.filter((m) => m.clientRef?.startsWith('varsel:')).map((m) => m.clientRef.slice(7)));
  const left = tm.filter((v) => !sent.has(v.id) && D.normalizePhone(cust(v.customerId)?.phone)).length;
  const fp = isAdmin() ? fixedProposals().length : 0;
  if (fp) out.push(`<span class="alert">➕ ${fp} fast${fp > 1 ? 'e' : ''} ydelse${fp > 1 ? 'r' : ''} foreslået fra ruten <button data-act="showFixed">Tag stilling</button></span>`);
  const ms = isAdmin() ? missedIdle().length : 0;
  if (ms) out.push(`<span class="alert">⏰ ${ms} ekstraopgave${ms > 1 ? 'r' : ''} blev ikke lavet, og kunden har ikke et nyt besøg <button data-act="showMissed">Vis</button></span>`);
  if (left) out.push(`<span class="alert">📱 SMS til ${fmt(nd)}: ${left} mangler <button data-act="smsTomorrow">Send</button></span>`);
  const dbl = dblGroups();
  if (dbl.length && isAdmin()) out.push(`<span class="alert">⚠️ ${dbl.length} mulige dobbeltbookinger <button data-act="showDbl">Vis</button></span>`);
  if (isAdmin()) {
    const fl = db.visits.filter(isFlagged);
    if (fl.length) out.unshift(`<span class="alert" style="border-color:var(--bad)">🔔 ${fl.length} kunde${fl.length > 1 ? 'r' : ''} meldt udsat <button data-act="showFlags">Tag stilling</button></span>`);
    // ugentlig backup
    const lb = db.settings.lastBackupAt; const age = lb ? Math.floor((Date.now() - Date.parse(lb)) / 864e5) : null;
    if (db.settings.realData && (age == null || age >= 7)) out.push(`<span class="alert">💾 ${age == null ? 'Der er ikke taget backup endnu' : `Sidste backup er ${age} dage gammel`} <button data-act="backup">Download backup</button></span>`);
    // driftspåmindelser (se docs/DRIFT.md)
    for (const d of DRIFT) if (t >= d.from && !db.settings.driftDone?.[d.id]) out.push(`<span class="alert">🔔 ${d.text} <button data-act="driftOk" data-id="${d.id}">Klaret</button></span>`);
    const sw = S.strandedWork(db).length; if (sw) out.unshift(`<span class="alert" style="border-color:var(--bad)">⚠️ ${sw} udført arbejde fra før kundedata blev ryddet <button data-tab="faktura">Tag stilling</button></span>`);
    const od = overdueLinks();
    if (od.length) out.push(`<span class="alert">💸 ${od.length} faktura${od.length > 1 ? 'er' : ''} ikke betalt til tiden (${kr(Math.round(od.reduce((s2, l) => s2 + D.invoiceRemainder(l), 0)))}) <button data-tab="faktura">Vis</button></span>`);
    const bad = liveLinks().filter((l) => l.status === 'fejl' || l.status === 'kobling' || l.missing || (l.status === 'kladde' && (l.attempts || 0) >= 3));
    if (bad.length) out.push(`<span class="alert">⚠️ ${bad.length} faktura${bad.length > 1 ? 'er' : ''} kunne ikke laves i e-conomic <button data-tab="faktura">Vis</button></span>`);
  }
  const chk = dataCheck().slice(0, 2).reduce((s2, [, it]) => s2 + it.length, 0);
  if (chk && isAdmin()) out.push(`<span class="alert">📋 ${chk} ting at tjekke i data <button data-act="showCheck">Vis</button></span>`);
  return out.length ? `<div class="alerts">${out.join('')}</div>` : '';
}
/** Økonomi for en mængde besøg (som SkvizBiz' "Total for uge"). */
/** Sats til "beregnet timeløn": rutens medarbejdersats, eller standardsatsen hvis ruten står på ejeren (0 %) – så tallet kan sammenlignes. */
const wageRate = (routeId) => { const r = emp(route(routeId)?.employeeId)?.commissionRate; return r > 0 ? r : (db.settings.commissionRate ?? 0.35); };
const WAGE_TIP = `Beregnet timeløn = omsætning × medarbejdersats ÷ (arbejde + kørsel). Ruter på ejeren regnes med standardsatsen (${Math.round((db.settings.commissionRate ?? 0.35) * 100)} %).`;
function econ(vs) {
  const live = vs.filter((v) => v.status !== 'aflyst' && v.status !== 'forgaeves');
  const sum = live.reduce((s2, v) => s2 + D.visitTotal(v), 0); const min = mins(live);
  const prov = live.reduce((s2, v) => s2 + D.visitTotal(v) * ((v.split?.length ? v.split : defaultSplit(v)).reduce((t2, x) => t2 + x.pct, 0) / 100), 0);
  // kørsel = andel af dagenes samlede tur (Google hvis beregnet, ellers skøn) – samme tal som "Dagen …" i kalenderen
  const dr = driveOf(live); const drive = dr.min; const total = (min + drive) / 60; // timer i alt = arbejde + kørsel
  const wp = live.reduce((t2, v) => t2 + D.visitTotal(v) * wageRate(v.routeId), 0);
  return { n: live.length, sum, gross: live.reduce((t2, v) => t2 + visitGross(v), 0), min, km: dr.km, drive, google: !dr.est && !!db.settings.googleKey && live.length > 0, gWait: false, prov, perHour: total ? sum / total : 0, wage: total ? wp / total : 0 };
}
/** Kalenderens tidsskala tilpasses, så alle adresser i hver ruteblok kan stå inden for blokkens tidshøjde (blokkene passer i længden). */
function fitTimeline() {
  const tl = document.querySelector('.timeline'); if (!tl || !window.matchMedia?.('(min-width: 821px)').matches) return;
  tl.style.removeProperty('--pxm'); tl.classList.remove('compact');
  const measure = () => { let need = 1.5; for (const b of tl.querySelectorAll('.rblock')) { const m = parseFloat(b.style.getPropertyValue('--min')) || 20; need = Math.max(need, (b.scrollHeight + 2) / m); } return need; };
  let need = measure(); if (need > 2.2) { tl.classList.add('compact'); need = measure(); } // mindre skrift før kalenderen bliver meget høj
  if (need > 1.5) tl.style.setProperty('--pxm', Math.min(5, need).toFixed(2) + 'px');
}
/** Hele dagen som én tur: arbejde + kørsel (dagsplanens Google-tal hvis gemt, ellers luftlinje-skøn i bedste rækkefølge). */
/** Dagens besøg for den, der pudser (uden aflyste og uden Tagrenderens – den udføres af en anden). */
const isOther = (v) => S.freeRoute(route(v.routeId));
// #114: et bevidst manuelt valg må lægge en dag over grænsen (også 9 t) – valget gemmes, og der vises en konkret advarsel (ingen blokering)
const dayNames = (ds) => ds.map((d) => ['mandag', 'tirsdag', 'onsdag', 'torsdag', 'fredag'][d]).join(', ').replace(/, ([^,]*)$/, ' og $1');
/** Advarsel efter et valg: dage over grænsen og kunder på en ugedag, de ikke kan. Valget er gemt alligevel. */
const overCapNote = (dates) => capNote(dates) + wishNote(dates) + lateNote(dates);
const lateNote = (dates) => { const xs = [...new Set(dates)].filter((d) => d >= todayIso()).slice(0, 10).flatMap((d) => lateOn(d).map((x) => ({ ...x, d }))); return xs.length ? ` · ⚠️ ${fmt(xs[0].d)}: ${lateTxt(xs[0])}${xs.length > 1 ? ` og ${xs.length - 1} mere` : ''}` : ''; };
const wishNote = (dates) => { const w = S.wishBreaks(db, { dates, from: todayIso() }); return w.length ? ` · ⚠️ ${w.slice(0, 2).map((v) => `${cust(v.customerId)?.name} kan kun ${dayNames(D.wishDays(cust(v.customerId)))} (ligger ${fmt(v.plannedDate)})`).join(', ')}${w.length > 2 ? ` og ${w.length - 2} mere` : ''}` : ''; };
const capNote = (dates) => { const cm = S.hardCapMin(db.settings.maxDayH); const ow = S.overCapDays(db, dates, cm, { start: startPoint(), factor: db.settings.driveFactor || 1, stopMin: Number(db.settings.stopMin) || 0, isOther, lenOf: (d) => { const vs = dayVisits(d); return vs.some(winOf) ? dayLen(d, vs) : null; } });
  return ow.length ? ` · ⚠️ ${ow.slice(0, 3).map((x) => `${fmt(x.d)} bliver ${D.hm(x.total)} (${D.hm(x.over)} over ${D.hm(cm)}${x.wait ? `, heraf ${D.hm(x.wait)} ventetid` : ''})`).join(', ')}${ow.length > 3 ? ` og ${ow.length - 3} dag(e) mere` : ''} – valget er gemt` : ''; };
/** Længste arbejdsdag (arbejde + kørsel), før slutningen af turen rykkes til næste dag. */
const capMin = () => (Number(db.settings.maxDayH) || 9) * 60;
const levelOpts = () => (db.settings.levelDays === false ? null : { fromIso: db.settings.levelStart || null, capMin: capMin(), start: startPoint(), isOther, factor: db.settings.driveFactor || 1, stopMin: Number(db.settings.stopMin) || 0 });
const dayVisits = (d, vs = db.visits.filter((v) => v.plannedDate === d)) => vs.filter((v) => v.plannedDate === d && !D.offPlan(v) && v.status !== 'aflyst' && v.status !== 'forgaeves' && !isOther(v));
/** Google-køretid for alle dage som standard: hentes automatisk (højst én gang pr. ændring af dagen) og gemmes på dagen. */
function ensureDayGoogle(d) {
  if (!db.settings.googleKey || !startPoint()) return; const vs = dayVisits(d); if (!vs.length || dayLegsFresh(d, vs)) return;
  const order = dayOrder(d, vs); const store = (g) => { if (!g || g.error) return; (db.dayPlans ||= {})[d] = { ...(db.dayPlans[d] || {}), legs: g.legs, polylines: g.polylines, legsFor: order.join(','), gAt: new Date().toISOString() }; save(); };
  store(googleFor(gKey(d + 'cur', order), order, { start: startPoint(), optimize: false, onDone: store }));
}
/** Dagsplanens Google-ben, hvis de er beregnet for præcis de besøg, der ligger på dagen nu (ellers null). */
function dayLegsFresh(d, vs) {
  const plan = db.dayPlans?.[d]; if (!plan?.legs) return null;
  // kun hvis tallene er beregnet for præcis dagens besøg i den rækkefølge, de køres i nu
  const cur = dayVisits(d, vs); const key = d + '|' + cur.map((v) => v.id).sort().join() + '|' + (plan.order || []).join() + '|' + db.routes.map((r) => (r.order || []).length).join() + winSig(cur);
  const oc = (ui._dayOrdC ||= new Map()); if (!oc.has(key)) { if (oc.size > 300) oc.clear(); oc.set(key, dayOrder(d, cur).join(',')); }
  return (plan.legsFor || plan.order?.join(',') || '') === oc.get(key) ? plan.legs : null;
}
/** På dage med tidsrum er dagens længde fra afgang til hjemkomst (samme beregning som dagsplanens ankomsttider). Ventetiden står for sig: den er hverken arbejde eller kørsel og tæller ikke i løn. */
const withWait = (res, T) => { const total = Math.round(T.end - dayStart()), wait = Math.round(T.wait); return { ...res, total, wait, drive: Math.max(0, total - wait - res.work) }; };
function dayLen(d, vs) {
  // Tagrenderens udføres af en anden og tæller ikke med i dagen
  const live = dayVisits(d, vs); if (!live.length) return null;
  const work = mins(live); const plan = db.dayPlans?.[d]; const legs = plan?.legs;
  // dagsplanens Google-tal bruges kun, hvis den er beregnet for præcis de besøg, der ligger på dagen nu
  const fresh = !!dayLegsFresh(d, vs);
  if (fresh) { const sl = DP.sumLegs(legs); const dr = Math.round(sl.sec / 60); const res = { work, drive: dr, total: work + dr, google: true, km: sl.m / 1000 }; return live.some(winOf) ? withWait(res, dayTimes(d, live)) : res; }
  const ck = d + '|' + live.map((v) => v.id + ':' + v.addressId + ':' + D.visitMin(v)).sort().join() + '|' + (plan?.order || []).join() + '|' + JSON.stringify(db.settings.start || {}) + '|' + (db.settings.stopMin || 0) + '|' + (db.settings.driveFactor || 1) + winSig(live); const c = (ui._dayLenC ||= new Map()); if (c.has(ck)) return c.get(ck);
  if (c.size > 200) c.clear();
  const st = startPoint(); const A = (v) => addr(v.addressId) || {}; const byId = new Map(live.map((v) => [v.id, v]));
  const ord = dayOrder(d, live).map((id) => A(byId.get(id))).filter((a) => a.lat != null); // samme rækkefølge som dagsplanen
  const sl = DP.sumLegs(DP.estimateLegs(ord, st)); const dr = Math.round(sl.sec / 60 * (db.settings.driveFactor || 1)); let res = { work, drive: dr, total: work + dr, google: false, km: sl.m / 1000 }; if (live.some(winOf)) res = withWait(res, dayTimes(d, live, undefined, null)); c.set(ck, res); return res;
}
function kalender() {
  const ws = ui.weekStart; const rf = ui.calRoute || '';
  const wv = db.visits.filter((v) => !D.offPlan(v) && v.plannedDate >= ws && v.plannedDate <= D.addDays(ws, 6) && (!rf || v.routeId === rf));
  // weekend vises kun, når der ligger besøg på den
  const days = [0, 1, 2, 3, 4, 5, 6].map((i) => D.addDays(ws, i)).filter((d, i) => i < 5 || wv.some((v) => v.plannedDate === d));
  if (ui.calDay && (ui.calDay < ws || ui.calDay > D.addDays(ws, 6))) ui.calDay = null;
  const pick = ui.calPick?.split('|'); if (pick && (pick[1] < ws || pick[1] > D.addDays(ws, 6) || !route(pick[0]))) ui.calPick = null;
  const pv = ui.calPick ? wv.filter((v) => v.routeId === pick[0] && v.plannedDate === pick[1]) : ui.calDay ? wv.filter((v) => v.plannedDate === ui.calDay) : wv;
  const e = econ(pv, !!ui.calPick);
  const q = invQueue(); const open = liveLinks().filter((l) => l.status === 'bogført' && l.payment !== 'betalt');
  const t = todayIso();
  $view.innerHTML = `${alertsStrip()}
  <div class="toolbar"><button class="pri dagsrute-btn" data-tab="mobil">🚐 Dagsrute</button><div class="seg"><button data-act="wk" data-d="-7">‹</button><button data-act="wk" data-d="0">I dag</button><button data-act="wk" data-d="7">›</button></div>
    <h2 class="sp">Uge ${D.isoWeek(ws)} <span class="mute small">${fmt(ws)} – ${fmt(days[days.length - 1])} ${ws.slice(0, 4)}</span></h2>
    ${ui.visSel?.size ? `<span class="pill">${ui.visSel.size} kunder valgt</span><button data-act="moveSelVisits">Flyt valgte kunder …</button><button data-act="clearVisSel">Ryd</button>` : ''}
    ${ui.calSel?.size ? `<span class="pill">${ui.calSel.size} ruter valgt</span><button class="pri" data-act="printSel">🖨 Udskriv valgte</button><button data-act="clearSel">Ryd</button>` : `<span class="small mute hide-m">Ctrl+klik: vælg ruter eller kunder</span>`}<button data-act="selWeek">Vælg alle i ugen</button>
    <select id="calRoute"><option value="">Alle ruter</option>${db.routes.map((r) => `<option value="${r.id}" ${rf === r.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></div>
  <div class="cal" style="--ndays:${days.length}"><!-- kompakt: blokkene er kun så høje som deres adresser (dagens længde står øverst) -->
    <div class="weekwrap"><div class="taxis">${(() => { const mx = Math.max(480, ...days.map((d) => { const vs = wv.filter((v) => v.plannedDate === d && v.status !== 'aflyst'); return mins(vs) + 30; })); return Array.from({ length: Math.ceil(mx / 60) + 1 }, (_, h) => `<div>${h === 0 ? 'Start' : h === 1 ? '1 time' : h + ' timer'}</div>`).join(''); })()}</div>
    <div class="week">${days.map((d) => { const vs = wv.filter((v) => v.plannedDate === d); if (!rf) ensureDayGoogle(d); const closed = D.isClosedDay(d, db.closedDays);
      const groups = new Map(); for (const v of vs) { const k = v.routeId || ''; groups.set(k, [...(groups.get(k) || []), v]); }
      return `<div class="day ${closed ? 'closed' : ''} ${d === t ? 'today' : ''} ${ui.calDay === d ? 'picked' : ''}" data-day="${d}" title="Klik på et tomt felt: vis dagens tal · Dobbeltklik: dagsplan"><div class="dayhead"><button class="daybtn" data-act="dayOpts" data-d="${d}" title="Ferie/fridag, dagsplan, flyt dagen">${fmt(d)}</button><span class="sp"></span>${vs.length ? `<button class="icon ${dayLegsFresh(d, vs) || db.dayPlans?.[d]?.order ? 'on' : ''}" data-act="dayPlan" data-d="${d}" title="Dagsplan: rækkefølge og køretid for hele dagen">🗺${dayLegsFresh(d, vs) ? ` <span class="small">${D.hm(Math.round(DP.sumLegs(dayLegsFresh(d, vs)).sec / 60))}</span>` : ''}</button>` : ''}${vs.some((v) => v.status === 'planlagt') ? `<button class="icon" data-act="dayMenu" data-d="${d}" title="Flyt/aflys/udfør hele dagen">⋯</button>` : ''}</div>${(() => { const L = dayLen(d, vs); return L ? `<div class="small daylen" style="padding:0 6px 4px;${L.total > (L.wait != null ? S.hardCapMin(db.settings.maxDayH) : capMin() + 15) ? 'color:var(--bad);font-weight:700' : 'color:var(--mute)'}" title="Hele dagen som én sammenhængende tur: arbejde + kørsel fra startadressen, gennem alle ruter og hjem${L.google ? ' (Google)' : ' (skøn – åbn 🗺 for Google)'}">Dagen ${L.google ? '' : '≈'}${D.hm(L.total)} t = arbejde ${D.hm(L.work)} + kørsel ${D.hm(L.drive)}${L.wait ? ` + ventetid ${D.hm(L.wait)}` : ''}</div>` : ''; })()}${closed ? `<div class="closedlbl">${esc(db.closedInfo?.[d]?.label || (D.weekday(d) >= 5 ? 'Weekend' : D.danishHolidays(+d.slice(0, 4)).has(d) ? 'Helligdag' : 'Lukket'))}</div>` : ''}
        ${[...groups.entries()].map(([rid, gv]) => { const r = route(rid); const order = r?.order || []; gv.sort((a, b) => ((order.indexOf(a.addressId) + 1 || 999) - (order.indexOf(b.addressId) + 1 || 999)));
          const allDone = gv.every((v) => v.status !== 'planlagt' && v.status !== 'udsat');
          const key = (r?.id || '') + '|' + d;
          // rutens andel af dagens samlede kørsel (fordelt efter arbejdstid) – så en lille rute ikke får hele turen hjemmefra
          const DL = dayLen(d, vs); const myW = mins(gv.filter((v) => v.status !== 'aflyst' && v.status !== 'forgaeves' && !isOther(v)));
          const drv = DL && DL.work ? Math.round(DL.drive * Math.min(1, myW / DL.work)) : 0; const gdrv = DL?.google ? drv : null;
          const bm = mins(gv.filter((v) => v.status !== 'aflyst')) + drv;
          return `<div style="--min:${Math.max(bm, 20)}" class="rblock ${allDone ? 'done' : ''} ${r && ui.calSel?.has(key) ? 'sel' : ''} ${ui.calPick === key ? 'picked' : ''}" ${r ? `data-rsel="${key}"` : ''}>${r ? `<div class="grip" data-act="routeMenu" data-r="${r.id}" data-d="${d}" draggable="true" data-dragroute="${key}" title="Klik: muligheder · Træk: flyt ruten · Ctrl+klik: vælg">⋮⋮</div>` : ''}<div class="rhead" ${r ? `data-dblroute="${r.id}" data-day="${d}" draggable="true" data-dragroute="${key}" title="Klik: vis rutens tal og muligheder · Dobbeltklik: færdigmeld · Træk: flyt hele ruten"` : ''}><b>${esc(r?.name ?? 'Uden rute')}</b><span class="badge">${gv.length}</span></div>
          <div class="rmeta"><span>${drv && gdrv == null ? '≈' : ''}${D.hm(bm)} t${drv ? ' inkl. andel af kørsel' : ''} · ${kr(gv.filter((v) => v.status !== 'aflyst').reduce((s2, v) => s2 + D.visitTotal(v), 0))}${bm && drv ? ` · <span title="Omsætning / (arbejde + kørsel)">${kr(Math.round(gv.filter((v) => v.status !== 'aflyst').reduce((s2, v) => s2 + D.visitTotal(v), 0) / (bm / 60)))}/t</span>` : ''}</span>${r ? `<button class="icon" data-act="printRoute" data-r="${r.id}" data-d="${d}" title="Udskriv ruteseddel">🖨</button>` : ''}</div>
          ${gv.map((v) => `<div class="vline ${v.status} ${ui.visSel?.has(v.id) ? 'vsel' : ''}" draggable="${v.status === 'planlagt' || v.status === 'udsat'}" data-visit="${v.id}" title="${esc(cust(v.customerId)?.name)} – ${esc(addr(v.addressId)?.street || '')}">${esc((addr(v.addressId)?.street || '').split(',')[0] || cust(v.customerId)?.name)}</div>`).join('')}</div>`; }).join('')}</div>`; }).join('')}</div></div>
    <aside class="econ"><h3>${ui.calPick ? `${esc(route(pick[0]).name)} · ${fmt(pick[1])}` : ui.calDay ? `Total for ${fmt(ui.calDay)}` : `Total for uge ${D.isoWeek(ws)}`}</h3>${ui.calPick || ui.calDay ? `<p class="small"><a href="#" data-act="calWeek">← Vis hele ugen</a>${ui.calDay ? ` · <a href="#" data-act="dayPlan" data-d="${ui.calDay}">🗺 Dagsplan</a>` : ''}</p>` : ''}
      ${ui.calPick ? `<div class="sidemenu">${routeMenuButtons(pick[0], pick[1])}</div>` : ''}
      <dl><dt>Antal besøg</dt><dd>${e.n}</dd><dt>Planlagt omsætning</dt><dd>${kr(Math.round(e.sum))}</dd><dt>Inkl. moms</dt><dd>${kr(Math.round(e.gross))}</dd>
      <dt>Tidsforbrug</dt><dd>${D.hm(e.min)} t</dd><dt>Forventet kørsel</dt><dd>${e.google ? '' : '≈ '}${D.hm(e.drive)} t (${e.km} km)</dd><dt>Provision</dt><dd>${kr(Math.round(e.prov))}</dd>
      <dt title="Omsætning delt med arbejde + kørsel">Oms. pr. time</dt><dd>${kr(Math.round(e.perHour))}</dd><dt title="${WAGE_TIP}">Beregnet timeløn</dt><dd>${kr(Math.round(e.wage))}</dd></dl>
      <h3>Fakturering</h3><dl>${ecoReal() ? (() => { const od = overdueLinks(); return `<dt><a href="#" data-tab="faktura">Ikke betalt til tiden</a></dt><dd${od.length ? ' style="color:var(--bad)"' : ''}>${od.length} · ${kr(Math.round(od.reduce((s2, l) => s2 + D.invoiceRemainder(l), 0)))}</dd>`; })()
        : `<dt><a href="#" data-tab="faktura">Klar til fakturering</a></dt><dd>${q.length} · ${kr(Math.round(q.reduce((s2, v) => s2 + D.visitTotal(v), 0)))}</dd>`}
      <dt>Åbne fakturaer</dt><dd>${open.length} · ${kr(Math.round(open.reduce((s2, l) => s2 + D.invoiceRemainder(l), 0)))}</dd></dl>
      <p class="small mute">${e.google ? 'Kørsel fra Google Maps: hver dag som én tur fra og til startadressen; en rute får sin andel efter arbejdstid.' : db.settings.googleKey ? 'Kørsel: Google hvor dagene er beregnet, ellers skøn (≈). En rute får sin andel af dagens tur efter arbejdstid.' : 'Kørsel ≈ luftlinje × 1,3 ved 50 km/t (Google-nøgle mangler). En rute får sin andel af dagens tur efter arbejdstid.'} Træk et navn til en anden dag for at flytte.</p></aside>
  </div>`;
  document.getElementById('calRoute').onchange = (ev) => { ui.calRoute = ev.target.value; render(); };
  if (!isAdmin()) { // medarbejder: kun se – ingen menuer, træk eller flytning
    $view.querySelectorAll('[data-act=dayOpts]').forEach((el) => el.replaceWith(Object.assign(document.createElement('b'), { textContent: el.textContent })));
    $view.querySelectorAll('[data-act=dayPlan],[data-act=dayMenu],.grip,[data-act=selWeek],[data-act=printRoute],.econ .sidemenu').forEach((el) => el.remove());
    $view.querySelectorAll('[draggable]').forEach((el) => el.setAttribute('draggable', 'false'));
    $view.querySelectorAll('.rhead[data-dblroute]').forEach((el) => { el.title = 'Åbn dagsruten'; });
    return; }
  $view.querySelectorAll('.vline[draggable=true]').forEach((ch) => ch.addEventListener('dragstart', (ev) => ev.dataTransfer.setData('text/plain', ui.visSel?.has(ch.dataset.visit) && ui.visSel.size > 1 ? 'many:' + [...ui.visSel].join(',') : ch.dataset.visit)));
  $view.querySelectorAll('[data-dragroute]').forEach((g) => g.addEventListener('dragstart', (ev) => { ev.stopPropagation(); ev.dataTransfer.setData('text/plain', 'route:' + g.dataset.dragroute); }));
  $view.querySelectorAll('.day').forEach((d) => {
    d.addEventListener('click', (ev) => { if (ev.target.closest('button, .rblock, a, input, select')) return; ui.calDay = ui.calDay === d.dataset.day ? null : d.dataset.day; ui.calPick = null; render(); });
    d.addEventListener('dblclick', (ev) => { const rh = ev.target.closest('[data-dblroute]'); if (rh) { ui.tab = 'ruter'; ui.routeMode = 'fm'; ui.sel = new Set(); ui.route = rh.dataset.dblroute; ui.day = rh.dataset.day; ui._routeDayFor = ui.route + ui.day; ui.calPick = null; return render(); }
      if (ev.target.closest('button, .rblock, a')) return; if (wv.some((v) => v.plannedDate === d.dataset.day)) { ui.tab = 'dag'; ui.planDay = d.dataset.day; ui._planMode = db.dayPlans?.[d.dataset.day]?.mode || 'ruter'; render(); } });
    d.addEventListener('dragover', (ev) => { ev.preventDefault(); d.classList.add('drop'); });
    d.addEventListener('dragleave', () => d.classList.remove('drop'));
    d.addEventListener('drop', (ev) => { ev.preventDefault(); d.classList.remove('drop'); const id = ev.dataTransfer.getData('text/plain');
      if (id.startsWith('many:')) { const vs2 = id.slice(5).split(',').map((x) => db.visits.find((v) => v.id === x)).filter(Boolean); ui.visSel = new Set(); bulkDialog(vs2, `Flyt ${vs2.length} kunder`, d.dataset.day); }
      else if (id.startsWith('route:')) { const [rid, from] = id.slice(6).split('|'); if (from !== d.dataset.day) bulkDialog(db.visits.filter((v) => v.routeId === rid && v.plannedDate === from), `Flyt ${route(rid).name} fra ${fmt(from)}`, d.dataset.day); }
      else if (id) { const blk = ev.target.closest('.rblock[data-rsel]'); const v = db.visits.find((x) => x.id === id); const [rid, rday] = blk ? blk.dataset.rsel.split('|') : [];
        if (blk && v && rid && rid !== v.routeId) routeDropDialog(id, rid, rday); else moveDialog(id, d.dataset.day); } });
  });
}
function visitDialog(id) {
  const v = db.visits.find((x) => x.id === id); const c = cust(v.customerId);
  openDlg(`<h2>${esc(c.name)} – ${fmt(v.plannedDate)}</h2><p>${esc(v.service)} · ${esc(addr(v.addressId)?.street)} · ${kr(D.visitTotal(v))} · ${pill(v.status)}</p>
    <p class="small mute">Grundrytme: ${fmt(v.rhythmDate)} · serie #${v.seriesIndex}</p>
    ${infoBoxes(addr(v.addressId), c)}
    ${isAdmin() ? `<div class="row"><button type="button" data-act="obsEdit" data-a="${v.addressId}" data-c="${c.id}">✏ Beskrivelse og OBS</button><button type="button" data-act="moveFromDlg" data-id="${id}">Flyt…</button><button type="button" data-act="cancelVisit" data-id="${id}" class="bad">Aflys</button><button type="button" data-cust="${c.id}">Kundekort</button></div>` : ''}${isFlagged(v) ? `<p class="warn-t small">🔔 Meldt udsat af ${esc(v.flag.byName || '')}${v.flag.note ? ': ' + esc(v.flag.note) : ''}</p>` : ''}
    ${canUndo(v) ? `<p><button type="button" data-act="undoReg" data-id="${id}">↩ Fortryd registrering</button></p>` : ''}
    <h3>Historik</h3>${v.history.map((h) => `<div class="small">${esc(h.at?.slice?.(0, 16) ?? '')} · ${esc(h.action)} ${h.from ? esc(h.from) + ' → ' + esc(h.to) : ''} ${esc(h.note ?? '')}</div>`).join('') || '<div class="small mute">Ingen</div>'}`, null, 'Luk');
}
/** "+ Ny opgave" på kundekortet: skriv opgave og pris, og fakturér med det samme, læg i køen, eller planlæg den. */
function taskDialog(customerId) {
  const c = cust(customerId); const adrs = db.addresses.filter((a) => a.customerId === customerId && !a.archived); if (!adrs.length) return toast('Kunden mangler en adresse – tryk "+ Adresse" først');
  const real = ecoReal(); const drafts = onlyDrafts(); const payer = S.payerOf(db, c); const shown = S.taskIntent(db, customerId, ecoApi()); const taskId = S.uid('ag');
  openDlg(`<h2>Ny opgave – ${esc(c.name)}</h2>
    <label style="display:block"><span>Opgave (står på fakturaen)</span><input name="text" required placeholder="Fx rens af tagrender" style="width:100%;box-sizing:border-box"></label>
    <div class="row"><label><span>Pris ekskl. moms</span><input name="price" type="number" min="0" step="any" required style="width:120px"></label><span class="small mute" id="tGross"></span>
      <label><span>Dato</span><input name="date" type="date" required value="${todayIso()}"></label></div>
    ${adrs.length > 1 ? `<label><span>Adresse</span><select name="addressId">${adrs.map((a) => `<option value="${a.id}">${esc(a.street)}</option>`).join('')}</select></label>` : ''}
    <div><label><input type="radio" name="how" value="now" checked> <b>Udført</b> – ${real ? (drafts ? 'lav en kladde i e-conomic nu' : 'lav fakturaen nu') : 'lav en kladde nu (øve-udgave)'}</label>
      <label><input type="radio" name="how" value="queue"> <b>Udført</b> – læg den i fakturakøen</label>
      <label><input type="radio" name="how" value="plan"> <b>Skal laves</b> – sæt den i kalenderen</label></div>
    <div class="row" id="tDone"><label><span>Provision til</span><select name="employeeId"><option value="">Ingen</option>${db.employees.filter((e) => e.active !== false).map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</select></label></div>
    <div class="row" id="tPlan" hidden><label><span>Rute (valgfri)</span><select name="routeId"><option value="">Ingen</option>${db.routes.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('')}</select></label>
      <label><span>Tid (minutter)</span><input name="durationMin" type="number" min="1" value="60" style="width:80px"></label></div>
    ${payer !== c ? `<p class="small">💳 Fakturaen går til <b>${esc(payer.name)}</b>.</p>` : ''}`,
  async (f) => {
    const go = f.how === 'now'; const done = go || f.how === 'queue';
    if (go && !(Number(f.price) > 0)) return 'Skriv en pris';
    if (go && real && S.economicLeftovers(db)) return 'Der ligger data fra en tidligere e-conomic-opsætning. Ryd dem først under Admin → e-conomic.';
    if (go && shown.book && !confirm(`Lav fakturaen til ${payer.name} nu? Den bogføres${db.settings.economic.sendEmail === false ? '' : ' og sendes'} med det samme.`)) return false;
    const pct = Math.round((emp(f.employeeId)?.commissionRate ?? db.settings.commissionRate) * 1000) / 10;
    const task = { taskId, customerId, addressId: f.addressId || adrs[0].id, text: f.text, price: f.price, date: f.date, durationMin: f.durationMin, routeId: done ? null : f.routeId, done, employeeId: f.employeeId || null, pct };
    if (!go) { S.addTask(db, ui.user, task); await save(); return void toast(done ? 'Opgaven ligger i fakturakøen' : `Opgaven er sat i kalenderen ${fmt(f.date)}`); }
    const sync = async () => { if (!syncer) return !ecoReal(); for (let i = 0; i < 40 && syncInfo.status === 'syncing'; i++) await new Promise((r) => setTimeout(r, 250)); await doSync(true); return syncInfo.status === 'ok'; };
    const r = await S.invoiceTask(db, ui.user, task, { shown, economic: ecoApi, persist, sync }); await save(); const l = r.link;
    ui.customer = null; ui.tab = 'faktura'; // går fakturaen galt, ligger opgaven her og kan prøves igen
    toast(!l ? `Opgaven ligger i fakturakøen, men er ikke faktureret: ${r.queued}` : l.status === 'kladde' ? `Kladde ${l.draftNumber ?? ''} er oprettet` : l.status === 'bogført' ? `Faktura ${l.invoiceNumber} er lavet` : l.status === 'kobling' ? 'Vælg, hvilken kunde i e-conomic det er' : `Ikke faktureret: ${l.error || 'se listen'}`);
  });
  const body = document.getElementById('dlgBody'); const upd = () => { const p = Number(body.elements.price.value); const plan = body.elements.how.value === 'plan'; document.getElementById('tGross').textContent = p > 0 ? `= ${kr(S.grossOf(db, c, p))} ${D.isVatFree(payer) ? '(momsfri)' : 'inkl. moms'}` : '';
    document.getElementById('tPlan').hidden = !plan; document.getElementById('tDone').hidden = plan; }; body.oninput = upd; upd();
}
/** Kunde trukket over i en anden rute: kun denne gang eller fremover på den rute. */
function routeDropDialog(id, rid, day) {
  const v = db.visits.find((x) => x.id === id); const c = cust(v.customerId); const r = route(rid); const old = route(v.routeId); const a = db.agreements.find((x) => x.id === v.agreementId);
  const fits = !a?.intervalWeeks || !r.intervalWeeks || a.intervalWeeks % r.intervalWeeks === 0;
  openDlg(`<h2>Flyt ${esc(c.name)} til ${esc(r.name)} ${fmt(day)}</h2><p class="small mute">${esc(addr(v.addressId)?.street)}${old ? ` · står nu på ${esc(old.name)}` : ''}</p>
    <label><input type="radio" name="mode" value="once" checked> <b>Kun denne gang</b> – køres med ${esc(r.name)} ${fmt(day)}; næste gang som normalt${old ? ` på ${esc(old.name)}` : ''}</label>
    <label><input type="radio" name="mode" value="perm" ${a?.intervalWeeks ? '' : 'disabled'}> <b>Fremover</b> – kunden flyttes til ${esc(r.name)} og kommer med den hver gang (fra ${fmt(day)})</label>
    ${fits ? '' : `<p class="small warn-t">⚠ Kundens interval (${a.intervalWeeks} uger) passer ikke med rutens (${r.intervalWeeks} uger) – fremover kan kunden ikke altid følge ruten.</p>`}`,
  (f) => { const sn = S.dateSnap(db); S.moveVisitToRoute(db, ui.user, id, rid, day, f.mode === 'perm'); toast((f.mode === 'perm' ? `${c.name} kører nu med ${r.name} fremover` : `${c.name} kører med ${r.name} ${fmt(day)} – kun denne gang`) + overCapNote(S.changedDates(db, sn))); });
}
function moveDialog(id, newDate) {
  const v = db.visits.find((x) => x.id === id);
  openDlg(`<h2>Flyt besøg – ${esc(cust(v.customerId).name)}</h2>
    <label><span>Ny dato</span><input type="date" name="date" value="${newDate || v.plannedDate}" required></label>
    <label><input type="radio" name="mode" value="keep" checked> <b>Kun denne gang</b> – næste besøg kommer som planlagt</label>
    <label><input type="radio" name="mode" value="shift"> <b>Permanent</b> – også alle senere besøg rykker tilsvarende</label>
    <label><input type="checkbox" name="notify"> Send SMS til kunden om ny dato (mock)</label>`,
  async (f) => {
    if (D.isClosedDay(f.date, db.closedDays) && !confirm('Datoen er en lukkedag/weekend. Flyt alligevel?')) return false;
    const sn = S.dateSnap(db); S.moveVisit(db, ui.user, id, f.date, f.mode); const ds = S.changedDates(db, sn); // permanent: også senere besøg
    if (f.notify) await S.sendSms(db, ui.user, { customerId: v.customerId, text: `Hej ${cust(v.customerId).name.split(' ')[0]}. Vores besøg er flyttet til ${fmt(f.date)}. Svar gerne hvis det ikke passer. Mvh. Sindal Vinduespolering` }, sms);
    toast((f.mode === 'shift' ? 'Flyttet permanent – også senere besøg' : 'Flyttet – kun denne gang') + overCapNote(ds));
  });
}

function bulkDialog(vs, title, presetDate) {
  vs = vs.filter((v) => v.status === 'planlagt' || v.status === 'udsat');
  if (!vs.length) return toast('Vælg mindst ét planlagt besøg');
  const from = vs[0].plannedDate; const nd = presetDate || D.nextWorkday(D.addDays(from, 1), db.closedDays);
  openDlg(`<h2>${esc(title)} – ${vs.length} besøg</h2>
    <label><input type="radio" name="mode" value="keep" checked> <b>Kun denne gang:</b> flyt til <input type="date" name="date" value="${nd}"> – næste besøg kommer som planlagt</label>
    <label><input type="radio" name="mode" value="shift"> <b>Permanent:</b> flyt til samme dato – også alle senere besøg rykker tilsvarende</label>
    <label><input type="radio" name="mode" value="udfoert"> <b>Marker udført</b></label>
    <label><input type="radio" name="mode" value="skip"> <b>Aflys</b> – kunderne får næste besøg i rytmen, og ekstraopgaver bliver til en påmindelse</label>
    <label><span>Bemærkning</span><input name="note"></label>
    <label><input type="checkbox" name="sms" checked> Vis SMS-liste bagefter (ved flyt/aflys)</label>`,
  (f) => {
    const sn = S.dateSnap(db);
    if (f.mode === 'udfoert') { const r = S.finishBulk(db, ui.user, vs, { note: f.note, splitOf: defaultSplit }); toast(`${r.done} af ${vs.length} besøg er meldt udført`); showFailed(r.failed, vs); }
    else { const r = S.moveBulk(db, ui.user, vs, f); showFailed(r.failed, vs); const no = new Set(r.failed.map((x) => x.visitId)); vs = vs.filter((v) => !no.has(v.id)); } // kun de gennemførte får SMS
    S.audit(db, ui.user.id, 'visits.bulk', '-', { mode: f.mode, n: vs.length });
    ui.sel = new Set();
    if (f.mode === 'keep' || f.mode === 'shift') { const n = overCapNote(S.changedDates(db, sn)); if (n) toast(`${vs.length} besøg flyttet til ${fmt(f.date)}` + n); }
    if (f.sms && vs.length && f.mode !== 'udfoert') setTimeout(() => smsListDialog(vs, f.mode === 'skip' ? null : f.date), 50);
  });
}
/** Efter en samling: SMS-liste med kundens nye dato (kan springes over). */
function collectSms(vs) { smsListDialog(vs, null, 'Giv kunderne besked om den nye dato?', 'Hej {navn}. Vi kommer og pudser dine vinduer {dato} i stedet for den planlagte dag. Svar hvis det ikke passer. Mvh. Sindal Vinduespolering'); }
/** Liste med ét tryk pr. kunde → åbner telefonens SMS-app. Logges på kundekortet. */
function smsListDialog(visits, newDate, title, tplOverride, varsel = false) {
  const tpl = tplOverride || (newDate ? db.templates.aflyst : 'Hej {navn}. Vi må desværre aflyse vinduespudsningen {dato}. Vi kommer igen ved næste planlagte besøg. Mvh. Sindal Vinduespolering');
  ui._smsList = visits.map((v) => { const c = cust(v.customerId); return { v, c, varsel, tel: D.normalizePhone(c.phone), text: D.renderTemplate(varsel ? D.warnTemplate(tpl, v.plannedDate, todayIso()) : tpl, { navn: c.name.split(' ')[0], dato: fmt(v.plannedDate), nydato: newDate ? fmt(newDate) : '' }) }; });
  openDlg(`<h2>${esc(title || 'Giv kunderne besked')}</h2><p class="small mute">Tryk på hver kunde – telefonens SMS-app åbner med teksten.</p>
    ${ui._smsList.map((x, i) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0"><div class="sp"><b>${esc(x.c.name)}</b><div class="small mute">${esc(x.text)}</div></div>${x.tel ? `<a class="btn pri" data-smsi="${i}" href="${smsLink(x.tel, x.text)}">📱 Send</a>` : '<span class="pill bad">intet mobilnr.</span>'}</div>`).join('') || '<p class="mute">Ingen</p>'}`, null, 'Færdig');
}
function logManualSms(c, text, clientRef) {
  if (clientRef && db.smsMessages.some((m) => m.clientRef === clientRef)) return;
  db.smsMessages.push({ id: S.uid('m'), clientRef, dir: 'ud', customerId: c.id, phone: D.normalizePhone(c.phone), text, kind: 'service', status: 'sendt fra telefon', at: new Date().toISOString(), by: ui.user.id, ...D.smsParts(text) });
  S.audit(db, ui.user.id, 'sms.manual', c.id); save();
}

/** Datakontrol: finder ting der bør rettes – direkte i data, uden import. */
function dataCheck() {
  const live = db.customers.filter((c) => !c.deleted);
  const agOf = (c) => db.agreements.filter((g) => g.customerId === c.id && g.active !== false);
  const norm = (x) => String(x || '').toLowerCase().replace(/[\s,.]+/g, ' ').trim();
  const byAddr = new Map(); for (const a of db.addresses) { const c = cust(a.customerId); if (!c || c.deleted) continue; const k = norm(a.street); byAddr.set(k, [...(byAddr.get(k) || []), c]); }
  const dupes = [...byAddr.values()].map((cs) => [...new Set(cs)]).filter((cs) => cs.length > 1);
  return [
    ['Kunder uden kundenr. (kun fundet i ruteoversigt)', live.filter((c) => !c.customerNo).map((c) => ({ c, txt: db.addresses.find((a) => a.customerId === c.id)?.street || '' }))],
    ['Ruter uden kendt dato', db.routes.filter((r) => r.anchorUnknown).map((r) => ({ r, txt: r.name }))],
    ['Kunder uden aftaler', live.filter((c) => !agOf(c).length).map((c) => ({ c, txt: db.addresses.find((a) => a.customerId === c.id)?.street || '' }))],
    ['Faktureres via anden konto – betaler ikke fundet', live.filter((c) => c.billingSkvizId && !c.billTo).map((c) => ({ c, txt: `SkvizBiz betaler-id ${c.billingSkvizId}` }))],
    ['Flere faste aftaler med samme opgave på samme adresse (dobbelt aftale?)', live.flatMap((c) => { const gs = agOf(c).filter((g) => g.intervalWeeks); const seen = new Map(); for (const g of gs) { const k = g.addressId + '|' + norm(g.service); seen.set(k, [...(seen.get(k) || []), g]); }
      return [...seen.values()].filter((x) => x.length > 1).map((x) => ({ c, txt: `${x[0].service}: ` + x.map((g) => `${kr(g.price)} · ${D.hm(g.durationMin ?? 15)} t · ${esc(route(g.routeId)?.name || 'ingen rute')}`).join('  /  ') })); })],
    ['Adresser uden husnummer', live.flatMap((c) => db.addresses.filter((a) => a.customerId === c.id && !a.archived && !PL.hasHouseNo(a.street)).map((a) => ({ c, txt: a.street || '(tom)' })))],
    ['Kunder uden telefon og e-mail', live.filter((c) => !c.phone && !c.email).map((c) => ({ c, txt: '' }))],
    ['ℹ️ Flere kunder på samme adresse (kun til orientering)', dupes.map((cs) => ({ c: cs[0], txt: cs.map((x) => `${x.name}${x.customerNo ? ' #' + x.customerNo : ' (uden kundenr.)'}`).join('  ·  '), others: cs.slice(1) }))],
    ['ℹ️ Faste aftaler uden rute (planlægges på deres egen dato – kun til orientering)', live.flatMap((c) => agOf(c).filter((g) => g.intervalWeeks && !g.routeId).map((g) => ({ c, txt: `${g.service} · hver ${g.intervalWeeks}. uge · ${kr(g.price)}` })))],
  ];
}
/** Find og fjern en tekst (fx "opkøb Bjergby") i beskrivelser, noter og opgaver – resten af teksten bliver. */
function phraseDialog(q = ui._phrase ?? 'opkøb Bjergby') {
  const dl = document.getElementById('dlg'); if (dl.open) dl.close();
  ui._phrase = q; const hits = q.trim().length >= 3 ? S.findPhrase(db, q) : [];
  openDlg(`<h2>Find og fjern tekst</h2><p class="small mute">Søger i beskrivelser, særlig opmærksomhed, kundenoter, opgaver og fakturatekster. Endelser tæller med ("opkøb" finder også "opkøbt fra"). Kun det fundne fjernes – resten af teksten bliver.</p>
    <div class="row"><input id="phQ" value="${esc(q)}" class="sp"><button type="button" data-act="phraseFind2">Søg</button></div>
    <p><b>${hits.length} steder</b>${hits.length ? ' – fjern fluebenet ved dem, der skal blive' : ''}</p>
    <div style="max-height:50vh;overflow:auto"><table>${hits.map((h) => `<tr class="small"><td><input type="checkbox" name="${esc(h.col + '/' + h.id + '/' + h.field)}" checked></td><td>${esc(cust(h.customerId)?.name || '')}<br><span class="mute">${esc(h.label)}</span></td><td><s class="mute">${esc(h.before)}</s><br>${esc(h.after) || '<i class="mute">(tom)</i>'}</td></tr>`).join('')}</table></div>`,
    hits.length ? (f) => { const ids = new Set(Object.entries(f).filter(([k, v]) => v === true && k.includes('/')).map(([k]) => k)); if (!ids.size) return 'Intet valgt';
      const n = S.removePhrase(db, ui.user, q, ids); toast(`Tekst fjernet ${n} steder`); } : null, hits.length ? 'Annuller' : 'Luk');
  const qi = document.getElementById('phQ'); qi.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); phraseDialog(qi.value); } };
}
function checkDialog() {
  const sec = dataCheck();
  openDlg(`<h2>Datakontrol</h2><p class="small mute">Klik på en kunde for at rette. Listen opdateres, når du åbner den igen.</p>
    ${sec.map(([title, items], i) => `<details ${i < 2 && items.length && !title.startsWith('ℹ️') ? 'open' : ''}><summary><b>${title}</b> (${items.length})</summary>${items.length ? `<table>${items.slice(0, 300).map((x) => `<tr class="small"><td>${x.c ? `<a href="#" data-cust="${x.c.id}">${esc(x.c.name)}</a>` : `<a href="#" data-route="${x.r.id}">${esc(x.r.name)}</a>`}${(x.others || []).map((o) => ` · <a href="#" data-cust="${o.id}">${esc(o.name)}</a>`).join('')}</td><td>${esc(x.txt)}</td></tr>`).join('')}</table>` : '<p class="small mute">Ingen 👍</p>'}</details>`).join('')}
    ${(db.imports || []).some((b) => b.issues?.length) ? '<p><button type="button" data-act="showIssues">Vis advarsler fra importen</button></p>' : ''}`, null, 'Luk');
}
/** Mulige dobbeltbookinger – uden dem du har godkendt ("Det er i orden") og uden ruter der udføres af en anden (Tagrenderens). */
/** Kunder til tjek (flere adresser / andet end vinduesvask) – "Det er i orden" huskes på kundenr. + årsag, også efter ny import. */
const flagKey = (c, f) => 'f:' + (c.customerNo || c.skvizbizId || c.name) + '|' + f.join(';');
let flagIdx = null; // nulstilles ved hver visning
function flagsOf(c) {
  if (!flagIdx) { flagIdx = new Map(); const get = (id) => flagIdx.get(id) || flagIdx.set(id, { a: [], g: [] }).get(id);
    for (const a of db.addresses) get(a.customerId).a.push(a); for (const g of db.agreements) get(g.customerId).g.push(g); }
  const x = flagIdx.get(c.id); if (!x) return [];
  const f = D.customerFlags(c, x.a, x.g); return f.length && !(db.settings.flagOk || []).includes(flagKey(c, f)) ? f : []; }
/** Aftaler hvis tekst nævner en anden adresse end den, de ligger på – skal rettes før optimering. */
function adrFix(c) {
  if (!flagsOf(c).length) return []; const x = flagIdx.get(c.id);
  return x.g.filter((g) => g.active !== false).map((g) => ({ g, hint: D.addrHint(g.service) })).filter(({ g, hint }) => {
    if (!hint) return false; const name = hint.replace(/\s*\d.*$/, '').toLowerCase(); const a = x.a.find((y) => y.id === g.addressId);
    return !(a?.street || '').toLowerCase().includes(name); }); }
const num = (x) => (x === '' || x == null || !Number.isFinite(+x) ? null : +x);
async function geoIfMissing(a) {
  if (a.lat != null || !db.settings.googleKey || !PL.hasHouseNo(a.street)) return; // uden husnummer ville Google svare med midten af vejen
  try { const [p] = await DP.googleGeocode(db.settings.googleKey, [a.street], fetch, () => {}); if (p) { a.lat = p.lat; a.lng = p.lng; } } catch { /* hentes senere under Admin */ }
}
/** Adressefelt med forslag fra Google mens man skriver. Valgt forslag udfylder også koordinater (skjulte felter lat/lng). */
function addrField({ name = 'street', label = 'Adresse', value = '', lat = null, lng = null, required = true, autofocus = false } = {}) {
  return `<label class="addrf"><span>${esc(label)}</span><input name="${name}" data-addr autocomplete="off" ${required ? 'required' : ''} ${autofocus ? 'autofocus' : ''} placeholder="Begynd at skrive – vælg fra listen" value="${esc(value)}">
    <input type="hidden" name="${name === 'street' ? 'lat' : name + 'Lat'}" value="${lat ?? ''}"><input type="hidden" name="${name === 'street' ? 'lng' : name + 'Lng'}" value="${lng ?? ''}"><div class="addr-sug" hidden></div><span class="small addr-st">${lat != null ? '<span class="ok-t">✓ Adresse med koordinater</span>' : ''}</span></label>`;
}
let placesWarned = false;
function wireAddr(root) {
  root.querySelectorAll('input[data-addr]').forEach((inp) => {
    const box = inp.parentElement; const list = box.querySelector('.addr-sug'), st = box.querySelector('.addr-st');
    const [lat, lng] = box.querySelectorAll('input[type=hidden]');
    let timer = null, seq = 0, items = [], hi = -1, session = PL.newSession();
    const key = db.settings.googleKey; if (!key) { st.innerHTML = '<span class="mute">Adresseforslag kræver Google-nøgle (Admin → Kørsel og Google Maps)</span>'; return; }
    const close = () => { list.hidden = true; items = []; hi = -1; };
    const show = () => { list.innerHTML = items.map((x, i) => `<button type="button" class="${i === hi ? 'hi' : ''}" data-i="${i}"><b>${esc(x.main)}</b> <span class="small mute">${esc(x.sub)}</span></button>`).join(''); list.hidden = !items.length; };
    const pick = async (i) => { const x = items[i]; if (!x) return; close(); inp.value = x.text; st.innerHTML = '<span class="mute">Henter …</span>';
      try { const d = await PL.details(key, x.id, session);
        if (!(d.houseNo ?? PL.hasHouseNo(d.street || x.text))) { inp.value = x.main + ' '; inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); st.innerHTML = '<span class="warn-t">Husnummer mangler – skriv det efter vejnavnet, og vælg fra listen</span>'; session = PL.newSession(); return; } // kun vejen: koordinaterne ville være midt på den
        inp.value = d.street || x.text; lat.value = d.lat ?? ''; lng.value = d.lng ?? ''; st.innerHTML = d.lat != null ? '<span class="ok-t">✓ Adresse fundet hos Google</span>' : ''; }
      catch (e) { st.innerHTML = `<span class="warn-t">${esc(e.message)}</span>`; }
      session = PL.newSession(); };
    inp.addEventListener('input', () => { lat.value = ''; lng.value = ''; st.innerHTML = ''; clearTimeout(timer); const q = inp.value.trim(); if (q.length < 3) return close();
      timer = setTimeout(async () => { const my = ++seq;
        try { const r = await PL.suggest(key, q, session, { bias: startPoint() }); if (my !== seq) return; items = r; hi = -1; show(); if (!r.length) st.innerHTML = '<span class="mute">Ingen forslag – tjek stavningen</span>'; }
        catch (e) { if (my === seq) { close(); st.innerHTML = `<span class="warn-t">${esc(e.message)}</span>`; if (!placesWarned) { placesWarned = true; console.warn(e.message); } } } }, 250); });
    inp.addEventListener('keydown', (e) => { if (list.hidden) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); hi = (hi + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; show(); }
      else if (e.key === 'Enter') { e.preventDefault(); pick(hi < 0 ? 0 : hi); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } });
    list.addEventListener('mousedown', (e) => { const btn = e.target.closest('[data-i]'); if (btn) { e.preventDefault(); pick(+btn.dataset.i); } });
    inp.addEventListener('blur', () => setTimeout(close, 150));
  });
}
function addressDialog(id) {
  const a = addr(id); if (!a) return; const c = cust(a.customerId); const nAg = db.agreements.filter((g) => g.addressId === a.id && g.active !== false).length;
  const nOpen = db.visits.filter((v) => v.addressId === a.id && (v.status === 'planlagt' || v.status === 'udsat')).length;
  openDlg(`<h2>✏ Ret adresse</h2><p class="small mute">${esc(c?.name)} · ${nAg} aftaler og ${nOpen} planlagte besøg følger med adressen.</p>
    ${addrField({ value: a.street, lat: a.lat, lng: a.lng })}
    <p class="small mute">Skriv den rigtige adresse og vælg den fra listen – så får den også de rigtige koordinater til ruterne.</p>
    ${db.addresses.filter((x) => x.customerId === a.customerId && !x.archived).length > 1 ? `<div class="row" style="margin-top:6px"><button type="button" class="bad small" data-act="delAddress" data-a="${a.id}">🗑 Slet adressen</button></div>` : ''}`,
  async (f) => { const street = f.street.trim(); if (!street) return 'Skriv adressen'; const a = addr(id); if (!a || a.archived) return 'Adressen er slettet på en anden enhed'; // synk kan have udskiftet posten
    const from = a.street; const moved = street !== a.street || num(f.lat) !== a.lat;
    if (!moved) return; a.street = street; a.lat = num(f.lat); a.lng = num(f.lng); await geoIfMissing(a);
    for (const [day, dp] of Object.entries(db.dayPlans || {})) if (db.visits.some((v) => v.addressId === a.id && v.plannedDate === day)) { delete dp.legs; delete dp.legsFor; }
    S.audit(db, ui.user.id, 'address.edit', a.id, { from, to: street });
    toast(a.lat == null ? `Adressen er rettet – men mangler koordinater (${PL.hasHouseNo(a.street) ? 'Google kunne ikke finde den' : 'intet husnummer'})` : 'Adressen er rettet'); });
}
function addrDelDialog(id) {
  const a = addr(id); if (!a) return; const others = db.addresses.filter((x) => x.customerId === a.customerId && x.id !== a.id && !x.archived);
  const ags = db.agreements.filter((g) => g.addressId === a.id); const nOpen = db.visits.filter((v) => v.addressId === a.id && (v.status === 'planlagt' || v.status === 'udsat')).length;
  document.getElementById('dlg').close();
  openDlg(`<h2>🗑 Slet adresse</h2><p><b>${esc(a.street)}</b><br><span class="small mute">${ags.length} aftaler · ${nOpen} planlagte besøg</span></p>
    ${ags.length ? `<label><span>Aftalerne på adressen (${esc(ags.map((g) => g.service).join(', '))})</span><select name="moveTo">${others.map((o) => `<option value="${o.id}">Flyt til ${esc(o.street)}</option>`).join('')}<option value="">Stop aftalerne – fremtidige besøg slettes</option></select></label>` : ''}
    <p class="small mute">Beskrivelse, OBS og billeder for adressen forsvinder. Udførte besøg og fakturaer bevares.</p>
    <label class="row"><input type="checkbox" name="ok" required> Ja, slet adressen</label>`,
  (f) => { const r = S.removeAddress(db, ui.user, a.id, { moveTo: f.moveTo || null, today: todayIso() });
    toast(`Adressen er slettet${r.moved ? ` · ${r.moved} aftaler flyttet` : ''}${r.stopped ? ` · ${r.stopped} aftaler stoppet` : ''}`); });
}
function agrAddrDialog(id) {
  const g = db.agreements.find((x) => x.id === id); if (!g) return; const c = cust(g.customerId); const cur = addr(g.addressId);
  const others = db.addresses.filter((a) => a.customerId === g.customerId && a.id !== g.addressId && !a.archived);
  const hint = D.addrHint(g.service); const hn = (hint || '').replace(/\s*\d.*$/, '').toLowerCase();
  const zc = (cur?.street || '').match(/\d{4}\s+[^,]+$/)?.[0] || ''; const sug = hint ? [hint, zc].filter(Boolean).join(', ') : '';
  const pre = hn && others.find((a) => a.street.toLowerCase().includes(hn));
  const open = db.visits.filter((v) => v.agreementId === g.id && (v.status === 'planlagt' || v.status === 'udsat'));
  openDlg(`<h2>📍 Flyt aftale til anden adresse</h2><p><b>${esc(c?.name)}</b> · "${esc(g.service)}"<br><span class="small mute">Ligger nu på ${esc(cur?.street || '–')}</span></p>
    <label><span>Flyt til</span><select name="to">${others.map((a) => `<option value="${a.id}" ${a === pre ? 'selected' : ''}>${esc(a.street)}</option>`).join('')}<option value="__new" ${pre ? '' : 'selected'}>+ Ny adresse</option></select></label>
    <div id="aaNew">${addrField({ label: 'Ny adresse', value: sug, required: false })}</div>
    <p class="small mute">${open.length} planlagte besøg flyttes med. Udførte besøg og fakturaer ændres ikke. Ny adresse får koordinater fra Google${db.settings.googleKey ? '' : ' – mangler Google-nøgle, så brug "Hent manglende koordinater" under Admin bagefter'}.</p>`,
  async (f) => {
    let a;
    if (f.to === '__new') { const street = (f.street || '').trim(); if (!street) return 'Skriv adressen';
      a = { id: S.uid('adr'), customerId: g.customerId, street, access: '', lat: num(f.lat), lng: num(f.lng) }; await geoIfMissing(a);
      db.addresses.push(a);
    } else a = addr(f.to);
    if (!a) return 'Vælg en adresse';
    const from = g.addressId; g.addressId = a.id; for (const v of open) v.addressId = a.id;
    S.audit(db, ui.user.id, 'agreement.moveAddress', g.id, { from, to: a.id, visits: open.length });
    toast(`Flyttet til ${a.street}${a.lat == null ? ' – mangler koordinater (Admin → Hent manglende koordinater)' : ''}`);
  });
  const sel = document.querySelector('#dlgBody [name=to]'); const nw = document.getElementById('aaNew'); const upd = () => (nw.hidden = sel.value !== '__new'); sel.onchange = upd; upd();
}
const dblKey = (ids) => [...ids].sort().join(',');
/** Varig nøgle (kunde + adresse + opgaver og priser) – "Det er i orden" gælder også næste gang og efter ny import fra SkvizBiz. */
const dblStable = (ids) => { const vs = ids.map((id) => db.visits.find((v) => v.id === id)).filter(Boolean); if (!vs.length) return ''; const c = cust(vs[0].customerId);
  return 's:' + [c?.customerNo || c?.skvizbizId || c?.name || '', addr(vs[0].addressId)?.street || '', ...vs.map((v) => { const g = db.agreements.find((x) => x.id === v.agreementId); return `${g?.service ?? v.service ?? ''}|${g?.price ?? v.price ?? ''}`; }).sort()].join('¦'); };
function dblGroups() {
  const other = (v) => S.freeRoute(route(v.routeId)); const ok = new Set(db.settings.dblOk || []);
  return D.findDoubleBookings(db.visits.filter((v) => v.plannedDate >= todayIso() && !other(v) && !D.offPlan(v))).filter((ids) => !ok.has(dblKey(ids)) && !ok.has(dblStable(ids)));
}
function dblDialog() {
  const groups = dblGroups();
  openDlg(`<h2>Mulige dobbeltbookinger (${groups.length})</h2><p class="small mute">Samme adresse samme dag med samme opgave to gange, eller på to forskellige ruter. Aflys det besøg, der er forkert, eller ret aftalen på kundekortet.</p>
    ${groups.map((ids) => { const vs = ids.map((id) => db.visits.find((v) => v.id === id)); const c = cust(vs[0].customerId);
      return `<div class="card" style="padding:10px"><div class="row"><b class="sp"><a href="#" data-cust="${c.id}">${esc(c.name)}</a> · ${fmt(vs[0].plannedDate)} ${vs[0].plannedDate.slice(0, 4)}</b><button type="button" class="small" data-act="dblOk" data-id="${esc(dblKey(ids))}">✓ Det er i orden</button></div><div class="small mute">${esc(addr(vs[0].addressId)?.street)}</div>
      <table>${vs.map((v) => `<tr class="small"><td>${esc(v.service)}</td><td>${esc(route(v.routeId)?.name ?? 'Uden rute')}</td><td>${kr(D.visitTotal(v))}</td><td>${v.manual ? 'manuelt booket' : 'fast aftale'}</td><td>${v.status === 'planlagt' ? `<button type="button" class="bad" data-act="dblCancel" data-id="${v.id}">Aflys dette</button>` : pill(v.status)}</td></tr>`).join('')}</table></div>`; }).join('') || '<p class="mute">Ingen.</p>'}`, null, 'Luk');
}
function issuesDialog(batchId) {
  const bs = (db.imports || []).filter((b) => !b.rolledBack && b.issues?.length && (!batchId || b.batchId === batchId));
  const rows = bs.flatMap((b) => b.issues.map((i, k) => ({ ...i, key: b.batchId + ':' + k })));
  const findCust = (line) => { const no = (String(line).match(/^(\d{8})/) || [])[1]; return no ? db.customers.find((c) => c.customerNo === no) : null; };
  const nameIn = (msg) => db.customers.find((c) => c.name && String(msg).startsWith(c.name + ':')) || db.customers.find((c) => c.name && String(msg).includes('"' + c.name + '"'));
  const groups = [['Skal tjekkes', (i) => !i.warn || /kan høre til|ikke genkendt|ingen af kundens ruter|ukendt/.test(i.msg)], ['Flyttet / koblet automatisk', (i) => /flyttet til|koblet til/.test(i.msg)], ['Kun i ruteoversigt (uden kundenr.) – mulige dubletter', (i) => /ikke fundet i stamdata/.test(i.msg)], ['Øvrige', () => true]];
  const used = new Set();
  openDlg(`<h2>Advarsler fra importen</h2><p class="small mute">Klik på kunden for at rette, og markér som løst. "Ingen aftaler" og "flere aftaler" er ofte i orden.</p>
    ${groups.map(([title, f]) => { const g = rows.filter((r) => !used.has(r.key) && f(r)); g.forEach((r) => used.add(r.key)); if (!g.length) return '';
      return `<details ${title === 'Skal tjekkes' ? 'open' : ''}><summary><b>${title}</b> (${g.filter((r) => !r.done).length} uløste)</summary><table>${g.map((r) => { const c = findCust(r.line) || nameIn(r.msg);
        return `<tr class="small" style="opacity:${r.done ? .45 : 1}"><td style="color:var(${r.warn ? '--warn' : '--bad'})">${esc(r.msg)}</td><td>${c ? `<a href="#" data-cust="${c.id}">Åbn kunde</a>` : `<span class="mute">${esc(r.line)}</span>`}</td><td><button type="button" data-act="issueDone" data-k="${r.key}">${r.done ? '✓ Løst' : 'Markér løst'}</button></td></tr>`; }).join('')}</table></details>`; }).join('') || '<p class="mute">Ingen advarsler.</p>'}`, null, 'Luk');
}

/** Ruteseddel (til print) for én rute på én dag. */
function routeSheetHtml(r, day) {
  const stops = routeStops(r.id, day); const total = stops.filter((v) => v.status !== 'aflyst').reduce((s2, v) => s2 + D.visitTotal(v), 0);
  const km = Math.round(routeKm(stops.map((v) => addr(v.addressId)).filter(Boolean)) * 1.3);
  return `<div class="sheet-page"><h2>${fmt(day)} ${day.slice(0, 4)} uge ${D.isoWeek(day)} – Rute: ${esc(r.name)}</h2><div class="small mute">${esc(emp(r.employeeId)?.name || '')} · udskrevet ${fmtTs(new Date().toISOString())} · ${stops.length} besøg · ${D.hm(mins(stops))} t · ca. ${km} km</div>
    <table><tr><th>Nr</th><th>Adresse</th><th>Navn</th><th>Tlf.</th><th>Kont.</th><th style="text-align:right">Beløb</th><th>Bemærkninger</th><th>Opgave</th><th>Tid</th></tr>
    ${stops.map((v, i) => { const c = cust(v.customerId), a = addr(v.addressId) || {}; const ag = db.agreements.find((x) => x.id === v.agreementId);
      return `<tr data-id="${v.id}" class="${v.status === 'aflyst' ? 'struck' : ''}"><td>${i + 1}</td><td>${esc(a.street)}</td><td>${esc(c?.name)}</td><td>${esc(c?.phone)}</td><td>${c?.paymentMethod === 'kontant' ? '✓' : ''}</td><td style="text-align:right">${kr(D.visitTotal(v))}</td><td class="small">${esc(a.access)}${a.obs ? ` <b>⚠ ${esc(a.obs)}</b>` : ''}${c?.rememberNext ? `<br><b>Husk: ${esc(c.rememberNext)}</b>` : ''}${missedPrint(v)}${D.wishTime(c) ? `<br><b>Besøg ${esc(D.wishTimeText(D.wishTime(c)))}</b>` : ''}${c?.callBefore ? '<br><b>Ring før besøg</b>' : ''}</td><td class="small">${esc(v.service)} (${ag?.intervalWeeks ? ag.intervalWeeks + 'u' : 'enkelt'})</td><td>${D.hm(v.durationMin ?? 15)}</td></tr>`; }).join('')}
    <tr><td colspan="5"><b>I alt (ekskl. moms)</b></td><td style="text-align:right"><b>${kr(total)}</b></td><td colspan="2"></td><td><b>${D.hm(mins(stops))}</b></td></tr></table></div>`;
}
/** Ét ark pr. dag med alle valgte ruter (følger dagsplanen hvis den findes). */
function daySheetHtml(day, rids) {
  const plan = db.dayPlans?.[day];
  let stops = rids.flatMap((rid) => routeStops(rid, day));
  sortByDay(day, stops); // samme rækkefølge som dagsplanen (korteste tur)
  const total = stops.filter((v) => v.status !== 'aflyst').reduce((s2, v) => s2 + D.visitTotal(v), 0);
  const km = plan?.legs ? Math.round(DP.sumLegs(plan.legs).m / 1000) : Math.round(routeKm(stops.map((v) => addr(v.addressId)).filter(Boolean)) * 1.3);
  const names = rids.map((rid) => route(rid)?.name).filter(Boolean);
  let lastR = null;
  return `<div class="sheet-page"><h2>${fmt(day)} ${day.slice(0, 4)} uge ${D.isoWeek(day)} – ${names.length > 1 ? 'Ruter' : 'Rute'}: ${esc(names.join(', '))}</h2>
    <div class="small mute">Udskrevet ${fmtTs(new Date().toISOString())} · ${stops.length} besøg · arbejde ${D.hm(mins(stops))} t · kørsel ca. ${km} km${plan ? ' · rækkefølge fra dagsplan' : ''}</div>
    <table><tr><th>Nr</th><th>Adresse</th><th>Navn</th><th>Tlf.</th><th>Kont.</th><th style="text-align:right">Beløb</th><th>Bemærkninger</th><th>Opgave</th><th>Tid</th></tr>
    ${stops.map((v, i) => { const c = cust(v.customerId), a = addr(v.addressId) || {}; const ag = db.agreements.find((x) => x.id === v.agreementId);
      const sub = !plan && names.length > 1 && v.routeId !== lastR ? `<tr class="subhead"><td colspan="9"><b>${esc(route(v.routeId)?.name)}</b></td></tr>` : ''; lastR = v.routeId;
      return `${sub}<tr class="${v.status === 'aflyst' ? 'struck' : ''}"><td>${i + 1}</td><td>${esc(a.street)}</td><td>${esc(c?.name)}</td><td>${esc(c?.phone)}</td><td>${c?.paymentMethod === 'kontant' ? '✓' : ''}</td><td style="text-align:right">${kr(D.visitTotal(v))}</td><td class="small">${esc(a.access)}${a.obs ? ` <b>⚠ ${esc(a.obs)}</b>` : ''}${c?.rememberNext ? `<br><b>Husk: ${esc(c.rememberNext)}</b>` : ''}${missedPrint(v)}${D.wishTime(c) ? `<br><b>Besøg ${esc(D.wishTimeText(D.wishTime(c)))}</b>` : ''}${c?.callBefore ? '<br><b>Ring før besøg</b>' : ''}</td><td class="small">${esc(v.service)} (${ag?.intervalWeeks ? ag.intervalWeeks + 'u' : 'enkelt'})</td><td>${D.hm(v.durationMin ?? 15)}</td></tr>`; }).join('')}
    <tr><td colspan="5"><b>I alt (ekskl. moms)</b></td><td style="text-align:right"><b>${kr(total)}</b></td><td colspan="2"></td><td><b>${D.hm(mins(stops))}</b></td></tr></table></div>`;
}
/** A4-faktura til kunder med fakturatype "Papir". Fakturanummer tildeles af e-conomic. */
function invoiceHtml(v) {
  const { payer, to, delivery, lines, net, vat, gross, days } = S.paperInvoice(db, v); const f = db.settings.firm || {}; const due = D.addDays(v.plannedDate, days);
  return `<div class="sheet-page invoice"><div class="inv-head"><div><h2>${esc(f.name || 'Sindal Vinduespolering')}</h2><div class="small">${esc(f.address || '')}<br>${f.cvr ? 'CVR ' + esc(f.cvr) : ''}${f.phone ? ' · Tlf. ' + esc(f.phone) : ''}${f.email ? '<br>' + esc(f.email) : ''}</div></div>
      <div class="inv-meta"><h2>Faktura</h2><div class="small">Fakturanr.: <i>tildeles i e-conomic</i><br>Dato: ${fmt(v.plannedDate)} ${v.plannedDate.slice(0, 4)}<br>Kundenr.: ${esc(payer.customerNo || '')}<br>Forfald: ${fmt(due)} ${due.slice(0, 4)} (d.d. + ${days} dage)</div></div></div>
    <div class="inv-to"><b>${esc(to.name)}</b><br>${esc(to.address || '')}<br>${esc([to.zip, to.city].filter(Boolean).join(' '))}${delivery ? `<br><span class="small">Leveringssted: ${esc(delivery)}</span>` : ''}</div>
    <table><tr><th>Beskrivelse</th><th style="text-align:right">Beløb</th></tr>${lines.map((l) => `<tr><td>${esc(l.description)}</td><td style="text-align:right">${kr(l.unitNetPrice)}</td></tr>`).join('')}
      <tr><td style="text-align:right">I alt ekskl. moms</td><td style="text-align:right">${kr(net)}</td></tr><tr><td style="text-align:right">${D.isVatFree(payer) ? 'Momsfri' : 'Moms 25 %'}</td><td style="text-align:right">${kr(vat)}</td></tr>
      <tr><td style="text-align:right"><b>At betale</b></td><td style="text-align:right"><b>${kr(gross)}</b></td></tr></table>
    <p class="small">Betaling: ${f.bank ? 'Bank reg./konto ' + esc(f.bank) : ''}${f.mobilepay ? ' · MobilePay ' + esc(f.mobilepay) : ''}${!f.bank && !f.mobilepay ? '<i>Udfyld bank/MobilePay under Admin → Firma</i>' : ''}. Angiv kundenr. ved betaling.</p></div>`;
}
function printView() {
  const keys = [...(ui.printSet || [])].map((k) => k.split('|')).filter(([rid]) => route(rid));
  const byDay = new Map(); for (const [rid, d] of keys) byDay.set(d, [...(byDay.get(d) || []), rid]);
  const days = [...byDay.keys()].sort();
  // A4-fakturaer er slået fra indtil e-conomic er koblet på (fakturanumre skal komme derfra)
  const invVisits = !db.settings.printInvoices ? [] : days.flatMap((d) => byDay.get(d).flatMap((rid) => routeStops(rid, d))).filter((v) => v.status === 'planlagt' || v.status === 'udsat').filter((v) => { const c = cust(v.customerId); const p = (c.billTo && cust(c.billTo)) || c; return p.invoiceType === 'print' && p.invoiceInterval !== 'betaler'; }); // samlede fakturaer kendes først bagefter
  $view.innerHTML = `<div class="toolbar noprint"><button data-act="planBack">← Kalender</button><h2 class="sp">Udskriv ${days.length} ${days.length === 1 ? 'dag' : 'dage'}${invVisits.length ? ` · ${invVisits.length} A4-fakturaer` : ''}</h2><button class="pri" data-act="print">🖨 Udskriv</button></div>
    ${invVisits.length ? '<p class="small mute noprint">Fakturaerne er til kunder med fakturatype "Papir". Fakturanummer tildeles, når fakturaen bogføres i e-conomic.</p>' : ''}
    <div class="card sheet">${days.map((d) => daySheetHtml(d, byDay.get(d).sort((a, b) => route(a).name.localeCompare(route(b).name)))).join('')}${invVisits.map(invoiceHtml).join('')}</div>`;
}
/** Klik på en dag: ferie/fridag, dagsplan, flyt hele dagen. */
function dayOptions(d) {
  const info = db.closedInfo?.[d]; const isClosed = db.closedDays.includes(d);
  openDlg(`<h2>${fmt(d)} ${d.slice(0, 4)}</h2>${isClosed ? `<p><span class="pill warn">${esc(info?.label || 'Lukket')}</span></p>` : ''}<div class="menu">
    <button type="button" data-act="ferie" data-d="${d}">🏖 Indsæt ferie / fridag …</button>
    ${isClosed ? `<button type="button" data-act="ferieDel" data-d="${d}">Fjern ${esc((info?.label || 'lukkedag').toLowerCase())}</button>` : ''}
    <button type="button" data-act="dayPlan" data-d="${d}">🗺 Dagsplan for dagen</button>
    <button type="button" data-act="dayMenu" data-d="${d}">📅 Flyt / aflys hele dagen …</button></div>`, null, 'Luk');
}
function ferieDialog(d) {
  ui._fe = { a: d, b: d, step: 1, month: d.slice(0, 7) };
  openDlg(`<h2>🏖 Ferie / fridag</h2><p class="small mute">Klik på første og sidste dag i perioden. Klik kun én gang for en enkelt dag.</p><div id="feCal"></div>
    <div class="grid"><label><span>Type</span><select name="label"><option>Ferie</option><option>Fridag</option><option>Lukket</option></select></label>
    <label><span>Besøg i perioden</span><select name="mode"><option value="move">Flyt til første arbejdsdag efter perioden</option><option value="shift">Flyt dem og forskyd alle fremtidige aftaler tilsvarende</option><option value="keep">Lad dem stå – jeg flytter dem selv</option></select></label></div>`,
  (f) => applyFerie(f.label, f.mode), 'Annuller');
  drawFerie();
}
function drawFerie() {
  const el = document.getElementById('feCal'); if (!el) return; const { a, b, month } = ui._fe;
  const first = month + '-01'; const start = D.addDays(first, -D.weekday(first)); const mNames = ['januar', 'februar', 'marts', 'april', 'maj', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'december'];
  const cells = []; for (let i = 0; i < 42; i++) { const d = D.addDays(start, i); if (i >= 35 && d.slice(0, 7) !== month) break; cells.push(d); }
  const n = D.diffDays(a, b) + 1;
  el.innerHTML = `<div class="mcal"><div class="mcal-h"><button type="button" class="icon" data-act="feMonth" data-v="-1">‹</button><b>${mNames[+month.slice(5) - 1]} ${month.slice(0, 4)}</b><button type="button" class="icon" data-act="feMonth" data-v="1">›</button></div>
    <div class="mcal-g">${['M', 'T', 'O', 'T', 'F', 'L', 'S'].map((x) => `<span class="dn">${x}</span>`).join('')}${cells.map((d) => `<button type="button" data-act="feDay" data-d="${d}" class="${d.slice(0, 7) !== month ? 'out' : ''} ${d >= a && d <= b ? 'in' : ''} ${d === a || d === b ? 'end' : ''} ${D.isClosedDay(d, db.closedDays) ? 'closed' : ''}">${+d.slice(8)}</button>`).join('')}</div>
    <p class="small">Valgt: <b>${fmt(a)}${n > 1 ? ' – ' + fmt(b) : ''}</b> (${n} ${n === 1 ? 'dag' : 'dage'})</p></div>`;
}
function applyFerie(label, mode) {
  const { a, b } = ui._fe; db.closedInfo ||= {}; let n = 0;
  for (let d = a; d <= b; d = D.addDays(d, 1)) { db.closedInfo[d] = { label }; if (!db.closedDays.includes(d)) { db.closedDays.push(d); n++; } }
  db.closedDays.sort();
  let moved = 0; const sn = S.dateSnap(db);
  if (D.holidayShiftFrom()) { S.replanHolidays(db, todayIso(), levelOpts()); S.audit(db, ui.user.id, 'calendar.closed', `${a}..${b}`, { label, conveyor: true }); let wk = 0; for (let d = a; d <= b; d = D.addDays(d, 1)) if (D.weekday(d) < 5) wk++; return toast(`${label} ${fmt(a)}${a !== b ? '–' + fmt(b) : ''} indsat – planen er rykket ${wk} ${wk === 1 ? 'hverdag' : 'hverdage'}`); }
  if (mode === 'shift') { const to = D.nextWorkday(D.addDays(b, 1), db.closedDays);
    for (const v of db.visits.filter((x) => (x.status === 'planlagt' || x.status === 'udsat') && x.plannedDate >= a && x.plannedDate <= b)) { try { S.moveVisit(db, ui.user, v.id, to, 'shift'); moved++; } catch {} } }
  if (mode === 'move') { const to = D.nextWorkday(D.addDays(b, 1), db.closedDays);
    for (const v of db.visits) if ((v.status === 'planlagt' || v.status === 'udsat') && v.plannedDate >= a && v.plannedDate <= b) { v.history.push({ at: new Date().toISOString(), by: ui.user.id, action: 'flyttet', from: v.plannedDate, to, mode: 'ferie' }); v.plannedDate = to; moved++; } }
  S.audit(db, ui.user.id, 'calendar.closed', `${a}..${b}`, { label, moved });
  toast(`${label} ${fmt(a)}${a !== b ? '–' + fmt(b) : ''} indsat${moved ? ` · ${moved} besøg flyttet til ${fmt(D.nextWorkday(D.addDays(b, 1), db.closedDays))}` : ''}` + (moved ? overCapNote(S.changedDates(db, sn)) : ''));
}

/** Klik på kanten af en rute: menu med muligheder. */
function routeMenu(rid, day) {
  const r = route(rid); const vs = db.visits.filter((v) => v.routeId === rid && v.plannedDate === day);
  ui._rm = { rid, day };
  openDlg(`<h2>${esc(r.name)} <span class="mute">${fmt(day)}</span></h2><p class="small mute">${vs.length} besøg · ${D.hm(mins(vs))} t</p>${routeMenuButtons(rid, day)}`, null, 'Luk');
}
function routeMenuButtons(rid, day) {
  return `<div class="menu">
      <button type="button" data-route="${rid}" data-day="${day}">✓ Færdigmeld</button>
      <button type="button" data-route="${rid}" data-day="${day}" data-showmap="1">🗺 Vis ruten på kort</button>
      <button type="button" data-act="printRoute" data-r="${rid}" data-d="${day}">🖨 Udskriv ruteseddel</button>
      <button type="button" data-act="rmMove">📅 Flyt ruten til anden dag …</button>
      <button type="button" data-act="rmPart">✂ Flyt nogle kunder til anden dag …</button>
      <button type="button" data-act="rmSms">📱 SMS til kunderne på ruten</button>
      <button type="button" data-act="dayPlan" data-d="${day}">🗺 Dagsplan for dagen</button>
      <button type="button" data-act="rmSelect">☑ ${ui.calSel?.has(rid + '|' + day) ? 'Fravælg' : 'Vælg'} til samlet udskrift</button>
    </div>`;
}

/* ---------------- Dagsplan (på tværs af faste ruter) ---------------- */
const startPoint = () => { const st = db.settings.start; return st?.address ? { street: st.address, lat: st.lat ?? null, lng: st.lng ?? null } : null; };
/** Træk-og-slip i en liste (mus og finger). Elementer har data-id; håndtag har klassen .handle. */
function makeSortable(listEl, onDrop) {
  if (!listEl) return; let drag = null;
  listEl.addEventListener('pointerdown', (e) => { const h = e.target.closest('.handle'); if (!h) return; const item = h.closest('[data-id]'); if (!item) return;
    drag = { item, id: e.pointerId }; item.classList.add('dragging'); listEl.setPointerCapture(e.pointerId); e.preventDefault(); });
  listEl.addEventListener('pointermove', (e) => { if (!drag) return;
    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-id]');
    if (over && over !== drag.item && over.parentNode === listEl) { const r = over.getBoundingClientRect(); listEl.insertBefore(drag.item, e.clientY > r.top + r.height / 2 ? over.nextSibling : over); }
    const vr = listEl.getBoundingClientRect(); if (e.clientY < 60) window.scrollBy(0, -12); else if (e.clientY > window.innerHeight - 80) window.scrollBy(0, 12); });
  const end = () => { if (!drag) return; drag.item.classList.remove('dragging'); drag = null; onDrop([...listEl.querySelectorAll(':scope > [data-id]')].map((x) => x.dataset.id)); };
  listEl.addEventListener('pointerup', end); listEl.addEventListener('pointercancel', end);
}
/** Google-køretider (og vejrute) for en rækkefølge af besøg – hentes automatisk og huskes. */
const gKey = (k, ids, opt) => k + '|' + (opt ? [...ids].sort() : ids).join(',');
/** Googles svar gemmes på enheden (IndexedDB), så de samme ruter ikke hentes igen efter genstart. Højst 400, nyeste beholdes. */
let gSaveT = null;
function persistGoogle() { clearTimeout(gSaveT); gSaveT = setTimeout(() => {
  const ok = Object.entries(ui._google || {}).filter(([, v]) => v && !v.error && v.t).sort((a, b) => b[1].t - a[1].t).slice(0, 400);
  KV.set('vindue-gcache', Object.fromEntries(ok)).catch(() => {}); }, 2000); }
KV.get('vindue-gcache').then((c) => { if (c && typeof c === 'object') { const max = Date.now() - 120 * 864e5; ui._google = { ...Object.fromEntries(Object.entries(c).filter(([, v]) => v?.t > max)), ...(ui._google || {}) }; softRender(); } }).catch(() => {});
function googleFor(cacheKey, ids, { start, end, optimize, pointOf, onDone }) {
  const c = (ui._google ||= {}); if (c[cacheKey] || !db.settings.googleKey || !ids.length) return c[cacheKey] || null;
  if ((ui._gBusy ||= new Set()).has(cacheKey)) return null;
  ui._gBusy.add(cacheKey);
  const A = pointOf || ((id) => addr(db.visits.find((v) => v.id === id).addressId));
  DP.googleDay(db.settings.googleKey, { start, end, stops: ids.map(A), optimize })
    .then((r) => { c[cacheKey] = { order: r.order.map((k) => ids[k]), legs: r.legs, polylines: r.polylines, t: Date.now() }; persistGoogle(); onDone?.(c[cacheKey]); S.audit(db, ui.user.id, 'google.routes', cacheKey.slice(0, 40), { stops: ids.length }); })
    .catch((err) => { c[cacheKey] = { error: err.message }; toast(err.message); })
    .finally(() => { ui._gBusy.delete(cacheKey); softRender(); });
  return null;
}
/** Dagens rækkefølge (på tværs af ruter). Ingen plan = som de faste ruter. */
/** Dagens rækkefølge: altid den korteste tur (alle ruter på dagen blandet, samme adresse samlet). Har dagen en rettet rækkefølge, bruges den, og nye besøg sættes ind, hvor de giver mindst omvej. */
/**
 * Måling: hvor meget betyder Google? For de næste arbejdsdage hentes rigtige køretider fra Google for
 * 1) rutens faste rækkefølge, 2) appens rækkefølge nu (korteste tur i fugleflugt), 3) Googles egen optimering af 2).
 */
async function googleCompare(nDays = 5) {
  const key = db.settings.googleKey; const st = startPoint(); if (!key || !st) return toast('Kræver Google-nøgle og startadresse (Admin)');
  const days = []; const stop = D.addDays(todayIso(), 60);
  for (let d = D.nextWorkday(D.addDays(todayIso(), 1), db.closedDays); days.length < nDays && d < stop; d = D.nextWorkday(D.addDays(d, 1), db.closedDays)) {
    const vs = dayVisits(d).filter((v) => v.status === 'planlagt'); if (new Set(vs.map((v) => v.addressId)).size >= 3) days.push({ d, vs }); }
  if (!days.length) return toast('Ingen dage med mindst 3 adresser de næste 60 dage');
  const A = (v) => addr(v.addressId) || {};
  const stopsOf = (ids, byId) => { const seen = new Set(); const out = []; for (const id of ids) { const v = byId.get(id); if (!v || seen.has(v.addressId)) continue; seen.add(v.addressId); const a = A(v); if (a.lat != null || a.street) out.push(a); } return out; };
  const tot = (g) => { const s = DP.sumLegs(g.legs); return { min: Math.round(s.sec / 60), km: s.m / 1000 }; };
  const rows = []; let calls = 0;
  const cell = (x, ref) => x == null ? '–' : `${D.hm(x.min)} t <span class="small mute">${Math.round(x.km)} km</span>${ref && ref.min !== x.min ? ` <span class="small ${x.min < ref.min ? 'ok-t' : 'warn-t'}">${x.min < ref.min ? '−' : '+'}${Math.abs(ref.min - x.min)} min</span>` : ''}`;
  const paint = (done) => { const el = document.getElementById('gcmp'); if (!el) return; const ok = rows.filter((r) => !r.err); const sum = (k) => ok.reduce((s, r) => ({ min: s.min + r[k].min, km: s.km + r[k].km }), { min: 0, km: 0 });
    el.innerHTML = `<table><tr><th>Dag</th><th>Adresser</th><th>Rutens faste rækkefølge</th><th>Appen nu (fugleflugt)</th><th>Google-optimeret</th></tr>
      ${rows.map((r) => `<tr><td>${fmt(r.d)}</td><td>${r.n}</td>${r.err ? `<td colspan="3" class="warn-t small">${esc(r.err)}</td>` : `<td>${cell(r.route)}</td><td>${cell(r.app, r.route)}</td><td>${cell(r.opt, r.app)}</td>`}</tr>`).join('')}
      ${ok.length > 1 ? `<tr><td colspan="2"><b>I alt</b></td><td><b>${cell(sum('route'))}</b></td><td><b>${cell(sum('app'), sum('route'))}</b></td><td><b>${cell(sum('opt'), sum('app'))}</b></td></tr>` : ''}</table>
      <p class="small mute">${done ? '' : 'Beregner … '}Rigtig køretid fra Google for hele dagen fra start til hjem (uden arbejdstid). Grøn = kortere end kolonnen til venstre. ${calls} Google-beregninger brugt (gratis inden for den månedlige kvote).</p>`; };
  openDlg(`<h2>📏 Google mod fugleflugt</h2><div id="gcmp"><p>Beregner ${days.length} dage …</p></div>`, null, 'Luk');
  for (const { d, vs } of days) {
    const byId = new Map(vs.map((v) => [v.id, v])); const route = stopsOf(DP.routeOrderBest(vs, db.routes, A, st), byId); const app = stopsOf(dayOrder(d, vs), byId);
    try { const r = { d, n: app.length };
      r.route = tot(await DP.googleDay(key, { start: st, stops: route })); r.app = tot(await DP.googleDay(key, { start: st, stops: app })); r.opt = tot(await DP.googleDay(key, { start: st, stops: app, optimize: true }));
      calls += 3 * Math.ceil(app.length / 24); rows.push(r); } catch (e) { rows.push({ d, n: app.length, err: e.message }); }
    paint(false);
  }
  paint(true); S.audit(db, ui.user.id, 'google.compare', '-', { days: rows.length, calls });
}
const _dayOrdBest = new Map();
/** Sortér en liste besøg efter dagens rækkefølge (aflyste o.l. og fri rute til sidst i deres nuværende orden). */
function sortByDay(day, list) { const ord = new Map(dayOrder(day, dayVisits(day)).map((id, i) => [id, i])); return list.sort((a, b) => (ord.get(a.id) ?? 1e6) - (ord.get(b.id) ?? 1e6)); }
function dayOrder(day, vs) {
  const st = startPoint(); const A = (v) => addr(v.addressId) || {};
  const ck = vs.map((v) => v.id + ':' + v.addressId).sort().join() + '|' + (st?.lat ?? '') + ',' + (st?.lng ?? '');
  let base = _dayOrdBest.get(ck); if (!base) { base = DP.bestDayOrder(vs, db.routes, A, st); if (_dayOrdBest.size > 400) _dayOrdBest.clear(); _dayOrdBest.set(ck, base); }
  const p = db.dayPlans?.[day];
  if (!p?.order) { const tk = winSig(vs); if (!tk) return base; const k2 = ck + tk; let o = _dayOrdBest.get(k2); if (!o) { o = DP.orderByWindow(base, stopInfo(vs), { start: st, at: dayStart(), stopMin: Number(db.settings.stopMin) || 0, factor: db.settings.driveFactor || 1 }); _dayOrdBest.set(k2, o); } return o; } // kundernes tidsrum
  const byId = new Map(vs.map((v) => [v.id, v])); const out = p.order.filter((id) => byId.has(id));
  const d = (a, b) => (a?.lat == null || b?.lat == null ? 0 : DP.km(a, b) ?? 0);
  for (const id of base.filter((x) => !out.includes(x))) { const a = A(byId.get(id)); let bi = out.length, bc = Infinity;
    for (let k = 0; k <= out.length; k++) { const p0 = k ? A(byId.get(out[k - 1])) : st, p1 = k < out.length ? A(byId.get(out[k])) : st; const c = d(p0, a) + d(a, p1) - d(p0, p1); if (c < bc - 1e-9) { bc = c; bi = k; } }
    out.splice(bi, 0, id); }
  return out;
}
/* Kundens tidsrum på dagen: starttidspunktet står under Admin → Kørsel; tiderne er beregnede og dermed omtrentlige */
const dayStart = () => D.clockMin(db.settings.dayStart) ?? 450;
const winOf = (v) => D.wishTime(cust(v.customerId));
const stopInfo = (vs) => { const m = new Map(vs.map((v) => [v.id, { a: addr(v.addressId) || {}, key: v.addressId || v.id, min: D.visitMin(v), win: winOf(v) }])); return (id) => m.get(id); };
/** Alt, der kan ændre rækkefølgen på en dag med tidsrum ('' = ingen kunder med tidsrum den dag). */
const winSig = (vs) => (vs.some(winOf) ? '|' + [dayStart(), db.settings.stopMin || 0, db.settings.driveFactor || 1, ...vs.map((v) => { const w = winOf(v); return `${v.id}:${D.visitMin(v)}:${w ? w.from + '-' + w.to : ''}`; }).sort()].join() : '');
/** Beregnede ankomsttider på dagen, med Googles køretider, når de er hentet. */
function dayTimes(day, vs = dayVisits(day), order = dayOrder(day, vs), legs = dayLegsFresh(day, vs)) {
  const st = startPoint(), info = stopInfo(vs), f = db.settings.driveFactor || 1; const mm = legs ? legs.map((l) => (l.sec == null ? null : l.sec / 60)) : DP.estimateLegs(order.map((id) => info(id).a), st).map((l) => (l.sec == null ? null : l.sec / 60 * f));
  return DP.arrivals(order, info, mm, { at: dayStart(), stopMin: Number(db.settings.stopMin) || 0, fromStart: legs ? legs.length > order.length : st?.lat != null });
}
/** Kunder, hvis tidsrum ikke kan nås den dag. Et kvarter er usikkerhed i beregningen, ikke en fejl, men siges alligevel, når dagen vises. */
const lateOn = (day) => { const vs = dayVisits(day).filter((v) => v.status === 'planlagt' || v.status === 'udsat'); if (!vs.some(winOf)) return []; const T = dayTimes(day); return vs.map((v) => ({ v, ...T.at.get(v.id) })).filter((x) => x.late > 0.5 && winOf(x.v)); };
const lateTxt = (x) => `${cust(x.v.customerId)?.name} nås først ca. kl. ${D.clockText(x.at)} (ønsker ${D.wishTimeText(winOf(x.v))})`;
function setDayOrder(day, order, extra = {}) { (db.dayPlans ||= {})[day] = { ...(db.dayPlans[day] || {}), order: [...order], mode: 'tilpasset', at: new Date().toISOString(), ...extra }; save(); }
function dagsplan() {
  const day = ui.planDay || todayIso(); db.dayPlans ||= {}; const saved = db.dayPlans[day];
  const vs = dayVisits(day); // Tagrenderens er ikke med – den udføres af en anden
  const byId = new Map(vs.map((v) => [v.id, v])); const A = (v) => addr(v.addressId) || {};
  const st = startPoint(); const useG = !!db.settings.googleKey;
  const order = dayOrder(day, vs);
  const g0 = useG && order.length ? googleFor(gKey(day + 'cur', order), order, { start: st, optimize: false }) : null; const g = g0 && !g0.error ? g0 : null;
  // Googles køretid gemmes på dagen (også når den følger de faste ruter), så kalenderen viser den rigtige tid og 🗺 farves
  if (g && saved?.legsFor !== order.join(',')) { db.dayPlans[day] = { ...(saved || {}), legs: g.legs, polylines: g.polylines, legsFor: order.join(','), gAt: new Date().toISOString() }; save(); }
  const legs = g?.legs || DP.estimateLegs(order.map((id) => A(byId.get(id))), st);
  const cur = DP.sumLegs(legs); const work = mins(vs); const T = dayTimes(day, vs, order, g?.legs || null), late = lateOn(day), L = dayLen(day, vs), cm = S.hardCapMin(db.settings.maxDayH);
  const first = order.length ? T.at.get(order[0]).wait : 0; // ventetid før dagens første kunde kan spares ved at køre senere
  const gm = []; const pts = order.map((id) => A(byId.get(id)).street); for (let i = 0; i < pts.length; i += 9) gm.push(mapsRoute(pts.slice(i, i + 10)));
  $view.innerHTML = `<div class="toolbar noprint"><button data-act="planBack">← Kalender</button><h2 class="sp">Dagsplan ${fmt(day)} ${day.slice(0, 4)}</h2><button data-act="print">🖨 Udskriv</button></div>
  <div class="card">
    <div class="row small"><span>${vs.length} besøg</span><span>Arbejde <b>${D.hm(work)}</b></span><span>Kørsel <b>${D.hm(winSig(vs) ? L.drive : Math.round(cur.sec / 60))}</b> (${Math.round(cur.m / 1000)} km)${cur.unknown ? ` <span class="warn-t">· ${cur.unknown} ben uden koordinater</span>` : ''}</span>${L?.wait ? `<span>Ventetid <b>${D.hm(L.wait)}</b></span>` : ''}<span>I alt <b>${D.hm(winSig(vs) ? L.total : work + Math.round(cur.sec / 60))}</b></span>
      <span class="pill ${g ? 'ok' : ''}">${g ? 'Køretider fra Google Maps' : useG ? (g0?.error ? 'Google fejlede – viser skøn' : 'Henter køretider fra Google …') : 'Skøn: luftlinje × 1,3 ved 50 km/t'}</span>
      <span class="pill">${saved?.order ? 'Tilpasset rækkefølge' : winSig(vs) ? 'Efter kundernes tidsrum' : 'Som de faste ruter'}</span>${order.length ? `<span>Start <b>${D.clockText(dayStart())}</b> · ${st ? 'hjemme' : 'færdig'} ca. <b>${D.clockText(T.end)}</b></span>` : ''}</div>
    ${L?.wait != null && L.total > cm ? `<div class="warnbox">⚠️ Dagen tager ${D.hm(L.total)} fra start til slut${L.wait ? `, heraf ${D.hm(L.wait)} ventetid` : ''}. Det er ${D.hm(L.total - cm)} over ${D.hm(cm)}.<div class="small">${first >= 1 ? `De første ${D.hm(first)} er ventetid før første kunde; dem kan I spare ved at køre senere. ` : ''}Flyt et besøg, eller aftal et andet tidsrum med kunden.</div></div>` : ''}
    ${late.length ? `<div class="warnbox">⚠️ ${late.map((x) => esc(lateTxt(x))).join('<br>')}<div class="small">${saved?.order ? 'Rækkefølgen er rettet i hånden. Tryk "↺ Som faste ruter", så lægger appen turen efter kundernes tidsrum.' : 'Den beregnede rækkefølge kan ikke nå tidsrummet. Træk evt. i rækkefølgen, flyt et besøg, eller start tidligere (Admin → Kørsel).'}</div></div>` : ''}
    ${st ? '' : '<div class="warnbox noprint">Sæt firmaets startadresse under Admin → Kørsel, så turen regnes fra og til den.</div>'}
    <div id="planMap" class="map"></div>
    <div class="toolbar noprint">${useG ? `<button class="pri" data-act="planOpt">✨ Optimér hele dagen</button><button data-act="planGoogle">🔄 Genberegn køretid</button>` : '<span class="small mute">Google Maps-nøgle ikke sat (Admin → Kørsel) – bruger skøn.</span>'}
      <span class="small mute">Træk i ⋮⋮ for at flytte. Ændringer gemmes med det samme.</span><span class="sp"></span>${saved?.order ? '<button data-act="planClear">↺ Som faste ruter</button>' : ''}</div>
    <table><thead><tr><th class="w1 noprint"></th><th class="w1">#</th><th>Kunde</th><th class="hide-m">Rute</th><th class="hide-m">Tid</th></tr></thead><tbody id="planList">
    ${order.map((id, i) => { const v = byId.get(id); const c = cust(v.customerId); const leg = legs[i + (st ? 0 : -1)];
      return `<tr data-id="${id}"><td class="noprint"><span class="handle" title="Træk">⋮⋮</span></td><td>${i + 1}</td><td><b>${esc(c.name)}</b><div class="small">${esc(A(v).street)}</div><div class="small">🕗 ca. ${D.clockText(T.at.get(id).at)}${winOf(v) ? ` · <b class="${T.at.get(id).late > 0.5 ? 'warn-t' : ''}">${esc(D.wishTimeText(winOf(v)))}</b>` : ''}${T.at.get(id).wait >= 1 ? ` · venter ${Math.round(T.at.get(id).wait)} min` : ''}</div>${leg?.sec != null && (st || i) ? `<div class="small mute">🚗 ${Math.round(leg.sec / 60)} min · ${(leg.m / 1000).toFixed(1)} km hertil</div>` : ''}</td><td class="hide-m"><span class="pill">${esc(route(v.routeId)?.name ?? 'Uden rute')}</span></td><td class="hide-m">${D.hm(v.durationMin ?? 15)}</td></tr>`; }).join('')}</tbody></table>
    <div class="toolbar noprint" style="margin-top:10px">${gm.map((u, k) => `<a class="btn" target="_blank" rel="noopener" href="${u}">Navigér i Google Maps${gm.length > 1 ? ` (del ${k + 1})` : ''} ↗</a>`).join('')}</div>
    <p class="small mute">Gælder kun denne dag – de faste ruter ændres under ruten → "↕ Rækkefølge". Dagsruten og rutesedlen følger dagens rækkefølge.</p></div>`;
  ui._planOrder = order;
  makeSortable(document.getElementById('planList'), (o) => { setDayOrder(day, o); render(); });
  showRouteMap(document.getElementById('planMap'), { start: st, polylines: g?.polylines, stops: order.map((id, i) => { const v = byId.get(id); const a = A(v); return { lat: a.lat, lng: a.lng, n: i + 1, title: cust(v.customerId)?.name, sub: a.street, done: v.status !== 'planlagt' && v.status !== 'udsat' }; }) }).catch(() => {});
}

/* ---------------- Rutens faste rækkefølge: optimér, træk, kort ---------------- */
function routeOrderView(r, head, master = false) {
  const live = new Set(db.agreements.filter((a) => a.routeId === r.id && a.active !== false).map((a) => a.addressId));
  const base = [...(r.order || []).filter((id) => live.has(id)), ...[...live].filter((id) => !(r.order || []).includes(id))];
  if (ui._ordFor !== r.id) { ui._ordFor = r.id; ui._ord = base; ui._ordStart = r.optStart || (startPoint() ? { type: 'home' } : { type: 'stop', id: base[0] }); ui._ordEnd = r.optEnd || 'back'; }
  ui._ord = [...ui._ord.filter((id) => live.has(id)), ...base.filter((id) => !ui._ord.includes(id))];
  const A = (id) => addr(id) || {}; const so = ui._ordStart;
  const startPt = so.type === 'home' ? startPoint() : so.type === 'custom' ? (so.street ? { street: so.street } : null) : so.id ? A(so.id) : null;
  const fixedFirst = so.type === 'stop' && so.id && ui._ord.includes(so.id) ? so.id : null;
  if (fixedFirst) ui._ord = [fixedFirst, ...ui._ord.filter((id) => id !== fixedFirst)];
  const rest = fixedFirst ? ui._ord.slice(1) : ui._ord;
  const endOpt = ui._ordEnd === 'back' ? undefined : null;
  const key = gKey('ord:' + r.id + '|' + JSON.stringify(so) + '|' + ui._ordEnd, rest);
  const useG = !!db.settings.googleKey;
  const g0 = useG && rest.length ? googleFor(key, rest, { start: startPt, end: endOpt, optimize: false, pointOf: A }) : null; const g = g0 && !g0.error ? g0 : null;
  const legs = g?.legs || DP.estimateLegs(rest.map(A), ui._ordEnd === 'back' ? startPt : null);
  const sum = DP.sumLegs(legs); const work = db.agreements.filter((a) => a.routeId === r.id && a.active !== false).reduce((t, a) => t + (a.durationMin ?? 15), 0);
  const changed = JSON.stringify(ui._ord) !== JSON.stringify(base);
  const name = (id) => { const c = cust(A(id).customerId); return c?.name || '?'; };
  $view.innerHTML = head + `<div class="card"><div class="row"><h2 class="sp">${master ? `${esc(r.name)} <span class="mute small">· ${ui._ord.length} adresser · hver ${r.intervalWeeks}. uge · ${esc(emp(r.employeeId)?.name || '')}</span>` : 'Rækkefølge – ' + esc(r.name)}</h2>${changed ? '<span class="pill warn">Ikke gemt</span>' : '<span class="pill ok">Gemt</span>'}</div>
    <div class="grid" style="margin:8px 0">
      <label><span>Start</span><select id="ordStart"><option value="home" ${so.type === 'home' ? 'selected' : ''} ${startPoint() ? '' : 'disabled'}>Firmaets adresse${startPoint() ? ' – ' + esc(startPoint().street) : ' (ikke sat)'}</option>
        <option value="stop" ${so.type === 'stop' ? 'selected' : ''}>En bestemt kunde først …</option><option value="custom" ${so.type === 'custom' ? 'selected' : ''}>Anden adresse …</option></select></label>
      ${so.type === 'stop' ? `<label><span>Første kunde</span><select id="ordFirst">${ui._ord.map((id) => `<option value="${id}" ${id === so.id ? 'selected' : ''}>${esc(name(id))} – ${esc(A(id).street)}</option>`).join('')}</select></label>` : ''}
      ${so.type === 'custom' ? `<label><span>Startadresse</span><input id="ordCustom" value="${esc(so.street || '')}" placeholder="Vej 1, 9870 Sindal"></label>` : ''}
      <label><span>Slut</span><select id="ordEnd"><option value="back" ${ui._ordEnd === 'back' ? 'selected' : ''}>Tilbage til start</option><option value="last" ${ui._ordEnd === 'last' ? 'selected' : ''}>Ved sidste kunde</option></select></label></div>
    <div class="row small"><span>${ui._ord.length} adresser</span><span>Arbejde <b>${D.hm(work)}</b></span><span>Kørsel <b>${D.hm(Math.round(sum.sec / 60))}</b> (${Math.round(sum.m / 1000)} km)</span><span>I alt <b>${D.hm(work + Math.round(sum.sec / 60))}</b></span>${(() => { const rev = db.agreements.filter((a) => a.routeId === r.id && a.active !== false).reduce((t2, a) => t2 + a.price, 0); const h = (work + sum.sec / 60) / 60;
      return rev ? `<span>Oms. pr. gang <b>${kr(Math.round(rev))}</b></span>${h ? `<span title="Omsætning pr. gang / (arbejde + kørsel)">Oms./time <b>${kr(Math.round(rev / h))}</b></span><span title="${WAGE_TIP}">Timeløn <b>${kr(Math.round(rev * wageRate(r.id) / h))}</b></span>` : ''}` : ''; })()}
      <span class="pill ${g ? 'ok' : ''}">${g ? 'Google Maps' : useG ? (g0?.error ? 'Google fejlede – skøn' : 'Henter Google …') : 'Skøn (ingen Google-nøgle)'}</span></div>
    <div id="ordMap" class="map"></div>
    <div class="toolbar"><button data-act="ordOpt" ${useG ? '' : 'disabled title="Kræver Google-nøgle (Admin → Kørsel)"'}>✨ Optimér med Google</button><span class="small mute">Træk i ⋮⋮ for at flytte en kunde.</span><span class="sp"></span>
      ${changed ? '<button data-act="ordReset">Fortryd</button>' : ''}<button class="pri" data-act="ordSave" ${changed || JSON.stringify(so) !== JSON.stringify(r.optStart || null) || ui._ordEnd !== (r.optEnd || 'back') ? '' : 'disabled'}>Gem som fast rækkefølge</button></div>
    ${master && ui.ordSel?.size ? `<div class="row selbar card" style="margin:6px 0"><b>${ui.ordSel.size} valgt</b><button data-act="ordMove">🗺 Flyt til anden rute …</button><button class="small" data-act="ordSelClear">Ryd valg</button></div>` : ''}
    <ol class="sortlist" id="ordList">${ui._ord.map((id, i) => { const a = A(id); const leg = fixedFirst && i === 0 ? null : legs[fixedFirst ? i - 1 : i];
      const ags = master ? db.agreements.filter((g) => g.addressId === id && g.routeId === r.id && g.active !== false) : [];
      const nv = master ? db.visits.filter((v) => v.addressId === id && v.routeId === r.id && v.status === 'planlagt' && v.plannedDate >= todayIso()).map((v) => v.plannedDate).sort()[0] : null;
      return `<li data-id="${id}" class="${id === fixedFirst ? 'fixed' : ''} ${ui.ordSel?.has(id) ? 'ksel' : ''}"><span class="handle" title="Træk">⋮⋮</span>${master ? `<input type="checkbox" data-osel="${id}" ${ui.ordSel?.has(id) ? 'checked' : ''}>` : ''}<span class="num">${i + 1}</span><div class="sp"><b><a href="#" data-cust="${a.customerId}">${esc(name(id))}</a></b><div class="small">${esc(a.street)}</div>${leg?.sec != null ? `<div class="small mute">🚗 ${Math.round(leg.sec / 60)} min · ${(leg.m / 1000).toFixed(1)} km hertil</div>` : ''}</div>
        ${master ? `<div class="small" style="text-align:right;min-width:180px">${ags.map((g) => `${esc(g.service)} · ${kr(D.priceAt(g, todayIso()))} · ${D.hm(g.durationMin ?? 15)}<br><span class="mute">${g.intervalWeeks ? 'hver ' + g.intervalWeeks + '. uge' : 'ikke fast'}</span>`).join('<br>')}${nv ? `<br><span class="mute">næste ${fmt(nv)}</span>` : ''}</div>` : ''}${id === fixedFirst ? '<span class="pill">start</span>' : ''}</li>`; }).join('')}</ol>
    <p class="small mute">Gemmes som rutens faste rækkefølge (bruges på alle fremtidige dage). En enkelt dag ændres i stedet under dagsplanen (🗺 på dagen).</p></div>`;
  makeSortable(document.getElementById('ordList'), (order) => { ui._ord = order; if (fixedFirst && order[0] !== fixedFirst) ui._ordStart = { type: 'stop', id: order[0] }; render(); });
  const set = () => render();
  document.getElementById('ordStart').onchange = (e) => { const v = e.target.value; ui._ordStart = v === 'stop' ? { type: 'stop', id: ui._ord[0] } : v === 'custom' ? { type: 'custom', street: so.street || '' } : { type: 'home' }; set(); };
  const f = document.getElementById('ordFirst'); if (f) f.onchange = (e) => { ui._ordStart = { type: 'stop', id: e.target.value }; set(); };
  const cu = document.getElementById('ordCustom'); if (cu) cu.onchange = (e) => { ui._ordStart = { type: 'custom', street: e.target.value.trim() }; set(); };
  document.getElementById('ordEnd').onchange = (e) => { ui._ordEnd = e.target.value; set(); };
  ui._ordCtx = { r, rest, startPt, endOpt, fixedFirst, A, so };
  const stops = ui._ord.map((id, i) => { const a = A(id); return { lat: a.lat, lng: a.lng, n: i + 1, title: name(id), sub: a.street }; });
  showRouteMap(document.getElementById('ordMap'), { start: so.type === 'stop' ? null : startPt?.lat != null ? startPt : null, polylines: g?.polylines, stops }).catch(() => {});
}

/* ---------------- Ruter & kort ---------------- */
function routeStops(routeId, day) {
  const r = route(routeId);
  const vs = db.visits.filter((v) => v.routeId === routeId && v.plannedDate === day);
  const order = r.order || []; const dp = db.dayPlans?.[day]?.order;
  const fixed = (a, b) => ((order.indexOf(a.addressId) + 1 || 999) - (order.indexOf(b.addressId) + 1 || 999)) || a.id.localeCompare(b.id);
  return vs.sort((a, b) => (dp ? (dp.indexOf(a.id) + 1 || 9999) - (dp.indexOf(b.id) + 1 || 9999) : 0) || fixed(a, b));
}
/** Ny rækkefølge for én rute på én dag (påvirker kun dagen; de andre ruter samme dag beholder deres pladser). */
function setRouteDayOrder(day, ids) {
  const vs = db.visits.filter((v) => v.plannedDate === day && !D.offPlan(v) && v.status !== 'aflyst' && v.status !== 'forgaeves');
  const cur = dayOrder(day, vs); const set = new Set(ids); let k = 0;
  const out = cur.map((id) => (set.has(id) ? ids[k++] : id)); for (const id of ids) if (!out.includes(id)) out.push(id);
  setDayOrder(day, out);
}
const fixedRouteOrder = (r, vs) => { const o = r.order || []; return [...vs].sort((a, b) => ((o.indexOf(a.addressId) + 1 || 999) - (o.indexOf(b.addressId) + 1 || 999)) || a.id.localeCompare(b.id)); };
const ST = [['udfoert', '✓ Udført'], ['kontant', '💵 Kontant'], ['spring', '⏭ Udsæt']];
const STLABEL = { udfoert: 'Udført', kontant: 'Udført, betalt kontant', spring: 'Udsat' };
const doneLabel = (v) => (v.completion?.cashPaid ? 'Udført og betalt' : v.status === 'aflyst' && /Sprunget over/.test(v.completion?.note || '') ? 'Sprunget over' : STATUS[v.status]?.[0] || v.status);
/** Kladder pr. besøg (deles af færdigmelding og dagsrute) */
const vdraft = () => (db.vdraft ||= {});
/** Dagsrute: Udført på sin egen store linje, Kontant og Udsæt under */
const statusBig = (v) => `<div class="stbig"><button type="button" class="udf" data-st="${v.id}" data-v="udfoert">✓ Udført</button><div class="stsub"><button type="button" data-st="${v.id}" data-v="kontant">💵 Kontant</button><button type="button" data-st="${v.id}" data-v="spring">⏭ Udsæt</button></div></div>`;
/** OBS: ting medarbejderen skal være opmærksom på (aldrig på fakturaen) */
const noteLine = (n) => `📝 ${esc(n.text)} <span class="small" style="opacity:.75">– ${esc(n.byName || '')} ${esc(String(n.at || '').slice(0, 10))}</span>${isAdmin() ? ` <a href="#" data-act="noteDel" data-id="${n.id}" title="Slet note">✕</a>` : ''}`;
const notesFor = (c, a) => (db.customerNotes || []).filter((n) => n.customerId === c?.id && (!n.addressId || !a || n.addressId === a.id));
/** Almindelig beskrivelse (hver gang) + almindelige noter – normal tekst */
const descBox = (a, c) => { const xs = [a?.access && esc(a.access), ...notesFor(c, a).filter((n) => !n.important).map(noteLine)].filter(Boolean);
  return xs.length ? `<div class="desc">${xs.join('<br>')}</div>` : ''; };
/** Kun det særlige – gul boks */
const obsBox = (a, c) => { const xs = [a?.obs && `<b>${esc(a.obs)}</b>`, c?.rememberNext && `<b>Kun denne gang:</b> ${esc(c.rememberNext)}`, D.wishTime(c) && `🕗 Besøg ${esc(D.wishTimeText(D.wishTime(c)))}`, c?.callBefore && '📞 Ring før besøg', ...notesFor(c, a).filter((n) => n.important).map(noteLine)].filter(Boolean);
  return xs.length ? `<div class="obs"><span class="obs-i">⚠</span><div>${xs.join('<br>')}</div></div>` : ''; };
const infoBoxes = (a, c) => descBox(a, c) + obsBox(a, c);
function flagsDialog() {
  const fl = db.visits.filter(isFlagged).sort((a, b) => a.plannedDate.localeCompare(b.plannedDate)); if (!fl.length) return toast('Ingen meldinger');
  openDlg(`<h2>🔔 Meldt udsat (${fl.length})</h2><p class="small mute">Der er ikke ændret noget endnu. Vælg hvad der skal ske.</p>
    ${fl.map((v) => { const c = cust(v.customerId); const ph = D.normalizePhone(c?.phone);
      return `<div style="border-bottom:1px solid var(--line);padding:10px 0"><b>${esc(c?.name)}</b> <span class="small mute">· ${fmt(v.plannedDate)} · ${esc(route(v.routeId)?.name || 'uden rute')}</span>
        <div class="small">Meldt af ${esc(v.flag.byName || '')} ${esc(String(v.flag.at || '').slice(0, 16).replace('T', ' '))}${v.flag.note ? ` – “${esc(v.flag.note)}”` : ''}</div>
        <div class="row" style="margin-top:6px">${ph ? `<a class="btn small" href="tel:${ph}">📞 Ring</a><a class="btn small" href="${smsLink(ph, '')}">📱 SMS</a>` : ''}<button type="button" class="small pri" data-act="flagMove" data-id="${v.id}">⏭ Udsæt / flyt …</button><button type="button" class="small" data-act="flagKeep" data-id="${v.id}">Behold på ruten</button></div></div>`; }).join('')}`, null, 'Luk');
}
/** Ny melding fra en medarbejder → besked på forsiden og (hvis tilladt) en notifikation. */
function notifyFlags() {
  if (!isAdmin()) return; let seen; try { seen = new Set(JSON.parse(localStorage.getItem('vindue-flagseen') || '[]')); } catch { seen = new Set(); }
  const fresh = db.visits.filter(isFlagged).filter((v) => !seen.has(v.id + v.flag.at)); if (!fresh.length) return;
  for (const v of fresh) seen.add(v.id + v.flag.at); try { localStorage.setItem('vindue-flagseen', JSON.stringify([...seen].slice(-300))); } catch {}
  const c = cust(fresh[0].customerId); const title = fresh.length > 1 ? `${fresh.length} kunder meldt udsat` : `${c?.name} meldt udsat`;
  const body = fresh.length > 1 ? fresh.map((v) => cust(v.customerId)?.name).join(', ') : `${fresh[0].flag.byName || 'Medarbejder'}${fresh[0].flag.note ? ': ' + fresh[0].flag.note : ''}`;
  toast('🔔 ' + title);
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    const opt = { body, icon: '../icon-192.png', tag: 'udsat' };
    (navigator.serviceWorker?.controller ? navigator.serviceWorker.ready.then((r) => r.showNotification(title, opt)) : Promise.reject()).catch(() => { try { new Notification(title, opt); } catch {} });
  }
}
function noteDialog(addressId, customerId) {
  const c = cust(customerId);
  openDlg(`<h2>📝 Note til ${esc(c.name)}</h2><p class="small mute">Gemmes på kunden og vises i OBS hver gang. Kommer ikke på fakturaen.</p><textarea name="text" required rows="4" style="width:100%;box-sizing:border-box" placeholder="Fx ny kode til lågen, hunden er væk, vasker bagside fremover …"></textarea><label><input type="checkbox" name="important"> ⚠ Særlig opmærksomhed (vises i gul boks)</label>`, (f) => {
    const t = f.text.trim(); if (!t) return 'Skriv en note';
    (db.customerNotes ||= []).push({ id: S.uid('n'), customerId, addressId: addressId || null, text: t, important: !!f.important, by: ui.user.id, byName: emp(ui.user.employeeId)?.name || ui.user.name, at: new Date().toISOString() });
    S.audit(db, ui.user.id, 'customer.note', customerId); save(); toast('Note gemt'); });
}
function obsDialog(addressId, customerId) {
  const a = addr(addressId), c = cust(customerId);
  openDlg(`<h2>✏ Beskrivelse og OBS – ${esc(c.name)}</h2><p class="small mute">${esc(a?.street || '')} · Vises på dagsruten og rutesedlen. Kommer aldrig på fakturaen.</p>
    <label style="display:block"><span>Beskrivelse (hver gang – fx "Alt på huset og galleriet")</span><textarea name="access" rows="3" style="width:100%;box-sizing:border-box">${esc(a?.access || '')}</textarea></label>
    <label style="display:block"><span>⚠ Særlig opmærksomhed (hver gang – fx "Hunden bider", "Pas på glaslisterne") – vises i gul boks</span><textarea name="obs" rows="2" style="width:100%;box-sizing:border-box">${esc(a?.obs || '')}</textarea></label>
    <label style="display:block"><span>Kun næste gang (slettes ved færdigmelding)</span><input name="rememberNext" value="${esc(c.rememberNext || '')}" style="width:100%;box-sizing:border-box"></label>
    <label><input type="checkbox" name="callBefore" ${c.callBefore ? 'checked' : ''}> 📞 Ring før besøg</label>`, (f) => {
    if (a) { a.access = f.access.trim(); a.obs = f.obs.trim(); } c.rememberNext = f.rememberNext.trim(); c.callBefore = !!f.callBefore;
    S.audit(db, ui.user.id, 'customer.obs', c.id); save(); toast('OBS gemt'); });
}
const statusSeg = (v, res, big) => `<div class="seg st ${big ? 'big' : ''}">${ST.map(([k, t]) => `<button type="button" class="${res === k ? 'on ' + k : ''}" data-st="${v.id}" data-v="${k}">${t}</button>`).join('')}</div>`;
const fastPill = (x) => !x.fast ? '' : x.fast.done === 'ok' ? ' <span class="pill ok">fast</span>' : x.fast.done === 'nej' ? ' <span class="pill">ikke fast</span>' : ' <span class="pill warn">fast – afventer godkendelse</span>';
/** Ekstraopgaver fra et besøg, der ikke blev til noget: skal bekræftes, før de faktureres. Listen er fælles for hele visningen (render nulstiller den). */
let missedAll = null; const missedOn = (v) => S.missedFor(missedAll ||= S.missedExtras(db), v);
const missedTxt = (m) => `${esc(m.x.text)} · ${kr(Number(m.x.price) || 0)}${m.x.min ? ` · ${m.x.min} min` : ''} <span class="small">(ikke lavet ${fmt(m.date)})</span>`;
const missedForget = (m) => (isAdmin() ? ` <button type="button" class="link small" data-act="missedForget" data-id="${m.rid}">Skal ikke laves</button>` : '');
const missedHtml = (v) => missedOn(v).map((m) => `<div class="extra warn-t">⏰ Husk: ${missedTxt(m)} <button type="button" class="small" data-act="missedTake" data-id="${v.id}" data-x="${m.rid}">+ Læg på besøget</button>${missedForget(m)}</div>`).join('');
const missedPrint = (v) => missedOn(v).map((m) => `<br><b>Ekstra, ikke lavet sidst: ${esc(m.x.text)}</b>`).join('');
/** Påmindelser uden et åbent besøg at stå på (fx enkeltopgaver): vises øverst for admin, så de ikke bliver glemt. */
const missedIdle = () => { const open = db.visits.filter((v) => v.status === 'planlagt' || v.status === 'udsat'); return (missedAll ||= S.missedExtras(db)).filter((m) => !open.some((v) => S.missedFor([m], v).length)); };
const missedDialog = () => openDlg(`<h2>Ekstraopgaver uden et nyt besøg</h2><p class="small">Opret et besøg på kunden, så kommer opgaven frem dér. Ellers kan den fjernes.</p>${missedIdle().map((m) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0"><div class="sp"><a href="#" data-cust="${m.customerId}"><b>${esc(cust(m.customerId)?.name)}</b></a><div>${missedTxt(m)}</div></div>${missedForget(m)}</div>`).join('') || '<p class="mute">Ingen</p>'}`, null, 'Luk');
const extrasHtml = (v, d, done) => { const xs = done ? (v.extras || []) : (d.extras || []);
  return `${done ? '' : missedHtml(v)}${xs.map((x, i) => `<div class="extra">➕ ${esc(x.text)} · ${kr(Number(x.price) || 0)}${x.min ? ` · ${x.min} min` : ''}${fastPill(x)}${done ? '' : ` <a href="#" data-act="extraDel" data-id="${v.id}" data-i="${i}" title="Fjern">✕</a>`}</div>`).join('')}${done ? '' : `<button type="button" class="link small" data-act="extraAdd" data-id="${v.id}">+ Ekstra opgave</button>`}`; };
/** Besøg, der ikke blev registreret (fx fordi en anden enhed nåede det først): vis hvilke og hvorfor – og den ekstraopgave, der ikke kom med. Kladden bevares. */
function showFailed(failed, vs) {
  if (!failed.length) return;
  alert(`${failed.length} besøg blev IKKE ændret:\n\n${failed.map((x) => { const v = vs.find((y) => y.id === x.visitId); const ex = S.keepDraft(vdraft()[x.visitId])?.extras || [];
    return `• ${cust(v?.customerId)?.name || 'Ukendt kunde'} ${v ? fmt(v.plannedDate) : ''}: ${x.reason}${ex.length ? `\n   Ekstraopgave, der ikke er registreret: ${ex.map((e) => `${e.text} (${kr(Number(e.price) || 0)})`).join(', ')}` : ''}`; }).join('\n')}`);
}
/** Fortryd vises kun for admin, og kun når besøget ikke er på en faktura. */
const canUndo = (v) => isAdmin() && !D.undoBlock(v, db.invoiceLinks);
/** Hent det nyeste fra de andre enheder (fx en faktura). false = det lykkedes ikke. */
async function freshSync() {
  if (!syncer || gate) return true; for (let i = 0; i < 40 && syncInfo.status === 'syncing'; i++) await new Promise((r) => setTimeout(r, 250));
  if (syncInfo.status === 'syncing') return false; await doSync(true); return syncInfo.status === 'ok';
}
function undoDialog(id) {
  const v = db.visits.find((x) => x.id === id); const why = D.undoBlock(v, db.invoiceLinks); if (why) return alert(why);
  const key = S.regKey(v); const c = cust(v.customerId);
  openDlg(`<h2>↩ Fortryd "${esc(doneLabel(v))}" – ${esc(c.name)}</h2><p>${fmt(v.plannedDate)} · ${esc(v.service)} · ${kr(D.visitTotal(v))}</p>
    <p class="small">Besøget bliver planlagt igen og kan registreres på ny.${(v.extras || []).length ? ' Ekstraopgaverne beholdes på besøget.' : ''}${v.payroll ? ' Lønnen er afregnet, så beløbet trækkes fra ved næste afregning.' : ''}${v.completion.cashPaid ? ' <b>Den registrerede kontantbetaling slettes.</b>' : ''}</p>
    <label><span>Hvorfor? (valgfrit)</span><input name="reason" placeholder="Fx forkert tryk"></label>`, async (f) => {
    const r = await undoNow(id, key, f.reason.trim() || 'Forkert tryk', { offline: true }); if (r.why) return r.why;
    toast(`${c.name}: registreringen er fortrudt`); if (r.unsure) alert(r.unsure);
  }); document.querySelector('#dlgBody button[value=ok]').textContent = 'Fortryd registrering';
}
const UNSURE = 'Det er gjort på denne enhed, men ikke bekræftet af serveren endnu. Det sendes, når der er net. Når en anden enhed at fakturere det inden da, vises det under Fakturering.';
/** Fortryd den registrering, der blev vist (key = S.regKey, da dialogen blev åbnet). → { why } = intet er ændret, { unsure } = gjort her, men ikke bekræftet af serveren, {} = gjort */
async function undoNow(id, key, reason, { offline = false, cancelTask = false } = {}) {
  const at = db.visits.find((x) => x.id === id)?.completion?.at; const local = offline && !!at && S.neverLeft({ at, online: navigator.onLine, syncedAt: syncInfo.at, triedAt: syncInfo.tried }); // før forsøget på synk
  const fresh = !local && await freshSync(); if (!fresh && !local) return { why: 'Kræver net: appen skal først tjekke, om besøget er faktureret på en anden enhed.' };
  if (S.regKey(db.visits.find((x) => x.id === id)) !== key) return { why: 'Besøget eller lønnen er ændret på en anden enhed imens. Luk, og se det igen.' };
  const api = fresh && ecoReal() ? ecoApi() : null; let sent = true;
  // rigtig fakturering: reservér besøget på serveren, så ingen anden enhed kan fakturere det. Uden net: registreringen er aldrig sendt, så ingen anden kender den
  if (api?.lock) await S.undoReserved(db, ui.user, id, { reason, economic: api, cancelTask, send: async () => { await save(); return (sent = await freshSync()); } });
  else { S.undoRegistration(db, ui.user, id, { reason, cancelTask }); save(); doSync(); }
  return sent ? {} : { unsure: UNSURE };
}
/** "Fjern valgte" i fakturakøen: registreringen fortrydes. Enkelte opgaver aflyses i samme trin; faste besøg bliver planlagt igen. */
function queueDropDialog(ids) {
  const vs = ids.map((id) => db.visits.find((v) => v.id === id)).filter((v) => v?.completion); if (!vs.length) return toast('Vælg først det, der skal fjernes');
  const keys = new Map(vs.map((v) => [v.id, S.regKey(v)])); const one = vs.filter((v) => v.oneOff), fixed = vs.filter((v) => !v.oneOff); const name = (v) => cust(v.customerId)?.name || 'Ukendt kunde';
  const li = (xs) => `<ul class="small">${xs.map((v) => `<li><b>${esc(name(v))}</b> · ${fmt(v.completion.at.slice(0, 10))} · ${esc(v.service)} · ${kr(D.visitTotal(v))}${v.payroll ? ' · lønnen er afregnet og trækkes fra næste gang' : ''}${v.completion.cashPaid ? ' · <b>den registrerede kontantbetaling slettes</b>' : ''}</li>`).join('')}</ul>`;
  openDlg(`<h2>Fjern ${vs.length} fra fakturakøen</h2>${one.length ? `<p><b>Aflyses</b> (enkelte opgaver) – faktureres ikke, og står som aflyst på kunden:</p>${li(one)}` : ''}${fixed.length ? `<p><b>Færdigmeldingen fortrydes</b> – besøget bliver planlagt igen og skal registreres på ny eller aflyses:</p>${li(fixed)}` : ''}`, async () => {
    const bad = [], unsure = []; let n = 0;
    for (const v of vs) { try { const r = await undoNow(v.id, keys.get(v.id), 'Fjernet fra fakturakøen', { cancelTask: true }); // frisk synk og lås pr. linje: nettet kan forsvinde undervejs
        if (r.why) bad.push(`${name(v)}: ${r.why}`); else if (r.unsure) unsure.push(name(v)); else n++; } catch (e) { bad.push(`${name(v)}: ${e.message}`); } }
    await save(); doSync(); toast(`${n} fjernet fra køen`);
    const msg = [bad.length && `${bad.length} blev ikke fjernet:\n\n${bad.join('\n')}`, unsure.length && `${unsure.length} er ikke bekræftet endnu: ${unsure.join(', ')}.\n${UNSURE}`].filter(Boolean); if (msg.length) alert(msg.join('\n\n'));
  }); const ok = document.querySelector('#dlgBody button[value=ok]'); ok.textContent = `Fjern ${vs.length}`; ok.className = 'bad';
}
/** Slet en kunde: først det, der står i vejen (ufaktureret arbejde, åbne fakturaer), ellers en samlet bekræftelse. */
function deleteCustomerDialog(id) {
  const c = cust(id); const { block, warn } = S.deleteCheck(db, id); const li = (xs) => `<ul class="small">${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
  if (block.length) return openDlg(`<h2>${esc(c.name)} kan ikke slettes endnu</h2>${li(block)}`, null, 'Luk');
  const planned = db.visits.filter((v) => v.customerId === id && (v.status === 'planlagt' || v.status === 'udsat')).length;
  openDlg(`<h2>Slet ${esc(c.name)}?</h2><p>Navn, adresser, telefon, noter, billeder og SMS'er fjernes på alle enheder. <b>Det kan ikke fortrydes.</b></p>
    ${li([...(planned ? [`${planned} planlagte besøg fjernes.`] : []), ...warn, 'Udført arbejde og fakturanumre bevares uden navn (løn og bogføring).', 'Kunden i e-conomic og backupfiler, du har downloadet, slettes ikke.'])}`, async () => {
    if (!(await freshSync())) return 'Kræver net: appen skal først tjekke, om en anden enhed har registreret arbejde hos kunden.';
    S.deleteCustomer(db, ui.user, id, { conflicts: syncer?.s.conflicts }); if (syncer) KV.set(syncer._key, syncer.s).catch(() => {}); ui.customer = null; ui.kSel?.delete(id); save(); doSync(); toast('Kunden er slettet');
  }); const ok = document.querySelector('#dlgBody button[value=ok]'); ok.textContent = 'Slet kunden'; ok.className = 'bad';
}
/** Udfør beslutninger for besøg: [{ v, d }] → { done, moved, conflicts } */
function applyDecisions(pairs) {
  const ent = []; let moved = 0; const bad = []; const keep = new Map(); // flyttede besøg beholder ekstraopgaver og ændret opgave
  for (const { v, d } of pairs) {
    const split = d.split ?? defaultSplit(v); const extras = (d.extras || []).filter((x) => x.text);
    if (d.result === 'udfoert') ent.push({ visitId: v.id, result: 'udfoert', service: d.service, split, extras });
    else if (d.result === 'kontant') ent.push({ visitId: v.id, result: 'udfoert', service: d.service, split, extras, cashAmount: d.cashAmount ?? visitGross({ ...v, extras }), payMethod: 'kontant' });
    else if ((d.skip || 'skip') === 'skip') ent.push({ visitId: v.id, result: 'aflyst', note: 'Sprunget over' });
    else if (d.skip === 'forgaeves') ent.push({ visitId: v.id, result: 'forgaeves', note: 'Forgæves besøg' });
    else { const m = S.moveBulk(db, ui.user, [v], { date: d.skip === 'reinsert' ? D.nextWorkday(D.addDays(v.plannedDate, 1), db.closedDays) : d.moveDate, mode: d.skip === 'shift' ? 'shift' : 'keep' }); if (m.failed.length) bad.push(...m.failed); else { moved++; keep.set(v.id, S.keepDraft(d)); } }
  }
  const r = S.finishRoute(db, ui.user, ent); r.failed.push(...bad); r.conflicts.push(...bad.map((x) => x.reason)); const failed = new Set(r.failed.map((x) => x.visitId)); showFailed(r.failed, pairs.map((p) => p.v));
  for (const { v } of pairs) { if (failed.has(v.id)) continue; const k = keep.get(v.id); if (k) vdraft()[v.id] = k; else delete vdraft()[v.id]; if (isAdmin()) { const nv = db.visits.find((x) => x.id === v.id); if (nv?.flag) delete nv.flag; } }
  const later = ent.filter((e) => !failed.has(e.visitId) && e.result !== 'udfoert' && db.visits.find((x) => x.id === e.visitId)?.completion?.missed?.length).length;
  return { ...r, moved, later };
}
const laterNote = (r) => (r.later ? '. Ekstraopgaven står som påmindelse til næste besøg' : '');
const doneRes = (v) => (v.status === 'udfoert' || v.status === 'delvis' ? (v.completion?.cashPaid ? 'kontant' : 'udfoert') : 'spring');
function nextInSeries(v) {
  const n = db.visits.filter((x) => x.agreementId === v.agreementId && x.plannedDate > v.plannedDate && x.status === 'planlagt').sort((a, b) => a.plannedDate.localeCompare(b.plannedDate))[0];
  if (n) return n.plannedDate; const ag = db.agreements.find((a) => a.id === v.agreementId); return ag?.intervalWeeks && v.seriesIndex >= 0 ? D.nextWorkday(D.rhythmDate(ag, v.seriesIndex + 1), db.closedDays) : null;
}
function skipOptions(v, d) {
  const nx = nextInSeries(v); const again = D.nextWorkday(D.addDays(v.plannedDate, 1), db.closedDays);
  const o = [['skip', nx ? `Spring over (næste gang ${fmt(nx)})` : 'Spring over'], ['reinsert', `Annuller og indsæt igen på ${fmt(again)}`], ['move', 'Skub til ny dato …'], ['shift', 'Skub til ny dato og flyt fremtidige …'], ['forgaeves', 'Forgæves besøg (kunden ikke hjemme e.l.)']];
  return o.map(([k, t]) => `<option value="${k}" ${k === (d.skip || 'skip') ? 'selected' : ''}>${esc(t)}</option>`).join('');
}
const PAYICON = { bank: '✉', mobilepay: '📱', betalingsservice: 'BS', kontant: '💰' };
/** Ekstra opgave på et besøg (kommer med på fakturaen) */
function extraDialog(id) {
  const v = db.visits.find((x) => x.id === id); const sg = S.extraSuggestions(db, v.customerId);
  const parent = db.agreements.find((a) => a.id === v.agreementId); const iw = parent?.intervalWeeks || route(v.routeId)?.intervalWeeks || 4; const rw = route(v.routeId)?.intervalWeeks || 4;
  const chips = (xs, own) => `<div class="row" style="gap:6px;flex-wrap:wrap;margin:4px 0 10px">${xs.map((x) => `<button type="button" class="small" data-sg="${esc(JSON.stringify(x))}">${esc(x.text)} · ${kr(x.price)}${x.min ? ` · ${x.min} min` : ''}${own && x.at ? ` <span class="mute">${fmt(x.at)}</span>` : ''}</button>`).join('')}</div>`;
  const info = (m) => m === 'engang' ? 'Kommer med på fakturaen, når besøget færdigmeldes.' : `I dag kommer den med på fakturaen som ekstraopgave. ${isAdmin() ? 'Fra næste gang lægges den på kundens aftaler' : 'Ejeren får den til godkendelse som fast ydelse'} (pris og tid følger med).`;
  openDlg(`<h2>Ekstra opgave – ${esc(cust(v.customerId).name)}</h2>
    ${sg.own.length ? `<div class="small mute">Tidligere hos kunden – tryk for at bruge</div>${chips(sg.own, true)}` : ''}
    ${sg.common.length ? `<div class="small mute">Ofte brugt</div>${chips(sg.common, false)}` : ''}
    <label><span>Opgave</span><input name="text" required placeholder="Fx kælderruder, ovenlys, tagrende …"></label>
    <div class="row"><label><span>Pris ekskl. moms</span><input name="price" type="number" min="0" step="1" required style="width:110px"></label><label><span>Tid (min)</span><input name="min" type="number" min="0" max="600" step="1" placeholder="0" style="width:90px"></label></div>
    <label><span>Hvor tit</span><select name="mode"><option value="engang">Kun denne gang</option><option value="hver">Fast – hver gang (hver ${iw}. uge)</option><option value="interval">Fast – eget interval</option></select></label>
    <label id="xWeeks" hidden><span>Interval</span><select name="weeks">${[1, 2, 3, 4, 6, 13].map((k) => k * rw).filter((n, i, a) => n <= 52 && a.indexOf(n) === i).map((n) => `<option value="${n}" ${n === Math.min(52, 13 * rw) ? 'selected' : ''}>Hver ${n}. uge${n === 52 ? ' (1 gang om året)' : n === 26 ? ' (2 gange om året)' : ''}</option>`).join('')}</select></label>
    <p class="small mute" id="xInfo">${info('engang')}</p>`,
  (f) => { const x = { text: f.text.trim(), price: Number(f.price) || 0, min: Math.max(0, Math.round(Number(f.min) || 0)), rid: S.uid('x') }; if (!x.text) return 'Skriv hvad opgaven er';
    if (f.mode !== 'engang') { x.fast = { mode: f.mode, weeks: f.mode === 'interval' ? +f.weeks : iw };
      if (isAdmin()) { const ag = S.addFixedExtra(db, ui.user, v, { ...x, mode: f.mode, weeks: x.fast.weeks }, todayIso()); Object.assign(x.fast, { done: 'ok', agreementId: ag.id });
        const nx = db.visits.filter((y) => y.agreementId === ag.id).map((y) => y.plannedDate).sort()[0]; setTimeout(() => toast(`Fast ydelse lagt på kunden${nx ? ` – næste gang ${fmt(nx)}` : ''}`), 50); } }
    const d = vdraft()[id] || {}; vdraft()[id] = { ...d, extras: [...(d.extras || []), x] }; });
  const body = document.getElementById('dlgBody'); const el = (n) => body.querySelector(`[name="${n}"]`);
  body.querySelectorAll('[data-sg]').forEach((b) => (b.onclick = () => { const x = JSON.parse(b.dataset.sg); el('text').value = x.text; el('price').value = x.price; el('min').value = x.min || ''; el('price').focus(); }));
  el('mode').onchange = () => { document.getElementById('xWeeks').hidden = el('mode').value !== 'interval'; document.getElementById('xInfo').textContent = info(el('mode').value); };
}
/** Faste ydelser, som medarbejdere har foreslået fra ruten (ligger på udførte besøg, til ejeren godkender eller afviser). */
const fixedProposals = () => db.visits.flatMap((v) => (v.extras || []).map((x, i) => ({ v, x, i })).filter(({ x }) => x?.fast && !x.fast.done));
function fixedDialog() {
  const ps = fixedProposals(); if (!ps.length) { const dlg = document.getElementById('dlg'); if (dlg.open) dlg.close(); return; }
  openDlg(`<h2>Faste ydelser til godkendelse (${ps.length})</h2>${ps.map(({ v, x, i }) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0"><div class="sp"><b><a href="#" data-cust="${v.customerId}">${esc(cust(v.customerId)?.name)}</a></b> <span class="small mute">${esc(addr(v.addressId)?.street)}</span>
      <div>${esc(x.text)} · ${kr(Number(x.price) || 0)}${x.min ? ` · ${x.min} min` : ''} · ${x.fast.mode === 'hver' ? `hver gang (hver ${x.fast.weeks}. uge)` : `hver ${x.fast.weeks}. uge`} <span class="small mute">– foreslået ${fmt((v.completion?.at || v.plannedDate).slice(0, 10))}${v.completion?.by ? ' af ' + esc(userName(v.completion.by)) : ''}</span></div></div>
      <button type="button" class="small pri" data-act="fixedOk" data-id="${v.id}" data-i="${i}">Godkend</button><button type="button" class="small" data-act="fixedNo" data-id="${v.id}" data-i="${i}">Kun denne gang</button></div>`).join('')}
    <p class="small mute">Godkendt = ny aftale på adressen fra næste gang (pris, tid og interval som foreslået – kan rettes på kundekortet). Besøget, hvor den blev lavet, faktureres med den som ekstraopgave.</p>`, null, 'Luk');
}
/** Opgaver kunden har aftaler på (samme adresse først) + besøgets egen. */
const custServices = (v) => [...new Set([v.service, ...db.agreements.filter((a) => a.customerId === v.customerId && a.active !== false).sort((a, b) => (b.addressId === v.addressId) - (a.addressId === v.addressId)).map((a) => a.service)].filter(Boolean))];
const services = () => [...new Set(db.agreements.map((a) => a.service).concat(['Vinduesvask', 'Vinduesvask + rammer', 'Tagrender', 'Solceller', 'Ekstra opgave']))];
function defaultSplit(v) { const r = route(v.routeId); const e = emp(r?.employeeId); const pct = Math.round((e?.commissionRate ?? db.settings.commissionRate) * 1000) / 10; return e && pct ? [{ employeeId: e.id, pct }] : []; }
const splitTxt = (sp) => sp.length ? sp.map((x) => `${esc(emp(x.employeeId)?.name.split(' ')[0])} ${x.pct}%`).join(', ') : 'Firma 100%';
function ruter() {
  if (!ui.route || !route(ui.route)) return ruteOversigt();
  const r = route(ui.route);
  if (ui.routeMaster) {
    const nd = nextRouteDay(r, todayIso());
    const mh = `<div class="card noprint"><div class="row"><button data-act="routesAll">← Alle ruter</button><select id="rselM">${db.routes.map((x) => `<option value="${x.id}" ${x.id === r.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select><span class="sp"></span>
      ${nd ? `<button data-route="${r.id}" data-day="${nd}">📋 Næste gang (${fmt(nd)}): færdigmeld / ruteseddel</button>` : ''}</div>
      <div class="row small" style="margin-top:8px"><label>Navn <input data-rf="name" data-r="${r.id}" value="${esc(r.name)}" style="width:160px"></label>
        <label>Medarbejder <select data-rf="employeeId" data-r="${r.id}">${db.employees.filter((x) => !x.inactive).map((e) => `<option value="${e.id}" ${e.id === r.employeeId ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select></label>
        <label>Hver <input type="number" min="1" max="52" data-rf="intervalWeeks" data-r="${r.id}" value="${r.intervalWeeks}" style="width:60px"> uge</label>
        <label>Næste dato <input type="date" data-rf="anchorDate" data-r="${r.id}" value="${D.nextRouteDate(r, todayIso()) || ''}"></label></div></div>`;
    routeOrderView(r, mh, true);
    document.getElementById('rselM').onchange = (e) => { ui.route = e.target.value; ui._ordFor = null; ui.ordSel = new Set(); render(); };
    $view.querySelectorAll('[data-rf]').forEach((el) => (el.onchange = () => { const rr = route(el.dataset.r); const f = el.dataset.rf; rr[f] = f === 'intervalWeeks' ? Math.max(1, +el.value || 1) : el.value; if (f === 'anchorDate') delete rr.anchorUnknown; S.audit(db, ui.user.id, 'route.edit', rr.id, { [f]: rr[f] }); save(); render(); }));
    return;
  }
  if (!routeStops(r.id, ui.day).length && ui._routeDayFor !== r.id + ui.day) { ui.day = nextRouteDay(r) || ui.day; ui._routeDayFor = r.id + ui.day; };
  const day = ui.day; const key = r.id + '|' + day;
  const stops = routeStops(r.id, day); const pts = stops.map((v) => addr(v.addressId));
  const sug = suggestOrder(pts); const cur = routeKm(pts);
  const live = stops.filter((v) => v.status !== 'aflyst'); const total = live.reduce((s, v) => s + D.visitTotal(v), 0); const totalGross = live.reduce((s, v) => s + visitGross(v), 0);
  const dr = vdraft();
  const mode = ui.routeMode || 'fm';
  const head = `<div class="card row noprint"><button data-act="routesAll">← Alle ruter</button><select id="rsel">${db.routes.map((x) => `<option value="${x.id}" ${x.id === r.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
    <button data-act="rnext" data-d="-1">← Forrige gang</button><input type="date" id="rday" value="${day}"><button data-act="rnext" data-d="1">Næste gang →</button><span class="sp"></span>
    <button data-act="rmode" data-m="fm" class="${mode === 'fm' ? 'pri' : ''}">Færdigmelding</button><button data-act="rmode" data-m="sheet" class="${mode === 'sheet' ? 'pri' : ''}">Ruteseddel</button>${isAdmin() ? `<button data-act="rmode" data-m="order" class="${mode === 'order' ? 'pri' : ''}">↕ Rækkefølge</button>` : ''}</div>
  ${D.routeRuns(r, day) ? '' : '<div class="warnbox noprint">Ruten kører ikke normalt denne dag.</div>'}`;
  const nSel = stops.filter((v) => ui.sel.has(v.id)).length;
  const est = live.reduce((s, v) => s + D.visitTotal(v) * ((v.split?.length ? v.split : defaultSplit(v)).reduce((t, x) => t + x.pct, 0) / 100), 0);
  // Google-køretid og vejrute for rutens rækkefølge (hentes automatisk, når der er en nøgle)
  const rIds = live.map((v) => v.id); const rSt = startPoint();
  const rg0 = db.settings.googleKey && rIds.length ? googleFor(gKey('route:' + r.id + day, rIds), rIds, { start: rSt, optimize: false }) : null; const rg = rg0 && !rg0.error ? rg0 : null; const rsum = rg ? DP.sumLegs(rg.legs) : null;
  ui._routeMapArgs = { start: rSt, polylines: rg?.polylines, stops: stops.map((v, i) => { const a = addr(v.addressId); return { lat: a?.lat, lng: a?.lng, n: i + 1, title: cust(v.customerId)?.name, sub: a?.street, done: v.status !== 'planlagt' && v.status !== 'udsat' }; }) };
  const gmLinks = (() => { const ps = live.map((v) => addr(v.addressId)?.street).filter(Boolean); const out = []; for (let i = 0; i < ps.length; i += 9) out.push(mapsRoute(ps.slice(i, i + 10))); return out; })();
  const mapBlock = `<div class="noprint">${ui.hideRouteMap ? '' : '<div id="routeMap" class="map"></div>'}<div class="row small"><button class="link" data-act="toggleRouteMap">${ui.hideRouteMap ? '🗺 Vis kort' : 'Skjul kort'}</button><span class="sp"></span>${gmLinks.map((u, k) => `<a class="btn small" target="_blank" rel="noopener" href="${u}">Navigér i Google Maps${gmLinks.length > 1 ? ` (del ${k + 1})` : ''} ↗</a>`).join('')}</div></div>`;
  const fixedIds = fixedRouteOrder(r, stops).map((v) => v.id); const isDiff = stops.length > 1 && fixedIds.join() !== stops.map((v) => v.id).join();
  const dayDiff = isDiff && isAdmin() ? `<div class="row noprint small" style="margin-top:8px"><span class="pill warn">Dagens rækkefølge afviger fra rutens faste</span><button class="small" data-act="rdFix">Gør til rutens faste rækkefølge</button><button class="small" data-act="rdReset">↺ Brug den faste</button></div>` : '';
  const stats = `<div class="row small" style="margin:6px 0"><span>${stops.length} besøg</span><span>Oms.: <b>${kr(total)}</b> (${kr(totalGross)} inkl. moms)</span><span>Tid: <b>${D.hm(mins(stops))}</b></span><span>${rsum ? `Kørsel <b>${D.hm(Math.round(rsum.sec / 60))}</b> (${Math.round(rsum.m / 1000)} km, Google)` : `Kørsel ca. <b>${Math.round(cur * 1.3)} km</b>${db.settings.googleKey && !rg0?.error ? ' <span class="mute">(henter Google …)</span>' : ''}`}</span><span>Provision ca. <b>${kr(Math.round(est))}</b></span>${mins(live) ? (() => { const dm = rsum ? Math.round(rsum.sec / 60) : Math.round(cur * 1.3 / 50 * 60); return `<span title="Omsætning delt med arbejde + kørsel">Oms./time: <b>${kr(Math.round(total / ((mins(live) + dm) / 60)))}</b></span>`; })() : ''}</div>`;
  if (mode === 'order') return routeOrderView(r, head);
  if (mode === 'fm') {
    $view.innerHTML = head + `<div class="card"><h2>Færdigmelding – ${esc(r.name)} <span class="mute">${fmt(day)} ${day.slice(0, 4)}</span></h2>${stats}${mapBlock}
    ${stops.length ? `<div class="toolbar noprint"><button data-act="selAll">${stops.every((v) => ui.sel.has(v.id)) ? 'Fravælg alle' : 'Vælg alle'}</button><span class="small mute">${nSel} valgt:</span>
      <button data-act="fmSet" data-r="udfoert">✓ Udført</button><button data-act="fmSet" data-r="kontant">💵 Kontant</button><button data-act="fmSet" data-r="spring">⏭ Udsæt</button><button data-act="fmSet" data-r="aaben">Nulstil</button><button data-act="fmSplit">Provision…</button><button data-act="bulkSms">📱 SMS</button></div>
    <table class="fm"><thead><tr><th class="w1 noprint"></th><th class="w1"></th><th class="w1">#</th><th>Kunde</th><th>Status</th><th class="hide-m">Opgave</th><th class="hide-m">Provision</th></tr></thead><tbody id="rdList">
    ${stops.map((v, i) => { const c = cust(v.customerId), a = addr(v.addressId); const done = v.status !== 'planlagt' && v.status !== 'udsat'; const d = dr[v.id] || {};
      const res = done ? doneRes(v) : d.result || 'aaben'; const sp = done ? (v.split ?? []) : (d.split ?? defaultSplit(v));
      const inv = `${c.invoiceType === 'sms' ? '📱' : c.invoiceType === 'ean' ? 'EAN' : '✉'}${c.paymentMethod === 'betalingsservice' ? ' BS' : ''}${c.paymentMethod === 'kontant' ? ' 💰' : ''}`;
      return `<tr data-id="${v.id}" class="${res !== 'aaben' ? 'res-' + res : ''} ${done ? 'locked' : ''}"><td class="noprint"><span class="handle" title="Træk – ændrer kun denne dag">⋮⋮</span></td><td><input type="checkbox" data-sel="${v.id}" ${ui.sel.has(v.id) ? 'checked' : ''}></td><td>${i + 1}</td>
        <td><a href="#" data-cust="${c.id}"><b>${esc(c.name)}</b></a> <span class="small mute" title="${esc(INVTYPE[c.invoiceType || 'email'])}">${inv}</span><div class="small">${esc(a.street)}</div>
          ${a.access ? `<div class="small mute">🔑 ${esc(a.access)}</div>` : ''}${a.obs ? `<div class="small warn-t"><b>⚠ ${esc(a.obs)}</b></div>` : ''}${c.rememberNext ? `<div class="small warn-t">⚠ ${esc(c.rememberNext)}</div>` : ''}${D.wishTime(c) ? `<div class="small">🕗 Besøg <b>${esc(D.wishTimeText(D.wishTime(c)))}</b></div>` : ''}${c.callBefore ? '<div class="small warn-t">📞 Ring før besøg</div>' : ''}
          ${(a.photos || []).length ? `<div class="thumbs">${a.photos.map((ph) => `<img src="${ph.src}" data-act="photo" data-src="${ph.id}" data-a="${a.id}" alt="">`).join('')}</div>` : ''}
          <div class="noprint">${extrasHtml(v, d, done)}</div></td>
        <td>${done ? `<span class="pill ${v.status === 'udfoert' || v.status === 'delvis' ? 'ok' : 'warn'}">${esc(doneLabel(v))}</span>${canUndo(v) ? ` <button type="button" class="link small noprint" data-act="undoReg" data-id="${v.id}">↩ Fortryd</button>` : ''}` : statusSeg(v, res)}
          ${!done && res === 'kontant' ? `<div class="sub"><input type="number" min="0" step="1" class="cash" data-cash="${v.id}" value="${d.cashAmount ?? ''}" placeholder="${kr(Math.round(visitGross({ ...v, extras: d.extras })))}"> <span class="small mute">kontant</span></div>` : ''}
          ${!done && res === 'spring' ? `<div class="sub"><select data-skip="${v.id}">${skipOptions(v, d)}</select>${d.skip === 'move' || d.skip === 'shift' ? `<input type="date" data-mdate="${v.id}" value="${d.moveDate || ''}">` : ''}</div>` : ''}</td>
        <td class="hide-m">${done ? `<span class="small">${esc(v.service)} · ${kr(D.visitTotal(v))}</span>` : `<select data-svc="${v.id}">${[...new Set([d.service || v.service, ...custServices(v)])].map((x) => `<option value="${esc(x)}" ${x === (d.service || v.service) ? 'selected' : ''}>${esc(x)}</option>`).join('')}<option value="__extra">+ Opret ekstra opgave …</option></select><div class="small mute">${kr(v.price)} · ${D.hm(v.durationMin ?? 15)}</div><div class="small">🧾 Faktura: ${esc(S.invoiceTextFor(db, { ...v, service: d.service || v.service }))}</div>`}</td>
        <td class="hide-m small"><a href="#" data-act="fmSplitOne" data-id="${v.id}">${splitTxt(sp)}</a></td></tr>`; }).join('')}</tbody></table>${dayDiff}
    <div class="toolbar" style="margin-top:12px"><div class="cashbox">💰 Kontant i alt <b>${kr(stops.reduce((s, v) => { const d = dr[v.id] || {}; return s + (v.completion?.cashAmount || (d.result === 'kontant' ? (d.cashAmount ?? visitGross({ ...v, extras: d.extras })) : 0)); }, 0))}</b></div><span class="sp"></span>
      <button data-act="fmSave">Gem til senere</button><button class="pri" data-act="fmCommit">✓ Gem og færdigmeld</button></div>
    <p class="small mute">Vælg Udført, Betalt (kontant) eller Udsæt for hver kunde. Kunder uden valg forbliver åbne. Ekstra opgaver kommer med på fakturaen.</p>` : '<p class="mute">Ingen besøg på ruten denne dag.</p>'}</div>`;
  } else {
    $view.innerHTML = head + `<div class="card sheet"><div class="row"><h2 class="sp">${fmt(day)} ${day.slice(0, 4)} uge ${D.isoWeek(day)} – Rute: ${esc(r.name)}</h2><button class="noprint" data-act="print">🖨 Udskriv</button></div><div class="small mute">${esc(emp(r.employeeId)?.name)} · ${routeWhen(r)} · udskrevet ${fmtTs(new Date().toISOString())}</div>${stats}${mapBlock}
    ${stops.length ? `<table class="stack nr"><thead><tr><th>Nr</th><th>Adresse</th><th>Navn</th><th>Tlf.</th><th>Kont.</th><th style="text-align:right">Beløb</th><th>Bemærkninger</th><th>Opgave</th><th>Tid</th><th class="noprint"></th></tr></thead><tbody id="rdList">${stops.map((v, i) => { const c = cust(v.customerId), a = addr(v.addressId); const ag = db.agreements.find((x) => x.id === v.agreementId);
      return `<tr data-id="${v.id}" class="${v.status === 'aflyst' ? 'struck' : ''}"><td>${i + 1}</td><td>${esc(a.street)}</td><td>${esc(c.name)}</td><td>${esc(c.phone)}</td><td>${c.paymentMethod === 'kontant' ? '✓' : ''}</td><td style="text-align:right">${kr(D.visitTotal(v))}</td><td class="small">${esc(a.access)}${a.obs ? ` <b>⚠ ${esc(a.obs)}</b>` : ''}${c.rememberNext ? `<br><b>Husk: ${esc(c.rememberNext)}</b>` : ''}${missedPrint(v)}${D.wishTime(c) ? `<br><b>Besøg ${esc(D.wishTimeText(D.wishTime(c)))}</b>` : ''}${c.callBefore ? '<br><b>Ring før besøg</b>' : ''}</td><td class="small">${esc(v.service)} (${ag?.intervalWeeks ? ag.intervalWeeks + 'u' : 'enkelt'})</td><td>${D.hm(v.durationMin ?? 15)}</td><td class="noprint"><span class="handle" title="Træk – ændrer kun denne dag">⋮⋮</span></td></tr>`; }).join('')}
      <tr><td colspan="5"><b>I alt (ekskl. moms)</b></td><td style="text-align:right"><b>${kr(total)}</b></td><td colspan="2"></td><td><b>${D.hm(mins(stops))}</b></td><td class="noprint"></td></tr></table>
    ${dayDiff}` : '<p class="mute">Ingen besøg på ruten denne dag.</p>'}</div>`;
  }
  document.getElementById('rsel').onchange = (e) => { ui.route = e.target.value; ui.day = nextRouteDay(route(ui.route)) || todayIso(); ui.sel = new Set(); render(); };
  document.getElementById('rday').onchange = (e) => { ui.day = e.target.value; render(); };
  $view.querySelectorAll('[data-sel]').forEach((c) => (c.onchange = () => { c.checked ? ui.sel.add(c.dataset.sel) : ui.sel.delete(c.dataset.sel); render(); }));
  const upd = (id, f) => { dr[id] = { ...(dr[id] || {}), ...f }; };
  $view.querySelectorAll('[data-cash]').forEach((x) => (x.onchange = () => { upd(x.dataset.cash, { cashAmount: x.value === '' ? null : +x.value, ...(x.value ? { result: 'kontant' } : {}) }); render(); }));
  $view.querySelectorAll('[data-skip]').forEach((x) => (x.onchange = () => { upd(x.dataset.skip, { skip: x.value }); render(); }));
  $view.querySelectorAll('[data-mdate]').forEach((x) => (x.onchange = () => { upd(x.dataset.mdate, { moveDate: x.value }); save(); }));
  $view.querySelectorAll('[data-svc]').forEach((x) => { const prev = x.value; x.onchange = () => { if (x.value === '__extra') { x.value = prev; return extraDialog(x.dataset.svc); } upd(x.dataset.svc, { service: x.value }); save(); }; });
  ui._stops = stops; ui._sug = sug.order; ui._draftKey = key;
  makeSortable(document.getElementById('rdList'), (ids) => { setRouteDayOrder(day, ids); render(); });
}
function splitDialog(visits) {
  if (!visits.length) return toast('Vælg mindst én kunde');
  const cur = vdraft()[visits[0].id]?.split ?? defaultSplit(visits[0]);
  const pctOf = (eid) => cur.find((x) => x.employeeId === eid)?.pct ?? 0;
  openDlg(`<h2>Fordeling af provision – ${visits.length} kunde(r)</h2><p class="small mute">Beløb ekskl. moms. Resten tilfalder firmaet.</p>
    <table><tr><th>Medarbejder</th><th>%-sats</th><th style="text-align:right">Beløb</th></tr>${db.employees.map((e) => `<tr><td>${esc(e.name)}</td><td><input type="number" min="0" max="100" step="0.5" name="p_${e.id}" value="${pctOf(e.id)}" style="width:80px"></td><td style="text-align:right">${kr(visits.reduce((s, v) => s + D.visitTotal({ ...v, extras: vdraft()[v.id]?.extras ?? v.extras }), 0) * pctOf(e.id) / 100)}</td></tr>`).join('')}</table>`,
  (f) => { const split = db.employees.map((e) => ({ employeeId: e.id, pct: Number(f['p_' + e.id]) || 0 })).filter((x) => x.pct > 0);
    if (split.reduce((s, x) => s + x.pct, 0) > 100) return 'Fordelingen må højst være 100 %';
    for (const v of visits) vdraft()[v.id] = { ...(vdraft()[v.id] || {}), split }; });
}
function ruteOversigt() {
  const t = todayIso(); const end = D.addDays(t, 364);
  // årsoverblik: generér (uden at gemme) alle besøg 12 mdr. frem
  const load = new Map(); let maxN = 1;
  for (const ag of db.agreements) for (const v of [...S.visitsOf(db, ag, t, end), ...db.visits.filter((x) => x.agreementId === ag.id && x.manual && x.plannedDate >= t)]) { const n = (load.get(v.plannedDate) || 0) + 1; load.set(v.plannedDate, n); maxN = Math.max(maxN, n); }
  const weeks = []; for (let w = D.addDays(t, -D.weekday(t)); w <= end; w = D.addDays(w, 7)) weeks.push(w);
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'maj', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
  const rows = db.routes.map((r) => { const ags = db.agreements.filter((a) => a.routeId === r.id && a.active); const next = nextRouteDay(r, t);
    const ids = next ? routeStops(r.id, next).filter((v) => v.status !== 'aflyst' && v.status !== 'forgaeves').map((v) => v.id) : [];
    const gk = gKey('route:' + r.id + next, ids);
    // rutens andel af dagens samlede kørsel (fordelt efter arbejdstid) – fair timeløn også for små ruter
    if (next) ensureDayGoogle(next); const DL = next ? dayLen(next, db.visits.filter((v) => v.plannedDate === next)) : null;
    const myW = next ? mins(routeStops(r.id, next).filter((v) => v.status !== 'aflyst' && v.status !== 'forgaeves' && !isOther(v))) : 0;
    const shareMin = DL && DL.work ? DL.drive * Math.min(1, myW / DL.work) : 0; const g0 = null;
    const g = shareMin ? { legs: [{ sec: shareMin * 60, m: (DL.km || 0) * 1000 * Math.min(1, myW / DL.work) }], est: !DL.google } : null;
    const nvs = next ? routeStops(r.id, next).filter((v) => v.status !== 'aflyst' && v.status !== 'forgaeves') : []; const nRev = nvs.reduce((t2, v) => t2 + D.visitTotal(v), 0);
    const nRate = wageRate(r.id);
    return { r, nRev, nRate, n: new Set(ags.map((a) => a.customerId)).size, year: ags.reduce((s, a) => s + D.annualRevenue(a), 0), yearVat: yearGross(ags), min: mins(nvs), next, gk, ids, gErr: g0?.error, drive: g ? DP.sumLegs(g.legs) : null }; });
  ui._ovKeys = rows.filter((x) => x.ids.length).map((x) => ({ k: x.gk, ids: x.ids, day: x.next }));
  const tot = rows.reduce((s, x) => s + x.year, 0);
  $view.innerHTML = kTabs() + `<div class="card"><div class="row"><h2 class="sp">Faste ruter (${db.routes.length})</h2><button data-act="optOpen">✨ Optimér alle ruter (forsøg)</button><button data-act="rebuildRoutes">🧩 Byg ruter ud fra kalenderen</button><button data-act="addRoute">+ Opret rute</button></div>
    <div style="overflow-x:auto"><table class="heat"><tr><td></td>${weeks.map((w) => `<td class="hm">${D.toDate(w).getUTCDate() <= 7 ? MONTHS[D.month(w) - 1] : ''}</td>`).join('')}</tr>
    ${['M', 'T', 'O', 'T', 'F'].map((dn, i) => `<tr><td class="hm">${dn}</td>${weeks.map((w) => { const d = D.addDays(w, i); const n = load.get(d) || 0; return `<td title="${fmt(d)}: ${n} besøg" style="background:${n ? `rgba(31,95,139,${0.15 + 0.85 * n / maxN})` : 'var(--chip)'}"></td>`; }).join('')}</tr>`).join('')}</table></div>
    <p class="small mute">Belastning pr. dag de næste 12 måneder (mørkere = flere besøg).</p></div>
  <div class="card">${db.settings.googleKey ? `<div class="row small" style="margin-bottom:6px"><span class="sp mute">Kørsel = rutens andel af dagens samlede tur næste gang den kører (fordelt efter arbejdstid, Google hvis beregnet) – så små ruter får en fair timeløn.</span><button class="small" data-act="routesRegoogle">🔄 Genberegn alle køretider</button></div>` : '<p class="small mute">Sæt en Google-nøgle under Admin for at se rigtige køretider.</p>'}
    <table class="clickable stack"><tr><th>Rutenavn</th><th>Medarbejder</th><th>Rytme</th><th>Størrelse</th><th>Næste</th><th style="text-align:right">Oms./år</th><th style="text-align:right">Inkl. moms</th><th>Arbejde</th><th>Kørsel</th><th>I alt</th><th style="text-align:right" title="Omsætning næste gang / (arbejde + kørsel)">Oms./time</th><th style="text-align:right" title="${WAGE_TIP}">Timeløn</th></tr>
    ${rows.map((x) => `<tr data-routemaster="${x.r.id}"><td><b>${esc(x.r.name)}</b></td><td>${esc(emp(x.r.employeeId)?.name)}</td><td>hver ${x.r.intervalWeeks}. uge</td><td>${x.n} kunder</td><td>${(() => { const op = openPastDay(x.r); return op ? `<span style="color:var(--bad)">${fmt(op)} ${op.slice(0, 4)} – åbne besøg</span><br>` : ''; })()}${x.r.anchorUnknown ? '<span style="color:var(--bad)">ukendt – sæt dato under Admin</span>' : x.next ? fmt(x.next) + ' ' + x.next.slice(0, 4) : '–'}</td><td style="text-align:right">${kr(Math.round(x.year))}</td><td style="text-align:right">${kr(Math.round(x.yearVat))}</td><td>${D.hm(x.min)}</td><td>${x.drive ? `${D.hm(Math.round(x.drive.sec / 60))} <span class="small mute">${Math.round(x.drive.m / 1000)} km</span>` : x.gErr ? '<span class="warn-t small">fejl</span>' : x.ids.length && db.settings.googleKey ? '<span class="mute small">henter …</span>' : '–'}</td><td><b>${x.drive ? D.hm(x.min + Math.round(x.drive.sec / 60)) : D.hm(x.min)}</b></td>${(() => { const h = (x.min + (x.drive ? x.drive.sec / 60 : 0)) / 60; return `<td style="text-align:right">${h && x.nRev ? kr(Math.round(x.nRev / h)) : '–'}</td><td style="text-align:right">${h && x.nRev ? kr(Math.round(x.nRev * x.nRate / h)) : '–'}</td>`; })()}</tr>`).join('')}
    <tr><td colspan="5"><b>Total</b></td><td style="text-align:right"><b>${kr(Math.round(tot))}</b></td><td style="text-align:right"><b>${kr(Math.round(rows.reduce((t, x) => t + x.yearVat, 0)))}</b></td><td colspan="5"></td></tr></table>
    <p class="small mute">Oms./år er beregnet ud fra aftalernes pris, interval og sæson.</p></div>`;
}

/* ---------------- Ruteoptimering (forsøg) ----------------
 * Flytter kunder mellem de faste ruter/dage (højst 4 dage tilbage / 10 frem), så dagene bliver ca. 7–8 timer inkl. kørsel.
 * Intet ændres før "Gennemfør". Kræver kontrolleret backup; en fuld kopi gemmes også på enheden til "Fortryd".
 */
const optState = () => (ui.opt ||= { start: [D.addDays(mondayOf(todayIso()), 7), db.settings.levelStart || ''].sort().pop(), excl: new Set(), ign: new Set(db.routes.filter(S.freeRoute).map((r) => r.id)), maxH: Number(db.settings.maxDayH) || 9, factor: db.settings.driveFactor || 1, backupOk: false,
  free: true, back: O.DEFAULTS.windowBack, fwd: O.DEFAULTS.windowFwd });
/** Korteste dag, der sigtes efter: 6 t i den rutefri beregning (Jims valg), 5 t i den gamle med faste ruter – eller det, der er skrevet. */
const optMinH = (o) => o.minH ?? (o.free ? O.FREE.minDay / 60 : 5);
const optOpts = () => { const o = optState(); return { stopMin: Number(db.settings.stopMin) || 0, start: o.start, startPoint: startPoint(), excludeRouteIds: [...o.excl], ignoreRouteIds: [...o.ign], minDay: optMinH(o) * 60, maxDay: o.maxH * 60, factor: o.factor,
  windowBack: o.back, windowFwd: o.fwd, shiftFrom: D.holidayShiftFrom(), ...(o.free ? { mode: 'free' } : {}) }; }; // shiftFrom: workeren regner med samme transportbånd (#109)
/** Kapacitet pr. 4 uger (cache pr. indstillinger) – viser om maks.-dagen overhovedet kan holdes. */
function optCapacity(o) { const k = JSON.stringify(optOpts()); if (o._capK !== k) { try { o._cap = O.capacity(O.buildProblem(db, o.free ? { ...O.FREE, ...optOpts() } : optOpts())); } catch { o._cap = null; } o._capK = k; } return o._cap; }
function optProblem() { return O.buildProblem(db, optOpts()); }
/** Kør (fase 2 igen hvis ruteflytninger er fravalgt). */
/** Beregning i baggrunden (Web Worker) – appen fryser ikke, og beregningen kan få lang tid. */
const wishCopy = () => db.customers.filter((c) => c.wish && !c.deleted).map((c) => ({ id: c.id, wish: c.wish })); // kun ønskerne – ingen persondata til beregningen
function optWorkerRun(opts, extra) {
  // kopi NU (ikke når workeren er klar), så workeren regner på præcis de data, der var, da der blev trykket
  const data = structuredClone({ db: { addresses: db.addresses, agreements: db.agreements, routes: db.routes, visits: db.visits, closedDays: db.closedDays, customers: wishCopy() }, opts, extra });
  // Rutefri: søgningen er tilfældig og kan lande forskelligt, så der regnes flere forslag samtidig (ét pr. processorkerne, højst 4), og det billigste bruges
  const n = opts.mode === 'free' ? Math.max(1, Math.min(isPhone() ? 2 : 4, (navigator.hardwareConcurrency || 2) - 1)) : 1;
  const ws = []; const stop = () => { for (const w of ws) w.terminate(); ui._optStop = null; };
  try { for (let i = 0; i < n; i++) ws.push(new Worker(new URL('./optworker.js?v=' + (new URL(import.meta.url).searchParams.get('v') || ''), import.meta.url), { type: 'module' })); }
  catch { if (!ws.length) return Promise.resolve(O.optimizeAll(data.db, opts, extra)); }
  ui._optStop = stop;
  return new Promise((res, rej) => { const got = []; let left = ws.length, err = null; ui._optReject = rej;
    const end = (w, r, e) => { w.terminate(); if (r) got.push(r); else err ||= e; if (--left) return; ui._optStop = null; got.length ? res(got.reduce((a, b) => (O.score(b) < O.score(a) ? b : a))) : rej(err); };
    ws.forEach((w, i) => { w.onmessage = (e) => { if (e.data.ready) return w.postMessage({ ...data, opts: { ...opts, seed: i + 1 } }); e.data.ok ? end(w, e.data.res) : end(w, null, new Error(e.data.error)); };
      w.onerror = (e) => end(w, null, new Error(e.message || 'Beregningen fejlede')); }); });
}
async function optCompute(o, keepRoutes) {
  const shifts = keepRoutes ? Object.fromEntries(o.routeMoves.filter((m) => !o.routeOff.has(m.key)).map((m) => [m.key, m.shift])) : undefined;
  const budget = (o.minutes || 1) * 60000 * (keepRoutes ? 0.25 : 1);
  o.t0 = Date.now(); o.tEnd = o.t0 + budget; const opts = { ...optOpts(), saMs: Math.round(budget * 0.75) };
  let all = await optWorkerRun(opts, shifts ? { routeShifts: shifts } : {}); all.wOpts = opts; o.gInfo = null;
  // Rutefri: kontrollér dagene med Google, og regn kort videre med de rigtige køretider, til ingen dag er over maks. (O.refine)
  if (o.free && o.gAuto !== false && db.settings.googleKey) { const t = Math.min(120000, Math.max(10000, budget * 0.1)); let days = 0;
    all = await O.refine(all, { measure: async (stops) => { if (o.stop) throw new Error('stop'); return optGoogleDay(stops, () => days++); },
      solve: async (x) => { if (o.stop) throw new Error('stop'); const w = { ...optOpts(), ...x, saMs: t }; o.tEnd = Date.now() + t; const a = await optWorkerRun(w, {}); a.wOpts = w; return a; },
      onStep: (x) => { o.gStep = x.solving ? `Regner videre med Googles køretider (runde ${x.round}) …` : `Kontrollerer med Google: dag ${x.i + 1} af ${x.n}${x.round ? ` (runde ${x.round})` : ''} …`; } });
    o.gStep = null; if (days) S.audit(db, ui.user.id, 'google.routes', 'optimize', { days });
    o.gInfo = { error: all.error && all.error.message !== 'stop' ? all.error.message : null, stopped: !!o.stop }; }
  // fingeraftryk af præcis det problem, motoren løste (taget i workeren før søgningen) – forslaget gælder kun for de data
  o.P = all.P; o.fp = all.fp; o.wOpts = all.wOpts; o.wShifts = all.routeShifts; o.res = { moves: all.moves, before: keepRoutes ? o.res.before : all.before, after: all.after };
  if (!keepRoutes) { o.routeMoves = all.routeMoves; o.routeOff = new Set(); }
  o._wP = null; o.off = new Set(); o.evalFor = null;
}
const optPoint = (x) => (x.visitId ? addr(db.visits.find((v) => v.id === x.visitId)?.addressId) : addr(x.addressId)) || {};
const gStopKey = (p) => O.ptKey(p) || p.street;
const gPts = (stops) => O.distinctStops(stops, optPoint);
/** En dags måling hører til dens stop (og startadressen), ikke til datoen: ændres valget, gælder den kun for de dage, der stadig har præcis de samme stop. */
const gDayId = (pts) => pts && [gStopKey(startPoint()), ...pts.map(gStopKey).sort()].join(';');
/** Google for en dags stop i bedste rækkefølge fra startadressen og hjem: { min, legs: [[bennøgle, min]], id }. Samme stop spørges der kun om én gang, så længe appen er åben. */
async function optGoogleDay(stops, onCall) {
  const pts = gPts(stops); if (!pts) return { min: null, legs: [], id: null }; // et besøg uden adresse: dagen kan ikke måles
  const st = startPoint(); const id = gDayId(pts); const mem = (ui._gDays ||= new Map()); if (mem.has(id)) return mem.get(id);
  const fake = pts.map((p, i) => ({ id: i, p })); const ord = DP.localOptimal(fake, (v) => v.p, st); onCall?.();
  const r = await DP.googleDay(db.settings.googleKey, { start: st, stops: ord.map((i) => pts[i]), optimize: true });
  if (!DP.completeDay(r, pts.length)) return { min: null, legs: [], id: null }; // ufuldstændigt svar: gemmes ikke, så der kan spørges igen
  const seq = [st, ...r.order.map((i) => pts[ord[i]]), st]; const legs = [];
  for (let i = 1; i < seq.length; i++) { const a = O.ptKey(seq[i - 1]), b = O.ptKey(seq[i]), sec = r.legs[i - 1]?.sec; if (a && b && a !== b && sec != null) legs.push([O.legKey(a, b), sec / 60]); }
  const out = { min: DP.sumLegs(r.legs).sec / 60, legs, id }; mem.set(id, out); return out;
}
function optimView() {
  const o = optState(); const st = startPoint(); const hasG = !!db.settings.googleKey;
  const h = (m) => D.hm(Math.round(m));
  const res = o.res; const sel = res ? res.moves.filter((m) => !o.off?.has(m.key)) : [];
  const ev = res ? (o.evalFor === sel.length + '|' + [...(o.off || [])].join() ? o.ev : (o.ev = O.evaluate(o.P, sel), o.gIds = new Map([...O.stopsByDate(o.P, sel)].map(([d, x]) => [d, gDayId(gPts(x))])), o.evalFor = sel.length + '|' + [...(o.off || [])].join(), o.ev)) : null;
  const gOf = (d) => (res && hasG ? ui._gDays?.get(o.gIds.get(d))?.min ?? null : null); const gr = res && hasG ? O.googleReceipt(o.P, ev, gOf) : null; o.gr = gr; const noAddr = gr ? [...o.gIds].filter(([d, id]) => !id && d <= o.P.end).length : 0;
  const tot = (x) => (x ? x.work + x.drive : 0);
  const cls = (m) => (m > o.maxH * 60 ? 'color:var(--bad);font-weight:700' : m && m < optMinH(o) * 60 ? 'color:#b7791f' : '');
  const town = (a) => (a?.street?.match(/\d{4}\s+([^,]+)$/) || [])[1] || '';
  const runs = (d) => { if (!o.free || !res) return db.routes.filter((r) => D.routeRuns(r, d)).map((r) => r.name).join(', ');
    const cnt = {}; for (const x of O.dayStops(o.P, sel, d)) { const t = town(x.addressId ? addr(x.addressId) : addr(db.visits.find((v) => v.id === x.visitId)?.addressId)); if (t) cnt[t] = (cnt[t] || 0) + 1; }
    return Object.entries(cnt).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t, n]) => `${t} ${n}`).join(', '); };
  const kpi = (x) => x ? `Kørsel ${h(x.drive)} · Overtid ${h(x.over)} · ${Object.keys(x.perDate).length} arbejdsdage` : '';
  const dates = res ? [...new Set([...Object.keys(res.before.perDate), ...Object.keys(ev.perDate)])].sort().filter((d) => d <= D.addDays(o.P.start, 111) || tot(ev.perDate[d]) > o.maxH * 60 || (ev.perDate[d]?.work || 0) + (gOf(d) || 0) > o.maxH * 60) : []; // tabellen viser de første 16 uger og derefter kun dage over maks.
  const nOver = (x) => Object.values(x.perDate).filter((d) => tot(d) > o.maxH * 60).length;
  $view.innerHTML = kTabs() + `<div class="card"><div class="row"><h2 class="sp">✨ Optimér alle ruter (forsøg)</h2><button data-act="kview" data-v="ruter">← Faste ruter</button></div>
    <p class="small mute">${o.free ? `Kunderne lægges <b>permanent</b> på nye dage – ruterne er ligegyldige her (de bygges forfra i trin 4), men hver kunde flyttes højst ${o.back} dage tilbage og ${o.fwd} dage frem fra næste besøg.` : `Kunder flyttes <b>permanent</b> mellem de faste ruter og deres dage – højst ${o.back} dage tilbage og ${o.fwd} dage frem fra næste besøg. Kundens interval skal passe med rutens (8 uger passer på en 4-ugers rute).`} Der beregnes ${O.DEFAULTS.horizonDays / 7} uger frem på <b>normale uger</b> (helligdage og ferie rykker planen bagefter, når besøgene dannes – de får ikke kunderne flyttet permanent), én person, man–fre, kørsel fra og til startadressen. <b>Intet ændres før du trykker "Gennemfør".</b></p>
    ${(() => { const ops = ui._optOps || []; const last = ops[ops.length - 1];
      if (ops.length) return `<div class="warnbox">↩ ${last.kind === 'rutebygning' ? 'Seneste rutebygning' : 'Seneste optimering'} ${fmtTs(last.at)} kan fortrydes. <button data-act="optUndo">Fortryd seneste</button> ${ops.length > 1 ? `⏮ <button data-act="optOrig">Fortryd alle ${ops.length} (tilbage til før ${fmtTs(ops[0].at)})</button> ` : ''}<button class="small" data-act="optUndoForget">Glem</button><br><span class="small">Kun det, optimeringen/rutebygningen selv ændrede, føres tilbage. Det du (eller andre) har ændret bagefter, bevares.</span></div>`;
      if (ui._optLegacy) return `<div class="warnbox small">Et ældre fortryd-punkt (${fmtTs(ui._optLegacy.at)}) er fra en tidligere version og kan ikke fortrydes sikkert uden at miste nyere ændringer. Brug backup-filen, hvis det bliver nødvendigt. <button class="small" data-act="optUndoForget">Glem</button></div>`;
      return ''; })()}
    ${!st?.lat ? '<div class="warnbox">⚠️ Sæt startadressen (med koordinater) under Admin først – ellers kan kørslen ikke beregnes.</div>' : ''}
    <h3>1. Backup</h3>
    <div class="row"><button data-act="backup">⬇ Download backup</button><label class="btn">Kontrollér backup-filen…<input type="file" id="optBk" accept=".json" hidden></label>${o.backupOk ? '<span class="pill ok">✓ Backup kontrolleret – den svarer præcis til data nu</span>' : '<span class="pill warn">Ikke kontrolleret</span>'}</div>
    <h3>2. Indstillinger</h3>
    <div class="row"><label>Første dag der må ændres <input type="date" id="optStart" value="${o.start}"></label><label>Dag helst mindst <input type="number" id="optMin" value="${optMinH(o)}" step="0.5" min="0" style="width:70px"> t</label><label>Dag højst <input type="number" id="optMax" value="${o.maxH}" step="0.25" style="width:70px"> t (inkl. kørsel)</label></div>
    <div class="row"><label><input type="checkbox" id="optFree" ${o.free ? 'checked' : ''}> <b>Rutefri</b> – bland ruterne frit (anbefalet; nye ruter bygges bagefter i trin 4)</label>
      <label>Kunden må flyttes højst <input type="number" id="optBack" value="${o.back}" min="0" max="14" style="width:56px"> dage før og <input type="number" id="optFwd" value="${o.fwd}" min="0" max="21" style="width:56px"> dage efter sit næste besøg</label></div>
    <div class="small" style="background:var(--soft);border-radius:10px;padding:8px 10px;margin:6px 0"><b>Regler i beregningen:</b> hver kunde flyttes højst ${o.back} dage før / ${o.fwd} dage efter sin oprindelige dato – også samlet, hvis du optimerer flere gange – og rytmen bevares (4-ugers forbliver 4-ugers, 8-ugers bliver i deres omgang) · dagen må højst være <b>${o.maxH} t inkl. kørsel</b>${o.free ? ` (hård grænse)` : ''} · ${o.free ? `<b>fulde dage</b>: hellere én dag på 9 t og en fri dag end to dage på 4½ t, og dage under ${optMinH(o)} t samles, når reglerne tillader det · <b>fridage helst om fredagen</b>, og fredage helst højst ${O.FREE.friMax / 60} t (gælder frem til næste helligdag eller lukkedag, som rykker ugedagene; beregn igen bagefter) · kunden holdes <b>tæt på sit næste planlagte besøg</b>, hellere lidt før end efter · <b>mindst mulig kørsel</b> og ingen enlige kunder langt væk · der kan være tomme dage, også i de første uger · regnes på 48 uger, så 8-, 12- og 16-ugers kunder går op` : 'derefter så lidt kørsel som muligt · hellere flere lidt kortere dage end lange dage med tomme dage imellem, og hellere tidligt end sent'}${o.ign.size ? ` · ${[...o.ign].map((id) => esc(route(id)?.name)).filter(Boolean).join(', ')} tæller ikke med` : ''}. Helligdage og ferie skubber planen bagefter (udjævning til ${o.maxH} t).</div>
    ${(() => { const cap = optCapacity(o); if (!cap) return ''; const drv = (b) => res ? Object.entries(ev.perDate).filter(([d]) => d >= b.from && d <= b.to).reduce((s2, [, x]) => s2 + x.drive, 0) : null;
      return `<table class="small"><tr><th>Periode</th><th style="text-align:right">Arbejde</th><th style="text-align:right">Heraf 8+ ugers</th><th style="text-align:right">Plads (${o.maxH} t × dage)</th><th style="text-align:right">Tilbage til kørsel</th>${res ? '<th style="text-align:right">Kørsel i forslaget</th>' : ''}</tr>
        ${cap.map((b) => { const left = b.cap - b.work; const pd = b.days ? left / b.days : 0; const dv = drv(b); const bad = pd < 60 || (dv != null && dv > left);
          return `<tr><td>${fmt(b.from)}–${fmt(b.to)}</td><td style="text-align:right">${h(b.work)}</td><td style="text-align:right">${h(b.w8)}</td><td style="text-align:right">${h(b.cap)} (${b.days} d)</td><td style="text-align:right;${bad ? 'color:var(--bad);font-weight:700' : ''}">${h(left)} · ${D.hm(Math.round(Math.max(0, pd)))}/dag</td>${res ? `<td style="text-align:right">${dv != null ? h(dv) : ''}</td>` : ''}</tr>`; }).join('')}</table>
        <p class="small mute">Rødt = der er ikke plads nok til kørslen inden for ${o.maxH} t/dag i de uger. Så kan dage over ${o.maxH} t ikke undgås ved kun at flytte kunderne inden for vinduet – udjævningen skubber overskuddet til de næste dage i stedet (hele planen rykker, højst 5 hverdage). I de uger gør forslaget ikke kørslen længere for at presse dagene.</p>`; })()}
    <div class="row small">Udføres af en anden (flyttes ikke og tæller ikke med): ${db.routes.map((r) => `<label><input type="checkbox" data-optign="${r.id}" ${o.ign.has(r.id) ? 'checked' : ''}> ${esc(r.name)}</label>`).join(' ')}</div>
    <div class="row small">Flyttes ikke (tiden tæller med): ${db.routes.filter((r) => !o.ign.has(r.id)).map((r) => `<label><input type="checkbox" data-optexcl="${r.id}" ${o.excl.has(r.id) ? 'checked' : ''}> ${esc(r.name)}</label>`).join(' ')}</div>
    <div class="row"><span class="small">Kørsels-skøn: luftlinje × 1,3 ved 50 km/t × <b>${o.factor.toFixed(2)}</b>${o.calib ? ` <span class="mute">(målt mod Google på ${o.calib.n} dage: ${o.calib.txt})</span>` : ''}</span>${hasG ? `<button data-act="optCalib" ${o.busy ? 'disabled' : ''}>📏 Kalibrér mod Google</button>` : '<span class="small mute">(sæt Google-nøgle for at kalibrere)</span>'}</div>
    <h3>3. Forslag</h3>
    <div class="row"><label>Beregningstid <select id="optMin2">${[[0.25, '15 sek.'], [1, '1 min'], [5, '5 min'], [20, '20 min'], [60, '1 time'], [180, '3 timer']].map(([m, t]) => `<option value="${m}" ${(o.minutes || 1) === m ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
      <button class="pri" data-act="optRun" ${o.busy || !st?.lat ? 'disabled' : ''}>${o.busy === 'run' ? 'Beregner …' : res ? '🔄 Beregn igen' : '✨ Beregn forslag'}</button>${o.busy === 'run' ? `<span class="small" id="optTick"></span><button class="small" data-act="optStop">Stop</button>` : ''}${o.busy && o.busy !== 'run' ? `<span class="small mute">${esc(o.busy)}</span>` : ''}</div>
    ${(() => { const n = db.customers.filter((c) => !c.deleted && D.wishTime(c)).length; return n ? `<div class="warnbox small">⚠️ ${n} ${n === 1 ? 'kunde har' : 'kunder har'} et tidsrum på dagen. Beregningen kender dem ikke, så ventetid er ikke talt med i dagene nedenfor. Det kontrolleres, når du trykker Gennemfør; flytninger, der giver for lange dage, skal så fravælges.</div>` : ''; })()}
    ${(() => { const gs = S.guttersOutside(db, [...o.ign]); if (!gs.length) return ''; const one = gs.length === 1;
      return `<div class="warnbox small">⚠️ <b>${gs.length} ${one ? 'aftale' : 'aftaler'} med tagrender</b> (${h(gs.reduce((n, a) => n + (a.durationMin ?? 15), 0))} i alt) ligger på en rute, der ikke udføres af en anden. ${one ? 'Den' : 'De'} tæller derfor med i dine dage. Skal en anden køre ${one ? 'den' : 'dem'}, så ret aftalens rute, før du beregner:
        <div style="max-height:220px;overflow:auto;margin-top:4px">${gs.map((a) => `<div>${esc(cust(a.customerId)?.name)} · ${esc(a.service)} · ${D.hm(a.durationMin ?? 15)} t · rute: <b>${esc(route(a.routeId)?.name || 'ingen')}</b> <button class="link small" data-act="editAgreement" data-id="${a.id}">✏ Ret aftale</button></div>`).join('')}</div></div>`; })()}
    ${o.free && hasG ? `<div class="row small"><label><input type="checkbox" id="optGAuto" ${o.gAuto !== false ? 'checked' : ''} ${o.busy ? 'disabled' : ''}> <b>Kontrollér alle dage med Google, og ret dage over ${o.maxH} t</b> – lægges oven i beregningstiden</label></div>` : ''}
    ${gr && (o.gInfo || gr.missing < gr.days) ? `<div class="${gr.over || gr.missing ? 'warnbox' : 'card'} small">${[gr.over ? `⚠️ ${gr.over} ${gr.over === 1 ? 'dag' : 'dage'} over ${o.maxH} t med Googles køretider (røde i tabellen)` : '', gr.missing ? `⚠️ Ikke fuldt kontrolleret med Google: ${gr.missing} af ${gr.days} dage mangler${noAddr ? ` (${noAddr} med besøg uden adresse kan ikke måles)` : ''}` : '', !gr.over && !gr.missing ? `✓ Kontrolleret med Google: ingen dage over ${o.maxH} t` : '', gr.missing ? '' : `kørsel i alt ${h(gr.drive)}`, o.gInfo?.stopped ? 'stoppet før tid' : '', o.gInfo?.error ? `Google svarede med en fejl: ${esc(o.gInfo.error)}` : ''].filter(Boolean).join(' · ')}</div>` : ''}
    ${res ? `<div class="grid" style="margin-top:8px"><div class="card"><div class="mute">Nu (${Math.round((D.diffDays(o.P.start, o.P.end) + 1) / 7)} uger)</div><div>${kpi(res.before)}</div><div class="small mute">${nOver(res.before)} dage over ${o.maxH} t</div></div>
      ${(() => { const cm = S.hardCapMin(o.maxH); const ow = S.overWorkDays(db, o.start, D.plannedFor(o.P.end, db.closedDays), cm, { stopMin: Number(db.settings.stopMin) || 0, isOther, only: (v) => !o.ign.has(v.routeId) }); if (!ow.length) return ''; // bevidste manuelle valg må gå over grænsen – advarsel, ingen blokering
        return `<div class="warnbox small" style="grid-column:1/-1">⚠️ ${ow.length} dag(e) har allerede mere end ${D.hm(cm)} arbejde <b>før kørsel</b> – typisk bevidste manuelle besøg. Det er tilladt og bevares; optimeringen gør dem ikke værre: ${ow.slice(0, 6).map((x) => `${fmt(x.date)} ${h(x.work)} (+${h(x.over)})`).join(', ')}${ow.length > 6 ? ' …' : ''}</div>`; })()}
      <div class="card"><div class="mute">Efter forslaget (${o.routeMoves?.length ? `${o.routeMoves.filter((m) => !o.routeOff.has(m.key)).length} ruter + ` : ''}${sel.length} af ${res.moves.length} kunder flyttet)</div><div><b>${kpi(ev)}</b></div><div class="small mute">${nOver(ev)} dage over ${o.maxH} t</div></div></div>` : ''}
  </div>
  ${res ? `<div class="card"><div class="row"><h3 class="sp">Dage <span class="small mute">(første 16 uger${dates.some((d) => d > D.addDays(o.P.start, 111)) ? ' og senere dage over ' + o.maxH + ' t' : ''})</span></h3>${hasG ? `<button data-act="optGcheck" ${o.busy ? 'disabled' : ''}>🗺 Kontrollér det valgte med Google</button>` : ''}</div>
    <div style="overflow-x:auto"><table><tr><th>Dato</th><th>${o.free ? 'Områder (efter)' : 'Ruter'}</th><th style="text-align:right">Nu</th><th style="text-align:right">Efter</th><th style="text-align:right">Heraf kørsel</th>${hasG ? '<th style="text-align:right">Efter (Google)</th>' : ''}<th style="text-align:right">Stop</th></tr>
    ${dates.map((d) => { const b = res.before.perDate[d], a = ev.perDate[d]; const g = gOf(d);
      const pd = D.plannedFor(d, db.closedDays); return `<tr><td>${fmt(pd)} ${pd.slice(0, 4)}</td><td class="small">${esc(runs(d))}</td><td style="text-align:right;${cls(tot(b))}">${h(tot(b))}</td><td style="text-align:right;${cls(tot(a))}">${h(tot(a))}</td><td style="text-align:right" class="small">${a ? h(a.drive) : '–'}</td>${hasG ? `<td style="text-align:right;${g != null ? cls((a?.work || 0) + g) : ''}">${g != null ? h((a?.work || 0) + g) : ''}</td>` : ''}<td style="text-align:right">${b?.n || 0} → ${a?.n || 0}</td></tr>`; }).join('')}
    </table></div><p class="small mute">Rød = over ${o.maxH} t, gul = under ${optMinH(o)} t. Tiden er arbejde + kørsel.</p></div>
  ${o.routeMoves?.length ? `<div class="card"><h3>Hele ruter flyttes (${o.routeMoves.filter((m) => !o.routeOff.has(m.key)).length}/${o.routeMoves.length})</h3><p class="small mute">Alle rutens kunder flyttes samme antal dage – også de næste gange. Fjern fluebenet, så beregnes kundeflytningerne igen uden den.</p>
    <table><tr><th></th><th>Rute</th><th>Fra</th><th>Til</th><th style="text-align:right">Dage</th><th style="text-align:right">Kunder</th></tr>
    ${o.routeMoves.map((m) => `<tr><td><input type="checkbox" data-optroute="${esc(m.key)}" ${o.routeOff.has(m.key) ? '' : 'checked'} ${o.busy ? 'disabled' : ''}></td><td><b>${esc(route(m.routeId)?.name)}</b></td><td>${fmt(D.plannedFor(m.fromDate, db.closedDays))}</td><td><b>${fmt(D.plannedFor(m.toDate, db.closedDays))}</b></td><td style="text-align:right">${m.shift > 0 ? '+' : ''}${m.shift}</td><td style="text-align:right">${m.n}</td></tr>`).join('')}</table></div>` : ''}
  <div class="card"><div class="row"><h3 class="sp">Enkeltkunder flyttes (${sel.length}/${res.moves.length})</h3><button class="small" data-act="optAll">Alle</button><button class="small" data-act="optNone">Ingen</button></div>
    <div style="overflow-x:auto"><table><tr><th></th><th>Kunde</th><th>Adresse</th><th>Fra</th><th>Til</th><th style="text-align:right">Dage</th></tr>
    ${res.moves.map((m) => `<tr><td><input type="checkbox" data-optmove="${esc(m.key)}" ${o.off?.has(m.key) ? '' : 'checked'}></td><td>${esc(cust(m.customerId)?.name)}</td><td class="small">${esc(addr(m.addressId)?.street)}</td><td>${o.free ? '' : esc(route(m.fromRoute)?.name) + ' '}${fmt(D.plannedFor(m.fromDate, db.closedDays))}</td><td><b>${o.free ? '' : esc(route(m.toRoute)?.name) + ' '}${fmt(D.plannedFor(m.toDate, db.closedDays))}</b>${m.phase ? (() => { const iv = db.agreements.find((a) => a.id === m.agreementIds[0])?.intervalWeeks || 8; return ` <span class="pill warn" title="Kunden lægges på en anden af rutens omgange – derefter normal rytme">⇄ skifter uge: én gang ${Math.round((iv * 7 + m.shift) / 7)} uger efter forrige besøg</span>`; })() : ''}</td><td style="text-align:right">${m.shift > 0 ? '+' : ''}${m.shift}</td></tr>`).join('')}
    </table></div>
    <div class="row" style="margin-top:10px"><span class="sp small mute">${o.backupOk ? 'Gennemfør flytter de markerede kunder permanent. Kan fortrydes her bagefter, og backup-filen kan altid gendannes.' : 'Kontrollér backup-filen (trin 1) før du kan gennemføre.'}</span><button class="pri" data-act="optApply" ${!o.backupOk || !(sel.length || o.routeMoves?.some((m) => !o.routeOff.has(m.key))) || o.busy ? 'disabled' : ''}>✅ Gennemfør</button></div></div>` : ''}
  ${res ? '' : collectCard(o)}
  ${optWhyCard(o, sel)}
  <div class="card"><h3>4. Byg nye faste ruter ud fra kalenderen</h3><p class="small mute">Efter "Gennemfør" kan kunderne ligge på mange forskellige dage for samme rute. Her laves én fast rute pr. dag i rytmen, med områdenavn og bedste rækkefølge. Datoerne ændres ikke.</p><button data-act="rebuildRoutes">🧩 Byg ruter ud fra kalenderen …</button></div>`;
  const bk = document.getElementById('optBk'); if (bk) bk.onchange = async (e) => { const f = e.target.files[0]; if (!f) return;
    try { const d = JSON.parse(await f.text()); o.backupOk = JSON.stringify(d.customers) === JSON.stringify(db.customers) && JSON.stringify(d.agreements) === JSON.stringify(db.agreements) && JSON.stringify(d.routes) === JSON.stringify(db.routes) && JSON.stringify(d.visits) === JSON.stringify(db.visits) && JSON.stringify(d.addresses) === JSON.stringify(db.addresses);
      toast(o.backupOk ? 'Backup kontrolleret ✓' : 'Filen svarer ikke til data nu – download en ny backup'); } catch { o.backupOk = false; toast('Kunne ikke læse filen'); } render(); };
  const wq = document.getElementById('optWhyQ'); if (wq) wq.oninput = () => { o.whyQ = wq.value; render(); const n = document.getElementById('optWhyQ'); n.focus(); n.setSelectionRange(n.value.length, n.value.length); };
  const ch = (id, fn) => { const el = document.getElementById(id); if (el) el.onchange = () => { fn(el.value); o.res = null; o._wP = null; render(); }; };
  ch('optStart', (v) => { if (v) o.start = v; });
  ch('optBack', (v) => (o.back = Math.max(0, Math.min(14, Math.round(Number(v) || 0))))); ch('optFwd', (v) => (o.fwd = Math.max(0, Math.min(21, Math.round(Number(v) || 0)))));
  for (const [id, f] of [['optFree', 'free']]) { const el = document.getElementById(id); if (el) el.onchange = () => { o[f] = el.checked; o.res = null; o._wP = null; render(); }; }
  const ga = document.getElementById('optGAuto'); if (ga) ga.onchange = () => { o.gAuto = ga.checked; };
  ch('optMin', (v) => (o.minH = Math.max(0, Number(v) || 0))); const m2 = document.getElementById('optMin2'); if (m2) m2.onchange = () => { o.minutes = Number(m2.value) || 1; };
  clearInterval(ui._optTickT); if (o.busy === 'run') { const tick = () => { const el = document.getElementById('optTick'); if (!el) return clearInterval(ui._optTickT); const left = Math.max(0, Math.round(((o.tEnd || Date.now()) - Date.now()) / 1000)); el.textContent = o.gStep || `ca. ${left >= 60 ? Math.ceil(left / 60) + ' min' : left + ' sek.'} tilbage – du kan bruge resten af appen imens`; }; tick(); ui._optTickT = setInterval(tick, 1000); } ch('optMax', (v) => (o.maxH = Number(v) || 8));
}
/** Fortryd-log: én post pr. operation med præcis det, den ændrede (S.planDelta). Gemmes lokalt på enheden. */
const optPlanCopy = () => JSON.parse(JSON.stringify({ agreements: db.agreements, routes: db.routes, visits: db.visits, dayPlans: db.dayPlans || {} }));
async function optSaveOp(kind, delta) {
  try { const ops = (await KV.get('vindue-optops')) || []; ops.push({ at: new Date().toISOString(), kind, delta }); await KV.set('vindue-optops', ops); }
  catch (er) { toast('Fortryd-punktet kunne ikke gemmes (' + er.message + ') – backup-filen kan stadig gendannes'); }
  optLoadUndo();
}
const optLoadUndo = () => Promise.all([KV.get('vindue-optops'), KV.get('vindue-optundo')]).then(([ops, legacy]) => {
  ops = (ops || []).filter((x) => x.delta?.v === 2); ui._optOps = ops.map((x) => ({ at: x.at, kind: x.kind })); ui._optLegacy = !ops.length && legacy?.at ? { at: legacy.at } : null; softRender(); }).catch(() => {});
optLoadUndo();
/** "Hvorfor blev kunden (ikke) flyttet?" – årsager og hver mulig flytning med gevinst/tab. */
/** Korte dage de næste uger, som kan samles på en tidligere dag – kun denne gang. Jim godkender hver enkelt. */
const COLLECT_WEEKS = 6;
const collectOpts = (o) => { const f = D.addDays(todayIso(), 1); return { fromIso: f, toIso: D.addDays(f, COLLECT_WEEKS * 7 - 1), minDay: optMinH(o) * 60, capMin: S.hardCapMin(o.maxH), back: o.back, measure: { start: startPoint(), factor: db.settings.driveFactor || 1, stopMin: Number(db.settings.stopMin) || 0, dayStart: dayStart(), isOther } }; };
/** Forslagene regnes i en Web Worker. Funktioner kan ikke sendes dertil, så besøg, der køres af andre, sorteres fra her. */
function collectSnap(co) {
  const { isOther: other, ...measure } = co.measure; return structuredClone({ kind: 'collect', db: { addresses: db.addresses, agreements: db.agreements, routes: db.routes, visits: db.visits.filter((v) => v.plannedDate >= co.fromIso && v.plannedDate <= co.toIso && !other(v) && !D.offPlan(v)), closedDays: db.closedDays, customers: wishCopy() }, opts: { ...co, measure } });
}
function collectRun(data) {
  let w; try { w = new Worker(new URL('./optworker.js?v=' + (new URL(import.meta.url).searchParams.get('v') || ''), import.meta.url), { type: 'module' }); } catch { return Promise.resolve(S.shortDayProposals(data.db, data.opts)); }
  ui._collectStop = () => w.terminate();
  return new Promise((res, rej) => { w.onerror = (e) => { w.terminate(); rej(new Error(e.message || 'beregningen fejlede')); };
    w.onmessage = (e) => { if (e.data.ready) return w.postMessage(data); w.terminate(); e.data.ok ? res(e.data.res) : rej(new Error(e.data.error)); }; });
}
function collectCard(o) {
  const co = collectOpts(o); // beregnes kun igen, når noget på dagene er ændret
  const key = JSON.stringify([co, db.closedDays, wishCopy(), db.visits.filter((v) => v.plannedDate >= co.fromIso && v.plannedDate <= co.toIso).map((v) => [v.id, v.plannedDate, v.status, D.visitMin(v), v.manual, !!v.flag, v.routeId, v.addressId, v.history?.length]), db.routes.filter(S.freeRoute).map((r) => r.id), db.agreements.map((a) => a.id), db.addresses.map((a) => [a.id, a.lat, a.lng])]);
  const u = ui._collectUndo?.at(-1);
  if (ui._collectKey !== key) { // regnes i baggrunden, så siden aldrig låser (fx når "dage før" ændres med pilene); kun det seneste spørgsmål tæller
    if (!o.busy && ui._collectWant !== key) { ui._collectWant = key; clearTimeout(ui._collectT); ui._collectStop?.(); const data = collectSnap(co); // taget samtidig med nøglen
      ui._collectT = setTimeout(() => collectRun(data).then((ps) => { if (ui._collectWant !== key) return; ui._collect = ps; ui._collectKey = key; ui._collectWant = null; if (ui.tab === 'kunder' && ui.kView === 'opt' && !o.res) softRender(); })
        .catch((e) => { if (ui._collectWant !== key) return; ui._collectWant = null; const el = document.getElementById('collectMsg'); if (el) el.textContent = 'Kunne ikke beregnes: ' + e.message; }), 300); }
    return `<div class="card"><h3>Korte dage, der kan samles</h3><p class="small mute" id="collectMsg">${o.busy ? 'Vises, når beregningen er færdig.' : 'Beregner …'}</p>${u ? `<p class="small">✓ ${fmt(u.date)} er samlet. <button class="small" data-act="collectUndo">↩ Fortryd</button></p>` : ''}</div>`; }
  const ps = ui._collect; const told = new Set(db.smsMessages.filter((m) => m.clientRef?.startsWith('varsel:')).map((m) => m.clientRef.slice(7))); const h = (m) => D.hm(Math.round(m));
  return `<div class="card"><h3>Korte dage, der kan samles</h3><p class="small mute">De næste ${COLLECT_WEEKS} uger: dage under ${optMinH(o)} t, der kan lægges ind på tidligere dage <b>kun denne gang</b>. Kunden kommer højst ${o.back} dage før, ingen dag går over ${D.hm(S.hardCapMin(o.maxH))}, og rytmen ændres ikke. Vil du også optimere, så gør det først: besøg, der er samlet her, ligger fast bagefter.</p>
    ${u ? `<p class="small">✓ ${fmt(u.date)} er samlet. <button class="small" data-act="collectUndo">↩ Fortryd</button></p>` : ''}
    ${ps.map((p, i) => { const ids = p.parts.flatMap((q) => q.ids), n = ids.filter((x) => told.has(x)).length;
      return `<div class="row" style="border-top:1px solid var(--line);padding:8px 0"><div class="sp"><b>${fmt(p.date)}</b> (${h(p.total)}, ${ids.length} besøg) → ${p.parts.map((q) => `<b>${fmt(q.to)}</b>${p.parts.length > 1 ? ` ${q.ids.length} besøg` : ''} <span class="small">${h(q.before)} → ${h(q.after)}</span>`).join(' · ')}<div class="small mute">${fmt(p.date)} bliver fri · sparer ca. ${h(p.save)} kørsel${n ? ` · <span class="warn-t">⚠ ${n} har allerede fået SMS om datoen</span>` : ''}</div></div><button class="pri" data-act="collectDay" data-i="${i}">Saml</button></div>`; }).join('') || '<p class="mute">Ingen korte dage kan samles lige nu.</p>'}</div>`;
}
function optWhyCard(o, sel) {
  const q = (o.whyQ || '').toLowerCase(); const h = (m) => D.hm(Math.round(m));
  const hits = q.length >= 2 ? db.customers.filter((c) => !c.deleted && (c.name.toLowerCase().includes(q) || db.addresses.some((a) => a.customerId === c.id && a.street.toLowerCase().includes(q)))).slice(0, 8) : [];
  let body = '';
  if (o.whyC) { const P = o.res ? o.P : (o._wP ||= optProblem()); const ex = O.explain(P, o.res ? sel : [], o.whyC);
    body = `<h3>${esc(cust(o.whyC)?.name)}</h3>` + (ex.length ? ex.map((x) => `<div style="border-top:1px solid var(--line);padding:8px 0"><b>${esc(addr(x.addressId)?.street)}</b> · ${esc(route(x.routeId)?.name || '–')}${x.ref ? ` · næste besøg ${fmt(x.ref)}` : ''}
      ${!x.opts ? `<div class="warn-t">Kan ikke flyttes: ${esc(x.why)}</div>` : `<div>${x.moved ? '<span class="pill ok">Flyttes i forslaget</span>' : '<span class="pill">Bliver</span>'}</div>
      ${x.opts.length ? `<table class="small"><tr><th>Mulig flytning</th><th style="text-align:right">Gevinst</th><th style="text-align:right">Kørsel i alt</th><th>Dage (før → efter)</th></tr>${x.opts.map((c) => `<tr${c.chosen ? ' style="font-weight:700"' : ''}><td>${esc(route(c.routeId)?.name)} ${fmt(c.toDate)} (${c.shift > 0 ? '+' : ''}${c.shift})</td><td style="text-align:right;color:${c.delta < 0 ? 'var(--ok)' : 'var(--bad)'}">${c.delta < 0 ? '+' + -c.delta : '−' + c.delta}</td><td style="text-align:right">${c.drive > 0 ? '+' : ''}${c.drive} min</td><td>${c.days.map((d) => `${fmt(d.d)} ${h(d.before)}→${h(d.after)}`).join(' · ')}</td></tr>`).join('')}</table>` : '<div class="small mute">Ingen ruter kører inden for vinduet med et interval der passer.</div>'}
      ${x.why.length ? `<details class="small"><summary>Ruter der ikke kan bruges (${x.why.length})</summary>${x.why.map((w) => `<div>${esc(route(w.routeId)?.name)}: ${esc(w.why)}</div>`).join('')}</details>` : ''}`}</div>`).join('') : '<p class="mute">Kunden har ingen aktive aftaler.</p>')
      + `<p class="small mute">Gevinst = sparede minutter (kørsel + straf for dage over/under målet), set over ${Math.round(P.opts.horizonDays / 7)} uger og efter de øvrige valgte flytninger. Gevinst under 10 = ikke værd at flytte.</p>`; }
  return `<div class="card"><h3>Hvorfor blev en kunde (ikke) flyttet?</h3><div class="row"><input id="optWhyQ" placeholder="Søg kunde eller adresse" value="${esc(o.whyQ || '')}" class="sp"></div>
    ${hits.length ? `<div class="row small">${hits.map((c) => `<button class="small" data-act="optWhy" data-id="${c.id}">${esc(c.name)}</button>`).join('')}</div>` : ''}${body}</div>`;
}
/** Forhåndsvisning + gennemførsel af "Byg ruter ud fra kalenderen". */
/** Standard-medarbejder på ruter: valgt under Admin, ellers en medarbejder der hedder Olander, ellers den første. */
function defaultEmp() { const act = db.employees.filter((x) => !x.inactive); return (act.find((e) => e.id === db.settings.defaultEmployeeId) || act.find((e) => /olander/i.test(e.name)) || act[0])?.id; }
function rebuildDialog(afterOpt = false) {
  const o = optState(); const plan = S.planRoutesFromCalendar(db, { fromIso: todayIso(), excludeRouteIds: [...o.ign, ...o.excl], startPoint: startPoint(), defaultEmployeeId: defaultEmp() });
  ui._rebuildPlan = plan; const rn = (id) => esc(route(id)?.name || '');
  openDlg(`<h2>🧩 Byg ruter ud fra kalenderen</h2>${afterOpt ? '<p><b>Flytningerne er gennemført.</b> De flyttede kunder står stadig på deres gamle ruter, så kalenderen viser mange små ruteblokke pr. dag. Byg nye ruter nu, så hver dag bliver én rute:</p>' : ''}<p class="small mute">Én fast rute pr. dag i rytmen (samme ugedag i samme uge af 4-ugers-rytmen; 8- og 12-ugers kunder kommer med på den rute, hvis dag de ligger på). Eksisterende ruter genbruges, hvor de fleste kunder kommer fra – navnet beholdes, hvis mindst halvdelen kommer derfra. <b>Ingen datoer ændres.</b> ${[...o.ign, ...o.excl].map(rn).join(', ') || ''} røres ikke.</p>
    <div style="max-height:50vh;overflow:auto"><table><tr><th>Rute</th><th>Rytme</th><th>Næste</th><th style="text-align:right">Kunder</th><th style="text-align:right">Arbejde</th><th>Områder</th><th>Genbruger</th></tr>
    ${plan.groups.map((g) => `<tr class="small"><td><b>${esc(g.name)}</b></td><td>hver ${g.C}. uge</td><td>${fmt(g.anchor)}</td><td style="text-align:right">${g.n}</td><td style="text-align:right">${D.hm(g.min)}</td><td>${esc(g.towns)}</td><td>${g.reuse ? rn(g.reuse) : '<i>ny rute</i>'}</td></tr>`).join('')}</table></div>
    <p class="small">${plan.groups.length} ruter.${plan.untouched ? ` ${plan.untouched} aftaler uden kommende besøg røres ikke.` : ''}${plan.emptied.length ? ` Bliver tomme: ${plan.emptied.map(rn).join(', ')} (slet dem under Admin → "Slet ruter uden kunder", hvis de ikke har historik).` : ''}</p>
    <p class="small mute">Kan fortrydes på optimeringssiden ("Fortryd seneste"), og backup-filen kan altid gendannes.</p>`,
    async () => {
      // forhåndsvisningen skal stadig passe (synk, udførte besøg …): ellers vises det nye forslag i stedet
      const again = S.planRoutesFromCalendar(db, { fromIso: todayIso(), excludeRouteIds: [...o.ign, ...o.excl], startPoint: startPoint(), defaultEmployeeId: defaultEmp() });
      if (JSON.stringify(again) !== JSON.stringify(ui._rebuildPlan)) { alert('Kalenderen er ændret, siden forslaget blev vist. Forslaget er beregnet igen – kontrollér det og tryk Gem igen.'); rebuildDialog(afterOpt); return false; }
      const before = optPlanCopy(); const r = S.applyRouteRebuild(db, ui.user, ui._rebuildPlan, todayIso()); const delta = S.planDelta(before, db);
      await optSaveOp('rutebygning', delta); ui._google = {}; toast(`${r.routes} ruter bygget (${r.created} nye)`); });
}
async function optCalibrate() {
  const o = optState(); const P = optProblem(); const base = O.evaluate(P, []);
  const days = Object.entries(base.perDate).filter(([, x]) => x.n >= 4).sort((a, b) => b[1].n - a[1].n).slice(0, 6).map(([d]) => d);
  if (!days.length) return toast('Ingen dage at måle på');
  const P1 = O.buildProblem(db, { ...P.opts, factor: 1 }); const est = O.evaluate(P1, []);
  const ratios = [];
  for (const [i, d] of days.entries()) { o.busy = `Måler dag ${i + 1}/${days.length} med Google …`; render();
    const g = (await optGoogleDay(O.dayStops(P1, [], d))).min; const e = est.perDate[d].drive; if (e > 5 && g != null) ratios.push(g / e); }
  ratios.sort((a, b) => a - b); const med = ratios.length ? ratios[Math.floor(ratios.length / 2)] : 1;
  o.factor = Math.round(Math.min(2.5, Math.max(0.6, med)) * 100) / 100; db.settings.driveFactor = o.factor; save(); o.calib = { n: ratios.length, txt: ratios.map((r) => r.toFixed(2)).join(', ') }; o.res = null;
  S.audit(db, ui.user.id, 'routes.optimize.calibrate', '-', { factor: o.factor, days: ratios.length });
}
/* ---------------- Mobil dagsrute ---------------- */
function mobil() {
  const myRoutes = db.routes.filter((r) => isAdmin() || r.employeeId === ui.user.employeeId);
  const dayStops = (d) => [...myRoutes.flatMap((r) => routeStops(r.id, d)), ...(isAdmin() ? db.visits.filter((v) => !v.routeId && v.plannedDate === d && !D.offPlan(v)) : [])];
  // første gang: i dag, ellers næste dag med besøg
  if (ui._mobDayFor !== ui.user.id) { ui._mobDayFor = ui.user.id; if (!dayStops(ui.day).length) { const nx = [...new Set(db.visits.filter((v) => v.plannedDate >= todayIso() && v.status === 'planlagt').map((v) => v.plannedDate))].sort().find((d) => dayStops(d).length); if (nx) ui.day = nx; } }
  const day = ui.day; const stops = dayStops(day); const plan = db.dayPlans?.[day];
  sortByDay(day, stops); // samme rækkefølge som dagsplanen (korteste tur, eller den rettede)
  const pending = new Set(ui.outbox.map((o) => o.visitId)); const dr = vdraft();
  const left = stops.filter((v) => (v.status === 'planlagt' || v.status === 'udsat') && !pending.has(v.id) && !isFlagged(v));
  $view.innerHTML = `<div class="mob-head"><button data-act="dd" data-d="-1" aria-label="Forrige dag">‹</button><div class="sp"><b>${fmt(day)} ${day.slice(0, 4)}</b><div class="small mute">${stops.length - left.length}/${stops.length} færdige · ${D.hm(mins(stops))} t</div></div><button data-act="dd" data-d="1" aria-label="Næste dag">›</button></div>
  <div class="toolbar"><button data-act="smsTomorrow">📱 SMS til morgendagens rute</button>${ui.offline || ui.outbox.length ? `<span class="pill warn">${ui.offline ? 'Offline' : ''} ${ui.outbox.length ? ui.outbox.length + ' venter på net' : ''}</span>` : ''}</div>
  ${left.length ? '' : stops.length ? '<div class="card center"><b>🎉 Alle dagens kunder er færdige</b></div>' : ''}
  ${stops.map((v, i) => { const c = cust(v.customerId), a = addr(v.addressId); const done = (v.status !== 'planlagt' && v.status !== 'udsat') || pending.has(v.id) || isFlagged(v); const d = dr[v.id] || {}; const isNext = left[0]?.id === v.id;
    return `<div class="stop ${done ? 'done' : ''} ${isNext ? 'next' : ''}" ${isNext ? 'id="nextStop"' : ''}>${isNext ? `<div class="nextbar"><span>Næste kunde</span><a class="btn pri" target="_blank" rel="noopener" href="${mapsDirections(a.street)}">🚗 Navigér hertil</a></div>` : ''}<div class="stop-h"><span class="num">${i + 1}</span><div class="sp"><a class="addr" target="_blank" rel="noopener" href="${mapsDirections(a.street)}">${esc(a.street)}</a><div class="cname">${esc(c.name)}</div></div>${done ? (isFlagged(v) ? `<span class="pill warn">Meldt udsat${isAdmin() ? '' : ' – afventer'}</span>` : `<span class="pill ok">${pending.has(v.id) ? 'Venter på net' : esc(doneLabel(v))}</span>`) : ''}</div>${isFlagged(v) && v.flag.note ? `<div class="small mute">“${esc(v.flag.note)}”</div>` : ''}
      <div class="task">🧽 ${esc(d.service || v.service)}</div>${infoBoxes(a, c)}${!done ? `<div class="row" style="gap:12px">${isAdmin() ? `<button type="button" class="link small" data-act="obsEdit" data-a="${a.id}" data-c="${c.id}">✏ Beskrivelse og OBS</button>` : ''}<button type="button" class="link small" data-act="noteAdd" data-a="${a.id}" data-c="${c.id}">📝 Note til kunden</button></div>` : ''}
      ${(a.photos || []).length ? `<div class="thumbs big">${a.photos.map((ph) => `<img src="${ph.src}" data-act="photo" data-src="${ph.id}" data-a="${a.id}" alt="">`).join('')}</div>` : ''}
      ${done ? ((v.extras || []).length ? `<div>${extrasHtml(v, d, true)}</div>` : '') + (canUndo(v) ? `<div class="small"><span class="mute">${esc(doneLabel(v))}</span> <button type="button" class="link small" data-act="undoReg" data-id="${v.id}">↩ Fortryd</button></div>` : '') : `<div class="extras">${extrasHtml(v, d, false)}</div>${statusBig(v)}`}</div>`; }).join('') || '<p class="mute center">Ingen besøg denne dag.</p>'}`;
}
/** Dagsrute: Udført/Betalt registreres med det samme; Udsæt åbner valg. */
const isFlagged = (v) => !!(v?.flag && (v.status === 'planlagt' || v.status === 'udsat'));
function mobileStatus(id, val, asAdmin = false) {
  const v = db.visits.find((x) => x.id === id); const d = { ...(vdraft()[id] || {}), result: val };
  if (val === 'spring' && !isAdmin()) return openDlg(`<h2>⏭ Meld ${esc(cust(v.customerId).name)} udsat</h2><p class="small">Der ændres ikke noget i kalenderen eller på kunden – ${esc(db.employees.find((e) => e.role === 'admin')?.name || 'kontoret')} får besked og tager stilling.</p>
    <label style="display:block"><span>Hvorfor? (valgfrit)</span><textarea name="note" rows="3" style="width:100%;box-sizing:border-box" placeholder="Fx ikke hjemme, låst port, kunden bad om senere …"></textarea></label>`, (f) => {
    v.flag = { kind: 'udsat', note: (f.note || '').trim(), by: ui.user.id, byName: emp(ui.user.employeeId)?.name || ui.user.name, at: new Date().toISOString() };
    S.audit(db, ui.user.id, 'visit.flagUdsat', id); save(); toast('Meldt udsat – der er sendt besked');
    setTimeout(() => document.getElementById('nextStop')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); });
  const go = (dd) => { // også uden net: der gemmes på enheden, og synkroniseringen sender det, når der er forbindelse
    const r = applyDecisions([{ v, d: dd }]); toast(r.conflicts.length ? 'Konflikt: ' + r.conflicts[0] : `${cust(v.customerId).name}: ${STLABEL[dd.result]}` + laterNote(r)); save(); render();
    setTimeout(() => document.getElementById('nextStop')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50); };
  if (val === 'udfoert') return go(d);
  if (val === 'kontant') return openDlg(`<h2>💵 Betalt kontant – ${esc(cust(v.customerId).name)}</h2><label><span>Modtaget beløb (inkl. moms)</span><input name="amount" type="number" min="0" step="1" value="${Math.round(visitGross({ ...v, extras: d.extras }))}" required></label>
    <p class="small mute">Betaler kunden med MobilePay eller kort, så tryk "Udført" – kunden får fakturaen på mail med betalingsknap.</p>`, (f) => go({ ...d, cashAmount: Number(f.amount) || 0, payMethod: 'kontant' }));
  return openDlg(`<h2>⏭ Udsæt – ${esc(cust(v.customerId).name)}</h2><label><span>Hvad skal der ske?</span><select name="skip">${skipOptions(v, {})}</select></label><label><span>Ny dato (kun ved "Skub til ny dato")</span><input type="date" name="moveDate"></label>`,
    (f) => { if ((f.skip === 'move' || f.skip === 'shift') && !f.moveDate) return 'Vælg ny dato'; go({ ...d, skip: f.skip, moveDate: f.moveDate }); });
}
function regDialog(id, result, cashPaid) {
  const v = db.visits.find((x) => x.id === id);
  const opId = S.uid('op'); // dannes ved tryk → genforsøg bruger samme id
  if (result === 'udfoert') return doReg({ visitId: id, result, opId, cashPaid: !!cashPaid });
  openDlg(`<h2>${esc(D.RESULTS[result])} – ${esc(cust(v.customerId).name)}</h2>
    <label><span>Bemærkning</span><textarea name="note" placeholder="Fx kunden ikke hjemme, port låst …"></textarea></label>
    ${result === 'delvis' ? `<label><span>Pris (kr ekskl. moms). Over ±20 % kræver admin-godkendelse</span><input type="number" name="price" value="${v.price}"></label>` : ''}`,
  (f) => doReg({ visitId: id, result, opId, note: f.note, price: f.price ? Number(f.price) : undefined }));
}
function doReg(op) {
  op.at = new Date().toISOString();
  const vv = db.visits.find((x) => x.id === op.visitId); if (vv && !op.split) op.split = defaultSplit(vv);
  try { const r = S.registerVisit(db, ui.user, op.visitId, op); if (r.conflict) toast('Konflikt: ' + r.conflict); else toast(D.RESULTS[op.result] + ' registreret'); }
  catch (e) { toast(e.message); }
  render();
}
/** Registreringer fra før version 144 kunne stå i kø på enheden ("venter på net"). De lægges ind nu; kan en ikke lægges ind, bliver den i køen. */
function flushOutbox() {
  const n = ui.outbox?.length; if (!n) return;
  const conflicts = [], rest = [];
  for (const op of ui.outbox) { try { const r = S.registerVisit(db, ui.user, op.visitId, op); if (r.conflict) conflicts.push(r.conflict); } catch (e) { conflicts.push(e.message); rest.push(op); } }
  ui.outbox = rest; save();
  toast(conflicts.length ? `Synkroniseret ${n}, ${conflicts.length} konflikt(er): ${conflicts[0]}` : `Synkroniseret ${n} registrering(er)`);
}

/* ---------------- Økonomi: månedsoversigt ---------------- */
const MDK = ['jan', 'feb', 'mar', 'apr', 'maj', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
const mLabel = (ym) => `${MDK[+ym.slice(5, 7) - 1]} ${ym.slice(0, 4)}`;
const DONE = new Set(['udfoert', 'delvis']);
/** Kørsel for en mængde besøg: gemt Google-dagsplan pr. dag hvor den findes, ellers skøn. */
/** Kørsel for en mængde besøg = deres andel af hver dags samlede tur (fordelt efter arbejdstid). Så får en lille rute ikke hele turen hjemmefra. */
function driveOf(vs) {
  const byDay = new Map(); for (const v of vs) if (v.status !== 'aflyst' && v.status !== 'forgaeves' && !isOther(v) && !D.offPlan(v)) byDay.set(v.plannedDate, [...(byDay.get(v.plannedDate) || []), v]);
  const all = new Map(); for (const v of db.visits) if (byDay.has(v.plannedDate)) all.set(v.plannedDate, [...(all.get(v.plannedDate) || []), v]);
  let min = 0, km = 0, est = 0;
  for (const [d, g] of byDay) { const L = dayLen(d, all.get(d) || g); if (!L || !L.work) continue; const f = Math.min(1, mins(g) / L.work); min += L.drive * f; km += (L.km || 0) * f; if (!L.google) est++; }
  return { min: Math.round(min), km: Math.round(km), est };
}
function monthStats(vs) {
  const live = vs.filter((v) => v.status !== 'aflyst' && v.status !== 'forgaeves'); const done = live.filter((v) => DONE.has(v.status));
  const plan = live.filter((v) => v.status === 'planlagt' || v.status === 'udsat');
  const rev = done.reduce((t, v) => t + D.visitTotal(v), 0); const planRev = plan.reduce((t, v) => t + D.visitTotal(v), 0);
  const work = mins(done); const dr = driveOf(done); const h = (work + dr.min) / 60;
  const prov = done.reduce((t2, v) => t2 + D.visitTotal(v) * ((v.split?.length ? v.split : defaultSplit(v)).reduce((a2, x) => a2 + x.pct, 0) / 100), 0);
  const wp = done.reduce((t2, v) => t2 + D.visitTotal(v) * wageRate(v.routeId), 0);
  return { n: done.length, nPlan: plan.length, rev, planRev, work, drive: dr.min, km: dr.km, est: dr.est, prov, perHour: h ? rev / h : 0, wage: h ? wp / h : 0 };
}
function okonomi() {
  const t = todayIso(); const thisM = t.slice(0, 7);
  const months = []; { const d = new Date(+thisM.slice(0, 4), +thisM.slice(5, 7) - 1, 1); for (let i = -11; i <= 2; i++) { const x = new Date(d.getFullYear(), d.getMonth() + i, 1); months.push(`${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}`); } }
  ui.ecoMonth ||= thisM; const sel = ui.ecoMonth;
  const inM = (ym) => db.visits.filter((v) => v.plannedDate.slice(0, 7) === ym);
  const rows = months.map((ym) => ({ ym, ...monthStats(inM(ym)) }));
  const max = Math.max(1, ...rows.map((r) => r.rev + r.planRev));
  const rates = Object.fromEntries(db.employees.map((e) => [e.id, e.commissionRate ?? db.settings.commissionRate]));
  const last = (ym) => { const [y, m] = ym.split('-').map(Number); return `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`; };
  const com = D.commission(db.visits, { rates, from: sel + '-01', to: last(sel), inclVat: !!db.settings.commissionInclVat });
  const sv = inM(sel); const byR = new Map(); for (const v of sv) byR.set(v.routeId || '', [...(byR.get(v.routeId || '') || []), v]);
  const rRows = [...byR].map(([rid, vs]) => ({ r: route(rid), ...monthStats(vs) })).filter((x) => x.n || x.nPlan).sort((a, b) => b.rev + b.planRev - (a.rev + a.planRev));
  const y = (k) => rows.filter((r) => r.ym.slice(0, 4) === thisM.slice(0, 4)).reduce((s2, r) => s2 + r[k], 0);
  $view.innerHTML = ecoTabs() + `<div class="card"><div class="row"><h2 class="sp">Økonomi pr. måned</h2><span class="small mute">I år: <b>${kr(Math.round(y('rev')))}</b> udført · ${kr(Math.round(y('planRev')))} planlagt (ekskl. moms)</span></div>
    <table class="eco"><tr><th>Måned</th><th class="barcell"></th><th style="text-align:right">Besøg</th><th style="text-align:right">Omsætning</th><th style="text-align:right" class="hide-m">Arbejde</th><th style="text-align:right" class="hide-m">Kørsel</th><th style="text-align:right">Oms./time</th><th style="text-align:right" title="${WAGE_TIP}">Timeløn</th></tr>
    ${rows.map((r) => `<tr class="${r.ym === sel ? 'on' : ''}" data-act="ecoM" data-m="${r.ym}" style="cursor:pointer"><td><b>${mLabel(r.ym)}</b>${r.ym === thisM ? ' <span class="pill">nu</span>' : ''}</td>
      <td class="barcell"><div class="bar"><span style="width:${(r.rev / max) * 100}%"></span><span class="plan" style="width:${(r.planRev / max) * 100}%"></span></div></td>
      <td style="text-align:right">${r.n}${r.nPlan ? `<span class="mute small"> +${r.nPlan}</span>` : ''}</td><td style="text-align:right"><b>${kr(Math.round(r.rev))}</b>${r.planRev ? `<div class="small mute">+${kr(Math.round(r.planRev))} planlagt</div>` : ''}</td>
      <td style="text-align:right" class="hide-m">${D.hm(r.work)}</td><td style="text-align:right" class="hide-m">${r.drive ? (r.est ? '≈ ' : '') + D.hm(r.drive) : '–'}</td><td style="text-align:right">${r.perHour ? kr(Math.round(r.perHour)) : '–'}</td><td style="text-align:right">${r.wage ? kr(Math.round(r.wage)) : '–'}</td></tr>`).join('')}</table>
    <p class="small mute">Omsætning = udførte besøg (ekskl. moms). Lys bjælke = planlagt. Kørsel fra gemte Google-dagsplaner, ellers skøn (≈). Oms./time = omsætning / (arbejde + kørsel). Timeløn = omsætning × medarbejdersats / (arbejde + kørsel) – ruter på ejeren regnes med standardsatsen. Klik på en måned for detaljer.</p></div>
  ${moneyCard(sel)}
  <div class="grid2"><div class="card"><h2>${mLabel(sel)} pr. rute</h2><table class="eco"><tr><th>Rute</th><th style="text-align:right">Besøg</th><th style="text-align:right">Omsætning</th><th style="text-align:right">Oms./time</th><th style="text-align:right">Timeløn</th></tr>
    ${rRows.map((x) => `<tr><td>${esc(x.r?.name ?? 'Uden rute')}</td><td style="text-align:right">${x.n}${x.nPlan ? `<span class="mute small"> +${x.nPlan}</span>` : ''}</td><td style="text-align:right">${kr(Math.round(x.rev))}${x.planRev ? `<div class="small mute">+${kr(Math.round(x.planRev))}</div>` : ''}</td><td style="text-align:right">${x.perHour ? kr(Math.round(x.perHour)) : '–'}</td><td style="text-align:right">${x.wage ? kr(Math.round(x.wage)) : '–'}</td></tr>`).join('') || '<tr><td colspan="5" class="mute">Ingen besøg</td></tr>'}</table></div>
  ${payCard()}</div></div>`;
}

/** Løngrundlag pr. medarbejder for en måned: besøg, timer, grundlag, provision (+ linje pr. besøg). */
function payroll(mon) {
  const rates = Object.fromEntries(db.employees.map((e) => [e.id, e.commissionRate ?? db.settings.commissionRate]));
  const [y, m] = mon.split('-').map(Number); const from = mon + '-01', to = `${mon}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
  const com = D.commission(db.visits, { rates, from, to, inclVat: !!db.settings.commissionInclVat });
  const done = db.visits.filter((v) => D.isBillable(v) && v.completion && v.completion.at.slice(0, 7) === mon);
  const share = (v) => (v.split?.length ? v.split : [{ employeeId: v.completion.by, pct: (rates[v.completion.by] ?? db.settings.commissionRate) * 100 }]);
  const per = db.employees.map((e) => { const vs = done.filter((v) => share(v).some((x) => x.employeeId === e.id)); const c = com[e.id] || { visits: 0, base: 0, commission: 0, rate: 0 };
    return { e, n: vs.length, min: mins(vs), base: c.base, commission: c.commission, rate: c.rate }; }).filter((x) => x.n);
  return { per, done, share, rates };
}
function payrollCsv(mon) {
  const { per, done, share } = payroll(mon); const n2 = (x) => (Math.round(x * 100) / 100).toFixed(2).replace('.', ',');
  const rows = [['Måned', 'Medarbejder', 'Besøg', 'Timer', 'Grundlag', 'Sats', 'Provision']];
  for (const x of per) rows.push([mon, x.e.name, x.n, n2(x.min / 60), n2(x.base), n2(x.rate * 100) + ' %', n2(x.commission)]);
  const vat = db.settings.commissionInclVat ? 1.25 : 1;
  const detail = [['Dato', 'Medarbejder', 'Kunde', 'Adresse', 'Ydelse', 'Status', 'Beløb', 'Andel %', 'Provision']];
  for (const v of done.sort((a, b) => a.completion.at.localeCompare(b.completion.at))) for (const sp of share(v)) { if (!sp.pct) continue; const base = D.visitTotal(v) * vat;
    detail.push([v.completion.at.slice(0, 10), emp(sp.employeeId)?.name ?? sp.employeeId, cust(v.customerId)?.name, addr(v.addressId)?.street, v.service, D.RESULTS[v.status], n2(base), n2(sp.pct), n2(base * sp.pct / 100)]); }
  const csv = [...rows, [], ...detail].map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(';')).join('\r\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' })); a.download = `loengrundlag-${mon}.csv`; a.click(); S.audit(db, ui.user.id, 'commission.export', mon);
}
/** Løn: provision siden sidste afregning (sent registrerede besøg og rettelser kommer med næste gang – intet to gange). */
document.addEventListener('change', (e) => { if (e.target.id === 'payTo') { ui.payTo = e.target.value || todayIso(); render(); } });
function payCard() {
  const t = todayIso(); ui.payTo ||= t; const runs = S.payrollRuns(db, { partial: true }), lost = D.lostPayRuns(db); const first = !db.settings.payrollFrom && !runs.length && !lost.length;
  const lines = first ? [] : S.payrollPending(db, ui.payTo); const tot = S.payrollTotals(lines);
  const hrs = (eId) => mins(db.visits.filter((v) => lines.some((l) => l.e === eId && l.kind === 'ny' && l.visitId === v.id)));
  const empRows = (T, L) => Object.entries(T).map(([e, x]) => `<tr><td>${esc(emp(e)?.name || e)}</td><td style="text-align:right">${x.n}</td><td style="text-align:right">${L ? D.hm(L(e)) : ''}</td><td style="text-align:right">${kr(Math.round(x.base))}</td><td style="text-align:right">${x.fix ? kr(x.fix) : '–'}</td><td style="text-align:right"><b>${kr(x.com)}</b></td></tr>`).join('');
  return `<div class="card"><h2>💵 Løn – provision siden sidste afregning</h2>
    ${lost.map((r) => `<div class="warnbox">⚠️ Lønafregning nr. ${r.seq} mangler. En ældre version af appen har slettet den. Åbn appen på den enhed, der afregnede, og synkronisér, så kommer den tilbage. Ligger den i en backup, kan den også hentes derfra. Der kan ikke afregnes, før den er tilbage.</div>`).join('')}
    ${first ? `<p>Vælg hvilke besøg den første afregning skal tage med (udført fra og med):</p><div class="row"><input type="date" id="payFrom" value="${t.slice(0, 8)}01"><button class="pri" data-act="payFromSet">Gem startdato</button></div><p class="small mute">Besøg udført før datoen regnes som allerede afregnet (fx i SkvizBiz).</p>`
    : `<div class="row"><label>Til og med <input type="date" id="payTo" value="${ui.payTo}"></label><span class="sp small mute">${runs.length ? `Sidst afregnet ${fmtTs(runs[0].at)} (til og med ${fmt(runs[0].to)})` : `Første afregning – besøg fra ${fmt(db.settings.payrollFrom)}`}</span></div>
    <table class="stack"><tr><th>Medarbejder</th><th style="text-align:right">Nye besøg</th><th style="text-align:right">Timer</th><th style="text-align:right">Grundlag</th><th style="text-align:right">Rettelser</th><th style="text-align:right">Provision</th></tr>${empRows(tot, hrs) || '<tr><td colspan="6" class="mute">Intet at afregne 👍</td></tr>'}</table>
    <div class="row" style="margin-top:8px"><span class="sp small mute">Alle udførte besøg, der ikke er afregnet endnu – også dem, der er registreret for sent. Er et afregnet besøg rettet bagefter (pris, ekstra opgave, aflyst), kommer forskellen med som rettelse.</span><button class="pri" data-act="paySettle" ${lines.length && !lost.length ? '' : 'disabled'}>✅ Afregn og hent løngrundlag</button></div>`}
    ${runs.length ? `<details style="margin-top:8px"><summary>Tidligere afregninger (${runs.length})</summary><table><tr><th>Afregnet</th><th>Til og med</th><th>Medarbejdere</th><th style="text-align:right">Provision</th><th></th></tr>
      ${runs.map((r) => r.incomplete ? `<tr><td>${fmtTs(r.at)}</td><td>${fmt(r.to)}</td><td class="small warn-t" colspan="3">Ufuldstændig: kan først hentes, når afregningen er tilbage</td></tr>` : `<tr><td>${fmtTs(r.at)}</td><td>${fmt(r.to)}</td><td class="small">${Object.entries(r.totals).map(([e, x]) => `${esc(emp(e)?.name || e)} ${kr(x.com)}`).join(' · ')}</td><td style="text-align:right">${kr(Math.round(Object.values(r.totals).reduce((a, x) => a + x.com, 0) * 100) / 100)}</td><td><button class="small" data-act="payDanlon" data-id="${r.id}">Til Danløn</button> <button class="small" data-act="payCsv" data-id="${r.id}">⬇ CSV</button></td></tr>`).join('')}</table></details>` : ''}
    <p class="small mute">Grundlag${db.settings.commissionInclVat ? ' inkl.' : ' ekskl.'} moms, satser under Admin. Timer = arbejdstid + ekstra tid pr. adresse (uden kørsel). Feriepenge mv. beregnes i lønsystemet.</p></div>`;
}
/** Til Danløn: beløbene der tastes ind (én linje pr. medarbejder med provision). */
function danlonDialog(r) {
  const all = S.payrollRuns(db, { partial: true }); const i = all.findIndex((x) => x.id === r.id); const prev = i >= 0 ? all[i + 1] : all[0];
  const from = prev && prev.id !== r.id ? D.addDays(prev.to, 1) : db.settings.payrollFrom || '';
  const n2 = (x) => (Math.round(x * 100) / 100).toFixed(2).replace('.', ',');
  const rows = Object.entries(r.totals).filter(([, x]) => Math.abs(x.com) >= 0.01).map(([e, x]) => ({ e: emp(e), id: e, x, h: mins(db.visits.filter((v) => r.lines.some((l) => l.e === e && l.kind === 'ny' && l.visitId === v.id))) / 60 }));
  openDlg(`<h2>Til Danløn</h2><p class="small">Periode: <b>${from ? fmt(from) + ' ' + from.slice(0, 4) : 'start'} – ${fmt(r.to)} ${r.to.slice(0, 4)}</b>. Tast provisionen ind i Danløn for hver medarbejder under lønarten
      <input id="dlType" value="${esc(db.settings.danlonPayType || 'Provision')}" style="width:140px"> (navnet på lønarten i Danløn). Feriepenge, ATP, pension og skat beregner Danløn.</p>
    ${rows.length ? `<table class="stack"><tr><th>Medarbejder</th><th>Danløn-nr.</th><th style="text-align:right">Timer*</th><th style="text-align:right">Provision</th><th></th></tr>${rows.map((x) => `<tr><td>${esc(x.e?.name || x.id)}</td><td>${x.e?.danlonNo ? esc(x.e.danlonNo) : '<span class="small warn-t">mangler (Admin → Detaljer)</span>'}</td><td style="text-align:right">${n2(x.h)}</td><td style="text-align:right"><b>${kr(Math.round(x.x.com * 100) / 100)}</b>${x.x.fix ? `<div class="small mute">heraf rettelser ${kr(x.x.fix)}</div>` : ''}</td><td><button type="button" class="small" data-copy="${n2(x.x.com)}">Kopiér beløb</button></td></tr>`).join('')}</table>` : '<p class="mute">Ingen provision i denne afregning.</p>'}
    <p class="small mute">* Arbejdstid hos kunderne inkl. ekstra tid pr. adresse, uden kørsel. Ejer/medarbejdere med 0 % vises ikke. Detaljer pr. besøg ligger i CSV-filen.</p>`, null, 'Luk');
  const body = document.getElementById('dlgBody');
  body.querySelectorAll('[data-copy]').forEach((b) => (b.onclick = () => navigator.clipboard?.writeText(b.dataset.copy).then(() => { b.textContent = '✓ Kopieret'; }).catch(() => toast(b.dataset.copy))));
  const t = document.getElementById('dlType'); t.onchange = () => { db.settings.danlonPayType = t.value.trim(); save(); };
}
/** Medarbejderkort: kun det appen bruger. CPR, bankkonto, skattekort og pension ligger kun i Danløn. */
function empDialog(id) {
  const isNew = !id; const e = isNew ? { role: 'medarbejder', commissionRate: db.settings.commissionRate } : emp(id);
  const admins = db.employees.filter((x) => !x.inactive && x.role === 'admin').length;
  openDlg(`<h2>${isNew ? 'Ny medarbejder' : esc(e.name)}</h2>
    <div class="grid"><label><span>Navn</span><input name="name" required value="${esc(e.name || '')}"></label>
      <label><span>Rolle</span><select name="role"><option value="medarbejder" ${e.role !== 'admin' ? 'selected' : ''}>Medarbejder</option><option value="admin" ${e.role === 'admin' ? 'selected' : ''}>Ejer/admin</option></select></label>
      <label><span>Provision %</span><input name="pct" type="number" min="0" max="100" step="0.5" value="${Math.round((e.commissionRate ?? db.settings.commissionRate) * 1000) / 10}"></label>
      <label><span>Telefon</span><input name="phone" type="tel" value="${esc(e.phone || '')}"></label>
      <label><span>E-mail</span><input name="email" type="email" value="${esc(e.email || '')}"></label>
      <label><span>Danløn-medarbejdernr.</span><input name="danlonNo" value="${esc(e.danlonNo || '')}" placeholder="fx 3"></label>
      <label><span>Ansat fra</span><input name="startDate" type="date" value="${esc(e.startDate || '')}"></label>
      <label><span>Fratrådt</span><input name="endDate" type="date" value="${esc(e.endDate || '')}"></label></div>
    <p class="small mute">CPR-nr., bankkonto, skattekort, pension og feriepenge ligger kun i Danløn – ikke i appen. Login: invitationskode under "Fælles database og login".</p>`,
  (f) => { if (!f.name.trim()) return 'Skriv et navn';
    if (!isNew && e.role === 'admin' && f.role !== 'admin' && admins === 1) return 'Der skal være mindst én admin';
    const vals = { name: f.name.trim(), role: f.role, commissionRate: Math.min(100, Math.max(0, Number(f.pct) || 0)) / 100, phone: f.phone.trim(), email: f.email.trim(), danlonNo: f.danlonNo.trim(), startDate: f.startDate || null, endDate: f.endDate || null };
    if (isNew) db.employees.push({ id: S.uid('e'), ...vals }); else Object.assign(e, vals);
    S.audit(db, ui.user.id, isNew ? 'employee.add' : 'employee.edit', isNew ? vals.name : e.id, { ...vals }); });
}
function runCsv(r) {
  const n2 = (x) => (Math.round(x * 100) / 100).toFixed(2).replace('.', ',');
  const rows = [['Afregnet', 'Til og med', 'Medarbejder', 'Danløn-nr.', 'Nye besøg', 'Timer', 'Grundlag', 'Rettelser', 'Provision']];
  for (const [e, x] of Object.entries(r.totals)) rows.push([r.at.slice(0, 10), r.to, emp(e)?.name || e, emp(e)?.danlonNo || '', x.n, n2(mins(db.visits.filter((v) => r.lines.some((l) => l.e === e && l.kind === 'ny' && l.visitId === v.id))) / 60), n2(x.base), n2(x.fix), n2(x.com)]);
  const detail = [['Dato', 'Medarbejder', 'Kunde', 'Adresse', 'Ydelse', 'Type', 'Grundlag', 'Andel %', 'Provision']];
  for (const l of [...r.lines].sort((a, b) => (a.date < b.date ? -1 : 1))) { const v = db.visits.find((x) => x.id === l.visitId);
    detail.push([l.date, emp(l.e)?.name || l.e, cust(v?.customerId)?.name, addr(v?.addressId)?.street, v?.service, l.kind === 'ny' ? 'Udført' : 'Rettelse', n2(l.base), n2(l.pct), n2(l.com)]); }
  const csv = [...rows, [], ...detail].map((x) => x.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(';')).join('\r\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv' })); a.download = `loengrundlag-til-${r.to}.csv`; a.click();
}
/** Penge ind: faktureret, betalt, udestående og forfaldent (fra fakturaerne og betalingsstatus fra e-conomic). */
function moneyCard(sel) {
  const t = todayIso(); const ls = liveLinks().filter((l) => l.status === 'bogført'); const g = D.invoiceGross, rem = D.invoiceRemainder;
  const inM = ls.filter((l) => (l.createdAt || '').slice(0, 7) === sel); const open = ls.filter((l) => l.payment !== 'betalt'); const od = overdueLinks();
  const cash = ls.map((l) => S.cashOf(db, l)).filter((c) => c && c.date.slice(0, 7) === sel); const cashOpen = S.cashToRegister(db).length;
  const notSent = liveLinks().filter((l) => !DONE_INV.includes(l.status)).length; const sum = (xs, f) => xs.reduce((s2, l) => s2 + f(l), 0);
  let synced = null; try { synced = Number(localStorage.getItem('vindue-paysync')) || null; } catch {}
  const box = (label, val, sub, bad) => `<div><div class="mute small">${label}</div><div class="kpi" style="font-size:22px${bad ? ';color:var(--bad)' : ''}">${val}</div><div class="small mute">${sub}</div></div>`;
  return `<div class="card"><div class="row"><h2 class="sp">💰 Penge ind</h2><button class="small" data-act="syncPay">Hent betalingsstatus</button></div>
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">
      ${box(`Faktureret ${mLabel(sel)}`, kr(Math.round(sum(inM, g))), `${inM.length} fakturaer · ${kr(Math.round(sum(inM, (l) => l.total || 0)))} ekskl. moms${inM.some((l) => l.total == null) ? ` (${inM.filter((l) => l.total == null).length} uden kendt beløb ekskl. moms)` : ''}`)}
      ${box(`Heraf betalt`, kr(Math.round(sum(inM.filter((l) => l.payment === 'betalt'), g))), `${inM.filter((l) => l.payment === 'betalt').length} af ${inM.length}`)}
      ${box('Udestående i alt', kr(Math.round(sum(open, rem))), `${open.length} ubetalte fakturaer`)}
      ${box('Forfaldent', kr(Math.round(sum(od, rem))), od.length ? `<a href="#" data-tab="faktura">${od.length} fakturaer – send påmindelse</a>` : 'ingen 👍', od.length > 0)}
      ${box(`Kontant ${mLabel(sel)}`, kr(sum(cash, (c) => c.amount || 0)), cashOpen ? `<a href="#" data-tab="faktura">${cashOpen} mangler at blive registreret i e-conomic</a>` : `${cash.length} betalinger`)}
    </div>
    <p class="small mute">Beløb inkl. moms. Betalingsstatus kommer fra e-conomic${synced ? ` (sidst hentet ${fmtTs(synced)})` : ''} – hentes automatisk hver 3. time, mens appen er åben.${notSent ? ` <b>${notSent} fakturaer er ikke færdige i e-conomic</b> – se Fakturering.` : ''}${ecoReal() ? '' : ' <b>e-conomic er ikke forbundet – tallene er øve-tal.</b>'}</p></div>`;
}
/* ---------------- Mig: medarbejderens egen side ---------------- */
function mig() {
  const me = ui.user.employeeId; const e = emp(me); const t = todayIso(); const ym = t.slice(0, 7);
  const prevD = new Date(+ym.slice(0, 4), +ym.slice(5, 7) - 2, 1); const prev = `${prevD.getFullYear()}-${String(prevD.getMonth() + 1).padStart(2, '0')}`;
  const rate = e?.commissionRate ?? db.settings.commissionRate; const rates = { [me]: rate };
  const last = (m) => { const [y, mo] = m.split('-').map(Number); return `${m}-${String(new Date(y, mo, 0).getDate()).padStart(2, '0')}`; };
  const mine = (v) => v.completion && (v.completion.by === me || (v.split || []).some((x) => x.employeeId === me));
  const stat = (m) => { const vs = db.visits.filter((v) => DONE.has(v.status) && mine(v) && v.completion.at.slice(0, 7) === m);
    const c = D.commission(vs, { rates, from: m + '-01', to: last(m), inclVat: !!db.settings.commissionInclVat })[me] || { visits: 0, base: 0, commission: 0 };
    return { n: vs.length, min: mins(vs), base: c.base || vs.reduce((t2, v) => t2 + D.visitTotal(v) * (db.settings.commissionInclVat ? 1.25 : 1), 0), com: c.commission }; };
  const a = stat(ym), b = stat(prev);
  const myRoutes = db.routes.filter((r) => r.employeeId === me);
  const up = []; for (let i = 0; i < 21 && up.length < 10; i++) { const d = D.addDays(t, i); for (const r of myRoutes) { const n = db.visits.filter((v) => v.routeId === r.id && v.plannedDate === d && (v.status === 'planlagt' || v.status === 'udsat')).length; if (n) up.push({ d, r, n }); } }
  const card = (title, s2) => `<div class="card"><div class="mute">${title}</div><div class="kpi">${kr(Math.round(s2.com))}</div><div class="small">provision · ${s2.n} besøg · ${D.hm(s2.min)} t arbejde · grundlag ${kr(Math.round(s2.base))}</div></div>`;
  $view.innerHTML = `<div class="card"><div class="row"><h2 class="sp">🙂 ${esc(e?.name || ui.user.name)}</h2><button data-act="chPw">Skift kodeord</button>${installBtn()}${isAdmin() && typeof Notification !== 'undefined' && Notification.permission !== 'granted' ? '<button data-act="notifyOn">🔔 Slå notifikationer til</button>' : ''}</div>
      <p class="small mute">${ui.user.role === 'admin' ? 'Admin' : 'Medarbejder'}${rate ? ` · provision ${Math.round(rate * 1000) / 10} %` : ''}</p></div>
    ${isAdmin() ? `<div class="card"><div class="menu-grid"><button data-tab="admin">⚙️ Admin</button><button data-tab="faktura">🧾 Fakturering</button><button data-tab="sms">💬 Beskeder${db.smsMessages.filter((m) => m.dir === 'ind' && !m.read).length ? ' <span class="pill bad">' + db.smsMessages.filter((m) => m.dir === 'ind' && !m.read).length + '</span>' : ''}</button><button data-tab="import">📥 Import</button></div></div>` : ''}
    <div class="grid2">${card('Denne måned (' + mLabel(ym) + ')', a)}${card('Sidste måned (' + mLabel(prev) + ')', b)}</div>
    <div class="card"><h2>Mine næste ruter</h2>${up.length ? `<table>${up.map((x) => `<tr><td>${fmt(x.d)}</td><td><b>${esc(x.r.name)}</b></td><td>${x.n} kunder</td></tr>`).join('')}</table>` : '<p class="mute">Ingen planlagte ruter de næste 3 uger.</p>'}</div>`;
}

/* ---------------- Installér som app ---------------- */
let installEvt = null;
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
// Bundmenuen holdes inden for det synlige område, også når browserens værktøjslinje kommer og går
if (window.visualViewport) { const fixNav = () => { const t = document.getElementById('tabs'); if (!t) return; const vv = window.visualViewport;
  const gap = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop)); t.style.bottom = isPhone() ? gap + 'px' : ''; };
  visualViewport.addEventListener('resize', fixNav); visualViewport.addEventListener('scroll', fixNav); window.addEventListener('scroll', fixNav, { passive: true }); }
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; });
window.addEventListener('appinstalled', () => { installEvt = null; toast('Appen er installeret'); });
const isStandalone = () => window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone;
const installBtn = () => (isStandalone() ? '' : '<button data-act="install">📲 Installér appen</button>');
async function installApp() {
  if (installEvt) { installEvt.prompt(); await installEvt.userChoice.catch(() => {}); installEvt = null; return; }
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  openDlg(`<h2>📲 Installér appen</h2>${ios ? `<ol><li>Åbn siden i <b>Safari</b>.</li><li>Tryk på <b>Del</b>-knappen (firkant med pil op).</li><li>Vælg <b>"Føj til hjemmeskærm"</b> → <b>Tilføj</b>.</li></ol>`
    : `<ol><li><b>Android/Chrome:</b> menuen ⋮ → <b>"Installér app"</b> eller <b>"Føj til startskærm"</b>.</li><li><b>Computer (Chrome/Edge/Brave):</b> ikonet ⊕ i adresselinjen eller menuen → <b>"Installér Sindal Vinduespolering"</b>.</li></ol>`}
    <p class="small mute">Så åbner appen som en almindelig app uden adresselinje.</p>`, null, 'Luk');
}

/* ---------------- Fakturering ---------------- */
/** Forfaldne fakturaer: vælg og send betalingspåmindelse som SMS fra egen telefon. */
function overdueCard() {
  const t = todayIso(); const od = overdueLinks().sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  if (!od.length) return ''; ui.odSel ||= new Set();
  const last = (l) => (l.reminders || []).map((r) => r.at).sort().at(-1);
  return `<div class="card"><div class="row"><h2 class="sp">💸 Ikke betalt til tiden (${od.length})</h2><button class="small" data-act="odAll">Vælg alle</button><button class="pri" data-act="remindSel" ${ui.odSel.size ? '' : 'disabled'}>📱 Send påmindelse til valgte (${[...ui.odSel].filter((id) => od.some((l) => l.id === id)).length})</button></div>
    <table class="stack"><tr><th></th><th>Kunde</th><th>Faktura</th><th>Forfald</th><th style="text-align:right">Mangler</th><th>Sidst påmindet</th></tr>
    ${od.map((l) => `<tr><td><input type="checkbox" data-od="${l.id}" ${ui.odSel.has(l.id) ? 'checked' : ''}></td><td><a href="#" data-cust="${l.customerId}">${esc(cust(l.customerId)?.name)}</a></td><td>${esc(l.invoiceNumber || '')}</td><td>${fmt(l.dueDate)} <span class="small mute">(${D.diffDays(l.dueDate, t)} dage)</span></td><td style="text-align:right">${kr(D.invoiceRemainder(l))}</td><td class="small">${last(l) ? fmtTs(last(l)) + ` (${l.reminders.length})` : '–'}</td></tr>`).join('')}</table>
    <p class="small mute">Betalingsstatus hentes fra e-conomic (automatisk hver 3. time, mens appen er åben – eller "Hent betalingsstatus" nedenfor). Teksten rettes under Admin → SMS-skabeloner ("paamindelse").</p></div>`;
}
function remindDialog() {
  db.templates.paamindelse ||= DEFAULT_TEMPLATES.paamindelse;
  const ls = db.invoiceLinks.filter((l) => ui.odSel.has(l.id)); const by = new Map(); for (const l of ls) by.set(l.customerId, [...(by.get(l.customerId) || []), l]);
  ui._remList = [...by.entries()].map(([cid, xs]) => { const c = cust(cid); const amt = xs.reduce((s2, l) => s2 + D.invoiceRemainder(l), 0);
    return { c, ids: xs.map((l) => l.id), text: D.renderTemplate(db.templates.paamindelse, { navn: (c?.name || '').split(' ')[0], fakturanr: xs.map((l) => l.invoiceNumber).join(', ').replace(/, ([^,]*)$/, ' og $1'), beloeb: kr(D.round2(amt)), forfald: fmt(xs.map((l) => l.dueDate).sort()[0]) }) }; });
  openDlg(`<h2>Betalingspåmindelse (${ui._remList.length})</h2><p class="small mute">Tryk på hver kunde – telefonens SMS-app åbner med teksten. Påmindelsen noteres på fakturaen.</p>
    ${ui._remList.map((x, i) => { const tel = D.normalizePhone(x.c?.phone); return `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0"><div class="sp"><b>${esc(x.c?.name)}</b><div class="small mute">${esc(x.text)}</div></div>${tel ? `<a class="btn pri" data-remi="${i}" href="${smsLink(tel, x.text)}">📱 Send</a>` : '<span class="pill bad">intet mobilnr.</span>'}</div>`; }).join('')}`, null, 'Færdig');
}
/** Hvilken enhed kører automatikken – og advarsel, hvis den ikke har kørt (#111 fare 7a). */
function autoRunnerHtml() {
  const e = db.settings.economic || {}; const mine = e.autoDevice === thisDevice().id; const late = S.autoBacklog(db);
  const wait = mine && !S.mayRunAuto(db.settings, thisDevice()) ? Math.ceil((Date.parse(e.autoDeviceAt) + S.AUTO_SETTLE_MS - Date.now()) / 60000) : 0;
  return (mine ? `<b>denne enhed</b>${wait > 0 ? ` (starter om ${wait} min)` : ''}` : e.autoDevice ? `<b>${esc(e.autoDeviceName || 'en anden enhed')}</b> (ikke denne) <button class="small" data-act="autoHere">Kør automatikken her i stedet</button>`
      : `<b class="bad">ingen enhed – automatikken er sat på pause</b> <button class="small pri" data-act="autoHere">Kør automatikken på denne enhed</button>`)
    + (late ? ` <span class="pill bad">${late} besøg venter i over 2 timer</span>` : '');
}
const invPay = (l) => { if (!l.payment || l.status !== 'bogført') return ''; const late = l.payment !== 'betalt' && l.dueDate && l.dueDate < todayIso(); return `<span class="pill ${l.payment === 'betalt' ? 'ok' : late ? 'bad' : 'warn'}">${late ? 'forfalden ' + fmt(l.dueDate) : l.payment}</span>`; };
function invButtons(l, drafts) {
  const b = (act, text, cls = 'small') => `<button class="${cls}" data-act="${act}" data-id="${l.id}">${text}</button>`;
  if (l.status === 'fejl') return b('retry', 'Prøv igen', '');
  if (l.status === 'kobling') return `<button class="pri" data-act="ecoLink" data-id="${l.customerId}">Vælg kunde</button>`;
  if (l.status === 'kladde') return l.missing ? b('draftGone', 'Læg besøgene i køen igen') : drafts ? '<span class="small mute">Bogfør i e-conomic</span>' : b('book', 'Bogfør & send', '');
  if (l.status === 'bogført') return b('credited', 'Krediteret …') + (l.payment !== 'betalt' && !ecoReal() ? ' ' + b('pay', 'Simulér betaling') : '');
  return l.status === 'krediteret' ? (l.released ? '' : b('creditRelease', 'Fakturér besøgene igen') + ' ' + b('creditUndo', 'Fortryd')) : '';
}
/** Kontant modtaget på stedet: Jim registrerer det i hånden i e-conomic (#111 fare 14). */
function cashCard() {
  const ls = S.cashToRegister(db); if (!ls.length) return '';
  return `<div class="card"><h2>💵 Kontant – registrér i e-conomic (${ls.length})</h2><table class="stack"><tr><th>Modtaget</th><th>Kunde</th><th>Faktura</th><th style="text-align:right">Beløb</th><th></th></tr>
    ${ls.map((l) => { const c = S.cashOf(db, l); return `<tr><td>${fmt(c.date)}</td><td>${esc(cust(l.customerId)?.name)}</td><td>${esc(l.invoiceNumber)}</td><td style="text-align:right">${c.amount == null ? 'ukendt' : kr(c.amount)}</td><td><button class="small" data-act="cashDone" data-id="${l.id}">Registreret ✓</button></td></tr>`; }).join('')}</table>
    <p class="small mute">Registrér indbetalingen på fakturaen i e-conomic. Linjen forsvinder, når du trykker "Registreret", eller når e-conomic melder fakturaen betalt.</p></div>`;
}
/** Kobl en kunde til e-conomic: vælg en fundet kunde, skriv et nummer, eller opret ny. Intet ændres hos eksisterende kunder. */
async function ecoLinkDialog(customerId) {
  const c = cust(customerId); const m = await S.customerMatches(db, c, ecoApi()); const xs = [m.byNumber, ...m.sameName].filter(Boolean);
  const row = (x) => `<label style="display:block;padding:4px 0"><input type="radio" name="pick" value="${esc(x.customerNumber)}"> <b>${esc(x.customerNumber)}</b> · ${esc(x.name)}<span class="small mute"> ${esc([x.address, x.zip, x.city, x.email].filter(Boolean).join(', '))}</span></label>`;
  openDlg(`<h2>Vælg kunde i e-conomic</h2><p><b>${esc(c.name)}</b> <span class="small mute">${esc([c.customerNo ? 'nr. ' + c.customerNo : '', S.billingText(c.billing) || db.addresses.find((a) => a.customerId === c.id && !a.archived)?.street, c.email].filter(Boolean).join(' · '))}</span></p>
    ${xs.length ? '<p class="small">Fundet i e-conomic:</p>' + xs.map(row).join('') : '<p class="small mute">Ingen kunde med samme nummer eller navn.</p>'}
    <label style="display:block;padding:4px 0"><input type="radio" name="pick" value="other"> Andet kundenummer <input name="number" inputmode="numeric" style="width:110px"></label>
    <label style="display:block;padding:4px 0"><input type="radio" name="pick" value="new"> Opret som ny kunde i e-conomic</label>
    <p class="small mute">Kundekortet i e-conomic ændres ikke.</p>`, async (f) => {
    if (!f.pick) return 'Vælg en mulighed';
    const api = ecoApi(); const waiting = await S.linkCustomer(db, ui.user, c.id, f.pick === 'new' ? { create: true } : { number: f.pick === 'other' ? f.number : f.pick }, api);
    await save(); for (const l of waiting) await S.retryInvoice(db, ui.user, l.id, api); await save(); toast('Kunden er koblet');
  });
}
/** Vis forskellen, og send kun appens oplysninger, når Jim trykker Gem. */
async function ecoPushDialog(customerId) {
  const c = cust(customerId); const diff = await S.customerDiff(db, c, ecoApi());
  if (!diff.length) { delete cust(customerId)?.economicDirty; save(); render(); return toast('Kunden er ens i e-conomic'); }
  openDlg(`<h2>Ret kunde ${esc(c.economicNumber)} i e-conomic?</h2><table><tr><th></th><th>e-conomic nu</th><th>Bliver til</th></tr>${diff.map((d) => `<tr><td>${d.label}</td><td>${esc(d.from) || '–'}</td><td>${d.skip ? `⚠️ ${esc(d.to)}. Skriv det rigtige nummer direkte i e-conomic.` : `<b>${esc(d.to)}</b>`}</td></tr>`).join('')}</table><p class="small mute">Alt andet på kundekortet i e-conomic ændres ikke.</p>`,
    diff.some((d) => !d.skip) && (async () => { await S.pushCustomer(db, ui.user, c.id, ecoApi(), diff); await save(); toast(diff.some((d) => d.skip) ? 'Kunden er rettet i e-conomic, men EAN er IKKE sendt' : 'Kunden er rettet i e-conomic'); }));
}
/** Arbejde fra en enhed, der var offline, da kundedata blev ryddet – afklares her, før det kan faktureres. */
function undoneCard() {
  const xs = isAdmin() ? D.undoneInvoiced(db.visits, db.invoiceLinks) : []; if (!xs.length) return '';
  return `<div class="card" style="border-color:var(--bad)"><h2>⚠️ Fortrudt eller rettet, men på en faktura (${xs.length})</h2><p class="small">Fakturaen kan gælde den gamle registrering eller pris, også hvis besøget er registreret igen. Sammenlign beløb og dato i e-conomic. Er den forkert, så slet kladden, eller lav en kreditnota.</p>
    ${xs.map((v) => `<div><a href="#" data-cust="${v.customerId}">${esc(cust(v.customerId)?.name)}</a> · ${fmt(v.plannedDate)} · ${esc(v.service)}${D.isBillable(v) ? ` · nu ${kr(D.visitTotal(v))} ekskl. moms, udført ${fmt(v.completion.at.slice(0, 10))} <button class="small" data-act="invConfirm" data-id="${v.id}">Fakturaen er rigtig</button>` : ''}</div>`).join('')}</div>`;
}
function strandedCard() {
  const xs = isAdmin() ? S.strandedWork(db) : []; if (!xs.length) return '';
  return `<div class="card" style="border-color:var(--bad)"><h2>⚠️ Arbejde, du skal tage stilling til (${xs.length})</h2>
    <p class="small">Registreret på en enhed, der ikke var synkroniseret, da kundedata blev hentet på ny. Det faktureres ikke, før du har valgt.</p>
    <table>${xs.map((x) => `<tr><td><b>${esc(x.label)}</b><div class="small">${{ udfoert: 'Udført', delvis: 'Delvis udført', forgaeves: 'Forgæves', aflyst: 'Aflyst', udsat: 'Udsat' }[x.visit.status] || esc(x.visit.status)} ${fmt((x.visit.completion?.at || x.visit.plannedDate).slice(0, 10))} · ${esc(x.visit.service)} · ${kr(x.visit.price)}</div>
      <div class="small mute">${!x.customer ? 'Kunden findes ikke entydigt i de nye data' : x.target ? `Ser ud til at være besøget ${fmt(x.target.plannedDate)}` : 'Intet planlagt besøg passer – lægges ind som ekstra besøg'}</div></td>
      <td>${x.customer ? `<button class="pri" data-act="strMove" data-id="${esc(x.visit.id)}">Overfør til kunden</button> ` : ''}<button class="bad" data-act="strDrop" data-id="${esc(x.visit.id)}">Slet</button></td></tr>`).join('')}</table></div>`;
}
/** Hvorfor et besøg på listen ikke er valgt på forhånd. Uden et planlagt besøg hos betaleren ville husene vente for evigt – det skal ses. */
function waitText(w) {
  if (!w) return ''; const p = w.payer; const soft = (t) => `<div class="small mute">⏳ ${t}</div>`;
  if (w.why === 'maaned') return soft(`samles pr. måned – klar den 1. ${esc(new Date(Date.UTC(+todayIso().slice(0, 4), +todayIso().slice(5, 7), 1)).toLocaleDateString('da-DK', { month: 'long', timeZone: 'UTC' }))}`);
  if (w.why === 'tidligere') return '<div class="small"><span class="pill warn" title="Har været på en faktura, der er slettet eller krediteret">har været faktureret før – vælg selv</span></div>';
  if (w.why === 'nul') return '<div class="small"><span class="pill warn">0 kr – ret prisen, eller fjern den</span></div>';
  if (db.visits.some((v) => v.customerId === p.id && D.isBillable(v) && v.completion?.at && D.dkDate(v.completion.at) === D.dkDate(Date.now()))) return soft('samles på én faktura i morgen');
  const next = db.visits.filter((v) => v.customerId === p.id && (v.status === 'planlagt' || v.status === 'udsat')).map((v) => v.plannedDate).sort()[0];
  return next ? soft(`venter på ${esc(p.name)}s egen adresse (${fmt(next)})`) : `<div class="small" style="color:var(--bad)">⚠️ venter på ${esc(p.name)}, som ikke har noget planlagt besøg – vælg selv til fakturering</div>`;
}
/** Til- og fravalg på listen huskes, så en synk, der tegner siden forfra, ikke vælger noget igen, der er valgt fra. */
const pick = (v, w) => (ui.qPick ||= new Map()).get(v.id) ?? !w;
const billRows = () => [...$view.querySelectorAll('.qv')];
function billSum() {
  const b = document.getElementById('billBtn'); if (!b) return; const vs = billRows().filter((x) => x.checked).map((x) => db.visits.find((v) => v.id === x.value)).filter(Boolean); const n = new Set(vs.map((v) => S.payerOf(db, cust(v.customerId))?.id)).size;
  b.disabled = !n || !!ui._billing; b.innerHTML = ui._billing ? esc(ui._billing) : n ? `Fakturér ${n} ${n === 1 ? 'kunde' : 'kunder'} · ${kr(vs.reduce((s, v) => s + D.visitTotal(v), 0))}` : 'Vælg, hvad der skal faktureres';
  const all = document.getElementById('all'); if (all) all.checked = billRows().every((x) => x.checked || x.dataset.wait);
}
/** Ret en linje, før fakturaen laves. */
function billEditDialog(id) {
  const v = db.visits.find((x) => x.id === id); if (!v) return; const key = S.billKey(db, v); const c = cust(v.customerId); const xs = v.extras || [];
  const row = (x, i) => `<div class="row xrow" data-i="${i ?? ''}"><label class="sp"><span>Ekstraarbejde</span><input class="xt" value="${esc(x?.text || '')}"></label><label><span>Pris</span><input class="xp" type="number" min="0" step="0.01" value="${x ? Number(x.price) || 0 : ''}" style="width:95px"></label><button type="button" class="small" data-xdel title="Fjern">✕</button></div>`;
  openDlg(`<h2>${esc(c?.name)}</h2><p class="small mute">${fmt(v.completion.at.slice(0, 10))} · ${esc(addr(v.addressId)?.street || '')} · ${esc(emp(v.completion.by)?.name ?? '')}</p>${v.completion.note ? `<p class="small">💬 ${esc(v.completion.note)}</p>` : ''}
    <div class="row"><label class="sp"><span>Tekst på fakturaen</span><input name="text" maxlength="250" value="${esc(S.invoiceTextFor(db, v))}"></label><label><span>Pris</span><input name="price" type="number" min="0" step="0.01" value="${v.price}" style="width:95px"></label></div>
    <div id="xRows">${xs.map(row).join('')}</div><button type="button" class="link small" id="xAdd">+ Ekstraarbejde</button>
    <p>I alt <b id="eSum"></b> <span class="small mute">ekskl. moms</span></p><p class="small mute">Gælder kun denne gang. Den faste pris på aftalen ændres ikke.${v.payroll ? ' Lønnen er afregnet; en ændret pris reguleres ved næste afregning.' : ''}</p>
    <button type="button" class="small bad" id="eDrop">🗑 Skal ikke faktureres …</button>`, async (f) => {
    const rows = [...document.querySelectorAll('#xRows .xrow')].map((r) => ({ ...(r.dataset.i !== '' ? { i: +r.dataset.i } : {}), text: r.querySelector('.xt').value, price: r.querySelector('.xp').value })).filter((x) => x.text.trim() || x.price !== '');
    if (ecoReal() && !(await freshSync())) return 'Kræver net: appen skal først tjekke, om besøget er faktureret på en anden enhed.';
    S.editBilling(db, ui.user, id, { price: f.price, text: f.text, extras: rows }, key); await save(); doSync(); toast('Rettet');
  });
  const body = document.getElementById('dlgBody'); const sum = () => { document.getElementById('eSum').textContent = kr([body.elements.price, ...body.querySelectorAll('.xp')].reduce((s, x) => s + (Number(x.value) || 0), 0)); }; body.oninput = sum; sum();
  document.getElementById('xAdd').onclick = () => { document.getElementById('xRows').insertAdjacentHTML('beforeend', row()); body.querySelector('.xrow:last-child .xt').focus(); };
  document.getElementById('xRows').onclick = (e) => { const b = e.target.closest('[data-xdel]'); if (b) { b.closest('.xrow').remove(); sum(); } };
  document.getElementById('eDrop').onclick = () => { document.getElementById('dlg').close(); queueDropDialog([id]); };
}
/** Ét tryk: hent det nyeste, kontrollér, at det valgte er det, der blev vist, og lav fakturaerne. */
async function billNow(b, api) {
  const vs = billRows().filter((x) => x.checked).map((x) => x.value); if (!vs.length || ui._billing) return; const real = ecoReal(); const ok = S.approval(db, { ids: vs, keys: ui._billKeys, real });
  if (ok.book && !confirm(`${b.textContent.trim()}?\n\nFakturaerne bogføres${ok.mail ? ' og sendes til kunderne' : ''} med det samme. Det kan ikke fortrydes.`)) return;
  ui._billing = 'Henter det nyeste …'; billSum(); let r;
  try {
    if (real && !(await freshSync())) return alert('Der er ikke forbindelse til databasen. Intet er faktureret – prøv igen, når der er net.');
    if (ecoReal() !== real || (real && onlyDrafts() === ok.book) || S.stopReason(db, ok, vs) || !vs.every((id) => invQueue().some((v) => v.id === id))) return alert('Noget på listen eller i indstillingerne er ændret på en anden enhed. Intet er faktureret – se listen igennem, og tryk igen.');
    r = await S.billVisits(db, ui.user, vs, api(), { approved: ok, progress: (i, n) => { ui._billing = `${!ok.book ? 'Laver kladde' : 'Fakturerer'} ${i} af ${n} …`; billSum(); } });
  } finally { ui._billing = null; render(); }
  await save(); doSync(); render(); const good = (l) => (ok.book ? ['bogført'] : ['kladde', 'bogført']).includes(l.status) && !l.error; const n = r.filter(good).length, bad = r.filter((l) => !good(l));
  toast(ok.book ? `${n} faktura(er) ${ok.mail ? 'bogført og sendt' : 'bogført'}` : `${n} kladde(r) oprettet`);
  const names = (xs) => xs.map((l) => `<li><b>${esc(cust(l.customerId)?.name)}</b>: ${esc(l.status === 'kobling' ? 'vælg, hvilken kunde i e-conomic det er' : l.error || 'ikke afsluttet – prøv igen')}</li>`).join('');
  if (bad.length) openDlg(`<h2>${bad.length} kræver, at du ser på dem</h2><ul>${names(bad)}</ul><p class="small">De stoppede ligger stadig på listen, eller som kladde under Fakturaer. ${n ? `<b>Klaret (${n}):</b> ${r.filter(good).map((l) => esc(cust(l.customerId)?.name)).join(', ')}.` : 'Ingen andre er faktureret.'}</p>`, null, 'OK');
}
function faktura() {
  const waits = S.billWait(db); const q = invQueue().sort((a, b) => D.dkDate(b.completion.at).localeCompare(D.dkDate(a.completion.at)) || a.completion.at.localeCompare(b.completion.at)); ui._billKeys = new Map(q.map((v) => [v.id, S.billKey(db, v)]));
  const links = [...liveLinks()].reverse(); const days = new Map(); for (const v of q) { const d = D.dkDate(v.completion.at); days.set(d, [...(days.get(d) || []), v]); }
  const drafts = onlyDrafts(); const dirty = ecoReal() ? db.customers.filter((c) => c.economicDirty && !c.deleted) : []; const auto = ecoReal() && db.settings.economic?.autoDevice;
  const line = (v) => { const c = cust(v.customerId), w = waits(v); return `<div class="row billrow" style="border-bottom:1px solid var(--line);padding:8px 0;flex-wrap:nowrap;align-items:flex-start"><input type="checkbox" class="qv" value="${v.id}" ${w ? 'data-wait="1"' : ''} ${pick(v, w) ? 'checked' : ''} style="margin-top:4px" aria-label="Vælg ${esc(c?.name)}">
      <div class="sp" style="min-width:0"><b>${esc(c?.name)}</b>${v.status === 'delvis' ? ' <span class="pill warn">delvis</span>' : ''}${D.editedAt(v) ? ' <span class="pill">rettet</span>' : v.completion.priceChanged ? ' <span class="pill warn">pris ændret</span>' : ''}${v.completion.cashPaid ? ` <span class="pill ok">${v.completion.payMethod === 'mobilepay' ? 'MobilePay' : 'kontant'} modtaget</span>` : ''}
        <div class="small">${esc(S.invoiceTextFor(db, v))}${(v.extras || []).length ? ` · ${kr(v.price)}` : ''}</div>${(v.extras || []).map((x) => `<div class="small">➕ ${esc(x.text)} · ${kr(Number(x.price) || 0)}</div>`).join('')}${v.completion.note ? `<div class="small">💬 ${esc(v.completion.note)}</div>` : ''}
        <div class="small mute">${esc(emp(v.completion.by)?.name ?? v.completion.by)}${c?.billTo ? ` · 💳 til ${esc(cust(c.billTo)?.name)}` : ''}</div>${waitText(w)}</div>
      <div style="text-align:right;white-space:nowrap"><b>${kr(D.visitTotal(v))}</b><br><button class="small" data-act="billEdit" data-id="${v.id}">✏️ Ret</button></div></div>`; };
  $view.innerHTML = ecoTabs() + undoneCard() + strandedCard() + overdueCard() + cashCard() + `<div class="card"><div class="row"><h2 class="sp">Klar til fakturering (${q.length})</h2>${q.length ? '<label class="small"><input type="checkbox" id="all"> Vælg alle</label>' : ''}</div>
    ${auto ? `<div class="warnbox small">Automatikken laver ${drafts ? 'kladder' : 'fakturaer'} af sig selv efter 5 minutter på ${autoRunnerHtml()}. Vil du selv se listen igennem og trykke, så slå den fra. <button class="small pri" data-act="autoOff">Slå automatikken fra</button></div>` : ''}
    ${q.length ? [...days].map(([d, vs]) => `<h3 style="margin-bottom:0">${d === todayIso() ? 'I dag' : fmt(d)} <span class="small mute">${vs.length} · ${kr(vs.reduce((s, v) => s + D.visitTotal(v), 0))}</span></h3>${vs.map(line).join('')}`).join('') + `
    <div class="billbar"><button class="pri" id="billBtn" data-act="approve"></button></div>
    <p class="small mute">Beløb er ekskl. moms. ${ecoReal() ? (drafts ? '<b>Kun kladder:</b> du kontrollerer og bogfører selv i e-conomic. Vil du sende direkte herfra, så slå "Appen bogfører selv" til under Admin → e-conomic.' : `Fakturaerne bogføres og ${db.settings.economic.sendEmail === false ? '<b>sendes ikke</b> (slået fra under Admin)' : 'sendes pr. mail til kunder med e-mail og "Email"-faktura'}.`) : '⚠️ e-conomic er ikke forbundet – dette er en øve-udgave uden rigtige fakturaer.'}</p>
    <div class="row"><button class="small bad" data-act="queueDrop">🗑 Fjern valgte …</button><label class="small"><input type="checkbox" id="perC" ${db.settings.perCustomerInvoice ? 'checked' : ''}> Saml flere besøg hos samme kunde på én faktura</label>${ecoReal() ? '' : `<label class="small"><input type="checkbox" id="fail" ${eco.failNext ? 'checked' : ''}> Simulér timeout ved næste kald</label>`}</div>` : '<p class="mute">Intet klar til fakturering. Når en medarbejder melder en opgave færdig, kommer den her.</p>'}
    ${ecoReal() && !auto ? '<p class="small mute">Intet faktureres, før du trykker. <button class="small" data-act="autoHere">Lad hellere denne enhed gøre det automatisk</button></p>' : ''}</div>
  <div class="card"><div class="row"><h2 class="sp">Fakturaer${ecoReal() ? '' : ' (øve-udgave)'}</h2><button data-act="syncPay">Hent betalingsstatus</button></div>
    ${dirty.length ? `<p class="small">✏️ ${dirty.length} kunder afviger fra e-conomic (sendes ikke af sig selv): ${dirty.slice(0, 10).map((c) => `<a href="#" data-cust="${c.id}">${esc(c.name)}</a>`).join(', ')}${dirty.length > 10 ? ' …' : ''}</p>` : ''}
    ${links.length ? `<table class="stack"><tr><th>Kunde</th><th>Besøg</th><th>Beløb inkl. moms</th><th>e-conomic</th><th>Status</th><th></th></tr>${links.map((l) => `<tr><td>${esc(cust(l.customerId)?.name)}</td><td>${l.visitIds.length}</td><td>${l.gross ? kr(l.gross) : l.total ? 'ca. ' + kr(D.invoiceGross(l)) : '–'}${l.total ? `<div class="small mute">${kr(l.total)} ekskl.</div>` : ''}</td><td class="small">${l.invoiceNumber ? 'Faktura ' + l.invoiceNumber : l.draftNumber ? 'Kladde ' + l.draftNumber : '–'}${l.altInvoiceNumbers?.length ? `<div style="color:var(--bad)">⚠️ Også bogført som ${esc(l.altInvoiceNumbers.join(', '))} – kontrollér og krediter den ene i e-conomic</div>` : ''}${l.error ? `<div style="color:var(--bad)">${esc(l.error)}</div>` : ''}</td>
      <td><span class="pill ${INV[l.status]}">${INVT[l.status] || l.status}</span> ${invPay(l)}${l.sentBy === 'Email' ? ' <span class="pill">✉️ sendt</span>' : ''}${l.paymentRegistered ? ` <span class="pill ok" title="Kontant registreret i e-conomic">💵 ${l.paymentRegistered.amount ? kr(l.paymentRegistered.amount) : ''}</span>` : ''}</td>
      <td>${invButtons(l, drafts)}</td></tr>`).join('')}</table>` : '<p class="mute">Ingen endnu.</p>'}
    <p class="small mute">Status vises først som "kladde"/"bogført", når e-conomic har bekræftet. Regnskab, moms og bank ligger i e-conomic – appen henter betalingsstatus.</p></div>`;
  const all = document.getElementById('all'); const set = (x, on) => { x.checked = on; ui.qPick.set(x.value, on); }; ui.qPick ||= new Map();
  if (all) all.onchange = () => { for (const x of billRows()) set(x, all.checked && !x.dataset.wait); billSum(); }; // de ventende vælges kun ét for ét
  billRows().forEach((x) => (x.onchange = () => { set(x, x.checked); billSum(); })); billSum();
  const pc = document.getElementById('perC'); if (pc) pc.onchange = () => { db.settings.perCustomerInvoice = pc.checked; save(); };
  const fl = document.getElementById('fail'); if (fl) fl.onchange = (e) => (eco.failNext = e.target.checked ? 1 : 0);
}

/* ---------------- Beskeder ---------------- */
function beskeder() {
  const unknown = db.smsMessages.filter((m) => m.dir === 'ind' && !m.customerId);
  const threads = new Map(); for (const m of db.smsMessages.filter((x) => x.customerId)) threads.set(m.customerId, [...(threads.get(m.customerId) || []), m]);
  const sorted = [...threads.entries()].map(([cid, ms]) => [cid, ms.sort((a, b) => a.at.localeCompare(b.at))]).sort((a, b) => b[1].at(-1).at.localeCompare(a[1].at(-1).at));
  const month = new Date().toISOString().slice(0, 7);
  const sentMonth = db.smsMessages.filter((m) => m.dir === 'ud' && m.at.startsWith(month)).reduce((s, m) => s + (m.parts || 1), 0);
  $view.innerHTML = `<div class="card row"><span class="sp">SMS-dele sendt denne måned: <b>${sentMonth}</b> · <span class="small mute">Gateway: Mock (ingen rigtige SMS)</span></span><button data-act="fakeInbound">Simulér indgående SMS</button></div>
  ${unknown.length ? `<div class="card"><h2>Ukendte afsendere (${unknown.length})</h2>${unknown.map((m) => `<div class="row" style="border-bottom:1px solid var(--line);padding:6px 0"><div class="sp"><b>${esc(m.phone)}</b> · ${fmtTs(m.at)}<div>${esc(m.text)}</div></div><select data-attach="${m.id}"><option value="">Tilknyt kunde…</option>${db.customers.filter((c) => !c.deleted).map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></div>`).join('')}</div>` : ''}
  <div class="card list"><h2>Samtaler</h2>${sorted.map(([cid, ms]) => { const last = ms.at(-1); const un = ms.filter((m) => m.dir === 'ind' && !m.read).length;
    return `<div class="item" data-cust="${cid}"><div><b>${esc(cust(cid)?.name)}</b> ${un ? `<span class="pill bad">${un} ny</span>` : ''}<div class="small mute">${last.dir === 'ud' ? 'Du: ' : ''}${esc(last.text.slice(0, 80))}</div></div><div class="small mute">${fmtTs(last.at)}<br>${last.dir === 'ud' ? esc(last.status) : ''}</div></div>`; }).join('') || '<p class="mute">Ingen samtaler endnu.</p>'}</div>`;
  $view.querySelectorAll('[data-attach]').forEach((s) => (s.onchange = () => { if (s.value) { S.attachInbound(db, ui.user, s.dataset.attach, s.value); render(); } }));
}

/* ---------------- Import fra SkvizBiz ---------------- */
const loadScript = (src) => new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = src; sc.onload = res; sc.onerror = () => rej(new Error('Kunne ikke hente ' + src.split('/').pop())); document.head.append(sc); });
async function pdfItems(f) {
  const V = 'vendor/pdfjs-3.11.174/'; // pdf.js (Apache-2.0) ligger lokalt – ingen ekstern afhængighed
  if (!window.pdfjsLib) await loadScript(V + 'pdf.min.js');
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = V + 'pdf.worker.min.js';
  const pdf = await window.pdfjsLib.getDocument({ data: await f.arrayBuffer() }).promise;
  const items = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const tc = await (await pdf.getPage(p)).getTextContent();
    for (const it of tc.items) items.push({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width, page: p });
  }
  return items;
}
const isStamdata = (items) => items.some((i) => /^Kundenr\.\s*\d+\s*-/.test(i.str)) && items.some((i) => /^Leveringsadresse/.test(i.str));
async function readPdf(f) { return I.pdfItemsToTable(await pdfItems(f)); }
async function readTable(f) {
  if (/\.pdf$/i.test(f.name)) return readPdf(f);
  return I.parseCsv(await readFile(f));
}
async function readFile(f) {
  if (/\.xlsx?$/i.test(f.name)) {
    if (!window.XLSX) await new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js'; sc.onload = res; sc.onerror = () => rej(new Error('Kunne ikke hente Excel-læser – gem filen som CSV i stedet')); document.head.append(sc); });
    const wb = window.XLSX.read(await f.arrayBuffer(), { type: 'array' });
    return window.XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]], { FS: ';' });
  }
  const buf = await f.arrayBuffer(); const utf = new TextDecoder('utf-8').decode(buf);
  return utf.includes('�') ? new TextDecoder('windows-1252').decode(buf) : utf; // ældre Excel-CSV er ofte Windows-1252
}
function importView() {
  const st = ui.imp;
  const batches = (db.imports || []).filter((b) => b.kind !== 'ryddet').reverse();
  const bkAge = db.settings.lastBackupAt ? (Date.now() - Date.parse(db.settings.lastBackupAt)) / 60000 : Infinity;
  const nNotes = (db.customerNotes || []).length + db.addresses.filter((a) => a.obs).length + db.customers.filter((c) => c.rememberNext || c.wish).length;
  const waitList = [...(db.customerNotes || []).filter((x) => !x.customerId && x.carryName).map((x) => ({ name: x.carryName, text: x.text })), ...(db.settings.carryObs || []).map((x) => ({ name: x.name, text: x.obs || x.rememberNext || [D.wishDays(x) && 'Kun ' + dayNames(D.wishDays(x)), D.wishTimeText(D.wishTime(x))].filter(Boolean).join(' · ') }))];
  const waiting = waitList.length;
  const reload = db.customers.length && db.settings.realData && !st ? `<div class="card"><h2>Hent kunderne igen fra SkvizBiz</h2>
    <p class="small">Til når du skifter: alle kunder, aftaler og ruter hentes på ny, så du har de nyeste datoer, nye kunder og uden dem, der er stoppet.</p>
    <p class="small"><b>Bevares:</b> medarbejdere og logins, e-conomic-opsætning, Google-nøgle, startadresse, ekstra tid pr. adresse, standard-medarbejder, SMS-skabeloner, lukkedage${nNotes ? `, og de ${nNotes} noter/OBS skrevet i appen (kobles på kunderne igen via kundenr.)` : ''}.<br>
    <b>Slettes</b> (kommer igen fra SkvizBiz): kunder, adresser, aftaler, ruter (og medarbejder på ruterne), besøg (også dem færdigmeldt i demoen), beskrivelser rettet i appen, SMS-log, testfakturaer, dagsplaner. "Fortryd optimering" kan ikke bruges bagefter – backup-filen er vejen tilbage.</p>
    <div class="row"><button data-act="backup">1. Download backup</button><button class="bad" data-act="clearCust" ${bkAge < 60 ? '' : 'disabled'}>2. Ryd kundedata</button>${bkAge < 60 ? '<span class="pill ok">✓ Backup taget</span>' : '<span class="small mute">Tag backup først (inden for den sidste time)</span>'}</div>
    <p class="small mute">Bagefter vælger du filerne fra SkvizBiz herunder, ligesom første gang.</p></div>` : '';
  const waitBox = waiting ? `<div class="warnbox">${waiting} noter/OBS fra før venter på at blive koblet på kunderne igen${db.customers.length ? ' – kunderne findes ikke (længere) i SkvizBiz, eller navnet er ændret' : ' – det sker, når du importerer'}.
      ${db.customers.length ? `<details><summary>Vis dem</summary><table>${waitList.slice(0, 200).map((x) => `<tr class="small"><td>${esc(x.name)}</td><td>${esc(x.text)}</td></tr>`).join('')}</table></details><button data-act="carryForget">Glem dem</button>` : ''}</div>` : '';
  let html = waitBox + reload + `${db.settings.realData ? '' : '<div class="warnbox">Appen indeholder <b>testdata</b>. Før du importerer dine rigtige kunder: Admin → <b>Start tomt (til rigtige data)</b>. <button data-act="wipe">Start tomt nu</button></div>'}<div class="card"><h2>Import fra SkvizBiz</h2>
    <p class="small"><b>Fra SkvizBiz:</b> 1) Kunder → vælg alle → <b>Stamdata for valgte kunder</b> (én PDF). 2) Faste ruter → <b>ruteoversigt</b> for hver rute (én PDF pr. rute – giver rute og rækkefølge). Vælg alle PDF'erne her på én gang. Tilføj gerne <b>GDPR-udtrækket (zip)</b> – så kommer fakturatype, EAN, SMS-indstillinger og kort-koordinater med. Andre formater: 1) Gem kundekartoteket som PDF (eller Excel/CSV). 2) Vælg filen. 3) Tjek at kolonnerne passer. 4) Se forhåndsvisningen. 5) Importér. Intet gemmes før trin 5, og importen kan fortrydes. Filen læses kun i din browser – den sendes ingen steder hen.</p>
    <div class="row"><label class="btn pri">📄 Stamdata- og rute-PDF'er<input type="file" id="impStam" accept=".pdf" multiple hidden></label><label class="btn pri">📦 GDPR-udtræk (zip)<input type="file" id="impZip" accept=".zip" hidden></label><label class="btn">📁 Udpakket GDPR-mappe<input type="file" id="impDir" webkitdirectory multiple hidden></label><span class="small mute">eller PDF/Excel/CSV:</span><input type="file" id="impFile" accept=".pdf,.csv,.txt,.xlsx,.xls"><a class="btn" href="docs/eksempel-import.csv" download>Hent eksempelfil</a></div></div>`;
  if (st?.skviz && st.sheets?.length) {
    const sp = RS.buildSheetPlan(db, st.sheets, { today: todayIso() }); st.sheetPlan = sp;
    const cnt = (a) => sp.items.filter((x) => x.action === a).length;
    html += `<div class="card"><h2>Åbne ruter fra rutesedler</h2>
      ${db.customers.length ? '' : '<div class="warnbox">Importér kunderne (stamdata + ruteoversigter) først – rutesedlerne lægges ind på eksisterende kunder.</div>'}
      <table><tr><th>Ruteseddel</th><th>Rute</th><th>Kunder</th><th>Læg besøgene på</th></tr>${st.sheets.map((x, i) => `<tr><td class="small">${esc(x.fileName)}</td><td>${esc(x.routeName)}</td><td>${x.rows.length}</td><td><input type="date" data-sheetdate="${i}" value="${x.targetDate}"> <span class="small mute">(rutesedlens dato ${fmt(x.date)} ${x.date.slice(0, 4)})</span></td></tr>`).join('')}</table>
      <p><b>${cnt('visit')}</b> besøg på eksisterende aftaler · <b>${cnt('oneoff')}</b> enkeltopgaver oprettes · <b>${cnt('skip')}</b> springes over (har allerede besøg tæt på datoen)</p>
      ${sp.issues.length ? `<details ${sp.issues.some((i) => !i.warn) ? 'open' : ''}><summary>${sp.issues.filter((i) => !i.warn).length} fejl, ${sp.issues.filter((i) => i.warn).length} advarsler</summary><table>${[...sp.issues].sort((a, b) => !!a.warn - !!b.warn).map((i) => `<tr class="small"><td>${esc(i.line)}</td><td style="color:var(${i.warn ? '--warn' : '--bad'})">${esc(i.msg)}</td></tr>`).join('')}</table></details>` : ''}
      <div style="max-height:320px;overflow:auto"><table><tr><th>Nr</th><th>Kunde</th><th>Opgave</th><th>Aftale i appen</th><th>Pris</th><th></th></tr>${sp.items.map((x) => `<tr class="small" style="${x.action === 'skip' ? 'opacity:.5' : ''}"><td>${x.row.nr}</td><td>${esc(x.c.name)}</td><td>${esc(x.task.service)}</td><td>${x.g ? esc(x.g.service) + ' · ' + agrDesc(x.g) : '<span style="color:var(--warn)">ny enkeltopgave</span>'}</td><td>${kr(x.price || 0)}</td><td>${x.action === 'skip' ? esc(x.reason) : ''}</td></tr>`).join('')}</table></div>
      <div class="row" style="margin-top:10px"><button class="pri" data-act="sheetApply" ${db.customers.length ? '' : 'disabled'}>Læg ${cnt('visit') + cnt('oneoff')} besøg ind</button><button data-act="impCancel">Annuller</button></div></div>`;
  }
  if (st?.skviz && (st.stams.length || st.overviews?.length || !st.sheets?.length)) {
    const plan = SD.buildSkvizPlan(st.stams, st.gdprMap, db, { today: todayIso() }); if (st.overviews?.length) SD.addRouteOverviews(plan, st.overviews, db, { today: todayIso() }); st.plan = plan;
    const nAgr = plan.customers.reduce((s, c) => s + c.addresses[0].agreements.length, 0);
    html += `<div class="card"><h2>Filer</h2><table>${st.stams.length ? '' : '<tr><td class="mute small">Ingen stamdata-PDF – kunder fra ruteoversigter får ikke kundenr. og næste dato</td></tr>'}<tr><th>Stamdata-PDF</th><th>Kunder</th><th>Rute for kunderne i filen</th><th></th></tr>${st.stams.map((f, i) => `<tr><td>${esc(f.fileName)}</td><td>${f.customers.length}</td>
      <td><select data-stroute="${i}"><option value="">Ingen – tildel senere</option>${db.routes.map((r) => `<option value="${r.id}" ${r.id === f.routeId ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}<option value="__new">+ Opret ny rute …</option></select></td><td><button data-act="stRemove" data-i="${i}">Fjern</button></td></tr>`).join('')}</table>
      ${st.overviews?.length ? `<table style="margin-top:8px"><tr><th>Ruteoversigt</th><th>Kunder</th><th>Fundet i stamdata</th><th>Rute i appen</th></tr>${st.overviews.map((o, i) => { const nr = plan.newRoutes?.find((x) => x.name === o.routeName);
      return `<tr><td>${esc(o.routeName || o.fileName)}</td><td>${o.rows.length}</td><td>${nr ? nr.matched : '–'}</td><td>${nr ? `<span class="pill">ny</span> hver ${nr.intervalWeeks}. uge · næste ${nr.anchorDate ? fmt(nr.anchorDate) + ' ' + nr.anchorDate.slice(0, 4) : '<span style="color:var(--warn)">ukendt</span>'}` : '<span class="pill ok">findes</span>'} <button data-act="ovRemove" data-i="${i}">Fjern</button></td></tr>`; }).join('')}</table>` : ''}
      <p class="small">GDPR-udtræk: ${st.gdprMap ? `<b>${Object.keys(st.gdprMap).length} kunder</b> (${esc(st.gdprName)})` : '<span class="mute">ikke tilføjet – valgfrit</span>'}</p></div>
    <div class="card"><h2>Forhåndsvisning</h2>${plan.newRoutes?.length || plan.routeUpdates?.length ? `${plan.routeStats ? `<p>Rutekunder fundet i stamdata: <b>${plan.routeStats.matched}</b> af ${plan.routeStats.rows}${plan.routeStats.rows - plan.routeStats.matched ? ` <span class="small mute">(resten oprettes som nye kunder uden kundenr. – se advarsler)</span>` : ''}</p>` : ''}<p><b>${plan.newRoutes.length}</b> nye ruter${plan.resetRoutes?.length ? ` · <b>${plan.resetRoutes.length}</b> tomme ruter får rytme og dato` : ''} · <b>${plan.routeUpdates.length}</b> eksisterende kunder får rute og rækkefølge</p>` : ''}<p><b>${plan.customers.length}</b> nye kunder · <b>${nAgr}</b> aftaler${plan.skipped ? ` · ${plan.skipped} slettede sprunget over` : ''}</p>
      ${plan.duplicates.length ? `<div class="warnbox">${plan.duplicates.length} findes allerede (samme kundenr.) og springes over. <label><input type="checkbox" id="impDup" ${st.includeDup ? 'checked' : ''}> Importér dem alligevel</label></div>` : ''}
      ${plan.issues.length ? `<details ${plan.errors ? 'open' : ''}><summary>${plan.errors} fejl, ${plan.issues.length - plan.errors} advarsler</summary><table>${[...plan.issues].sort((a, b) => !!a.warn - !!b.warn).slice(0, 400).map((i) => `<tr class="small"><td>${esc(i.line)}</td><td style="color:var(${i.warn ? '--warn' : '--bad'})">${esc(i.msg)}</td></tr>`).join('')}</table></details>` : '<p class="pill ok">Ingen problemer fundet</p>'}
      <div style="max-height:420px;overflow:auto;margin-top:10px"><table><tr><th>Kundenr.</th><th>Navn</th><th>Adresse</th><th>Tlf.</th><th>Husk hver gang</th><th>Aftaler</th><th>Faktura</th></tr>${plan.customers.slice(0, 600).map((c) => `<tr class="small" style="${c.dupeOf ? 'opacity:.5' : ''}"><td>${esc(c.extId || '–')}${c.routeNr ? `<div class="mute">nr. ${c.routeNr}</div>` : ''}</td><td>${esc(c.name)}</td><td>${esc(c.addresses[0].street)}</td><td>${esc(c.phone)}</td><td>${esc(c.addresses[0].access)}</td>
        <td>${c.addresses[0].agreements.map((g) => `${esc(g.service)} · ${kr(g.price)} · ${agrDesc(g)}${g.intervalWeeks ? ' · ' + (g.anchorDate ? fmt(g.anchorDate) : 'rutens næste dato') : ''} · ${g.durationMin} min${g.routeId ? ' · ' + esc(route(g.routeId)?.name) : g.routeRef?.startsWith('new:') ? ' · ' + esc(g.routeRef.slice(4)) + ' (ny)' : ''}`).join('<br>') || '<span class="mute">–</span>'}</td><td>${esc(INVTYPE[c.extra.invoiceType])}${c.paymentMethod === 'kontant' ? ' 💰' : ''}</td></tr>`).join('')}</table></div>
      <div class="row" style="margin-top:10px"><button class="pri" data-act="impApply">Importér</button><button data-act="impCancel">Annuller</button></div></div>`;
  } else if (st?.gdpr) {
    const plan = G.buildGdprPlan(st.files, db, { today: todayIso() }); st.plan = plan; st.updates = G.gdprUpdates(plan, db);
    const newOnes = plan.customers.filter((c) => !c.dupeOf).length;
    if (db.customers.length) html += `<div class="card"><h2>Opdatér eksisterende kunder</h2><p><b>${st.updates.length}</b> af dine kunder får oplysninger fra GDPR-udtrækket (fakturatype, EAN, SMS før/efter, ring før, kontant, kort-koordinater, manglende tlf./e-mail). Navn, adresse, aftaler og ruter røres ikke.</p>
      <p class="small">${newOnes ? `<label><input type="checkbox" id="impNew" ${st.includeNew ? 'checked' : ''}> Opret også ${newOnes} kunder, der ikke findes i appen</label>` : 'Alle kunder i udtrækket findes allerede i appen.'}</p>
      <div class="row"><button class="pri" data-act="gdprUpdate">Opdatér ${st.updates.length} kunder${st.includeNew && newOnes ? ` + opret ${newOnes}` : ''}</button><button data-act="impCancel">Annuller</button></div></div>`;
    const nAgr = plan.customers.reduce((s, c) => s + c.addresses[0].agreements.length, 0); const noAgr = plan.customers.filter((c) => !c.addresses[0].agreements.length).length;
    html += `<div class="card"><h2>Forhåndsvisning – ${esc(st.fileName)}</h2>
      <p><b>${plan.customers.length}</b> kunder · <b>${nAgr}</b> aftaler${noAgr ? ` · <span style="color:var(--warn)">${noAgr} uden aftale</span>` : ''}${plan.skipped ? ` · ${plan.skipped} slettede sprunget over` : ''}</p>
      ${plan.unmatchedRoutes.size ? `<div class="warnbox">${plan.unmatchedRoutes.size} ruter findes ikke i appen: ${[...plan.unmatchedRoutes.keys()].slice(0, 30).map(esc).join(', ')} <button data-act="impMakeRoutes">Opret dem</button></div>` : ''}
      ${plan.duplicates.length ? `<div class="warnbox">${plan.duplicates.length} findes allerede (samme kundenr./telefon) og springes over. <label><input type="checkbox" id="impDup" ${st.includeDup ? 'checked' : ''}> Importér dem alligevel</label></div>` : ''}
      <details><summary>Teknisk: felter i data.json (til tilpasning af importen)</summary><p class="small">Aftaler fundet under: <code>${[...plan.agreementPaths].map(esc).join(', ') || 'ingen'}</code></p>
        <p class="small">Ukendte felter (bruges ikke endnu): ${[...plan.unknownKeys.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `<code>${esc(k)}</code> (${n})`).join(', ') || 'ingen'}</p></details>
      ${plan.issues.length ? `<details><summary>${plan.errors} fejl, ${plan.issues.length - plan.errors} advarsler</summary><table>${plan.issues.slice(0, 300).map((i) => `<tr class="small"><td>${esc(i.line)}</td><td style="color:var(${i.warn ? '--warn' : '--bad'})">${esc(i.msg)}</td></tr>`).join('')}</table></details>` : ''}
      <div style="max-height:380px;overflow:auto;margin-top:10px"><table><tr><th>Kundenr.</th><th>Navn</th><th>Adresse</th><th>Tlf.</th><th>Aftaler</th><th>Faktura</th></tr>${plan.customers.slice(0, 500).map((c) => `<tr class="small" style="${c.dupeOf ? 'opacity:.5' : ''}"><td>${esc(c.extId)}</td><td>${esc(c.name)}</td><td>${esc(c.addresses[0].street)}</td><td>${esc(c.phone)}</td>
        <td>${c.addresses[0].agreements.map((g) => `${esc(g.service)} · ${kr(g.price)} · ${agrDesc(g)}${g.routeRaw ? ' · ' + esc(g.routeRaw) : ''}${g.intervalWeeks ? ' · ' + fmt(g.anchorDate) : ''}`).join('<br>') || '<span class="mute">–</span>'}</td><td>${esc(INVTYPE[c.extra.invoiceType])}${c.paymentMethod === 'kontant' ? ' 💰' : ''}</td></tr>`).join('')}</table></div>
      <div class="row" style="margin-top:10px"><button class="pri" data-act="impApply">Importér ${plan.customers.filter((c) => st.includeDup || !c.dupeOf).length} kunder</button><button data-act="impCancel">Annuller</button></div></div>`;
  } else if (st && !st.skviz) {
    const p = st.parsed;
    html += `<div class="card"><h2>Kolonner i ${esc(st.fileName)} (${p.rows.length} rækker)</h2><div class="grid">${Object.entries(I.FIELDS).map(([f, label]) => `<label><span>${esc(label)}</span><select data-map="${f}"><option value="">– ikke i filen –</option>${p.headers.map((h, i) => `<option value="${i}" ${st.mapping[f] === i ? 'selected' : ''}>${esc(h)}</option>`).join('')}</select></label>`).join('')}</div>
      <label><span>Standardrute for kunder uden rute</span><select id="impRoute">${db.routes.map((r) => `<option value="${r.id}" ${st.route === r.id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></label></div>`;
    const plan = I.buildImportPlan(p, st.mapping, db, { defaultRouteId: st.route || db.routes[0].id, today: todayIso() }); st.plan = plan;
    const nAgr = plan.customers.reduce((s, c) => s + c.addresses.reduce((t, a) => t + a.agreements.length, 0), 0);
    html += `<div class="card"><h2>Forhåndsvisning</h2>
      <p><b>${plan.customers.length}</b> kunder · <b>${plan.customers.reduce((s, c) => s + c.addresses.length, 0)}</b> adresser · <b>${nAgr}</b> aftaler${plan.skipped ? ` · ${plan.skipped} tomme rækker sprunget over` : ''}</p>
      ${plan.duplicates.length ? `<div class="warnbox">${plan.duplicates.length} findes allerede (samme kundenr./telefon) og springes over: ${plan.duplicates.slice(0, 8).map((d) => esc(d.name)).join(', ')}${plan.duplicates.length > 8 ? ' …' : ''}<br><label><input type="checkbox" id="impDup" ${st.includeDup ? 'checked' : ''}> Importér dem alligevel</label></div>` : ''}
      ${plan.issues.length ? `<details ${plan.errors ? 'open' : ''}><summary>${plan.errors} fejl, ${plan.issues.length - plan.errors} advarsler</summary><table>${plan.issues.slice(0, 200).map((i) => `<tr class="small"><td>Linje ${i.line}</td><td style="color:var(${i.warn ? '--warn' : '--bad'})">${esc(i.msg)}</td></tr>`).join('')}</table></details>` : '<p class="pill ok">Ingen problemer fundet</p>'}
      <div style="max-height:360px;overflow:auto;margin-top:10px"><table><tr><th>Navn</th><th>Telefon</th><th>Adresse</th><th>Aftale</th><th>Betaling</th></tr>${plan.customers.slice(0, 300).map((c) => c.addresses.map((a, j) => `<tr class="small" style="${c.dupeOf ? 'opacity:.5' : ''}"><td>${j ? '' : esc(c.name)}</td><td>${j ? '' : esc(c.phone)}</td><td>${esc(a.street)}</td><td>${a.agreements.map((g) => `${esc(g.service)} · ${g.price ? kr(g.price) : '<span style="color:var(--warn)">pris mangler</span>'} · ${agrDesc(g)}${g.intervalWeeks ? ' · fra ' + fmt(g.anchorDate) : ''}`).join('<br>') || '<span class="mute">ingen</span>'}</td><td>${j ? '' : PAY[c.paymentMethod]}</td></tr>`).join('')).join('')}</table></div>
      <div class="row" style="margin-top:10px"><button class="pri" data-act="impApply" ${plan.errors ? '' : ''}>Importér ${plan.customers.filter((c) => st.includeDup || !c.dupeOf).length} kunder</button><button data-act="impCancel">Annuller</button>${plan.errors ? '<span class="small" style="color:var(--bad)">Rækker med fejl importeres med de felter der kunne læses – ret gerne filen først.</span>' : ''}</div></div>`;
  }
  if (batches.length) html += `<div class="card"><h2>Tidligere importer</h2><table>${batches.map((b) => `<tr><td>${fmtTs(b.at)}</td><td>${b.counts.customers} kunder · ${b.counts.agreements} aftaler · ${b.counts.visits} besøg${b.issues?.length ? ` · <a href="#" data-act="showIssues" data-id="${b.batchId}">${b.issues.filter((i) => !i.done).length} advarsler</a>` : ''}</td><td>${b.rolledBack ? '<span class="pill">fortrudt</span>' : `<button class="bad" data-act="impUndo" data-id="${b.batchId}">Fortryd</button>`}</td></tr>`).join('')}</table></div>`;
  $view.innerHTML = html;
  document.getElementById('impFile').onchange = async (e) => { const f = e.target.files[0]; if (!f) return;
    try { toast('Læser fil …'); const parsed = await readTable(f); if (!parsed.headers.length) throw new Error('Filen er tom'); ui.imp = { fileName: f.name, parsed, mapping: I.guessMapping(parsed.headers), route: db.routes[0].id }; render(); } catch (err) { toast(err.message); } };
  const loadGdpr = async (files, fileName) => { if (!files.length) throw new Error('Ingen data.json fundet – er det SkvizBiz\' GDPR-udtræk?'); ui.imp = { gdpr: true, fileName, files }; toast(`${files.length} kunder læst`); render(); };
  document.getElementById('impStam').onchange = async (e) => { const fs = [...e.target.files]; if (!fs.length) return;
    try { toast('Læser PDF …'); let cur = ui.imp?.skviz ? ui.imp : { skviz: true, stams: [], gdprMap: null };
      if (ui.imp?.gdpr) { const map = {}; for (const x of ui.imp.files) { try { const o = G.normalize(JSON.parse(x.json)); if (o.number != null) map[String(o.number).padStart(8, '0')] = o; } catch {} } cur.gdprMap = map; cur.gdprName = ui.imp.fileName; }
      cur.overviews ||= [];
      for (const f of fs) { const items = await pdfItems(f);
        if (RS.isRouteSheet(items)) { const sh = RS.parseRouteSheetItems(items); cur.sheets ||= []; cur.sheets = cur.sheets.filter((x) => !(x.date === sh.date && x.routeName === sh.routeName)); cur.sheets.push({ ...sh, fileName: f.name, targetDate: sh.date }); continue; }
        if (SD.isRouteOverview(items)) { const ov = SD.parseRouteOverviewItems(items); cur.overviews = cur.overviews.filter((o) => o.routeName !== ov.routeName); cur.overviews.push({ ...ov, fileName: f.name }); continue; }
        if (!isStamdata(items)) throw new Error(`${f.name} ligner hverken en stamdata-PDF eller en ruteoversigt fra SkvizBiz`); const customers = SD.parseStamdataItems(items);
        const guess = db.routes.find((r) => f.name.toLowerCase().includes(r.name.toLowerCase())); cur.stams.push({ fileName: f.name, routeId: guess?.id || '', customers }); }
      ui.imp = cur; toast(`${cur.stams.reduce((s, x) => s + x.customers.length, 0)} kunder i stamdata · ${cur.overviews.length} ruteoversigter${cur.sheets?.length ? ` · ${cur.sheets.length} rutesedler` : ''}`); render(); } catch (err) { toast(err.message); } };
  $view.querySelectorAll('[data-stroute]').forEach((sl) => (sl.onchange = () => { const f = st.stams[+sl.dataset.stroute];
    if (sl.value === '__new') { const name = prompt('Navn på ny rute (som i SkvizBiz):', f.fileName.replace(/\.pdf$/i, '')); if (!name) return render(); const r = { id: S.uid('r'), name: name.trim(), employeeId: db.employees[0].id, intervalWeeks: 4, anchorDate: D.nextWorkday(todayIso()) };
      const firstAg = f.customers.flatMap((c) => c.agreements).map((a) => I.parseDate(a.next)).filter((d) => d && !Number.isNaN(d)).sort()[0]; if (firstAg) r.anchorDate = firstAg;
      db.routes.push(r); f.routeId = r.id; S.audit(db, ui.user.id, 'route.create', r.id, { name: r.name }); toast(`Rute "${r.name}" oprettet – ret rytme/medarbejder under Admin`); }
    else f.routeId = sl.value; render(); }));
  document.getElementById('impZip').onchange = async (e) => { const f = e.target.files[0]; if (!f) return;
    try { toast('Læser zip …'); const ents = await G.unzip(await f.arrayBuffer(), (n) => /(^|\/)data\.json$/i.test(n));
      if (ui.imp?.skviz) { const map = {}; for (const x of ents) { try { const o = G.normalize(JSON.parse(new TextDecoder('utf-8').decode(x.bytes))); if (o.number != null) map[String(o.number).padStart(8, '0')] = o; } catch {} } ui.imp.gdprMap = map; ui.imp.gdprName = f.name; toast(`GDPR: ${Object.keys(map).length} kunder koblet på`); return render(); }
      await loadGdpr(ents.map((x) => ({ name: x.name.split('/').slice(-2, -1)[0] || x.name, json: new TextDecoder('utf-8').decode(x.bytes) })), f.name); } catch (err) { toast(err.message); } };
  document.getElementById('impDir').onchange = async (e) => { const fs = [...e.target.files].filter((f) => /^data\.json$/i.test(f.name));
    try { await loadGdpr(await Promise.all(fs.map(async (f) => ({ name: (f.webkitRelativePath || f.name).split('/').slice(-2, -1)[0] || f.name, json: await f.text() }))), 'mappe'); } catch (err) { toast(err.message); } };
  $view.querySelectorAll('[data-map]').forEach((sl) => (sl.onchange = () => { if (sl.value === '') delete st.mapping[sl.dataset.map]; else st.mapping[sl.dataset.map] = +sl.value; render(); }));
  const ir = document.getElementById('impRoute'); if (ir) ir.onchange = () => { st.route = ir.value; render(); };
  $view.querySelectorAll('[data-sheetdate]').forEach((x) => (x.onchange = () => { if (x.value) { st.sheets[+x.dataset.sheetdate].targetDate = x.value; render(); } }));
  const nw = document.getElementById('impNew'); if (nw) nw.onchange = () => { st.includeNew = nw.checked; render(); };
  const dp = document.getElementById('impDup'); if (dp) dp.onchange = () => { st.includeDup = dp.checked; render(); };
}

/* ---------------- Admin ---------------- */
function admin() {
  const t = todayIso(); const mon = ui.comMonth || t.slice(0, 7); const from = mon + '-01'; const to = D.addDays(D.addDays(from, 32).slice(0, 7) + '-01', -1);
  const rates = Object.fromEntries(db.employees.map((e) => [e.id, e.commissionRate ?? db.settings.commissionRate]));
  const com = D.commission(db.visits, { rates, from, to, inclVat: !!db.settings.commissionInclVat });
  ui._com = { com, mon };
  const perRoute = db.routes.map((r) => { const vs = db.visits.filter((v) => v.routeId === r.id && D.isBillable(v) && v.completion?.at.slice(0, 10) >= from && v.completion?.at.slice(0, 10) <= to); return [r, vs.length, vs.reduce((s, v) => s + D.visitTotal(v), 0)]; });
  $view.innerHTML = `<div class="grid">
    <div class="card wide2"><div class="row"><h2 class="sp">Provision</h2><input type="month" id="comMonth" value="${mon}"></div>
      <table class="stack"><tr><th>Medarbejder</th><th>Sats %</th><th>Besøg</th><th>Grundlag</th><th>Provision</th></tr>${db.employees.map((e) => { const x = com[e.id] || { visits: 0, base: 0, commission: 0 };
        return `<tr><td>${esc(e.name)}</td><td><input type="number" min="0" max="100" step="0.5" data-rate="${e.id}" value="${Math.round(rates[e.id] * 1000) / 10}" style="width:70px"></td><td>${x.visits}</td><td>${kr(x.base)}</td><td><b>${kr(x.commission)}</b></td></tr>`; }).join('')}</table>
      <label class="small"><input type="checkbox" id="comVat" ${db.settings.commissionInclVat ? 'checked' : ''}> Beregn af beløb inkl. moms</label>
      <div class="row" style="margin-top:8px"><button data-act="comCsv">Eksportér løngrundlag (CSV)</button></div>
      <p class="small mute">Grundlag: udførte/delvist udførte besøg i måneden (udførelsesdato), ekskl. moms. Feriepenge mv. beregnes i lønsystemet. Rabatter/kreditnotaer trækkes ikke fra endnu.</p></div>
    <div class="card"><h2>Omsætning pr. rute (${mon})</h2><table>${perRoute.map(([r, n, s]) => `<tr><td>${esc(r.name)}</td><td>${n}</td><td>${kr(s)}</td></tr>`).join('')}</table></div>
    <div class="card"><h2>Integrationer</h2>
      <div>e-conomic: ${ecoReal() ? '<span class="pill ok">Tilsluttet</span>' : '<span class="pill warn">Øve-udgave</span>'}</div><div>SMS: <span class="pill ok">Fra telefonens SMS-app (gratis)</span></div><div>Google Maps: <span class="pill ok">${db.settings.googleKey ? 'Køretider med nøgle' : 'Links (gratis)'}</span></div>
      <p class="small mute">e-conomic sættes op længere nede på siden.</p></div>
    <div class="card"><h2>Data & backup</h2><div class="row"><button data-act="backup">Download backup (JSON)</button><label class="btn">Gendan…<input type="file" id="restore" accept=".json" hidden></label><button data-act="planMore">Planlæg 6 mdr. frem</button><button class="bad" data-act="reset">Nulstil til testdata</button><button class="bad" data-act="wipe">Start tomt (til rigtige data)</button></div>
      <p class="small mute">Data gemmes på denne enhed (${KV.usingIdb() ? 'IndexedDB' : 'localStorage – begrænset plads'})${syncer ? ' og i den fælles database' : ''}. ${db.customers.length} kunder · ${db.visits.length} besøg · ${db.audit.length} logposter.</p></div>
  </div>
  ${!db.settings.printInvoices ? '' : `<div class="card"><h2>Firma (bruges på A4-fakturaer)</h2><div class="grid">${[['name', 'Firmanavn', 'Sindal Vinduespolering'], ['address', 'Adresse', 'Vej 1, 9870 Sindal'], ['cvr', 'CVR', ''], ['phone', 'Telefon', ''], ['email', 'E-mail', ''], ['bank', 'Bank reg. og konto', '1234 1234567'], ['mobilepay', 'MobilePay-nr.', '']].map(([k, l, ph]) => `<label><span>${l}</span><input data-firm="${k}" value="${esc(db.settings.firm?.[k] || '')}" placeholder="${ph}"></label>`).join('')}</div></div>`}
  <div class="card" id="cloudCard"></div>
  <div class="card" id="pushCard"></div>
  <div class="card" id="ecoCard"></div>
  <div class="card"><h2>Kørsel og Google Maps</h2>
    <div class="grid"><label><span>Firmaets startadresse (her starter og slutter dagen)</span><input id="stAddr" value="${esc(db.settings.start?.address || '')}" placeholder="Vej 1, 9870 Sindal"></label>
      <label><span>Koordinater for startadresse (valgfrit, "57.47, 10.21" – højreklik i Google Maps)</span><input id="stLL" value="${db.settings.start?.lat != null ? db.settings.start.lat + ', ' + db.settings.start.lng : ''}"></label>
      <label><span>Ekstra tid pr. adresse (min) – parkering, gå til døren, stige, betaling. Lægges oven i kundens tid i kalender, dagsrute, timeløn og ruteoptimering</span><input id="stopMin" type="number" min="0" max="30" step="1" value="${db.settings.stopMin || 0}" style="width:90px"></label>
      <label><span>Dagen starter (afgang fra startadressen). Bruges til ankomsttider og kundernes tidsrum</span><input id="dayStart" type="time" value="${D.clockText(dayStart()).padStart(5, '0')}"></label>
      <label><span>Google Maps API-nøgle (Routes API)</span><input id="gKey" type="password" value="${esc(db.settings.googleKey || '')}" placeholder="AIza…"></label></div>
    ${(() => { const miss = db.addresses.filter((a) => a.lat == null && !a.archived && a.street && db.customers.some((c) => c.id === a.customerId && !c.deleted)).length + (db.settings.start?.address && db.settings.start.lat == null ? 1 : 0);
      return `<div class="row" style="margin:6px 0"><span class="small">${miss ? `<b>${miss}</b> adresse${miss > 1 ? 'r' : ''} mangler koordinater (vises ikke på kort, skøn bliver forkert)` : '✓ Alle adresser har koordinater'}</span>${miss && db.settings.googleKey ? '<button data-act="geoMissing">📍 Hent koordinater fra Google</button>' : ''}</div>`; })()}
    <p class="small mute">Uden nøgle bruges et skøn (luftlinje × 1,3 ved 50 km/t). Med nøgle hentes rigtige køretider og optimal rækkefølge fra Google. Opret nøglen i Google Cloud, slå <b>Routes API</b> og <b>Places API (New)</b> (adresseforslag) til, og begræns nøglen til <b>${esc(location.host || 'dit domæne')}</b>. Google tager betaling pr. beregning efter en gratis kvote – priser SKAL VERIFICERES. Nøglen gemmes kun i denne browser.</p>${db.settings.googleKey ? '<div class="row"><button data-act="gCompare">📏 Google mod fugleflugt – mål dine næste 5 arbejdsdage</button><span class="small mute">ca. 15–30 Google-beregninger</span></div>' : ''}</div>
  <div class="card"><h2>Medarbejdere</h2>
    <table class="stack"><tr><th>Navn</th><th>Rolle</th><th>Provision %</th><th>Ruter</th><th></th></tr>${db.employees.filter((e) => !e.inactive).map((e) => `<tr><td><input data-ef="name" data-e="${e.id}" value="${esc(e.name)}"></td>
      <td><select data-ef="role" data-e="${e.id}"><option value="admin" ${e.role === 'admin' ? 'selected' : ''}>Ejer/admin</option><option value="medarbejder" ${e.role !== 'admin' ? 'selected' : ''}>Medarbejder</option></select></td>
      <td><input type="number" min="0" max="100" step="0.5" data-ef="commissionRate" data-e="${e.id}" value="${Math.round((e.commissionRate ?? db.settings.commissionRate) * 1000) / 10}" style="width:70px"></td>
      <td class="small">${db.routes.filter((r) => r.employeeId === e.id).map((r) => esc(r.name)).join(', ') || '–'}</td><td style="white-space:nowrap"><button class="small" data-act="empEdit" data-id="${e.id}">Detaljer</button> <button class="bad" data-act="empDel" data-id="${e.id}">Fjern</button>${e.danlonNo || e.phone ? `<div class="small mute">${[e.danlonNo ? 'Danløn-nr. ' + esc(e.danlonNo) : '', esc(e.phone || '')].filter(Boolean).join(' · ')}</div>` : ''}</td></tr>`).join('')}</table>
    <button data-act="empAdd" style="margin-top:8px">+ Medarbejder</button>
    <p class="small mute">${syncer ? 'Medarbejdere logger ind med deres egen bruger og ser' : 'Appen kører kun på denne enhed, så brugeren vælges i topbjælken. Medarbejdere ser'} kun egne ruter og ingen økonomi.</p></div>
  <div class="card"><div class="row"><h2 class="sp">Prisregulering</h2><button data-act="priceAdj">💰 Regulér priser …</button></div><p class="small mute">Hæv eller sænk prisen på alle aftaler, en kundegruppe eller en rute fra en bestemt dato – med forhåndsvisning og SMS til kunderne.</p></div>
  <div class="card"><div class="row"><h2 class="sp">Ruter</h2><label class="small">Standard-medarbejder <select id="defEmp">${db.employees.filter((x) => !x.inactive).map((e) => `<option value="${e.id}" ${e.id === defaultEmp() ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select></label><button class="small" data-act="defEmpAll">Sæt på alle ruter</button></div>
    <table class="stack"><tr><th>Navn</th><th title="Fri rute: udføres af en anden (fx Tagrenderens) – påvirkes ikke af optimering, udjævning af fulde dage, helligdagsflytning, ruteopbygning eller dagens længde; datoerne sættes helt frit">Fri</th><th>Medarbejder</th><th>Hver … uge</th><th>Næste dato</th></tr>${db.routes.map((r) => `<tr><td><input data-rf="name" data-r="${r.id}" value="${esc(r.name)}"></td><td><input type="checkbox" data-rfree="${r.id}" ${S.freeRoute(r) ? 'checked' : ''}></td><td><select data-rf="employeeId" data-r="${r.id}">${db.employees.filter((x) => !x.inactive).map((e) => `<option value="${e.id}" ${e.id === r.employeeId ? 'selected' : ''}>${esc(e.name)}</option>`).join('')}</select></td>
      <td><input type="number" min="1" max="52" data-rf="intervalWeeks" data-r="${r.id}" value="${r.intervalWeeks}" style="width:70px"></td><td><input type="date" data-rf="anchorDate" data-r="${r.id}" value="${D.nextRouteDate(r, todayIso())}"></td></tr>`).join('')}</table>
    <div class="row" style="margin-top:8px"><button data-act="showCheck">Datakontrol</button><button data-act="phraseFind">Find og fjern tekst …</button><button data-act="addRoute">+ Rute</button><button data-act="delEmptyRoutes">Slet ruter uden kunder</button><button data-act="recalcRoutes">Genberegn rytme og dato ud fra kunderne</button></div>
    <p class="small mute">Ændring af rutens dato/rytme flytter ikke eksisterende besøg automatisk – brug Kalender (flyt/forskyd) eller ret aftalerne.</p></div>
  <div class="card"><h2>SMS-skabeloner</h2>${((db.templates.paamindelse ||= DEFAULT_TEMPLATES.paamindelse), Object.entries(db.templates)).map(([k, v]) => `<label><span>${esc(k)} – felter: ${k === 'paamindelse' ? '{navn} {fakturanr} {beloeb} {forfald}' : '{navn} {dato} {tid} {nydato}'}</span><textarea data-tpl="${k}">${esc(v)}</textarea></label>`).join('')}</div>
  <div class="card"><h2>Lukkedage (ferie mv.)</h2><label class="small"><input type="checkbox" id="holShift" ${db.settings.holidayShift !== false ? 'checked' : ''}> <b>Helligdage og lukkedage rykker hele planen</b> – hver lukket hverdag rykker alt efter den én dag frem (anbefalet). Ellers flyttes besøgene til næste hverdag, så den dag bliver dobbelt.</label><p class="small mute">Helligdage beregnes automatisk. Besøg, du selv har flyttet, røres ikke.</p>
    <label class="small"><input type="checkbox" id="levelDays" ${db.settings.levelDays !== false ? 'checked' : ''}> <b>Fulde dage rykker planen</b> – er dagen over <input type="number" id="maxDayH" value="${Number(db.settings.maxDayH) || 9}" step="0.5" min="5" max="12" style="width:60px"> t (arbejde + kørsel), rykkes slutningen af turen til næste arbejdsdag; den dag kører først resten og derefter sin egen rute, og planen skubbes, til den har indhentet sig selv. Kunderne beholder deres rytme. Gælder fra <input type="date" id="levelStart" value="${esc(db.settings.levelStart || '')}"> (før det kører planen, som den er); i dag og næste arbejdsdag ligger altid fast.</label>
    <div class="row"><input type="date" id="cd"><button data-act="addClosed">Tilføj</button></div><div class="small">${db.closedDays.map((d) => `<span class="pill">${d} <a href="#" data-act="rmClosed" data-d="${d}">×</a></span>`).join(' ')}</div></div>
  <div class="card"><h2>Auditlog</h2><div style="max-height:320px;overflow:auto"><table><tr><th>Tid</th><th>Bruger</th><th>Handling</th><th>Ref</th></tr>${db.audit.slice(0, 200).map((a) => `<tr class="small"><td>${fmtTs(a.at)}</td><td>${esc(userName(a.by))}</td><td>${esc(a.action)}</td><td class="mute">${esc(a.ref)} ${esc(JSON.stringify(a.detail).slice(0, 80))}</td></tr>`).join('')}</table></div></div>`;
  document.getElementById('comMonth').onchange = (e) => { ui.comMonth = e.target.value; render(); };
  document.getElementById('comVat').onchange = (e) => { db.settings.commissionInclVat = e.target.checked; S.audit(db, ui.user.id, 'commission.vat', '-', { inclVat: e.target.checked }); render(); };
  $view.querySelectorAll('[data-rate]').forEach((i) => (i.onchange = () => { const v = Number(i.value); if (!(v >= 0 && v <= 100)) return toast('Ugyldig sats'); const e = emp(i.dataset.rate); e.commissionRate = v / 100; S.audit(db, ui.user.id, 'commission.rate', e.id, { rate: v }); render(); }));
  cloudCard(); ecoCard(); pushCard();
  $view.querySelectorAll('[data-firm]').forEach((x) => (x.onchange = () => { db.settings.firm ||= {}; db.settings.firm[x.dataset.firm] = x.value.trim(); save(); toast('Gemt'); }));
  const saveStart = () => { const ll = (document.getElementById('stLL').value.match(/(-?\d+(?:[.,]\d+)?)\s*[,; ]\s*(-?\d+(?:[.,]\d+)?)/) || []);
    db.settings.start = { address: document.getElementById('stAddr').value.trim(), lat: ll[1] ? +ll[1].replace(',', '.') : null, lng: ll[2] ? +ll[2].replace(',', '.') : null }; save(); toast('Startadresse gemt'); };
  document.getElementById('defEmp').onchange = (e) => { db.settings.defaultEmployeeId = e.target.value; save(); toast('Standard-medarbejder gemt'); };
  document.getElementById('levelDays').onchange = (e) => { db.settings.levelDays = e.target.checked; S.audit(db, ui.user.id, 'calendar.level', e.target.checked ? 'on' : 'off'); render(); toast(e.target.checked ? 'Fulde dage rykker nu planen' : 'Fulde dage rykkes ikke længere'); };
  document.getElementById('levelStart').onchange = (e) => { db.settings.levelStart = e.target.value || null; S.audit(db, ui.user.id, 'calendar.levelStart', e.target.value || '-'); render(); toast(e.target.value ? `Fulde dage udjævnes fra ${fmt(e.target.value)}` : 'Fulde dage udjævnes fra i overmorgen'); };
  document.getElementById('maxDayH').onchange = (e) => { const h = Math.min(12, Math.max(5, Number(e.target.value) || 9)); db.settings.maxDayH = h; if (ui.opt) ui.opt.maxH = h; S.audit(db, ui.user.id, 'calendar.maxDay', String(h)); render(); toast(`Længste dag: ${String(h).replace('.', ',')} t`); };
  document.getElementById('holShift').onchange = (e) => { db.settings.holidayShift = e.target.checked; if (e.target.checked) db.settings.holidayShiftFrom ||= todayIso(); S.audit(db, ui.user.id, 'holiday.shift', e.target.checked ? 'on' : 'off'); render(); toast(e.target.checked ? 'Helligdage rykker nu hele planen' : 'Besøg på helligdage flyttes til næste hverdag'); };
  document.getElementById('dayStart').onchange = (e) => { if (D.clockMin(e.target.value) == null) return; db.settings.dayStart = e.target.value; save(); toast('Starttidspunkt gemt'); };
  document.getElementById('stopMin').onchange = (e) => { db.settings.stopMin = Math.max(0, Math.min(30, Number(e.target.value) || 0)); save(); toast('Ekstra tid pr. adresse gemt'); };
  document.getElementById('stAddr').onchange = saveStart; document.getElementById('stLL').onchange = saveStart;
  document.getElementById('gKey').onchange = (e) => { db.settings.googleKey = e.target.value.trim(); S.audit(db, ui.user.id, 'settings.googleKey', '-', { set: !!db.settings.googleKey }); save(); toast(db.settings.googleKey ? 'Nøgle gemt' : 'Nøgle fjernet'); };
  $view.querySelectorAll('[data-ef]').forEach((el) => (el.onchange = () => { const e = emp(el.dataset.e); const f = el.dataset.ef;
    if (f === 'role' && el.value !== 'admin' && db.employees.filter((x) => !x.inactive && x.role === 'admin').length === 1 && e.role === 'admin') { toast('Der skal være mindst én admin'); return render(); }
    e[f] = f === 'commissionRate' ? Math.min(100, Math.max(0, +el.value || 0)) / 100 : el.value.trim(); S.audit(db, ui.user.id, 'employee.edit', e.id, { [f]: e[f] }); render(); }));
  $view.querySelectorAll('[data-rf]').forEach((el) => (el.onchange = () => { const r = route(el.dataset.r); const f = el.dataset.rf; r[f] = f === 'intervalWeeks' ? Math.max(1, +el.value || 1) : el.value; if (f === 'anchorDate') delete r.anchorUnknown; S.audit(db, ui.user.id, 'route.edit', r.id, { [f]: r[f] }); render(); }));
  $view.querySelectorAll('[data-rfree]').forEach((el) => (el.onchange = () => { const r = route(el.dataset.rfree); r.free = el.checked; if (ui.opt) el.checked ? ui.opt.ign.add(r.id) : ui.opt.ign.delete(r.id); S.audit(db, ui.user.id, 'route.free', r.id, { free: r.free }); save(); render(); toast(el.checked ? `${r.name}: fri rute – påvirkes ikke af andet` : `${r.name}: almindelig rute`); }));
  $view.querySelectorAll('[data-tpl]').forEach((t) => (t.onchange = () => { db.templates[t.dataset.tpl] = t.value; save(); toast('Skabelon gemt'); }));
  document.getElementById('restore').onchange = async (e) => { const f = e.target.files[0]; if (!f) return; try { const d = JSON.parse(await f.text()); if (!Array.isArray(d.customers) || !Array.isArray(d.visits)) throw new Error('Ugyldig backup'); const r = restoreBackup(db, d); const k = r.kept; const keep = [k.visits && `${k.visits} registrerede besøg`, k.invoices && `${k.invoices} fakturaer`, k.deleted && `${k.deleted} slettede kunder (forbliver slettet)`].filter(Boolean);
    if (!confirm(`Gendan ${d.customers.length} kunder${d.settings?.lastBackupAt ? ' fra ' + fmtTs(d.settings.lastBackupAt) : ''}?${syncer ? ' Det gælder alle enheder.' : ''}\n\nPlan, kunder, aftaler og priser går tilbage til backuppen. Kunder med ufaktureret arbejde beholder deres nuværende oplysninger.${keep.length ? `\n\nBeholdes, fordi det er sket siden: ${keep.join(', ')}.` : ''}`)) return;
    db = r.db; S.audit(db, ui.user.id, 'backup.restore', '-', { from: d.settings?.lastBackupAt || null, ...k }); await save(); location.reload(); } catch (err) { toast(err.message); } };
}

/* ---------------- Dialog-hjælper ---------------- */
function openDlg(html, onSubmit, closeLabel = 'Annuller') {
  const dlg = document.getElementById('dlg'), body = document.getElementById('dlgBody'); body.oninput = null;
  body.innerHTML = html + `<div class="row" style="margin-top:14px"><span class="sp"></span><button value="cancel" formnovalidate>${closeLabel}</button>${onSubmit ? '<button class="pri" value="ok">Gem</button>' : ''}</div><p class="small" id="dlgErr" style="color:var(--bad)"></p>`;
  let sending = false; // dobbelttryk på Gem, mens der ventes på nettet, må ikke gemme to gange
  body.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault(); if (sending) return; sending = true;
    const bare = [...body.querySelectorAll('input[data-addr]')].find((i) => i.offsetParent && i.value.trim() && i.value !== i.defaultValue && !PL.hasHouseNo(i.value));
    if (bare && !confirm(`"${bare.value.trim()}" har intet husnummer. Gem alligevel?`)) { document.getElementById('dlgErr').textContent = 'Tilføj husnummeret til adressen'; bare.focus(); sending = false; return; }
    const f = Object.fromEntries(new FormData(body)); body.querySelectorAll('input[type=checkbox]').forEach((c) => (f[c.name] = c.checked));
    try { const r = await onSubmit(f); if (typeof r === 'string') { document.getElementById('dlgErr').textContent = r; return; } if (r === false) return; dlg.close(); render(); }
    catch (err) { document.getElementById('dlgErr').textContent = err.message; }
    finally { sending = false; }
  };
  dlg.showModal(); wireAddr(body);
}

/* ---------------- Hændelser ---------------- */
document.addEventListener('click', async (e) => {
  const tab = e.target.closest('[data-tab]'); if (tab) { ui.tab = tab.dataset.tab; ui.customer = null; return render(); }
  const oi = e.target.closest('[data-optign]'); if (oi) { const o = optState(); const id = oi.dataset.optign; o.ign.has(id) ? o.ign.delete(id) : o.ign.add(id); o.res = null; o.P = null; o._wP = null; return render(); }
  const oe = e.target.closest('[data-optexcl]'); if (oe) { const o = optState(); const id = oe.dataset.optexcl; o.excl.has(id) ? o.excl.delete(id) : o.excl.add(id); o.res = null; o.P = null; o._wP = null; return render(); }
  const orr = e.target.closest('[data-optroute]'); if (orr) { const o = optState(); const k = orr.dataset.optroute; o.routeOff.has(k) ? o.routeOff.delete(k) : o.routeOff.add(k); o.busy = 'run'; render(); optCompute(o, true).catch((er) => { if (er.message !== 'stop') toast(er.message); }).finally(() => { o.busy = null; render(); }); return; }
  const om = e.target.closest('[data-optmove]'); if (om) { const o = optState(); o.off ||= new Set(); const k = om.dataset.optmove; o.off.has(k) ? o.off.delete(k) : o.off.add(k); return render(); }
  const os = e.target.closest('[data-osel]'); if (os) { ui.ordSel ||= new Set(); const id = os.dataset.osel; ui.ordSel.has(id) ? ui.ordSel.delete(id) : ui.ordSel.add(id); return render(); }
  const ks = e.target.closest('[data-ksel]'); if (ks) { ui.kSel ||= new Set(); const id = ks.dataset.ksel;
    if (id === '__all') { const all = (ui._kRows || []).every((x) => ui.kSel.has(x)); for (const x of ui._kRows || []) all ? ui.kSel.delete(x) : ui.kSel.add(x); }
    else ui.kSel.has(id) ? ui.kSel.delete(id) : ui.kSel.add(id); return render(); }
  const cu = e.target.closest('[data-cust]'); if (cu) { e.preventDefault(); document.getElementById('dlg').open && document.getElementById('dlg').close(); ui.tab = 'kunder'; ui.customer = cu.dataset.cust; return render(); }
  const vsl = (e.ctrlKey || e.metaKey || e.shiftKey) && e.target.closest('.vline[data-visit]');
  if (vsl) { e.preventDefault(); ui.visSel ||= new Set(); const id = vsl.dataset.visit; ui.visSel.has(id) ? ui.visSel.delete(id) : ui.visSel.add(id); return render(); }
  const rs = (e.ctrlKey || e.metaKey) && e.target.closest('.rblock[data-rsel]');
  if (rs) { e.preventDefault(); ui.calSel ||= new Set(); const k = rs.dataset.rsel; ui.calSel.has(k) ? ui.calSel.delete(k) : ui.calSel.add(k); return render(); }
  const blk = e.target.closest('.rblock[data-rsel]');
  if (blk && !isAdmin() && ui.tab === 'kalender') { const [, d] = blk.dataset.rsel.split('|'); ui.tab = 'mobil'; ui.day = d; ui._mobDayFor = ui.user.id; return render(); }
  if (blk && !e.target.closest('button, .vline, .grip') && (e.target === blk || e.target.closest('.rhead, .rmeta'))) { const [rid, d] = blk.dataset.rsel.split('|');
    if (window.innerWidth <= 820) return routeMenu(rid, d);
    ui.calPick = ui.calPick === blk.dataset.rsel ? null : blk.dataset.rsel; ui._rm = { rid, day: d }; ui.calDay = null; return render(); }
  const stb = e.target.closest('[data-st]');
  if (stb) { const id = stb.dataset.st, val = stb.dataset.v; const d = vdraft()[id] || {};
    if (ui.tab === 'mobil') return mobileStatus(id, val);
    vdraft()[id] = { ...d, result: d.result === val ? 'aaben' : val }; save(); return render(); }
  const odc = e.target.closest('[data-od]'); if (odc) { ui.odSel ||= new Set(); ui.odSel.has(odc.dataset.od) ? ui.odSel.delete(odc.dataset.od) : ui.odSel.add(odc.dataset.od); return render(); }
  const rmi = e.target.closest('[data-remi]'); if (rmi) { const x = ui._remList[+rmi.dataset.remi]; const at = new Date().toISOString();
    logManualSms(x.c, x.text, 'rem:' + x.ids.join(',') + ':' + at.slice(0, 10)); for (const id of x.ids) { const l = db.invoiceLinks.find((y) => y.id === id); if (l) (l.reminders ||= []).push({ at, by: ui.user.id }); }
    for (const id of x.ids) ui.odSel.delete(id); save(); rmi.textContent = '✓ Sendt'; rmi.classList.remove('pri'); return; }
  const sl = e.target.closest('[data-smsi]'); if (sl) { const x = ui._smsList[+sl.dataset.smsi]; logManualSms(x.c, x.text, x.varsel ? 'varsel:' + x.v.id : undefined); sl.textContent = '✓ Sendt'; sl.classList.remove('pri'); return; }
  const vs_ = e.target.closest('[data-varsel]'); if (vs_) { const v = db.visits.find((x) => x.id === vs_.dataset.varsel); const c = cust(v.customerId); logManualSms(c, vs_.dataset.text, 'varsel:' + v.id); setTimeout(render, 300); return; }
  const rmx = e.target.closest('[data-routemaster]'); if (rmx) { ui.tab = 'ruter'; ui.route = rmx.dataset.routemaster; ui.routeMaster = true; ui._ordFor = null; ui.ordSel = new Set(); return render(); }
  const rt = e.target.closest('[data-route]'); if (rt) { ui.routeMaster = false; document.getElementById('dlg').open && document.getElementById('dlg').close(); ui.tab = 'ruter'; ui.routeMode = 'fm'; if (rt.dataset.showmap) ui.hideRouteMap = false; ui.sel = new Set(); ui.route = rt.dataset.route; ui.day = rt.dataset.day || nextRouteDay(route(ui.route)) || todayIso(); return render(); }
  const ch = e.target.closest('.vline[data-visit]'); if (ch) return visitDialog(ch.dataset.visit);
  const b = e.target.closest('[data-act]'); if (!b) return;
  const id = b.dataset.id; const act = b.dataset.act;
  if (b.tagName === 'A') e.preventDefault();
  if (ECO_ACTS.has(act) && ecoReal() && S.economicLeftovers(db)) return alert('Der ligger data fra en tidligere e-conomic-opsætning. Ryd dem først under Admin → e-conomic. Intet er sendt.');
  try {
    switch (act) {
      case 'back': ui.customer = null; break;
      case 'optOpen': ui.kView = 'opt'; optLoadUndo(); break;
      case 'optRun': { const o = optState();
        if (db.settings.googleKey && !o.calib && !db.settings.driveFactor) { try { await optCalibrate(); } catch (er) { toast('Kalibrering mislykkedes: ' + er.message); } }
        o.busy = 'run'; o.stop = false; o.gStep = null; render();
        try { await optCompute(o, false);
          S.audit(db, ui.user.id, 'routes.optimize.proposal', '-', { routes: o.routeMoves.length, moves: o.res.moves.length, before: o.res.before.objective, after: o.res.after.objective }); }
        catch (er) { if (er.message !== 'stop') toast(er.message); } finally { o.busy = null; } break; }
      case 'optStop': { optState().stop = true; ui._optStop?.(); ui._optReject?.(new Error('stop')); toast('Beregningen er stoppet'); return; }
      case 'optAll': optState().off = new Set(); break;
      case 'payFromSet': { const v = document.getElementById('payFrom').value; if (!v) return toast('Vælg en dato'); db.settings.payrollFrom = v; S.audit(db, ui.user.id, 'payroll.from', v); break; }
      case 'paySettle': { const to = ui.payTo || todayIso(); S.settleExtras(db); const seen = S.payKey(db, to); const n = S.payrollPending(db, to).length;
        if (!confirm(`Afregn provision til og med ${fmt(to)} (${n} linjer)?\n\nBesøgene markeres som afregnet og kommer ikke med igen. Løngrundlaget hentes som CSV.`)) return;
        if (ui._paying) return; ui._paying = true; let r;
        try { if (!syncer && (dbKey !== KEY || (cloudConf() && db.settings.realData))) throw new Error('Lønnen afregnes i den fælles database. Log ind, og prøv igen. Intet er afregnet.'); r = syncer ? await S.settleShared(db, ui.user, to, { seen, sync: freshSync, claim: (run) => syncer.claim('payrun', run, (x) => x?.run === run.run) }) : S.settlePayroll(db, ui.user, to); await save(); }
        catch (er) { alert(er.message); return render(); } finally { ui._paying = false; }
        doSync(); runCsv(r); toast('Afregnet – løngrundlag hentet'); render(); return danlonDialog(r); }
      case 'payCsv': { const r = S.payrollRuns(db).find((x) => x.id === id); if (r) runCsv(r); return; }
      case 'odAll': ui.odSel = new Set(overdueLinks().map((l) => l.id)); break;
      case 'remindSel': return remindDialog();
      case 'rebuildRoutes': return rebuildDialog();
      case 'optWhy': optState().whyC = id; break;
      case 'optNone': { const o = optState(); o.off = new Set((o.res?.moves || []).map((m) => m.key)); break; }
      case 'optCalib': { const o = optState(); try { await optCalibrate(); } catch (er) { toast(er.message); } finally { o.busy = null; } break; }
      case 'optGcheck': { const o = optState(); const at = O.stopsByDate(o.P, o.res.moves.filter((m) => !o.off?.has(m.key))); const ds = [...at.keys()].filter((d) => d <= o.P.end).sort(); let days = 0; o.stop = false; // det valgte, da der blev trykket; ændres valget imens, tæller kun de dage, der stadig er ens
        try { for (let i = 0; i < ds.length; i += 8) { o.busy = `Google: dag ${i + 1} af ${ds.length} …`; render(); await Promise.all(ds.slice(i, i + 8).map((d) => optGoogleDay(at.get(d), () => days++))); } o.gInfo = { error: null, stopped: false }; }
        catch (er) { o.gInfo = { error: er.message, stopped: false }; } finally { o.busy = null; }
        if (days) S.audit(db, ui.user.id, 'google.routes', 'optimize', { days }); break; }
      case 'optApply': { const o = optState(); if (!o.res || o.applying) return; const sel = o.res.moves.filter((m) => !o.off?.has(m.key));
        if (!o.backupOk) return toast('Kontrollér backup først');
        const strip = ({ saMs, timeMs, seed, legs, legBias, init, lnsT0, ...x }) => JSON.stringify(x);
        const stale = () => strip(optOpts()) !== strip(o.wOpts) || o.fp !== O.problemHash(O.problemFor(db, o.wOpts, { routeShifts: o.wShifts }));
        const staleMsg = 'Kalenderen eller indstillingerne er ændret, siden forslaget blev beregnet (fx synk fra en anden enhed, et udført besøg, en ny fridag eller en anden maks.-dag).\n\nBeregn forslaget igen, før det gennemføres.';
        if (stale()) return alert(staleMsg);
        const fm = O.finalMoves(o.P, sel); const nR = o.routeMoves.filter((m) => !o.routeOff.has(m.key)).length;
        const nFix = fm.moves.filter((m) => m.realign && !m.shift).length; if (!confirm(`${o.free ? `Flyt ${fm.moves.length - nFix} kunder til nye dage permanent fra ${fmt(o.start)}?${nFix ? ` ${nFix} kunder bliver på deres næste dag, og deres senere besøg følger rytmen derfra.` : ''} Bagefter bygges nye ruter ud fra kalenderen.` : `Flyt ${nR} hele ruter og ${sel.length} enkeltkunder permanent (${fm.moves.length} kunder i alt) fra ${fmt(o.start)}?`}${o.gr && (o.gr.over || (o.gInfo && o.gr.missing)) ? `\n\n⚠️ ${[o.gr.over ? `${o.gr.over} ${o.gr.over === 1 ? 'dag' : 'dage'} over ${o.maxH} t med Googles køretider` : '', o.gr.missing ? `${o.gr.missing} ${o.gr.missing === 1 ? 'dag' : 'dage'} er ikke kontrolleret med Google` : ''].filter(Boolean).join(', og ')}.` : ''}\n\nDet kan fortrydes bagefter med "Fortryd optimering", og backup-filen kan altid gendannes.`)) return;
        // beskeden skal nå at blive vist, før kontrollen optager siden. Imens er Gennemfør låst, og det, der blev bekræftet, skal stadig være det valgte
        const resNow = o.res; const chosen = () => JSON.stringify([[...(o.off || [])].sort(), [...o.routeOff].sort()]); const chosenNow = chosen();
        toast('Kontrollerer hele kalenderen – det kan tage lidt tid …'); o.applying = true; try { await new Promise((r) => setTimeout(r, 60)); } finally { o.applying = false; }
        if (o.res !== resNow || chosen() !== chosenNow) return alert('Forslaget eller valgene blev ændret, mens kalenderen skulle kontrolleres. Intet er gennemført – tryk Gennemfør igen.');
        // tjek igen lige før (dialogerne kan have stået åbne); herfra ingen await mellem tjek, kapacitetskontrol, kopi og ændring
        if (stale()) return alert(staleMsg);
        // #107: kapacitetskontrollen kører LIGE FØR ændringen på de data, der er nu, og måler hele den færdige kalender
        // (helligdagsbånd + udjævning). Forslag, der giver en ny dag over 9 t eller gør en fuld dag værre, gennemføres ikke.
        const until = db.visits.reduce((m, v) => (v.plannedDate > m ? v.plannedDate : m), D.addDays(o.start, 180));
        const capMin = S.hardCapMin(o.maxH);
        const chk = S.optApplyCheck(db, ui.user, fm, { startIso: o.start, untilIso: until, todayIso: todayIso(), level: levelOpts(), measure: { start: startPoint(), factor: db.settings.driveFactor || 1, stopMin: Number(db.settings.stopMin) || 0, dayStart: dayStart(), isOther }, capMin });
        if (chk.violations.length && chk.violations.every((x) => x.window)) { // kun ventetiden mellem kundernes tidsrum bryder grænsen: fravælg de flytninger, der lægger kunder på de dage
          const on = new Set(chk.violations.flatMap((x) => x.agreementIds)), bad = sel.filter((m) => m.agreementIds.some((id) => on.has(id)));
          S.audit(db, ui.user.id, 'routes.optimize.refused', '-', { days: chk.violations.length, max: Math.max(...chk.violations.map((x) => x.total)) });
          const why = `Forslaget gennemføres ikke: kundernes tidsrum giver ventetid, så ${chk.violations.length} ${chk.violations.length === 1 ? 'dag' : 'dage'} kommer over ${D.hm(capMin)} fra start til slut:\n${chk.violations.slice(0, 8).map((x) => `${fmt(x.d)}: ${D.hm(x.total)}${x.wait ? `, heraf ${D.hm(x.wait)} ventetid` : ''}`).join('\n')}${chk.violations.length > 8 ? '\n…' : ''}\n\n`;
          if (!bad.length) return alert(why + 'Ingen af de valgte enkeltkunder ligger på de dage. Fravælg flytninger omkring dem, eller ret kundens tidsrum.');
          if (!confirm(why + `Fravælg de ${bad.length} ${bad.length === 1 ? 'flytning' : 'flytninger'}, der lægger kunder på de dage (${bad.slice(0, 6).map((m) => cust(m.customerId)?.name).join(', ')}${bad.length > 6 ? ' …' : ''})? Tryk derefter Gennemfør igen.`)) return;
          o.off ||= new Set(); for (const m of bad) o.off.add(m.key); render(); return toast(`${bad.length} ${bad.length === 1 ? 'flytning' : 'flytninger'} fravalgt. Intet er gennemført endnu.`);
        }
        if (chk.violations.length) {
          const ev = O.evaluate(o.P, sel); const blocks = O.capacity(o.P).map((bl) => ({ ...bl, drive: Object.entries(ev.perDate).filter(([d]) => d >= bl.from && d <= bl.to).reduce((s2, [, x]) => s2 + x.drive, 0) }));
          const full = blocks.filter((bl) => bl.work + bl.drive > Math.min(bl.cap, bl.days * capMin)); const ex = chk.violations.slice(0, 6).map((x) => `${fmt(x.d)} ${D.hm(x.total)}${x.base > capMin ? ` (i dag ${D.hm(x.base)})` : ''}`).join(', ');
          S.audit(db, ui.user.id, 'routes.optimize.refused', '-', { days: chk.violations.length, max: Math.max(...chk.violations.map((x) => x.total)) });
          return alert(`Forslaget gennemføres ikke: den færdige kalender (efter helligdagsflytning og udjævning) får ${chk.violations.length} dag(e) over ${D.hm(capMin)} eller gør en allerede fuld dag værre: ${ex}${chk.violations.length > 6 ? ' …' : ''}.\n\n`
            + (full.length ? `Der er mere arbejde end plads inden for reglerne i ${full.map((bl) => `${fmt(bl.from)}–${fmt(bl.to)}`).join(', ')} (se kapacitetstabellen). Muligheder: længere vindue, flere arbejdsdage (færre lukkedage), færre kunder i perioden – eller en bevidst beslutning om overtid, som ikke kan træffes her.`
              : 'Der burde være plads inden for reglerne. Beregn igen, gerne med længere tid.') + (chk.diag.length ? `\n\n(${chk.diag.length} dag(e) er over grænsen, uden at forslaget er skyld i det: de er fulde i forvejen.)` : ''));
        }
        // én opgave, der alene er over grænsen, må flyttes, men aldrig i stilhed
        if (chk.solo.length && !confirm(`⚠️ ${chk.solo.length} ${chk.solo.length === 1 ? 'dag bliver' : 'dage bliver'} over ${D.hm(capMin)}, fordi én opgave alene er så lang:\n${chk.solo.slice(0, 8).map((x) => `${fmt(x.d)}: ${cust(x.customerId)?.name}, ${D.hm(x.total)} (arbejde ${D.hm(x.work)}${x.total > x.work ? ` + kørsel ${D.hm(x.total - x.work)}` : ''})`).join('\n')}${chk.solo.length > 8 ? '\n…' : ''}\n\nDer ligger ikke andet arbejde på ${chk.solo.length === 1 ? 'dagen' : 'dagene'}, og ingen dag kan rumme opgaven inden for grænsen. Gennemfør alligevel?`)) return;
        // et tidsrum, der ikke nås, er et ønske: det siges, og Jim vælger selv. confirm er synkron, så data er stadig dem, der er kontrolleret
        if (chk.windows.length && !confirm(`⚠️ Kundernes tidsrum kan ikke nås på ${chk.windows.length} ${chk.windows.length === 1 ? 'dag' : 'dage'} efter forslaget:\n${chk.windows.slice(0, 8).map((x) => `${fmt(x.d)}: ${x.lates.map((l) => `${cust(l.customerId)?.name} ${D.hm(l.late)} for sent`).join(', ')}`).join('\n')}${chk.windows.length > 8 ? '\n…' : ''}\n\nGennemfør alligevel? Besøgene kan flyttes bagefter.`)) return;
        const before = optPlanCopy(); // kopi lige før ændringen (kontrollen ovenfor ændrer intet)
        const r = S.applyRouteMoves(db, ui.user, fm.moves, o.start, until, fm.routeAnchors);
        for (const d of new Set(fm.moves.flatMap((m) => [...m.fromDates, ...m.toDates]).map((x) => D.plannedFor(x, db.closedDays)))) if (db.dayPlans?.[d]) delete db.dayPlans[d];
        const delta = S.planDelta(before, db); // synkront lige efter ændringen – før enhver await (synk kan ikke nå at blande sig)
        o.res = null; o.backupOk = false; await optSaveOp('optimering', delta); // nulstilles før ventetiden, så et tryk mere ikke gør noget
        ui._google = {}; KV.set('vindue-gcache', {}).catch(() => {});
        toast(`${r.moved} kunder lagt på plads (${r.visits} besøg planlagt)`); render();
        // kunderne har stadig deres gamle rutenavn på de nye dage → byg ruter, så hver dag bliver én rute
        return rebuildDialog(true); }
      case 'optUndo': case 'optOrig': { const all = (await KV.get('vindue-optops')) || []; const ops = act === 'optUndo' ? all.slice(-1) : all; if (!ops.length) return toast('Intet at fortryde');
        if (!confirm(act === 'optUndo' ? `Fortryd ${ops[0].kind} ${fmtTs(ops[0].at)}?\n\nKun det, den selv ændrede (aftalernes datoer/ruter, planlagte besøg, ruter, dagsplaner), føres tilbage. Det der er ændret bagefter – udførte besøg, nye besøg og kunder, flyttede besøg, noter – bevares.`
          : `Fortryd alle ${ops.length} optimeringer/rutebygninger (tilbage til før ${fmtTs(ops[0].at)})?\n\nDe føres tilbage i omvendt rækkefølge, og kun det, de selv ændrede. Det der er ændret ind imellem og bagefter, bevares.`)) return;
        let r; try { r = S.undoOps(db, ui.user, ops, todayIso()); } catch (er) { return alert(er.message); }
        await save(); await KV.set('vindue-optops', all.slice(0, all.length - ops.length));
        if (r.conflicts.length) { const by = {}; for (const c of r.conflicts) by[c.kind] = (by[c.kind] || 0) + 1;
          alert(`Fortrudt. ${r.conflicts.length} ting var ændret bagefter og er bevaret, som de er: ${Object.entries(by).map(([k, n]) => `${n} ${k}`).join(', ')}.\n\nSe dem i kalenderen, hvis noget skal rettes i hånden.`); }
        location.reload(); return; }
      case 'collectDay': { const p = ui._collect?.[+b.dataset.i]; if (!p) return; const vs = p.parts.flatMap((q) => q.ids.map((x) => [x, q.to])); if (!confirm(`Saml ${fmt(p.date)} på ${p.parts.map((q) => fmt(q.to)).join(' og ')}? ${vs.length} besøg flyttes, kun denne gang.`)) return;
        try { (ui._collectUndo ||= []).push(S.collectShortDay(db, ui.user, p, collectOpts(optState()))); } catch (er) { toast(er.message); break; }
        ui._google = {}; save(); render(); toast(`${fmt(p.date)} er samlet – ${vs.length} besøg flyttet` + lateNote(p.parts.map((q) => q.to)));
        const to = new Map(vs); return collectSms([...to].map(([x]) => db.visits.find((v) => v.id === x))); }
      case 'collectUndo': { const u = ui._collectUndo?.pop(); if (!u) return; const n = S.undoCollect(db, ui.user, u); toast(`${n} af ${u.before.length} besøg er lagt tilbage til ${fmt(u.date)}${n < u.before.length ? ' – resten er ændret siden' : ''}` + overCapNote([u.date])); break; }
      case 'optUndoForget': if (!confirm('Glem muligheden for at fortryde? (Backup-filen kan stadig gendannes.)')) return; await KV.del('vindue-optops'); await KV.del('vindue-optundo'); await KV.del('vindue-optorig'); await KV.del('vindue-optafter'); ui._optOps = []; ui._optLegacy = null; break;
      case 'newCustomer': return customerForm();
      case 'fitCustomer': return fitDialog();
      case 'kSort': { const k = b.dataset.k; ui.kSort = ui.kSort?.k === k ? { k, d: -ui.kSort.d } : { k, d: 1 }; break; }
      case 'kFclear': ui.kF = {}; break;
      case 'kSelClear': ui.kSel = new Set(); break;
      case 'kBulk': return bulkCustomers(b.dataset.v);
      case 'priceAdj': return priceDialog();
      case 'ecoM': ui.ecoMonth = b.dataset.m; break;
      case 'install': return installApp();
      case 'fitPick': { const { np, dur, res } = ui._fit; const x = res[+b.dataset.i]; const after = x.pos > 0 ? x.seq[x.pos - 1] : null;
        document.getElementById('dlg').close(); return customerForm(null, { street: np.street, lat: np.lat, lng: np.lng, routeId: x.r.id, afterAddressId: after?.id || null, afterName: after ? cust(after.customerId)?.name : null, durationMin: dur }); }
      case 'editCustomer': return customerForm(cust(id));
      case 'newTask': return taskDialog(id);
      case 'invNote': { const p = S.payerOf(db, cust(id)); const n = S.activeNote(db, p) || {}; return openDlg(`<h2>Besked på faktura – ${esc(p.name)}</h2>${p.id !== id ? `<p class="small">💳 ${esc(cust(id).name)} faktureres via ${esc(p.name)}, så beskeden kommer på deres fakturaer.</p>` : ''}<label style="display:block"><span>Besked (højst ${S.NOTE_MAX} tegn, tom = ingen)</span><textarea name="text" maxlength="${S.NOTE_MAX}" rows="3" style="width:100%;box-sizing:border-box">${esc(n.text || '')}</textarea></label>
        <label><input type="radio" name="every" value="" ${n.every ? '' : 'checked'}> Kun på den næste faktura</label> <label><input type="radio" name="every" value="1" ${n.every ? 'checked' : ''}> På alle fakturaer</label><p class="small mute">Kommer på nye kladder. Kladder, der allerede er lavet, ændres ikke.</p>`,
        (f) => { S.setInvoiceNote(db, ui.user, p.id, f.text, !!f.every); save(); toast(f.text.trim() ? 'Beskeden er gemt' : 'Ingen besked på fakturaen'); }); }
      case 'addAddress': return openDlg(`<h2>Ny adresse</h2>${addrField({})}<label><span>Adgangsforhold</span><input name="access"></label>`, async (f) => {
        const a = { id: S.uid('adr'), customerId: id, street: f.street.trim(), access: f.access, lat: num(f.lat), lng: num(f.lng) }; await geoIfMissing(a); db.addresses.push(a); S.audit(db, ui.user.id, 'address.add', a.id); });
      case 'editAddress': return addressDialog(b.dataset.a);
      case 'delAddress': return addrDelDialog(b.dataset.a);
      case 'addAgreement': { const adrs = db.addresses.filter((a) => a.customerId === id && !a.archived); return openDlg(`<h2>Ny serviceaftale</h2><label><span>Adresse</span><select name="addressId">${adrs.map((a) => `<option value="${a.id}">${esc(a.street)}</option>`).join('')}</select></label>${agreementFields({})}`, (f) => saveAgreement(null, id, f.addressId, f)); }
      case 'editAgreement': { const a = db.agreements.find((x) => x.id === id); return openDlg(`<h2>Ret aftale</h2><p class="small mute">Ændres interval/startdato/sæson, genplanlægges fremtidige planlagte besøg. Udførte besøg ændres aldrig.</p>${agreementFields(a)}${(() => { const nv = nextOpen(a.id); return `<div class="row" style="margin-top:8px"><label><span>Næste gang</span><input type="date" name="nextDate" value="${nv?.plannedDate || ''}"></label>${nv && a.intervalWeeks ? `<label><span>Ændring gælder</span><select name="nextMode"><option value="shift">denne og de efterfølgende</option><option value="keep">kun denne gang</option></select></label>` : ''}${!nv ? '<span class="small mute">Ingen planlagt – vælg en dato for at booke et besøg.</span>' : ''}</div>`; })()}
      <div class="row" style="margin-top:10px"><button type="button" class="bad" data-act="delAgreement" data-id="${a.id}">🗑 Slet aftale</button></div>`, (f) => {
        const a = db.agreements.find((x) => x.id === id); if (!a) return 'Aftalen er slettet på en anden enhed'; // synk kan have udskiftet posten, mens dialogen var åben
        const sn = S.dateSnap(db); const err = saveAgreement(a, a.customerId, a.addressId, f); if (err) return err; let shown = false;
        if (f.nextDate) { const nv = nextOpen(a.id);
          if (nv && nv.plannedDate !== f.nextDate) { S.moveVisit(db, ui.user, nv.id, f.nextDate, f.nextMode === 'keep' || !a.intervalWeeks ? 'keep' : 'shift'); toast('Næste besøg flyttet til ' + fmt(f.nextDate) + overCapNote(S.changedDates(db, sn))); shown = true; }
          else if (!nv) { try { const v = D.manualVisit(a, f.nextDate, db.visits); v.routeId = a.routeId || null; db.visits.push(v); S.audit(db, ui.user.id, 'visit.book', v.id); toast('Besøg booket ' + fmt(f.nextDate) + overCapNote(S.changedDates(db, sn))); shown = true; } catch (e2) { return e2.message; } } }
        if (!shown) { const n = overCapNote(S.changedDates(db, sn)); if (n) toast('Aftalen er gemt' + n); } // fx ny startdato/interval
      }); }
      case 'delAgreement': { const a = db.agreements.find((x) => x.id === id); if (!a || !confirm(`Slet aftalen "${a.service}"? Fremtidige planlagte besøg fjernes. Udførte besøg og fakturaer bevares.`)) return;
        const r = S.deleteAgreement(db, ui.user, id, todayIso()); document.getElementById('dlg').close(); toast(`Aftalen er slettet · ${r.removedVisits} planlagte besøg fjernet`); break; }
      case 'exportCustomer': { download(`kunde-${id}.json`, S.exportCustomer(db, id)); return; }
      case 'deleteCustomer': return deleteCustomerDialog(id);
      case 'sendSms': { const tx = document.getElementById('smsText'); if (!tx.value.trim()) return; b.disabled = true; const m = await S.sendSms(db, ui.user, { customerId: id, text: tx.value.trim(), clientRef: b.dataset.ref || (b.dataset.ref = S.uid('sms')) }, sms); toast(m.status === 'fejlet' ? 'Fejl: ' + m.error : 'Sendt (mock)'); setTimeout(() => S.markDelivered(db, m.providerId, 'leveret') || save(), 1500); break; }
      case 'visit': return visitDialog(id);
      case 'moveFromDlg': document.getElementById('dlg').close(); return moveDialog(id);
      case 'undoReg': document.getElementById('dlg').open && document.getElementById('dlg').close(); return undoDialog(id);
      case 'cancelVisit': { const v = db.visits.find((x) => x.id === id); document.getElementById('dlg').close(); return openDlg(`<h2>Aflys besøg ${fmt(v.plannedDate)}</h2><label><span>Årsag</span><input name="note" required></label><label><input type="checkbox" name="notify"> Send SMS til kunden (mock)</label>`, async (f) => { const r = S.tryRegister(db, ui.user, id, { result: 'aflyst', opId: S.uid('op'), note: f.note }); if (r.conflict) return r.conflict; if (f.notify) await S.sendSms(db, ui.user, { customerId: v.customerId, text: `Hej ${cust(v.customerId).name.split(' ')[0]}. Vi må desværre aflyse besøget ${fmt(v.plannedDate)}. Mvh. Sindal Vinduespolering` }, sms); }); }
      case 'wk': ui.weekStart = b.dataset.d === '0' ? mondayOf(todayIso()) : D.addDays(ui.weekStart, +b.dataset.d); break;
      case 'dd': ui.day = D.addDays(ui.day, +b.dataset.d); break;
      case 'notifyWeek': { const vs = db.visits.filter((v) => v.status === 'planlagt' && v.plannedDate >= ui.weekStart && v.plannedDate <= D.addDays(ui.weekStart, 6) && (!ui.calRoute || v.routeId === ui.calRoute));
        return smsListDialog(vs, null, `Varsel til ugens ${vs.length} kunder`, 'Hej {navn}. Vi kommer og pudser dine vinduer {dato}. Svar hvis det ikke passer. Mvh. Sindal Vinduespolering'); }
      case 'up': case 'down': { const st = ui._stops; const i = +b.dataset.i; const j = act === 'up' ? i - 1 : i + 1; if (j < 0 || j >= st.length) return; [st[i], st[j]] = [st[j], st[i]]; setOrder(st.map((v) => v.addressId)); break; }
      case 'applySuggest': setOrder(ui._sug.map((a) => a.id)); toast('Ny fast rækkefølge gemt'); break;
      case 'reg': return regDialog(id, b.dataset.r, b.dataset.cash);
      case 'strMove': case 'strDrop': { const mv = act === 'strMove'; const x = S.strandedWork(db).find((s) => s.visit.id === id); if (!x) return render();
        if (!confirm(mv ? `Overfør registreringen til ${x.label}? Den kan derefter faktureres.` : `Slet registreringen hos ${x.label}? Den bliver ikke faktureret.`)) return;
        S.resolveStranded(db, ui.user, id, mv ? 'overfoer' : 'slet'); toast(mv ? 'Overført' : 'Slettet'); break; }
      case 'queueDrop': return queueDropDialog([...$view.querySelectorAll('.qv:checked')].map((x) => x.value));
      case 'approve': return billNow(b, () => ecoApi());
      case 'billEdit': return billEditDialog(id);
      case 'autoOff': S.stopAutoRunner(db.settings); S.audit(db, ui.user.id, 'economic.settings', 'autoDevice', { value: null }); await save(); render(); if (await freshSync()) toast('Automatikken er slået fra'); else alert('Automatikken er slået fra på denne enhed, men de andre enheder har ikke fået besked endnu, fordi der ikke er forbindelse. Indtil da kan automatikken stadig lave fakturaer på den anden enhed. Appen sender det selv, når der er net.'); break;
      case 'retry': { b.disabled = true; const l = await S.retryInvoice(db, ui.user, id, ecoApi()); if (ecoReal() && !onlyDrafts() && l.status === 'kladde') await S.bookInvoice(db, ui.user, id, ecoApi()); break; }
      case 'ecoLink': try { await ecoLinkDialog(id); } catch (er) { toast('Fejl: ' + er.message); } return;
      case 'ecoPush': try { await ecoPushDialog(id); } catch (er) { toast('Fejl: ' + er.message); } return;
      case 'cashDone': S.markCashRegistered(db, ui.user, id); break;
      case 'credited': if (!confirm('Har du lavet en kreditnota for hele fakturaen i e-conomic? Appen laver den ikke.')) return; await S.markCredited(db, ui.user, id); break;
      case 'creditRelease': if (!confirm('Læg besøgene i faktureringskøen igen? De faktureres kun, når du selv trykker – ret først prisen, hvis den var forkert. Kan ikke fortrydes.')) return; await S.markCredited(db, ui.user, id, { release: true, economic: ecoApi() }); break;
      case 'creditUndo': S.undoCredited(db, ui.user, id); break;
      case 'invConfirm': if (!confirm('Har du kontrolleret i e-conomic, at fakturaens beløb og dato er rigtige?')) return; S.confirmInvoice(db, ui.user, id); break;
      case 'draftGone': if (!confirm('Er kladden slettet i e-conomic og IKKE bogført? Så lægges besøgene i køen igen (faktureres kun i hånden).')) return; await S.releaseDraft(db, ui.user, id, ecoApi()); break;
      case 'book': b.disabled = true; await S.bookInvoice(db, ui.user, id, ecoApi()); break;
      case 'autoHere': if (!confirm('Lad denne enhed stå for automatisk fakturering? Den starter om 10 minutter, så en anden enhed når at stoppe.')) return; S.moveAutoRunner(db.settings, thisDevice()); await save(); doSync(); break; // gemt og sendt med det samme
      case 'pay': eco.simulatePayment(db.invoiceLinks.find((l) => l.id === id).invoiceNumber); await S.syncPayments(db, eco); break;
      case 'syncPay': try { await S.syncPayments(db, ecoApi(), ui.user); toast('Betalingsstatus hentet'); } catch (er) { toast('Fejl: ' + er.message); } break;
      case 'fakeInbound': return openDlg(`<h2>Simulér indgående SMS</h2><label><span>Fra nummer</span><select name="from">${db.customers.filter((c) => !c.deleted).map((c) => `<option value="${esc(c.phone)}">${esc(c.name)} (${esc(c.phone)})</option>`).join('')}<option value="+4599887766">Ukendt: +45 99 88 77 66</option></select></label><label><span>Tekst</span><input name="text" value="Det passer fint, tak!" required></label>`, (f) => { S.receiveSms(db, { providerId: S.uid('in'), from: f.from, text: f.text }); });
      case 'comCsv': return payrollCsv(b.dataset.m || ui._com.mon);
      case 'impCancel': ui.imp = null; break;
      case 'gdprUpdate': { const st = ui.imp; if (!confirm(`Opdatér ${st.updates.length} kunder med oplysninger fra GDPR-udtrækket?`)) return;
        const backup = st.updates.map((u) => ({ id: u.customerId, before: Object.fromEntries(Object.keys(u.set).map((k) => [k, db.customers.find((c) => c.id === u.customerId)[k]])) }));
        const n = G.applyGdprUpdates(db, st.updates); let made = 0;
        if (st.includeNew) { const batchId = S.uid('imp'); made = I.applyImportPlan(db, { ...st.plan, customers: st.plan.customers.filter((c) => !c.dupeOf) }, { batchId, uid: S.uid, horizon: D.addDays(todayIso(), 120), today: todayIso() }).customers; }
        S.relinkCarriedNotes(db); S.audit(db, ui.user.id, 'import.gdprUpdate', '-', { updated: n, created: made, backup: backup.length }); (db.gdprBackups ||= []).push({ at: new Date().toISOString(), backup });
        const bt = G.resolveBillTo(db);
        ui.imp = null; toast(`${n} kunder opdateret${made ? `, ${made} oprettet` : ''}${bt.linked ? ` · ${bt.linked} faktureres via en anden konto` : ''}${bt.missing.length ? ` · ${bt.missing.length} betalere ikke fundet` : ''}`); break; }
      case 'sheetApply': { const sp = ui.imp.sheetPlan; const n = sp.items.filter((x) => x.action !== 'skip').length; if (!confirm(`Læg ${n} besøg fra rutesedlerne ind?`)) return;
        const made = RS.applySheetPlan(db, sp, { uid: S.uid }); (db.imports ||= []).push({ batchId: S.uid('imp'), at: new Date().toISOString(), counts: { customers: 0, agreements: 0, visits: made }, kind: 'rutesedler', issues: sp.issues.map((i) => ({ ...i, done: false })) });
        S.audit(db, ui.user.id, 'import.routeSheets', '-', { visits: made }); ui.imp.sheets = []; if (!ui.imp.stams.length && !ui.imp.overviews?.length) ui.imp = null; toast(`${made} besøg lagt ind fra rutesedlerne`); break; }
      case 'stRemove': ui.imp.stams.splice(+b.dataset.i, 1); if (!ui.imp.stams.length && !ui.imp.overviews?.length) ui.imp = null; break;
      case 'ovRemove': ui.imp.overviews.splice(+b.dataset.i, 1); if (!ui.imp.stams.length && !ui.imp.overviews.length) ui.imp = null; break;
      case 'impMakeRoutes': { const pl = ui.imp.plan; let n = 0;
        for (const name of pl.unmatchedRoutes.keys()) { const ags = pl.customers.flatMap((c) => c.addresses[0].agreements).filter((g) => g.routeRaw === name && g.intervalWeeks);
          const iv = ags.length ? Math.min(...ags.map((g) => g.intervalWeeks)) : 4; const anchor = ags.map((g) => g.anchorDate).sort()[0] || D.nextWorkday(todayIso());
          db.routes.push({ id: S.uid('r'), name, employeeId: db.employees[0].id, intervalWeeks: iv, anchorDate: anchor }); n++; }
        S.audit(db, ui.user.id, 'route.createFromImport', '-', { n }); toast(`${n} ruter oprettet – tjek medarbejder og rytme under Admin`); break; }
      case 'clearCust': { const age = db.settings.lastBackupAt ? (Date.now() - Date.parse(db.settings.lastBackupAt)) / 60000 : Infinity; if (age >= 60) return toast('Tag backup først');
        // alt fra serveren skal være hentet og med i backuppen, før der ryddes (ellers kan en kunde og et besøg komme til at stå dobbelt)
        if (syncer) { const sig = () => SY.hash([db.customers, db.agreements, db.visits.filter((v) => v.status !== 'planlagt'), db.invoiceLinks, db.customerNotes]); const h = sig(); await doSync(true);
          if (syncInfo.status !== 'ok') return toast('Ikke ryddet: synkroniseringen er ikke færdig – prøv igen, når der er forbindelse');
          if (sig() !== h) return toast('Ikke ryddet: der er lige kommet nye data fra en anden enhed – tag en ny backup først'); }
        const open = invQueue().length;
        if (prompt(`Ryd ${db.customers.length} kunder, ${db.routes.length} ruter og ${db.visits.length} besøg? Opsætningen bevares.${open ? `\n\n⚠ ${open} udførte besøg er ikke faktureret og forsvinder fra fakturakøen.` : ''}${syncer ? '\n\nTjek først, at alle andre telefoner og computere har været åbnet med forbindelse og viser, at de er synkroniseret.' : ''}\n\nSkriv RYD for at fortsætte.`)?.trim().toUpperCase() !== 'RYD') return toast('Ikke ryddet');
        const n = S.clearCustomerData(db, ui.user); await KV.del('vindue-optops'); await KV.del('vindue-optundo'); await KV.del('vindue-optorig'); await KV.del('vindue-optafter'); ui._optOps = []; ui._optLegacy = null; ui.opt = null; ui._google = {}; KV.set('vindue-gcache', {}).catch(() => {});
        save(); toast(`${n.customers} kunder ryddet – vælg filerne fra SkvizBiz`); break; }
      case 'agrAddr': return agrAddrDialog(id);
      case 'flagOkSel': { const cs = [...ui.kSel].map((x) => cust(x)).filter((c) => c && !c.deleted && flagsOf(c).length); if (!cs.length) return toast('Ingen valgte kunder med ⚑');
        if (!confirm(`Markér ${cs.length} kunder som i orden?`)) return; for (const c of cs) (db.settings.flagOk ||= []).push(flagKey(c, flagsOf(c)));
        S.audit(db, ui.user.id, 'customer.flagOkBulk', '-', { n: cs.length }); ui.kSel = new Set(); break; }
      case 'flagOk': { const c = cust(id); const f = D.customerFlags(c, db.addresses, db.agreements); (db.settings.flagOk ||= []).push(flagKey(c, f)); S.audit(db, ui.user.id, 'customer.flagOk', c.id); break; }
      case 'carryForget': if (!confirm('Glem de noter/OBS, der ikke kunne kobles på en kunde?')) return; db.customerNotes = db.customerNotes.filter((x) => x.customerId || !x.carryName); S.setLoose(db.settings, 'carryObs', []); break;
      case 'impApply': { const st = ui.imp; const n = st.plan.customers.filter((c) => st.includeDup || !c.dupeOf).length; const nu = st.plan.routeUpdates?.length || 0; const nr = st.plan.newRoutes?.length || 0;
        if (!n && !nu && !nr) return toast('Intet at importere'); if (!confirm(`Importér ${n} nye kunder${nu ? `, sæt rute på ${nu} eksisterende kunder` : ''}${nr ? ` og opret ${nr} ruter` : ''}?`)) return;
        if (!db.visits.some((v) => v.status === 'planlagt')) { // tom kalender: transportbåndet starter efter en igangværende ferie (SkvizBiz' datoer er allerede flyttet)
          db.settings.holidayShiftFrom = S.freshShiftFrom(db, todayIso()); D.setHolidayShift(db.settings.holidayShift === false ? null : db.settings.holidayShiftFrom); }
        const batchId = S.uid('imp'); const rids = st.plan.newRoutes ? SD.materializeRoutes(db, st.plan, { uid: S.uid, today: todayIso(), employeeId: defaultEmp(), batchId }) : {};
        const c = I.applyImportPlan(db, st.plan, { batchId, uid: S.uid, includeDuplicates: !!st.includeDup, horizon: D.addDays(todayIso(), 120), today: todayIso() });
        const upd = st.plan.routeUpdates ? SD.applyRouteUpdates(db, st.plan, rids, S.uid) : 0;
        if (st.plan.routeOrder) SD.applyRouteOrder(db, st.plan, rids);
        if (st.plan.source === 'skviz') SD.linkBillingFromStamdata(db, st.plan);
        G.resolveBillTo(db); const relinked = S.relinkCarriedNotes(db);
        if (upd) setTimeout(() => toast(`${c.customers} nye kunder · ${upd} eksisterende aftaler har fået rute · ${Object.keys(rids).length} ruter oprettet`), 50);
        S.audit(db, ui.user.id, 'import.apply', batchId, { file: st.fileName, ...c, routes: Object.keys(rids).length }); ui.imp = null; toast(`${c.customers} kunder, ${c.agreements} aftaler, ${c.visits} besøg importeret${relinked ? ` · ${relinked} noter koblet på igen` : ''}`); break; }
      case 'impUndo': if (!confirm('Fortryd importen? Alle kunder fra den slettes.')) return; I.rollbackImport(db, id); S.audit(db, ui.user.id, 'import.rollback', id); toast('Import fortrudt'); break;
      case 'rnext': { const r = route(ui.route); const dir = +b.dataset.d; const ds = routeDays(r);
        let d = dir > 0 ? ds.find((x) => x > ui.day) : ds.filter((x) => x < ui.day).pop();
        if (!d) { d = D.addDays(ui.day, dir); for (let i = 0; i < 400 && !D.routeRuns(r, d); i++) d = D.addDays(d, dir); }
        ui.day = d; ui._routeDayFor = r.id + d; break; }
      case 'rmode': ui.routeMode = b.dataset.m; break;
      case 'extraAdd': return extraDialog(id);
      case 'showMissed': return missedDialog();
      case 'missedTake': try { toast(`${S.takeMissed(db, ui.user, id, b.dataset.x).text} lagt på besøget`); } catch (e) { toast(e.message); } break;
      case 'missedForget': if (!confirm('Skal opgaven ikke laves? Påmindelsen fjernes.')) return; S.forgetMissed(db, ui.user, id); missedAll = null; if (document.getElementById('dlg').open) { save(); render(); return missedDialog(); } break;
      case 'extraDel': { const d = vdraft()[id]; const x = d.extras[+b.dataset.i];
        if (x?.fast?.agreementId && db.agreements.find((a) => a.id === x.fast.agreementId)?.active) { if (!confirm(`"${x.text}" er lagt på kunden som fast ydelse. Fjern også den faste ydelse?`)) return; S.removeFixedExtra(db, ui.user, x.fast.agreementId, todayIso()); }
        d.extras.splice(+b.dataset.i, 1); break; }
      case 'fixedOk': case 'fixedNo': { const v = db.visits.find((x) => x.id === id); const i = +b.dataset.i; const x = v?.extras?.[i]; if (!x?.fast || x.fast.done) break;
        const fast = { ...x.fast, done: act === 'fixedOk' ? 'ok' : 'nej', by: ui.user.id, at: new Date().toISOString() };
        if (act === 'fixedOk') fast.agreementId = S.addFixedExtra(db, ui.user, v, { ...x, mode: x.fast.mode, weeks: x.fast.weeks }, todayIso()).id;
        v.extras = v.extras.map((y, j) => (j === i ? { ...y, fast } : y)); toast(act === 'fixedOk' ? `${x.text} lagt på kunden som fast ydelse` : 'Noteret – kun denne gang'); save(); render(); return fixedDialog(); }
      case 'showFixed': return fixedDialog();
      case 'gCompare': return googleCompare(5);
      case 'photo': { const a = addr(b.dataset.a); const ph = a?.photos?.find((x) => x.id === b.dataset.src); if (!ph) return;
        return openDlg(`<img src="${ph.src}" style="width:100%;border-radius:10px" alt="">${ph.caption ? `<p>${esc(ph.caption)}</p>` : ''}`, null, 'Luk'); }
      case 'photoDel': { const a = addr(b.dataset.a); if (!confirm('Slet billedet?')) return; a.photos = a.photos.filter((x) => x.id !== b.dataset.p); break; }
      case 'ferie': document.getElementById('dlg').close(); return ferieDialog(b.dataset.d);
      case 'feDay': { const fe = ui._fe; const d = b.dataset.d; if (fe.step === 1 && d !== fe.a) { if (d < fe.a) { fe.b = fe.a; fe.a = d; } else fe.b = d; fe.step = 0; } else { fe.a = fe.b = d; fe.step = 1; } return drawFerie(); }
      case 'feMonth': { const [y, m] = ui._fe.month.split('-').map(Number); const dt = new Date(Date.UTC(y, m - 1 + +b.dataset.v, 1)); ui._fe.month = dt.toISOString().slice(0, 7); return drawFerie(); }
      case 'ferieDel': { const d = b.dataset.d; const lbl = db.closedInfo?.[d]?.label; let a = d, z = d;
        if (lbl) { while (db.closedInfo[D.addDays(a, -1)]?.label === lbl || (D.isClosedDay(D.addDays(a, -1)) && db.closedInfo[D.addDays(a, -3)]?.label === lbl && D.weekday(D.addDays(a, -1)) >= 5)) a = D.addDays(a, -1);
          while (db.closedInfo[D.addDays(z, 1)]?.label === lbl || (D.weekday(D.addDays(z, 1)) >= 5 && db.closedInfo[D.addDays(z, 3)]?.label === lbl)) z = D.addDays(z, 1); }
        if (!confirm(`Fjern ${lbl ? lbl.toLowerCase() + ' ' : ''}${fmt(a)}${a !== z ? '–' + fmt(z) : ''}? Flyttede besøg flyttes ikke tilbage.`)) return;
        for (let x = a; x <= z; x = D.addDays(x, 1)) { db.closedDays = db.closedDays.filter((y) => y !== x); if (db.closedInfo) delete db.closedInfo[x]; }
        document.getElementById('dlg').close(); S.audit(db, ui.user.id, 'calendar.open', `${a}..${z}`); break; }
      case 'moveSelVisits': { const vs2 = [...ui.visSel].map((x) => db.visits.find((v) => v.id === x)).filter(Boolean); ui.visSel = new Set(); return bulkDialog(vs2, `Flyt ${vs2.length} kunder`); }
      case 'clearVisSel': ui.visSel = new Set(); break;
      case 'rmPart': { const { rid, day } = ui._rm; const vs2 = routeStops(rid, day).filter((v) => v.status === 'planlagt' || v.status === 'udsat');
        return openDlg(`<h2>Flyt nogle kunder fra ${esc(route(rid).name)} ${fmt(day)}</h2><p class="small mute">Kun denne gang: kundernes plads i ruten og rytmen fremover ændres ikke.</p>
          ${vs2.map((v) => `<label class="chk"><input type="checkbox" name="v_${v.id}"> ${esc(cust(v.customerId).name)} <span class="small mute">${esc(addr(v.addressId)?.street)}</span></label>`).join('')}
          <label><span>Ny dato</span><input type="date" name="date" required value="${D.nextWorkday(D.addDays(day, 1), db.closedDays)}"></label>`,
          (f) => { const pick = vs2.filter((v) => f['v_' + v.id]); if (!pick.length) return 'Vælg mindst én kunde'; const sn = S.dateSnap(db); const r = S.moveBulk(db, ui.user, pick, { mode: 'keep', date: f.date }); showFailed(r.failed, pick); toast(`${r.done} kunder flyttet til ${fmt(f.date)} (kun denne gang)` + overCapNote(S.changedDates(db, sn))); }); }
      case 'gForgot': { const em = document.querySelector('#gform input[name=email]')?.value.trim(); if (!em) return toast('Skriv din e-mail først'); await cloud.resetPassword(em); toast('Vi har sendt et link til ' + em); return; }
      case 'gBack': gate = 'login'; break;
      case 'gLogout': case 'logout': return logout();
      case 'gUpload': gate = null; db.settings.realData = true; ui.user = users()[0]; render(); toast('Uploader …'); return doSync(true).then(() => toast(syncInfo.error ? 'Fejl: ' + syncInfo.error : 'Data uploadet til den fælles database'));
      case 'gEmpty': setDb(freshDb()); gate = null; ui.user = users()[0]; render(); return doSync(true);
      case 'syncNow': return doSync(true).then(() => toast(syncInfo.error ? 'Fejl: ' + syncInfo.error : 'Synkroniseret'));
      case 'ivCreate': { const code = await cloud.createInvite(member.orgId, document.getElementById('ivRole').value, document.getElementById('ivEmp').value, null); S.audit(db, ui.user.id, 'user.invite', document.getElementById('ivEmp').value);
        openDlg(`<h2>Invitationskode</h2><p style="font-size:30px;font-weight:700;letter-spacing:3px" class="code">${esc(code)}</p><p class="small">Giv koden til medarbejderen. De åbner <b>${esc(location.origin + location.pathname)}</b>, opretter en bruger og indtaster koden.</p>`, null, 'Luk'); return cloudCard(); }
      case 'ecoRetry': ui._ecoOpts = null; return ecoCard();
      case 'ecoSwitch': { if (!confirm('Start forfra med dette regnskab? Gamle fakturaer arkiveres, og kundenumre i e-conomic glemmes. Tag gerne en backup først (Admin → Download backup).')) return;
        // synk før og efter: andre enheders fakturaer og koblinger skal med i oprydningen, og de skal have resultatet
        if (syncer) { await doSync(true); if (syncInfo.status !== 'ok') return alert('Appen kunne ikke synkronisere, så der er ikke ryddet. Prøv igen, når der er forbindelse.'); }
        const r = S.switchEconomicAgreement(db, ui.user, ui._ecoAg); ui._ecoOpts = null; await save(); if (syncer) await doSync(true); toast(`Ryddet – ${r.links} gamle fakturaer arkiveret, ${r.customers} kundenumre glemt.`); return ecoCard(); }
      case 'ivDel': await cloud.deleteInvite(id); return cloudCard();
      case 'cmRemove': if (!confirm('Fjern brugerens adgang til firmaets data?')) return; await cloud.removeMember(member.orgId, id); S.audit(db, ui.user.id, 'user.remove', id); return cloudCard();
      case 'cfSave': { const url = document.getElementById('cfUrl').value.trim(), key2 = document.getElementById('cfKey').value.trim(); if (!/^https:\/\/.+/.test(url) || !key2) return toast('Udfyld URL og nøgle');
        if (/service_role/.test((() => { try { return atob((key2.split('.')[1] || '').replace(/-/g, '+').replace(/_/g, '/')); } catch { return ''; } })()) || /^sb_secret_/.test(key2)) return toast('Det er den hemmelige nøgle – brug den offentlige anon/publishable-nøgle');
        localStorage.setItem('vindue-cloudconf', JSON.stringify({ url, anonKey: key2 })); return bootCloud(); }
      case 'chPw': return changePassword();
      case 'mfaStart': try { ui._mfaNew = await cloud.mfaEnroll('Telefon'); } catch (er) { const g = document.getElementById('gerr'); if (g) g.textContent = danishAuthError(er.message); return; } return render();
      case 'mfaAdd': return addMfaDevice();
      case 'mfaDel': { const mf = await cloud.mfaStatus(); if (mf.factors.length < 2 && member.role === 'admin') return toast('Tilføj en anden enhed først – admin skal have mindst én');
        if (!confirm('Fjern denne enhed fra to-trinslogin?')) return; await cloud.mfaUnenroll(id); toast('Enhed fjernet'); return render(); }
      case 'cfMemory': localStorage.setItem('vindue-cloudconf', JSON.stringify({ url: 'memory', anonKey: '' })); return bootCloud();
      case 'routeMenu': return routeMenu(b.dataset.r, b.dataset.d);
      case 'rmMove': { const { rid, day } = ui._rm; document.getElementById('dlg').close(); return bulkDialog(db.visits.filter((v) => v.routeId === rid && v.plannedDate === day), `Flyt ${route(rid).name} ${fmt(day)}`); }
      case 'rmSms': { const { rid, day } = ui._rm; document.getElementById('dlg').close(); return smsListDialog(db.visits.filter((v) => v.routeId === rid && v.plannedDate === day && v.status === 'planlagt'), null, `SMS til ${route(rid).name} ${fmt(day)}`, 'Hej {navn}. Vi kommer og pudser dine vinduer {dato}. Svar på denne SMS hvis det ikke passer. Mvh. Sindal Vinduespolering'); }
      case 'rmSelect': { const k = ui._rm.rid + '|' + ui._rm.day; ui.calSel ||= new Set(); ui.calSel.has(k) ? ui.calSel.delete(k) : ui.calSel.add(k); document.getElementById('dlg').open && document.getElementById('dlg').close(); break; }
      case 'selWeek': { ui.calSel ||= new Set(); const ws = ui.weekStart; for (const v of db.visits) if (v.routeId && v.plannedDate >= ws && v.plannedDate <= D.addDays(ws, 6) && (!ui.calRoute || v.routeId === ui.calRoute)) ui.calSel.add(v.routeId + '|' + v.plannedDate); break; }
      case 'clearSel': ui.calSel = new Set(); break;
      case 'printSel': ui.printSet = [...ui.calSel]; ui.tab = 'print'; render(); setTimeout(() => window.print(), 300); return;
      case 'dayOpts': return dayOptions(b.dataset.d);
      case 'dayPlan': document.getElementById('dlg').open && document.getElementById('dlg').close(); ui.tab = 'dag'; ui.planDay = b.dataset.d; ui._planMode = db.dayPlans?.[b.dataset.d]?.mode || 'ruter'; break;
      case 'planBack': ui.tab = 'kalender'; break;
      case 'planClear': delete db.dayPlans[ui.planDay]; toast('Dagen følger igen de faste ruter'); break;
      case 'ordOpt': { const { r, rest, startPt, endOpt, fixedFirst, A, so } = ui._ordCtx; if (!rest.length) return;
        b.disabled = true; b.textContent = 'Optimerer …';
        const pre = DP.localOptimal(rest.map((id) => ({ id, addressId: id })), (v) => A(v.id), endOpt === undefined ? startPt : null);
        const k = gKey('opt:' + r.id + '|' + JSON.stringify(so) + '|' + ui._ordEnd, pre, true);
        googleFor(k, pre, { start: startPt, end: endOpt, optimize: true, pointOf: A, onDone: (res) => {
          ui._ord = [...(fixedFirst ? [fixedFirst] : []), ...res.order];
          (ui._google ||= {})[gKey('ord:' + r.id + '|' + JSON.stringify(so) + '|' + ui._ordEnd, res.order)] = { ...res, t: Date.now() }; persistGoogle(); toast('Optimeret – træk evt. kunder på plads, og tryk Gem'); } });
        return; }
      case 'ordReset': ui._ordFor = null; break;
      case 'ordSave': { const { r, so } = ui._ordCtx; r.order = [...ui._ord, ...(r.order || []).filter((a) => !ui._ord.includes(a))]; r.optStart = so; r.optEnd = ui._ordEnd;
        S.audit(db, ui.user.id, 'route.order', r.id, { n: ui._ord.length, start: so.type }); toast('Rutens faste rækkefølge er gemt'); break; }
      case 'rdFix': { const r = route(ui.route); const ids = routeStops(r.id, ui.day).map((v) => v.addressId); setOrder(ids); toast('Rutens faste rækkefølge opdateret'); break; }
      case 'rdReset': { const r = route(ui.route); setRouteDayOrder(ui.day, fixedRouteOrder(r, routeStops(r.id, ui.day)).map((v) => v.id)); toast('Dagen følger rutens faste rækkefølge'); break; }
      case 'geoMissing': { const list = db.addresses.filter((a) => a.lat == null && !a.archived && a.street && db.customers.some((c) => c.id === a.customerId && !c.deleted));
        const st = db.settings.start?.address && db.settings.start.lat == null ? db.settings.start : null;
        const streets = [...(st ? [st.address] : []), ...list.map((a) => a.street)]; b.disabled = true;
        try { const r = await DP.googleGeocode(db.settings.googleKey, streets, fetch, (n, t) => (b.textContent = `Henter … ${n}/${t}`));
          let k = 0, ok = 0; if (st) { const p = r[k++]; if (p) { st.lat = p.lat; st.lng = p.lng; ok++; } }
          for (const a of list) { const p = r[k++]; if (p) { a.lat = p.lat; a.lng = p.lng; ok++; } }
          S.audit(db, ui.user.id, 'geo.fill', '-', { ok, of: streets.length }); toast(`${ok} af ${streets.length} adresser fik koordinater${ok < streets.length ? ' – resten kunne Google ikke finde (ret adressen)' : ''}`); }
        catch (er) { toast(er.message); } break; }
      case 'routesRegoogle': { const c = ui._google || {}; for (const { k, day } of ui._ovKeys || []) { delete c[k]; if (day && db.dayPlans?.[day]) { delete db.dayPlans[day].legs; delete db.dayPlans[day].legsFor; for (const key of Object.keys(c)) if (key.startsWith(day + 'cur|')) delete c[key]; } } toast('Henter køretider fra Google …'); break; }
      case 'ordSelClear': ui.ordSel = new Set(); break;
      case 'ordMove': { const r = route(ui.route); const ags = db.agreements.filter((a) => a.routeId === r.id && a.active !== false && ui.ordSel?.has(a.addressId));
        return openDlg(`<h2>Flyt ${ui.ordSel.size} adresser fra ${esc(r.name)}</h2><label><span>Til rute</span><select name="to">${db.routes.filter((x) => x.id !== r.id).map((x) => `<option value="${x.id}">${esc(x.name)} (hver ${x.intervalWeeks}. uge · næste ${fmt(D.nextRouteDate(x, todayIso()) || todayIso())})</option>`).join('')}</select></label>
          <p class="small">${ags.length} aftaler. Fremtidige besøg planlægges om på den nye rutes dage; udførte besøg røres ikke.</p>`, (f) => {
          const res = S.moveToRoute(db, ui.user, ags.map((a) => a.id), f.to, todayIso(), D.addDays(todayIso(), 120)); r.order = (r.order || []).filter((x) => !ui.ordSel.has(x)); ui.ordSel = new Set(); ui._ordFor = null;
          toast(`${res.moved} aftaler flyttet til ${route(f.to).name} · ${res.visits} besøg fra ${fmt(res.anchor)}`); }); }
      case 'obsEdit': return obsDialog(b.dataset.a, b.dataset.c);
      case 'noteAdd': return noteDialog(b.dataset.a, b.dataset.c);
      case 'noteDel': { if (!isAdmin() || !confirm('Slet noten?')) return; db.customerNotes = db.customerNotes.filter((n) => n.id !== id); S.audit(db, ui.user.id, 'customer.noteDelete', id); document.getElementById('dlg').open && document.getElementById('dlg').close(); break; }
      case 'showFlags': return flagsDialog();
      case 'flagKeep': { const v = db.visits.find((x) => x.id === id); if (v) { delete v.flag; S.audit(db, ui.user.id, 'visit.flagKeep', id); } document.getElementById('dlg').close(); toast('Kunden bliver på ruten'); break; }
      case 'flagMove': { document.getElementById('dlg').close(); return mobileStatus(id, 'spring', true); }
      case 'notifyOn': { try { const r = await Notification.requestPermission(); toast(r === 'granted' ? 'Notifikationer er slået til' : 'Notifikationer blev ikke tilladt'); } catch { toast('Browseren understøtter ikke notifikationer'); } break; }
      case 'calWeek': ui.calDay = null; ui.calPick = null; break;
      case 'toggleRouteMap': ui.hideRouteMap = !ui.hideRouteMap; break;
      case 'planGoogle': { const day = ui.planDay; const k = gKey(day + 'cur', ui._planOrder); if (ui._google) delete ui._google[k]; googleFor(k, [...ui._planOrder], { start: startPoint(), optimize: false }); break; }
      case 'planOpt': { const day = ui.planDay; const vs = dayVisits(day); const st = startPoint();
        if (winSig(vs)) { if (db.dayPlans?.[day]) delete db.dayPlans[day]; save(); toast('Dagen er lagt efter kundernes tidsrum'); break; } // Google kender ikke tidsrummene: appens egen rækkefølge bruges, og Google måler den
        const pre = DP.localOptimal(vs, (v) => addr(v.addressId) || {}, st); b.disabled = true; b.textContent = 'Optimerer …';
        googleFor(gKey(day + 'opt', pre, true), pre, { start: st, optimize: true, onDone: (res) => { (ui._google ||= {})[gKey(day + 'cur', res.order)] = { ...res, t: Date.now() }; persistGoogle(); setDayOrder(day, res.order, { legs: res.legs, polylines: res.polylines, legsFor: res.order.join(',') }); toast('Dagen er optimeret – træk evt. kunder på plads'); } }); return; }
      case 'printRoute': document.getElementById('dlg').open && document.getElementById('dlg').close(); ui.tab = 'ruter'; ui.route = b.dataset.r; ui.day = b.dataset.d; ui._routeDayFor = ui.route + ui.day; ui.routeMode = 'sheet'; render(); setTimeout(() => window.print(), 300); return;
      case 'smsTomorrow': return smsTomorrowDialog();
      case 'pushKeys': return pushKeysDialog();
      case 'pushOn': { const r = await PU.subscribe(cloud.c, member.orgId, db.settings.vapidPublic, Number(db.settings.pushHour) || 16); db.settings.pushOn = true; S.audit(db, ui.user.id, 'push.on', '-'); save(); uploadPushPlan(); toast('Push er slået til på denne telefon'); pushCard(); return r; }
      case 'pushOff': await PU.unsubscribe(cloud.c); toast('Push er slået fra på denne telefon'); return pushCard();
      case 'pushTest': { const n = await PU.test(cloud.c); toast(n ? 'Testbesked sendt – den kommer om få sekunder' : 'Denne telefon er ikke tilmeldt'); return; }
      case 'kview': ui.kView = b.dataset.v; ui.customer = null; break;
      case 'fmSet': for (const v of ui._stops) if (ui.sel.has(v.id) && (v.status === 'planlagt' || v.status === 'udsat')) vdraft()[v.id] = { ...(vdraft()[v.id] || {}), result: b.dataset.r }; break;
      case 'fmSplit': return splitDialog(ui._stops.filter((v) => ui.sel.has(v.id) && v.status === 'planlagt'));
      case 'fmSplitOne': { const v = ui._stops.find((x) => x.id === id); if (v.status !== 'planlagt') return; return splitDialog([v]); }
      case 'fmSave': S.audit(db, ui.user.id, 'route.draft', ui._draftKey); toast('Gemt til senere – intet er færdigmeldt endnu'); break;
      case 'fmCommit': {
        const plan = ui._stops.filter((v) => v.status === 'planlagt' || v.status === 'udsat').map((v) => ({ v, d: vdraft()[v.id] || {} })).filter(({ d }) => d.result && d.result !== 'aaben');
        if (!plan.length) return toast('Vælg Udført, Betalt eller Udsæt for mindst én kunde');
        const bad = plan.find(({ d }) => d.result === 'spring' && (d.skip === 'move' || d.skip === 'shift') && !d.moveDate); if (bad) return toast(`Vælg ny dato for ${cust(bad.v.customerId).name}`);
        if (!confirm(`Færdigmeld ${plan.length} kunder? Udførte går i faktureringskøen.`)) return;
        const sn = S.dateSnap(db); const r = applyDecisions(plan); ui.sel = new Set();
        toast(`${r.done} færdigmeldt${r.moved ? `, ${r.moved} flyttet` : ''}${r.conflicts.length ? ', ' + r.conflicts.length + ' konflikter' : ''}` + laterNote(r) + overCapNote(S.changedDates(db, sn))); break; }
      case 'dayMenu': document.getElementById('dlg').open && document.getElementById('dlg').close(); return bulkDialog(db.visits.filter((v) => !D.offPlan(v) && v.plannedDate === b.dataset.d && (!ui.calRoute || v.routeId === ui.calRoute)), `Hele ${fmt(b.dataset.d)}`);
      case 'bulk': return bulkDialog(ui._stops.filter((v) => ui.sel.has(v.id)), `${route(ui.route).name} ${fmt(ui.day)}`);
      case 'selAll': { const all = ui._stops.every((v) => ui.sel.has(v.id)); ui._stops.forEach((v) => (all ? ui.sel.delete(v.id) : ui.sel.add(v.id))); break; }
      case 'bulkSms': return smsListDialog(ui._stops.filter((v) => ui.sel.has(v.id)), null, 'SMS til valgte', db.templates.varsel, true);
      case 'varselSent': return;
      case 'recalcRoutes': { let n = 0; const t = todayIso();
        for (const r of db.routes) { const ags = db.agreements.filter((g) => g.routeId === r.id && g.active && g.intervalWeeks); if (!ags.length) continue;
          const iv = Math.min(...ags.map((g) => g.intervalWeeks));
          // næste rigtige besøgsdato blandt rutens kunder (fra planlagte besøg, ellers aftalens dato)
          const next = db.visits.filter((v) => v.routeId === r.id && v.status === 'planlagt' && v.plannedDate >= t).map((v) => v.rhythmDate).sort()[0] || ags.map((g) => g.anchorDate).sort()[0];
          if (next && (r.intervalWeeks !== iv || !D.routeRuns({ ...r, intervalWeeks: iv }, next) || r.anchorUnknown)) { r.intervalWeeks = iv; r.anchorDate = next; delete r.anchorUnknown; n++; } }
        S.audit(db, ui.user.id, 'route.recalc', '-', { n }); toast(n ? `${n} ruter fik ny rytme/dato – tjek dem mod SkvizBiz` : 'Ruterne passer allerede med kunderne'); break; }
      case 'delEmptyRoutes': { const empty = db.routes.filter((r) => !db.agreements.some((g) => g.routeId === r.id) && !db.visits.some((v) => v.routeId === r.id)); if (!empty.length) return toast('Ingen tomme ruter');
        if (!confirm(`Slet ${empty.length} ruter uden kunder?`)) return; db.routes = db.routes.filter((r) => !empty.includes(r)); S.audit(db, ui.user.id, 'route.deleteEmpty', '-', { n: empty.length }); toast(`${empty.length} ruter slettet`); break; }
      case 'showDbl': return dblDialog();
      case 'showCheck': return checkDialog();
      case 'phraseFind': return phraseDialog();
      case 'phraseFind2': return phraseDialog(document.getElementById('phQ').value);
      case 'dblOk': { (db.settings.dblOk ||= []).push(dblStable(id.split(',')) || id); if (db.settings.dblOk.length > 500) db.settings.dblOk = db.settings.dblOk.slice(-500); save(); document.getElementById('dlg').close(); render(); return dblGroups().length ? dblDialog() : toast('Ingen flere mulige dobbeltbookinger'); }
      case 'dblCancel': { const v = db.visits.find((x) => x.id === id); if (!confirm(`Aflys ${v.service} ${fmt(v.plannedDate)}?`)) return; const r = S.tryRegister(db, ui.user, id, { result: 'aflyst', opId: 'dbl:' + id, note: 'Dobbeltbooking' }); if (r.conflict) alert(r.conflict); save(); document.getElementById('dlg').close(); render(); return dblDialog(); }
      case 'showIssues': return issuesDialog(id);
      case 'issueDone': { const [bid, k] = b.dataset.k.split(':'); const it = db.imports.find((x) => x.batchId === bid).issues[+k]; it.done = !it.done; save(); b.textContent = it.done ? '✓ Løst' : 'Markér løst'; b.closest('tr').style.opacity = it.done ? .45 : 1; return; }
      case 'empAdd': return empDialog(null);
      case 'empEdit': return empDialog(id);
      case 'payDanlon': { const r = S.payrollRuns(db).find((x) => x.id === id); if (r) danlonDialog(r); return; }
      case 'empDel': { const e = emp(id); if (e.role === 'admin' && db.employees.filter((x) => !x.inactive && x.role === 'admin').length === 1) return toast('Der skal være mindst én admin');
        const rs = db.routes.filter((r) => r.employeeId === id); if (!confirm(`Fjern ${e.name}?${rs.length ? ` ${rs.length} ruter flyttes til dig.` : ''} Historik og provision bevares.`)) return;
        rs.forEach((r) => (r.employeeId = ui.user.employeeId)); e.inactive = true; e.endDate ||= todayIso(); S.audit(db, ui.user.id, 'employee.remove', id); break; }
      case 'defEmpAll': { const e = emp(defaultEmp()); const rs = db.routes.filter((r) => !/tagrende/i.test(r.name) && r.employeeId !== e.id); if (!rs.length) return toast('Alle ruter har allerede ' + e.name);
        if (!confirm(`Sæt ${e.name} på ${rs.length} ruter? (Tagrenderens røres ikke.)`)) return; for (const r of rs) r.employeeId = e.id; S.audit(db, ui.user.id, 'route.employeeAll', e.id, { n: rs.length }); toast(`${e.name} er sat på ${rs.length} ruter`); break; }
      case 'addRoute': db.routes.push({ id: S.uid('r'), name: `Ny rute ${db.routes.length + 1}`, employeeId: defaultEmp(), intervalWeeks: 4, anchorDate: D.nextWorkday(todayIso()) }); break;
      case 'bookVisit': { const a = db.agreements.find((x) => x.id === id); return openDlg(`<h2>Book besøg – ${esc(cust(a.customerId).name)}</h2><p class="small">${esc(a.service)} · ${esc(addr(a.addressId)?.street)}</p><label><span>Dato</span><input type="date" name="date" required value="${D.nextWorkday(D.addDays(todayIso(), 1), db.closedDays)}"></label><label><span>Rute (valgfri)</span><select name="routeId"><option value="">Ingen</option>${db.routes.map((r) => `<option value="${r.id}" ${r.id === a.routeId ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></label>`, (f) => { const sn = S.dateSnap(db); const v = D.manualVisit(a, f.date, db.visits); v.routeId = f.routeId || null; db.visits.push(v); S.audit(db, ui.user.id, 'visit.book', v.id); toast(`Besøg booket ${fmt(f.date)}` + overCapNote(S.changedDates(db, sn))); }); }
      case 'print': window.print(); return;
      case 'routesAll': ui.routeMaster = false; ui.route = null; ui.sel = new Set(); ui.tab = 'kunder'; ui.kView = 'ruter'; break;
      case 'backup': db.settings.lastBackupAt = new Date().toISOString(); download(`sindal-vinduespolering-backup-${todayIso()}.json`, db); S.audit(db, ui.user.id, 'backup.export', '-'); toast('Backup downloadet – gem filen et sikkert sted (den indeholder kundedata)'); break;
      case 'driftOk': (db.settings.driftDone ||= {})[b.dataset.id] = new Date().toISOString(); break;
      case 'planMore': toast(`${S.planAhead(db, D.addDays(todayIso(), 183))} nye besøg planlagt`); break;
      case 'wipe': if (!confirm('Slet ALT i appen (testkunder, ruter, besøg) og start helt tomt? Tag evt. en backup først.')) return; db = freshDb(); save().then(() => location.reload()); return;
      case 'reset': if (!confirm('Slet alle data og indlæs testdata igen?')) return; localStorage.removeItem(KEY + '-ui'); KV.del(dbKey).then(() => location.reload()); return;
      case 'addClosed': { const d = document.getElementById('cd').value; if (d && !db.closedDays.includes(d)) { db.closedDays.push(d); db.closedDays.sort(); db.visits.forEach((v) => { if (v.status === 'planlagt' && v.plannedDate === d) v.plannedDate = D.nextWorkday(d, db.closedDays); }); } break; }
      case 'rmClosed': db.closedDays = db.closedDays.filter((x) => x !== b.dataset.d); break;
      case 'showOverdue': ui.tab = 'mobil'; ui._mobDayFor = null; ui.day = db.visits.filter((v) => (v.status === 'planlagt' || v.status === 'udsat') && v.plannedDate < todayIso()).map((v) => v.plannedDate).sort()[0]; break;
    }
  } catch (err) { toast(err.message); }
  render();
});
function setOrder(addressIds) { const r = route(ui.route); r.order = [...addressIds, ...(r.order || []).filter((a) => !addressIds.includes(a))]; S.audit(db, ui.user.id, 'route.order', r.id); }
function download(name, obj) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); }

/* ---------------- Login og synkronisering ---------------- */
function renderNet() {
  const net = document.getElementById('net'); if (!net) return;
  const pend = syncer ? syncer.pending(db).length : 0;
  const [txt, cls] = !cloud ? [ui.offline ? 'Offline' : 'Kun lokalt', ui.offline ? 'bad' : ''] :
    syncInfo.status === 'syncing' ? ['Synkroniserer …', ''] : syncInfo.status === 'error' ? ['Synk-fejl', 'bad'] : !navigator.onLine ? [`Offline${pend ? ' · ' + pend + ' venter' : ''}`, 'warn'] :
    syncInfo.at ? [`✓ Synk ${new Date(syncInfo.at).toLocaleTimeString('da-DK', { hour: '2-digit', minute: '2-digit' })}${pend ? ' · ' + pend + ' venter' : ''}`, 'ok'] : ['Forbundet', 'ok'];
  net.textContent = txt; net.className = 'pill ' + cls; net.title = syncInfo.error || ''; net.style.cursor = cloud ? 'pointer' : ''; net.onclick = cloud ? () => doSync(true) : null;
}
function renderGate() {
  document.getElementById('tabs').hidden = true; renderUserSelect();
  const box = (inner) => `<div class="gate card">${inner}</div>`;
  const conf = cloudConf();
  if (gate === 'loading') { $view.innerHTML = box('<p class="mute">Forbinder …</p>'); return; }
  if (gate === 'login') $view.innerHTML = box(`<h2>Log ind</h2><p class="small mute">Sindal Vinduespolering${conf?.url === 'memory' ? ' · <b>testdatabase i browseren</b>' : ''}</p>
    <form id="gform"><label><span>E-mail</span><input name="email" type="email" autocomplete="username" required value="${esc(ui._gEmail || '')}"></label><label><span>Kodeord</span><input name="pw" type="password" autocomplete="current-password" required minlength="8"></label>
    <div class="row"><button class="pri" value="in">Log ind</button><button value="up">Opret ny bruger</button><span class="sp"></span><button type="button" class="link" data-act="gForgot">Glemt kodeord?</button></div><p class="small" id="gerr" style="color:var(--bad)"></p></form>
    <p class="small mute">Ny medarbejder? Opret en bruger med din egen e-mail, og indtast derefter den invitationskode, du har fået.</p>`);
  if (gate === 'mfa') { const fs = ui._mfa?.factors || [];
    $view.innerHTML = box(`<h2>To-trinslogin</h2><p>Åbn din godkendelses-app, og skriv den 6-cifrede kode for <b>Sindal Vinduespolering</b>.</p>
    <form id="gform">${fs.length > 1 ? `<label><span>Enhed</span><select name="factor">${fs.map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`).join('')}</select></label>` : `<input type="hidden" name="factor" value="${esc(fs[0]?.id || '')}">`}
    <label><span>Kode</span><input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required autofocus style="font-size:1.4em;letter-spacing:4px;max-width:180px"></label>
    <div class="row"><button class="pri" value="mfa">Bekræft</button><span class="sp"></span><button type="button" class="link" data-act="gLogout">Log ud</button></div><p class="small" id="gerr" style="color:var(--bad)"></p></form>
    <p class="small mute">Mistet telefonen? Se "Mistet enhed" i vindue/supabase/OPSÆTNING.md.</p>`); }
  if (gate === 'mfaEnroll') { const n = ui._mfaNew;
    $view.innerHTML = box(`<h2>Slå to-trinslogin til</h2><p>Som admin kan du se og ændre alle kunder, så kontoen skal beskyttes med en kode fra telefonen ud over kodeordet.</p>
    <ol class="small"><li>Installér en godkendelses-app på telefonen, fx <b>Google Authenticator</b>, <b>Microsoft Authenticator</b> eller din kodeordsmanager (1Password, Bitwarden …).</li>
    <li>Tryk <b>Vis QR-kode</b>, og scan den med appen.</li><li>Skriv den 6-cifrede kode, appen viser.</li></ol>
    ${n ? `${n.qr ? `<p style="text-align:center"><img src="${n.qr}" alt="QR-kode" style="width:200px;height:200px;background:#fff;padding:8px;border-radius:8px"></p>` : ''}
      <p class="small">Kan du ikke scanne? Indtast nøglen manuelt: <b class="code" style="word-break:break-all">${esc(n.secret)}</b></p>
      <form id="gform"><input type="hidden" name="factor" value="${esc(n.id)}"><label><span>Kode fra appen</span><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required autofocus style="font-size:1.4em;letter-spacing:4px;max-width:180px"></label>
      <div class="row"><button class="pri" value="mfaNew">Aktivér</button><span class="sp"></span><button type="button" class="link" data-act="gLogout">Log ud</button></div><p class="small" id="gerr" style="color:var(--bad)"></p></form>`
    : `<div class="row"><button class="pri" data-act="mfaStart">Vis QR-kode</button><span class="sp"></span><button class="link" data-act="gLogout">Log ud</button></div><p class="small" id="gerr" style="color:var(--bad)"></p>`}
    <p class="small mute">Tip: Tilføj senere en ekstra enhed under Admin → Brugere og adgang, så du ikke er låst ude, hvis telefonen bliver væk.</p>`); }
  if (gate === 'confirm') $view.innerHTML = box(`<h2>Tjek din e-mail</h2><p>Vi har sendt et link til <b>${esc(ui._gEmail)}</b>. Klik på det for at bekræfte, og log så ind her.</p><button data-act="gBack">Til login</button>`);
  if (gate === 'recovery') $view.innerHTML = box(`<h2>Nyt kodeord</h2><form id="gform"><label><span>Nyt kodeord (mindst 8 tegn)</span><input name="pw" type="password" autocomplete="new-password" required minlength="8"></label><button class="pri" value="newpw">Gem</button><p class="small" id="gerr" style="color:var(--bad)"></p></form>`);
  if (gate === 'onboard') $view.innerHTML = box(`<h2>Velkommen</h2><p>Du er logget ind som <b>${esc(ui._gEmail)}</b>, men er ikke tilknyttet et firma endnu.</p>
    <form id="gform"><h3>Har du en invitationskode?</h3><div class="row"><input name="code" placeholder="Fx K7M2Q9XA" style="text-transform:uppercase;max-width:180px"><button value="code">Brug kode</button></div>
    <h3 style="margin-top:20px">Eller opret firmaet (kun ejeren)</h3><div class="row"><input name="org" value="Sindal Vinduespolering"><button class="pri" value="org">Opret firma</button></div><p class="small" id="gerr" style="color:var(--bad)"></p></form>
    <p><button data-act="gLogout" class="link">Log ud</button></p>`);
  if (gate === 'firstdata') { const n = db.customers.filter((c) => !c.deleted).length;
    $view.innerHTML = box(`<h2>Firmaet er oprettet ✓</h2><p>Hvad skal der ligge i den fælles database?</p><div class="menu">
      ${db.settings.realData && n ? `<button class="pri" data-act="gUpload">⬆ Upload de data, der ligger på denne computer (${n} kunder)</button>` : ''}
      <button data-act="gEmpty">Start tomt – jeg importerer bagefter</button>${!db.settings.realData ? `<button data-act="gUpload">Upload testdata (til at prøve af)</button>` : ''}</div>`); }
  const f = document.getElementById('gform');
  if (f) f.onsubmit = async (e) => { e.preventDefault(); const v = e.submitter?.value; const fd = Object.fromEntries(new FormData(f)); const out = document.getElementById('gerr'); out.textContent = '';
    try {
      if (v === 'in') { ui._gEmail = fd.email.trim(); await cloud.signIn(ui._gEmail, fd.pw); await afterLogin(); }
      else if (v === 'up') { ui._gEmail = fd.email.trim(); if ((fd.pw || '').length < 8) throw new Error('Kodeord skal være mindst 8 tegn'); const r = await cloud.signUp(ui._gEmail, fd.pw); if (r.needsConfirm) { gate = 'confirm'; render(); } else await afterLogin(); }
      else if (v === 'mfa' || v === 'mfaNew') { await cloud.mfaVerify(fd.factor, fd.code); if (v === 'mfaNew') toast('To-trinslogin er slået til ✓'); await afterLogin(); }
      else if (v === 'newpw') { await cloud.updatePassword(fd.pw); toast('Kodeord gemt'); await afterLogin(); }
      else if (v === 'code') { if (!fd.code.trim()) throw new Error('Indtast koden'); await cloud.acceptInvite(fd.code); await afterLogin(true); }
      else if (v === 'org') { await cloud.createOrg(fd.org); member = null; await afterLogin(false, true); }
    } catch (err2) { out.textContent = danishAuthError(err2.message); } };
}
const danishAuthError = (m) => (/Invalid login credentials/i.test(m) ? 'Forkert e-mail eller kodeord' : /Invalid TOTP|invalid.*code/i.test(m) ? 'Forkert kode – prøv igen (koden skifter hvert 30. sekund)' : /friendly name.*exists/i.test(m) ? 'Der findes allerede en enhed med det navn' : /AAL2 required|aal2/i.test(m) ? 'Kræver to-trinslogin – log ud og ind igen' : /different from the old/i.test(m) ? 'Det nye kodeord skal være forskelligt fra det gamle' : /Password should be/i.test(m) ? 'Kodeordet er for svagt – brug mindst 8 tegn' : /reauthenticat/i.test(m) ? 'Supabase kræver ny bekræftelse – log ud og ind, og prøv igen' : /Email not confirmed/i.test(m) ? 'E-mailen er ikke bekræftet endnu – tjek din indbakke' : /already registered|already exists/i.test(m) ? 'Der findes allerede en bruger med den e-mail – log ind i stedet' : /rate limit/i.test(m) ? 'For mange forsøg – vent lidt og prøv igen' : m);

async function bootCloud() {
  const conf = cloudConf(); if (!conf) return;
  gate = 'loading'; render();
  try { cloud = conf.url === 'memory' ? new MemoryCloud() : await SupabaseCloud.create(conf); }
  catch (e) { gate = null; cloud = null; toast('Kunne ikke forbinde til databasen: ' + e.message); render(); return; }
  cloud.onAuth((ev) => { if (ev === 'PASSWORD_RECOVERY') { gate = 'recovery'; render(); } if (ev === 'SIGNED_OUT' && member) signedOut(); });
  if (/type=recovery/.test(location.hash)) { gate = 'recovery'; render(); return; }
  await afterLogin();
}
/** Efter login: find firma/rolle, start synkronisering. */
async function afterLogin(joined = false, created = false) {
  const sess = await cloud.session(); if (!sess) { gate = 'login'; return render(); }
  ui._gEmail = sess.user.email;
  // To-trinslogin: har brugeren en godkendt enhed, skal koden indtastes før data kan læses (håndhæves også i databasen)
  let mf = null;
  if (cloud.mfaStatus) { mf = await cloud.mfaStatus(); if (mf.next === 'aal2' && mf.current !== 'aal2') { ui._mfa = mf; gate = 'mfa'; return render(); } }
  const m = await cloud.membership(); if (!m) { gate = 'onboard'; return render(); }
  // admin skal have to-trinslogin
  if (created) ui._created = true; else if (ui._created) { created = true; }
  if (m.role === 'admin' && mf && !mf.factors.length) { ui._mfaNew = null; gate = 'mfaEnroll'; return render(); }
  ui._created = false;
  member = { ...m, userId: sess.user.id };
  const sk = `vindue-sync-${m.orgId}-${sess.user.id}`; let st; try { st = await KV.get(sk); } catch {}
  // Lokale data hører til den indloggede bruger (en medarbejder har kun en del af firmaets data)
  const uk = `${KEY}:${sess.user.id}`; const own = await KV.get(uk);
  if (own?.customers) { setDb(own); dbKey = uk; }
  // ny bruger på enheden; har brugeren synket før uden egne lokale data (ældre version), overtages enhedens data
  const first = !own && !st?.lastPull && !st?.hashes;
  st ||= { orgId: m.orgId }; st.orgId = m.orgId;
  // konflikter journaliseres i auditloggen i samme øjeblik, de opstår (før den tabende værdi kan gemmes overskrevet)
  syncer = new SY.SyncEngine({ backend: cloud.backend, state: st, role: m.role, onConflict: (d, c) => { S.auditSyncConflict(d, member?.userId || ui.user?.id, c); stampAudit(); } }); syncer._key = sk;
  if (created) { dbKey = uk; await persist(); KV.del(KEY); gate = 'firstdata'; return render(); }
  if (first) {
    // ny enhed/bruger: data på enheden erstattes af firmaets data
    const n = db.customers.filter((c) => !c.deleted).length;
    if (db.settings.realData && n && m.role === 'admin' && !joined && !confirm(`Data på denne enhed (${n} kunder) erstattes af firmaets fælles data. Fortsæt? (Tryk Annuller og tag en backup under Admin, hvis du er i tvivl.)`)) { await cloud.signOut(); return; }
    setDb(freshDb()); db.settings.realData = true;
  }
  if (dbKey !== uk) { dbKey = uk; await persist(); if (!own) KV.del(KEY); }
  gate = null; ui.user = users()[0]; ui.tab = member.role === 'admin' ? (ui.tab || 'kalender') : 'mobil'; ui._mobDayFor = null;
  flushOutbox(); render(); await doSync(true); if (ui.outbox?.length) { flushOutbox(); render(); } deepLink();
}
/** Åbnet fra en push-besked (?do=smsTomorrow) eller besked fra service workeren, mens appen er åben. */
function deepLink(act = new URLSearchParams(location.search).get('do')) {
  if (!act || gate) return; if (location.search.includes('do=')) history.replaceState(null, '', location.pathname + location.hash);
  if (act === 'smsTomorrow') { ui.tab = 'kalender'; render(); smsTomorrowDialog(); }
}
navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.do) deepLink(e.data.do); });
function scheduleSync() { clearTimeout(syncTimer); syncTimer = setTimeout(() => doSync(), 2500); }
async function doSync(force) {
  if (!syncer || gate || syncInfo.status === 'syncing') return;
  if (!navigator.onLine && !force) return renderNet();
  syncInfo.status = 'syncing'; syncInfo.tried = Date.now(); renderNet();
  try { stampAudit(); const r = await syncer.sync(db); syncInfo.status = 'ok'; syncInfo.at = Date.now(); syncInfo.error = null;
    // konflikter (løst automatisk) → auditloggen (synkes med op) + besked; kommer med i næste synk
    const nc = syncer.newConflicts.splice(0); if (nc.length) { toast(`${nc.length} synk-konflikt(er) løst automatisk – se Admin → Brugere og adgang`); scheduleSync(); } // allerede i auditloggen (onConflict)
    if (r.pulled && isAdmin() && S.settleExtras(db)) { missedAll = null; scheduleSync(); } // samme ekstraopgave registreret på to enheder: kun ét besøg beholder den
    await persist(); await KV.set(syncer._key, syncer.s);
    if (r.pulled) { S.planAhead(db, D.addDays(todayIso(), 120)); softRender(); } else renderNet();
    autoEconomic(); notifyFlags(); uploadPushPlan();
  } catch (e) { syncInfo.status = 'error'; syncInfo.tried = Date.now(); syncInfo.error = e.message; renderNet(); if (force) toast('Synkronisering fejlede: ' + e.message);
    // gem straks (også ved fejl): konflikter fra denne synk ligger i auditloggen i db, og kvitterede skrivninger i synktilstanden
    try { await persist(); await KV.set(syncer._key, syncer.s); } catch {}
    const nc = syncer.newConflicts.splice(0); if (nc.length) toast(`${nc.length} synk-konflikt(er) løst automatisk – se Admin → Brugere og adgang`); }
}
/** SMS til kunderne på næste arbejdsdag (fra advarselsbjælken eller push-beskeden). */
function smsTomorrowDialog() {
  const nd = D.nextWorkday(D.addDays(todayIso(), 1), db.closedDays);
  const mine = db.visits.filter((v) => v.plannedDate === nd && v.status === 'planlagt' && (isAdmin() || route(v.routeId)?.employeeId === ui.user.employeeId));
  return smsListDialog(mine, null, `SMS til ruten ${fmt(nd)} (${mine.length})`, db.templates.varsel, true);
}
/** Push: læg planen op (hvilke besøg der skal have SMS hvilken dag) – kun admin, kun når push er slået til. */
function uploadPushPlan() {
  if (!cloud?.c || !member || member.role !== 'admin' || !db.settings.pushOn || !isAdmin()) return;
  const rows = PU.buildPlan(db, todayIso(), (v) => !!D.normalizePhone(cust(v.customerId)?.phone));
  PU.uploadPlan(cloud.c, member.orgId, rows).catch(() => {});
}
const REPO_SB = 'https://github.com/jimsmedegaardterp-cell/Praktik/blob/main/vindue/supabase';
function pushKeysDialog() {
  const again = !!db.settings.vapidPublic;
  if (again && !confirm('Der er allerede lavet push-nøgler. Nye nøgler betyder, at du skal lægge dem ind i Supabase igen og slå push til på telefonen igen. Fortsæt?')) return;
  PU.makeVapid().then((k) => {
    db.settings.vapidPublic = k.publicKey; S.audit(db, ui.user.id, 'push.keys', '-'); save();
    const subj = 'mailto:' + (db.settings.firm?.email || 'info@ditdomæne.dk');
    const row = (name, val) => `<div style="margin:6px 0"><b>${name}</b><div class="row"><input readonly value="${esc(val)}" style="flex:1;font-family:monospace;font-size:12px"><button type="button" class="small" data-copy="${esc(val)}">Kopiér</button></div></div>`;
    openDlg(`<h2>🔑 Push-nøgler</h2><p class="small">Læg de tre værdier ind i <b>Supabase → Edge Functions → Secrets</b> (navnene skal stå præcis sådan). Den private nøgle vises <b>kun nu</b> og gemmes ikke i appen – del den aldrig med nogen.</p>
      ${row('VAPID_PUBLIC', k.publicKey)}${row('VAPID_PRIVATE', k.privateKey)}${row('VAPID_SUBJECT', subj)}
      <p class="small mute">Ret evt. e-mailen i VAPID_SUBJECT til din egen (info@…).</p>`, null, 'Færdig');
    document.querySelectorAll('#dlgBody [data-copy]').forEach((b) => (b.onclick = () => navigator.clipboard?.writeText(b.dataset.copy).then(() => { b.textContent = '✓ Kopieret'; }).catch(() => toast('Markér og kopiér teksten'))));
    pushCard();
  }).catch((e) => toast('Kunne ikke lave nøgler: ' + e.message));
}
async function pushCard() {
  const el = document.getElementById('pushCard'); if (!el) return;
  const head = '<h2>📱 Push-påmindelse om SMS</h2><p class="small">Besked på telefonen kl. ' + (Number(db.settings.pushHour) || 16) + ' hver arbejdsdag, hvis der mangler SMS til kunderne på næste arbejdsdag (fredag → mandag) – også når appen er lukket. Tryk på beskeden åbner SMS-listen. Kommer ikke, hvis alle har fået SMS.</p>';
  if (!cloud?.c || !member || member.role !== 'admin') { el.innerHTML = head + '<p class="small mute">Kræver login med den fælles database (Supabase).</p>'; return; }
  if (!PU.supported()) { el.innerHTML = head + '<p class="small mute">Denne browser kan ikke modtage push. Brug Chrome på din Android-telefon (appen installeret på hjemmeskærmen).</p>'; return; }
  const sub = await PU.currentSub().catch(() => null); const row = sub ? await PU.myRow(cloud.c).catch(() => null) : null; const on = !!(sub && row);
  const hours = [12, 13, 14, 15, 16, 17, 18, 19, 20].map((h) => `<option value="${h}" ${h === (row?.hour ?? (Number(db.settings.pushHour) || 16)) ? 'selected' : ''}>kl. ${h}</option>`).join('');
  el.innerHTML = head + `<ol class="small" style="padding-left:18px;margin:6px 0">
      <li>Engang i Supabase: <b>SQL Editor</b> → kør <a href="${REPO_SB}/push.sql" target="_blank" rel="noopener">push.sql</a>. <b>Edge Functions</b> → ny funktion <code>push</code> → indsæt <a href="${REPO_SB}/functions/push/index.ts" target="_blank" rel="noopener">index.ts</a> → slå <b>Verify JWT</b> fra → Deploy.</li>
      <li>${db.settings.vapidPublic ? '✓ Nøgler lavet' : 'Lav nøgler og læg dem i Supabase → Edge Functions → Secrets'} <button class="small" data-act="pushKeys">${db.settings.vapidPublic ? 'Lav nye nøgler …' : '🔑 Lav push-nøgler'}</button></li>
      <li>Slå til på telefonen (åbn Admin på telefonen): ${on ? `<span class="pill ok">Til på denne enhed</span> <select id="pushHour">${hours}</select> <button class="small" data-act="pushTest">Send test</button> <button class="small" data-act="pushOff">Slå fra</button>` : `<button class="small pri" data-act="pushOn" ${db.settings.vapidPublic ? '' : 'disabled'}>🔔 Slå push til på denne enhed</button>`}</li></ol>
    <p class="small mute">Sikkerhed: ingen hemmeligheder i appen eller i SQL'en – den private nøgle ligger kun i Supabase. Kun admin kan tilmelde sig.</p>`;
  const hs = document.getElementById('pushHour'); if (hs) hs.onchange = async () => { try { await PU.setHour(cloud.c, +hs.value); db.settings.pushHour = +hs.value; save(); toast(`Påmindelse kl. ${hs.value}`); pushCard(); } catch (e) { toast(e.message); } };
}
/** Denne enheds id og et genkendeligt navn (til "automatikken kører på …"). */
function thisDevice() {
  let d; try { d = JSON.parse(localStorage.getItem('vindue-device')); } catch {}
  if (!d?.id) { const ua = navigator.userAgent; const kind = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows-pc' : 'Computer';
    d = { id: 'dev_' + Math.random().toString(36).slice(2, 10), name: kind + ' ' + Math.random().toString(36).slice(2, 5).toUpperCase() }; localStorage.setItem('vindue-device', JSON.stringify(d)); }
  return d;
}
/** Automatik (kun admin, kun når e-conomic er slået til, kun på én enhed): fakturér færdigmeldte besøg og hent betalingsstatus. */
let autoBusy = false;
async function autoEconomic() {
  if (autoBusy || !ecoReal() || gate || !navigator.onLine || S.economicLeftovers(db)) return; autoBusy = true; // en tidligere opsætning skal ryddes først
  try {
    if (!db.settings.economic.autoFrom) { db.settings.economic.autoFrom = new Date().toISOString(); await save(); } // allerede slået til før denne version
    const manual = !db.settings.economic.autoDevice; if (!manual && !S.mayRunAuto(db.settings, thisDevice())) return; // automatik: kun på den valgte enhed (#117 R3) – også betalingsstatus
    const api = ecoApi(); const r = manual ? (S.resumeStuck(db, ui.user) ? [1] : []) : await S.autoInvoice(db, ui.user, api, { from: db.settings.economic.autoFrom, device: thisDevice() }); // uden automatik laves der aldrig fakturaer her
    const last = +(localStorage.getItem('vindue-paysync') || 0);
    if (Date.now() - last > 3 * 3600e3 && liveLinks().some((l) => l.status === 'kladde' || (l.status === 'bogført' && l.payment !== 'betalt'))) { await S.syncPayments(db, api, ui.user); localStorage.setItem('vindue-paysync', String(Date.now())); r.push(1); }
    if (r.length) { await save(); softRender(); }
  } catch (e) { console.warn('Automatisk fakturering', e); }
  finally { autoBusy = false; }
}
setInterval(() => { if (document.visibilityState === 'visible') autoEconomic(); }, 60000);
/** Tegn kun forfra, når brugeren ikke er i gang med at skrive eller har en dialog åben (ellers når de er færdige). */
let renderPending = false;
const busy = () => document.getElementById('dlg')?.open || (document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) && document.activeElement.id !== 'user');
function softRender() { if (busy()) { renderPending = true; renderNet(); } else { renderPending = false; render(); } }
document.addEventListener('focusout', () => setTimeout(() => { if (renderPending && !busy()) softRender(); }, 300));
document.getElementById('dlg')?.addEventListener('close', () => setTimeout(() => { if (renderPending && !busy()) softRender(); }, 300));
/** Logposter skrevet af den indloggede medarbejder mærkes med medarbejder-id (så de må gemmes/ses af vedkommende). */
/** Synk-konflikter på denne enhed (løst automatisk efter faste regler; begge versioner gemt). */
function syncConflictsHtml() {
  const cs = (syncer?.s.conflicts || []).slice(-30).reverse(); if (!cs.length) return '';
  const what = (c) => { const d = c.local || c.server || {}; return c.kind === 'visit' ? `besøg ${esc(cust(d.customerId)?.name || c.id)} ${d.plannedDate ? fmt(d.plannedDate) : ''}` : `${esc(c.kind)} ${esc(d.name || c.id)}`; };
  return `<details class="small"><summary>Synk-konflikter på denne enhed (${syncer.s.conflicts.length})</summary><p class="mute">Samme post blev ændret to steder. De er løst automatisk (fx vinder en udførelse altid over en flytning, udsættelse eller aflysning). Begge versioner er gemt fuldt i auditloggen (synkes til serveren); her vises de seneste ${Math.min(30, syncer.s.conflicts.length)}.</p>
    <table>${cs.map((c) => `<tr><td>${esc(new Date(c.at).toLocaleString('da-DK'))}</td><td>${what(c)}</td><td>${esc(c.note)}</td><td>${c.take === 'server' ? 'den anden enheds version' : c.take === 'merge' ? 'flettet' : 'denne enheds version'}</td></tr>`).join('')}</table></details>`;
}
function stampAudit() { if (!member) return; for (const a of db.audit || []) { if (a.byEmp) continue; if (a.by === member.userId) a.byEmp = member.employeeId || null; } }
async function logout() { if (syncer && syncer.pending(db).length && navigator.onLine) await doSync(true); await cloud.signOut(); await signedOut(); }
/** Skift kodeord (kræver det nuværende, så en ulåst telefon ikke kan overtages). */
function changePassword() {
  openDlg(`<h2>Skift kodeord</h2><p class="small mute">${esc(member.email)}</p>
    <label><span>Nuværende kodeord</span><input name="old" type="password" autocomplete="current-password" required></label>
    <label><span>Nyt kodeord (mindst 8 tegn)</span><input name="pw" type="password" autocomplete="new-password" required minlength="8"></label>
    <label><span>Gentag nyt kodeord</span><input name="pw2" type="password" autocomplete="new-password" required minlength="8"></label>`, async (f) => {
    if (f.pw.length < 8) return 'Kodeord skal være mindst 8 tegn';
    if (f.pw !== f.pw2) return 'De to nye kodeord er ikke ens';
    if (f.pw === f.old) return 'Det nye kodeord er det samme som det gamle';
    if (!(await cloud.checkPassword(member.email, f.old))) return 'Det nuværende kodeord er forkert';
    try { await cloud.updatePassword(f.pw); } catch (e) { return danishAuthError(e.message); }
    toast('Kodeord ændret');
  });
}
/** Efter log ud: gem brugerens data og fjern dem fra skærmen/hukommelsen. */
async function signedOut() { member = null; syncer = null; gate = 'login'; await persist(); if (dbKey !== KEY) { setDb(freshDb()); dbKey = KEY; } render(); }
setInterval(() => { if (syncer && document.visibilityState === 'visible') doSync(); }, 30000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') doSync(); });
window.addEventListener('online', () => doSync());

/** Admin: brugere, invitationer og forbindelse */
/** Admin: forbindelse og opsætning af e-conomic */
async function ecoCard() {
  const el = document.getElementById('ecoCard'); if (!el) return;
  const cfg = (db.settings.economic ||= {});
  const head = `<h2>e-conomic</h2>`;
  if (!cloud?.economic || !member) { el.innerHTML = head + '<p class="small mute">Kræver login i den fælles database (Supabase) – ikke i testdatabasen.</p>'; return; }
  if (member.role !== 'admin') { el.innerHTML = head + '<p class="small mute">Kun admin.</p>'; return; }
  el.innerHTML = head + '<p class="small mute">Forbinder …</p>';
  let info, opts;
  try { info = await cloud.economic('ping', { app: ECO_APP }); opts = ui._ecoOpts || (ui._ecoOpts = await cloud.economic('options', { app: ECO_APP })); }
  catch (e) { el.innerHTML = head + `<p class="warn-t">${esc(e.message)}</p><p class="small">Opsætning: se <b>vindue/supabase/OPSÆTNING.md → e-conomic</b>. Fakturering kører i øve-udgave, indtil forbindelsen virker.</p><button data-act="ecoRetry">Prøv igen</button>`; return; }
  const sel = (key, list, label, fmt = (x) => `${x.id} · ${x.name}`) => `<label><span>${label}</span><select data-eco="${key}"><option value="">– vælg –</option>${list.map((x) => `<option value="${esc(x.id)}" ${String(cfg[key] ?? '') === String(x.id) ? 'selected' : ''}>${esc(fmt(x))}</option>`).join('')}</select></label>`;
  // nyt regnskab? (fx skift fra prøveregnskab til det rigtige) – gamle fakturaer og kundenumre må ikke blandes med det nye
  if ((info.minApp ?? null) !== (cfg.minApp ?? null)) { cfg.minApp = info.minApp ?? null; save(); } // S.jointAllowed
  const ag = String(info.agreementNumber || '');
  if (ag && S.confirmAgreement(db, ag)) save(); // helt ny opsætning uden gamle data
  const known = cfg.confirmedAgreement || cfg.agreementNumber;
  if (ag && known && known !== ag) {
    const n = db.invoiceLinks.filter((l) => !l.archived).length; ui._ecoAg = ag;
    el.innerHTML = head + `<div class="warnbox"><b>Forbundet til ${esc(info.company || '')} (aftale ${esc(ag)})</b> – før: aftale ${esc(known)}.<br>
      Er det dit <b>rigtige regnskab</b>? Så skal appen skifte: ${n} fakturaer fra det gamle regnskab arkiveres (vises ikke og hentes ikke status på), kundernes numre i e-conomic glemmes (de kobles eller oprettes i det nye regnskab, første gang de faktureres), opsætningen skal vælges igen, og automatisk fakturering starter først, når du slår den til – kun besøg færdigmeldt derefter faktureres (dem før har SkvizBiz faktureret).
      <div class="row" style="margin-top:8px"><button class="pri" data-act="ecoSwitch">Ja, skift til dette regnskab</button></div></div>`;
    return;
  }
  const need = ['layout', 'paymentTerms', 'vatZone', 'customerGroup', 'product'];
  const left = S.economicLeftovers(db); ui._ecoAg = ag;
  const missing = need.filter((k) => !cfg[k]); const freeC = db.customers.filter((c) => !c.deleted && D.isVatFree(c)); const freeOk = cfg.vatZoneFree && String(cfg.vatZoneFree) !== String(cfg.vatZone);
  el.innerHTML = head + `<p class="small">✓ Forbundet til <b>${esc(info.company || '')}</b> (aftale ${esc(info.agreementNumber)})</p>
    ${left ? `<div class="warnbox"><b>Der ligger data fra en tidligere opsætning:</b> ${left.links} fakturaer og ${left.customers} kundenumre. Er de fra et prøveregnskab, så ryd dem, før du fakturerer i ${esc(info.company || 'dette regnskab')}: fakturaerne arkiveres, kundenumrene i e-conomic glemmes, og opsætningen herunder vælges igen. Kunder, aftaler og besøg i appen ændres ikke, og intet slettes i e-conomic.
      <div class="row" style="margin-top:8px"><button class="pri" data-act="ecoSwitch">Ryd, og start forfra med dette regnskab</button></div></div>` : ''}
    <div class="grid">${sel('customerGroup', opts.customerGroups, 'Kundegruppe for nye kunder')}${sel('paymentTerms', opts.paymentTerms, 'Betalingsbetingelse')}${sel('vatZone', opts.vatZones, 'Momszone')}${freeC.length || cfg.vatZoneFree ? sel('vatZoneFree', opts.vatZones, 'Momszone til momsfri kunder') : ''}
    ${sel('layout', opts.layouts, 'Fakturalayout')}${sel('product', opts.products, 'Vare på fakturalinjer', (x) => `${x.id} · ${x.name}`)}</div>
    ${freeC.length ? `<p class="${freeOk ? 'small mute' : 'warnbox small'}">${freeC.length} momsfri ${freeC.length === 1 ? 'kunde' : 'kunder'}: ${freeC.slice(0, 20).map((c) => `<a href="#" data-cust="${c.id}">${esc(c.name)}</a>`).join(', ')}${freeC.length > 20 ? ' …' : ''}. ${freeOk ? 'De faktureres med momszonen til momsfri kunder.' : '<b>De kan ikke faktureres, før du har valgt en momszone uden moms til dem.</b>'} Skal en kunde have moms på, så sæt flueben ved "Momspligtig" på kundekortet.</p>` : ''}
    ${(() => { const cnt = {}; for (const c of db.customers) if (!c.deleted) { const d = String(c.paymentDays ?? 8); cnt[d] = (cnt[d] || 0) + 1; }
      const ds = Object.keys(cnt).sort((a, b) => a - b); if (ds.length < 2 && !cfg.termByDays) return '';
      return `<h3>Betalingsbetingelse pr. kunde</h3><p class="small mute">Kunderne har forskellige betalingsfrister (fra SkvizBiz / kundekortet). Vælg hvilken betingelse i e-conomic hver frist svarer til – ellers bruges standard ovenfor. Opret de manglende betingelser i e-conomic (Indstillinger → Betalingsbetingelser) og tryk "Genindlæs lister".</p>
        <div class="grid">${ds.map((d) => `<label><span>${d} dage (${cnt[d]} kunder)</span><select data-term="${d}"><option value="">Standard</option>${opts.paymentTerms.map((x) => `<option value="${esc(x.id)}" ${String(cfg.termByDays?.[d] ?? '') === String(x.id) ? 'selected' : ''}>${esc(x.id + ' · ' + x.name)}</option>`).join('')}</select></label>`).join('')}</div>`; })()}
    <h3>Bogføring</h3><label class="small"><input type="checkbox" data-eco="autoBook" ${cfg.autoBook === true ? 'checked' : ''}> Appen bogfører selv fakturaerne (ellers <b>kun kladder</b>, som du bogfører i e-conomic)</label><br>
    <label class="small"><input type="checkbox" data-eco="sendEmail" ${cfg.sendEmail === false ? '' : 'checked'}> Send fakturaen pr. mail ved bogføring (kunder med e-mail og fakturatype "Email")</label><br>
    <label class="small"><input type="checkbox" data-eco="enabled" ${cfg.enabled ? 'checked' : ''} ${!cfg.enabled && (missing.length || left) ? 'disabled' : ''}> <b>Brug e-conomic til fakturering</b>${!cfg.enabled && left ? ' – ryd den tidligere opsætning ovenfor først' : missing.length ? ' – udfyld felterne ovenfor først' : ''}</label>
    ${cfg.autoFrom ? `<p class="small">Automatisk fakturering af besøg færdigmeldt efter <b>${fmtTs(cfg.autoFrom)}</b>. ${cfg.invoiceFrom ? 'Ældre besøg er faktureret i SkvizBiz og vises ikke i faktureringskøen.' : 'Ældre besøg kan faktureres manuelt under Fakturering.'}</p>` : ''}<p class="small mute">Når den er slået til, laver "Fakturering" ${cfg.autoBook === true ? 'rigtige fakturaer' : 'kladder'} i e-conomic. Nye kunder oprettes med samme kundenummer som i appen. Findes nummeret eller navnet allerede, vælger du kunden selv, og eksisterende kundekort ændres kun, når du beder om det. Kontant registrerer du selv i e-conomic.</p>
    <div class="row"><button data-act="ecoRetry">Genindlæs lister</button></div>`;
  el.querySelectorAll('[data-term]').forEach((x) => (x.onchange = () => { cfg.termByDays ||= {}; if (x.value) cfg.termByDays[x.dataset.term] = Number(x.value); else delete cfg.termByDays[x.dataset.term];
    S.audit(db, ui.user.id, 'economic.termByDays', x.dataset.term, { value: x.value }); save(); toast('Gemt'); }));
  el.querySelectorAll('[data-eco]').forEach((x) => (x.onchange = () => { const k = x.dataset.eco;
    if (k === 'autoBook' && x.checked && !confirm('Skal appen selv bogføre? Bogførte fakturaer kan ikke fortrydes – kun krediteres.')) { x.checked = false; return; }
    cfg[k] = x.type === 'checkbox' ? x.checked : x.value === '' ? null : (k === 'product' ? x.value : Number(x.value));
    if (k === 'enabled' && x.checked && !cfg.autoFrom) cfg.autoFrom = new Date().toISOString(); // gamle besøg faktureres ikke automatisk
    if (k === 'enabled' && x.checked && cfg.setInvoiceFrom) { cfg.invoiceFrom = cfg.autoFrom; delete cfg.setInvoiceFrom; } // skæringsdato: ældre besøg er faktureret i SkvizBiz
    S.audit(db, ui.user.id, 'economic.settings', k, { value: cfg[k] }); save(); ecoCard(); }));
}
async function cloudCard() {
  const el = document.getElementById('cloudCard'); if (!el) return;
  if (!cloud || !member) { const c = cloudConf();
    el.innerHTML = `<h2>Fælles database og login</h2><p class="small">Appen kører <b>kun lokalt i denne browser</b>. Forbind til Supabase for at få login, medarbejderadgang og samme data på PC og telefon.</p>
      <div class="grid"><label><span>Supabase Project URL</span><input id="cfUrl" value="${esc(c?.url || '')}" placeholder="https://xxxx.supabase.co"></label><label><span>Anon / publishable key</span><input id="cfKey" value="${esc(c?.anonKey || '')}"></label></div>
      <div class="row"><button class="pri" data-act="cfSave">Forbind</button><button data-act="cfMemory">Prøv med testdatabase i browseren</button></div>
      <p class="small mute">Se vindue/supabase/OPSÆTNING.md. Brug kun den offentlige anon-nøgle – aldrig service_role.</p>`; return; }
  el.innerHTML = `<h2>Brugere og adgang</h2><p class="small mute">Firma: <b>${esc(member.orgName || '')}</b> · du er <b>${esc(member.email)}</b> (${member.role}) · ${cloudConf()?.url === 'memory' ? 'testdatabase i browseren' : 'Supabase'}</p><p class="mute small">Henter …</p>`;
  if (member.role !== 'admin') return;
  try {
    const [ms, inv] = await Promise.all([cloud.members(member.orgId), cloud.invites(member.orgId)]);
    el.innerHTML = `<h2>Brugere og adgang</h2><p class="small mute">Firma: <b>${esc(member.orgName || '')}</b> · ${cloudConf()?.url === 'memory' ? 'testdatabase i browseren' : 'Supabase'}</p>
      <table class="stack"><tr><th>Bruger</th><th>Rolle</th><th>Medarbejder i appen</th><th></th></tr>${ms.map((x) => `<tr><td>${esc(x.email || x.user_id)}</td><td>${x.role === 'admin' ? 'Admin' : 'Medarbejder'}</td><td>${esc(emp(x.employee_id)?.name || '–')}</td><td>${x.user_id === member.userId ? '<span class="small mute">dig</span>' : `<button class="bad small" data-act="cmRemove" data-id="${x.user_id}">Fjern adgang</button>`}</td></tr>`).join('')}</table>
      <h3>Invitér</h3><div class="row"><select id="ivEmp">${db.employees.filter((e) => !e.inactive).map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('')}</select><select id="ivRole"><option value="medarbejder">Medarbejder</option><option value="admin">Admin</option></select><button class="pri" data-act="ivCreate">Lav invitationskode</button></div>
      <p class="small mute">Giv koden til personen. De åbner appen, opretter en bruger med deres egen e-mail og indtaster koden. Koden virker én gang i 14 dage.</p>
      ${inv.length ? `<table class="stack"><tr><th>Kode</th><th>Til</th><th>Udløber</th><th></th></tr>${inv.map((i) => `<tr><td><b class="code">${esc(i.code)}</b></td><td>${esc(emp(i.employee_id)?.name || '')} (${i.role})</td><td class="small">${esc(String(i.expires_at).slice(0, 10))}</td><td><button class="small" data-act="ivDel" data-id="${esc(i.code)}">Slet</button></td></tr>`).join('')}</table>` : ''}
      <h3>To-trinslogin (dig)</h3><div id="mfaList" class="small mute">Henter …</div>
      ${syncConflictsHtml()}
      <div class="row" style="margin-top:10px"><button data-act="syncNow">Synkronisér nu</button><button data-act="chPw">Skift kodeord</button><button data-act="logout">Log ud</button></div>`;
    if (cloud.mfaStatus) { const mf = await cloud.mfaStatus(); const box = document.getElementById('mfaList');
      if (box) box.outerHTML = `<table>${mf.factors.map((f) => `<tr><td>🔐 ${esc(f.name)}</td><td class="small mute">tilføjet ${esc(String(f.created || '').slice(0, 10))}</td><td><button class="small" data-act="mfaDel" data-id="${esc(f.id)}">Fjern</button></td></tr>`).join('') || '<tr><td class="mute">Ingen enheder</td></tr>'}</table>
        <div class="row"><button data-act="mfaAdd">+ Tilføj ekstra enhed</button></div><p class="small mute">Anbefalet: to enheder (fx telefon + kodeordsmanager), så du ikke låses ude, hvis telefonen bliver væk.</p>`; }
  } catch (e) { el.innerHTML += `<p class="warn-t">${esc(e.message)}</p>`; }
}
/** Ekstra enhed til to-trinslogin */
async function addMfaDevice() {
  const name = (prompt('Navn på enheden (fx "1Password" eller "Ekstra telefon")', 'Ekstra enhed') || '').trim(); if (!name) return;
  let n; try { n = await cloud.mfaEnroll(name); } catch (e) { return toast(danishAuthError(e.message)); }
  openDlg(`<h2>Tilføj enhed: ${esc(name)}</h2>${n.qr ? `<p style="text-align:center"><img src="${n.qr}" alt="QR-kode" style="width:200px;height:200px;background:#fff;padding:8px;border-radius:8px"></p>` : ''}
    <p class="small">Eller indtast nøglen: <b class="code" style="word-break:break-all">${esc(n.secret)}</b></p>
    <label><span>Kode fra den nye enhed</span><input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required></label>`, async (f) => {
    try { await cloud.mfaVerify(n.id, f.code); } catch (e) { return danishAuthError(e.message); }
    toast('Enhed tilføjet ✓');
  });
}

const sel = document.getElementById('user');
function renderUserSelect() { sel.hidden = !!gate; sel.innerHTML = users().map((u) => `<option value="${u.id}" ${u.id === ui.user?.id ? 'selected' : ''}>${esc(u.name)}</option>`).join('') + (member ? `<option value="__pw">Skift kodeord</option><option value="__logout">Log ud (${esc(member.email)})</option>` : ''); }
renderUserSelect();
sel.onchange = () => { if (sel.value === '__logout') return logout(); if (sel.value === '__pw') { renderUserSelect(); return changePassword(); } ui.user = users().find((u) => u.id === sel.value); ui.customer = null; if (!isAdmin()) ui.tab = 'mobil'; render(); };
window.addEventListener('online', () => { ui.offline = false; flushOutbox(); render(); });
window.addEventListener('offline', () => { ui.offline = true; render(); });
// planlæg løbende 120 dage frem
S.planAhead(db, D.addDays(todayIso(), 120));
render();
bootCloud().then(() => { if (!cloud) { if (ui.outbox?.length) { flushOutbox(); render(); } deepLink(); } });
