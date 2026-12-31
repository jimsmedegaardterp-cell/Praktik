import test from 'node:test';
import assert from 'node:assert/strict';
import * as SY from '../js/sync.js';
import { seedDb, freshDb } from '../js/seed.js';
import * as S from '../js/services.js';

const clone = (x) => JSON.parse(JSON.stringify(x));

test('toRecords/applyRecords: rundtur giver samme data', () => {
  const db = seedDb('2026-11-02'); db.dayPlans = { '2026-11-02': { mode: 'optimal', order: ['a'] } }; db.vdraft = { v1: { result: 'udfoert' } }; db.imports = [{ batchId: 'b1', counts: {} }];
  const recs = SY.toRecords(db);
  const back = SY.applyRecords(freshDb(), clone(recs));
  for (const k of ['customers', 'addresses', 'agreements', 'routes', 'visits', 'employees']) assert.deepEqual(back[k].map((x) => x.id).sort(), db[k].map((x) => x.id).sort(), k);
  assert.deepEqual(back.dayPlans, db.dayPlans); assert.deepEqual(back.vdraft, db.vdraft); assert.equal(back.imports.length, 1);
  assert.deepEqual(back.templates, db.templates);
});

const mine = (db, e) => new Set(db.agreements.filter((a) => db.routes.find((r) => r.id === a.routeId)?.employeeId === e).map((a) => a.customerId));

test('to enheder: admin uploader, medarbejder henter KUN egne ruter, ændrer besøg; admin får ændringen', async () => {
  const server = new SY.MemoryBackend(); const org = 'org1';
  const pc = seedDb('2026-11-02'); const pcSync = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' });
  const r1 = await pcSync.sync(pc); assert.ok(r1.pushed > 50); assert.equal(r1.pulled, 0);
  const phone = freshDb(); const phSync = new SY.SyncEngine({ backend: server.as('medarbejder', 'e2'), state: { orgId: org }, role: 'medarbejder' });
  await phSync.sync(phone);
  const exp = mine(pc, 'e2');
  assert.deepEqual(new Set(phone.customers.map((c) => c.id)), exp, 'kun kunder på egne ruter');
  assert.ok(exp.size > 0 && exp.size < pc.customers.length);
  assert.ok(phone.visits.length > 0 && phone.visits.every((v) => pc.routes.find((r) => r.id === v.routeId)?.employeeId === 'e2'));
  assert.ok(!phone.audit.length, 'ser ikke admins auditlog');
  assert.deepEqual(phone.employees.map((e) => e.id), ['e2'], 'ser kun sig selv (ikke kollegers provisionssats)');
  assert.equal(phone.routes.length, pc.routes.length, 'rutenavne er fælles');
  // medarbejder færdigmelder et besøg på telefonen
  const v = phone.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt');
  S.registerVisit(phone, { id: 'u2', role: 'medarbejder', employeeId: 'e2' }, v.id, { result: 'udfoert', opId: 'p1' });
  phone.audit.forEach((a) => (a.byEmp = 'e2'));
  const r3 = await phSync.sync(phone); assert.ok(r3.pushed >= 2, 'besøg + audit');
  await pcSync.sync(pc);
  assert.equal(pc.visits.find((x) => x.id === v.id).status, 'udfoert');
  assert.ok(pc.audit.some((a) => a.byEmp === 'e2'));
  assert.equal((await pcSync.sync(pc)).pushed, 0, 'intet at skubbe bagefter');
  assert.equal((await phSync.sync(phone)).pushed, 0, 'heller ikke fra telefonen');
});

test('medarbejder skubber ikke kunde-ændringer, admin sletter → forsvinder hos andre', async () => {
  const server = new SY.MemoryBackend(); const org = 'o';
  const a = seedDb('2026-11-02'); const aS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await aS.sync(a);
  const m = freshDb(); const mS = new SY.SyncEngine({ backend: server.as('medarbejder', 'e2'), state: { orgId: org }, role: 'medarbejder' }); await mS.sync(m);
  const c0 = m.customers[0]; c0.name = 'Ændret af medarbejder';
  assert.equal(mS.pending(m).filter((r) => r.kind === 'customer').length, 0);
  await mS.sync(m); await aS.sync(a); assert.notEqual(a.customers.find((c) => c.id === c0.id).name, 'Ændret af medarbejder');
  const gone = m.customers[1].id; S.deleteCustomer(a, { id: 'u1', role: 'admin' }, gone);
  a.customers = a.customers.filter((c) => c.id !== gone);
  await aS.sync(a); await mS.sync(m);
  assert.ok(!m.customers.some((c) => c.id === gone));
});

test('rute flyttes til anden medarbejder → forsvinder fra den gamle medarbejders telefon, uden at blive slettet', async () => {
  const server = new SY.MemoryBackend(); const org = 'o';
  const a = seedDb('2026-11-02'); a.employees.push({ id: 'e3', name: 'Medarbejder 2', role: 'medarbejder' });
  const aS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await aS.sync(a);
  const st = { orgId: org }; const m = freshDb(); const mS = new SY.SyncEngine({ backend: server.as('medarbejder', 'e2'), state: st, role: 'medarbejder' }); await mS.sync(m);
  const r1cust = new Set(a.agreements.filter((x) => x.routeId === 'r1').map((x) => x.customerId));
  assert.ok([...r1cust].every((id) => m.customers.some((c) => c.id === id)));
  // telefonen har en kladde på et r1-besøg
  const v = m.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt'); m.vdraft = { [v.id]: { result: 'udfoert' } }; await mS.sync(m);
  a.routes.find((r) => r.id === 'r1').employeeId = 'e3'; const p = await aS.sync(a); assert.ok(p.pushed >= r1cust.size, 'adgangsliste ændret → poster skubbes igen');
  // ny opstart af appen på telefonen (samme gemte tilstand) → fuld afstemning
  const m2S = new SY.SyncEngine({ backend: server.as('medarbejder', 'e2'), state: st, role: 'medarbejder' }); await m2S.sync(m);
  assert.ok([...r1cust].every((id) => !m.customers.some((c) => c.id === id)), 'r1-kunder væk fra telefonen');
  assert.ok(!m.visits.some((x) => x.routeId === 'r1'));
  assert.equal(m2S.pending(m).length, 0, 'intet slettes på serveren');
  await aS.sync(a); assert.equal(a.customers.length, seedDb('2026-11-02').customers.length, 'kunderne findes stadig hos admin');
  const e3 = freshDb(); await new SY.SyncEngine({ backend: server.as('medarbejder', 'e3'), state: { orgId: org }, role: 'medarbejder' }).sync(e3);
  assert.ok([...r1cust].every((id) => e3.customers.some((c) => c.id === id)), 'ny medarbejder ser dem');
});

test('medarbejder sletter kladde efter færdigmelding (sletning må skubbes)', async () => {
  const server = new SY.MemoryBackend(); const org = 'o';
  const a = seedDb('2026-11-02'); await new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }).sync(a);
  const m = freshDb(); const mS = new SY.SyncEngine({ backend: server.as('medarbejder', 'e2'), state: { orgId: org }, role: 'medarbejder' }); await mS.sync(m);
  const v = m.visits.find((x) => x.status === 'planlagt'); m.vdraft = { [v.id]: { note: 'x' } }; await mS.sync(m);
  delete m.vdraft[v.id]; const r = await mS.sync(m); assert.equal(r.pushed, 1);
  assert.equal(Object.values(server.store.rows).find((x) => x.kind === 'vdraft').deleted, true);
});

