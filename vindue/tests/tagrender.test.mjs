// Advarsel før beregning: tagrenderaftaler, der ikke ligger på en rute, en anden udfører. Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../js/services.js';

function base() {
  const db = S.emptyDb(); db.routes.push({ id: 'r1', name: 'Nord' }, { id: 'rt', name: 'Tagrenderens' }); db.customers.push({ id: 'c', name: 'K' }, { id: 'x', name: 'Slettet', deleted: true });
  const ag = (id, service, routeId, o = {}) => db.agreements.push({ id, customerId: 'c', service, routeId, active: true, durationMin: 60, ...o });
  ag('kort', 'Rens af tagrender', 'r1'); ag('lang', 'TAGRENDERENS', null, { durationMin: 600 }); ag('ok', 'Tagrender', 'rt'); ag('vindue', 'Vinduer', 'r1');
  ag('inaktiv', 'Tagrender', 'r1', { active: false }); ag('enkelt', 'Tagrender', 'r1', { oneOff: true }); ag('slettet', 'Tagrender', 'r1', { customerId: 'x' }); return db;
}
const ids = (...a) => S.guttersOutside(...a).map((g) => g.id);
test('aftaler uden for tagrenderuten vises, også uden rute, den længste først', () => assert.deepEqual(ids(base(), ['rt']), ['lang', 'kort']));
test('er tagrenderuten ikke sat til "udføres af en anden", vises også dens aftaler', () => assert.deepEqual(ids(base(), []).sort(), ['kort', 'lang', 'ok']));
test('en anden rute kan også være fravalgt', () => assert.deepEqual(ids(base(), ['rt', 'r1']), ['lang']));
test('uden tagrenderute og uden fravalgte ruter er der ingen advarsel', () => { const db = base(); db.routes.pop(); assert.deepEqual(ids(db, []), []); });
