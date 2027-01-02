// Dagsplan: rækkefølge for ALLE dagens besøg på tværs af faste ruter – gemmes pr. dag (db.dayPlans[dato]),
// de faste ruters rækkefølge røres ikke. Køretider: Google Maps Routes API (hvis nøgle) ellers luftlinje-skøn.
const R = 6371, rad = Math.PI / 180;
export const km = (a, b) => { if (a?.lat == null || b?.lat == null) return null; const dLa = (b.lat - a.lat) * rad, dLo = (b.lng - a.lng) * rad;
  return 2 * R * Math.asin(Math.sqrt(Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLo / 2) ** 2)); };
/** Luftlinje-skøn for køretid: vej ≈ 1,3 × luftlinje, 50 km/t. */
export const estLeg = (a, b) => { const k = km(a, b); return k == null ? { sec: null, m: null } : { sec: Math.round((k * 1.3) / 50 * 3600), m: Math.round(k * 1300) }; };

/** "Som faste ruter": ruterne efter hinanden i den rækkefølge de står (rutens faste rækkefølge inde i hver). */
export function routeOrder(visits, routes) {
  const byRoute = new Map(); for (const v of visits) byRoute.set(v.routeId || '', [...(byRoute.get(v.routeId || '') || []), v]);
  const out = [];
  for (const [rid, vs] of byRoute) { const o = routes.find((r) => r.id === rid)?.order || []; vs.sort((a, b) => ((o.indexOf(a.addressId) + 1 || 999) - (o.indexOf(b.addressId) + 1 || 999)) || String(a.id).localeCompare(String(b.id))); out.push(...vs); } // samme sortering som rutesiden
  return out.map((v) => v.id);
}

/**
 * Som routeOrder, men når flere ruter kører samme dag, vælges den rækkefølge (og retning) af ruterne, der giver kortest tur
 * fra start, gennem alle ruter og hjem (luftlinje). Inde i hver rute bevares rutens faste rækkefølge.
 */