test('ny enhed overskriver ikke firmaets indstillinger/medarbejdere (henter før den skubber)', async () => {
  const server = new SY.MemoryBackend(); const org = 'o';
  const a = seedDb('2026-11-02'); a.settings.commissionRate = 0.4; a.employees[0].name = 'Jim Rigtig';
  await new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }).sync(a);
  const b = freshDb(); const bS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await bS.sync(b);
  assert.equal(b.settings.commissionRate, 0.4); assert.equal(b.employees.find((e) => e.id === 'e1').name, 'Jim Rigtig');
  const rows = Object.values(server.store.rows); assert.equal(rows.find((r) => r.kind === 'settings').data.settings.commissionRate, 0.4);
  assert.equal(rows.find((r) => r.kind === 'employee' && r.id === 'e1').data.name, 'Jim Rigtig');
});

test('gammel synk-tilstand (uden adgangslister) → admin skubber alt igen med adgangsliste', async () => {
  const server = new SY.MemoryBackend(); const org = 'o';
  const a = seedDb('2026-11-02'); const st = { orgId: org };
  await new SY.SyncEngine({ backend: server.as('admin'), state: st, role: 'admin' }).sync(a);
  for (const r of Object.values(server.store.rows)) r.emps = null; // som før opdateringen
  delete st.v;
  const r = await new SY.SyncEngine({ backend: server.as('admin'), state: st, role: 'admin' }).sync(a);
  assert.ok(r.pushed > 50);
  assert.ok(Object.values(server.store.rows).filter((x) => x.kind === 'customer').every((x) => Array.isArray(x.emps)));
});

test('samtidige ændringer på forskellige poster flettes', async () => {
  const server = new SY.MemoryBackend(); const org = 'o';
  const a = seedDb('2026-11-02'); const aS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await aS.sync(a);
  const b = freshDb(); const bS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await bS.sync(b);
  a.customers[0].notes = 'fra A'; b.customers[1].notes = 'fra B';
  await aS.sync(a); await bS.sync(b); await aS.sync(a);
  assert.equal(a.customers.find((c) => c.id === b.customers[1].id).notes, 'fra B');
  assert.equal(b.customers.find((c) => c.id === a.customers[0].id).notes, 'fra A');
});

test('rolig tilstand: gentagne synk skubber og henter intet (jsonb ændrer nøglerækkefølge)', async () => {
  const server = new SY.MemoryBackend(); const org = 'o';
  const a = seedDb('2026-11-02'); a.settings.zz = 1; a.settings.a = 2; const aS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' });
  await aS.sync(a); await aS.sync(a);
  for (let i = 0; i < 3; i++) { const r = await aS.sync(a); assert.deepEqual(r, { pushed: 0, pulled: 0 }, 'admin runde ' + i); }
  const m = freshDb(); const mS = new SY.SyncEngine({ backend: server.as('medarbejder', 'e2'), state: { orgId: org }, role: 'medarbejder' });
  await mS.sync(m); await mS.sync(m);
  for (let i = 0; i < 3; i++) { const r = await mS.sync(m); assert.deepEqual(r, { pushed: 0, pulled: 0 }, 'medarbejder runde ' + i); }
  a.customers[0].notes = 'ny'; const r1 = await aS.sync(a); assert.equal(r1.pushed, 1);
  await aS.sync(a); assert.deepEqual(await aS.sync(a), { pushed: 0, pulled: 0 });
});

test('medarbejder: note til kunde og "meldt udsat" synkroniseres til admin (uden at ændre besøget)', async () => {
  const server = new SY.MemoryBackend(); const org = 'o';
  const a = seedDb('2026-11-02'); const aS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await aS.sync(a);
  const m = freshDb(); const mS = new SY.SyncEngine({ backend: server.as('medarbejder', 'e2'), state: { orgId: org }, role: 'medarbejder' }); await mS.sync(m);
  const v = m.visits.find((x) => x.status === 'planlagt'); const c = m.customers.find((x) => x.id === v.customerId);
  (m.customerNotes ||= []).push({ id: 'n1', customerId: c.id, addressId: v.addressId, text: 'Ny kode 1234', by: 'u2', byName: 'Mads', at: '2026-11-06T10:00:00Z' });
  v.flag = { kind: 'udsat', note: 'Ikke hjemme', by: 'u2', at: '2026-11-06T10:01:00Z' };
  const r = await mS.sync(m); assert.ok(r.pushed >= 2);
  await aS.sync(a);
  assert.equal(a.customerNotes.find((n) => n.id === 'n1').text, 'Ny kode 1234');
  const av = a.visits.find((x) => x.id === v.id); assert.equal(av.flag.note, 'Ikke hjemme'); assert.equal(av.status, 'planlagt'); assert.equal(av.plannedDate, v.plannedDate);
});

// ---------------- Konflikter (compare-and-swap) – review #103/#108: ingen tabt færdigmelding ----------------
const adm = { id: 'u1', role: 'admin', employeeId: 'e1' }; const emp = { id: 'u2', role: 'medarbejder', employeeId: 'e2' };
async function twoDevices() {
  const server = new SY.MemoryBackend(); const org = 'o';
  const pc = seedDb('2026-11-02'); const pcS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await pcS.sync(pc);
  const ph = freshDb(); const phS = new SY.SyncEngine({ backend: server.as('medarbejder', 'e2'), state: { orgId: org }, role: 'medarbejder' }); await phS.sync(ph);
  return { server, org, pc, pcS, ph, phS };
}
const complete = (ph, id) => { S.registerVisit(ph, emp, id, { result: 'udfoert', opId: 'p-' + id }); ph.audit.forEach((a) => (a.byEmp = 'e2')); };

for (const order of ['medarbejder først', 'admin først']) test(`færdigmelding offline + admin flytter samme besøg offline (${order}) → færdigmeldingen bevares overalt`, async () => {
  const { pc, pcS, ph, phS, server } = await twoDevices();
  const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt');
  complete(ph, v.id); pc.visits.find((x) => x.id === v.id).plannedDate = '2026-11-20';
  if (order === 'medarbejder først') { await phS.sync(ph); await pcS.sync(pc); } else { await pcS.sync(pc); await phS.sync(ph); await pcS.sync(pc); }
  await phS.sync(ph);
  assert.equal(pc.visits.find((x) => x.id === v.id).status, 'udfoert', 'admin');
  assert.equal(ph.visits.find((x) => x.id === v.id).status, 'udfoert', 'telefon');
  assert.equal(Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === v.id).data.status, 'udfoert', 'server');
  const c = [...pcS.s.conflicts, ...phS.s.conflicts].find((x) => x.id === v.id); assert.ok(c, 'konflikten er logget'); assert.ok(c.server || c.local);
});

