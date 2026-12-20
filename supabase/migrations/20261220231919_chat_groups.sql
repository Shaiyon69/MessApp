-- Encrypted group chats for Chimaera (Megolm), in the existing dm_rooms / dm_members.
-- DM paths tell rooms apart by member count, so a group of two (or one) would pass for a
-- DM: create_or_get_dm skips groups below, and Chimaera leaves them out of its DM rooms.
--
-- Group membership changes only through the functions below. Leaving is still a plain
-- delete of one's own dm_members row; a trigger writes the system line and keeps an admin.
-- This also closes an older hole: any signed-in user could insert themselves into any
-- room whose id they knew. Only create_or_get_dm and these functions add members now.

-- Schema ------------------------------------------------------------------------

alter table public.dm_rooms add column if not exists is_group boolean not null default false;
alter table public.dm_rooms add column if not exists name text check (name is null or char_length(name) between 1 and 100);
alter table public.dm_rooms add column if not exists photo_url text check (photo_url is null or char_length(photo_url) <= 2000);

alter table public.dm_members add column if not exists role text not null default 'member' check (role in ('admin', 'member'));
-- No added_by: a second foreign key to profiles would make the apps' dm_members -> profiles embed
-- ambiguous to PostgREST. The membership lines below say who added whom.
alter table public.dm_members add column if not exists added_at timestamptz not null default now();

-- Membership lines ({kind: created|added|removed|left, target}). Plain on purpose: the
-- server knows who is in a group anyway.
alter table public.messages add column if not exists system jsonb;