export function routeOrderBest(visits, routes, addrOf, start) {
  const base = routeOrder(visits, routes); const byId = new Map(visits.map((v) => [v.id, v]));
  const groups = []; for (const id of base) { const v = byId.get(id); const g = groups[groups.length - 1]; if (g && g.rid === (v.routeId || '')) g.ids.push(id); else groups.push({ rid: v.routeId || '', ids: [id] }); }
  if (groups.length < 2 || groups.length > 6) return base;
  const P = (id) => addrOf(byId.get(id)); const d = (a, b) => { const k = km(a, b); return k == null ? 0 : k; };
  const inner = groups.map((g) => { let s = 0; for (let i = 1; i < g.ids.length; i++) s += d(P(g.ids[i - 1]), P(g.ids[i])); return s; });
  let best = null; const n = groups.length; const perm = [...Array(n).keys()];
  const rec = (k) => { if (k === n) { for (let mask = 0; mask < (1 << n); mask++) { let cost = 0, prev = start?.lat != null ? start : null;
        for (const gi of perm) { const g = groups[gi]; const rev = (mask >> gi) & 1; const first = P(rev ? g.ids[g.ids.length - 1] : g.ids[0]), last = P(rev ? g.ids[0] : g.ids[g.ids.length - 1]); if (prev) cost += d(prev, first); cost += inner[gi]; prev = last; }
        if (start?.lat != null && prev) cost += d(prev, start);
        if (!best || cost < best.cost - 1e-9) best = { cost, order: perm.flatMap((gi) => ((mask >> gi) & 1 ? [...groups[gi].ids].reverse() : groups[gi].ids)) }; } return; }
    for (let i = k; i < n; i++) { [perm[k], perm[i]] = [perm[i], perm[k]]; rec(k + 1); [perm[k], perm[i]] = [perm[i], perm[k]]; } };
  rec(0); return best.order;
}
/** Lokal optimering (nærmeste nabo + 2-opt) på en omkostningsfunktion cost(i,j) over punkter 0..n-1; start = indeks n (depot) eller null. */
export function optimize(n, cost, depot = null) {
  if (n <= 2) return [...Array(n).keys()];
  const left = new Set([...Array(n).keys()]); const tour = [];
  let cur = depot; if (cur == null) { cur = 0; left.delete(0); tour.push(0); }
  while (left.size) { let best = null, bc = Infinity; for (const j of left) { const c = cost(cur, j); if (c < bc) { bc = c; best = j; } } tour.push(best); left.delete(best); cur = best; }
  const len = (t) => { let s = depot != null ? cost(depot, t[0]) + cost(t[t.length - 1], depot) : 0; for (let i = 1; i < t.length; i++) s += cost(t[i - 1], t[i]); return s; };
  let improved = true, guard = 0;
  while (improved && guard++ < 50) { improved = false;
    for (let i = 0; i < tour.length - 1; i++) for (let k = i + 1; k < tour.length; k++) {
      const t2 = [...tour.slice(0, i), ...tour.slice(i, k + 1).reverse(), ...tour.slice(k + 1)];
      if (len(t2) + 1e-9 < len(tour)) { tour.splice(0, tour.length, ...t2); improved = true; } } }
  return tour;
}
/** Forbedr en tur: 2-opt (vend et stykke) + or-opt (flyt 1–3 stop et andet sted hen), til intet hjælper. depot = start/slut (null = åben tur). */
export function improveTour(tour, cost, depot = null) {
  const t = [...tour]; const n = t.length; if (n < 3) return t;
  const c = (a, b) => (a == null || b == null ? 0 : cost(a, b));
  const at = (i) => (i < 0 || i >= t.length ? depot : t[i]);
  for (let round = 0, better = true; better && round < 60; round++) { better = false;
    for (let i = 0; i < n - 1; i++) for (let k = i + 1; k < n; k++) { // 2-opt
      const d = c(at(i - 1), t[k]) + c(t[i], at(k + 1)) - c(at(i - 1), t[i]) - c(t[k], at(k + 1));
      if (d < -1e-9) { for (let a = i, b = k; a < b; a++, b--) [t[a], t[b]] = [t[b], t[a]]; better = true; } }
    for (let L = 1; L <= 3; L++) for (let i = 0; i + L <= n; i++) { // or-opt
      const seg = t.slice(i, i + L); const p = at(i - 1), q = at(i + L);
      const gain = c(p, seg[0]) + c(seg[L - 1], q) - c(p, q); let best = -1e-9, bj = -1, rev = false;
      const rest = [...t.slice(0, i), ...t.slice(i + L)];
      for (let j = 0; j <= rest.length; j++) { if (j === i) continue; const a = j ? rest[j - 1] : depot, b = j < rest.length ? rest[j] : depot;
        const add = c(a, seg[0]) + c(seg[L - 1], b) - c(a, b), addR = c(a, seg[L - 1]) + c(seg[0], b) - c(a, b);
        if (add - gain < best) { best = add - gain; bj = j; rev = false; } if (L > 1 && addR - gain < best) { best = addR - gain; bj = j; rev = true; } }
      if (bj >= 0) { const s2 = rev ? [...seg].reverse() : seg; t.splice(0, n, ...rest.slice(0, bj), ...s2, ...rest.slice(bj)); better = true; } }
  }
  return t;
}
/** Dagens bedste rækkefølge (luftlinje): besøg på samme adresse køres samlet; bedste af rutens rækkefølge forbedret og en frisk tur. Uden koordinater: til sidst. */
export function bestDayOrder(visits, routes, addrOf, start) {
  const base = routeOrderBest(visits, routes, addrOf, start); const byId = new Map(visits.map((v) => [v.id, v]));
  const stops = []; const at = new Map(); const noPos = [];
  for (const id of base) { const v = byId.get(id); const a = addrOf(v); if (a?.lat == null) { noPos.push(id); continue; }
    const k = v.addressId || id; if (!at.has(k)) { at.set(k, stops.length); stops.push({ a, ids: [] }); } stops[at.get(k)].ids.push(id); }
  if (stops.length < 3) return [...stops.flatMap((s) => s.ids), ...noPos];
  const depot = start?.lat != null ? stops.length : null; const P = [...stops.map((s) => s.a), ...(depot != null ? [start] : [])];
  const cost = (i, j) => km(P[i], P[j]) ?? 50;
  const len = (t) => { let s = depot != null ? cost(depot, t[0]) + cost(t[t.length - 1], depot) : 0; for (let i = 1; i < t.length; i++) s += cost(t[i - 1], t[i]); return s; };
  const a = improveTour([...Array(stops.length).keys()], cost, depot); const b = improveTour(optimize(stops.length, cost, depot), cost, depot);
  return [...(len(b) < len(a) - 1e-9 ? b : a).flatMap((i) => stops[i].ids), ...noPos];
}
/* ---------------- Kundens tidsrum på dagen ----------------
 * info(id) → { a: punkt, key: adresse, min: arbejde, win: { from, to } | null }. Ankomst = starttid + kørsel + arbejde hos de forrige + ventetid. Kommer man for tidligt, ventes der.
 */