test('færdigmelding af et besøg, som admin har optimeret væk (ny rytme) → besøget genskabes som udført, afløseren fjernes, ingen dobbelt gang', async () => {
  for (const order of ['medarbejder først', 'admin først']) {
    const { pc, pcS, ph, phS } = await twoDevices();
    const a = pc.agreements.find((x) => x.routeId === 'r1' && x.intervalWeeks === 4);
    const v = ph.visits.filter((x) => x.agreementId === a.id && x.status === 'planlagt' && x.plannedDate >= '2026-11-09').sort((x, y) => (x.plannedDate < y.plannedDate ? -1 : 1))[0];
    complete(ph, v.id); // offline på telefonen
    const anchor = new Date(Date.parse(a.anchorDate + 'T00:00:00Z') + 7 * 864e5).toISOString().slice(0, 10);
    S.applyRouteMoves(pc, adm, [{ agreementIds: [a.id], addressId: a.addressId, anchors: { [a.id]: anchor } }], '2026-11-02', '2027-05-01', {}); // offline: optimering (+7 dage)
    assert.ok(!pc.visits.some((x) => x.id === v.id), 'optimeringen har slettet det gamle besøg');
    if (order === 'medarbejder først') { await phS.sync(ph); await pcS.sync(pc); } else { await pcS.sync(pc); await phS.sync(ph); await pcS.sync(pc); }
    await phS.sync(ph); await pcS.sync(pc);
    for (const [n, db] of [['admin', pc], ['telefon', ph]]) {
      assert.equal(db.visits.find((x) => x.id === v.id)?.status, 'udfoert', `${order}/${n}: færdigmeldingen er bevaret`);
      const near = db.visits.filter((x) => x.agreementId === a.id && x.id !== v.id && Math.abs(Date.parse(x.rhythmDate) - Date.parse(v.rhythmDate)) <= 14 * 864e5);
      assert.deepEqual(near.map((x) => x.status), [], `${order}/${n}: ingen dobbelt gang`);
    }
    assert.ok(pcS.s.conflicts.some((c) => /afløst af "udfoert" besøg/.test(c.note)), "fjernelsen er logget");
  }
});

/** Telefonen registrerer `result` på et besøg offline; admin optimerer aftalen offline (ankeret flyttes `shift` dage). */
async function rhythmCase(result, shift, order, pick = (vs) => vs[0]) {
  const { pc, pcS, ph, phS, server } = await twoDevices();
  const a = pc.agreements.find((x) => x.routeId === 'r1' && x.intervalWeeks === 4);
  const v = pick(ph.visits.filter((x) => x.agreementId === a.id && x.status === 'planlagt' && x.plannedDate >= '2026-11-09').sort((x, y) => (x.plannedDate < y.plannedDate ? -1 : 1)));
  if (result === 'udsat') { S.registerVisit(ph, emp, v.id, { result: 'udsat', opId: 'p-u', note: 'regn' }); ph.audit.forEach((x) => (x.byEmp = 'e2')); } else complete(ph, v.id);
  const anchor = new Date(Date.parse(a.anchorDate + 'T00:00:00Z') + shift * 864e5).toISOString().slice(0, 10);
  S.applyRouteMoves(pc, adm, [{ agreementIds: [a.id], addressId: a.addressId, anchors: { [a.id]: anchor } }], '2026-11-02', '2027-05-01', {});
  if (order === 'medarbejder først') { await phS.sync(ph); await pcS.sync(pc); } else { await pcS.sync(pc); await phS.sync(ph); await pcS.sync(pc); }
  await phS.sync(ph); await pcS.sync(pc); await phS.sync(ph);
  const srv = Object.values(server.store.rows).filter((r) => r.kind === 'visit' && !r.deleted).map((r) => r.data);
  const near = (vs) => vs.filter((x) => x.agreementId === a.id && x.id !== v.id && Math.abs(Date.parse(x.rhythmDate) - Date.parse(v.rhythmDate)) <= 14 * 864e5);
  return { pc, ph, pcS, v, a, srv, near };
}

for (const order of ['medarbejder først', 'admin først']) test(`udsat gang + rytmeskift (${order}) → den nye planlagte gang beholdes og overtager udsættelsen; ingen dobbelt åben gang`, async () => {
  const { pc, ph, pcS, v, srv, near } = await rhythmCase('udsat', 3, order);
  for (const [n, vs] of [['admin', pc.visits], ['telefon', ph.visits], ['server', srv]]) {
    const nn = near(vs); assert.equal(nn.length, 1, `${n}: præcis én ny gang`); assert.equal(nn[0].status, 'planlagt', `${n}: den nye gang er planlagt`);
    assert.ok(nn[0].history.some((h) => h.action === 'udsat' && h.from === v.id && h.fromDate === v.plannedDate), `${n}: udsættelsen er overført med den gamle gangs id og dato`);
    assert.ok(!vs.some((x) => x.id === v.id), `${n}: den gamle udsatte gang er fjernet`);
  }
  assert.ok(pcS.s.conflicts.some((c) => /overført til den planlagte gang/.test(c.note)), 'overførslen er logget');
});

for (const result of ['udfoert', 'udsat']) test(`"${result}" + rytmeskift med to lige nære nye gange → intet slettes, konflikt logges`, async () => {
  const { pc, pcS, v, near } = await rhythmCase(result, 14, 'medarbejder først', (vs) => vs[1]);
  const nn = near(pc.visits); assert.equal(nn.length, 2, 'begge nye gange er beholdt'); assert.ok(nn.every((x) => x.status === 'planlagt'));
  assert.equal(pc.visits.find((x) => x.id === v.id)?.status, result, 'den registrerede gang er beholdt');
  assert.ok(pcS.s.conflicts.some((c) => /to lige nære planlagte gange/.test(c.note)), 'tvetydigheden er logget');
});

test('fordeling: medarbejder tilføjer en kollega på besøget → adgangslisten ændres ikke af medarbejderen, men af admins enhed; kollegaen ser besøget bagefter', async () => {
  const { pc, pcS, ph, phS, server } = await twoDevices();
  const e3 = freshDb(); const e3S = new SY.SyncEngine({ backend: server.as('medarbejder', 'e3'), state: { orgId: 'o' }, role: 'medarbejder' }); await e3S.sync(e3);
  const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt');
  const row = () => Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === v.id);
  S.registerVisit(ph, emp, v.id, { result: 'udfoert', opId: 'p-f', split: [{ employeeId: 'e2', pct: 50 }, { employeeId: 'e3', pct: 50 }] }); ph.audit.forEach((x) => (x.byEmp = 'e2'));
  await phS.sync(ph);
  assert.equal(row().data.status, 'udfoert'); assert.ok(!row().emps.includes('e3'), 'medarbejderen har ikke selv givet e3 adgang');
  await e3S.sync(e3); assert.ok(!e3.visits.some((x) => x.id === v.id), 'e3 ser det ikke endnu');
  await pcS.sync(pc); await pcS.sync(pc);
  assert.ok(row().emps.includes('e3'), 'admins enhed har sat adgangen ud fra fordelingen');
  await e3S.sync(e3); assert.equal(e3.visits.find((x) => x.id === v.id)?.status, 'udfoert', 'e3 ser besøget');
  await phS.sync(ph); assert.equal(ph.visits.find((x) => x.id === v.id)?.status, 'udfoert');
});

