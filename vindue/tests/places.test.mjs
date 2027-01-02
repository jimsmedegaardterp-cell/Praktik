import test from 'node:test';
import assert from 'node:assert/strict';
import * as PL from '../js/places.js';

test('places: forslag og detaljer (Places API New)', async () => {
  const calls = [];
  const fetchFn = async (url, opt = {}) => { calls.push({ url, opt });
    if (url.endsWith('places:autocomplete')) return { ok: true, json: async () => ({ suggestions: [{ placePrediction: { placeId: 'P1', text: { text: 'Doravej 5, 9881 Bindslev, Danmark' }, structuredFormat: { mainText: { text: 'Doravej 5' }, secondaryText: { text: '9881 Bindslev, Danmark' } } } }, { queryPrediction: {} }] }) };
    return { ok: true, json: async () => ({ formattedAddress: 'Doravej 5, 9881 Bindslev, Danmark', location: { latitude: 57.55, longitude: 10.2 } }) }; };
  const s = await PL.suggest('K', 'Doravej 5', 'S1', { bias: { lat: 57.4, lng: 10.2 }, fetchFn });
  assert.deepEqual(s, [{ id: 'P1', text: 'Doravej 5, 9881 Bindslev', main: 'Doravej 5', sub: '9881 Bindslev' }]);
  const body = JSON.parse(calls[0].opt.body);
  assert.equal(body.sessionToken, 'S1'); assert.deepEqual(body.includedRegionCodes, ['dk']); assert.equal(body.locationBias.circle.radius, 50000);
  assert.equal(calls[0].opt.headers['X-Goog-Api-Key'], 'K');
  const d = await PL.details('K', 'P1', 'S1', { fetchFn });
  assert.deepEqual(d, { houseNo: null, street: 'Doravej 5, 9881 Bindslev', lat: 57.55, lng: 10.2 });
  assert.match(calls[1].url, /places\/P1\?.*sessionToken=S1/); assert.equal(calls[1].opt.headers['X-Goog-FieldMask'], 'formattedAddress,location,addressComponents');
  for (const [types, no] of [[['route', 'street_number'], true], [['route', 'postal_code'], false]]) assert.equal((await PL.details('K', 'P', 'S', { fetchFn: async () => ({ ok: true, json: async () => ({ formattedAddress: 'x', addressComponents: types.map((t) => ({ types: [t] })) }) }) })).houseNo, no);
});

test('places: tydelig fejl når Places API ikke er slået til', async () => {
  const fetchFn = async () => ({ ok: false, status: 403, json: async () => ({ error: { status: 'PERMISSION_DENIED', message: 'Places API (New) has not been used in project 1 before or it is disabled.' } }) });
  await assert.rejects(PL.suggest('K', 'Doravej', 'S', { fetchFn }), /Places API \(New\)" er slået til/);
});
