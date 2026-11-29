create or replace function public.guard_proof_once()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if public.is_trusted() then return new; end if;
  if old.status = 'pending_review' and new.status = 'pending_review' and new.screenshot is distinct from old.screenshot then
    raise exception 'Payment proof already sent';
  end if;
  return new;
end;
$$;

drop trigger if exists a_guard_proof_once on public.orders;
create trigger a_guard_proof_once
before update on public.orders
for each row execute function public.guard_proof_once();
