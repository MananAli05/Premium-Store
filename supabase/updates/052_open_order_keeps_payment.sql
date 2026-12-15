create or replace function public.guard_conversation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  open_order text;
begin
  if public.is_trusted() then return new; end if;
  if new.stage not in ('menu', 'choose_plan', 'choose_method', 'terms', 'awaiting_payment', 'support', 'support_other', 'rejected', 'waiting_agent', 'agent_replied', 'code_delivered', 'live') then
    raise exception 'Invalid stage';
  end if;
  new.last_message_at := least(new.last_message_at, public.now_ms());

  if tg_op = 'INSERT' then
    new.unread_by_admin := least(greatest(new.unread_by_admin, 0), 1);
    return new;
  end if;

  new.unread_by_admin := greatest(new.unread_by_admin, old.unread_by_admin);
  new.unread_by_admin := least(new.unread_by_admin, old.unread_by_admin + 5);

  select o.id into open_order
  from public.orders o
  where o.customer_id = new.customer_id and o.status = 'awaiting_payment' and o.expires_at > public.now_ms()
  order by o.created_at desc
  limit 1;

  if open_order is not null then
    if new.stage <> 'awaiting_payment' and new.stage is distinct from old.stage then
      raise exception 'Finish or cancel the open order first';
    end if;
    new.stage := 'awaiting_payment';
    new.active_order_id := open_order;
  end if;
  return new;
end;
$$;

alter table public.customer_devices add column if not exists app_version text not null default '';

drop function if exists public.record_device(text);

create or replace function public.record_device(device text, version text default '')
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

  insert into public.customer_devices (customer_id, device_id, ip, browser, app_version)
  values (me, device_key, ip_now, browser_now, left(coalesce(version, ''), 40))
  on conflict (customer_id, device_id, ip) do update
  set last_seen = now(), browser = excluded.browser, app_version = excluded.app_version;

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

revoke all on function public.record_device(text, text) from public, anon;
grant execute on function public.record_device(text, text) to authenticated;
