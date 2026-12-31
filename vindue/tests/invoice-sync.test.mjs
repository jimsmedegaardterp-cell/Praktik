// #118: fakturastatus ved synk-konflikt. En senere fase i e-conomic må aldrig rulles tilbage. Kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as SY from '../js/sync.js';
import * as D from '../js/domain.js';
import { seedDb, freshDb } from '../js/seed.js';

const ORDER = ['erstattet', 'kobling', 'fejl', 'afventer', 'kladde', 'annulleret', 'bogført', 'krediteret'];
const rec = (data) => ({ kind: 'invoice', id: 'L', data: { id: 'L', visitIds: ['v'], ...data }, deleted: false });
const result = (l, s) => { const m = SY.resolveConflict(rec(l), rec(s)); return m.take === 'server' ? rec(s).data : m.data; };

test('rangorden: den højeste status vinder, uanset hvilken enhed der synker sidst', () => {
  for (const [i, a] of ORDER.entries()) for (const [j, b] of ORDER.entries()) assert.equal(result({ status: a }, { status: b }).status, ORDER[Math.max(i, j)], `${a} mod ${b}`);
});

test('fletning: arkivering, påmindelser og kontantmarkering tabes ikke; to fakturanumre vises begge veje', () => {
  const booked = { status: 'bogført', invoiceNumber: 10 };
  assert.equal(result({ ...booked, payment: 'betalt' }, { status: 'kladde', archived: true, archivedFrom: '1' }).archived, true);
  const m = result({ ...booked, reminders: [{ at: '2', by: 'a' }] }, { ...booked, reminders: [{ at: '1', by: 'b' }], paymentRegistered: { amount: 5 } });
  assert.deepEqual(m.reminders.map((r) => r.at), ['1', '2']); assert.equal(m.paymentRegistered.amount, 5);
  for (const [a, b] of [[10, 11], [11, 10]]) { const x = result({ ...booked, invoiceNumber: a }, { ...booked, invoiceNumber: b }); assert.deepEqual([x.invoiceNumber, ...x.altInvoiceNumbers].sort(), [10, 11]); }
  assert.equal(result(booked, booked).altInvoiceNumbers, undefined);
  for (const [x, y] of [[{ released: true }, {}], [{}, { released: true }]]) assert.equal(result({ status: 'krediteret', ...x }, { status: 'krediteret', ...y }).released, true, 'frigivelsen må ikke tabes');
});

test('to enheder: A bogfører, mens B (usynket) har en fejl på samme link → bogført overalt, og besøget kommer ikke i køen igen – begge synk-rækkefølger', async () => {
  for (const bFirst of [false, true]) {
    const server = new SY.MemoryBackend(); const engine = () => new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: 'o' }, role: 'admin' });
    const a = seedDb('2026-11-02'); const v = a.visits.find((x) => x.status === 'planlagt'); Object.assign(v, { status: 'udfoert', completion: { at: '2026-11-02T10:00:00Z', by: 'e1' } });
    a.invoiceLinks.push({ id: 'L', customerId: v.customerId, visitIds: [v.id], status: 'kladde', draftNumber: 7, attempts: 1 });
    const aS = engine(); await aS.sync(a); const b = freshDb(); const bS = engine(); await bS.sync(b);
    Object.assign(a.invoiceLinks[0], { status: 'bogført', invoiceNumber: 100, gross: 125 }); Object.assign(b.invoiceLinks[0], { status: 'fejl', error: 'timeout', attempts: 2 });
    for (const [s, d] of bFirst ? [[bS, b], [aS, a], [bS, b]] : [[aS, a], [bS, b], [aS, a]]) await s.sync(d);
    const c = freshDb(); await engine().sync(c);
    for (const d of [a, b, c]) { assert.equal(d.invoiceLinks[0].status, 'bogført'); assert.equal(d.invoiceLinks[0].invoiceNumber, 100); assert.equal(D.invoiceQueue(d.visits, d.invoiceLinks).filter((x) => x.id === v.id).length, 0); }
  }
});
