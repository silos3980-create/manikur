-- Execute once in a NEW Supabase project, using SQL Editor as postgres.
-- Data is private. Only RPCs below are exposed; no direct table access.
begin;
create schema if not exists studio_private;
revoke all on schema studio_private from public, anon, authenticated;
create table if not exists studio_private.masters (
  user_id uuid primary key references auth.users(id) on delete cascade
);
create table if not exists public.studio_services (
  id text primary key default gen_random_uuid()::text,
  name text not null check (length(btrim(name)) between 1 and 100),
  price integer not null check (price between 0 and 100000),
  duration integer not null check (duration between 15 and 600 and duration % 15 = 0),
  description text not null default '' check (length(description) <= 160),
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);
create table if not exists public.studio_photos (
  id text primary key default gen_random_uuid()::text,
  src text not null check (length(src) <= 600000 and (src ~ '^demo:[0-3]$' or src ~ '^data:image/(jpeg|webp);base64,[A-Za-z0-9+/=]+$')),
  caption text not null default '' check (length(caption) <= 160),
  created_at timestamptz not null default now()
);
create table if not exists public.studio_appointments (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  name text not null check (length(btrim(name)) between 1 and 80),
  contact text not null default '' check (length(contact) <= 100),
  note text not null default '' check (length(note) <= 600),
  service_id text not null references public.studio_services(id),
  service_name text not null,
  price integer not null,
  duration integer not null check (duration between 15 and 600),
  date date not null,
  start integer not null check (start >= 600 and start % 15 = 0),
  status text not null default 'booked' check (status in ('booked','chair','done')),
  actual_start double precision,
  source text not null check (source in ('client','master')),
  created_at timestamptz not null default now(),
  check (start + duration <= 1200),
  -- Exclusion across calendar dates: no btree_gist extension is required.
  exclude using gist (tsrange(date + start * interval '1 minute', date + (start + duration) * interval '1 minute', '[)') with &&)
    where (status <> 'done')
);
create unique index if not exists studio_one_chair on public.studio_appointments(status) where status = 'chair';
create index if not exists studio_appointment_date on public.studio_appointments(date);
create index if not exists studio_appointment_contact on public.studio_appointments(contact, created_at);
alter table studio_private.masters enable row level security;
alter table public.studio_services enable row level security;
alter table public.studio_photos enable row level security;
alter table public.studio_appointments enable row level security;
revoke all on studio_private.masters from public, anon, authenticated;
revoke all on public.studio_services, public.studio_photos, public.studio_appointments from public, anon, authenticated;

create or replace function studio_private.is_master() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from studio_private.masters where user_id = auth.uid());
$$;
revoke all on function studio_private.is_master() from public, anon, authenticated;

create or replace function studio_private.appointment_json(a public.studio_appointments) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object('id',a.id,'name',a.name,'contact',a.contact,'note',a.note,
    'serviceId',a.service_id,'serviceName',a.service_name,'price',a.price,'duration',a.duration,
    'date',a.date,'start',a.start,'status',a.status,'actualStart',a.actual_start,'createdAt',a.created_at);
$$;
revoke all on function studio_private.appointment_json(public.studio_appointments) from public, anon, authenticated;

create or replace function public.studio_snapshot() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  master boolean := studio_private.is_master();
  today date := (now() at time zone 'Asia/Irkutsk')::date;
  appointments jsonb;
begin
  if master then
    select coalesce(jsonb_agg(studio_private.appointment_json(a) order by a.date,a.start),'[]'::jsonb)
      into appointments from public.studio_appointments a;
  else
    -- Explicit allowlist: no IDs, names, notes or contacts for visitors.
    select coalesce(jsonb_agg(jsonb_build_object('date',a.date,'start',a.start,'duration',a.duration,
      'status',a.status,'actualStart',a.actual_start)),'[]'::jsonb)
      into appointments from public.studio_appointments a
      where a.status <> 'done' and a.date between today and today + 13;
  end if;
  return jsonb_build_object('master',master,'appointments',appointments,
    'services',(select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,'price',s.price,
      'duration',s.duration,'description',s.description) order by s.created_at,s.id),'[]'::jsonb)
      from public.studio_services s where s.enabled),
    'photos',(select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'src',p.src,'caption',p.caption)
      order by p.created_at desc,p.id),'[]'::jsonb) from public.studio_photos p));