test('medarbejder kan ikke ændre adgangslisten, heller ikke med en ældre app-version (serveren ignorerer det)', async () => {
  const { ph, phS, server } = await twoDevices(); const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt');
  const row = () => Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === v.id); const before = row().emps;
  const res = await phS.b.pushCas('o', [{ kind: 'visit', id: v.id, data: { ...row().data, note: 'x' }, deleted: false, emps: ['e2', 'e3'], ver: row().updated_at }]);
  assert.ok(res[0].ok); assert.deepEqual(row().emps, before, 'adgangslisten er uændret'); assert.equal(row().data.note, 'x', 'dataændringen er skrevet');
});

// ---- Medarbejderes skrivninger begrænses som i databasen (records_guard): ingen indirekte adgangsændring via besøgsdata ----
async function threeDevices() {
  const t = await twoDevices(); const e3 = freshDb(); const e3S = new SY.SyncEngine({ backend: t.server.as('medarbejder', 'e3'), state: { orgId: 'o' }, role: 'medarbejder' }); await e3S.sync(e3);
  t.pc.routes.find((r) => r.id === 'r2').employeeId = 'e3'; await t.pcS.sync(t.pc); await e3S.sync(e3); await t.phS.sync(t.ph);
  const row = (kind, id) => Object.values(t.server.store.rows).find((r) => r.kind === kind && r.id === id);
  return { ...t, e3, e3S, row };
}
test('medarbejder flytter et besøg til en kollegas rute (direkte skrivning) → serveren beholder ruten; efter admin-synk har kollegaen ingen adgang', async () => {
  const { pc, pcS, ph, phS, e3, e3S, row } = await threeDevices();
  const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt'); const r0 = row('visit', v.id);
  const res = await phS.b.pushCas('o', [{ kind: 'visit', id: v.id, data: { ...r0.data, routeId: 'r2', plannedDate: '2027-01-15', customerId: 'x' }, deleted: false, emps: r0.emps, ver: r0.updated_at }]);
  assert.ok(res[0].ok); assert.equal(row('visit', v.id).data.routeId, 'r1'); assert.equal(row('visit', v.id).data.plannedDate, v.plannedDate); assert.equal(row('visit', v.id).data.customerId, v.customerId);
  await pcS.sync(pc); await pcS.sync(pc); await e3S.sync(e3);
  assert.ok(!row('visit', v.id).emps.includes('e3'), 'e3 har ikke fået adgang'); assert.ok(!e3.visits.some((x) => x.id === v.id), 'e3 ser ikke besøget');
  // samme via appen (lokal ændring på telefonen): skrivningen går igennem uden ruteændring, og telefonen retter sig efter serveren
  ph.visits.find((x) => x.id === v.id).routeId = 'r2'; await phS.sync(ph); await phS.sync(ph);
  assert.equal(row('visit', v.id).data.routeId, 'r1'); assert.equal(ph.visits.find((x) => x.id === v.id).routeId, 'r1', 'telefonen har serverens rute igen');
});

test('registrering kun i eget navn og kun til højere rang; fordeling ved registrering er tilladt, men ikke bagefter', async () => {
  const { ph, phS, row } = await threeDevices();
  const [v1, v2] = ph.visits.filter((x) => x.routeId === 'r1' && x.status === 'planlagt');
  const put = (v, data) => { const r = row('visit', v.id); return phS.b.pushCas('o', [{ kind: 'visit', id: v.id, data: { ...r.data, ...data }, deleted: false, emps: r.emps, ver: r.updated_at }]); };
  await put(v1, { status: 'udfoert', completion: { opId: 'x', by: 'e3', at: '2027-01-05T10:00:00Z' } });
  assert.equal(row('visit', v1.id).data.status, 'planlagt', 'færdigmelding i en kollegas navn er ikke skrevet');
  await put(v1, { status: 'udfoert', completion: { opId: 'y', by: 'e2', at: '2027-01-05T10:00:00Z' }, split: [{ employeeId: 'e2', pct: 50 }, { employeeId: 'e3', pct: 50 }] });
  assert.equal(row('visit', v1.id).data.status, 'udfoert'); assert.equal(row('visit', v1.id).data.split.length, 2, 'fordeling ved registrering er tilladt');
  await put(v1, { split: [{ employeeId: 'e2', pct: 10 }, { employeeId: 'e3', pct: 90 }] });
  assert.equal(row('visit', v1.id).data.split[0].pct, 50, 'fordelingen kan ikke ændres bagefter af medarbejderen');
  await put(v1, { status: 'delvis', completion: { opId: 'z', by: 'e2', at: '2027-01-05T11:00:00Z' } });
  assert.equal(row('visit', v1.id).data.completion.opId, 'y', 'samme rang: den første registrering beholdes');
  await put(v1, { note: 'ok' }); assert.equal(row('visit', v1.id).data.note, 'ok', 'andre felter (note, historik, markering) kan stadig skrives');
  const r2 = row('visit', v2.id); await phS.b.pushCas('o', [{ kind: 'visit', id: v2.id, data: null, deleted: true, emps: r2.emps, ver: r2.updated_at }]);
  assert.ok(!row('visit', v2.id).deleted, 'medarbejder sletter ikke besøg');
});

test('nyt besøg fra en medarbejder: kun på egen rute for en kunde, medarbejderen ser – ellers afvist som usynligt; planlagte besøg fra planAhead skubbes ikke', async () => {
  const { pc, ph, phS, row } = await threeDevices();
  const v = ph.visits.find((x) => x.routeId === 'r1'); const other = pc.visits.find((x) => x.routeId === 'r2');
  const mk = (id, d) => ({ kind: 'visit', id, data: { ...v, id, status: 'udfoert', completion: { opId: id, by: 'e2', at: '2027-01-05T10:00:00Z' }, ...d }, deleted: false, emps: ['e2'], ver: null });
  let res = await phS.b.pushCas('o', [mk('n1', { routeId: 'r2' })]); assert.deepEqual(res[0], { ok: false, server: null }, 'en kollegas rute');
  res = await phS.b.pushCas('o', [mk('n2', { customerId: other.customerId })]);
  if (!(row('customer', other.customerId).emps || []).includes('e2')) assert.deepEqual(res[0], { ok: false, server: null }, 'en kunde medarbejderen ikke ser');
  res = await phS.b.pushCas('o', [mk('n3', { completion: { opId: 'n3', by: 'e3' } })]); assert.deepEqual(res[0], { ok: false, server: null }, 'i en kollegas navn');
  res = await phS.b.pushCas('o', [mk('n4', {})]); assert.ok(res[0].ok, 'egen rute, egen kunde');
  ph.visits.push({ ...v, id: 'plan-lokal', status: 'planlagt', history: [] }); // fx planAhead på en forældet telefon
  assert.ok(!phS.pending(ph).some((r) => r.id === 'plan-lokal'), 'et nyt planlagt besøg skubbes ikke fra en medarbejder');
});

