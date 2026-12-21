-- Chimaera's new-format messages (sender_device set) and group membership lines
-- (system set) are placeholders Messapp cannot read, so they no longer push to
-- Messapp phones, and dm_activity marks them so Messapp desktop stays quiet too.

drop trigger if exists messages_push_webhook on public.messages;
create trigger messages_push_webhook
after insert on public.messages
for each row
when (new.sender_device is null and new.system is null)
execute function public.notify_message_push();

-- Same as 20261103155000, plus `chimaera_only` in the payload.
create or replace function public.broadcast_message_change()
returns trigger
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  r public.messages := case when tg_op = 'DELETE' then old else new end;
  payload jsonb := jsonb_build_object(
    'type', tg_op,
    'id', r.id,
    'profile_id', r.profile_id,
    'created_at', r.created_at,
    'dm_room_id', r.dm_room_id,
    'channel_id', r.channel_id,
    'thread_root_id', r.thread_root_id,
    'chimaera_only', (r.sender_device is not null or r.system is not null)
  );
  target_server_id uuid;
begin
  if coalesce(r.dm_room_id, r.channel_id) is null then
    return null;
  end if;

  perform public.realtime_notify('room:' || coalesce(r.dm_room_id, r.channel_id), 'messages', payload);

  if tg_op = 'INSERT' and r.dm_room_id is not null then
    -- Sidebar order and unread dots; the sender's own list reorders too.
    perform public.notify_dm_members(r.dm_room_id, 'dm_activity', payload);
  elsif tg_op = 'INSERT' and r.channel_id is not null then
    select cat.server_id into target_server_id
    from public.channels ch join public.categories cat on cat.id = ch.category_id
    where ch.id = r.channel_id;

    -- Unread dots: only members who can see the channel, never the sender.
    perform public.realtime_notify('user:' || sm.profile_id, 'channel_activity', payload)
    from public.server_members sm
    where sm.server_id = target_server_id
      and sm.profile_id <> r.profile_id
      and public.can_view_channel(r.channel_id, sm.profile_id);
  end if;

  return null;
end
$$;

revoke all on function public.broadcast_message_change() from public, anon, authenticated;
