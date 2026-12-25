-- Tells a member, on their own topic, that they joined or left a server or that
-- their rank changed. Until now nothing did, so someone removed from a server, or
-- whose server was deleted, kept seeing it until the app loaded its list again.
--
-- Deleting a server deletes its members by cascade, so this covers that too.
-- Same event and payload as broadcast_server_layout_change(); clients that know
-- server_layout need no update.

create or replace function public.broadcast_membership_change()
returns trigger
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  r public.server_members := case when tg_op = 'DELETE' then old else new end;
begin
  if tg_op = 'UPDATE' and new.role is not distinct from old.role then
    return null;
  end if;
  perform public.realtime_notify('user:' || r.profile_id, 'server_layout',
    jsonb_build_object('server_id', r.server_id));
  return null;
end
$$;

drop trigger if exists broadcast_membership_change on public.server_members;
create trigger broadcast_membership_change
  after insert or update or delete on public.server_members
  for each row execute function public.broadcast_membership_change();

revoke all on function public.broadcast_membership_change() from public, anon, authenticated;