end;
$$;
revoke all on function public.studio_snapshot() from public, anon, authenticated;
grant execute on function public.studio_snapshot() to anon, authenticated;

-- All booking/status mutations share one transaction lock, including overruns.
create or replace function public.studio_book(p_input jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  master boolean := studio_private.is_master();
  manual boolean := coalesce((p_input->>'manual')::boolean,false);
  local_now timestamp := now() at time zone 'Asia/Irkutsk';
  d date := (p_input->>'date')::date;
  t integer := (p_input->>'start')::integer;
  rid uuid := (p_input->>'requestId')::uuid;
  client_name text := btrim(p_input->>'name');
  client_contact text := btrim(coalesce(p_input->>'contact',''));
  client_note text := btrim(coalesce(p_input->>'note',''));
  service public.studio_services;
  existing public.studio_appointments;
  saved public.studio_appointments;
begin
  if manual and not master then raise exception 'Войдите в кабинет мастера.'; end if;
  if not manual and coalesce(auth.role(),'') <> 'service_role' then
    raise exception 'Используйте форму записи на сайте.';
  end if;
  if client_name is null or length(client_name) not between 1 and 80
    or length(client_contact)>100 or (not manual and length(client_contact)=0)
    or length(client_note)>600 or rid is null or d is null or t is null then
    raise exception 'Проверьте имя, контакт и дату.';
  end if;
  perform pg_advisory_xact_lock(726491203);
  select * into existing from public.studio_appointments a where a.request_id=rid;
  if found then
    if existing.name<>client_name or existing.contact<>client_contact or existing.note<>client_note
      or existing.date<>d or existing.start<>t or existing.service_id<>(p_input->>'serviceId')
      or existing.source<>(case when manual then 'master' else 'client' end) then
      raise exception 'Изменённые данные требуют новой отправки.';
    end if;
    return studio_private.appointment_json(existing);
  end if;
  select * into service from public.studio_services s where s.id=p_input->>'serviceId' and s.enabled;
  if not found then raise exception 'Услуга больше недоступна.'; end if;
  if d<local_now::date or d>local_now::date+(case when manual then 365 else 13 end)
    or t<600 or t%15<>0 or t+service.duration>1200
    or (d=local_now::date and t<extract(epoch from local_now::time)/60) then
    raise exception 'Это время прошло или недоступно. Выберите другое.';
  end if;
  if not manual then
    if (select count(*) from public.studio_appointments a where a.source='client'
      and a.contact=client_contact and a.created_at>now()-interval '24 hours')>=3 then
      raise exception 'Уже создано несколько записей. Для изменений свяжитесь с мастером.';
    end if;
    if (select count(*) from public.studio_appointments a where a.source='client'
      and a.created_at>now()-interval '24 hours')>=60 then
      raise exception 'Онлайн-запись временно ограничена. Позвоните мастеру.';
    end if;
  end if;
  if exists(select 1 from public.studio_appointments a where a.date=d and a.status<>'done'
    and t < greatest(a.start+a.duration,
      case when a.status='chair' then coalesce(a.actual_start,a.start)+a.duration else 0 end,
      case when a.status='chair' and d=local_now::date then extract(epoch from local_now::time)/60+15 else 0 end)
    and t+service.duration > least(a.start,coalesce(a.actual_start,a.start))) then
    raise exception 'Это время уже заняли. Выберите другое окошко.';
  end if;
  insert into public.studio_appointments(request_id,name,contact,note,service_id,service_name,price,duration,date,start,source)
    values(rid,client_name,client_contact,client_note,service.id,service.name,service.price,service.duration,d,t,
      case when manual then 'master' else 'client' end) returning * into saved;
  return studio_private.appointment_json(saved);
end;
$$;
revoke all on function public.studio_book(jsonb) from public, anon, authenticated;
grant execute on function public.studio_book(jsonb) to authenticated, service_role;

create or replace function public.studio_master_action(p_action text,p_id text default null,p_input jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  a public.studio_appointments;
  local_now timestamp := now() at time zone 'Asia/Irkutsk';
  service_id text;
begin
  if not studio_private.is_master() then raise exception 'Нет доступа к кабинету мастера.'; end if;
  perform pg_advisory_xact_lock(726491203);
  case p_action
    when 'deleteAppointment' then
      delete from public.studio_appointments where id=p_id::uuid;
    when 'updateAppointment' then
      select * into a from public.studio_appointments where id=p_id::uuid for update;
      if not found then raise exception 'Запись уже удалена.'; end if;
      if a.status='done' then raise exception 'Визит уже завершён.'; end if;
      if p_input->>'status'='chair' then
        if a.date<>local_now::date then raise exception 'В кресло можно пригласить только клиента на сегодня.'; end if;
        if exists(select 1 from public.studio_appointments x where x.status='chair' and x.id<>a.id) then
          raise exception 'Сначала завершите текущий визит.';
        end if;
        update public.studio_appointments set status='chair',actual_start=coalesce(actual_start,extract(epoch from local_now::time)/60)
          where id=a.id;
      elsif p_input->>'status'='done' then
        update public.studio_appointments set status='done' where id=a.id;
      else raise exception 'Неизвестный статус.';
      end if;
    when 'addService','updateService' then
      service_id:=case when p_action='addService' then gen_random_uuid()::text else p_id end;
      if p_action='updateService' and not exists(select 1 from public.studio_services where id=service_id and enabled) then
        raise exception 'Услуга уже удалена.';
      end if;
      insert into public.studio_services(id,name,price,duration,description)
        values(service_id,btrim(p_input->>'name'),(p_input->>'price')::integer,(p_input->>'duration')::integer,coalesce(p_input->>'description',''))
        on conflict(id) do update set name=excluded.name,price=excluded.price,duration=excluded.duration,description=excluded.description;
    when 'deleteService' then
      update public.studio_services set enabled=false where id=p_id;
    when 'addPhoto' then
      if (select count(*) from public.studio_photos)>=50 then raise exception 'Лимит 50 фото. Удалите старые работы.'; end if;
      insert into public.studio_photos(src,caption) values(p_input->>'src',coalesce(p_input->>'caption',''));
    when 'updatePhoto' then
      update public.studio_photos set caption=coalesce(p_input->>'caption','') where id=p_id;
    when 'deletePhoto' then
      delete from public.studio_photos where id=p_id;
    else raise exception 'Неизвестное действие.';
  end case;
  return jsonb_build_object('ok',true);
end;
$$;
revoke all on function public.studio_master_action(text,text,jsonb) from public, anon, authenticated;
grant execute on function public.studio_master_action(text,text,jsonb) to authenticated;

insert into public.studio_services(id,name,price,duration,description) values
 ('s1','Маникюр без покрытия',1200,60,'Аккуратная форма и бережный уход'),
 ('s2','Маникюр + гель-лак',2200,90,'Любимый цвет и безупречное покрытие'),
 ('s3','Наращивание',3200,150,'Ваша идеальная длина и форма'),
 ('s4','Дизайн',500,30,'Маленький акцент с вашим характером'),
 ('s5','Снятие',400,30,'Деликатное снятие старого покрытия') on conflict(id) do nothing;
insert into public.studio_photos(id,src,caption) values
 ('p0','demo:0','Нежность в каждом оттенке'),('p1','demo:1','Акцент на деталях'),
 ('p2','demo:2','Цвет под настроение'),('p3','demo:3','Ваш особенный маникюр') on conflict(id) do nothing;
-- No fake appointments and no default master password.
commit;