const UNKNOWN_LEG = 10; // minutter til/fra en adresse uden koordinater
/** Besøg på samme adresse efter hinanden er ét stop: én ankomst, og tillægget pr. adresse tæller én gang. */
function stopsOf(order, info, stopMin) {
  const out = []; for (const id of order) { const x = info(id), g = out.at(-1); if (g && g.key === x.key) { g.ids.push(id); g.min += x.min; g.wins.push(x.win); } else out.push({ ids: [id], key: x.key, a: x.a, min: x.min + stopMin, wins: [x.win] }); }
  for (const g of out) { const w = g.wins.filter(Boolean); const f = w.map((y) => y.from).filter((y) => y != null), t = w.map((y) => y.to).filter((y) => y != null); g.from = f.length ? Math.max(...f) : null; g.to = t.length ? Math.min(...t) : null; } return out;
}
/** Ankomsttider. legs = minutter pr. besøg i rækkefølgen + hjem (som googleDay/estimateLegs; null = ukendt). → { at: Map(id → { at, wait, late }), end, wait: ventetid i alt } */
export function arrivals(order, info, legs, { at, stopMin = 0, fromStart = true }) {
  let t = at, k = 0, waits = 0; const out = new Map(); const leg = () => { const i = fromStart ? k : k - 1; k++; return i < 0 ? 0 : legs[i] ?? UNKNOWN_LEG; };
  for (const g of stopsOf(order, info, stopMin)) { for (let i = 0; i < g.ids.length; i++) t += leg(); const wait = g.from != null ? Math.max(0, g.from - t) : 0; t += wait; waits += wait; for (const id of g.ids) out.set(id, { at: t, wait, late: g.to != null ? Math.max(0, t - g.to) : 0 }); t += g.min; }
  return { at: out, end: fromStart && order.length ? t + leg() : t, wait: waits };
}
/** Ret rækkefølgen, så tidsrummene holdes, når det kan lade sig gøre, med mindst mulig ekstra kørsel og ventetid. Uden tidsrum er den uændret. */
export function orderByWindow(order, info, { start = null, at, stopMin = 0, factor = 1 }) {
  const S = stopsOf(order, info, stopMin), n = S.length; if (n < 2 || !S.some((s) => s.from != null || s.to != null)) return order;
  const P = [...S.map((s) => s.a), start]; const M = P.map((a) => P.map((b) => { const l = estLeg(a, b).sec; return l == null ? UNKNOWN_LEG : l / 60 * factor; })); const home = start?.lat != null;
  // forsinkelse vejer altid tungest; derefter færrest minutter i alt (kørsel + ventetid)
  const cost = (t) => { let c = at, late = 0, p = home ? n : -1; for (const i of t) { if (p >= 0) c += M[p][i]; const s = S[i]; if (s.from != null && c < s.from) c = s.from; if (s.to != null && c > s.to) late += c - s.to; c += s.min; p = i; } return late * 1000 + c + (home ? M[p][n] : 0); };
  const improve = (t) => { let best = cost(t); for (let round = 0, better = true; better && round < 40; round++) { better = false;
    for (let i = 0; i < n - 1; i++) for (let k = i + 1; k < n; k++) { const x = [...t.slice(0, i), ...t.slice(i, k + 1).reverse(), ...t.slice(k + 1)]; const c = cost(x); if (c < best - 1e-6) { t = x; best = c; better = true; } }
    for (let L = 1; L <= 3; L++) for (let i = 0; i + L <= n; i++) { const seg = t.slice(i, i + L), rest = [...t.slice(0, i), ...t.slice(i + L)]; let hit = null; for (let j = 0; j <= rest.length; j++) { if (j === i) continue; const x = [...rest.slice(0, j), ...seg, ...rest.slice(j)]; const c = cost(x); if (c < best - 1e-6) { best = c; hit = x; } } if (hit) { t = hit; better = true; } } }
    return { t, c: best }; };
  const base = S.map((_, i) => i); const due = (i) => S[i].to ?? S[i].from; const timed = base.filter((i) => due(i) != null).sort((a, b) => due(a) - due(b) || a - b);
  let built = base.filter((i) => due(i) == null); for (const i of timed) { let b = null; for (let j = 0; j <= built.length; j++) { const x = [...built.slice(0, j), i, ...built.slice(j)]; const c = cost(x); if (!b || c < b.c - 1e-6) b = { x, c }; } built = b.x; }
  const best = [base, [...base].reverse(), built, [...timed, ...base.filter((i) => due(i) == null)]].map(improve).reduce((a, b) => (b.c < a.c - 1e-6 ? b : a)); return best.t.flatMap((i) => S[i].ids);
}
/** En dag med tidsrum, målt fra afgang til hjemkomst med skønnede køretider og appens egen rækkefølge. → { order, span, wait, late } (minutter; late = den største forsinkelse) */
export function windowDay(visits, routes, info, start, { at, stopMin = 0, factor = 1 }) {
  const order = orderByWindow(bestDayOrder(visits, routes, (v) => info(v.id).a, start), info, { start, at, stopMin, factor }); const legs = estimateLegs(order.map((id) => info(id).a), start).map((l) => (l.sec == null ? null : l.sec / 60 * factor));
  const r = arrivals(order, info, legs, { at, stopMin, fromStart: start?.lat != null }); return { order, span: r.end - at, wait: r.wait, late: Math.max(0, ...[...r.at.values()].map((x) => x.late)) };
}
/** Optimal rækkefølge med luftlinje (bruges uden Google, og som udgangspunkt for Google ved > 25 stop). */
export function localOptimal(visits, addrOf, start) {
  const pts = visits.map((v) => addrOf(v)); const depot = start?.lat != null ? pts.length : null; const all = depot != null ? [...pts, start] : pts;
  const cost = (i, j) => { const k = km(all[i], all[j]); return k == null ? 50 : k; };
  return improveTour(optimize(pts.length, cost, depot), cost, depot).map((i) => visits[i].id); // + or-opt (samme motor som dagens rækkefølge)
}
/** Saml benene for en rækkefølge (luftlinje). */
export function estimateLegs(stopsInOrder, start) {
  const pts = start?.lat != null ? [start, ...stopsInOrder, start] : stopsInOrder; const legs = [];
  for (let i = 1; i < pts.length; i++) legs.push(estLeg(pts[i - 1], pts[i]));
  return legs;
}
export const sumLegs = (legs) => legs.reduce((s, l) => ({ sec: s.sec + (l.sec || 0), m: s.m + (l.m || 0), unknown: s.unknown + (l.sec == null ? 1 : 0) }), { sec: 0, m: 0, unknown: 0 });

