// Ekstraopgaver og provision må ikke gå tabt, når besøg meldes udført samlet eller flyttes (#118 punkt 1).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../js/domain.js';
import * as S from '../js/services.js';
import { seedDb } from '../js/seed.js';

const T = '2027-01-08'; const admin = { id: 'u1', role: 'admin', employeeId: 'e1' };
const X = { text: 'Tagrende', price: 500, min: 20 };

test('Marker udført samlet: ekstraopgave, ændret opgave og provision kommer med', () => {
  const db = seedDb(T); const [v, w] = db.visits.filter((x) => x.routeId === 'r1' && x.status === 'planlagt'); const [id, id2, price] = [v.id, w.id, v.price];
  db.vdraft = { [id]: { extras: [X, { text: '' }], service: 'Vask + rammer', result: 'aaben' } };
  const splitOf = () => [{ employeeId: 'e2', pct: 35 }];
  assert.equal(S.finishBulk(db, admin, [v, w], { note: 'ok', splitOf }).done, 2);
  const a = db.visits.find((x) => x.id === id), b = db.visits.find((x) => x.id === id2);
  assert.deepEqual([a.status, a.service, a.extras, D.visitTotal(a), a.completion.note], ['udfoert', 'Vask + rammer', [X], price + 500, 'ok']);
  assert.deepEqual(db.vdraft, {}); assert.equal(b.service, w.service); assert.equal(D.visitTotal(b), w.price);
  const com = D.commission([a, b], { rates: { e1: 0 } }); // admin trykker, men medarbejderen på ruten får provisionen
  assert.equal(com.e1, undefined); assert.equal(com.e2.commission, Math.round((price + 500 + w.price) * 35) / 100);
  assert.equal(S.finishBulk(db, admin, [v], { splitOf }).done, 0, 'gentagelse registrerer ikke igen');
});

test('Provision valgt på besøget går forud for rutens', () => {
  const db = seedDb(T); const v = db.visits.find((x) => x.status === 'planlagt'); db.vdraft = { [v.id]: { split: [{ employeeId: 'e1', pct: 10 }] } };
  S.finishBulk(db, admin, [v], { splitOf: () => [{ employeeId: 'e2', pct: 35 }] });
  assert.deepEqual(db.visits.find((x) => x.id === v.id).split, [{ employeeId: 'e1', pct: 10 }]);
});

test('Flyttet besøg beholder opgave og ekstraopgaver, men ikke valgt resultat, kontantbeløb eller provision', () => {
  assert.deepEqual(S.keepDraft({ result: 'spring', skip: 'move', moveDate: '2027-01-12', cashAmount: 99, split: [], service: 'S', extras: [X, { text: '' }] }), { service: 'S', extras: [X] });
  assert.equal(S.keepDraft({ result: 'spring', extras: [] }), null); assert.equal(S.keepDraft(undefined), null);
});

test('Delvis konflikt: de øvrige registreres, det afviste besøg oplyses, og dets kladde og registrering er urørt', () => {
  const db = seedDb(T); const [a, b, c] = db.visits.filter((x) => x.routeId === 'r1' && x.status === 'planlagt');
  db.vdraft = { [a.id]: { extras: [X] }, [c.id]: { extras: [X] } };
  S.registerVisit(db, admin, a.id, { result: 'forgaeves', opId: 'anden-enhed' }); // nået først på en anden enhed
  db.visits = db.visits.filter((v) => v.id !== b.id); // fjernet på en anden enhed
  const r = S.finishBulk(db, admin, [a, b, c]);
  assert.equal(r.done, 1); assert.deepEqual(r.failed.map((x) => x.visitId), [a.id, b.id]); assert.ok(r.failed.every((x) => x.reason));
  assert.deepEqual(db.vdraft, { [a.id]: { extras: [X] } });
  const get = (id) => db.visits.find((x) => x.id === id); assert.equal(get(a.id).status, 'forgaeves'); assert.equal(get(a.id).extras, undefined);
  assert.equal(get(c.id).status, 'udfoert'); assert.deepEqual(get(c.id).extras, [X]);
  const fr = S.finishRoute(db, admin, [{ visitId: a.id, result: 'udfoert', extras: [X] }]); assert.deepEqual(fr.failed.map((x) => x.visitId), [a.id]);
});

test('Færdigmelding af rute: et besøg, der er fjernet på en anden enhed, stopper ikke de øvrige', () => {
  const db = seedDb(T); const [a, b, c] = db.visits.filter((x) => x.routeId === 'r1' && x.status === 'planlagt'); db.visits = db.visits.filter((v) => v.id !== b.id);
  const r = S.finishRoute(db, admin, [a, b, c].map((v) => ({ visitId: v.id, result: 'udfoert' })));
  assert.equal(r.done, 2); assert.deepEqual(r.failed, [{ visitId: b.id, reason: 'Besøg findes ikke' }]); assert.equal(r.conflicts.length, 1);
  for (const v of [a, c]) assert.equal(db.visits.find((x) => x.id === v.id).status, 'udfoert');
});

test('Flyt og aflys samlet: fjernede og afsluttede besøg oplyses, resten gennemføres', () => {
  for (const mode of ['keep', 'skip']) {
    const db = seedDb(T); const [a, b, c] = db.visits.filter((x) => x.routeId === 'r1' && x.status === 'planlagt');
    S.registerVisit(db, admin, a.id, { result: 'udfoert', opId: 'anden-enhed' }); db.visits = db.visits.filter((v) => v.id !== b.id);
    const r = S.moveBulk(db, admin, [a, b, c], { mode, date: '2027-02-17', note: 'sne' });
    assert.equal(r.done, 1, mode); assert.deepEqual(r.failed.map((x) => x.visitId), [a.id, b.id]); assert.equal(r.failed[1].reason, 'Besøg findes ikke'); assert.equal(db.visits.find((x) => x.id === a.id).status, 'udfoert');
    const n = db.visits.find((x) => x.id === c.id); assert.equal(mode === 'keep' ? n.plannedDate : n.status, mode === 'keep' ? '2027-02-17' : 'aflyst');
  }
});