for (const variant of ['samme adgangsliste', 'forskellig adgangsliste']) test(`identitet: en serverrække med et andet id i data (${variant}) isoleres hos admin – ingen dublet, det andet besøg uændret; næste skrivning erstatter den`, async () => {
  const { pc, pcS, ph, phS, server } = await twoDevices();
  const [v1, v2] = pc.visits.filter((x) => x.routeId === 'r1' && x.status === 'planlagt');
  const k1 = Object.keys(server.store.rows).find((k) => k.endsWith('|visit/' + v1.id)); const r2 = Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === v2.id);
  // som skrevet af en ældre/fejlbehæftet klient: række v1 indeholder v2's data
  server.store.rows[k1] = { ...server.store.rows[k1], data: { ...r2.data, status: 'udfoert' }, emps: variant === 'samme adgangsliste' ? r2.emps : ['e1'], updated_at: new Date(Date.UTC(2026, 0, 1) + ++server.store.clock * 1000).toISOString() };
  const before2 = JSON.stringify(pc.visits.find((x) => x.id === v2.id)); const before1 = JSON.stringify(pc.visits.find((x) => x.id === v1.id));
  await pcS.sync(pc);
  const ids = pc.visits.map((x) => x.id); assert.equal(new Set(ids).size, ids.length, 'ingen dublet-id');
  assert.equal(JSON.stringify(pc.visits.find((x) => x.id === v2.id)), before2, 'det andet besøg er uændret'); assert.equal(JSON.stringify(pc.visits.find((x) => x.id === v1.id)), before1, 'besøget selv er uændret');
  assert.ok(!Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === v1.id).deleted, 'ingen sletning');
  assert.ok(pcS.s.conflicts.some((c) => c.id === v1.id && /andet id i data/.test(c.note)), 'isolationen er logget');
  pc.visits.find((x) => x.id === v1.id).note = 'rettet'; await pcS.sync(pc);
  assert.equal(server.store.rows[k1].data.id, v1.id, 'næste skrivning erstatter den inkonsistente række');
  await phS.sync(ph); const pids = ph.visits.map((x) => x.id); assert.equal(new Set(pids).size, pids.length, 'telefonen: ingen dublet');
});

test('identitet: en inkonsistent "udført"-række for en optimeret-væk gang udløser IKKE rytmeafløseren; en gyldig gør (kontrast)', async () => {
  for (const valid of [false, true]) {
    const { pc, pcS, server } = await twoDevices();
    const a = pc.agreements.find((x) => x.routeId === 'r1' && x.intervalWeeks === 4);
    const old = pc.visits.filter((x) => x.agreementId === a.id && x.status === 'planlagt' && x.plannedDate >= '2026-11-09').sort((x, y) => (x.plannedDate < y.plannedDate ? -1 : 1))[0];
    const anchor = new Date(Date.parse(a.anchorDate + 'T00:00:00Z') + 3 * 864e5).toISOString().slice(0, 10);
    S.applyRouteMoves(pc, adm, [{ agreementIds: [a.id], addressId: a.addressId, anchors: { [a.id]: anchor } }], '2026-11-02', '2027-05-01', {});
    await pcS.sync(pc); // den gamle gang er slettet på serveren, den nye gang findes
    const near = () => pc.visits.filter((x) => x.agreementId === a.id && x.id !== old.id && x.status === 'planlagt' && Math.abs(Date.parse(x.rhythmDate) - Date.parse(old.rhythmDate)) <= 14 * 864e5);
    const twin = near()[0]; assert.ok(twin, 'ny gang findes');
    const k = Object.keys(server.store.rows).find((x) => x.endsWith('|visit/' + old.id));
    server.store.rows[k] = { ...server.store.rows[k], deleted: false, data: { ...old, id: valid ? old.id : 'legacy-x', status: 'udfoert', completion: { opId: 'z', by: 'e2', at: '2026-11-10T10:00:00Z' } },
      updated_at: new Date(Date.UTC(2026, 0, 1) + ++server.store.clock * 1000).toISOString() };
    await pcS.sync(pc); await pcS.sync(pc);
    const srvTwin = Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === twin.id);
    if (!valid) {
      assert.ok(near().some((x) => x.id === twin.id), 'den nye gang er bevaret hos admin'); assert.ok(!srvTwin.deleted, 'og på serveren');
      assert.ok(!pc.visits.some((x) => x.id === old.id || x.id === 'legacy-x'), 'den inkonsistente række er ikke anvendt');
      assert.ok(!pcS.s.conflicts.some((c) => /afløst af/.test(c.note || '')), 'ingen afløser-logning');
    } else {
      assert.equal(pc.visits.find((x) => x.id === old.id)?.status, 'udfoert', 'gyldig registrering er genskabt');
      assert.ok(!near().length && srvTwin.deleted, 'og afløser den nye gang som før');
    }
  }
});

test('rytmeafløser kræver sammenhæng: en registrering med en anden kundes aftale ændrer ikke den aftales kalender; en sammenhængende gør (kontrast)', async () => {
  for (const consistent of [false, true]) {
    const { pc, pcS, server } = await twoDevices();
    const A = pc.agreements.find((x) => x.routeId === 'r1' && x.intervalWeeks === 4);
    const B = pc.agreements.find((x) => x.customerId !== A.customerId && x.intervalWeeks && pc.visits.some((v) => v.agreementId === x.id && v.status === 'planlagt' && v.plannedDate >= '2026-11-09'));
    const bv = pc.visits.filter((v) => v.agreementId === B.id && v.status === 'planlagt' && v.plannedDate >= '2026-11-09').sort((x, y) => (x.plannedDate < y.plannedDate ? -1 : 1))[0];
    pc.visits.push({ ...JSON.parse(JSON.stringify(bv)), id: 'old-x' }); await pcS.sync(pc); // en gammel gang, admin kendte …
    pc.visits = pc.visits.filter((v) => v.id !== 'old-x'); await pcS.sync(pc); // … og fjernede (fx ved optimering)
    const k = Object.keys(server.store.rows).find((x) => x.endsWith('|visit/old-x'));
    const data = { ...bv, id: 'old-x', status: 'udfoert', completion: { opId: 'q', by: 'e2', at: '2026-11-10T10:00:00Z' }, ...(consistent ? {} : { customerId: A.customerId, addressId: A.addressId }) };
    server.store.rows[k] = { ...server.store.rows[k], deleted: false, data, updated_at: new Date(Date.UTC(2026, 0, 1) + ++server.store.clock * 1000).toISOString() };
    await pcS.sync(pc); await pcS.sync(pc);
    const srvB = Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === bv.id);
    if (!consistent) {
      assert.ok(pc.visits.some((v) => v.id === bv.id && v.status === 'planlagt'), 'den anden aftales gang er bevaret hos admin'); assert.ok(!srvB.deleted, 'og på serveren');
      assert.equal(pc.visits.find((v) => v.id === 'old-x')?.status, 'udfoert', 'registreringen selv er bevaret');
      assert.ok(pcS.s.conflicts.some((c) => /hører ikke til besøgets kunde/.test(c.note || '')), 'inkonsistensen er logget');
    } else assert.ok(!pc.visits.some((v) => v.id === bv.id) && srvB.deleted, 'sammenhængende gammel gang afløser som før');
  }
});

