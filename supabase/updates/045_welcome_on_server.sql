create or replace function public.start_customer_chat()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  now_ms bigint := public.now_ms();
  welcome text := coalesce(nullif(public.store_settings() ->> 'welcome', ''), 'How can we help you today?');
begin
  insert into public.conversations (customer_id, stage, last_message_at)
  values (new.id, 'menu', now_ms)
  on conflict (customer_id) do nothing;

  if not found then return new; end if;

  insert into public.messages (id, customer_id, sender, kind, text, created_at)
  values ('w' || substr(md5(new.id::text), 1, 12), new.id, 'bot', 'text', 'Hi there. ' || welcome, now_ms)
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists start_customer_chat on public.customers;
create trigger start_customer_chat
after insert on public.customers
for each row execute function public.start_customer_chat();

insert into public.conversations (customer_id, stage, last_message_at)
select c.id, 'menu', public.now_ms()
from public.customers c
where not exists (select 1 from public.conversations v where v.customer_id = c.id);
