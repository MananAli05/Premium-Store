create or replace function public.customer_server_times()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  now_ms bigint := public.now_ms();
begin
  if tg_op = 'INSERT' then
    new.created_at := now_ms;
  end if;
  new.last_seen_at := least(new.last_seen_at, now_ms);
  return new;
end;
$$;

drop trigger if exists customer_server_times on public.customers;
create trigger customer_server_times
before insert or update on public.customers
for each row execute function public.customer_server_times();

select public.set_trusted(true);
update public.customers
set last_seen_at = least(last_seen_at, public.now_ms()),
    created_at = least(created_at, public.now_ms())
where last_seen_at > public.now_ms() or created_at > public.now_ms();
select public.set_trusted(false);