test('holdbar konfliktjournal: tabende registrering + netfejl i hentningen + genstart → registreringen ligger i auditloggen og når serveren', async () => {
  const server = new SY.MemoryBackend(); const hook = (d, c) => S.auditSyncConflict(d, 'u1', c);
  const A = seedDb('2026-11-02'); const AS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: 'o' }, role: 'admin', onConflict: hook }); await AS.sync(A);
  const B = freshDb(); let BS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: 'o' }, role: 'admin', onConflict: hook }); await BS.sync(B);
  const v = planned(B);
  S.registerVisit(A, adm, v.id, { result: 'udfoert', opId: 'a1', payMethod: 'kontant', cashPaid: true, cashAmount: 300 }); await AS.sync(A);
  S.registerVisit(B, adm, v.id, { result: 'udfoert', opId: 'b1', payMethod: 'mobilepay' });
  const persisted = JSON.parse(JSON.stringify(BS.s)); // sidst gemte synktilstand
  const realPull = BS.b.pull.bind(BS.b); BS.b.pull = async () => { throw new Error('netværk'); };
  await assert.rejects(BS.sync(B), /netværk/);
  assert.equal(B.visits.find((x) => x.id === v.id).completion.opId, 'a1', 'kalenderen har den første registrering');
  const saved = JSON.parse(JSON.stringify(B)); // db gemt ved skjul af appen
  const j = saved.audit.find((a) => a.action === 'sync.conflict' && a.ref === 'visit/' + v.id); assert.ok(j, 'konflikten er journaliseret i db, før den blev gemt');
  assert.equal(j.detail.local.completion.opId, 'b1'); assert.equal(j.detail.local.completion.payMethod ?? j.detail.local.payMethod ?? 'mobilepay', 'mobilepay');
  BS.b.pull = realPull; BS = new SY.SyncEngine({ backend: server.as('admin'), state: persisted, role: 'admin', onConflict: hook }); // genstart
  await BS.sync(saved); await BS.sync(saved); await AS.sync(A);
  const onServer = Object.values(server.store.rows).find((r) => r.kind === 'audit' && r.data.action === 'sync.conflict' && r.data.detail?.local?.completion?.opId === 'b1');
  assert.ok(onServer, 'den tabende registrering er på serveren'); assert.ok(A.audit.some((a) => a.detail?.local?.completion?.opId === 'b1'), 'og hos den anden admin');
});

test('afvist genskabelse (ruten er nu en kollegas) → medarbejderens registrering journaliseres, ikke tabt i stilhed', async () => {
  const { pc, pcS, ph, server } = await twoDevices(); const hook = (d, c) => { S.auditSyncConflict(d, 'u2', c); d.audit.forEach((a) => (a.byEmp ||= 'e2')); };
  const phS = new SY.SyncEngine({ backend: server.as('medarbejder', 'e2'), state: JSON.parse(JSON.stringify((await (async () => { const e = new SY.SyncEngine({ backend: server.as('medarbejder', 'e2'), state: { orgId: 'o' }, role: 'medarbejder' }); await e.sync(ph); return e; })()).s)), role: 'medarbejder', onConflict: hook });
  const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt' && x.agreementId);
  complete(ph, v.id);
  pc.visits = pc.visits.filter((x) => x.id !== v.id); await pcS.sync(pc); // admin fjerner gangen …
  pc.routes.find((r) => r.id === 'r1').employeeId = 'e3'; await pcS.sync(pc); // … og giver ruten til en kollega
  await phS.sync(ph).catch(() => {}); await phS.sync(ph).catch(() => {}); await phS.sync(ph).catch(() => {});
  const j = ph.audit.find((a) => a.action === 'sync.conflict' && a.ref === 'visit/' + v.id && a.detail?.local?.completion);
  assert.ok(j, 'registreringen er journaliseret på telefonen'); assert.equal(j.detail.local.status, 'udfoert');
  assert.ok(Object.values(server.store.rows).some((r) => r.kind === 'audit' && r.data.ref === 'visit/' + v.id && r.data.detail?.local?.completion), 'og på serveren (admin kan se den)');
});

test('identitet og planlægning i databasen: medarbejder kan ikke skrive et andet data-id eller oprette et planlagt besøg', async () => {
  const { ph, phS, server } = await twoDevices(); const [v1, v2] = ph.visits.filter((x) => x.routeId === 'r1' && x.status === 'planlagt');
  const r1 = Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === v1.id);
  const d = (await phS.b.pushCas('o', [{ kind: 'visit', id: v1.id, data: { ...v2, note: 'x' }, deleted: false, emps: r1.emps, ver: r1.updated_at }]))[0];
  assert.ok(!d.ok && d.denied && d.server.data.id === v1.id, 'opdatering med andet data-id afvises (42501) – rækken er uændret');
  const mk = (id, d) => ({ kind: 'visit', id, data: { ...v1, id, completion: { opId: id, by: 'e2' }, ...d }, deleted: false, emps: ['e2'], ver: null });
  assert.deepEqual((await phS.b.pushCas('o', [mk('n7', { id: v2.id, status: 'udfoert' })]))[0], { ok: false, server: null }, 'oprettelse med andet data-id');
  assert.deepEqual((await phS.b.pushCas('o', [mk('n8', { status: 'planlagt', completion: undefined })]))[0], { ok: false, server: null }, 'planlagt besøg');
  assert.ok((await phS.b.pushCas('o', [mk('n9', { status: 'udfoert' })]))[0].ok, 'registreret besøg på egen rute');
});

test('ændret på to admin-enheder → ingen overskrivning uset: konflikten logges med begge versioner', async () => {
  const server = new SY.MemoryBackend(); const org = 'o';
  const a = seedDb('2026-11-02'); const aS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await aS.sync(a);
  const b = freshDb(); const bS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await bS.sync(b);
  const id = a.customers[0].id; a.customers[0].notes = 'fra A'; b.customers.find((c) => c.id === id).notes = 'fra B';
  await aS.sync(a); await bS.sync(b); await aS.sync(a);
  const c = bS.s.conflicts.find((x) => x.id === id); assert.ok(c); assert.equal(c.server.notes, 'fra A'); assert.equal(c.local.notes, 'fra B');
  assert.equal(a.customers.find((x) => x.id === id).notes, 'fra B'); assert.equal(b.customers.find((x) => x.id === id).notes, 'fra B');
});

test('sletning slår ikke en ændring fra en anden enhed; to forskellige færdigmeldinger → den første beholdes, den anden logges', async () => {
  const r1 = SY.resolveConflict({ kind: 'customer', id: 'c', deleted: true, data: null }, { kind: 'customer', id: 'c', data: { id: 'c', notes: 'ny' }, deleted: false });
  assert.equal(r1.take, 'server');
  const done = (by) => ({ id: 'v', status: 'udfoert', completion: { by, at: '2026-11-03' }, history: [] });
  const r2 = SY.resolveConflict({ kind: 'visit', id: 'v', data: done('e2') }, { kind: 'visit', id: 'v', data: done('e3'), deleted: false });
  assert.equal(r2.take, 'server'); assert.match(r2.note, /to forskellige registreringer/);
  const r3 = SY.resolveConflict({ kind: 'visit', id: 'v', data: { id: 'v', status: 'planlagt', plannedDate: 'x', history: [{ at: '2', action: 'flyttet' }] } }, { kind: 'visit', id: 'v', data: { id: 'v', status: 'planlagt', plannedDate: 'y', history: [{ at: '1', action: 'husk' }] } });
  assert.equal(r3.take, 'local'); assert.deepEqual(r3.data.history.map((h) => h.action), ['husk', 'flyttet'], 'historik flettes');
});

