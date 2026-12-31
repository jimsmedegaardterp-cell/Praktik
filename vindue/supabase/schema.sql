-- Sindal Vinduespolering – databaseskema til Supabase (PostgreSQL).
-- Kør hele filen i Supabase → SQL Editor. Kan køres igen uden at slette data.
--
-- Model: appen arbejder lokalt og synkroniserer "records" (én række pr. kunde, adresse, aftale, rute, besøg …).
-- Adgang styres med Row Level Security:
--   * kun medlemmer af et firma (org) kan læse dets data; medarbejdere kun poster med deres id i emps
--     (kunder/besøg på egne ruter – emps beregnes af appen, se scoper() i js/sync.js)
--   * admin kan ændre alt; medarbejder kan kun ændre besøg, kladder, SMS-log og auditlog
--   * nye brugere kommer ind med en invitationskode, som admin laver i appen

create extension if not exists pgcrypto;

create table if not exists public.orgs (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.members (
  org_id uuid not null references public.orgs(id) on delete cascade,
  user_id uuid not null,
  role text not null check (role in ('admin', 'medarbejder')),
  employee_id text,
  email text,
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index if not exists members_user_idx on public.members(user_id);

create table if not exists public.invites (
  code text primary key,
  org_id uuid not null references public.orgs(id) on delete cascade,
  role text not null default 'medarbejder' check (role in ('admin', 'medarbejder')),
  employee_id text,
  note text,
  created_by uuid,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '14 days',
  used_by uuid,
  used_at timestamptz
);

create table if not exists public.records (
  org_id uuid not null references public.orgs(id) on delete cascade,
  kind text not null,
  id text not null,
  data jsonb,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  updated_by uuid,
  primary key (org_id, kind, id)
);
create index if not exists records_org_updated_idx on public.records(org_id, updated_at);
-- Hvilke medarbejdere (ud over admin) må se posten: null = alle i firmaet, {} = kun admin
alter table public.records add column if not exists emps text[];

-- Tidsstempel og bruger sættes altid af databasen (kan ikke forfalskes af klienten)
create or replace function public.records_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := clock_timestamp();
  new.updated_by := auth.uid();
  return new;
end $$;
drop trigger if exists records_touch on public.records;
create trigger records_touch before insert or update on public.records for each row execute function public.records_touch();

-- Medarbejderes skrivninger begrænses i databasen (en medarbejder registrerer besøg; kun admin planlægger og styrer adgang):
--  * adgangslisten (emps) og nøglen ændres kun af admin – en medarbejders ændring af emps ignoreres, nøgleændring afvises;
--  * besøg: planlægning/identitet (rute, kunde, adresse, aftale, dato, rytme, manuel, varighed) beholdes fra serveren, så en medarbejder
--    ikke indirekte kan ændre det, admins enhed beregner adgang ud fra; registrering (status, færdigmelding, fordeling, pris, ydelse,
--    tillæg) kun til en højere rang (udført > forgæves > aflyst > udsat > planlagt – samme regel som appens fletning) og kun i eget
--    navn – ellers beholdes serverens; medarbejderen sletter ikke besøg;
--  * nyt eller genskabt besøg fra en medarbejder: kun registreret (ikke planlagt), på egen rute, for en kunde medarbejderen allerede
--    ser, med aftale og adresse, der hører til kunden, og ikke i en andens navn – ellers afvist (42501, appen journaliserer);
--  * identitet: postens id i data skal være rækkens id (krævet for besøg).
-- Fordeling til en kollega (split) ved registrering er tilladt delegation; admins enhed giver kollegaen adgang ved næste synk.
-- RÆKKEFØLGE: app-version #122 eller nyere skal køre på ALLE enheder, før denne del køres. Den nye app virker også uden den;
-- en ældre medarbejder-app sender planlagte besøg fra planAhead, som her afvises (42501) og får dens synk til at fejle.
create or replace function public.visit_rank(d jsonb) returns int language sql immutable as $$
  select case d ->> 'status' when 'udfoert' then 4 when 'delvis' then 4 when 'forgaeves' then 3 when 'aflyst' then 2 when 'udsat' then 1 else 0 end $$;
create or replace function public.records_guard() returns trigger language plpgsql security definer set search_path = public as $$
declare
  me text; k text; ok_new boolean;
  locked text[] := array['routeId', 'customerId', 'addressId', 'agreementId', 'plannedDate', 'rhythmDate', 'manual', 'durationMin'];
  reg text[] := array['status', 'completion', 'split', 'price', 'service', 'extras'];
begin
  -- admin, og databasens egen kontekst uden login (SQL Editor/vedligehold; anon har ingen adgang til tabellen), begrænses ikke
  if auth.uid() is null or public.is_admin(new.org_id) then return new; end if;
  me := public.my_employee(new.org_id);
  if tg_op = 'UPDATE' then
    if new.org_id is distinct from old.org_id or new.kind is distinct from old.kind or new.id is distinct from old.id then
      raise exception 'Kun admin kan flytte en post' using errcode = '42501';
    end if;
    new.emps := old.emps;
  elsif exists (select 1 from public.records x where x.org_id = new.org_id and x.kind = new.kind and x.id = new.id) then
    return new; -- findes allerede: databasen svarer 23505 (appen henter rækken og fletter)
  end if;
  -- identitet: postens id i data er altid rækkens id (ellers forveksles/dubleres poster hos admin); for besøg skal det være der
  if new.data is not null and (new.data ? 'id' or new.kind = 'visit') and (new.data ->> 'id') is distinct from new.id then
    raise exception 'Postens id stemmer ikke med rækken' using errcode = '42501';
  end if;
  if new.kind <> 'visit' then return new; end if;
  -- nyt/genskabt besøg: kun på egen rute, for en kunde medarbejderen ser, og ikke i en andens navn
  ok_new := exists (select 1 from public.records r where r.org_id = new.org_id and r.kind = 'route' and r.id = new.data ->> 'routeId'
                    and not r.deleted and r.data ->> 'employeeId' = me)
        and exists (select 1 from public.records c where c.org_id = new.org_id and c.kind = 'customer' and c.id = new.data ->> 'customerId'
                    and not c.deleted and (c.emps is null or me = any(c.emps)))
        and coalesce(new.data -> 'completion' ->> 'by', me) = me
        -- sammenhæng: aftale og adresse hører til besøgets kunde
        and (new.data ->> 'agreementId' is null or exists (select 1 from public.records a where a.org_id = new.org_id and a.kind = 'agreement'
                    and a.id = new.data ->> 'agreementId' and not a.deleted and a.data ->> 'customerId' = new.data ->> 'customerId'))
        and (new.data ->> 'addressId' is null or exists (select 1 from public.records d where d.org_id = new.org_id and d.kind = 'address'
                    and d.id = new.data ->> 'addressId' and not d.deleted and d.data ->> 'customerId' = new.data ->> 'customerId'));
  if tg_op = 'INSERT' then
    if not (ok_new and public.visit_rank(new.data) > 0) then -- medarbejder planlægger ikke: kun registrerede besøg kan oprettes
      raise exception 'Medarbejder kan kun oprette registrerede besøg på egen rute for egne kunder' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.deleted then new.deleted := old.deleted; new.data := old.data; return new; end if; -- medarbejder sletter ikke besøg
  if old.deleted or old.data is null then -- genskabt (registrering slår sletning)
    if not (ok_new and public.visit_rank(new.data) > 0) then -- afvis synligt (appen journaliserer den lokale version), ikke stille
      raise exception 'Besøget kan ikke genskabes af medarbejder (rute/kunde/aftale)' using errcode = '42501';
    end if;
    return new;
  end if;
  foreach k in array locked loop -- planlægning/identitet: kun admin
    new.data := case when old.data ? k then jsonb_set(new.data, array[k], old.data -> k) else new.data - k end;
  end loop;
  -- registrering: kun til en højere rang (udført > forgæves > aflyst > udsat > planlagt) og kun i eget navn
  if not (public.visit_rank(new.data) > public.visit_rank(old.data)
          and ((new.data -> 'completion') is not distinct from (old.data -> 'completion') or new.data -> 'completion' ->> 'by' = me)) then
    foreach k in array reg loop
      new.data := case when old.data ? k then jsonb_set(new.data, array[k], old.data -> k) else new.data - k end;
    end loop;
  end if;
  return new;
end $$;
drop trigger if exists records_guard on public.records;
create trigger records_guard before insert or update on public.records for each row execute function public.records_guard();

-- To-trinslogin: har brugeren en godkendt enhed (TOTP), kræves at koden er indtastet i denne session (aal2)
create or replace function public.mfa_ok() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
      or not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified')
$$;

-- Hjælpefunktioner til adgangsregler (security definer, så de kan læse members uden rekursion)
create or replace function public.is_member(o uuid) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.members where org_id = o and user_id = auth.uid())
$$;
create or replace function public.is_admin(o uuid) returns boolean language sql stable security definer set search_path = public as $$
  select public.mfa_ok() and exists (select 1 from public.members where org_id = o and user_id = auth.uid() and role = 'admin')
$$;
-- Den indloggede brugers medarbejder-id i firmaet
create or replace function public.my_employee(o uuid) returns text language sql stable security definer set search_path = public as $$
  select employee_id from public.members where org_id = o and user_id = auth.uid()
$$;
-- Hvilke typer data en medarbejder må skrive (note = medarbejderens noter til en kunde)
create or replace function public.employee_may_write(k text) returns boolean language sql immutable as $$
  select k in ('visit', 'vdraft', 'sms', 'audit', 'note')
$$;

alter table public.orgs enable row level security;
alter table public.members enable row level security;
alter table public.invites enable row level security;
alter table public.records enable row level security;

drop policy if exists orgs_select on public.orgs;
create policy orgs_select on public.orgs for select to authenticated using (public.is_member(id));
drop policy if exists orgs_update on public.orgs;
create policy orgs_update on public.orgs for update to authenticated using (public.is_admin(id)) with check (public.is_admin(id));

drop policy if exists members_select on public.members;
create policy members_select on public.members for select to authenticated using (public.is_member(org_id));
drop policy if exists members_admin_update on public.members;
create policy members_admin_update on public.members for update to authenticated using (public.is_admin(org_id)) with check (public.is_admin(org_id));
drop policy if exists members_admin_delete on public.members;
create policy members_admin_delete on public.members for delete to authenticated using (public.is_admin(org_id) and user_id <> auth.uid());

drop policy if exists invites_admin_all on public.invites;
create policy invites_admin_all on public.invites for all to authenticated using (public.is_admin(org_id)) with check (public.is_admin(org_id));

drop policy if exists records_select on public.records;
create policy records_select on public.records for select to authenticated
  using (public.is_admin(org_id) or (public.is_member(org_id) and (emps is null or public.my_employee(org_id) = any(emps))));
drop policy if exists records_insert on public.records;
create policy records_insert on public.records for insert to authenticated
  with check (public.is_admin(org_id) or (public.is_member(org_id) and public.employee_may_write(kind)
    and public.my_employee(org_id) = any(emps)));
drop policy if exists records_update on public.records;
create policy records_update on public.records for update to authenticated
  using (public.is_admin(org_id) or (public.is_member(org_id) and public.employee_may_write(kind) and (emps is null or public.my_employee(org_id) = any(emps))))
  with check (public.is_admin(org_id) or (public.is_member(org_id) and public.employee_may_write(kind)
    and public.my_employee(org_id) = any(emps)));
-- Begrænsende regel på alle tabeller: uden indtastet to-trinskode (når den er slået til) ses og ændres intet
do $$ declare t text; begin
  foreach t in array array['orgs', 'members', 'invites', 'records'] loop
    execute format('drop policy if exists %I on public.%I', t || '_mfa', t);
    execute format('create policy %I on public.%I as restrictive for all to authenticated using (public.mfa_ok()) with check (public.mfa_ok())', t || '_mfa', t);
  end loop;
end $$;
-- Ingen DELETE-politik: sletning sker som "deleted = true", så historikken kan genskabes.

grant usage on schema public to authenticated;
grant select, update on public.orgs to authenticated;
grant select, update, delete on public.members to authenticated;
grant select, insert, update, delete on public.invites to authenticated;
grant select, insert, update on public.records to authenticated;

-- Opret firma: den første bruger bliver admin. En bruger kan kun være med i ét firma.
create or replace function public.create_org(org_name text) returns uuid language plpgsql security definer set search_path = public as $$
declare o uuid; e text;
begin
  if auth.uid() is null then raise exception 'Ikke logget ind'; end if;
  if not public.mfa_ok() then raise exception 'Kræver to-trinslogin'; end if;
  if exists (select 1 from public.members where user_id = auth.uid()) then raise exception 'Du er allerede med i et firma'; end if;
  insert into public.orgs(name) values (coalesce(nullif(trim(org_name), ''), 'Mit firma')) returning id into o;
  select email into e from auth.users where id = auth.uid();
  insert into public.members(org_id, user_id, role, employee_id, email) values (o, auth.uid(), 'admin', 'e1', e);
  return o;
end $$;

-- Admin laver en invitationskode (8 tegn, uden forvekslelige tegn)
create or replace function public.create_invite(o uuid, r text, emp text, n text default null) returns text language plpgsql security definer set search_path = public as $$
declare c text; alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; i int;
begin
  if not public.is_admin(o) then raise exception 'Kun admin kan invitere'; end if;
  if r not in ('admin', 'medarbejder') then raise exception 'Ugyldig rolle'; end if;
  loop
    c := '';
    for i in 1..8 loop c := c || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1); end loop;
    exit when not exists (select 1 from public.invites where code = c);
  end loop;
  insert into public.invites(code, org_id, role, employee_id, note, created_by) values (c, o, r, emp, n, auth.uid());
  return c;
