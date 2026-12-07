create or replace function public.skip_message_without_order()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_trusted() or public.is_admin() or new.order_id is null then return new; end if;
  if not exists (select 1 from public.orders where id = new.order_id and customer_id = new.customer_id) then
    return null;
  end if;
  return new;
end;
$$;

drop trigger if exists skip_message_without_order on public.messages;
create trigger skip_message_without_order
before insert on public.messages
for each row execute function public.skip_message_without_order();