-- Megolm ciphertext: visible messages, edits, reactions. A visible message also gets a
-- placeholder row in messages with the same id (push, unread, delete for everyone).
create table if not exists public.chat_group_messages (
  id uuid primary key,
  dm_room_id uuid not null references public.dm_rooms (id) on delete cascade,
  profile_id uuid not null references public.profiles (id) on delete cascade,
  sender_device uuid not null,
  session text not null check (char_length(session) between 1 and 100),
  body text not null check (char_length(body) between 1 and 200000),
  expires_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists chat_group_messages_room_idx on public.chat_group_messages (dm_room_id, created_at, id);
create index if not exists chat_group_messages_profile_idx on public.chat_group_messages (profile_id);

-- One InboundGroup per row, sealed with BackupKey::seal_session.
create table if not exists public.chat_group_session_backup (
  profile_id uuid not null references public.profiles (id) on delete cascade,
  dm_room_id uuid not null references public.dm_rooms (id) on delete cascade,
  session_id text not null check (char_length(session_id) between 1 and 100),
  owner_device uuid not null,
  body text not null check (char_length(body) between 1 and 20000),
  created_at timestamptz not null default now(),
  primary key (profile_id, session_id, owner_device)
);
create index if not exists chat_group_session_backup_room_idx on public.chat_group_session_backup (profile_id, dm_room_id);
create index if not exists chat_group_session_backup_dm_room_idx on public.chat_group_session_backup (dm_room_id);

-- Access ------------------------------------------------------------------------

drop policy if exists "dm_members_add_self_or_peer" on public.dm_members;

alter table public.chat_group_messages enable row level security;
alter table public.chat_group_session_backup enable row level security;

drop policy if exists "chat_group_messages_read_member" on public.chat_group_messages;
create policy "chat_group_messages_read_member" on public.chat_group_messages
for select to authenticated
-- Only rows written since the reader joined: a late member gets the key from where it stands,
-- so older rows would only ever be placeholders.
using (
  (expires_at is null or expires_at > now())
  and exists (
    select 1 from public.dm_members m
    where m.dm_room_id = chat_group_messages.dm_room_id
      and m.profile_id = (select auth.uid())
      and m.added_at <= chat_group_messages.created_at
  )
);

drop policy if exists "chat_group_session_backup_own" on public.chat_group_session_backup;
create policy "chat_group_session_backup_own" on public.chat_group_session_backup
for all to authenticated
using (profile_id = (select auth.uid()))
with check (profile_id = (select auth.uid()) and public.is_dm_member(dm_room_id));

revoke all on table public.chat_group_messages from anon;
revoke insert, update, delete on table public.chat_group_messages from authenticated;
revoke all on table public.chat_group_session_backup from anon;

-- Members may still set theme and wallpaper; group identity is the admins'.
create or replace function public.dm_rooms_guard()
returns trigger
language plpgsql
set search_path to 'public', 'pg_temp'
as $$
begin
  if new.is_group is distinct from old.is_group then
    raise exception 'cannot change this chat';
  end if;
  if (new.name is distinct from old.name or new.photo_url is distinct from old.photo_url)
    and not public.is_group_admin(new.id) then
    raise exception 'only group admins can change this';
  end if;
  return new;
end
$$;

-- Helpers -----------------------------------------------------------------------

create or replace function public.is_group_admin(p_room uuid)
returns boolean
language sql stable security definer
set search_path to 'public', 'pg_temp'
as $$
  select exists (
    select 1 from public.dm_members m join public.dm_rooms r on r.id = m.dm_room_id
    where m.dm_room_id = p_room and m.profile_id = auth.uid() and m.role = 'admin' and r.is_group
  );
$$;

drop trigger if exists dm_rooms_guard on public.dm_rooms;
create trigger dm_rooms_guard before update on public.dm_rooms
  for each row execute function public.dm_rooms_guard();

-- Raises unless actor may add target: friends, not blocked either way, accepting DMs.
create or replace function public.chat_group_check_addable(p_actor uuid, p_target uuid)
returns void
language plpgsql stable
set search_path to 'public', 'pg_temp'
as $$
begin
  if p_target is null or p_target = p_actor then raise exception 'cannot add this person'; end if;
  if not exists (
    select 1 from public.friendships f
    where f.status = 'accepted'
      and ((f.sender_id = p_actor and f.receiver_id = p_target) or (f.sender_id = p_target and f.receiver_id = p_actor))
  ) then
    raise exception 'you can only add friends';
  end if;
  if public.users_blocked(p_actor, p_target) then raise exception 'cannot add this person'; end if;
  if not coalesce((select allow_dms from public.profiles where id = p_target), true) then
    raise exception 'this person is not accepting messages';
  end if;
end
$$;

create or replace function public.chat_group_system(p_room uuid, p_actor uuid, p_kind text, p_target uuid, p_text text)
returns void
language sql
set search_path to 'public', 'pg_temp'
as $$
  insert into public.messages (dm_room_id, profile_id, content, system)
  values (p_room, p_actor, p_text, jsonb_build_object('kind', p_kind, 'target', p_target));
$$;

-- Membership --------------------------------------------------------------------

create or replace function public.chat_create_group(p_name text, p_members uuid[])
returns uuid
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  actor uuid := auth.uid();
  room uuid;
  others uuid[];
  target uuid;
begin
  if actor is null then raise exception 'authentication required'; end if;
  select coalesce(array_agg(distinct m), '{}') into others from unnest(p_members) m where m is not null;
  if cardinality(others) < 1 then raise exception 'add at least one friend'; end if;
  if cardinality(others) > 49 then raise exception 'a group holds at most 50 people'; end if;
  foreach target in array others loop
    perform public.chat_group_check_addable(actor, target);
  end loop;

  insert into public.dm_rooms (is_group, name)
  values (true, nullif(btrim(p_name), ''))
  returning id into room;
  insert into public.dm_members (dm_room_id, profile_id, role) values (room, actor, 'admin');
  insert into public.dm_members (dm_room_id, profile_id)
  select room, t from unnest(others) t;

  perform public.chat_group_system(room, actor, 'created', null, 'created the group');
  perform public.notify_dm_members(room, 'chat_groups', jsonb_build_object('room', room));
  return room;
end
$$;

create or replace function public.chat_add_members(p_room uuid, p_members uuid[])
returns void
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  actor uuid := auth.uid();
  target uuid;
begin
  if actor is null then raise exception 'authentication required'; end if;
  if not public.is_group_admin(p_room) then raise exception 'only group admins can add people'; end if;
  -- Serialises adds so two admins cannot pass the size check together.
  perform 1 from public.dm_rooms where id = p_room for update;

  for target in
    select distinct m from unnest(p_members) m
    where m is not null and not public.is_dm_member(p_room, m)
  loop
    perform public.chat_group_check_addable(actor, target);
    insert into public.dm_members (dm_room_id, profile_id) values (p_room, target);
    perform public.chat_group_system(p_room, actor, 'added', target, 'added a member');
  end loop;
  if (select count(*) from public.dm_members where dm_room_id = p_room) > 50 then
    raise exception 'a group holds at most 50 people';
  end if;

  perform public.notify_dm_members(p_room, 'chat_groups', jsonb_build_object('room', p_room));
end
$$;

create or replace function public.chat_remove_member(p_room uuid, p_member uuid)
returns void
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null then raise exception 'authentication required'; end if;
  if not public.is_group_admin(p_room) then raise exception 'only group admins can remove people'; end if;
  if p_member = actor then raise exception 'leave the group instead'; end if;
  -- The removed member still gets the event, so their app stops showing the group.
  perform public.realtime_notify('user:' || p_member, 'chat_groups', jsonb_build_object('room', p_room));
  delete from public.dm_members where dm_room_id = p_room and profile_id = p_member;
  if not found then raise exception 'not a member of this group'; end if;
end
$$;

-- Any departure: a removal by an admin, leaving, or a deleted account.
create or replace function public.chat_group_member_gone()
returns trigger
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  actor uuid := auth.uid();
begin
  -- Rows removed with their room (cascade) need nothing.
  if not exists (select 1 from public.dm_rooms where id = old.dm_room_id and is_group) then return null; end if;

  if not exists (select 1 from public.dm_members where dm_room_id = old.dm_room_id) then
    delete from public.dm_rooms where id = old.dm_room_id;
    return null;
  end if;

  if not exists (select 1 from public.profiles where id = old.profile_id) then
    -- A deleted account: a line could not point at it.
    null;
  elsif actor is null or actor = old.profile_id then
    perform public.chat_group_system(old.dm_room_id, old.profile_id, 'left', old.profile_id, 'left the group');
  else
    perform public.chat_group_system(old.dm_room_id, actor, 'removed', old.profile_id, 'removed a member');
  end if;

  if old.role = 'admin' and not exists (
    select 1 from public.dm_members where dm_room_id = old.dm_room_id and role = 'admin'
  ) then
    update public.dm_members set role = 'admin'
    where id = (select id from public.dm_members where dm_room_id = old.dm_room_id order by added_at, id limit 1);
  end if;

  perform public.notify_dm_members(old.dm_room_id, 'chat_groups', jsonb_build_object('room', old.dm_room_id));
  return null;
end
$$;

drop trigger if exists chat_group_member_gone on public.dm_members;
create trigger chat_group_member_gone after delete on public.dm_members
  for each row execute function public.chat_group_member_gone();

-- Sending -----------------------------------------------------------------------

-- A Megolm message. Room keys go out separately through chat_send (Olm envelopes).
create or replace function public.chat_send_group(
  p_room uuid,
  p_message uuid,
  p_from_device uuid,
  p_session text,
  p_body text,
  p_visible boolean,
  p_expires_at timestamptz default null
)
returns void
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null then raise exception 'authentication required'; end if;
  if not exists (select 1 from public.dm_rooms where id = p_room and is_group) or not public.is_dm_member(p_room) then
    raise exception 'not a member of this group';
  end if;
  if not exists (
    select 1 from public.chat_devices where profile_id = actor and id = p_from_device and approved
  ) then
    raise exception 'unknown sending device';
  end if;

  insert into public.chat_group_messages (id, dm_room_id, profile_id, sender_device, session, body, expires_at)
  values (p_message, p_room, actor, p_from_device, p_session, p_body, p_expires_at);
  if p_visible then
    insert into public.messages
      (id, dm_room_id, profile_id, content, is_encrypted, origin, expires_at, sender_device)
    values
      (p_message, p_room, actor, 'Update Chimaera to read this message', true, 'chimaera', p_expires_at, p_from_device);
  end if;

  perform public.notify_dm_members(p_room, 'chat_group_messages', jsonb_build_object('room', p_room));
end
$$;

-- Delete for everyone drops the ciphertext too.
create or replace function public.chat_forget_group_message()
returns trigger
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  delete from public.chat_group_messages where id = old.id and dm_room_id = old.dm_room_id;
  return null;
end
$$;

drop trigger if exists chat_forget_group_message_delete on public.messages;
create trigger chat_forget_group_message_delete
  after delete on public.messages
  for each row when (old.sender_device is not null and old.dm_room_id is not null)
  execute function public.chat_forget_group_message();

drop trigger if exists chat_forget_group_message_update on public.messages;
create trigger chat_forget_group_message_update
  after update of is_deleted on public.messages
  for each row when (old.sender_device is not null and old.dm_room_id is not null and new.is_deleted and not coalesce(old.is_deleted, false))
  execute function public.chat_forget_group_message();

-- chat_send, unchanged except: a block between two members does not stop a group.
create or replace function public.chat_send(
  p_room uuid,
  p_message uuid,
  p_from_device uuid,
  p_versions jsonb,
  p_envelopes jsonb,
  p_backup text default null,
  p_expires_at timestamptz default null
)
returns void
language plpgsql security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  actor uuid := auth.uid();
  delivered integer;
begin
  if actor is null then raise exception 'authentication required'; end if;
  if not public.is_dm_member(p_room) then raise exception 'not a member of this chat'; end if;
  if not exists (select 1 from public.dm_rooms where id = p_room and is_group) and exists (
    select 1 from public.dm_members m
    where m.dm_room_id = p_room and m.profile_id <> actor and public.users_blocked(actor, m.profile_id)
  ) then
    raise exception 'direct messages are blocked';
  end if;
  if jsonb_array_length(p_envelopes) > 50 then raise exception 'too many envelopes'; end if;

  -- Holds the lists still until the envelopes are in.
  perform 1 from public.chat_accounts a
  join public.dm_members m on m.profile_id = a.profile_id
  where m.dm_room_id = p_room
  order by a.profile_id
  for share of a;
  if exists (
    select 1 from public.dm_members m
    left join public.chat_accounts a on a.profile_id = m.profile_id
    where m.dm_room_id = p_room
      and coalesce(a.version, 0) <> coalesce((p_versions ->> m.profile_id::text)::bigint, 0)
  ) then
    raise exception 'stale device list' using errcode = 'PT409';
  end if;
  if not exists (
    select 1 from public.chat_devices where profile_id = actor and id = p_from_device and approved
  ) then
    raise exception 'unknown sending device';
  end if;

  insert into public.chat_envelopes
    (to_user, to_device, from_user, from_device, dm_room_id, message_id, kind, session, body, expires_at)
  select d.profile_id, d.id, actor, p_from_device, p_room, p_message,
    (e ->> 'kind')::smallint, e ->> 'session', e ->> 'body', p_expires_at
  from jsonb_array_elements(p_envelopes) e
  join public.chat_devices d
    on d.profile_id = (e ->> 'to_user')::uuid and d.id = (e ->> 'to_device')::uuid and d.approved
  where exists (
    select 1 from public.dm_members m where m.dm_room_id = p_room and m.profile_id = d.profile_id
  );
  get diagnostics delivered = row_count;
  if delivered <> jsonb_array_length(p_envelopes) then raise exception 'unknown receiving device'; end if;

  if p_backup is not null then
    insert into public.message_backup (profile_id, message_id, dm_room_id, body, expires_at)
    values (actor, p_message, p_room, p_backup, p_expires_at);
  end if;

  perform public.realtime_notify('user:' || t.to_user, 'chat_envelopes', '{}')
  from (select distinct e ->> 'to_user' as to_user from jsonb_array_elements(p_envelopes) e) t;

  -- Mail nobody fetched. A few per send, because this project runs no scheduler.
  delete from public.chat_envelopes where id in (
    select id from public.chat_envelopes
    where created_at < now() - interval '45 days'
    order by created_at
    limit 20
    for update skip locked
  );
end
$$;

-- Opening a DM --------------------------------------------------------------------

-- Same as 20261111103645 except for `not r.is_group`: a small group is not the DM.
create or replace function public.create_or_get_dm(peer_id uuid)
returns public.dm_rooms
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  actor uuid := auth.uid();
  room public.dm_rooms;
  lock_key text;
  member_count integer := case when peer_id = actor then 1 else 2 end;
begin
  if actor is null then raise exception 'authentication required'; end if;
  if peer_id is null or not exists(select 1 from public.profiles where id = peer_id) then raise exception 'user not found'; end if;
  if peer_id <> actor and public.users_blocked(actor, peer_id) then raise exception 'direct messages are blocked'; end if;
  if peer_id <> actor and not coalesce((select allow_dms from public.profiles where id = peer_id), true) then raise exception 'user is not accepting direct messages'; end if;

  select r.* into room
  from public.dm_members mine
  join public.dm_members theirs on theirs.dm_room_id = mine.dm_room_id and theirs.profile_id = peer_id
  join public.dm_rooms r on r.id = mine.dm_room_id
  where mine.profile_id = actor
    and not r.is_group
    and (select count(distinct m.profile_id) from public.dm_members m where m.dm_room_id = r.id) = member_count
  order by r.created_at asc
  limit 1;
  if room.id is not null then return room; end if;

  -- Two first messages at once: serialise the pair, then look again before creating.
  lock_key := least(actor::text, peer_id::text) || ':' || greatest(actor::text, peer_id::text);
  perform pg_advisory_xact_lock(hashtextextended(lock_key, 0));

  select r.* into room
  from public.dm_members mine
  join public.dm_members theirs on theirs.dm_room_id = mine.dm_room_id and theirs.profile_id = peer_id
  join public.dm_rooms r on r.id = mine.dm_room_id
  where mine.profile_id = actor
    and not r.is_group
    and (select count(distinct m.profile_id) from public.dm_members m where m.dm_room_id = r.id) = member_count
  order by r.created_at asc
  limit 1;
  if room.id is not null then return room; end if;

  insert into public.dm_rooms default values returning * into room;
  insert into public.dm_members(dm_room_id, profile_id) values (room.id, actor);
  if peer_id <> actor then insert into public.dm_members(dm_room_id, profile_id) values (room.id, peer_id); end if;
  return room;
end
$function$;

-- Grants ------------------------------------------------------------------------

revoke all on function public.is_group_admin(uuid) from public, anon;
revoke all on function public.chat_group_check_addable(uuid, uuid) from public, anon, authenticated;
revoke all on function public.chat_group_system(uuid, uuid, text, uuid, text) from public, anon, authenticated;
revoke all on function public.dm_rooms_guard() from public, anon, authenticated;
revoke all on function public.chat_group_member_gone() from public, anon, authenticated;
revoke all on function public.chat_forget_group_message() from public, anon, authenticated;
revoke all on function public.chat_create_group(text, uuid[]) from public, anon;
revoke all on function public.chat_add_members(uuid, uuid[]) from public, anon;
revoke all on function public.chat_remove_member(uuid, uuid) from public, anon;
revoke all on function public.chat_send_group(uuid, uuid, uuid, text, text, boolean, timestamptz) from public, anon;
grant execute on function public.is_group_admin(uuid) to authenticated;
grant execute on function public.chat_create_group(text, uuid[]) to authenticated;
grant execute on function public.chat_add_members(uuid, uuid[]) to authenticated;
grant execute on function public.chat_remove_member(uuid, uuid) to authenticated;
grant execute on function public.chat_send_group(uuid, uuid, uuid, text, text, boolean, timestamptz) to authenticated;
