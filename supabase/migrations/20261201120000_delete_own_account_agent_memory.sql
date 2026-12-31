-- Ask Mai memory lives in LangGraph's own tables (created by agent/src/scripts/langgraph-setup.ts, not
-- by migrations), so nothing cascades from auth.users. Erase them here; to_regclass skips tables that
-- don't exist (e.g. a fresh local reset). store_vectors rows go with their store row (ON DELETE CASCADE).

create or replace function public.delete_own_account()
returns void
language plpgsql
security definer set search_path = public
as $$
declare
  uid uuid := auth.uid();
begin
  if to_regclass('public.store') is not null then
    delete from public.store where namespace_path = 'memories:' || uid::text;
  end if;

  if to_regclass('public.checkpoint_writes') is not null then
    delete from public.checkpoint_writes where thread_id = uid::text;
  end if;
  if to_regclass('public.checkpoint_blobs') is not null then
    delete from public.checkpoint_blobs where thread_id = uid::text;
  end if;
  if to_regclass('public.checkpoints') is not null then
    delete from public.checkpoints where thread_id = uid::text;
  end if;

  delete from auth.users where id = uid;
end;
$$;
