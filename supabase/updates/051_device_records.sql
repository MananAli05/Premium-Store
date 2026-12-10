create table if not exists public.customer_devices (
  customer_id uuid not null,
  device_id text not null,
  ip text not null default '',
  browser text not null default '',
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  primary key (customer_id, device_id, ip)
);

create index if not exists customer_devices_device on public.customer_devices (device_id);
create index if not exists customer_devices_ip on public.customer_devices (ip);

alter table public.customer_devices enable row level security;

drop policy if exists "admin reads customer devices" on public.customer_devices;
create policy "admin reads customer devices" on public.customer_devices
for select to authenticated using (public.is_admin());

create table if not exists public.blocked_devices (
  device_id text primary key,
  customer_id uuid not null,
  blocked_at timestamptz not null default now()
);

alter table public.blocked_devices enable row level security;

create or replace function public.request_ip()
returns text
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.headers', true)::json ->> 'x-client-ip', ''),
    nullif(current_setting('request.headers', true)::json ->> 'cf-connecting-ip', ''),
    nullif(trim(split_part(current_setting('request.headers', true)::json ->> 'x-forwarded-for', ',', 1)), ''),
    ''
  );
$$;

create or replace function public.device_blocked(device text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.blocked_devices where device_id = left(trim(device), 64));
$$;

revoke all on function public.device_blocked(text) from public;
grant execute on function public.device_blocked(text) to anon, authenticated;

create or replace function public.record_device(device text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  device_key text := left(trim(device), 64);
  ip_now text := left(public.request_ip(), 64);
  browser_now text := left(coalesce(current_setting('request.headers', true)::json ->> 'user-agent', ''), 300);
  is_new boolean;
  match record;
begin
  if me is null or device_key = '' then return false; end if;
  if not exists (select 1 from public.customers where id = me) then return false; end if;

  is_new := not exists (select 1 from public.customer_devices where customer_id = me);

  insert into public.customer_devices (customer_id, device_id, ip, browser)
  values (me, device_key, ip_now, browser_now)
  on conflict (customer_id, device_id, ip) do update set last_seen = now(), browser = excluded.browser;

  if exists (select 1 from public.blocked_devices where device_id = device_key) then
    perform public.set_trusted(true);
    update public.customers
    set blocked = true, block_device = true, block_reason = coalesce(block_reason, 'Blocked device')
    where id = me and not blocked;
    perform public.set_trusted(false);
    return true;
  end if;

  if is_new and ip_now <> '' then
    select c.customer_number into match
    from public.customer_devices d
    join public.customers c on c.id = d.customer_id
    where c.blocked and c.id <> me and d.ip = ip_now and d.browser = browser_now
    order by d.last_seen desc
    limit 1;

    if found then
      perform public.set_trusted(true);
      insert into public.notifications (id, kind, title, body, customer_id, created_at)
      select replace(gen_random_uuid()::text, '-', ''), 'blocked', 'Possible repeat customer',
             coalesce(c.whatsapp, u.email) || ' · same IP and phone as blocked #' || match.customer_number,
             me, public.now_ms()
      from public.customers c join auth.users u on u.id = c.id
      where c.id = me;
      perform public.set_trusted(false);
    end if;
  end if;

  return false;
end;
$$;

revoke all on function public.record_device(text) from public, anon;
grant execute on function public.record_device(text) to authenticated;

create or replace function public.apply_customer_block()
returns trigger
language plpgsql
security definer
set search_path = public, auth
as $$
begin
  if new.blocked and not old.blocked then
    begin
      delete from auth.sessions where user_id = new.id;
    exception when insufficient_privilege then
      null;
    end;
  end if;

  if new.blocked and new.block_device then
    insert into public.blocked_devices (device_id, customer_id)
    select distinct device_id, new.id from public.customer_devices where customer_id = new.id
    on conflict (device_id) do nothing;
  elsif old.blocked and not new.blocked then
    delete from public.blocked_devices where customer_id = new.id;
  end if;
  return null;
end;
$$;

drop trigger if exists apply_customer_block on public.customers;
create trigger apply_customer_block
after update of blocked, block_device on public.customers
for each row execute function public.apply_customer_block();
