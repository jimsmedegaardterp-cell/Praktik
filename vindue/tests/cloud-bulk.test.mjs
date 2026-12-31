// SupabaseCloud.pushCas: nye poster skrives samlet, men hver post får samme svar som enkeltvis. Efterligning af klienten; kun syntetiske data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SupabaseCloud } from '../js/cloud.js';
import * as SY from '../js/sync.js';
import { seedDb, freshDb } from '../js/seed.js';

/** Lille efterligning af PostgREST for tabellen records: insert er atomisk (alt eller intet), update betinget af updated_at. */
function fake({ deny = () => false, fail = () => null } = {}) {
  const rows = new Map(); let clock = 0; const log = []; const k = (r) => r.kind + '/' + r.id; const tick = () => new Date(Date.UTC(2026, 0, 1) + ++clock * 1000).toISOString();
  const from = () => { const q = { f: {}, gt: null }; const o = {
    insert(b) { q.op = 'insert'; q.rows = [].concat(b); return o; }, update(b) { q.op = 'update'; q.body = b; return o; }, select() { return o; }, order() { return o; }, range(a, b) { q.r = [a, b]; return o; },
    eq(c, v) { q.f[c] = v; return o; }, gt(c, v) { q.gt = v; return o; }, async maybeSingle() { log.push('get'); return { data: structuredClone(rows.get(q.f.kind + '/' + q.f.id)) || null, error: null }; },
    then(ok, no) { return Promise.resolve().then(run).then(ok, no); } };
    const run = () => { log.push(q.op || 'pull'); const e = fail(log.length, q);
      if (e === 'før') return { data: null, error: { message: 'net' } };
      const res = (() => {
        if (q.op === 'insert') { if (q.rows.some(deny)) return { data: null, error: { code: '42501', message: 'rls' } }; if (q.rows.some((r) => rows.has(k(r)))) return { data: null, error: { code: '23505', message: 'dup' } };
          return { data: q.rows.map((r) => { const x = { ...structuredClone(r), updated_at: tick() }; rows.set(k(r), x); return { kind: r.kind, id: r.id, updated_at: x.updated_at }; }).reverse(), error: null }; }
        if (q.op === 'update') { const x = rows.get(q.f.kind + '/' + q.f.id); if (!x || x.updated_at !== q.f.updated_at) return { data: [], error: null }; Object.assign(x, structuredClone(q.body), { updated_at: tick() }); return { data: [{ updated_at: x.updated_at }], error: null }; }
        return { data: [...rows.values()].filter((r) => !q.gt || r.updated_at > q.gt).sort((a, b) => (a.updated_at < b.updated_at ? -1 : 1)).slice(q.r[0], q.r[1] + 1).map((r) => structuredClone(r)), error: null }; })();
      return e === 'efter' ? { data: null, error: { message: 'net' } } : res; };
    return o; };
  return { c: { from }, rows, log };
}
const rec = (i, ver = null) => ({ kind: 'customer', id: 'c' + i, data: { id: 'c' + i, n: i }, deleted: false, emps: null, ver });
const many = (n) => Array.from({ length: n }, (_, i) => rec(i));

test('350 nye poster: få forespørgsler, og hver post får sit eget tidsstempel i rigtig rækkefølge', async () => {
  const f = fake(); const res = await new SupabaseCloud(f.c).pushCas('o', many(350));
  assert.deepEqual(f.log, ['insert', 'insert', 'insert', 'insert']); res.forEach((r, i) => { assert.equal(r.ok, true); assert.equal(r.updated_at, f.rows.get('customer/c' + i).updated_at); });
});
test('én findes allerede og én afvises: kun de to får afslag, resten skrives; intet overskrives', async () => {
  const f = fake({ deny: (r) => r.id === 'c60' }); f.rows.set('customer/c7', { kind: 'customer', id: 'c7', data: { id: 'c7', n: 'server' }, deleted: false, emps: null, updated_at: 'T' });
  const res = await new SupabaseCloud(f.c).pushCas('o', many(150)); assert.deepEqual(res.flatMap((r, i) => (r.ok ? [] : [i])), [7, 60]);
  assert.equal(res[7].server.data.n, 'server'); assert.equal(res[60].server, null); assert.equal(f.rows.get('customer/c7').data.n, 'server'); assert.equal(f.rows.size, 149);
});
test('blandet: ændringer af kendte poster er fortsat betinget af versionen', async () => {
  const f = fake(); const sc = new SupabaseCloud(f.c); const r1 = await sc.pushCas('o', many(20)); const mix = [{ ...rec(0, r1[0].updated_at), data: { id: 'c0', n: 'ny' } }, { ...rec(1, 'gammel'), data: { id: 'c1', n: 'nej' } }, ...many(40).slice(20)];
  const res = await sc.pushCas('o', mix); assert.equal(res[0].ok, true); assert.equal(res[1].ok, false); assert.equal(f.rows.get('customer/c0').data.n, 'ny'); assert.equal(f.rows.get('customer/c1').data.n, 1); assert.ok(res.slice(2).every((r) => r.ok));
});
for (const when of ['før', 'efter']) test(`hele synkroniseringen: netfejl ${when} skrivning midt i første upload → fortsætter uden tab, dubletter eller konflikter`, async () => {
  let n = 0; const f = fake({ fail: (_, q) => (q.op === 'insert' && q.rows.length > 1 && ++n === 2 ? when : null) }); const mk = (st) => new SY.SyncEngine({ backend: new SupabaseCloud(f.c).backend, state: st, role: 'admin' });
  const db = seedDb('2026-11-02'), st = { orgId: 'o' }; const e = mk(st); await assert.rejects(() => e.sync(db), /net/); await e.sync(db); assert.equal(st.conflicts.length, 0);
  assert.equal(f.rows.size, SY.toRecords(db).length); const b = freshDb(); await mk({ orgId: 'o' }).sync(b); assert.equal(b.visits.length, db.visits.length); assert.equal(b.customers.length, db.customers.length);
});
