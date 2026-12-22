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
    new.last_seen_at := now_ms;
  elsif new.last_seen_at is distinct from old.last_seen_at then
    new.last_seen_at := now_ms;
  end if;
  return new;
end;
$$;