end $$;

-- Ny bruger indløser kode → bliver medlem med den rolle/medarbejder, admin valgte
create or replace function public.accept_invite(invite_code text) returns uuid language plpgsql security definer set search_path = public as $$
declare inv public.invites; e text;
begin
  if auth.uid() is null then raise exception 'Ikke logget ind'; end if;
  select * into inv from public.invites where code = upper(trim(invite_code)) for update;
  if not found then raise exception 'Ukendt kode'; end if;
  if inv.used_at is not null then raise exception 'Koden er allerede brugt'; end if;
  if inv.expires_at < now() then raise exception 'Koden er udløbet'; end if;
  if exists (select 1 from public.members where user_id = auth.uid()) then raise exception 'Du er allerede med i et firma'; end if;
  select email into e from auth.users where id = auth.uid();
  insert into public.members(org_id, user_id, role, employee_id, email) values (inv.org_id, auth.uid(), inv.role, inv.employee_id, e);
  update public.invites set used_by = auth.uid(), used_at = now() where code = inv.code;
  return inv.org_id;
end $$;

revoke all on function public.create_org(text) from public;
revoke all on function public.create_invite(uuid, text, text, text) from public;
revoke all on function public.accept_invite(text) from public;
grant execute on function public.create_org(text) to authenticated;
grant execute on function public.create_invite(uuid, text, text, text) to authenticated;
grant execute on function public.accept_invite(text) to authenticated;
grant execute on function public.is_member(uuid) to authenticated;
grant execute on function public.is_admin(uuid) to authenticated;
grant execute on function public.my_employee(uuid) to authenticated;
grant execute on function public.mfa_ok() to authenticated;