/* ---------------- Google Maps Routes API (computeRoutes) ----------------
 * Verificeret i brug 2/11-2026 (køretider). Maks. 25 mellempunkter pr. kald; pris: se Googles prisliste (gratis kvote pr. måned).
 * Nøglen er en browser-nøgle: begræns den i Google Cloud til HTTP-henvisning (dit GitHub Pages-domæne) og kun Routes API.
 */
const wp = (p) => (p.lat != null ? { location: { latLng: { latitude: p.lat, longitude: p.lng } } } : { address: p.street });
/** Ét kald: origin → (intermediates, evt. optimeret) → destination. Returnerer rækkefølgen af intermediates og benene. */
export async function googleRoute(key, { origin, destination, intermediates, optimize: opt }, fetchFn = fetch) {
  if (intermediates.length > 25) throw new Error('Google kan højst tage 25 mellemstop pr. beregning');
  const body = { origin: wp(origin), destination: wp(destination), intermediates: intermediates.map(wp), travelMode: 'DRIVE', optimizeWaypointOrder: !!opt && intermediates.length > 1, languageCode: 'da', regionCode: 'dk', units: 'METRIC' };
  const res = await fetchFn('https://routes.googleapis.com/directions/v2:computeRoutes', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'routes.duration,routes.distanceMeters,routes.legs.duration,routes.legs.distanceMeters,routes.optimizedIntermediateWaypointIndex,routes.polyline.encodedPolyline' },
    body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('Google Maps: ' + (j.error?.message || res.status));
  const r = j.routes?.[0]; if (!r) throw new Error('Google Maps fandt ingen rute');
  const n = intermediates.length; const got = r.optimizedIntermediateWaypointIndex; const known = got?.length && got[0] !== -1; const order = known ? got : intermediates.map((_, k) => k);
  const legs = (r.legs || []).map((l) => ({ sec: /^\d+(\.\d+)?s$/.test(l.duration) ? parseInt(l.duration, 10) : null, m: l.distanceMeters || 0 })); // null = ikke oplyst ("0s" er en rigtig tid)
  // complete: svaret dækker hele turen. Mangler rækkefølgen, selv om der er bedt om den, kan benene ikke knyttes til de rigtige stop
  const complete = legs.length === n + 1 && legs.every((l) => l.sec != null) && (!body.optimizeWaypointOrder || (!!known && got.length === n && new Set(got).size === n && got.every((k) => Number.isInteger(k) && k >= 0 && k < n)));
  return { order, complete, legs, polyline: r.polyline?.encodedPolyline || null };
}
/**
 * Google for en hel dag. stops er allerede i en god lokal rækkefølge. Deles i sammenhængende bidder (≤ 24 stop):
 * hver bid kører fra forrige bids sidste stop (eller start) og slutter i bidens sidste stop – den sidste bid slutter hjemme.
 * Inden for hver bid må Google optimere rækkefølgen af mellemstoppene. Returnerer { order (indeks i stops), legs }.
 */
