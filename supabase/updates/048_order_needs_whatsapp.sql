create or replace function public.guard_one_open_order()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_trusted() then return new; end if;
  if exists (select 1 from public.orders where customer_id = new.customer_id and status = 'awaiting_payment') then
    raise exception 'There is already an open order';
  end if;
  if not exists (select 1 from public.customers where id = new.customer_id and whatsapp is not null) then
    raise exception 'WhatsApp number needed';
  end if;
  return new;
end;
$$;
