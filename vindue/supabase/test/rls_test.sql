-- RLS- og CAS-test af schema.sql med syntetiske data (ingen rigtige brugere, ingen nøgler).
-- Sætningerne er dem, supabase-js/PostgREST laver for CloudBackend.pushCas (js/cloud.js):
--   betinget skrivning: UPDATE records SET data, deleted, emps WHERE org_id AND kind AND id AND updated_at = <ver> RETURNING updated_at
--   ny post: INSERT … RETURNING updated_at (23505 = findes allerede) · ellers: SELECT rækken (ingen række = ses ikke)
-- En fejlet kontrol stopper scriptet med "FEJL …" (ON_ERROR_STOP).
\set ON_ERROR_STOP 1
set client_min_messages = warning;
-- Firma, brugere (admin e1, medarbejdere e2/e3) og poster – som ejer, uden RLS
insert into public.orgs(id, name) values ('11111111-1111-1111-1111-111111111111', 'Testfirma');
insert into auth.users(id, email) values ('a0000000-0000-0000-0000-000000000001', 'admin@test.invalid'),
  ('a0000000-0000-0000-0000-000000000002', 'e2@test.invalid'), ('a0000000-0000-0000-0000-000000000003', 'e3@test.invalid'),
  ('a0000000-0000-0000-0000-000000000004', 'mfa@test.invalid');
insert into public.members(org_id, user_id, role, employee_id) values
  ('11111111-1111-1111-1111-111111111111', 'a0000000-0000-0000-0000-000000000001', 'admin', 'e1'),
  ('11111111-1111-1111-1111-111111111111', 'a0000000-0000-0000-0000-000000000002', 'medarbejder', 'e2'),
  ('11111111-1111-1111-1111-111111111111', 'a0000000-0000-0000-0000-000000000003', 'medarbejder', 'e3'),
  ('11111111-1111-1111-1111-111111111111', 'a0000000-0000-0000-0000-000000000004', 'medarbejder', 'e2');
insert into auth.mfa_factors(user_id, status) values ('a0000000-0000-0000-0000-000000000004', 'verified');
insert into public.records(org_id, kind, id, data, emps) values
  ('11111111-1111-1111-1111-111111111111', 'route', 'r2', '{"employeeId":"e2"}', null),
  ('11111111-1111-1111-1111-111111111111', 'route', 'r3', '{"employeeId":"e3"}', null),
  ('11111111-1111-1111-1111-111111111111', 'customer', 'k2', '{"name":"K2"}', '{e2}'),
  ('11111111-1111-1111-1111-111111111111', 'customer', 'k3', '{"name":"K3"}', '{e3}'),
  ('11111111-1111-1111-1111-111111111111', 'agreement', 'g2', '{"id":"g2","customerId":"k2"}', '{e2}'),
  ('11111111-1111-1111-1111-111111111111', 'agreement', 'g3', '{"id":"g3","customerId":"k3"}', '{e3}'),
  ('11111111-1111-1111-1111-111111111111', 'address', 'a2', '{"id":"a2","customerId":"k2"}', '{e2}'),
  ('11111111-1111-1111-1111-111111111111', 'address', 'a3', '{"id":"a3","customerId":"k3"}', '{e3}'),
  ('11111111-1111-1111-1111-111111111111', 'visit', 'w1', '{"id":"w1","status":"planlagt","routeId":"r2","customerId":"k2","plannedDate":"2027-01-05"}', '{e2}'),
  ('11111111-1111-1111-1111-111111111111', 'visit', 'w2', '{"id":"w2","status":"aflyst","routeId":"r2","customerId":"k2","plannedDate":"2027-01-06"}', '{e2}'),
  ('11111111-1111-1111-1111-111111111111', 'visit', 'w3', null, '{e2}'),
  ('11111111-1111-1111-1111-111111111111', 'vdraft', 'd1', '{"x":1}', '{e2}'),
  ('11111111-1111-1111-1111-111111111111', 'visit', 'v1', '{"id":"v1","status":"planlagt"}', '{e2}'),
  ('11111111-1111-1111-1111-111111111111', 'visit', 'v2', '{"id":"v2","status":"planlagt"}', '{e3}'),
  ('11111111-1111-1111-1111-111111111111', 'visit', 'v3', '{"id":"v3","status":"planlagt"}', '{e2}'),
  ('11111111-1111-1111-1111-111111111111', 'customer', 'c1', '{"name":"Kunde"}', '{e2}');