-- ===== Lås mod dobbeltfakturering (#118 valg B) =====
-- Før en kladde oprettes i e-conomic, reserveres ALLE gruppens besøg i én transaktion: ét besøg kan kun høre til én reference (SV-<link-id>).
-- Referencen har også en tidsbegrænset lås (lease), så kun ét kald ad gangen kan oprette eller frigive den. En frigivet reference kan aldrig
-- bruges igen. Tabellerne skrives kun gennem funktionerne herunder (kaldes af serverfunktionen "economic" med brugerens egen session).
-- agreement = e-conomics aftalenummer, så prøveregnskab og rigtigt regnskab ikke blandes. Kun id'er – ingen kundeoplysninger.
create table if not exists public.invoice_refs (
  org_id uuid not null references public.orgs(id) on delete cascade,
  agreement text not null,
  ref text not null,
  visit_ids text[] not null default '{}',
  state text not null default 'aktiv' check (state in ('aktiv', 'frigives', 'frigivet')),
  reason text check (reason in ('erstattet', 'annulleret', 'krediteret')),
  lease uuid,
  lease_until timestamptz,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (org_id, agreement, ref)
);
create table if not exists public.invoice_visits (
  org_id uuid not null,
  agreement text not null,
  visit_id text not null,
  ref text not null,
  primary key (org_id, agreement, visit_id),
  foreign key (org_id, agreement, ref) references public.invoice_refs(org_id, agreement, ref) on delete cascade
);
alter table public.invoice_refs enable row level security;
alter table public.invoice_visits enable row level security;
revoke all on public.invoice_refs, public.invoice_visits from public, anon, authenticated;
grant select on public.invoice_refs, public.invoice_visits to authenticated;
drop policy if exists invoice_refs_select on public.invoice_refs;
create policy invoice_refs_select on public.invoice_refs for select to authenticated using (public.is_admin(org_id));
drop policy if exists invoice_visits_select on public.invoice_visits;
create policy invoice_visits_select on public.invoice_visits for select to authenticated using (public.is_admin(org_id));

-- Fælles indgang: kun admin (med to-trinslogin), og ét kald ad gangen pr. firma og regnskab
create or replace function public.invoice_enter(o uuid, a text) returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin(o) then raise exception 'Kun admin kan fakturere' using errcode = '42501'; end if;
  if coalesce(a, '') = '' then raise exception 'Aftalenummer mangler'; end if;
  perform pg_advisory_xact_lock(hashtextextended('invoice:' || o::text || ':' || a, 0));
end $$;

-- Reservér: { state: ok, lease } | { state: busy, until } | { state: released, reason } | { state: conflict, refs } | { state: mismatch }
create or replace function public.invoice_reserve(o uuid, a text, r text, visits text[]) returns jsonb language plpgsql security definer set search_path = public as $$
declare x public.invoice_refs; v text[]; c text[]; l uuid := gen_random_uuid(); t timestamptz;
begin
  perform public.invoice_enter(o, a); t := clock_timestamp();
  select array_agg(distinct i order by i) into v from unnest(visits) i where i <> '';
  if v is null or cardinality(v) > 500 or coalesce(r, '') = '' then raise exception 'Ugyldig reservation'; end if;
  select * into x from public.invoice_refs where org_id = o and agreement = a and ref = r;
  if found then
    if x.state = 'frigivet' then return jsonb_build_object('state', 'released', 'reason', x.reason); end if;
    if x.lease_until > t then return jsonb_build_object('state', 'busy', 'until', x.lease_until); end if;
    if x.visit_ids <> '{}' and x.visit_ids <> v then return jsonb_build_object('state', 'mismatch'); end if;
  end if;
  select array_agg(distinct i.ref order by i.ref) into c from public.invoice_visits i where i.org_id = o and i.agreement = a and i.visit_id = any(v) and i.ref <> r;
  if c is not null then return jsonb_build_object('state', 'conflict', 'refs', to_jsonb(c)); end if; -- alt eller intet
  insert into public.invoice_refs(org_id, agreement, ref, visit_ids, lease, lease_until, updated_by) values (o, a, r, v, l, t + interval '10 minutes', auth.uid())
    on conflict (org_id, agreement, ref) do update set state = 'aktiv', visit_ids = excluded.visit_ids, lease = excluded.lease, lease_until = excluded.lease_until, updated_by = excluded.updated_by, updated_at = t;
  insert into public.invoice_visits(org_id, agreement, visit_id, ref) select o, a, i, r from unnest(v) i on conflict do nothing;
  return jsonb_build_object('state', 'ok', 'lease', l);
end $$;

-- Udfaldet er kendt (oprettet, eller afvist af e-conomic): låsen slippes, reservationen består. Ved timeout kaldes den IKKE – så udløber låsen selv.
create or replace function public.invoice_done(o uuid, a text, r text, l uuid) returns void language plpgsql security definer set search_path = public as $$
begin
  perform public.invoice_enter(o, a);
  update public.invoice_refs set lease = null, lease_until = null, updated_at = clock_timestamp() where org_id = o and agreement = a and ref = r and lease = l;
end $$;

-- Frigivelse i to trin: begin spærrer referencen, serverfunktionen kontrollerer i e-conomic, og end afgør det.
create or replace function public.invoice_release_begin(o uuid, a text, r text) returns jsonb language plpgsql security definer set search_path = public as $$
declare x public.invoice_refs; l uuid := gen_random_uuid(); t timestamptz;
begin
  perform public.invoice_enter(o, a); t := clock_timestamp();
  if coalesce(r, '') = '' then raise exception 'Ugyldig reference'; end if;
  select * into x from public.invoice_refs where org_id = o and agreement = a and ref = r;
  if found and x.state = 'frigivet' then return jsonb_build_object('state', 'released', 'reason', x.reason); end if;
  if found and x.lease_until > t then return jsonb_build_object('state', 'busy', 'until', x.lease_until); end if;
  insert into public.invoice_refs(org_id, agreement, ref, state, lease, lease_until, updated_by) values (o, a, r, 'frigives', l, t + interval '10 minutes', auth.uid())
    on conflict (org_id, agreement, ref) do update set state = 'frigives', lease = excluded.lease, lease_until = excluded.lease_until, updated_by = excluded.updated_by, updated_at = t;
  return jsonb_build_object('state', 'ok', 'lease', l);
end $$;
-- why = null: ikke frigivet (findes stadig i e-conomic). Returnerer false, hvis låsen er udløbet og overtaget af et andet kald.
create or replace function public.invoice_release_end(o uuid, a text, r text, l uuid, why text) returns boolean language plpgsql security definer set search_path = public as $$
begin
  perform public.invoice_enter(o, a);
  if why is null then
    update public.invoice_refs set state = 'aktiv', lease = null, lease_until = null, updated_at = clock_timestamp() where org_id = o and agreement = a and ref = r and lease = l and state = 'frigives';
    return found;
  end if;
  update public.invoice_refs set state = 'frigivet', reason = why, lease = null, lease_until = null, updated_at = clock_timestamp() where org_id = o and agreement = a and ref = r and lease = l and state = 'frigives' and lease_until > clock_timestamp();
  if not found then return false; end if;
  delete from public.invoice_visits where org_id = o and agreement = a and ref = r;
  return true;
end $$;
revoke all on function public.invoice_enter(uuid, text) from public, anon, authenticated;
revoke all on function public.invoice_reserve(uuid, text, text, text[]) from public, anon;
revoke all on function public.invoice_done(uuid, text, text, uuid) from public, anon;
revoke all on function public.invoice_release_begin(uuid, text, text) from public, anon;
revoke all on function public.invoice_release_end(uuid, text, text, uuid, text) from public, anon;
grant execute on function public.invoice_reserve(uuid, text, text, text[]) to authenticated;
grant execute on function public.invoice_done(uuid, text, text, uuid) to authenticated;
grant execute on function public.invoice_release_begin(uuid, text, text) to authenticated;
grant execute on function public.invoice_release_end(uuid, text, text, uuid, text) to authenticated;