export async function googleDay(key, { start, end, stops, optimize: opt }, fetchFn = fetch) {
  const back = end !== undefined ? end : start; // end: undefined = tilbage til start, null = slut ved sidste stop, punkt = slut dér
  const order = []; const legs = []; const polylines = []; const size = 24; let complete = true;
  let from = start || stops[0]; let i = start ? 0 : 1; if (!start) order.push(0);
  while (i < stops.length) {
    const idx = [...Array(Math.min(size, stops.length - i)).keys()].map((k) => i + k);
    const last = i + idx.length >= stops.length;
    let dest, inter;
    if (last && back) { dest = back; inter = idx; } else { dest = stops[idx[idx.length - 1]]; inter = idx.slice(0, -1); }
    const r = await googleRoute(key, { origin: from, destination: dest, intermediates: inter.map((k) => stops[k]), optimize: opt }, fetchFn);
    order.push(...r.order.map((k) => inter[k])); if (!(last && back)) order.push(idx[idx.length - 1]);
    legs.push(...r.legs); complete &&= r.complete; if (r.polyline) polylines.push(r.polyline);
    from = stops[order[order.length - 1]]; i += idx.length;
  }
  return { order, legs, polylines, complete };
}

/** Dækker Googles svar hele dagen? Alle delsvar er fuldstændige (complete), hvert af de n stop præcis én gang, og ét ben mere end stop (fra start og hjem igen) med en gyldig tid. */
export const completeDay = (r, n) => r?.complete === true && r.order?.length === n && new Set(r.order).size === n && r.order.every((i) => Number.isInteger(i) && i >= 0 && i < n) && r.legs?.length === n + 1 && r.legs.every((l) => Number.isFinite(l.sec) && l.sec >= 0);

/* ---------------- Koordinater for adresser (via Routes API – samme nøgle) ----------------
 * computeRoutes med adresser som stop returnerer start/slut-koordinat for hvert ben → op til 26 adresser pr. kald.
 * Fejler en bid (fx en adresse Google ikke kender), slås adresserne op én ad gangen, så kun den ukendte mangler.
 */
const FALLBACK_DEST = { location: { latLng: { latitude: 57.4716, longitude: 10.2069 } } }; // Sindal – bruges ved enkeltopslag
async function geoCall(key, waypoints, fetchFn) {
  const [origin, ...rest] = waypoints; const single = !rest.length;
  const destination = single ? FALLBACK_DEST : rest[rest.length - 1]; const intermediates = single ? [] : rest.slice(0, -1);
  const res = await fetchFn('https://routes.googleapis.com/directions/v2:computeRoutes', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'routes.legs.startLocation,routes.legs.endLocation' },
    body: JSON.stringify({ origin, destination, intermediates, travelMode: 'DRIVE', regionCode: 'dk', languageCode: 'da' }) });
  const j = await res.json().catch(() => ({})); if (!res.ok) throw new Error('Google Maps: ' + (j.error?.message || res.status));
  const legs = j.routes?.[0]?.legs || []; if (!legs.length) throw new Error('Google fandt ingen rute');
  const ll = (p) => (p?.latLng ? { lat: p.latLng.latitude, lng: p.latLng.longitude } : null);
  return single ? [ll(legs[0].startLocation)] : [...legs.map((l) => ll(l.startLocation)), ll(legs[legs.length - 1].endLocation)];
}
export async function googleGeocode(key, streets, fetchFn = fetch, onProgress) {
  const out = streets.map(() => null); const wp = (s) => ({ address: s + ', Danmark' });
  for (let i = 0; i < streets.length; i += 26) {
    const idx = [...Array(Math.min(26, streets.length - i)).keys()].map((k) => i + k);
    try { const r = await geoCall(key, idx.map((k) => wp(streets[k])), fetchFn); idx.forEach((k, n) => (out[k] = r[n])); }
    catch (e) { if (/API key|PERMISSION|403/i.test(e.message)) throw e;
      for (const k of idx) { try { out[k] = (await geoCall(key, [wp(streets[k])], fetchFn))[0]; } catch { out[k] = null; } } }
    onProgress?.(Math.min(streets.length, i + 26), streets.length);
  }
  return out;
}