test('tabt svar: skrivningen lykkedes, men svaret kom ikke → næste synk giver ingen konflikt og ingen dobbelt skrivning', async () => {
  const server = new SY.MemoryBackend(); const org = 'o';
  const pc = seedDb('2026-11-02'); const be = server.as('admin'); const pcS = new SY.SyncEngine({ backend: be, state: { orgId: org }, role: 'admin' }); await pcS.sync(pc);
  pc.customers[0].notes = 'ny';
  const real = be.pushCas.bind(be); let lose = true; be.pushCas = async (o, rows) => { const r = await real(o, rows); if (lose) { lose = false; throw new Error('netværk'); } return r; };
  await assert.rejects(pcS.sync(pc), /netværk/);
  const clock = server.store.clock; await pcS.sync(pc);
  assert.equal(pcS.s.conflicts.length, 0); assert.equal(server.store.clock, clock, 'intet skrevet igen');
});

test('ny post med et id, der allerede findes (to enheder opretter samme kladde) → ikke overskrevet uset', async () => {
  const server = new SY.MemoryBackend(); const org = 'o';
  const a = seedDb('2026-11-02'); const aS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await aS.sync(a);
  const b = freshDb(); const bS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await bS.sync(b);
  a.vdraft = { vX: { result: 'udfoert', by: 'A' } }; b.vdraft = { vX: { result: 'udsat', by: 'B' } };
  await aS.sync(a); await bS.sync(b);
  const c = bS.s.conflicts.find((x) => x.kind === 'vdraft'); assert.ok(c); assert.equal(c.server.by, 'A');
});

test('adgang reelt mistet (ruten flyttet til en anden) med usynket færdigmelding → ikke kasseret uset: gemt fuldt i loggen, fjernet fra enheden', async () => {
  const { pc, pcS, ph, phS, server } = await twoDevices();
  const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt');
  pc.routes.find((r) => r.id === 'r1').employeeId = 'e3'; await pcS.sync(pc); // admin flytter ruten til en anden
  complete(ph, v.id);
  await phS.sync(ph); await phS.sync(ph);
  assert.ok(!ph.visits.some((x) => x.id === v.id), 'besøget er fjernet fra telefonen');
  const c = phS.s.conflicts.find((x) => x.id === v.id); assert.ok(c, 'konflikten er logget'); assert.equal(c.local.status, 'udfoert'); assert.ok(c.local.completion, 'med hele færdigmeldingen');
  assert.equal(Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === v.id).data.status, 'planlagt', 'serveren er uændret (admin afgør)');
});

test('netværksfejl før skrivning → næste (fulde) synk bevarer og skriver den usynkede færdigmelding', async () => {
  const { pc, pcS, ph, phS, server } = await twoDevices();
  const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt'); complete(ph, v.id);
  const real = phS.b.pushCas.bind(phS.b); let fail = true; phS.b.pushCas = async (o, rows) => { if (fail) { fail = false; throw new Error('netværk'); } return real(o, rows); };
  await assert.rejects(phS.sync(ph), /netværk/);
  await phS.sync(ph); // fuld afstemning først (efter fejl), derefter skrivning
  assert.equal(ph.visits.find((x) => x.id === v.id)?.status, 'udfoert', 'telefonen har stadig færdigmeldingen');
  assert.equal(Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === v.id).data.status, 'udfoert', 'og serveren har den');
  await pcS.sync(pc); assert.equal(pc.visits.find((x) => x.id === v.id).status, 'udfoert');
});

test('medarbejder-enhed fra før denne version (ingen versioner) med usynket færdigmelding → bevaret og skrevet', async () => {
  const { server, org, ph, phS } = await twoDevices();
  const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt'); complete(ph, v.id);
  const st = JSON.parse(JSON.stringify(phS.s)); delete st.ver; delete st.conflicts;
  const up = new SY.SyncEngine({ backend: server.as('medarbejder', 'e2'), state: st, role: 'medarbejder' }); await up.sync(ph);
  assert.equal(ph.visits.find((x) => x.id === v.id)?.status, 'udfoert');
  assert.equal(Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === v.id).data.status, 'udfoert'); void org;
});

for (const [other, order] of [['udsat', 'medarbejder sidst'], ['udsat', 'medarbejder først'], ['aflyst', 'medarbejder sidst'], ['aflyst', 'medarbejder først']]) test(`faktisk udførelse vinder over "${other}" (${order}); registreringen bevares overalt`, async () => {
  const { pc, pcS, ph, phS, server } = await twoDevices();
  const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt');
  complete(ph, v.id);
  if (other === 'udsat') S.registerVisit(pc, adm, v.id, { result: 'udsat', opId: 'a1', note: 'regn' }); else Object.assign(pc.visits.find((x) => x.id === v.id), { status: 'aflyst' });
  if (order === 'medarbejder sidst') { await pcS.sync(pc); await phS.sync(ph); await pcS.sync(pc); } else { await phS.sync(ph); await pcS.sync(pc); await phS.sync(ph); }
  for (const [n, d] of [['admin', pc], ['telefon', ph], ['server', { visits: [Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === v.id).data] }]]) {
    const x = d.visits.find((y) => y.id === v.id); assert.equal(x.status, 'udfoert', n); assert.ok(x.completion?.by, n + ': færdigmeldingen (grundlag for faktura/provision) er bevaret');
    if (other === 'udsat') assert.ok(x.history.some((h) => h.action === 'udsat'), n + ': udsættelsen står i historikken');
  }
});

test('to forskellige registreringer (udført mod delvis) → den første beholdes, den anden gemmes fuldt', async () => {
  const { pc, pcS, ph, phS } = await twoDevices();
  const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt');
  S.registerVisit(pc, adm, v.id, { result: 'delvis', opId: 'a1' }); await pcS.sync(pc);
  complete(ph, v.id); await phS.sync(ph);
  assert.equal(ph.visits.find((x) => x.id === v.id).status, 'delvis');
  const c = phS.s.conflicts.find((x) => x.id === v.id); assert.equal(c.local.status, 'udfoert'); assert.ok(c.local.completion);
});