test('To åbne dialoger: den anden handling afvises synligt, og kladden bevares – uanset rækkefølge', () => {
  const start = () => { const db = seedDb(T); const v = db.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt'); return { db, v, now: () => db.visits.find((x) => x.id === v.id) }; };
  let { db, v, now } = start(); S.finishBulk(db, admin, [v]); let r = S.moveBulk(db, admin, [v], { mode: 'skip' });
  assert.equal(r.done, 0); assert.deepEqual(r.failed.map((x) => x.visitId), [v.id]); assert.equal(now().status, 'udfoert');
  ({ db, v, now } = start()); S.moveBulk(db, admin, [v], { mode: 'skip' }); db.vdraft = { [v.id]: { extras: [X] } }; r = S.finishBulk(db, admin, [v]);
  assert.equal(r.done, 0); assert.deepEqual(r.failed.map((x) => x.visitId), [v.id]); assert.equal(now().status, 'aflyst'); assert.deepEqual(db.vdraft, { [v.id]: { extras: [X] } });
  // samme handling igen: ingen dobbeltregistrering og ingen falsk advarsel
  const h = now().history.length; r = S.moveBulk(db, admin, [v], { mode: 'skip' }); assert.deepEqual(r, { done: 0, failed: [] }); assert.equal(now().history.length, h);
});

test('Samme rute meldt to gange: ens indhold er et genforsøg, andet indhold afvises synligt', () => {
  const db = seedDb(T); const v = db.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt'); const now = () => db.visits.find((x) => x.id === v.id);
  const e = { visitId: v.id, result: 'udfoert', service: v.service, split: [{ employeeId: 'e2', pct: 35 }], extras: [{ ...X, fast: { mode: 'hver', weeks: 4 } }] };
  assert.equal(S.finishRoute(db, admin, [e]).done, 1); const first = JSON.stringify(now());
  now().extras[0].fast.done = 'ok'; const ok = JSON.stringify(now()); // godkendt som fast ydelse imens: stadig samme registrering
  assert.notEqual(ok, first); assert.deepEqual(S.finishRoute(db, admin, [e]), { done: 0, skipped: 0, conflicts: [], failed: [] });
  for (const [diff, why] of [[{ extras: [{ ...X, price: 900 }] }, /ekstraopgaver/], [{ extras: [] }, /ekstraopgaver/], [{ split: [{ employeeId: 'e1', pct: 35 }] }, /provision/],
    [{ cashAmount: 500, payMethod: 'kontant' }, /kontant/], [{ service: 'Andet' }, /opgave/], [{ result: 'aflyst' }, /Udført/], [{ result: 'forgaeves' }, /Udført/]]) {
    const r = S.finishRoute(db, admin, [{ ...e, ...diff }]); assert.equal(r.done, 0); assert.equal(r.failed.length, 1, JSON.stringify(diff)); assert.match(r.failed[0].reason, why);
  }
  assert.equal(JSON.stringify(now()), ok, 'den første registrering er urørt');
  const k = db.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt'); const c = { visitId: k.id, result: 'udfoert', cashAmount: 285, payMethod: 'kontant' };
  S.finishRoute(db, admin, [c]); assert.equal(S.finishRoute(db, admin, [c]).failed.length, 0); assert.equal(S.finishRoute(db, admin, [{ ...c, cashAmount: 0 }]).failed.length, 1);
});

test('Ønsket om gentagelse er en del af indholdet: engang/fast og andet interval afvises, en godkendelse gør ikke', () => {
  const x = (fast) => ({ ...X, ...(fast ? { fast } : {}) }); // nyt objekt hver gang
  const two = (a, b, bulk, approve) => { const db = seedDb(T); const v = db.visits.find((y) => y.routeId === 'r1' && y.status === 'planlagt'); const now = () => db.visits.find((y) => y.id === v.id);
    const go = (e) => { if (!bulk) return S.finishRoute(db, admin, [{ visitId: v.id, result: 'udfoert', extras: [e] }]); db.vdraft = { [v.id]: { extras: [e] } }; return S.finishBulk(db, admin, [v]); };
    assert.equal(go(a).done, 1); if (approve) now().extras = now().extras.map((y) => ({ ...y, fast: { ...y.fast, done: 'ok', by: 'u1', agreementId: 'g9' } }));
    const r = go(b); if (bulk) assert.equal(!!db.vdraft[v.id], r.failed.length > 0, 'kladden bevares kun ved konflikt'); return r.failed.length; };
  for (const bulk of [false, true]) {
    assert.equal(two(x(), x({ mode: 'interval', weeks: 8 }), bulk), 1); assert.equal(two(x({ mode: 'interval', weeks: 8 }), x(), bulk), 1);
    assert.equal(two(x({ mode: 'interval', weeks: 4 }), x({ mode: 'interval', weeks: 8 }), bulk), 1); assert.equal(two(x({ mode: 'hver', weeks: 8 }), x({ mode: 'interval', weeks: 8 }), bulk), 1);
    assert.equal(two(x({ mode: 'hver', weeks: 4 }), x({ mode: 'hver', weeks: 4 }), bulk, true), 0);
  }
});
