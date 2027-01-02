// Adressefeltet må ikke godtage et vejnavn uden husnummer
import test from 'node:test';
import assert from 'node:assert/strict';
import { hasHouseNo } from '../js/places.js';

test('husnummer: postnummer og tal i vejnavnet tæller ikke', () => {
  for (const x of ['Prøvevej 4, 9870 Sindal', 'Prøvevej 4', 'Prøvevej 12B, 9870 Sindal', 'Prøvevej 12 B, 2. th, 9870 Sindal', 'Prøvevej 1234, 9870 Sindal', 'Prøvevej 4 9870 Sindal', 'Gården, Prøvevej 4, 9870 Sindal', 'Christian 10. Vej 7, 9870 Sindal', 'H C Prøves Vej 421']) assert.equal(hasHouseNo(x), true, x);
  for (const x of ['', null, 'Prøvevej', 'Prøvevej, 9870 Sindal', 'Prøvevej 9870 Sindal', 'Christian 10. Vej, 9870 Sindal', 'Prøvevej, Sindal, Danmark', '9870 Sindal']) assert.equal(hasHouseNo(x), false, String(x));
});