test('adgangsliste: medarbejder skriver med serverens aktuelle adgang – admins ændring rulles ikke tilbage ved konflikt/genforsøg', async () => {
  const { pc, pcS, ph, phS, server } = await twoDevices();
  const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt');
  // e2 har en fordeling på besøget → beholder adgangen, når admin flytter ruten til e3 (data uændret, adgang ændret)
  pc.visits.find((x) => x.id === v.id).split = [{ employeeId: 'e2', pct: 100 }]; await pcS.sync(pc); await phS.sync(ph);
  pc.routes.find((r) => r.id === 'r1').employeeId = 'e3'; await pcS.sync(pc);
  const row = () => Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === v.id);
  assert.deepEqual(row().emps, ['e2', 'e3'], 'admin har givet e3 adgang');
  complete(ph, v.id); await phS.sync(ph);
  assert.equal(row().data.status, 'udfoert'); assert.ok(row().emps.includes('e3'), 'e3 har stadig adgang efter medarbejderens skrivning');
});

// ---- Ændring på enheden MENS en betinget skrivning venter på svar (review #110: svaret må ikke overskrive den nyere ændring) ----
/** Holder svaret på næste pushCas tilbage, til release() kaldes (serveren har allerede behandlet skrivningen). */
function holdNext(engine) { const real = engine.b.pushCas.bind(engine.b); let release; const gate = new Promise((r) => (release = r)); let armed = true; let started;
  const begun = new Promise((r) => (started = r));
  engine.b.pushCas = async (o, rows) => { const res = await real(o, rows); if (armed) { armed = false; started(); await gate; } return res; };
  return { release: () => release(), begun }; }
async function twoAdmins() {
  const server = new SY.MemoryBackend(); const org = 'o';
  const A = seedDb('2026-11-02'); const AS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await AS.sync(A);
  const B = freshDb(); const BS = new SY.SyncEngine({ backend: server.as('admin'), state: { orgId: org }, role: 'admin' }); await BS.sync(B);
  const row = (id) => Object.values(server.store.rows).find((r) => r.kind === 'visit' && r.id === id);
  return { server, A, AS, B, BS, row };
}
const planned = (db) => db.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt' && !x.manual);
const addDays = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

test('færdigmelding under ventende CAS-konflikt (A flyttede, B flytter og færdigmelder mens svaret venter) → udførelsen bevares overalt', async () => {
  const { A, AS, B, BS, row } = await twoAdmins(); const v = planned(B); const d0 = v.plannedDate;
  A.visits.find((x) => x.id === v.id).plannedDate = addDays(d0, 1); await AS.sync(A);
  B.visits.find((x) => x.id === v.id).plannedDate = addDays(d0, 2);
  const h = holdNext(BS); const p = BS.sync(B); await h.begun;
  S.registerVisit(B, adm, v.id, { result: 'udfoert', opId: 'b1' }); // services erstatter objektet
  h.release(); await p; await BS.sync(B); await AS.sync(A);
  for (const [n, x] of [['B', B.visits.find((y) => y.id === v.id)], ['server', row(v.id).data], ['A', A.visits.find((y) => y.id === v.id)]]) {
    assert.equal(x.status, 'udfoert', n); assert.equal(x.completion?.opId, 'b1', n + ': færdigmeldingen'); assert.ok(x.history.some((hh) => hh.action === 'udfoert'), n + ': historik'); }
});

test('server-vinder under ventende CAS: A færdigmeldte først, B færdigmelder anderledes mens svaret venter → B\'s færdigmelding står fuldt i loggen', async () => {
  const { A, AS, B, BS, row } = await twoAdmins(); const v = planned(B);
  S.registerVisit(A, adm, v.id, { result: 'delvis', opId: 'a1' }); await AS.sync(A);
  B.visits.find((x) => x.id === v.id).plannedDate = addDays(v.plannedDate, 2);
  const h = holdNext(BS); const p = BS.sync(B); await h.begun;
  S.registerVisit(B, adm, v.id, { result: 'udfoert', opId: 'b1' });
  h.release(); await p; await BS.sync(B);
  assert.equal(row(v.id).data.completion.opId, 'a1', 'den første registrering er beholdt');
  const c = BS.s.conflicts.find((x) => x.id === v.id && x.local?.completion); assert.ok(c, 'konflikten er logget med B\'s aktuelle version'); assert.equal(c.local.completion.opId, 'b1');
});

test('kvittering under ventetid: B flytter, synker; færdigmelder mens svaret (OK) venter → færdigmeldingen er stadig usynket og skrives bagefter', async () => {
  const { A, AS, B, BS, row } = await twoAdmins(); const v = planned(B);
  B.visits.find((x) => x.id === v.id).plannedDate = addDays(v.plannedDate, 2);
  const h = holdNext(BS); const p = BS.sync(B); await h.begun;
  S.registerVisit(B, adm, v.id, { result: 'udfoert', opId: 'b1' });
  h.release(); await p;
  assert.ok(BS.pending(B).some((r) => r.id === v.id), 'færdigmeldingen er ikke kvitteret som sendt');
  await BS.sync(B); assert.equal(row(v.id).data.status, 'udfoert'); await AS.sync(A); assert.equal(A.visits.find((x) => x.id === v.id).status, 'udfoert');
});

test('adgangstab + ny lokal handling under ventetid: medarbejderens færdigmelding står fuldt i loggen (ikke den gamle version)', async () => {
  const { pc, pcS, ph, phS } = await twoDevices(); const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt');
  pc.routes.find((r) => r.id === 'r1').employeeId = 'e3'; await pcS.sync(pc);
  ph.visits.find((x) => x.id === v.id).note = 'kode 1234'; // en tidligere usynket ændring
  const h = holdNext(phS); const p = phS.sync(ph).catch(() => {}); await h.begun;
  complete(ph, v.id);
  h.release(); await p; await phS.sync(ph).catch(() => {}); await phS.sync(ph);
  const c = phS.s.conflicts.find((x) => x.id === v.id); assert.ok(c, 'logget'); assert.equal(c.local.status, 'udfoert'); assert.ok(c.local.completion);
  assert.ok(!ph.visits.some((x) => x.id === v.id));
});

test('opgradering (ingen kendte versioner endnu) med usynkede lokale ændringer → hentningen overskriver dem ikke; konflikt flettes', async () => {
  const { pc, pcS, ph, phS, server, org } = await twoDevices();
  const v = ph.visits.find((x) => x.routeId === 'r1' && x.status === 'planlagt');
  complete(ph, v.id); await phS.sync(ph); // på serveren: udført
  const c0 = pc.customers[0]; c0.notes = 'offline-note'; pc.visits.find((x) => x.id === v.id).plannedDate = '2026-12-01'; // admin offline
  const st = JSON.parse(JSON.stringify(pcS.s)); delete st.ver; delete st.conflicts; // som en enhed fra før denne version
  const up = new SY.SyncEngine({ backend: server.as('admin'), state: st, role: 'admin' }); await up.sync(pc);
  assert.equal(pc.customers[0].notes, 'offline-note', 'den lokale note er ikke overskrevet');
  assert.equal(Object.values(server.store.rows).find((r) => r.kind === 'customer' && r.id === c0.id).data.notes, 'offline-note', 'og er skrevet');
  assert.equal(pc.visits.find((x) => x.id === v.id).status, 'udfoert', 'færdigmeldingen vinder over den lokale flytning');
  assert.ok(up.s.conflicts.some((c) => c.id === v.id)); void org;
  assert.ok(!up.s.conflicts.some((c) => c.id === c0.id), 'noten: serveren var uændret siden sidst → ingen falsk konflikt');
});
