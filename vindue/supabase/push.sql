-- Push-påmindelse: "X kunder mangler SMS til i morgen" på telefonen kl. 16 (dansk tid).
-- Køres ÉN gang i Supabase → SQL Editor (kan køres igen uden skade). Se OPSÆTNING.md → "Push-påmindelse".
-- Kræver serverfunktionen "push" (supabase/functions/push/index.ts) med "Verify JWT" slået FRA.
-- Ingen hemmeligheder her: databasen kalder funktionen med et engangs-id, og funktionen henter beskeden med det.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Telefoner, der vil have påmindelser (kun admin). hour = klokkeslæt (dansk tid).
create table if not exists public.push_subs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.orgs(id) on delete cascade,
  user_id uuid not null default auth.uid(),
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  hour int not null default 16 check (hour between 0 and 23),
  last_sent date,
  created_at timestamptz not null default now()
);
-- Appen lægger planen op: hvilke besøg skal have SMS, og hvilken dag skal der mindes om dem.
create table if not exists public.push_plan (
  org_id uuid not null references public.orgs(id) on delete cascade,
  send_date date not null,
  for_date date not null,
  visit_ids text[] not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (org_id, send_date)
);
-- Kø til serverfunktionen (ingen adgang udefra – kun gennem funktionerne herunder).
create table if not exists public.push_outbox (
  id uuid primary key default gen_random_uuid(),
  payload jsonb not null,
  taken_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists records_sms_ref_idx on public.records ((data ->> 'clientRef')) where kind = 'sms';

alter table public.push_subs enable row level security;
alter table public.push_plan enable row level security;
alter table public.push_outbox enable row level security;
drop policy if exists push_subs_own on public.push_subs;
create policy push_subs_own on public.push_subs for all to authenticated
  using (user_id = auth.uid() and public.is_admin(org_id)) with check (user_id = auth.uid() and public.is_admin(org_id));
drop policy if exists push_plan_admin on public.push_plan;
create policy push_plan_admin on public.push_plan for all to authenticated using (public.is_admin(org_id)) with check (public.is_admin(org_id));
grant select, insert, update, delete on public.push_subs, public.push_plan to authenticated;

-- Hvor mange af planens besøg ligger stadig på dagen og mangler SMS?
create or replace function public.push_missing(o uuid, ids text[], d date) returns int language sql stable security definer set search_path = public as $$
  select count(*)::int from unnest(ids) vid
  where exists (select 1 from public.records r where r.org_id = o and r.kind = 'visit' and r.id = vid and not r.deleted
                and r.data ->> 'plannedDate' = d::text and r.data ->> 'status' = 'planlagt')
    and not exists (select 1 from public.records s where s.org_id = o and s.kind = 'sms' and not s.deleted and s.data ->> 'clientRef' = 'varsel:' || vid)
$$;

-- Læg en besked i køen og bed serverfunktionen sende den.
create or replace function public.push_enqueue(s public.push_subs, msg jsonb) returns uuid language plpgsql security definer set search_path = public as $$
declare ob uuid;
begin
  insert into public.push_outbox(payload) values (jsonb_build_object('sub', jsonb_build_object('endpoint', s.endpoint, 'keys', jsonb_build_object('p256dh', s.p256dh, 'auth', s.auth)), 'msg', msg))
    returning id into ob;
  perform net.http_post(url := 'https://tdhvgcuzfcdaneyjxsoh.supabase.co/functions/v1/push', body := jsonb_build_object('id', ob),
                        headers := '{"Content-Type": "application/json"}'::jsonb);
  return ob;
end $$;

-- Køres hver time: send påmindelse til telefoner, hvis klokkeslæt er nu, og der mangler SMS.
create or replace function public.push_tick() returns int language plpgsql security definer set search_path = public as $$
declare s record; n int; sent int := 0;
  today date := (now() at time zone 'Europe/Copenhagen')::date;
  h int := extract(hour from now() at time zone 'Europe/Copenhagen')::int;
begin
  for s in select ps.*, pp.for_date, pp.visit_ids from public.push_subs ps
           join public.push_plan pp on pp.org_id = ps.org_id and pp.send_date = today
           where ps.hour = h and (ps.last_sent is null or ps.last_sent < today) loop
    update public.push_subs set last_sent = today where id = s.id;
    n := public.push_missing(s.org_id, s.visit_ids, s.for_date);
    if n > 0 then
      perform public.push_enqueue((select x from public.push_subs x where x.id = s.id), jsonb_build_object(
        'title', '📱 SMS før besøg',
        'body', n || ' kunde' || case when n > 1 then 'r' else '' end || ' mangler SMS til ' || case when s.for_date = today + 1 then 'i morgen' else to_char(s.for_date, 'FMDD/FMMM') end || ' – tryk for at sende',
        'url', './?do=smsTomorrow', 'tag', 'sms-' || s.for_date));
      sent := sent + 1;
    end if;
  end loop;
  delete from public.push_outbox where created_at < now() - interval '1 day';
  delete from public.push_plan where send_date < today - 7;
  return sent;
end $$;

-- Testbesked til den indloggede brugers egne telefoner (knappen "Send test" i appen).
create or replace function public.push_test() returns int language plpgsql security definer set search_path = public as $$
declare s public.push_subs; n int := 0;
begin
  if auth.uid() is null or not public.mfa_ok() then raise exception 'Ikke logget ind'; end if;
  for s in select * from public.push_subs where user_id = auth.uid() loop
    perform public.push_enqueue(s, jsonb_build_object('title', 'Sindal Vinduespolering', 'body', '✓ Push virker – du får besked kl. ' || s.hour || ', når der mangler SMS til næste arbejdsdag', 'url', './', 'tag', 'test'));
    n := n + 1;
  end loop;
  return n;
end $$;

-- Serverfunktionen henter beskeden (én gang, inden for 10 min) og melder tilbage. Kaldes med den offentlige nøgle.
create or replace function public.push_take(ob uuid) returns jsonb language sql volatile security definer set search_path = public as $$
  update public.push_outbox set taken_at = now() where id = ob and taken_at is null and created_at > now() - interval '10 minutes' returning payload
$$;
create or replace function public.push_done(ob uuid, gone boolean) returns void language plpgsql security definer set search_path = public as $$
begin
  if gone then delete from public.push_subs where endpoint = (select payload -> 'sub' ->> 'endpoint' from public.push_outbox where id = ob and taken_at is not null); end if;
  delete from public.push_outbox where id = ob and taken_at is not null;
end $$;

revoke all on function public.push_missing(uuid, text[], date), public.push_enqueue(public.push_subs, jsonb), public.push_tick() from public, anon, authenticated;
revoke all on function public.push_test(), public.push_take(uuid), public.push_done(uuid, boolean) from public;
grant execute on function public.push_test() to authenticated;
grant execute on function public.push_take(uuid), public.push_done(uuid, boolean) to anon, authenticated;

-- Hver hele time (funktionen tjekker selv dansk klokkeslæt, så sommer-/vintertid passer).
select cron.schedule('sindal-push', '0 * * * *', $$select public.push_tick()$$);
