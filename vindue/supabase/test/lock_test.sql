-- Låsen mod dobbeltfakturering (#118 valg B): rettigheder. Bruger firma og brugere fra rls_test.sql. Kun syntetiske data.
\set ON_ERROR_STOP 1
set client_min_messages = warning;
insert into public.orgs(id, name) values ('22222222-2222-2222-2222-222222222222', 'Andet firma');
insert into auth.users(id, email) values ('b0000000-0000-0000-0000-000000000001', 'andenadmin@test.invalid'), ('b0000000-0000-0000-0000-000000000002', 'mfaadmin@test.invalid');
insert into public.members(org_id, user_id, role, employee_id) values ('22222222-2222-2222-2222-222222222222', 'b0000000-0000-0000-0000-000000000001', 'admin', 'e1'),
  ('11111111-1111-1111-1111-111111111111', 'b0000000-0000-0000-0000-000000000002', 'admin', 'e9');
insert into auth.mfa_factors(user_id, status) values ('b0000000-0000-0000-0000-000000000002', 'verified');
create function pg_temp.denied(sql text, what text) returns void language plpgsql as $$ begin
  begin execute sql; exception when insufficient_privilege then return; end; raise exception 'FEJL L: % er ikke afvist', what; end $$;
grant execute on function pg_temp.denied(text, text) to authenticated, anon;
set role authenticated;
set request.jwt.claims to '{"sub":"a0000000-0000-0000-0000-000000000001","aal":"aal1"}';
do $$ declare r jsonb; l uuid; o uuid := '11111111-1111-1111-1111-111111111111'; begin
  r := public.invoice_reserve(o, '1', 'SV-a', '{v2,v1,v1}'); if r ->> 'state' <> 'ok' then raise exception 'FEJL L1: %', r; end if; l := (r ->> 'lease')::uuid;
  if (select count(*) from public.invoice_visits) <> 2 or (select visit_ids from public.invoice_refs) <> '{v1,v2}' then raise exception 'FEJL L2: admin ser ikke reservationen'; end if;
  if public.invoice_reserve(o, '2', 'SV-b', '{v1}') ->> 'state' <> 'ok' then raise exception 'FEJL L3: et andet regnskab må ikke spærres'; end if;
  perform public.invoice_done(o, '1', 'SV-a', gen_random_uuid());
  if public.invoice_reserve(o, '1', 'SV-a', '{v1,v2}') ->> 'state' <> 'busy' then raise exception 'FEJL L4: låsen blev sluppet med forkert nøgle'; end if;
  perform public.invoice_done(o, '1', 'SV-a', l);
  begin perform public.invoice_reserve(o, '1', 'SV-c', '{}'); raise exception 'FEJL L5: tom reservation'; exception when raise_exception then if sqlerrm like 'FEJL%' then raise; end if; end;
end $$;
select pg_temp.denied($q$insert into public.invoice_visits values ('11111111-1111-1111-1111-111111111111', '1', 'v9', 'SV-a')$q$, 'direkte insert');
select pg_temp.denied($q$update public.invoice_refs set state = 'frigivet'$q$, 'direkte update');
select pg_temp.denied($q$delete from public.invoice_visits$q$, 'direkte delete');
select pg_temp.denied($q$select public.invoice_enter('11111111-1111-1111-1111-111111111111', '1')$q$, 'intern funktion');
-- medarbejder, admin i et andet firma og admin uden indtastet to-trinskode
set request.jwt.claims to '{"sub":"a0000000-0000-0000-0000-000000000002","aal":"aal1"}';
do $$ declare s text; u text; o text := '11111111-1111-1111-1111-111111111111'; begin
  foreach u in array array['a0000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000002'] loop
    perform set_config('request.jwt.claims', json_build_object('sub', u, 'aal', 'aal1')::text, false);
    foreach s in array array['invoice_reserve(%L, ''1'', ''SV-x'', ''{v7}'')', 'invoice_done(%L, ''1'', ''SV-a'', gen_random_uuid())', 'invoice_release_begin(%L, ''1'', ''SV-a'')', 'invoice_release_end(%L, ''1'', ''SV-a'', gen_random_uuid(), ''erstattet'')'] loop
      perform pg_temp.denied('select public.' || format(s, o), u || ' ' || s); end loop;
    if exists (select 1 from public.invoice_refs) or exists (select 1 from public.invoice_visits) then raise exception 'FEJL L6: % ser reservationer', u; end if;
  end loop;
end $$;
reset role; set role anon;
select pg_temp.denied($q$select public.invoice_reserve('11111111-1111-1111-1111-111111111111', '1', 'SV-x', '{v1}')$q$, 'anon funktion');
select pg_temp.denied($q$select 1 from public.invoice_refs$q$, 'anon tabel');
reset role;
truncate public.invoice_refs cascade;
select 'LÅS-TEST OK: rettigheder' as resultat;
