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
  if tg_op = 'INSERT' then
    new.unread_by_admin := least(greatest(new.unread_by_admin, 0), 1);
  else
    new.unread_by_admin := greatest(new.unread_by_admin, old.unread_by_admin);
    new.unread_by_admin := least(new.unread_by_admin, old.unread_by_admin + 5);

    select o.id into open_order
    from public.orders o
    where o.customer_id = new.customer_id and o.status = 'awaiting_payment' and o.expires_at > public.now_ms()
    order by o.created_at desc
    limit 1;
    if open_order is not null then
      new.stage := 'awaiting_payment';
      new.active_order_id := open_order;
    end if;
  end if;
  return new;
end;
$$;