update public.records set deleted = true where kind = 'visit' and id = 'w3'; -- et slettet besøg (fx optimeret væk)

-- ===== Medarbejder e2 =====
set role authenticated;
set request.jwt.claims to '{"sub":"a0000000-0000-0000-0000-000000000002","aal":"aal1"}';
do $$ declare v timestamptz; v2 timestamptz; v3 timestamptz; n int; begin
  select updated_at into v from public.records where kind = 'visit' and id = 'v1';
  if v is null then raise exception 'FEJL 1: e2 kan ikke se sit eget besøg'; end if;
  -- 0. versionen tåler rundturen gennem JSON (PostgREST svar → klientens .eq('updated_at', ver)) uden tab af mikrosekunder
  if (to_json(v) #>> '{}')::timestamptz <> v then raise exception 'FEJL 21: updated_at mister præcision i JSON'; end if;
  -- 1. betinget skrivning med den kendte version lykkes og får ny version (sat af databasen)
  update public.records set data = '{"id":"v1","status":"udfoert"}', deleted = false, emps = '{e2}' where org_id = '11111111-1111-1111-1111-111111111111' and kind = 'visit' and id = 'v1' and updated_at = v returning updated_at into v2;
  if v2 is null or v2 <= v then raise exception 'FEJL 2: betinget skrivning med kendt version fejlede (%/%)', v, v2; end if;
  -- 2. samme skrivning med den gamle version rammer 0 rækker (konflikt), og rækken kan læses (→ fletning i appen)
  update public.records set data = '{"id":"v1","status":"planlagt"}' where org_id = '11111111-1111-1111-1111-111111111111' and kind = 'visit' and id = 'v1' and updated_at = v returning updated_at into v3;
  get diagnostics n = row_count; if n <> 0 then raise exception 'FEJL 3: forældet version blev skrevet'; end if;
  if (select data ->> 'status' from public.records where kind = 'visit' and id = 'v1') <> 'udfoert' then raise exception 'FEJL 4: serverens version ikke læsbar efter konflikt'; end if;
  -- 3. klienten kan ikke selv sætte versionen
  update public.records set data = '{"id":"v1","status":"udfoert","n":1}', updated_at = '2000-01-01' where kind = 'visit' and id = 'v1' and updated_at = v2 returning updated_at into v3;
  if v3 is null or v3 <= v2 then raise exception 'FEJL 5: updated_at kunne forfalskes (%)', v3; end if;
  -- 4. besøg på en andens rute: 0 rækker, og rækken ses ikke (→ "adgang ændret" i appen)
  select updated_at into v from public.records where kind = 'visit' and id = 'v2';
  if v is not null then raise exception 'FEJL 6: e2 kan se e3''s besøg'; end if;
  update public.records set data = '{"id":"v2","status":"udfoert"}' where kind = 'visit' and id = 'v2';
  get diagnostics n = row_count; if n <> 0 then raise exception 'FEJL 7: e2 skrev på e3''s besøg'; end if;
  -- 5. ny post med et id, der findes (usynligt) → 23505 (appen henter derefter: ingen række → adgang ændret)
  begin insert into public.records(org_id, kind, id, data, emps) values ('11111111-1111-1111-1111-111111111111', 'visit', 'v2', '{"id":"v2"}', '{e2}');
    raise exception 'FEJL 8: dublet indsat';
  exception when unique_violation then null; end;
  -- 6. kun admin ændrer adgangslisten: medarbejderens emps ignoreres – hverken at give andre adgang, fjerne sig selv eller andre
  select updated_at into v from public.records where kind = 'visit' and id = 'v3';
  update public.records set data = '{"id":"v3","status":"planlagt","x":1}', emps = '{e2,e3}' where kind = 'visit' and id = 'v3' and updated_at = v returning updated_at into v;
  if v is null then raise exception 'FEJL 9a: dataændring med emps afvist'; end if;
  if (select emps from public.records where kind = 'visit' and id = 'v3') <> '{e2}' then raise exception 'FEJL 9: e2 gav e3 adgang'; end if;
  update public.records set emps = '{e3}' where kind = 'visit' and id = 'v3' returning updated_at into v;
  if (select emps from public.records where kind = 'visit' and id = 'v3') <> '{e2}' then raise exception 'FEJL 22: e2 ændrede adgangen til kun e3'; end if;
  update public.records set emps = null where kind = 'visit' and id = 'v3';
  if (select emps from public.records where kind = 'visit' and id = 'v3') is null then raise exception 'FEJL 23: e2 gjorde besøget synligt for alle'; end if;
  begin update public.records set kind = 'audit' where kind = 'visit' and id = 'v3'; raise exception 'FEJL 24: e2 ændrede postens type';
  exception when insufficient_privilege then null; end;
  begin update public.records set id = 'v9' where kind = 'visit' and id = 'v3'; raise exception 'FEJL 25: e2 ændrede postens id';
  exception when insufficient_privilege then null; end;
  -- 7. typer, en medarbejder ikke må skrive (kunde): 0 rækker, men læsbar
  update public.records set data = '{"name":"X"}' where kind = 'customer' and id = 'c1';
  get diagnostics n = row_count; if n <> 0 then raise exception 'FEJL 10: e2 ændrede en kunde'; end if;
  -- 8. sletning af eget besøg markeres (deleted = true) og er tilladt
  update public.records set deleted = true where kind = 'visit' and id = 'v3' returning updated_at into v2;
  if v2 is null then raise exception 'FEJL 11: e2 kunne ikke markere eget besøg slettet'; end if;
  -- 9. besøgsdata, som admins enhed beregner adgang ud fra, ændres ikke af en medarbejder (ingen indirekte adgangsændring)
  update public.records set data = data || '{"routeId":"r3","customerId":"k3","plannedDate":"2027-02-01","note":"n"}' where kind = 'visit' and id = 'w1';
  if (select concat(data ->> 'routeId', data ->> 'customerId', data ->> 'plannedDate') from public.records where kind = 'visit' and id = 'w1') <> 'r2k22027-01-05' then raise exception 'FEJL 30: e2 ændrede rute/kunde/dato'; end if;
  if (select data ->> 'note' from public.records where kind = 'visit' and id = 'w1') <> 'n' then raise exception 'FEJL 31: e2 kunne ikke skrive note'; end if;
  -- 10. registrering i en kollegas navn ignoreres; i eget navn med fordeling skrives; fordeling bagefter ignoreres; samme rang ignoreres
  update public.records set data = data || '{"status":"udfoert","completion":{"by":"e3","opId":"a"}}' where kind = 'visit' and id = 'w1';
  if (select data ->> 'status' from public.records where kind = 'visit' and id = 'w1') <> 'planlagt' then raise exception 'FEJL 32: registrering i en kollegas navn'; end if;
  update public.records set data = data || '{"status":"udfoert","completion":{"by":"e2","opId":"b"},"split":[{"employeeId":"e2","pct":50},{"employeeId":"e3","pct":50}]}' where kind = 'visit' and id = 'w1';
  if (select data -> 'completion' ->> 'opId' from public.records where kind = 'visit' and id = 'w1') is distinct from 'b' then raise exception 'FEJL 33: egen registrering med fordeling afvist'; end if;
  update public.records set data = data || '{"split":[{"employeeId":"e3","pct":100}]}' where kind = 'visit' and id = 'w1';
  if jsonb_array_length((select data -> 'split' from public.records where kind = 'visit' and id = 'w1')) <> 2 then raise exception 'FEJL 34: fordeling ændret bagefter'; end if;
  update public.records set data = data || '{"status":"delvis","completion":{"by":"e2","opId":"c"}}' where kind = 'visit' and id = 'w1';
  if (select data -> 'completion' ->> 'opId' from public.records where kind = 'visit' and id = 'w1') <> 'b' then raise exception 'FEJL 35: samme rang overskrev den første registrering'; end if;
  -- 11. udført over aflyst (højere rang) skrives
  update public.records set data = data || '{"status":"udfoert","completion":{"by":"e2","opId":"d"}}' where kind = 'visit' and id = 'w2';
  if (select data ->> 'status' from public.records where kind = 'visit' and id = 'w2') <> 'udfoert' then raise exception 'FEJL 36: udført over aflyst afvist'; end if;
  -- 12. medarbejder sletter ikke besøg, men gerne egne kladder
  update public.records set deleted = true, data = null where kind = 'visit' and id = 'w2';
  if (select deleted or data is null from public.records where kind = 'visit' and id = 'w2') then raise exception 'FEJL 37: e2 slettede et besøg'; end if;
  update public.records set deleted = true where kind = 'vdraft' and id = 'd1';
  if not (select deleted from public.records where kind = 'vdraft' and id = 'd1') then raise exception 'FEJL 38: e2 kunne ikke slette egen kladde'; end if;
  -- 13. genskabelse af et slettet besøg: kun med registrering og kun på egen rute/kunde
  -- (afvises synligt med 42501 – appen journaliserer den lokale version – og rækken er uændret)
  begin update public.records set deleted = false, data = '{"id":"w3","status":"planlagt","routeId":"r2","customerId":"k2"}' where kind = 'visit' and id = 'w3';
    raise exception 'FEJL 39: planlagt besøg genskabt af medarbejder'; exception when insufficient_privilege then null; end;
  begin update public.records set deleted = false, data = '{"id":"w3","status":"udfoert","routeId":"r3","customerId":"k2","completion":{"by":"e2"}}' where kind = 'visit' and id = 'w3';
    raise exception 'FEJL 40: genskabt på en kollegas rute'; exception when insufficient_privilege then null; end;
  begin update public.records set deleted = false, data = '{"id":"w3","status":"udfoert","routeId":"r2","customerId":"k2","agreementId":"g3","completion":{"by":"e2"}}' where kind = 'visit' and id = 'w3';
    raise exception 'FEJL 50: genskabt med en anden kundes aftale'; exception when insufficient_privilege then null; end;
  if not (select deleted from public.records where kind = 'visit' and id = 'w3') then raise exception 'FEJL 51: afvist genskabelse ændrede rækken'; end if;
  update public.records set deleted = false, data = '{"id":"w3","status":"udfoert","routeId":"r2","customerId":"k2","completion":{"by":"e2"}}' where kind = 'visit' and id = 'w3';
  if (select deleted from public.records where kind = 'visit' and id = 'w3') then raise exception 'FEJL 41: registreret besøg kunne ikke genskabes'; end if;
  -- 14. nyt besøg: kun egen rute, egen kunde, eget navn
  begin insert into public.records(org_id, kind, id, data, emps) values ('11111111-1111-1111-1111-111111111111', 'visit', 'n1', '{"id":"n1","status":"udfoert","routeId":"r3","customerId":"k2"}', '{e2}');
    raise exception 'FEJL 42: besøg oprettet på en kollegas rute'; exception when insufficient_privilege then null; end;
  begin insert into public.records(org_id, kind, id, data, emps) values ('11111111-1111-1111-1111-111111111111', 'visit', 'n2', '{"id":"n2","status":"udfoert","routeId":"r2","customerId":"k3"}', '{e2}');
    raise exception 'FEJL 43: besøg oprettet for en kunde, e2 ikke ser'; exception when insufficient_privilege then null; end;
  begin insert into public.records(org_id, kind, id, data, emps) values ('11111111-1111-1111-1111-111111111111', 'visit', 'n3', '{"id":"n3","status":"udfoert","routeId":"r2","customerId":"k2","completion":{"by":"e3"}}', '{e2}');
    raise exception 'FEJL 44: besøg oprettet i en kollegas navn'; exception when insufficient_privilege then null; end;
  -- 15. identitet: data-id skal være rækkens id (ingen dublet/forveksling hos admin); nyt planlagt besøg fra medarbejder afvises
  begin update public.records set data = data || '{"id":"w2"}' where kind = 'visit' and id = 'w1'; raise exception 'FEJL 45: data-id ændret til et andet besøg';
  exception when insufficient_privilege then null; end;
  begin update public.records set data = data - 'id' where kind = 'visit' and id = 'w1'; raise exception 'FEJL 46: data-id fjernet';
  exception when insufficient_privilege then null; end;
  begin insert into public.records(org_id, kind, id, data, emps) values ('11111111-1111-1111-1111-111111111111', 'visit', 'n5', '{"id":"w1","status":"udfoert","routeId":"r2","customerId":"k2","completion":{"by":"e2"}}', '{e2}');
    raise exception 'FEJL 47: besøg oprettet med andet data-id'; exception when insufficient_privilege then null; end;
  begin insert into public.records(org_id, kind, id, data, emps) values ('11111111-1111-1111-1111-111111111111', 'visit', 'n6', '{"id":"n6","status":"planlagt","routeId":"r2","customerId":"k2"}', '{e2}');
    raise exception 'FEJL 48: planlagt besøg oprettet af medarbejder'; exception when insufficient_privilege then null; end;
  begin update public.records set data = data || '{"id":"zz"}' where kind = 'vdraft' and id = 'd1'; raise exception 'FEJL 49: kladde med andet data-id';
  exception when insufficient_privilege then null; end;
  -- 16. sammenhæng: aftale og adresse skal høre til besøgets kunde
  begin insert into public.records(org_id, kind, id, data, emps) values ('11111111-1111-1111-1111-111111111111', 'visit', 'n10', '{"id":"n10","status":"udfoert","routeId":"r2","customerId":"k2","agreementId":"g3","completion":{"by":"e2"}}', '{e2}');
    raise exception 'FEJL 52: besøg oprettet med en anden kundes aftale'; exception when insufficient_privilege then null; end;
  begin insert into public.records(org_id, kind, id, data, emps) values ('11111111-1111-1111-1111-111111111111', 'visit', 'n11', '{"id":"n11","status":"udfoert","routeId":"r2","customerId":"k2","addressId":"a3","completion":{"by":"e2"}}', '{e2}');
    raise exception 'FEJL 53: besøg oprettet med en anden kundes adresse'; exception when insufficient_privilege then null; end;
  insert into public.records(org_id, kind, id, data, emps) values ('11111111-1111-1111-1111-111111111111', 'visit', 'n12', '{"id":"n12","status":"udfoert","routeId":"r2","customerId":"k2","agreementId":"g2","addressId":"a2","completion":{"by":"e2"}}', '{e2}');
  insert into public.records(org_id, kind, id, data, emps) values ('11111111-1111-1111-1111-111111111111', 'visit', 'n4', '{"id":"n4","status":"udfoert","routeId":"r2","customerId":"k2","completion":{"by":"e2"}}', '{e2}');
end $$;
reset role;

-- ===== Admin flytter v1 til e3 (adgangsændring); e2 mister adgangen =====
set role authenticated;
set request.jwt.claims to '{"sub":"a0000000-0000-0000-0000-000000000001","aal":"aal1"}';
do $$ declare v timestamptz; v2 timestamptz; n int; begin
  select updated_at into v from public.records where kind = 'visit' and id = 'v2';
  if v is null then raise exception 'FEJL 12: admin kan ikke se alt'; end if;
  update public.records set emps = '{e3}' where kind = 'visit' and id = 'v1' returning updated_at into v2;
  if v2 is null then raise exception 'FEJL 13: admin kunne ikke ændre adgang'; end if;
  insert into public.records(org_id, kind, id, data, emps) values ('11111111-1111-1111-1111-111111111111', 'visit', 'v4', '{"id":"v4","status":"planlagt"}', '{e2,e3}');
  update public.records set data = '{"name":"Ny"}' where kind = 'customer' and id = 'c1' returning updated_at into v2;
  if v2 is null then raise exception 'FEJL 14: admin kunne ikke ændre kunde'; end if;
  -- ny post (admin) og dublet
  insert into public.records(org_id, kind, id, data, emps) values ('11111111-1111-1111-1111-111111111111', 'route', 'r9', '{}', '{}') returning updated_at into v2;
  begin insert into public.records(org_id, kind, id, data) values ('11111111-1111-1111-1111-111111111111', 'route', 'r9', '{}'); raise exception 'FEJL 15: dublet';
  exception when unique_violation then null; end;
end $$;
reset role;
set role authenticated;
set request.jwt.claims to '{"sub":"a0000000-0000-0000-0000-000000000002","aal":"aal1"}';
do $$ declare n int; begin
  if exists (select 1 from public.records where kind = 'visit' and id = 'v1') then raise exception 'FEJL 16: e2 ser stadig v1 efter adgangsændring'; end if;
  update public.records set data = '{"id":"v1","status":"udfoert"}' where kind = 'visit' and id = 'v1';
  get diagnostics n = row_count; if n <> 0 then raise exception 'FEJL 17: e2 skrev på v1 efter adgangsændring'; end if;
  update public.records set emps = '{e2}' where kind = 'visit' and id = 'v4';
  if (select emps from public.records where kind = 'visit' and id = 'v4') <> '{e2,e3}' then raise exception 'FEJL 26: e2 fjernede e3''s adgang'; end if;
end $$;
reset role;
set role authenticated;
set request.jwt.claims to '{"sub":"a0000000-0000-0000-0000-000000000003","aal":"aal1"}';
do $$ begin
  if not exists (select 1 from public.records where kind = 'visit' and id = 'v4') then raise exception 'FEJL 27: e3 ser ikke besøg, admin har delt'; end if;
  if exists (select 1 from public.records where kind = 'visit' and id = 'v3') then raise exception 'FEJL 28: e3 ser e2''s besøg'; end if;
end $$;
reset role;

-- ===== To-trinskode: bruger med aktiv kode, men uden at have indtastet den (aal1), ser og ændrer intet =====
set role authenticated;
set request.jwt.claims to '{"sub":"a0000000-0000-0000-0000-000000000004","aal":"aal1"}';
do $$ begin if exists (select 1 from public.records) then raise exception 'FEJL 18: aal1 med aktiv to-trinskode ser data'; end if; end $$;
set request.jwt.claims to '{"sub":"a0000000-0000-0000-0000-000000000004","aal":"aal2"}';
do $$ begin if not exists (select 1 from public.records where kind = 'visit' and id = 'v3') then raise exception 'FEJL 19: aal2 ser ikke egne data'; end if; end $$;
reset role;
-- ===== Uden login (anon) ses intet =====
set role anon;
do $$ begin perform 1 from public.records; raise exception 'FEJL 20: anon kan læse records';
exception when insufficient_privilege then null; end $$;
reset role;
select 'RLS-TEST OK: 53 kontroller bestået' as resultat;
