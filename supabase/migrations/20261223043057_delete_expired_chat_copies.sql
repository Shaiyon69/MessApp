-- Disappearing messages in the encrypted format also leave rows in the mailbox, the
-- backup and the group log. Row level security already hides them once they expire;
-- this makes the existing cleanup job delete them too.
create or replace function public.delete_expired_messages()
returns integer
language sql
security definer
set search_path = public
as $$
  with envelopes as (
    delete from public.chat_envelopes
    where expires_at is not null and expires_at <= now()
  ), backups as (
    delete from public.message_backup
    where expires_at is not null and expires_at <= now()
  ), group_messages as (
    delete from public.chat_group_messages
    where expires_at is not null and expires_at <= now()
  ), removed as (
    delete from public.messages
    where expires_at is not null and expires_at <= now()
    returning 1
  )
  select count(*)::int from removed;
$$;

revoke all on function public.delete_expired_messages() from public;
revoke all on function public.delete_expired_messages() from anon;
revoke all on function public.delete_expired_messages() from authenticated;
grant execute on function public.delete_expired_messages() to service_role;
