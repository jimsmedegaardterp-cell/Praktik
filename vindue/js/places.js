/** Adresseforslag mens man skriver – Google Places API (New), kaldt direkte fra browseren med firmaets Google-nøgle.
 * Session-token: forslag + det valgte opslag regnes som én session (Google: gratis når den afsluttes med Place Details Essentials). */
const BASE = 'https://places.googleapis.com/v1';
export const clean = (s) => String(s || '').replace(/,\s*(Danmark|Denmark)\s*$/i, '').trim();
function errText(j, status) {
  const m = j?.error?.message || `HTTP ${status}`;
  if (/not been used|disabled|SERVICE_DISABLED|blocked|are blocked/i.test(m) || j?.error?.status === 'PERMISSION_DENIED') return 'Adresseforslag kræver at "Places API (New)" er slået til for Google-nøglen (se Admin → Kørsel og Google Maps)';
  return 'Google: ' + m;
}
export const newSession = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));

export async function suggest(key, input, session, { bias = null, fetchFn = fetch } = {}) {
  const body = { input, includedRegionCodes: ['dk'], languageCode: 'da', sessionToken: session };
  if (bias?.lat != null) body.locationBias = { circle: { center: { latitude: bias.lat, longitude: bias.lng }, radius: 50000 } };
  const r = await fetchFn(`${BASE}/places:autocomplete`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(errText(j, r.status));
  return (j.suggestions || []).map((s) => s.placePrediction).filter(Boolean).slice(0, 6)
    .map((p) => ({ id: p.placeId, text: clean(p.text?.text), main: p.structuredFormat?.mainText?.text || clean(p.text?.text), sub: clean(p.structuredFormat?.secondaryText?.text || '') }));
}

export async function details(key, placeId, session, { fetchFn = fetch } = {}) {
  const r = await fetchFn(`${BASE}/places/${encodeURIComponent(placeId)}?languageCode=da&regionCode=dk&sessionToken=${encodeURIComponent(session)}`,
    { headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'formattedAddress,location,addressComponents' } });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(errText(j, r.status));
  const cs = j.addressComponents; // houseNo: true/false fra Google selv, null når det ikke er oplyst
  return { houseNo: cs?.length ? cs.some((c) => c.types?.includes('street_number')) : null, street: clean(j.formattedAddress), lat: j.location?.latitude ?? null, lng: j.location?.longitude ?? null };
}

/** Har adressen et husnummer? Postnummer ("9870 Sindal") og tal i vejnavnet ("Christian 10. Vej") tæller ikke. */
export function hasHouseNo(street) {
  return String(street || '').replace(/(^|[\s,])\d{4}\s+\p{L}.*$/u, '').split(',').some((p) => /\p{L}.*\s\d+(?![\d.])/u.test(p));
}
