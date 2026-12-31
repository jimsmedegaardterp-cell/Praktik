// Låsen mod dobbeltfakturering mod RIGTIG PostgreSQL (startes af run.sh): 1) efterligningen i vindue/tests/helpers/invoice-lock.mjs
// giver samme svar og samme tilstand ved tilfældige forløb, 2) mange samtidige forbindelser kan aldrig dele et besøg mellem to referencer.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { invoiceLock } from '../../tests/helpers/invoice-lock.mjs';

const [psql, ...args] = process.argv.slice(2); const ORG = '11111111-1111-1111-1111-111111111111';
function connect() {
  const p = spawn(psql, [...args, '-q', '-X', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], { stdio: ['pipe', 'pipe', 'inherit'] }); let buf = '', wait = null;
  p.stdout.setEncoding('utf8').on('data', (d) => { buf += d; const i = buf.indexOf('<slut>\n'); if (i >= 0) { const r = buf.slice(0, i).trim(); buf = buf.slice(i + 7); wait.ok(r); } });
  const gone = new Promise((ok) => p.on('exit', (code) => { wait?.fail(new Error('psql stoppede: ' + code)); ok(code); }));
  const q = (sql) => new Promise((ok, fail) => { wait = { ok, fail }; p.stdin.write(sql + ";\n\\echo '<slut>'\n"); });
  return { q, end: () => { p.stdin.end(); return gone; } };
}
const arr = (v) => `'{${v.join(',')}}'`; const lit = (v) => (v == null ? 'null' : `'${v}'`);
async function client() {
  const c = connect(); await c.q(`set role authenticated; set request.jwt.claims to '{"sub":"a0000000-0000-0000-0000-000000000001","aal":"aal1"}'`);
  const f = async (name, a) => { const r = await c.q(`select to_json(public.${name}('${ORG}', ${a}))`); return r ? JSON.parse(r) : null; };
  return { ...c, invoice_reserve: ({ a, r, visits }) => f('invoice_reserve', `${lit(a)}, ${lit(r)}, ${arr(visits)}`), invoice_done: ({ a, r, l }) => f('invoice_done', `${lit(a)}, ${lit(r)}, ${lit(l)}`),
    invoice_release_begin: ({ a, r }) => f('invoice_release_begin', `${lit(a)}, ${lit(r)}`), invoice_release_end: ({ a, r, l, why }) => f('invoice_release_end', `${lit(a)}, ${lit(r)}, ${lit(l)}, ${lit(why)}`) };
}
const owner = connect(); const state = async () => JSON.parse(await owner.q(`select json_build_object('refs', (select coalesce(json_agg(json_build_array(agreement || '|' || ref, state, reason, visit_ids, lease is not null) order by agreement, ref), '[]') from public.invoice_refs),
  'visits', (select coalesce(json_agg(json_build_array(agreement || '|' || visit_id, ref) order by agreement, visit_id), '[]') from public.invoice_visits))`));

// 1) samme svar som efterligningen
{ let x = 4711; const rnd = (n) => (x = (x * 48271) % 2147483647) % n; let clock = 0; const model = invoiceLock({ now: () => clock }); const pg = await client(); const leases = []; const seen = {};
  for (let i = 0; i < 1500; i++) {
    const a = String(1 + rnd(2)), r = 'SV-' + rnd(24), k = rnd(10); const own = leases.length && rnd(5) ? leases[rnd(leases.length)] : null; let name, p;
    if (k < 4) { name = 'invoice_reserve'; p = { a, r, visits: Array.from({ length: 1 + rnd(3) }, () => 'v' + rnd(16)) }; }
    else if (k < 6) { name = 'invoice_done'; p = own || { a, r, m: 'ukendt', p: ORG }; }
    else if (k < 7) { name = 'invoice_release_begin'; p = { a, r }; }
    else if (k < 9) { name = 'invoice_release_end'; p = { ...(own || { a, r, m: 'ukendt', p: ORG }), why: [null, 'erstattet', 'annulleret', 'krediteret'][rnd(4)] }; }
    else { clock += 601e3; await owner.q(`update public.invoice_refs set lease_until = lease_until - interval '601 seconds' where lease_until is not null`); continue; }
    const m = model[name]({ ...p, l: p.m }), d = await pg[name]({ ...p, l: p.p }); const strip = (o) => { if (o && typeof o === 'object') { const { lease, until, ...rest } = o; return { ...rest, lease: !!lease }; } return o || null; };
    assert.deepEqual(strip(d), strip(m), `trin ${i}: ${name} ${JSON.stringify(p)}`); const key = name + ':' + (m?.state ?? m); seen[key] = (seen[key] || 0) + 1;
    if (m?.lease) leases.push({ a, r, m: m.lease, p: d.lease }); if (leases.length > 6) leases.shift();
    if (i % 50 === 0) await same();
  }
  await same(); await pg.end();
  for (const s of ['invoice_reserve:ok', 'invoice_reserve:busy', 'invoice_reserve:conflict', 'invoice_reserve:mismatch', 'invoice_reserve:released', 'invoice_release_begin:busy', 'invoice_release_begin:released', 'invoice_release_end:true', 'invoice_release_end:false']) assert.ok(seen[s] > 2, 'ikke afprøvet: ' + s + ' ' + JSON.stringify(seen));
  async function same() { const s = await state(); const by = (p, q) => (p[0] < q[0] ? -1 : 1);
    assert.deepEqual(s.visits.sort(by), [...model.visits].sort(by)); assert.deepEqual(s.refs.sort(by), [...model.refs].map(([k, v]) => [k, v.state, v.reason ?? null, v.visits, !!v.lease]).sort(by)); }
  console.log('LÅS-TEST OK: efterligningen svarer som PostgreSQL (1500 trin)');
}
// 2) samtidighed: 8 forbindelser reserverer overlappende grupper i tilfældig rækkefølge
{ await owner.q('truncate public.invoice_refs cascade'); const cs = await Promise.all(Array.from({ length: 8 }, client)); const n = { ok: 0, conflict: 0, busy: 0 };
  for (let round = 0; round < 60; round++) {
    const res = await Promise.all(cs.map((c, i) => c.invoice_reserve({ a: '9', r: `SV-${round}-${i % 7}`, visits: [0, 1, 2, 3].map((k) => `r${round}-${(i * 3 + k * 5) % 9}`) })));
    res.forEach((r) => n[r.state]++); assert.ok(res.some((r) => r.state === 'ok'), 'mindst én skal lykkes');
  }
  const s = await state(); for (const [k, st, , visits] of s.refs) assert.deepEqual(s.visits.filter(([, r]) => '9|' + r === k).map(([v]) => v.slice(2)).sort(), st === 'aktiv' ? [...visits].sort() : [], 'alt eller intet: ' + k);
  const all = s.refs.flatMap(([, , , v]) => v); assert.equal(new Set(all).size, all.length, 'et besøg er reserveret to gange'); assert.ok(n.conflict > 100 && n.busy > 5, JSON.stringify(n));
  await Promise.all(cs.map((c) => c.end())); await owner.end(); console.log('LÅS-TEST OK: 8 samtidige forbindelser', JSON.stringify(n));
}
