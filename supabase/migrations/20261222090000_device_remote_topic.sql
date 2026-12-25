-- Private Realtime topic for Chimaera's remote control (phone to PC):
--   device:<profile id>  only its owner reads and writes it.
-- Messages are broadcasts between the owner's own devices; nothing is stored in a table.
-- Unlike user:<profile id>, clients may send here, so the PC must still validate
-- every command it receives.
--
-- The rest of the function is unchanged from 20261103155000_broadcast_realtime.sql.
-- Deploy this before the client that joins the topic.

create or replace function public.can_use_realtime_topic(topic text, for_write boolean)
returns boolean
language sql stable security definer
set search_path to 'public', 'pg_temp'
as $$
  select auth.uid() is not null and case
    when topic ~ '^voice-(media|presence|roster):channel:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then public.is_channel_member(split_part(topic, ':', 3)::uuid)
    when topic ~ '^voice-presence:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then public.is_server_member(split_part(topic, ':', 2)::uuid)
    when topic ~ '^room:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then public.is_dm_member(split_part(topic, ':', 2)::uuid)
        or public.is_channel_member(split_part(topic, ':', 2)::uuid)
    when topic ~ '^call:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then case
        when not for_write then split_part(topic, ':', 2)::uuid = auth.uid()
        else split_part(topic, ':', 2)::uuid <> auth.uid()
          and not public.users_blocked(auth.uid(), split_part(topic, ':', 2)::uuid)
          and exists (
            select 1
            from public.dm_members mine
            join public.dm_members theirs on theirs.dm_room_id = mine.dm_room_id
            where mine.profile_id = auth.uid()
              and theirs.profile_id = split_part(topic, ':', 2)::uuid
          )
      end
    when topic ~ '^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then not for_write and split_part(topic, ':', 2)::uuid = auth.uid()
    when topic ~ '^device:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then split_part(topic, ':', 2)::uuid = auth.uid()
    else false
  end
$$;

revoke all on function public.can_use_realtime_topic(text, boolean) from public, anon;
grant execute on function public.can_use_realtime_topic(text, boolean) to authenticated;
